import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { and, eq, gte, lte, sql } from "drizzle-orm";
import { db, pool } from "@/db";
import { explorationEvents, explorations, users, words } from "@/db/schema";
import { createUserAccount } from "../auth";
import { ensureSeeded, resetSeededFlagForTest } from "../player";
import { __setUserForTest } from "../test-session";
import { finishExploration, resolveEvent, startExploration } from "../exploration";
import type { EventPayload } from "@/lib/game/model";

async function resetDb() {
  await ensureSeeded();
  await db.execute(sql`truncate table review_logs, word_progress, study_sessions, daily_stats, task_claims, achievements, buildings, words, decks, players, explorations, exploration_events, player_quests, inventory, purchases, region_progress, sessions, users restart identity cascade`);
  resetSeededFlagForTest();
  __setUserForTest(null);
}

/** Start a beach expedition and return every question wordId across all events. */
async function expeditionWordIds(runId: number): Promise<number[]> {
  const rows = await db.select().from(explorationEvents).where(eq(explorationEvents.explorationId, runId));
  return rows.flatMap((r) => (r.payload as EventPayload).questions.map((q) => q.wordId));
}

describe("探索 takeWords 兜底循环不复用已用词 (#157)", () => {
  beforeEach(async () => {
    await resetDb();
    await ensureSeeded();
    const user = await createUserAccount("tester", "test123456");
    __setUserForTest(user.id);
  });

  afterAll(async () => {
    await resetDb();
    await pool.end();
  });

  it("小词池（4 词）远征内同一词不重复出现 (#157)", async () => {
    const [mainUser] = await db.select({ id: users.id }).from(users).where(eq(users.username, "tester"));
    const small = await createUserAccount("small_pool_tester", "test123456");
    __setUserForTest(small.id);
    // 沙滩难度区间 [1, 2] 只留 4 个词：一次远征需 8 词（5×1 + 首领 3），
    // 剩余未用词不足时兜底循环必须宁缺毋滥，不能复用前面事件的词。
    await db.execute(sql`
      delete from words
      where user_id = ${small.id} and difficulty between 1 and 2
        and id not in (
          select id from words
          where user_id = ${small.id} and difficulty between 1 and 2
          order by id limit 4
        )`);
    const kept = await db.select().from(words).where(and(eq(words.userId, small.id), gte(words.difficulty, 1), lte(words.difficulty, 2)));
    expect(kept.length).toBe(4);

    const run = await startExploration("beach", false);
    expect(run.totalEvents).toBe(6);
    const ids = await expeditionWordIds(run.id);
    // 远征总题量不得超过词池大小：每词最多出现一次
    expect(ids.length).toBeLessThanOrEqual(4);
    expect(new Set(ids).size).toBe(ids.length);
    __setUserForTest(mainUser.id);
  });

  it("正常词池远征内同一词不重复出现 (#157)", async () => {
    const run = await startExploration("beach", false);
    const ids = await expeditionWordIds(run.id);
    expect(ids.length).toBe(8);
    expect(new Set(ids).size).toBe(ids.length);
  });

  it("小词池（4 词）远征可结算，以 retreated 结束而非卡住 (#157)", async () => {
    const [mainUser] = await db.select({ id: users.id }).from(users).where(eq(users.username, "tester"));
    const small = await createUserAccount("small_pool_tester", "test123456");
    __setUserForTest(small.id);
    // 与首个测试相同的 4 词沙滩池：一次远征需 8 词，必有事件分到 0 题。
    await db.execute(sql`
      delete from words
      where user_id = ${small.id} and difficulty between 1 and 2
        and id not in (
          select id from words
          where user_id = ${small.id} and difficulty between 1 and 2
          order by id limit 4
        )`);
    const kept = await db.select().from(words).where(and(eq(words.userId, small.id), gte(words.difficulty, 1), lte(words.difficulty, 2)));
    expect(kept.length).toBe(4);

    const run = await startExploration("beach", false);
    expect(run.totalEvents).toBe(6);
    // 0 题事件真实存在（4 词分给 6 个事件，至少 2 个事件 0 题），
    // 且仍有可答的事件——测试不是空跑。
    expect(run.events.some((e) => e.questionCount === 0)).toBe(true);
    expect(run.events.some((e) => e.questionCount > 0)).toBe(true);

    // 答完所有可用题目；0 题事件直接跳过——对应经典模式新增的「继续探索」按钮
    // （advance → 下一事件 / 末事件 finish()）。
    const rows = await db.select().from(explorationEvents).where(eq(explorationEvents.explorationId, run.id));
    const byKey = new Map(rows.map((r) => [r.eventKey, r]));
    const events = [...run.events].sort((a, b) => a.order - b.order);
    for (const ev of events) {
      const payload = byKey.get(ev.eventKey)!.payload as EventPayload;
      for (let i = 0; i < payload.questions.length; i++) {
        await resolveEvent({ eventKey: ev.eventKey, questionIndex: i, answer: payload.questions[i].correct, responseMs: 1200 });
      }
    }

    // 结算不抛错；因 0 题事件永远无法 resolve，resolvedEvents < totalEvents，
    // 远征以 retreated 结束（不是 finished）——#157 接受的 trade-off。
    const summary = await finishExploration(run.id);
    expect(summary.completed).toBe(false);
    const [finalRun] = await db.select().from(explorations).where(eq(explorations.id, run.id));
    expect(finalRun.status).toBe("retreated");
    __setUserForTest(mainUser.id);
  });
});
