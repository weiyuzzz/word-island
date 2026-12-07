import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { and, eq, sql } from "drizzle-orm";
import { db, pool } from "@/db";
import { decks, players, studySessions, wordProgress, words } from "@/db/schema";
import type { QuestionRecord, SessionKind, WordStatus } from "@/lib/types";
import { createUserAccount } from "../auth";
import { getStats } from "../dashboard";
import { ensureSeeded, resetSeededFlagForTest } from "../player";
import { __setUserForTest } from "../test-session";
import { createSession, finishSession, setFamiliarity, submitAnswer } from "../study";
import { getWords } from "../vocab";

/**
 * Issue #168（P3 打包 A）服务端验收：A-7（服务端）、A-8、A-9、A-10。
 * A-11 因子任务约束（不得改 src/server/reading.ts）未修，无对应测试；
 * D-2/D-3 是注释修正（行为已由 precise-fetch.test.ts 的 11 题断言锁定）；
 * D-5/D-8/D-9/D-10 在组件测试里锁定；A-7 纯函数、A-12、D-9 纯函数、D-11
 * 在 lib 测试里锁定。本文件只在测试库（TEST_DATABASE_URL 指定的 *_test 库）上跑。
 */

// A-10：对 "@/db" 的 db.select 做计数代理，锁“wrong / weak 建会话不跑 due/fresh 查询”。
// 只包一层计数，底层仍是真实测试库；其余导出（pool 等）原样透传。
// 只计直接调用方在 study.ts / dashboard.ts 里的 select——currentUserId（session.ts）
// 的会话查询与 prefetchAudioInBackground（audio.ts）的后台 hasAudio 查询不计入，
// 后者是悬空 promise、完成时机不定，直接全量计数会抖。
const COUNT_KEY = "__packA168SelectCount";
function resetSelectCount() {
  (globalThis as Record<string, unknown>)[COUNT_KEY] = 0;
}
function selectCount(): number {
  return ((globalThis as Record<string, unknown>)[COUNT_KEY] as number) ?? 0;
}

vi.mock("@/db", async (importOriginal) => {
  const mod = await importOriginal<typeof import("@/db")>();
  const proxy = new Proxy(mod.db, {
    get(target, prop, receiver) {
      if (prop === "select") {
        return (...args: unknown[]) => {
          // Error 栈第 1 帧（[2] 行）即 db.select 的直接调用方
          const caller = (new Error().stack ?? "").split("\n")[2] ?? "";
          if (caller.includes("/study.ts:") || caller.includes("/dashboard.ts:")) {
            const g = globalThis as Record<string, unknown>;
            g["__packA168SelectCount"] = (((g["__packA168SelectCount"] as number) ?? 0) + 1);
          }
          return (target.select as (...a: unknown[]) => unknown)(...args);
        };
      }
      return Reflect.get(target, prop, receiver);
    },
  });
  return { ...mod, db: proxy };
});

async function resetDb() {
  await ensureSeeded();
  await db.execute(sql`truncate table review_logs, word_progress, study_sessions, daily_stats, task_claims, achievements, buildings, words, decks, players, explorations, exploration_events, player_quests, inventory, purchases, region_progress, article_deliveries, article_highlights, article_notes, island_raids, articles, word_audio, dictionary_entries, sessions, users restart identity cascade`);
  resetSeededFlagForTest();
  __setUserForTest(null);
}

interface SeedDef {
  word: string;
  wrongCount?: number;
  status?: WordStatus;
  known?: boolean;
  conquered?: boolean;
  nextReviewAt?: Date | null;
  weight?: number;
  spellStreak?: number;
  reviewStreak?: number;
}

/** 插一组受控的词 + 进度行，返回 word → id */
async function seedWords(userId: number, deckName: string, defs: SeedDef[]): Promise<Map<string, number>> {
  const [deck] = await db.insert(decks).values({ userId, name: deckName, kind: "custom" }).returning();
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
      status: d.status ?? "learning",
      proficiency: 50,
      streak: 3,
      correctCount: 5,
      wrongCount: d.wrongCount ?? 0,
      lapses: 0,
      intervalMinutes: 1440,
      weight: d.weight ?? 1.5,
      spellStreak: d.spellStreak ?? 0,
      reviewStreak: d.reviewStreak ?? 0,
      conquered: d.conquered ?? false,
      known: d.known ?? false,
      lastReviewedAt: new Date(),
      nextReviewAt: d.nextReviewAt ?? new Date(Date.now() - 60_000),
    });
  }
  return ids;
}

/** 插只有词、没有进度行的全新词，返回 word → id */
async function seedFreshWords(userId: number, deckName: string, list: string[]): Promise<Map<string, number>> {
  const [deck] = await db.insert(decks).values({ userId, name: deckName, kind: "custom" }).returning();
  const ids = new Map<string, number>();
  for (const w of list) {
    const [row] = await db
      .insert(words)
      .values({ userId, deckId: deck.id, word: w, wordKey: w.toLowerCase(), meaning: `${w}的意思`, example: "", translation: "" })
      .returning();
    ids.set(w, row.id);
  }
  return ids;
}

/** 直接插一行多题会话（createSession 的抽样不可控时用，仿 familiarity.test.ts） */
async function insertSession(userId: number, entries: { id: number; word: string }[], kind: SessionKind = "mixed") {
  const questions: QuestionRecord[] = entries.map((e) => ({
    wordId: e.id,
    mode: "en2zh",
    options: [`${e.word}的意思`],
    correct: `${e.word}的意思`,
    prompt: null,
    isNew: true,
    answered: false,
    wasCorrect: null,
  }));
  const [session] = await db
    .insert(studySessions)
    .values({ userId, deckId: null, deckName: "全部词库", kind, questions, total: questions.length })
    .returning();
  return session;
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

async function progressOf(wordId: number) {
  const [p] = await db.select().from(wordProgress).where(eq(wordProgress.wordId, wordId));
  return p ?? null;
}

async function playerOf(userId: number) {
  const [p] = await db.select().from(players).where(eq(players.userId, userId));
  return p!;
}

describe("Issue #168 数据逻辑 P3 打包 A（服务端）", () => {
  afterAll(async () => {
    await resetDb();
    await pool.end();
  });

  describe("A-7（服务端）：用了提示的拼对不计 s", () => {
    let testerId = 0;
    let ids = new Map<string, number>();

    beforeAll(async () => {
      await resetDb();
      await ensureSeeded();
      const user = await createUserAccount("packa168a7", "test123456");
      testerId = user.id;
      __setUserForTest(user.id);
      ids = await seedWords(testerId, "A7测试", [
        { word: "a7hint", wrongCount: 1, spellStreak: 2, reviewStreak: 3 },
        { word: "a7clean", wrongCount: 1, spellStreak: 2, reviewStreak: 3 },
      ]);
    });

    it("用了提示答对：quality=1，s 不增、k 推进", async () => {
      const wordId = ids.get("a7hint")!;
      const session = await insertSpellingSession(testerId, wordId, "a7hint");
      const res = await submitAnswer({ sessionId: session.id, index: 0, answer: "a7hint", responseMs: 1200, usedHint: true });
      expect(res.correct).toBe(true);
      expect(res.quality).toBe(1);
      const after = await progressOf(wordId);
      expect(after!.spellStreak).toBe(2);
      expect(after!.reviewStreak).toBe(4);
      expect(after!.weight).toBe(1.5);
    });

    it("对照：无提示答对：quality=2，s 照常 +1", async () => {
      const wordId = ids.get("a7clean")!;
      const session = await insertSpellingSession(testerId, wordId, "a7clean");
      const res = await submitAnswer({ sessionId: session.id, index: 0, answer: "a7clean", responseMs: 1200, usedHint: false });
      expect(res.correct).toBe(true);
      expect(res.quality).toBe(2);
      const after = await progressOf(wordId);
      expect(after!.spellStreak).toBe(3);
      expect(after!.reviewStreak).toBe(4);
    });
  });

  describe("A-8：全场已知词作答，结算不发完成奖励", () => {
    let testerId = 0;

    beforeAll(async () => {
      await resetDb();
      await ensureSeeded();
      const user = await createUserAccount("packa168a8", "test123456");
      testerId = user.id;
      __setUserForTest(user.id);
    });

    it("答完后把 5 个词全标熟悉：完成奖励为 0，玩家金币不变", async () => {
      const list = ["a8all1", "a8all2", "a8all3", "a8all4", "a8all5"];
      const ids = await seedFreshWords(testerId, "A8全熟悉", list);
      const session = await insertSession(
        testerId,
        list.map((w) => ({ id: ids.get(w)!, word: w })),
      );
      for (let i = 0; i < list.length; i++) {
        const res = await submitAnswer({ sessionId: session.id, index: i, answer: `${list[i]}的意思`, responseMs: 1200, usedHint: false });
        expect(res.correct).toBe(true);
      }
      for (const w of list) await setFamiliarity(ids.get(w)!, "familiar");
      const before = await playerOf(testerId);
      const summary = await finishSession(session.id);
      expect(summary.answered).toBe(5);
      expect(summary.correct).toBe(5);
      expect(summary.bonusCoins).toBe(0);
      expect(summary.bonusXp).toBe(0);
      expect(summary.bonusReasons).toEqual([]);
      const after = await playerOf(testerId);
      expect(after.coins).toBe(before.coins);
      expect(after.xp).toBe(before.xp);
    });

    it("对照：只标熟悉其中 4 个：完成奖励照常发", async () => {
      const list = ["a8part1", "a8part2", "a8part3", "a8part4", "a8part5"];
      const ids = await seedFreshWords(testerId, "A8部分熟悉", list);
      const session = await insertSession(
        testerId,
        list.map((w) => ({ id: ids.get(w)!, word: w })),
      );
      for (let i = 0; i < list.length; i++) {
        const res = await submitAnswer({ sessionId: session.id, index: i, answer: `${list[i]}的意思`, responseMs: 1200, usedHint: false });
        expect(res.correct).toBe(true);
      }
      for (const w of list.slice(0, 4)) await setFamiliarity(ids.get(w)!, "familiar");
      const summary = await finishSession(session.id);
      // 5 题全对：完成 10+15，正确率 100% ≥80% 再 +8+8；题数 <10，无全对额外奖
      expect(summary.bonusCoins).toBe(18);
      expect(summary.bonusXp).toBe(23);
      expect(summary.bonusReasons.length).toBeGreaterThan(0);
    });
  });

  describe("A-9：熟悉词不算回未学习", () => {
    let testerId = 0;

    beforeAll(async () => {
      await resetDb();
      await ensureSeeded();
      const user = await createUserAccount("packa168a9", "test123456");
      testerId = user.id;
      __setUserForTest(user.id);
    });

    it("标熟悉一个新词：statusCounts.new 与 getWords(new) 各减 1", async () => {
      const ids = await seedFreshWords(testerId, "A9测试", ["a9known"]);
      const wordId = ids.get("a9known")!;
      const statsBefore = await getStats();
      const wordsBefore = await getWords({ deckId: null, status: "new", q: "a9known" });
      expect(wordsBefore.total).toBe(1);
      await setFamiliarity(wordId, "familiar");
      const statsAfter = await getStats();
      expect(statsAfter.statusCounts.new).toBe(statsBefore.statusCounts.new - 1);
      const wordsAfter = await getWords({ deckId: null, status: "new", q: "a9known" });
      expect(wordsAfter.total).toBe(0);
      // 统计页熟悉列表里能看到它（不是凭空消失）
      expect(statsAfter.knownWords.map((w) => w.id)).toContain(wordId);
    });
  });

  describe("A-10：wrong / weak 建会话不跑 due/fresh 查询", () => {
    let testerId = 0;
    let ids = new Map<string, number>();

    beforeAll(async () => {
      await resetDb();
      await ensureSeeded();
      const user = await createUserAccount("packa168a10", "test123456");
      testerId = user.id;
      __setUserForTest(user.id);
      ids = await seedWords(testerId, "A10测试", [
        { word: "a10w1", wrongCount: 3, status: "learning" },
        { word: "a10w2", wrongCount: 2, status: "learning" },
        { word: "a10w3", wrongCount: 1, status: "learning" },
      ]);
    });

    it("wrong 会话：只有 wrong 抽样 + 干扰项池 id 取样 + 按 id 取行，共 3 次 select", async () => {
      resetSelectCount();
      const session = await createSession({ deckId: null, kind: "wrong", size: 3 });
      expect(session.questions).toHaveLength(3);
      expect(session.questions.map((q) => q.wordId).sort()).toEqual([...ids.values()].sort());
      // 修复前是 4 次（due + fresh + wrong + 全表 random 池）；修复后 due/fresh 不跑，
      // 池改为 id 取样（id 列表 + 按 id 取行），共 3 次
      expect(selectCount()).toBe(3);
    });

    it("weak 会话：只有 Top 12 查询 + 按 id 取词 + 干扰项池 id 取样 + 按 id 取行，共 4 次 select", async () => {
      resetSelectCount();
      const session = await createSession({ deckId: null, kind: "weak", size: 5 });
      expect(session.questions).toHaveLength(3);
      expect(session.questions.map((q) => q.wordId)).toEqual([ids.get("a10w1")!, ids.get("a10w2")!, ids.get("a10w3")!]);
      // 修复前是 5 次（due + fresh + Top 12 + 按 id 取词 + 全表 random 池）
      expect(selectCount()).toBe(4);
    });
  });
});
