import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { eq, sql } from "drizzle-orm";
import { db, pool } from "@/db";
import { decks, wordProgress, words } from "@/db/schema";
import type { WordStatus } from "@/lib/types";
import { createUserAccount } from "../auth";
import { ensureSeeded, resetSeededFlagForTest } from "../player";
import { __setUserForTest } from "../test-session";
import { countDue, createSession } from "../study";
import { getWords, listDecks } from "../vocab";

/**
 * Issue #153 验收：错题计数与错题抽样口径一致。
 * - 计数侧（countDue / listDecks / getWords(wrongOnly)）与抽样侧
 *   （createSession kind=wrong）统一：已攻克且复查时间在未来
 *   （攻克休整期）的词既不计入错题数，也抽不出来。
 * - 只有 conquered=true 且 nextReviewAt > now 时排除；
 *   conquered=false（无论 nextReviewAt）、nextReviewAt 为空、
 *   nextReviewAt 已到期，都仍计入 / 可抽。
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
  const [deck] = await db.insert(decks).values({ userId, name: "错题计数153", kind: "custom" }).returning();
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

describe("Issue #153：错题计数与错题抽样口径一致", () => {
  afterAll(async () => {
    await resetDb();
    await pool.end();
  });

  describe("全部错词休整时", () => {
    let deckId = 0;

    beforeAll(async () => {
      await resetDb();
      await ensureSeeded();
      const user = await createUserAccount("wrongcount153all", "test123456");
      __setUserForTest(user.id);
      const now = Date.now();
      ({ deckId } = await seedWords(user.id, [
        { word: "wrong153rest1", wrongCount: 5, status: "learning", conquered: true, nextReviewAt: new Date(now + 5 * 24 * 3600 * 1000) },
        { word: "wrong153rest2", wrongCount: 3, status: "learning", conquered: true, nextReviewAt: new Date(now + 10 * 24 * 3600 * 1000) },
        { word: "wrong153rest3", wrongCount: 1, status: "learning", conquered: true, nextReviewAt: new Date(now + 60 * 60 * 1000) },
      ]));
    });

    it("三处计数均为 0，wrong 会话抛错（启动器应显示 0 并禁用）", async () => {
      // 计数侧：全词库与指定词库均为 0
      expect((await countDue(null)).wrong).toBe(0);
      expect((await countDue(deckId)).wrong).toBe(0);
      const decks = await listDecks();
      expect(decks.find((d) => d.id === deckId)!.wrong).toBe(0);
      expect((await getWords({ deckId: null, wrongOnly: true })).total).toBe(0);
      expect((await getWords({ deckId, wrongOnly: true })).total).toBe(0);
      // 抽样侧：同样抽不到，抛错与计数一致，不再出现“显示 N 个错题却点进去报错”
      await expect(createSession({ deckId: null, kind: "wrong", size: 10 })).rejects.toThrow("还没有错题记录");
    });
  });

  describe("部分休整时", () => {
    let deckId = 0;
    let ids = new Map<string, number>();

    beforeAll(async () => {
      await resetDb();
      await ensureSeeded();
      const user = await createUserAccount("wrongcount153part", "test123456");
      __setUserForTest(user.id);
      const now = Date.now();
      ({ deckId, ids } = await seedWords(user.id, [
        { word: "wrong153mix1", wrongCount: 5, status: "learning", conquered: true, nextReviewAt: new Date(now + 5 * 24 * 3600 * 1000) }, // 休整中：不计不抽
        { word: "wrong153mix2", wrongCount: 4, status: "learning", conquered: true, nextReviewAt: new Date(now + 10 * 24 * 3600 * 1000) }, // 休整中：不计不抽
        { word: "wrong153mix3", wrongCount: 3, status: "learning", conquered: true, nextReviewAt: new Date(now - 24 * 3600 * 1000) }, // 攻克已到期：计入可抽
        { word: "wrong153mix4", wrongCount: 2, status: "learning", conquered: false, nextReviewAt: new Date(now + 5 * 24 * 3600 * 1000) }, // 未攻克（复查在未来也照常）：计入可抽
        { word: "wrong153mix5", wrongCount: 1, status: "learning" }, // 未攻克已到期：计入可抽
      ]));
    });

    it("显示数与可抽题数一致（三处计数 = wrong 会话实际题数）", async () => {
      const eligible = ["wrong153mix3", "wrong153mix4", "wrong153mix5"].map((w) => ids.get(w)!).sort();
      // 三处计数一致，均为 3（不是 5）
      expect((await countDue(null)).wrong).toBe(3);
      expect((await countDue(deckId)).wrong).toBe(3);
      expect((await listDecks()).find((d) => d.id === deckId)!.wrong).toBe(3);
      expect((await getWords({ deckId: null, wrongOnly: true })).total).toBe(3);
      expect((await getWords({ deckId, wrongOnly: true })).items.map((w) => w.id).sort()).toEqual(eligible);
      // 抽样侧：size=10 也只抽出 3 题，且恰好是计入的那 3 个
      const session = await createSession({ deckId: null, kind: "wrong", size: 10 });
      expect(session.questions).toHaveLength(3);
      expect(session.questions.map((q) => q.wordId).sort()).toEqual(eligible);
    });
  });

  describe("边界口径", () => {
    let deckId = 0;

    beforeAll(async () => {
      await resetDb();
      await ensureSeeded();
      const user = await createUserAccount("wrongcount153edge", "test123456");
      __setUserForTest(user.id);
      const now = Date.now();
      ({ deckId } = await seedWords(user.id, [
        { word: "wrong153edge1", wrongCount: 2, status: "learning", conquered: true, nextReviewAt: null }, // 攻克但无复查时间：可抽，计入
        { word: "wrong153edge2", wrongCount: 99, status: "learning", known: true }, // 已标熟悉：不计不抽（#98 口径不变）
        { word: "wrong153edge3", wrongCount: 0, status: "learning" }, // 没答错过：不计不抽
        { word: "wrong153edge4", wrongCount: 1, status: "learning", conquered: true, nextReviewAt: new Date(now + 24 * 3600 * 1000) }, // 休整中：不计不抽
      ]));
    });

    it("conquered=true 但 nextReviewAt 为空仍计入；known / wrongCount=0 的词不计入", async () => {
      expect((await countDue(null)).wrong).toBe(1);
      expect((await countDue(deckId)).wrong).toBe(1);
      expect((await listDecks()).find((d) => d.id === deckId)!.wrong).toBe(1);
      const listed = await getWords({ deckId: null, wrongOnly: true });
      expect(listed.total).toBe(1);
      expect(listed.items).toHaveLength(1);
      const session = await createSession({ deckId: null, kind: "wrong", size: 10 });
      expect(session.questions).toHaveLength(1);
      expect(session.questions[0].wordId).toBe(listed.items[0].id);
    });
  });
});
