import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { eq, sql } from "drizzle-orm";
import { db, pool } from "@/db";
import { players, reviewLogs, studySessions, wordProgress, words } from "@/db/schema";
import { applyReview, gradeAnswer, initialProgress } from "@/lib/game/srs";
import type { QuestionRecord } from "@/lib/types";
import { createUserAccount } from "../auth";
import { ensureTodayRaid, getRaidDetail, resolveRaidWave } from "../island-raid";
import { ensureSeeded, getPlayer, resetSeededFlagForTest } from "../player";
import { __setUserForTest } from "../session";
import { countDue, createSession, finishSession, selfAssess, submitAnswer } from "../study";

/**
 * Issue #61 验收：自评遗忘与保卫战错词进入错词池，并锁定拼写口径行为。
 * - #37：自评“遗忘”进入错词池（wrongCount+1）
 * - #38：保卫战答错的词进入错词池（wrongCount+1）
 * - #33：拼写错计入错词池与 SRS（现状行为，测试锁定防回归）
 * - #34：最终拼对的词仍进结算错词列表（现状行为，测试锁定防回归）
 * - #39：拼写错计入总错误数（现状行为，测试锁定防回归）
 * 本文件只在测试库（<库名>_test）上跑；beforeAll 会先把库里全部表清空。
 */
async function resetDb() {
  await ensureSeeded();
  await db.execute(sql`truncate table review_logs, word_progress, study_sessions, daily_stats, task_claims, achievements, buildings, words, decks, players, explorations, exploration_events, player_quests, inventory, purchases, region_progress, article_deliveries, article_highlights, article_notes, island_raids, articles, word_audio, sessions, users restart identity cascade`);
  resetSeededFlagForTest();
  __setUserForTest(null);
}

async function wrongCountOf(wordId: number): Promise<number | null> {
  const [p] = await db.select().from(wordProgress).where(eq(wordProgress.wordId, wordId));
  return p ? p.wrongCount : null;
}

async function progressOf(wordId: number) {
  const [p] = await db.select().from(wordProgress).where(eq(wordProgress.wordId, wordId));
  return p ?? null;
}

/** 找一个还没有进度行的词（全新未学），用于拼写单题会话 */
async function freshWord() {
  const rows = await db
    .select({ id: words.id, word: words.word })
    .from(words)
    .leftJoin(wordProgress, eq(wordProgress.wordId, words.id))
    .where(sql`${wordProgress.id} is null`)
    .orderBy(words.id)
    .limit(1);
  if (!rows[0]) throw new Error("没有可用的全新单词");
  return rows[0];
}

/** 直接插一行单题拼写会话（createSession 不会稳定产出 spelling 题型） */
async function insertSpellingSession(userId: number, wordId: number, word: string) {
  const question: QuestionRecord = {
    wordId,
    mode: "spelling",
    options: [],
    correct: word,
    prompt: null,
    isNew: true,
    answered: false,
    wasCorrect: null,
  };
  const [session] = await db
    .insert(studySessions)
    .values({ userId, deckId: null, deckName: "全部词库", kind: "mixed", questions: [question], total: 1 })
    .returning();
  return session;
}

describe("Issue #61：错词池口径（自评遗忘 / 保卫战 / 拼写锁定）", () => {
  let testerId = 0;
  beforeAll(async () => {
    await resetDb();
    await ensureSeeded();
    const user = await createUserAccount("wrongpool", "test123456");
    testerId = user.id;
    __setUserForTest(user.id);
  });

  afterAll(async () => {
    await resetDb();
    await pool.end();
  });

  it("#37 自评“遗忘”进入错词池且 wrongCount+1；熟悉/一般不进池", async () => {
    const session = await createSession({ deckId: null, kind: "mixed", size: 5 });
    expect(session.questions).toHaveLength(5);
    const [stored] = await db.select().from(studySessions).where(eq(studySessions.id, session.id));
    // 5 题全部答对，建立进度行（此时 wrongCount 均为 0）
    for (let i = 0; i < 5; i++) {
      const res = await submitAnswer({ sessionId: session.id, index: i, answer: stored.questions[i].correct, responseMs: 1200, usedHint: false });
      expect(res.correct).toBe(true);
    }
    const [w0, w1, w2] = stored.questions.map((q) => q.wordId);
    expect(await wrongCountOf(w0)).toBe(0);
    expect(await wrongCountOf(w1)).toBe(0);

    // 遗忘：wrongCount 0 → 1，lapses +1，进入错词池
    const forgotten = await selfAssess(w0, "forgotten");
    expect(forgotten).not.toBeNull();
    const p0 = await progressOf(w0);
    expect(p0!.wrongCount).toBe(1);
    expect(p0!.lapses).toBe(1);
    expect(p0!.proficiency).toBeLessThan(30);

    // 熟悉 / 一般：wrongCount 不变，不进池
    await selfAssess(w1, "familiar");
    expect(await wrongCountOf(w1)).toBe(0);
    const ok = await selfAssess(w2, "ok");
    expect(ok).not.toBeNull();
    expect(await wrongCountOf(w2)).toBe(0);

    // 错词池口径：countDue 与错题复习都能看到这个词
    const totals = await countDue(null);
    expect(totals.wrong).toBe(1);
    const wrongSession = await createSession({ deckId: null, kind: "wrong", size: 5 });
    expect(wrongSession.questions.map((q) => q.wordId)).toContain(w0);

    // 无进度行的词自评返回 null，不建行、不进池
    const fresh = await freshWord();
    expect(await selfAssess(fresh.id, "forgotten")).toBeNull();
    expect(await wrongCountOf(fresh.id)).toBeNull();
  });

  it("#38 保卫战答错的词进入错词池；答对不进池", async () => {
    const raid = await ensureTodayRaid(testerId);
    expect(raid).not.toBeNull();
    expect(raid!.status).toBe("active");
    const detail = await getRaidDetail(raid!.id);
    expect(detail.waves).toHaveLength(6);

    const wrongBefore = await countDue(null);
    const wave0 = detail.waves[0];
    const before0 = await wrongCountOf(wave0.wordId);
    const wrongIndex = (wave0.correctIndex + 1) % wave0.options.length;
    const miss = await resolveRaidWave(raid!.id, 0, wrongIndex);
    expect(miss.hit).toBe(false);
    expect(miss.raid.hearts).toBe(2);
    expect(await wrongCountOf(wave0.wordId)).toBe((before0 ?? 0) + 1);

    // 答对一波：该词 wrongCount 不变
    const wave1 = detail.waves[1];
    const before1 = await wrongCountOf(wave1.wordId);
    const hit = await resolveRaidWave(raid!.id, 1, wave1.correctIndex);
    expect(hit.hit).toBe(true);
    expect(await wrongCountOf(wave1.wordId)).toBe(before1 ?? null);

    // 错词池总数 +1（含上一用例的 1 个自评遗忘词）
    const wrongAfter = await countDue(null);
    expect(wrongAfter.wrong).toBe(wrongBefore.wrong + 1);
    const wrongSession = await createSession({ deckId: null, kind: "wrong", size: 10 });
    expect(wrongSession.questions.map((q) => q.wordId)).toContain(wave0.wordId);
  });

  it("#33 拼写错计入错词池与 SRS：dictation 与 spelling 均 wrongCount+1、间隔回 10 分钟", async () => {
    // 纯函数级锁定：答错（quality 0）时两种拼写题型都 wrongCount+1
    expect(applyReview(initialProgress(), "spelling", 0).wrongCount).toBe(1);
    expect(applyReview(initialProgress(), "dictation", 0).wrongCount).toBe(1);
    expect(applyReview(initialProgress(), "spelling", 0).intervalMinutes).toBe(10);
    expect(gradeAnswer(false, "spelling", 1000)).toBe(0);
    expect(gradeAnswer(false, "dictation", 1000)).toBe(0);

    // 集成：纯听写会话答错一题
    const wrongBefore = await countDue(null);
    const session = await createSession({ deckId: null, kind: "mixed_dictation", size: 5 });
    expect(session.questions).toHaveLength(5);
    expect(session.questions.every((q) => q.mode === "dictation")).toBe(true);
    const [stored] = await db.select().from(studySessions).where(eq(studySessions.id, session.id));
    const q0 = stored.questions[0];
    const res = await submitAnswer({ sessionId: session.id, index: 0, answer: "zzz-nope", responseMs: 5000, usedHint: false });
    expect(res.correct).toBe(false);
    expect(res.statusAfter).toBe("learning");
    const p = await progressOf(q0.wordId);
    expect(p!.wrongCount).toBe(1);
    expect(p!.intervalMinutes).toBe(10);
    expect(p!.nextReviewAt!.getTime()).toBeGreaterThan(Date.now() + 9 * 60_000);
    expect(p!.nextReviewAt!.getTime()).toBeLessThanOrEqual(Date.now() + 11 * 60_000);
    const [log] = await db.select().from(reviewLogs).where(eq(reviewLogs.wordId, q0.wordId));
    expect(log.mode).toBe("dictation");
    expect(log.correct).toBe(false);
    expect((await countDue(null)).wrong).toBe(wrongBefore.wrong + 1);

    // 集成：spelling 题型答错同样入池
    const fresh = await freshWord();
    const spellingSession = await insertSpellingSession(testerId, fresh.id, fresh.word);
    const resSpelling = await submitAnswer({ sessionId: spellingSession.id, index: 0, answer: "zzz-nope", responseMs: 5000, usedHint: false });
    expect(resSpelling.correct).toBe(false);
    const ps = await progressOf(fresh.id);
    expect(ps!.wrongCount).toBe(1);
    expect(ps!.status).toBe("learning");
    const [logSpelling] = await db.select().from(reviewLogs).where(eq(reviewLogs.wordId, fresh.id));
    expect(logSpelling.mode).toBe("spelling");
    expect(logSpelling.correct).toBe(false);
  });

  it("#34 最终拼对的词仍进结算错词列表", async () => {
    const fresh = await freshWord();
    const session = await insertSpellingSession(testerId, fresh.id, fresh.word);
    // 先拼错一次
    const first = await submitAnswer({ sessionId: session.id, index: 0, answer: "zzz-nope", responseMs: 5000, usedHint: false });
    expect(first.correct).toBe(false);
    expect(await wrongCountOf(fresh.id)).toBe(1);
    // 再拼对：返回 correct=true（复查），但首次错误记录保留
    const second = await submitAnswer({ sessionId: session.id, index: 0, answer: fresh.word, responseMs: 2000, usedHint: false });
    expect(second.correct).toBe(true);
    expect(second.alreadyAnswered).toBe(true);
    const [stored] = await db.select().from(studySessions).where(eq(studySessions.id, session.id));
    expect(stored.questions[0].wasCorrect).toBe(false);

    // 结算：总错误数仍计 1 次，该词仍在错词列表里
    const summary = await finishSession(session.id);
    expect(summary.answered).toBe(1);
    expect(summary.correct).toBe(0);
    expect(summary.wrongWords.map((w) => w.id)).toContain(fresh.id);
    // 入池不受二次拼对影响
    expect(await wrongCountOf(fresh.id)).toBe(1);
  });

  it("#39 拼写错计入总错误数（听写会话 2 错 3 对）", async () => {
    const playerBefore = await getPlayer();
    const session = await createSession({ deckId: null, kind: "mixed_dictation", size: 5 });
    expect(session.questions).toHaveLength(5);
    const [stored] = await db.select().from(studySessions).where(eq(studySessions.id, session.id));
    for (let i = 0; i < 5; i++) {
      const wrong = i < 2;
      const answer = wrong ? "zzz-nope" : stored.questions[i].correct;
      const res = await submitAnswer({ sessionId: session.id, index: i, answer, responseMs: 3000, usedHint: false });
      expect(res.correct).toBe(!wrong);
    }
    const summary = await finishSession(session.id);
    expect(summary.answered).toBe(5);
    expect(summary.correct).toBe(3);
    expect(summary.answered - summary.correct).toBe(2);
    expect(summary.wrongWords).toHaveLength(2);

    const playerAfter = await getPlayer();
    expect(playerAfter.totalAnswered).toBe(playerBefore.totalAnswered + 5);
    expect(playerAfter.totalCorrect).toBe(playerBefore.totalCorrect + 3);
    expect((await db.select().from(players).where(eq(players.id, testerId)))[0].totalAnswered).toBe(playerBefore.totalAnswered + 5);
  });
});
