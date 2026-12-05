import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { eq, sql } from "drizzle-orm";
import { db, pool } from "@/db";
import { players, reviewLogs, studySessions, wordProgress, words } from "@/db/schema";
import type { QuestionRecord } from "@/lib/types";
import { createUserAccount } from "../auth";
import { getStats } from "../dashboard";
import { ensureSeeded, resetSeededFlagForTest } from "../player";
import { __setUserForTest } from "../test-session";
import { countDue, createSession, restoreKnownWord, selfAssess, setFamiliarity, submitAnswer } from "../study";

/**
 * Issue #98 验收：熟悉程度选择（熟悉 / 一般 / 陌生），熟悉 = 永久退出复习。
 * - 新词 / 已学词标熟悉后：不再出现在新词抽样、复习队列、错词池（含 kind=wrong
 *   抽样）与待复习计数里；统计页能看到它
 * - 恢复复习后：重新进入复习队列与错词池
 * - 语义区分：selfAssess 的 familiar 是自评加分（熟练度 +15、间隔上移一档），
 *   不设 known、不退出队列；setFamiliarity 的 familiar 才是硬退出
 * - #60 不变：标熟悉 / 恢复复习不碰 weight / spellStreak / reviewStreak / conquered
 * 本文件只在测试库（<库名>_test）上跑；beforeAll 会先把库里全部表清空。
 */
async function resetDb() {
  await ensureSeeded();
  await db.execute(sql`truncate table review_logs, word_progress, study_sessions, daily_stats, task_claims, achievements, buildings, words, decks, players, explorations, exploration_events, player_quests, inventory, purchases, region_progress, article_deliveries, article_highlights, article_notes, island_raids, articles, word_audio, sessions, users restart identity cascade`);
  resetSeededFlagForTest();
  __setUserForTest(null);
}

async function progressOf(wordId: number) {
  const [p] = await db.select().from(wordProgress).where(eq(wordProgress.wordId, wordId));
  return p ?? null;
}

/** 找一个还没有进度行的词（全新未学） */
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

/** 新词抽样顺序（difficulty, id）下的第一个全新词 */
async function firstFreshWordByOrder() {
  const rows = await db
    .select({ id: words.id })
    .from(words)
    .leftJoin(wordProgress, eq(wordProgress.wordId, words.id))
    .where(sql`${wordProgress.id} is null`)
    .orderBy(words.difficulty, words.id)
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

describe("Issue #98：熟悉程度选择（熟悉 = 永久退出复习）", () => {
  let testerId = 0;

  /** 为指定词写入一行完全受控的进度行（先清后插） */
  async function setProgress(wordId: number, patch: Partial<typeof wordProgress.$inferInsert>) {
    await db.delete(wordProgress).where(eq(wordProgress.wordId, wordId));
    await db.insert(wordProgress).values({
      userId: testerId,
      wordId,
      status: "learning",
      proficiency: 50,
      streak: 3,
      correctCount: 5,
      wrongCount: 0,
      lapses: 0,
      intervalMinutes: 1440,
      weight: 1,
      spellStreak: 0,
      reviewStreak: 0,
      conquered: false,
      lastReviewedAt: new Date(),
      nextReviewAt: new Date(Date.now() + 1440 * 60_000),
      ...patch,
    });
  }

  beforeAll(async () => {
    await resetDb();
    await ensureSeeded();
    const user = await createUserAccount("familiarity", "test123456");
    testerId = user.id;
    __setUserForTest(user.id);
  });

  afterAll(async () => {
    await resetDb();
    await pool.end();
  });

  it("新词标熟悉：新建 known 行，从新词抽样与 fresh 计数排除；统计页可见", async () => {
    const first = await firstFreshWordByOrder();
    const before = await countDue(null);
    const res = await setFamiliarity(first.id, "familiar");
    expect(res).toEqual({ known: true });
    const p = await progressOf(first.id);
    expect(p).not.toBeNull();
    expect(p!.known).toBe(true);
    expect(p!.status).toBe("new");

    // 待复习计数：fresh -1
    const after = await countDue(null);
    expect(after.fresh).toBe(before.fresh - 1);

    // 新词抽样：size 下限为 5，5 题里都不应含该词
    const session = await createSession({ deckId: null, kind: "new", size: 5 });
    expect(session.questions).toHaveLength(5);
    expect(session.questions.map((q) => q.wordId)).not.toContain(first.id);

    // 统计页能看到它
    const stats = await getStats();
    expect(stats.knownWords.map((w) => w.id)).toContain(first.id);
  });

  it("已学词标熟悉：退出复习队列、错词池与待复习计数；恢复后全部回来", async () => {
    const w = await freshWord();
    // 受控进度：已到期（待复习）且答错过（在错词池）
    await setProgress(w.id, { wrongCount: 2, weight: 2.25, reviewStreak: 3, nextReviewAt: new Date(Date.now() - 60_000) });
    const before = await countDue(null);
    expect(before.due).toBeGreaterThanOrEqual(1);
    expect(before.wrong).toBeGreaterThanOrEqual(1);

    // 标熟悉前：复习队列与错题复习都能抽到它
    const reviewBefore = await createSession({ deckId: null, kind: "review", size: 10 });
    expect(reviewBefore.questions.map((q) => q.wordId)).toContain(w.id);
    const wrongBefore = await createSession({ deckId: null, kind: "wrong", size: 10 });
    expect(wrongBefore.questions.map((q) => q.wordId)).toContain(w.id);

    // 标熟悉：#60 字段原样不动，只立 known 标志
    await setFamiliarity(w.id, "familiar");
    const p = await progressOf(w.id);
    expect(p!.known).toBe(true);
    expect(p!.weight).toBe(2.25);
    expect(p!.reviewStreak).toBe(3);
    expect(p!.conquered).toBe(false);
    expect(p!.wrongCount).toBe(2);

    // 待复习计数：due 与 wrong 各 -1
    const afterMark = await countDue(null);
    expect(afterMark.due).toBe(before.due - 1);
    expect(afterMark.wrong).toBe(before.wrong - 1);

    // 复习队列不再含它（此时库里没有其他到期词，kind=review 应直接报“没有需要复习”）
    await expect(createSession({ deckId: null, kind: "review", size: 10 })).rejects.toThrow("当前没有需要复习的单词");
    // 错题复习不再含它（此时库里没有其他错词，应报“还没有错题记录”）
    await expect(createSession({ deckId: null, kind: "wrong", size: 10 })).rejects.toThrow("还没有错题记录");

    // 统计页可见
    const stats = await getStats();
    expect(stats.knownWords.map((x) => x.id)).toContain(w.id);

    // 恢复复习：放回队列，#60 字段仍原样
    expect(await restoreKnownWord(w.id)).toBe(true);
    const restored = await progressOf(w.id);
    expect(restored!.known).toBe(false);
    expect(restored!.weight).toBe(2.25);
    expect(restored!.reviewStreak).toBe(3);
    const afterRestore = await countDue(null);
    expect(afterRestore.due).toBe(before.due);
    expect(afterRestore.wrong).toBe(before.wrong);
    const reviewAfter = await createSession({ deckId: null, kind: "review", size: 10 });
    expect(reviewAfter.questions.map((q) => q.wordId)).toContain(w.id);
    const wrongAfter = await createSession({ deckId: null, kind: "wrong", size: 10 });
    expect(wrongAfter.questions.map((q) => q.wordId)).toContain(w.id);
    const statsAfter = await getStats();
    expect(statsAfter.knownWords.map((x) => x.id)).not.toContain(w.id);

    // 未标熟悉的词恢复返回 false
    expect(await restoreKnownWord(w.id)).toBe(false);
  });

  it("一般 / 陌生：明确留在队列，known 保持 false；熟悉后点“一般”可取消", async () => {
    const w = await freshWord();
    await setProgress(w.id, { nextReviewAt: new Date(Date.now() - 60_000) });
    const before = await countDue(null);

    await setFamiliarity(w.id, "ok");
    expect((await progressOf(w.id))!.known).toBe(false);
    await setFamiliarity(w.id, "stranger");
    expect((await progressOf(w.id))!.known).toBe(false);
    const afterOk = await countDue(null);
    expect(afterOk.due).toBe(before.due);
    const review = await createSession({ deckId: null, kind: "review", size: 10 });
    expect(review.questions.map((q) => q.wordId)).toContain(w.id);

    // 熟悉后改标“一般”：known 复位，回到队列
    await setFamiliarity(w.id, "familiar");
    expect((await progressOf(w.id))!.known).toBe(true);
    await setFamiliarity(w.id, "ok");
    expect((await progressOf(w.id))!.known).toBe(false);
    expect((await countDue(null)).due).toBe(before.due);
  });

  it("语义区分：selfAssess 的 familiar 是自评加分，不设 known、不退出队列；已知词的自评是 no-op", async () => {
    const w = await freshWord();
    await setProgress(w.id, { proficiency: 50, nextReviewAt: new Date(Date.now() - 60_000) });
    const before = await countDue(null);

    // 自评“熟悉”：熟练度 +15、间隔上移一档（下次复习推后，due -1），
    // 但 known 仍 false、nextReviewAt 仍有值——词仍在复习队列里，只是延期；
    // 与之相对，硬退出（known）是无论 nextReviewAt 如何都排除
    const graded = await selfAssess(w.id, "familiar");
    expect(graded).not.toBeNull();
    const p = await progressOf(w.id);
    expect(p!.known).toBe(false);
    expect(p!.proficiency).toBe(65);
    expect(p!.nextReviewAt).not.toBeNull();
    expect(p!.nextReviewAt!.getTime()).toBeGreaterThan(Date.now());
    expect((await countDue(null)).due).toBe(before.due - 1);
    // 仍在队列里：自评熟悉没设 known，把 nextReviewAt 拨回过去，词立刻回到待复习队列
    await db.update(wordProgress).set({ nextReviewAt: new Date(Date.now() - 60_000) }).where(eq(wordProgress.wordId, w.id));
    const review = await createSession({ deckId: null, kind: "review", size: 10 });
    expect(review.questions.map((q) => q.wordId)).toContain(w.id);

    // 标熟悉（硬退出）后，自评“遗忘”也不再改动它：wrongCount 不变、known 不动
    await setFamiliarity(w.id, "familiar");
    const forgotten = await selfAssess(w.id, "forgotten");
    expect(forgotten).not.toBeNull();
    const p2 = await progressOf(w.id);
    expect(p2!.known).toBe(true);
    expect(p2!.wrongCount).toBe(0);
    expect(p2!.proficiency).toBe(65);
  });

  it("陈旧会话里残留的已知词作答：不更新 SRS、不发奖、不进错词池", async () => {
    const w = await freshWord();
    await setProgress(w.id, { proficiency: 40, wrongCount: 0, nextReviewAt: new Date(Date.now() - 60_000) });
    await setFamiliarity(w.id, "familiar");
    const session = await insertSpellingSession(testerId, w.id, w.word);
    const res = await submitAnswer({ sessionId: session.id, index: 0, answer: "zzz-nope", responseMs: 5000, usedHint: false });
    expect(res.correct).toBe(false);
    expect(res.reward.coins).toBe(0);
    expect(res.reward.xp).toBe(0);
    const p = await progressOf(w.id);
    expect(p!.known).toBe(true);
    expect(p!.wrongCount).toBe(0);
    expect(p!.proficiency).toBe(40);
  });

  it("不存在的词标熟悉 / 恢复：setFamiliarity 报错，restoreKnownWord 返回 false", async () => {
    await expect(setFamiliarity(999999999, "familiar")).rejects.toThrow("单词已被删除");
    expect(await restoreKnownWord(999999999)).toBe(false);
  });
});
