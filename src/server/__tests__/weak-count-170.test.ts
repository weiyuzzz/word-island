import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { sql } from "drizzle-orm";
import { db, pool } from "@/db";
import { decks, wordProgress, words } from "@/db/schema";
import type { WordStatus } from "@/lib/types";
import { createUserAccount } from "../auth";
import { ensureSeeded, resetSeededFlagForTest } from "../player";
import { __setUserForTest } from "../test-session";
import { countDue, createSession } from "../study";

/**
 * Issue #170 验收：薄弱词计数与薄弱会话口径一致，启动器显示的薄弱词数
 * 就是实际开出的题数。
 * - countDue.weakEligible = 统计页 Top 12 去掉攻克休整词后的可复习数，
 *   与 createSession kind=weak 的选词同一查询、同一过滤（不补位）。
 * - Top 12 封顶：计数与会话题数均不超过 12；休整词占掉 Top 12 位置时不补位
 *   （封顶用例里 15 个候选只取 12 个：13 个可复习 + 休整词 99 + 已到期攻克词 96，
 *   其中 1 个休整词被去掉，故计数与题数为 11）。
 * - 攻克休整期 / 新词 / 已标熟悉的词都不计入、也开不出来。
 * - weak 全局计数：countDue(deckId) 与 countDue(null) 的 weakEligible 相同；
 *   建 weak 会话时 deckId / size 均被忽略（deckName 恒为“全部词库”）。
 * 本文件只在测试库（TEST_DATABASE_URL 指定的 *_test 库）上跑；每个
 * describe 的 beforeAll 会先把库里全部表清空并建新用户。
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
  known?: boolean;
  conquered?: boolean;
  nextReviewAt?: Date | null;
}

/** 插一组受控的词 + 进度行，返回词库 id 与 word → id */
async function seedWords(userId: number, defs: SeedDef[]): Promise<{ deckId: number; ids: Map<string, number> }> {
  const [deck] = await db.insert(decks).values({ userId, name: "薄弱计数170", kind: "custom" }).returning();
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
      proficiency: 50,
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
  return { deckId: deck.id, ids };
}

describe("Issue #170：薄弱词计数与薄弱会话口径一致", () => {
  afterAll(async () => {
    await resetDb();
    await pool.end();
  });

  describe("Top 12 封顶 + 休整/新词/已知排除", () => {
    let deckId = 0;

    beforeAll(async () => {
      await resetDb();
      await ensureSeeded();
      const user = await createUserAccount("weakcount170cap", "test123456");
      __setUserForTest(user.id);
      const now = Date.now();
      // 13 个可复习词（wrongCount 1..13）+ 4 个应被排除的词：
      // 休整期词 wrongCount 99（按排序本应在 Top 12 之首，但不计入也不开出）、
      // 新词 wrongCount 98、已标熟悉 wrongCount 97、已攻克但已到期 wrongCount 96（计入）
      ({ deckId } = await seedWords(user.id, [
        ...Array.from({ length: 13 }, (_, i) => ({ word: `weak170ok${i + 1}`, wrongCount: i + 1, status: "learning" as WordStatus })),
        { word: "weak170rest", wrongCount: 99, status: "learning", conquered: true, nextReviewAt: new Date(now + 5 * 24 * 3600 * 1000) },
        { word: "weak170new", wrongCount: 98, status: "new" },
        { word: "weak170known", wrongCount: 97, status: "learning", known: true },
        { word: "weak170expired", wrongCount: 96, status: "learning", conquered: true, nextReviewAt: new Date(now - 60_000) },
      ]));
    });

    it("weakEligible 为 11（Top 12 封顶：15 个候选只取 12 个，其中 1 个休整词被去掉且不补位；新词/已知不计，已到期攻克词计入），全库与指定词库计数相同", async () => {
      // Top 12 = {99 休整，96，13..4}，去掉休整词后剩 11 个
      expect((await countDue(null)).weakEligible).toBe(11);
      expect((await countDue(deckId)).weakEligible).toBe(11);
    });

    it("weak 会话实际开出 11 题，与计数一致；deckId / size 被忽略", async () => {
      const session = await createSession({ deckId: null, kind: "weak", size: 10 });
      expect(session.total).toBe(11);
      expect(session.deckName).toBe("全部词库");
      // 指定词库 + size 5 仍开出同样的 11 题（服务端忽略 deckId/size）
      const session2 = await createSession({ deckId, kind: "weak", size: 5 });
      expect(session2.total).toBe(11);
      expect(session2.deckName).toBe("全部词库");
      expect(session2.questions.map((q) => q.wordId).sort()).toEqual(session.questions.map((q) => q.wordId).sort());
    });
  });

  describe("休整词占 Top 12 位置时不补位", () => {
    beforeAll(async () => {
      await resetDb();
      await ensureSeeded();
      const user = await createUserAccount("weakcount170gap", "test123456");
      __setUserForTest(user.id);
      const now = Date.now();
      // 前 3 名（wrongCount 30/29/28）都在攻克休整期，其余 9 个可复习：
      // Top 12 取走 3 个休整词后只剩 9 个可复习，不补位
      await seedWords(user.id, [
        { word: "weak170gaprest1", wrongCount: 30, status: "learning", conquered: true, nextReviewAt: new Date(now + 5 * 24 * 3600 * 1000) },
        { word: "weak170gaprest2", wrongCount: 29, status: "learning", conquered: true, nextReviewAt: new Date(now + 5 * 24 * 3600 * 1000) },
        { word: "weak170gaprest3", wrongCount: 28, status: "learning", conquered: true, nextReviewAt: new Date(now + 5 * 24 * 3600 * 1000) },
        ...Array.from({ length: 9 }, (_, i) => ({ word: `weak170gapok${i + 1}`, wrongCount: i + 1, status: "learning" as WordStatus })),
      ]);
    });

    it("weakEligible 为 9，会话同样只开 9 题", async () => {
      expect((await countDue(null)).weakEligible).toBe(9);
      const session = await createSession({ deckId: null, kind: "weak", size: 10 });
      expect(session.total).toBe(9);
    });
  });

  describe("无可复习薄弱词", () => {
    beforeAll(async () => {
      await resetDb();
      await ensureSeeded();
      const user = await createUserAccount("weakcount170none", "test123456");
      __setUserForTest(user.id);
      const now = Date.now();
      // 只有攻克休整期的词：Top 12 非空，但可复习数为 0
      await seedWords(user.id, [
        { word: "weak170onlyrest1", wrongCount: 5, status: "learning", conquered: true, nextReviewAt: new Date(now + 5 * 24 * 3600 * 1000) },
        { word: "weak170onlyrest2", wrongCount: 3, status: "learning", conquered: true, nextReviewAt: new Date(now + 10 * 24 * 3600 * 1000) },
      ]);
    });

    it("weakEligible 为 0，weak 会话抛休整期友好错误（启动器应禁用该卡片）", async () => {
      expect((await countDue(null)).weakEligible).toBe(0);
      await expect(createSession({ deckId: null, kind: "weak", size: 10 })).rejects.toThrow("薄弱词都在攻克休整期，稍后再来");
    });
  });

  describe("全新用户无任何薄弱词", () => {
    beforeAll(async () => {
      await resetDb();
      await ensureSeeded();
      const user = await createUserAccount("weakcount170empty", "test123456");
      __setUserForTest(user.id);
    });

    it("weakEligible 为 0，weak 会话抛无薄弱词友好错误", async () => {
      expect((await countDue(null)).weakEligible).toBe(0);
      await expect(createSession({ deckId: null, kind: "weak", size: 10 })).rejects.toThrow("还没有薄弱词");
    });
  });
});
