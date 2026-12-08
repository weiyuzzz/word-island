import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { eq, sql } from "drizzle-orm";
import { db, pool } from "@/db";
import { players, reviewLogs, studySessions, wordProgress, words } from "@/db/schema";
import { applyReview, applyWeightError, gradeAnswer, initialProgress } from "@/lib/game/srs";
import type { QuestionRecord } from "@/lib/types";
import { createUserAccount } from "../auth";
import { ensureTodayRaid, getRaidDetail, resolveRaidWave } from "../island-raid";
import { ensureSeeded, getPlayer, resetSeededFlagForTest } from "../player";
import { __setUserForTest } from "../test-session";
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

  /** 为指定词写入一行完全受控的进度行（先清后插），供权重返工用例使用 */
  async function setProgress(wordId: number, patch: Partial<typeof wordProgress.$inferInsert>) {
    await db.delete(wordProgress).where(eq(wordProgress.wordId, wordId));
    await db.insert(wordProgress).values({
      userId: testerId,
      wordId,
      status: "learning",
      proficiency: 50,
      streak: 3,
      correctCount: 5,
      wrongCount: 1,
      lapses: 0,
      intervalMinutes: 1440,
      weight: 1.5,
      spellStreak: 2,
      reviewStreak: 3,
      conquered: false,
      lastReviewedAt: new Date(),
      nextReviewAt: new Date(Date.now() + 1440 * 60_000),
      ...patch,
    });
  }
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

  it("#33 拼写错计入错词池与 SRS：dictation 与 spelling 均 wrongCount+1、会话间隔按 #60 攻克阶梯回 1 天", async () => {
    // 纯函数级锁定：答错（quality 0）时两种拼写题型都 wrongCount+1
    expect(applyReview(initialProgress(), "spelling", 0).wrongCount).toBe(1);
    expect(applyReview(initialProgress(), "dictation", 0).wrongCount).toBe(1);
    expect(applyReview(initialProgress(), "spelling", 0).intervalMinutes).toBe(10);
    expect(gradeAnswer(false, "spelling", 1000)).toBe(0);
    expect(gradeAnswer(false, "dictation", 1000)).toBe(0);

    // 集成：全部听写会话答错一题
    const wrongBefore = await countDue(null);
    const session = await createSession({ deckId: null, kind: "dictation", size: 5 });
    expect(session.questions).toHaveLength(5);
    expect(session.questions.every((q) => q.mode === "dictation")).toBe(true);
    const [stored] = await db.select().from(studySessions).where(eq(studySessions.id, session.id));
    const q0 = stored.questions[0];
    const res = await submitAnswer({ sessionId: session.id, index: 0, answer: "zzz-nope", responseMs: 5000, usedHint: false });
    expect(res.correct).toBe(false);
    expect(res.statusAfter).toBe("learning");
    const p = await progressOf(q0.wordId);
    expect(p!.wrongCount).toBe(1);
    // #60 已合入：答错即入池，会话间隔取权重模型攻克阶梯（错误分支回 1 天），
    // 取代基础 SRS 的 10 分钟 lapse 间隔（applyReview 本身仍为 10 分钟，见上）。
    expect(p!.intervalMinutes).toBe(1440);
    expect(p!.nextReviewAt!.getTime()).toBeGreaterThan(Date.now() + 23 * 60 * 60_000);
    expect(p!.nextReviewAt!.getTime()).toBeLessThanOrEqual(Date.now() + 25 * 60 * 60_000);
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
    // 再拼对：#6 口径——重复提交 correct 返回首次存储值 false，重试拼对另由 retryCorrect 标明；首次错误记录保留
    const second = await submitAnswer({ sessionId: session.id, index: 0, answer: fresh.word, responseMs: 2000, usedHint: false });
    expect(second.correct).toBe(false);
    expect(second.retryCorrect).toBe(true);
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
    const session = await createSession({ deckId: null, kind: "dictation", size: 5 });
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

  it("#61 返工（纯函数）：applyWeightError 首次出错 w=1.0、此后 ×1.5 上限 3.0、s/k 清零", async () => {
    // 首次出错：w 定为 1.0（#60 模型），不是 1×1.5
    expect(applyWeightError({ weight: 1, wrongCount: 0 })).toEqual({ weight: 1, spellStreak: 0, reviewStreak: 0 });
    // 已在池中：w×1.5
    expect(applyWeightError({ weight: 1.5, wrongCount: 1 }).weight).toBeCloseTo(2.25, 10);
    // 上限 3.0
    expect(applyWeightError({ weight: 2.5, wrongCount: 4 }).weight).toBeCloseTo(3, 10);
    expect(applyWeightError({ weight: 3, wrongCount: 5 }).weight).toBeCloseTo(3, 10);
  });

  it("#61 返工：自评遗忘入池同步维护权重（w×1.5、s/k 清零），不额外改间隔", async () => {
    const fresh = await freshWord();
    await setProgress(fresh.id, {
      proficiency: 60,
      streak: 4,
      correctCount: 5,
      wrongCount: 2,
      weight: 2,
      spellStreak: 2,
      reviewStreak: 3,
      intervalMinutes: 4320,
      nextReviewAt: new Date(Date.now() + 4320 * 60_000),
    });
    const before = await progressOf(fresh.id);
    const res = await selfAssess(fresh.id, "forgotten");
    expect(res).not.toBeNull();
    const p = await progressOf(fresh.id);
    expect(p!.wrongCount).toBe(3);
    expect(p!.weight).toBeCloseTo(3, 10); // min(3.0, 2×1.5)，触顶
    expect(p!.spellStreak).toBe(0);
    expect(p!.reviewStreak).toBe(0);
    // 自评遗忘本身的 lapse 效果保留（熟练度 -30、间隔回 10 分钟），
    // 但权重维护不额外加 lapse：间隔仍是 10 分钟，不是权重模型的 1 天
    expect(p!.proficiency).toBe(before!.proficiency - 30);
    expect(p!.intervalMinutes).toBe(10);
    expect(p!.nextReviewAt!.getTime()).toBeGreaterThan(Date.now() + 9 * 60_000);
    expect(p!.nextReviewAt!.getTime()).toBeLessThanOrEqual(Date.now() + 11 * 60_000);
    expect(p!.conquered).toBe(false);

    // 首次出错的词：遗忘后 w=1.0（#60 模型首错口径），s/k 清零
    const fresh2 = await freshWord();
    await setProgress(fresh2.id, { proficiency: 60, streak: 4, wrongCount: 0, weight: 1, spellStreak: 2, reviewStreak: 3 });
    await selfAssess(fresh2.id, "forgotten");
    const p2 = await progressOf(fresh2.id);
    expect(p2!.wrongCount).toBe(1);
    expect(p2!.weight).toBeCloseTo(1, 10);
    expect(p2!.spellStreak).toBe(0);
    expect(p2!.reviewStreak).toBe(0);
  });

  it("#164：自评遗忘已攻克词撤销攻克（conquered=false、w=0.5、间隔回 1 天）", async () => {
    const fresh = await freshWord();
    await setProgress(fresh.id, {
      proficiency: 90,
      streak: 5,
      correctCount: 10,
      wrongCount: 3,
      weight: 2,
      spellStreak: 3,
      reviewStreak: 5,
      conquered: true,
      intervalMinutes: 21 * 1440,
      nextReviewAt: new Date(Date.now() + 21 * 86400_000),
    });
    const before = await progressOf(fresh.id);
    const res = await selfAssess(fresh.id, "forgotten");
    expect(res).not.toBeNull();
    const p = await progressOf(fresh.id);
    expect(p!.wrongCount).toBe(4);
    expect(p!.weight).toBe(0.5);
    expect(p!.spellStreak).toBe(0);
    expect(p!.reviewStreak).toBe(0);
    expect(p!.conquered).toBe(false);
    // 攻克撤销后间隔回 1 天（权重模型口径），不是自评 lapse 的 10 分钟
    expect(p!.intervalMinutes).toBe(1440);
    expect(p!.nextReviewAt!.getTime()).toBeGreaterThan(Date.now() + 23 * 3600_000);
    expect(p!.nextReviewAt!.getTime()).toBeLessThanOrEqual(Date.now() + 25 * 3600_000);
    expect(res!.nextReviewAt).toBe(p!.nextReviewAt!.toISOString());
    // 自评遗忘本身的 lapse 效果保留（熟练度 -30、streak 清零、lapses+1）
    expect(p!.proficiency).toBe(before!.proficiency - 30);
    expect(p!.streak).toBe(0);
    expect(p!.lapses).toBe(before!.lapses + 1);
  });

  it("#61 返工 + #164：保卫战答错入池同步维护权重（w×1.5、s/k 清零），未攻克词熟练度/间隔/streak 不变；已攻克词撤销攻克（conquered=false、w=0.5、间隔回 1 天）", async () => {
    const raid = await ensureTodayRaid(testerId);
    expect(raid).not.toBeNull();
    const detail = await getRaidDetail(raid!.id);
    // 前一个用例已解掉 0、1 波，此处从第 2 波开始（hearts 剩 2）
    const wave2 = detail.waves[2];
    await setProgress(wave2.wordId, {
      proficiency: 50,
      streak: 3,
      correctCount: 5,
      wrongCount: 1,
      lapses: 1,
      intervalMinutes: 1440,
      weight: 1.5,
      spellStreak: 2,
      reviewStreak: 3,
      conquered: false,
      nextReviewAt: new Date(Date.now() + 1440 * 60_000),
    });
    const before2 = await progressOf(wave2.wordId);
    const miss2 = await resolveRaidWave(raid!.id, 2, (wave2.correctIndex + 1) % wave2.options.length);
    expect(miss2.hit).toBe(false);
    const p2 = await progressOf(wave2.wordId);
    expect(p2!.wrongCount).toBe(2);
    expect(p2!.weight).toBeCloseTo(2.25, 10);
    expect(p2!.spellStreak).toBe(0);
    expect(p2!.reviewStreak).toBe(0);
    // 不加 lapse：熟练度/间隔/streak/lapses/下次复习时间一律不变
    expect(p2!.proficiency).toBe(before2!.proficiency);
    expect(p2!.streak).toBe(before2!.streak);
    expect(p2!.lapses).toBe(before2!.lapses);
    expect(p2!.intervalMinutes).toBe(before2!.intervalMinutes);
    expect(p2!.nextReviewAt!.getTime()).toBe(before2!.nextReviewAt!.getTime());
    expect(p2!.conquered).toBe(false);

    // 第 3 波：已攻克词——#164 撤销攻克：conquered=false、w=0.5、间隔回 1 天；
    // 熟练度/streak/lapses 仍不动（不加 lapse）
    const wave3 = detail.waves[3];
    await setProgress(wave3.wordId, {
      proficiency: 80,
      streak: 5,
      correctCount: 10,
      wrongCount: 3,
      weight: 2,
      spellStreak: 3,
      reviewStreak: 5,
      conquered: true,
      intervalMinutes: 21 * 1440,
      nextReviewAt: new Date(Date.now() + 21 * 86400_000),
    });
    const before3 = await progressOf(wave3.wordId);
    const miss3 = await resolveRaidWave(raid!.id, 3, (wave3.correctIndex + 1) % wave3.options.length);
    expect(miss3.hit).toBe(false);
    const p3 = await progressOf(wave3.wordId);
    expect(p3!.wrongCount).toBe(4);
    expect(p3!.weight).toBe(0.5);
    expect(p3!.spellStreak).toBe(0);
    expect(p3!.reviewStreak).toBe(0);
    expect(p3!.conquered).toBe(false);
    expect(p3!.intervalMinutes).toBe(1440);
    expect(p3!.nextReviewAt!.getTime()).toBeGreaterThan(Date.now() + 23 * 3600_000);
    expect(p3!.nextReviewAt!.getTime()).toBeLessThanOrEqual(Date.now() + 25 * 3600_000);
    expect(p3!.proficiency).toBe(before3!.proficiency);
    expect(p3!.streak).toBe(before3!.streak);
    expect(p3!.lapses).toBe(before3!.lapses);
  });
});
