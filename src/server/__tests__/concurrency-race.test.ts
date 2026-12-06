import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { and, eq, sql } from "drizzle-orm";
import { db, pool } from "@/db";
import { decks, explorations, inventory, islandRaids, users, words } from "@/db/schema";
import { dateKey } from "@/lib/utils";
import { createUserAccount } from "../auth";
import { ensureTodayRaid } from "../island-raid";
import { ensureSeeded, resetSeededFlagForTest } from "../player";
import { addToReadingVocab } from "../reading";
import { __setUserForTest } from "../test-session";
import { finishExploration, startExploration } from "../exploration";

async function resetDb() {
  // 测试库可能还没有表（首次运行），先建表再清空
  await ensureSeeded();
  await db.execute(sql`truncate table review_logs, word_progress, study_sessions, daily_stats, task_claims, achievements, buildings, words, decks, players, explorations, exploration_events, island_raids, player_quests, inventory, purchases, region_progress, sessions, users restart identity cascade`);
  resetSeededFlagForTest();
  __setUserForTest(null);
}

describe("并发去重：唯一约束防重复记录 (#24)", () => {
  let mainUserId = 0;

  beforeAll(async () => {
    await resetDb();
    await ensureSeeded();
    const user = await createUserAccount("race_tester", "test123456");
    mainUserId = user.id;
    __setUserForTest(user.id);
  });

  afterAll(async () => {
    await resetDb();
    await pool.end();
  });

  it("两次并发开始远征只产生一场 active 远征，第二调用抛错且不扣茶 (#24)", async () => {
    const concurrent = await createUserAccount("concurrent_race", "test123456");
    __setUserForTest(concurrent.id);
    try {
      // #24 M1：给 2 杯茶、两路都 useTea=true，让失败方也能通过扣茶检查走到
      // 唯一约束冲突路径；失败方的扣茶随其事务回滚，最终恰好只扣 1 杯。
      // （只给 1 杯时失败方会在扣茶处先抛“还没有能量茶”，测不到约束路径。）
      await db.insert(inventory).values({ userId: concurrent.id, itemKey: "energy_tea", qty: 2 });
      const results = await Promise.allSettled([startExploration("beach", true), startExploration("beach", true)]);
      const succeeded = results.filter((r) => r.status === "fulfilled");
      const rejected = results.filter((r) => r.status === "rejected");
      expect(succeeded.length).toBe(1);
      expect(rejected.length).toBe(1);
      expect((rejected[0] as PromiseRejectedResult).reason).toMatchObject({ message: expect.stringContaining("正在进行") });
      const [teaAfter] = await db
        .select()
        .from(inventory)
        .where(and(eq(inventory.userId, concurrent.id), eq(inventory.itemKey, "energy_tea")));
      expect(teaAfter.qty).toBe(1);
      const runs = await db
        .select()
        .from(explorations)
        .where(and(eq(explorations.userId, concurrent.id), eq(explorations.status, "active")));
      expect(runs.length).toBe(1);
      // 收尾：结束这场远征，避免残留 active 远征影响后续用例
      const run = (succeeded[0] as PromiseFulfilledResult<Awaited<ReturnType<typeof startExploration>>>).value;
      await finishExploration(run.id);
      const after = await db
        .select()
        .from(explorations)
        .where(and(eq(explorations.userId, concurrent.id), eq(explorations.status, "active")));
      expect(after.length).toBe(0);
    } finally {
      __setUserForTest(mainUserId);
    }
  });

  it("两次并发创建保卫战只产生一条当日记录，两调用返回同一条 (#24)", async () => {
    const day = dateKey();
    const [first, second] = await Promise.all([ensureTodayRaid(mainUserId), ensureTodayRaid(mainUserId)]);
    expect(first).not.toBeNull();
    expect(second).not.toBeNull();
    expect(second!.id).toBe(first!.id);
    const rows = await db
      .select()
      .from(islandRaids)
      .where(and(eq(islandRaids.userId, mainUserId), eq(islandRaids.day, day)));
    expect(rows.length).toBe(1);
  });

  it("两次并发收进拾词只产生一行、一个词库，两调用返回同一词 (#150)", async () => {
    // 拾词 deck 与目标词都不存在：两路同时建 deck、同时插词，两处竞态同时触发。
    const [first, second] = await Promise.all([
      addToReadingVocab({ word: "serendipity", meaning: "意外发现美好事物的能力" }),
      addToReadingVocab({ word: "serendipity", meaning: "意外发现美好事物的能力" }),
    ]);
    expect(second.wordId).toBe(first.wordId);
    expect(second.deckId).toBe(first.deckId);
    const wordRows = await db
      .select()
      .from(words)
      .where(and(eq(words.deckId, first.deckId), eq(words.wordKey, "serendipity")));
    expect(wordRows.length).toBe(1);
    const deckRows = await db
      .select()
      .from(decks)
      .where(and(eq(decks.userId, mainUserId), eq(decks.slug, "reading-picks")));
    expect(deckRows.length).toBe(1);
  });

  it("重复收进拾词返回同一词，不新增行 (#150)", async () => {
    const first = await addToReadingVocab({ word: "serendipity", meaning: "意外发现美好事物的能力" });
    const second = await addToReadingVocab({ word: "serendipity", meaning: "意外发现美好事物的能力" });
    expect(second.wordId).toBe(first.wordId);
    expect(second.deckId).toBe(first.deckId);
    const wordRows = await db
      .select()
      .from(words)
      .where(and(eq(words.deckId, first.deckId), eq(words.wordKey, "serendipity")));
    expect(wordRows.length).toBe(1);
  });

  it("唯一索引本身拒绝第二条 active 远征 / 第二条当日保卫战 (#24)", async () => {
    // 直接插库层面的兜底验证：约束在数据库层生效，不依赖应用层先查。
    // drizzle 会把 PG 报错包一层（message 为 "Failed query: ..."），原始
    // "duplicate key value violates unique constraint" 在 err.cause 里。
    async function expectUniqueViolation(p: Promise<unknown>) {
      let caught: unknown = null;
      try {
        await p;
      } catch (e) {
        caught = e;
      }
      expect(caught).not.toBeNull();
      expect(String((caught as { cause?: unknown } | null)?.cause ?? caught)).toMatch(/duplicate key value violates unique constraint/);
    }

    const [mainUser] = await db.select({ id: users.id }).from(users).where(eq(users.username, "race_tester"));
    await db.insert(explorations).values({ userId: mainUser.id, regionKey: "beach", status: "active", totalEvents: 1 });
    await expectUniqueViolation(
      db.insert(explorations).values({ userId: mainUser.id, regionKey: "forest", status: "active", totalEvents: 1 }),
    );
    // finished 状态不受部分唯一索引限制
    await db.insert(explorations).values({ userId: mainUser.id, regionKey: "forest", status: "finished", totalEvents: 1 });
    await db.insert(explorations).values({ userId: mainUser.id, regionKey: "forest", status: "finished", totalEvents: 1 });

    // 用固定未来日期，避免与上一用例为同一用户建的当日保卫战撞 (userId, day)
    const day = "2099-12-31";
    await db.insert(islandRaids).values({ userId: mainUser.id, day, waves: [], wavesTotal: 0, hearts: 3 });
    await expectUniqueViolation(
      db.insert(islandRaids).values({ userId: mainUser.id, day, waves: [], wavesTotal: 0, hearts: 3 }),
    );
  });
});
