import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { eq, sql } from "drizzle-orm";
import { db, pool } from "@/db";
import { decks, players, reviewLogs, studySessions, wordProgress, words } from "@/db/schema";
import { daysUntilReview } from "@/lib/utils";
import type { WordStatus } from "@/lib/types";
import { createUserAccount } from "../auth";
import { getStats, getWeakWords, isConqueredResting } from "../dashboard";
import { ensureSeeded, resetSeededFlagForTest } from "../player";
import { __setUserForTest } from "../test-session";
import { countDue, createSession, submitAnswer } from "../study";

/**
 * Issue #105 验收：薄弱词精确复习。
 * - 取题 = 统计页 Top 12 的集合与顺序（共享 getWeakWords，字面一致）
 * - 跳过攻克未到期词，不补位；攻克已到期仍在内；known 的词不在内
 * - 两次运行顺序相同（无 shuffle）；与 kind=wrong 的加权随机抽样不同
 * - 0 个可复习时抛友好错误，不回落到 mixed
 * - 精确会话答题计入统计 / SRS（不像 wrong 那样 practice-only）
 * - weak_dictation：同一套 Top 12 集合与顺序，全部题目为听写，结算同样计入统计 / SRS；
 *   0 个可复习时同样抛友好错误
 * - 「N天后复查」天数计算（向上取整）
 * 本文件只在测试库（TEST_DATABASE_URL 指定的 *_test 库）上跑；beforeAll 会先把库里全部表清空。
 */
async function resetDb() {
  await ensureSeeded();
  await db.execute(sql`truncate table review_logs, word_progress, study_sessions, daily_stats, task_claims, achievements, buildings, words, decks, players, explorations, exploration_events, player_quests, inventory, purchases, region_progress, article_deliveries, article_highlights, article_notes, island_raids, articles, word_audio, dictionary_entries, sessions, users restart identity cascade`);
  resetSeededFlagForTest();
  __setUserForTest(null);
}

interface SeedDef {
  word: string;
  wrongCount: number;
  status: WordStatus;
  proficiency?: number;
  known?: boolean;
  conquered?: boolean;
  nextReviewAt?: Date | null;
}

/** 插一组受控的词 + 进度行，返回 word → id */
async function seedWords(userId: number, defs: SeedDef[]): Promise<Map<string, number>> {
  const [deck] = await db.insert(decks).values({ userId, name: "薄弱测试", kind: "custom" }).returning();
  const ids = new Map<string, number>();
  for (const d of defs) {
    const [w] = await db
      .insert(words)
      .values({ userId, deckId: deck.id, word: d.word, wordKey: d.word.toLowerCase(), meaning: `${d.word}的意思`, example: "", translation: "" })
      .returning();
    ids.set(d.word, w.id);
    await db.insert(wordProgress).values({
      userId,
      wordId: w.id,
      status: d.status,
      proficiency: d.proficiency ?? 50,
      streak: 3,
      correctCount: 5,
      wrongCount: d.wrongCount,
      lapses: 0,
      intervalMinutes: 1440,
      weight: 1.5,
      spellStreak: 2,
      reviewStreak: 3,
      conquered: d.conquered ?? false,
      known: d.known ?? false,
      lastReviewedAt: new Date(),
      nextReviewAt: d.nextReviewAt ?? new Date(Date.now() - 60_000),
    });
  }
  return ids;
}

async function progressOf(wordId: number) {
  const [p] = await db.select().from(wordProgress).where(eq(wordProgress.wordId, wordId));
  return p ?? null;
}

describe("Issue #105：精确取词模式", () => {
  let testerId = 0;
  let ids = new Map<string, number>();
  // A1..A13：wrongCount 13..1，Top 12 = A1..A12；A3 攻克休整中，A5 攻克已到期
  const top12Words = Array.from({ length: 12 }, (_, i) => `weak105a${String(i + 1).padStart(2, "0")}`);
  const expectedEligible = [
    "weak105a01",
    "weak105a02",
    "weak105a04",
    "weak105a05",
    "weak105a06",
    "weak105a07",
    "weak105a08",
    "weak105a09",
    "weak105a10",
    "weak105a11",
    "weak105a12",
  ];

  beforeAll(async () => {
    await resetDb();
    await ensureSeeded();
    const user = await createUserAccount("precise105", "test123456");
    testerId = user.id;
    __setUserForTest(user.id);
    const now = Date.now();
    const defs: SeedDef[] = top12Words.map((w, i) => ({
      word: w,
      wrongCount: 13 - (i + 1) + 1, // A1=13 … A12=2
      status: "learning" as WordStatus,
      ...(w === "weak105a03" ? { conquered: true, nextReviewAt: new Date(now + 5 * 24 * 3600 * 1000) } : {}),
      ...(w === "weak105a05" ? { conquered: true, nextReviewAt: new Date(now - 24 * 3600 * 1000) } : {}),
    }));
    defs.push({ word: "weak105a13", wrongCount: 1, status: "learning" }); // 第 13 名，不进 Top 12
    defs.push({ word: "weak105known", wrongCount: 99, status: "learning", known: true }); // 已标熟悉，不进 Top 12
    defs.push({ word: "weak105new", wrongCount: 50, status: "new" }); // 新词，不进 Top 12
    ids = await seedWords(testerId, defs);
  });

  afterAll(async () => {
    await resetDb();
    await pool.end();
  });

  it("Top 12 共享查询：集合与顺序一致，known / 新词不在内，带 conquered + nextReviewAt", async () => {
    const weak = await getWeakWords(testerId);
    expect(weak.map((w) => w.word)).toEqual(top12Words);
    expect(weak.every((w) => w.conquered !== undefined && "nextReviewAt" in w)).toBe(true);
    const resting = weak.find((w) => w.word === "weak105a03")!;
    expect(resting.conquered).toBe(true);
    expect(resting.nextReviewAt).not.toBeNull();
    // 统计页 getStats 用同一份查询：结果一致
    const stats = await getStats();
    expect(stats.weakWords.map((w) => w.word)).toEqual(top12Words);
    expect(stats.weakWords.find((w) => w.word === "weak105a03")!.conquered).toBe(true);
  });

  it("精确会话 = Top 12 去掉攻克未到期词，不补位、不截断、顺序不变、两次运行相同", async () => {
    const first = await createSession({ deckId: null, kind: "weak", size: 5 });
    expect(first.kind).toBe("weak");
    expect(first.deckName).toBe("全部词库");
    // size=5 也不截断：一节 11 题（12 − 1 个休整中）
    expect(first.questions).toHaveLength(11);
    const firstWords = first.questions.map((q) => q.wordId);
    expect(firstWords).toEqual(expectedEligible.map((w) => ids.get(w)!));
    // Top 12 之外的词（第 13 名）没有补进来
    expect(firstWords).not.toContain(ids.get("weak105a13"));
    // 攻克已到期的 A5 仍在内
    expect(firstWords).toContain(ids.get("weak105a05"));
    const second = await createSession({ deckId: null, kind: "weak", size: 10 });
    expect(second.questions.map((q) => q.wordId)).toEqual(firstWords);
  });

  it("忽略 deckId：传了词库 id 仍是全词库 Top 12", async () => {
    const [deck] = await db.select().from(decks).where(eq(decks.userId, testerId)).limit(1);
    const session = await createSession({ deckId: deck.id, kind: "weak", size: 10 });
    expect(session.deckName).toBe("全部词库");
    expect(session.questions).toHaveLength(11);
    expect(session.questions.map((q) => q.wordId)).toEqual(expectedEligible.map((w) => ids.get(w)!));
  });

  it("与 kind=wrong 的区别：wrong 是加权随机抽样（按 size 截断），weak 是确定的 Top 12", async () => {
    const wrong = await createSession({ deckId: null, kind: "wrong", size: 10 });
    expect(wrong.questions).toHaveLength(10);
    const pool = new Set(expectedEligible.map((w) => ids.get(w)!).concat([ids.get("weak105a13")!, ids.get("weak105new")!]));
    // wrong 池含第 13 名与新词 weak105new（wrong 分支不过滤 status），不含休整中的 A3 与 known 词
    expect(wrong.questions.every((q) => pool.has(q.wordId))).toBe(true);
    expect(wrong.questions.map((q) => q.wordId)).not.toContain(ids.get("weak105a03"));
    expect(wrong.questions.map((q) => q.wordId)).not.toContain(ids.get("weak105known"));
    const weak = await createSession({ deckId: null, kind: "weak", size: 10 });
    expect(weak.questions.map((q) => q.wordId)).toEqual(expectedEligible.map((w) => ids.get(w)!));
  });

  it("精确会话答题计入统计 / SRS，wrong 会话不计", async () => {
    const weak = await createSession({ deckId: null, kind: "weak", size: 10 });
    const [stored] = await db.select().from(studySessions).where(eq(studySessions.id, weak.id));
    const q0 = stored.questions[0];
    const before = await progressOf(q0.wordId);
    const [playerBefore] = await db.select().from(players).where(eq(players.userId, testerId));
    const res = await submitAnswer({ sessionId: weak.id, index: 0, answer: q0.correct, responseMs: 1200, usedHint: false });
    expect(res.correct).toBe(true);
    const after = await progressOf(q0.wordId);
    expect(after!.proficiency).toBeGreaterThan(before!.proficiency);
    const logs = await db.select().from(reviewLogs).where(eq(reviewLogs.wordId, q0.wordId));
    expect(logs.length).toBeGreaterThanOrEqual(1);
    const [playerAfter] = await db.select().from(players).where(eq(players.userId, testerId));
    expect(playerAfter.totalAnswered).toBe(playerBefore.totalAnswered + 1);

    // 对照：wrong 会话答对也不动进度、不记日志、不计玩家统计
    const wrong = await createSession({ deckId: null, kind: "wrong", size: 5 });
    const [wrongStored] = await db.select().from(studySessions).where(eq(studySessions.id, wrong.id));
    const wq0 = wrongStored.questions[0];
    const wBefore = await progressOf(wq0.wordId);
    const wLogsBefore = await db.select().from(reviewLogs).where(eq(reviewLogs.wordId, wq0.wordId));
    const wRes = await submitAnswer({ sessionId: wrong.id, index: 0, answer: wq0.correct, responseMs: 1200, usedHint: false });
    expect(wRes.correct).toBe(true);
    const wAfter = await progressOf(wq0.wordId);
    expect(wAfter!.proficiency).toBe(wBefore!.proficiency);
    const wLogsAfter = await db.select().from(reviewLogs).where(eq(reviewLogs.wordId, wq0.wordId));
    expect(wLogsAfter.length).toBe(wLogsBefore.length);
    const [playerFinal] = await db.select().from(players).where(eq(players.userId, testerId));
    expect(playerFinal.totalAnswered).toBe(playerAfter.totalAnswered);
  });

  it("weak_dictation：同一套 Top 12 集合与顺序，全部题目为听写，存库 deckId 为 null", async () => {
    const session = await createSession({ deckId: null, kind: "weak_dictation", size: 10 });
    expect(session.kind).toBe("weak_dictation");
    expect(session.deckName).toBe("全部词库");
    // 与 kind=weak 同一套 eligible 集合与顺序（11 题，A3 休整中不补位）
    expect(session.questions).toHaveLength(11);
    expect(session.questions.map((q) => q.wordId)).toEqual(expectedEligible.map((w) => ids.get(w)!));
    expect(session.questions.every((q) => q.mode === "dictation")).toBe(true);
    const [stored] = await db.select().from(studySessions).where(eq(studySessions.id, session.id));
    expect(stored.kind).toBe("weak_dictation");
    expect(stored.deckId).toBeNull();
  });

  it("weak_dictation 答题计入统计 / SRS（不在 practice-only 里，与 weak 一致）", async () => {
    const session = await createSession({ deckId: null, kind: "weak_dictation", size: 10 });
    const [stored] = await db.select().from(studySessions).where(eq(studySessions.id, session.id));
    const q0 = stored.questions[0];
    const before = await progressOf(q0.wordId);
    const [playerBefore] = await db.select().from(players).where(eq(players.userId, testerId));
    const [logsBefore] = await db.select({ count: sql<number>`count(*)::int` }).from(reviewLogs).where(eq(reviewLogs.wordId, q0.wordId));
    const res = await submitAnswer({ sessionId: session.id, index: 0, answer: q0.correct, responseMs: 1200, usedHint: false });
    expect(res.correct).toBe(true);
    expect(res.reward.coins).toBeGreaterThan(0);
    const after = await progressOf(q0.wordId);
    expect(after!.proficiency).toBeGreaterThan(before!.proficiency);
    const [logsAfter] = await db.select({ count: sql<number>`count(*)::int` }).from(reviewLogs).where(eq(reviewLogs.wordId, q0.wordId));
    expect(logsAfter.count).toBe(logsBefore.count + 1);
    const [playerAfter] = await db.select().from(players).where(eq(players.userId, testerId));
    expect(playerAfter.totalAnswered).toBe(playerBefore.totalAnswered + 1);
  });

  it("countDue 不受精确模式影响（wrong 计数口径与抽样一致，Issue #153）", async () => {
    const totals = await countDue(null);
    // 14 个错词 − 休整中的 A3 − a01：a01 在前面两个用例各答对一次（weak 的 en2zh
    // 使 k 3→4，weak_dictation 的听写使 s 2→3、k 4→5），触发攻克（k=5 且 s≥3，
    // srs.ts applyWeightReview），conquered=true、21 天后复查，进入休整期，
    // 故也不再计入 wrong 总数；抽样侧同样抽不到它，两边一致
    expect(totals.wrong).toBe(12);
  });

  it("weak 会话存库 deckId 为 null（MF-3），deckName 仍为「全部词库」", async () => {
    const [deck] = await db.select().from(decks).where(eq(decks.userId, testerId)).limit(1);
    const session = await createSession({ deckId: deck.id, kind: "weak", size: 10 });
    const [stored] = await db.select().from(studySessions).where(eq(studySessions.id, session.id));
    expect(stored.deckId).toBeNull();
    expect(stored.deckName).toBe("全部词库");
    // 对照：普通会话仍存传入的 deckId，只有 weak 置 null
    const mixed = await createSession({ deckId: deck.id, kind: "mixed", size: 5 });
    const [mixedStored] = await db.select().from(studySessions).where(eq(studySessions.id, mixed.id));
    expect(mixedStored.deckId).toBe(deck.id);
  });

  describe("0 个可复习时", () => {
    beforeAll(async () => {
      await resetDb();
      await ensureSeeded();
      const user = await createUserAccount("precise105empty", "test123456");
      __setUserForTest(user.id);
      const now = Date.now();
      await seedWords(user.id, [
        { word: "weak105rest1", wrongCount: 5, status: "learning", conquered: true, nextReviewAt: new Date(now + 3 * 24 * 3600 * 1000) },
        { word: "weak105rest2", wrongCount: 4, status: "learning", conquered: true, nextReviewAt: new Date(now + 10 * 24 * 3600 * 1000) },
      ]);
    });

    it("抛友好错误，不回落到 mixed", async () => {
      await expect(createSession({ deckId: null, kind: "weak", size: 10 })).rejects.toThrow("薄弱词都在攻克休整期，稍后再来");
    });

    it("weak_dictation 同样抛友好错误，不回落", async () => {
      await expect(createSession({ deckId: null, kind: "weak_dictation", size: 10 })).rejects.toThrow("薄弱词都在攻克休整期，稍后再来");
    });
  });

  describe("wrongCount 与 proficiency 并列时（MF-1）", () => {
    let tieUserId = 0;
    let tieIds = new Map<string, number>();
    const tieWords = Array.from({ length: 14 }, (_, i) => `weak105tie${String(i + 1).padStart(2, "0")}`);

    beforeAll(async () => {
      await resetDb();
      await ensureSeeded();
      const user = await createUserAccount("precise105tie", "test123456");
      tieUserId = user.id;
      __setUserForTest(user.id);
      // 14 个词 wrongCount 全为 5，proficiency 全为 50（seedWords 固定值）：
      // 前两键完全并列，只有 id（插入顺序）能区分，决胜键 asc(words.id)
      // 应使 Top 12 稳定为前 12 个
      tieIds = await seedWords(
        tieUserId,
        tieWords.map((w) => ({ word: w, wrongCount: 5, status: "learning" as WordStatus })),
      );
    });

    it("两次 getWeakWords 顺序一致，且为 id 升序（前 12 个），第 13/14 名不进 Top 12", async () => {
      const first = await getWeakWords(tieUserId);
      const second = await getWeakWords(tieUserId);
      expect(first.map((w) => w.word)).toEqual(tieWords.slice(0, 12));
      expect(second.map((w) => w.word)).toEqual(first.map((w) => w.word));
      expect(first.map((w) => w.id)).toEqual(tieWords.slice(0, 12).map((w) => tieIds.get(w)!));
      expect(first.map((w) => w.word)).not.toContain("weak105tie13");
      expect(first.map((w) => w.word)).not.toContain("weak105tie14");
    });

    it("两次精确会话题目顺序一致，Top 12 集合稳定", async () => {
      const first = await createSession({ deckId: null, kind: "weak", size: 10 });
      const second = await createSession({ deckId: null, kind: "weak", size: 10 });
      expect(first.questions).toHaveLength(12);
      expect(first.questions.map((q) => q.wordId)).toEqual(tieWords.slice(0, 12).map((w) => tieIds.get(w)!));
      expect(second.questions.map((q) => q.wordId)).toEqual(first.questions.map((q) => q.wordId));
    });
  });

  describe("Top 12 为空时（MF-2）", () => {
    let emptyUserId = 0;

    beforeAll(async () => {
      await resetDb();
      await ensureSeeded();
      const user = await createUserAccount("precise105emptytop", "test123456");
      emptyUserId = user.id;
      __setUserForTest(user.id);
      // 全是新词：有词，但一个薄弱词都没有
      await seedWords(user.id, [
        { word: "weak105fresh1", wrongCount: 0, status: "new" },
        { word: "weak105fresh2", wrongCount: 0, status: "new" },
      ]);
    });

    it("全是新词时 Top 12 为空，抛「还没有薄弱词」，不是休整期文案", async () => {
      expect(await getWeakWords(emptyUserId)).toEqual([]);
      await expect(createSession({ deckId: null, kind: "weak", size: 10 })).rejects.toThrow("还没有薄弱词");
      await expect(createSession({ deckId: null, kind: "weak", size: 10 })).rejects.not.toThrow("攻克休整期");
      await expect(createSession({ deckId: null, kind: "weak_dictation", size: 10 })).rejects.toThrow("还没有薄弱词");
    });

    it("全新词库（一个词都没有）时同样抛「还没有薄弱词」", async () => {
      const user = await createUserAccount("precise105nowords", "test123456");
      __setUserForTest(user.id);
      await expect(createSession({ deckId: null, kind: "weak", size: 10 })).rejects.toThrow("还没有薄弱词");
    });
  });

  describe("Issue #166：Top 12 排除 mastered 与 wrongCount=0 的词（裁决 A）", () => {
    let user166Id = 0;
    let ids166 = new Map<string, number>();

    beforeAll(async () => {
      await resetDb();
      await ensureSeeded();
      const user = await createUserAccount("precise166", "test123456");
      user166Id = user.id;
      __setUserForTest(user.id);
      ids166 = await seedWords(user.id, [
        // D-1 原场景：已掌握、熟练度 100、历史错 8 次——旧过滤下 wrongCount 排第一，会永久占位
        { word: "weak166mastered", wrongCount: 8, status: "mastered", proficiency: 100 },
        // 被它压住的在学词：错 3 次、熟练度 20，旧过滤下排在 mastered 之后
        { word: "weak166weak1", wrongCount: 3, status: "learning", proficiency: 20 },
        // D-4 原场景：从未答错的在学词，旧过滤下词库小时会以“薄弱词”上榜
        { word: "weak166zero", wrongCount: 0, status: "learning", proficiency: 10 },
        { word: "weak166review", wrongCount: 6, status: "review", proficiency: 60 },
        { word: "weak166a", wrongCount: 5, status: "learning" },
        { word: "weak166b", wrongCount: 4, status: "learning" },
        { word: "weak166c", wrongCount: 2, status: "learning" },
      ]);
    });

    it("mastered 高错次词与 wrongCount=0 的词不进榜；正常薄弱词按 wrongCount DESC 进榜", async () => {
      const weak = await getWeakWords(user166Id);
      expect(weak.map((w) => w.word)).toEqual(["weak166review", "weak166a", "weak166b", "weak166weak1", "weak166c"]);
      expect(weak.map((w) => w.word)).not.toContain("weak166mastered");
      expect(weak.map((w) => w.word)).not.toContain("weak166zero");
      expect(weak.every((w) => w.wrongCount > 0)).toBe(true);
      // 统计页 getStats 用同一份查询：结果一致
      const stats = await getStats();
      expect(stats.weakWords.map((w) => w.word)).toEqual(["weak166review", "weak166a", "weak166b", "weak166weak1", "weak166c"]);
      expect(ids166.get("weak166mastered")).toBeDefined();
      expect(ids166.get("weak166zero")).toBeDefined();
    });

    it("精确会话同样排除这两类词，题目为剩余 5 个且顺序不变", async () => {
      const session = await createSession({ deckId: null, kind: "weak", size: 10 });
      expect(session.questions).toHaveLength(5);
      expect(session.questions.map((q) => q.wordId)).toEqual(
        ["weak166review", "weak166a", "weak166b", "weak166weak1", "weak166c"].map((w) => ids166.get(w)!),
      );
    });

    it("弱听写会话同一套集合与顺序，全部题目为听写（评审可选建议 1）", async () => {
      const session = await createSession({ deckId: null, kind: "weak_dictation", size: 10 });
      expect(session.questions).toHaveLength(5);
      expect(session.questions.map((q) => q.wordId)).toEqual(
        ["weak166review", "weak166a", "weak166b", "weak166weak1", "weak166c"].map((w) => ids166.get(w)!),
      );
      expect(session.questions.every((q) => q.mode === "dictation")).toBe(true);
    });
  });
});

describe("Issue #105：攻克休整判定与天数计算（纯函数）", () => {
  it("isConqueredResting：只在已攻克且复查时间在未来时为真", () => {
    const now = new Date("2026-12-06T12:00:00+08:00");
    const future = new Date("2026-12-11T12:00:00+08:00");
    const past = new Date("2026-12-05T12:00:00+08:00");
    expect(isConqueredResting(true, future, now)).toBe(true);
    expect(isConqueredResting(true, future.toISOString(), now)).toBe(true);
    expect(isConqueredResting(true, past, now)).toBe(false);
    expect(isConqueredResting(false, future, now)).toBe(false);
    expect(isConqueredResting(true, null, now)).toBe(false);
    expect(isConqueredResting(true, future, future)).toBe(false);
  });

  it("daysUntilReview：向上取整，已到期为 0，无时间为 null", () => {
    const now = new Date("2026-12-06T12:00:00+08:00");
    expect(daysUntilReview(new Date("2026-12-06T13:00:00+08:00"), now)).toBe(1);
    expect(daysUntilReview(new Date("2026-12-07T12:00:00+08:00"), now)).toBe(1);
    expect(daysUntilReview(new Date("2026-12-08T00:00:00+08:00"), now)).toBe(2);
    expect(daysUntilReview(new Date("2026-12-05T12:00:00+08:00"), now)).toBe(0);
    expect(daysUntilReview(null, now)).toBeNull();
    expect(daysUntilReview(new Date("2026-12-11T12:00:00+08:00").toISOString(), now)).toBe(5);
  });
});
