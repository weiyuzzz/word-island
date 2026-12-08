import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { sql } from "drizzle-orm";
import { db, pool } from "@/db";
import { decks, wordProgress, words } from "@/db/schema";
import { createUserAccount } from "../auth";
import { ensureSeeded, resetSeededFlagForTest } from "../player";
import { __setUserForTest } from "../test-session";
import { getGarden } from "../garden";

async function resetDb() {
  // 测试库可能还没有表（首次运行），先建表再清空
  await ensureSeeded();
  await db.execute(
    sql`truncate table review_logs, word_progress, study_sessions, daily_stats, task_claims, achievements, buildings, words, decks, players, explorations, exploration_events, player_quests, inventory, purchases, region_progress, sessions, users restart identity cascade`,
  );
  resetSeededFlagForTest();
  __setUserForTest(null);
}

// 每个阶段 80 个词，共 400 个 correctCount >= 1 的词（超过旧 LIMIT 300）。
// stageOf 判定（src/lib/game/garden-meta.ts）：
// bloom = mastered 且 (streak >= 6 或 proficiency >= 95)
// tree = mastered 其余，或 proficiency >= 85
// sapling = proficiency >= 55；sprout = proficiency >= 25；其余 seed
const STAGE_ROWS = [
  { stage: "bloom", status: "mastered", proficiency: 96, streak: 6 },
  { stage: "tree", status: "mastered", proficiency: 80, streak: 1 },
  { stage: "sapling", status: "learning", proficiency: 60, streak: 2 },
  { stage: "sprout", status: "learning", proficiency: 30, streak: 1 },
  { stage: "seed", status: "learning", proficiency: 10, streak: 0 },
] as const;

describe("花园 LIMIT 300 截断与恒真死分支清理（#23）", () => {
  beforeAll(async () => {
    await resetDb();
    await ensureSeeded();
    const user = await createUserAccount("tester", "test123456");
    __setUserForTest(user.id);

    const [deck] = await db
      .insert(decks)
      .values({ userId: user.id, slug: "garden-test", name: "Garden Test", kind: "custom" })
      .returning();

    const wordRows = [];
    for (let i = 0; i < 400; i++) {
      wordRows.push({
        userId: user.id,
        deckId: deck.id,
        word: `gardenword${i}`,
        wordKey: `garden-${i}`,
        meaning: `含义${i}`,
      });
    }
    // 5 个从未答对的词（correctCount = 0），不应出现在花园里
    for (let i = 0; i < 5; i++) {
      wordRows.push({
        userId: user.id,
        deckId: deck.id,
        word: `unplanted${i}`,
        wordKey: `unplanted-${i}`,
        meaning: `未种下${i}`,
      });
    }
    const inserted = await db.insert(words).values(wordRows).returning();

    const progressRows = inserted.map((w, i) => {
      if (i >= 400) {
        return { userId: user.id, wordId: w.id, status: "learning", proficiency: 0, streak: 0, correctCount: 0, wrongCount: 0 };
      }
      const spec = STAGE_ROWS[Math.floor(i / 80)];
      return {
        userId: user.id,
        wordId: w.id,
        status: spec.status,
        proficiency: spec.proficiency,
        streak: spec.streak,
        correctCount: 1,
        wrongCount: 0,
      };
    });
    await db.insert(wordProgress).values(progressRows);
  });

  afterAll(async () => {
    await resetDb();
    await pool.end();
  });

  it("getGarden('all') 返回全部 400 词，不再被 LIMIT 300 截断（#169 C-11：分页取，每页 60）", async () => {
    const first = await getGarden("all");
    expect(first.total).toBe(400);
    expect(first.filteredTotal).toBe(400);
    expect(first.plants).toHaveLength(60);
    expect(first.hasMore).toBe(true);
    expect(first.counts).toEqual({ seed: 80, sprout: 80, sapling: 80, tree: 80, bloom: 80 });
    expect(Object.values(first.counts).reduce((a, b) => a + b, 0)).toBe(400);
    // 其余页接上：全部 400 个互不重叠、都已种下（correctCount >= 1）
    const rest: typeof first.plants = [];
    for (let offset = 60; offset < 400; offset += 200) {
      const page = await getGarden("all", { limit: 200, offset });
      rest.push(...page.plants);
      expect(page.total).toBe(400);
    }
    const all = [...first.plants, ...rest];
    expect(new Set(all.map((p) => p.id)).size).toBe(400);
    expect(all.every((p) => p.correctCount >= 1)).toBe(true);
  });

  it("getGarden('bloom') 只返回 bloom 阶段的植物（JS 层按 stageOf 过滤，#169 C-11：分页取）", async () => {
    const first = await getGarden("bloom");
    expect(first.filteredTotal).toBe(80);
    expect(first.plants).toHaveLength(60);
    expect(first.plants.every((p) => p.stage === "bloom")).toBe(true);
    expect(first.hasMore).toBe(true);
    const second = await getGarden("bloom", { offset: 60 });
    expect(second.plants).toHaveLength(20);
    expect(second.plants.every((p) => p.stage === "bloom")).toBe(true);
    expect(second.hasMore).toBe(false);
    // counts 仍按全量计算，供筛选标签使用
    expect(Object.values(first.counts).reduce((a, b) => a + b, 0)).toBe(400);
    expect(first.counts.bloom).toBe(80);
  });
});
