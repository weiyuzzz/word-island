import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { and, eq, gte, lte, sql } from "drizzle-orm";
import { db, pool } from "@/db";
import { dailyStats, explorationEvents, explorations, inventory, islandRaids, players, regionProgress, reviewLogs, studySessions, users, wordProgress, words } from "@/db/schema";
import { createUserAccount } from "../auth";
import { ensureSeeded, resetSeededFlagForTest } from "../player";
import { __setUserForTest } from "../test-session";
import { finishExploration, getMapState, resolveEvent, startExploration } from "../exploration";
import { buyItem, claimQuest, getQuestViews, getShopState } from "../quests";
import { getGarden } from "../garden";
import { getWords } from "../vocab";
import type { EventPayload } from "@/lib/game/model";
import { ensureTodayRaid, getRaidDetail, resolveRaidWave } from "../island-raid";
import { buildAt } from "../island";
import { createSession, submitAnswer } from "../study";
import { getLegacyGameHistory } from "../legacy-game";

async function resetDb() {
  // 测试库可能还没有表（首次运行），先建表再清空
  await ensureSeeded();
  await db.execute(sql`truncate table review_logs, word_progress, study_sessions, daily_stats, task_claims, achievements, buildings, words, decks, players, explorations, exploration_events, player_quests, inventory, purchases, region_progress, sessions, users restart identity cascade`);
  resetSeededFlagForTest();
  __setUserForTest(null);
}

describe("探索 / 战斗 / 任务 / 花园 闭环", () => {
  // #12：每个用例跑在全新数据库上（truncate + 重建种子用户），消除跨用例隐式耦合
  beforeEach(async () => {
    await resetDb();
    await ensureSeeded();
    const user = await createUserAccount("tester", "test123456");
    __setUserForTest(user.id);
    // 给玩家足够金币用于商店测试
    await db.execute(sql`update players set coins = 5000, xp = 1200`);
  });

  afterAll(async () => {
    await resetDb();
    await pool.end();
  });

  /** 沙滩远征开局并答对第一题，返回该事件行（供需要“已有一次作答”的用例自建数据，#12） */
  async function startBeachAndAnswerFirst(): Promise<{ eventKey: string; payload: EventPayload }> {
    const run = await startExploration("beach", false);
    const [row] = await db.select().from(explorationEvents).where(eq(explorationEvents.explorationId, run.id)).orderBy(explorationEvents.id).limit(1);
    const payload = row.payload as EventPayload;
    await resolveEvent({ eventKey: row.eventKey, questionIndex: 0, answer: payload.questions[0].correct, responseMs: 1200 });
    return { eventKey: row.eventKey, payload };
  }

  /** 完整跑完一场沙滩远征（全部答对并结算），返回结算摘要，供需要“探索进度 / 任务解锁”的用例自建数据（#12） */
  async function completeBeachExploration() {
    const run = await startExploration("beach", false);
    const rows = await db.select().from(explorationEvents).where(eq(explorationEvents.explorationId, run.id));
    const byKey = new Map(rows.map((r) => [r.eventKey, r]));
    const events = [...run.events].sort((a, b) => a.order - b.order);
    for (const ev of events) {
      const row = byKey.get(ev.eventKey)!;
      const payload = row.payload as EventPayload;
      for (let i = 0; i < payload.questions.length; i++) {
        await resolveEvent({ eventKey: ev.eventKey, questionIndex: i, answer: payload.questions[i].correct, responseMs: 1200 });
      }
    }
    return finishExploration(run.id);
  }

  it("归档旧探索与守岛后，旧客户端不能写入学习进度或修改历史资产", async () => {
    const [user] = await db.select().from(users);
    const { eventKey } = await startBeachAndAnswerFirst();
    const [run] = await db.select().from(explorations);
    const raid = await ensureTodayRaid(user.id);
    expect(raid).not.toBeNull();
    const snapshot = async () => ({
      players: await db.select().from(players).orderBy(players.id),
      words: await db.select().from(wordProgress).orderBy(wordProgress.id),
      reviews: await db.select().from(reviewLogs).orderBy(reviewLogs.id),
      daily: await db.select().from(dailyStats).orderBy(dailyStats.date),
      items: await db.select().from(inventory).orderBy(inventory.id),
      runs: await db.select().from(explorations).orderBy(explorations.id),
      raids: await db.select().from(islandRaids).orderBy(islandRaids.id),
    });
    const before = await snapshot();

    vi.stubEnv("WORD_ISLAND_GAME_ARCHIVE", "true");
    try {
      await expect(startExploration("beach", true)).rejects.toThrow("旧版玩法已归档");
      await expect(resolveEvent({ eventKey, questionIndex: 1, answer: "stale", responseMs: 200 })).rejects.toThrow("旧版玩法已归档");
      await expect(finishExploration(run.id)).rejects.toThrow("旧版玩法已归档");
      await expect(resolveRaidWave(raid!.id, 0, 0)).rejects.toThrow("旧版玩法已归档");
      await expect(claimQuest("q_ledger")).rejects.toThrow("旧版玩法已归档");
      expect(await ensureTodayRaid(user.id)).toBeNull();
      expect(await getRaidDetail(raid!.id)).toMatchObject({ id: raid!.id, wavesResolved: 0 });
      expect(await snapshot()).toEqual(before);
      expect((await getLegacyGameHistory("exploration", 1)).rows).toMatchObject([{ id: run.id }]);
      expect((await getLegacyGameHistory("raid", 1)).rows).toMatchObject([{ id: raid!.id }]);

      const session = await createSession({ kind: "mixed", deckId: null, size: 5 });
      const [stored] = await db.select().from(studySessions).where(eq(studySessions.id, session.id));
      const answer = await submitAnswer({
        sessionId: session.id, index: 0, answer: stored.questions[0].correct, responseMs: 1200, usedHint: false,
      });
      expect(answer.correct).toBe(true);
      expect((await db.select().from(reviewLogs).where(eq(reviewLogs.sessionId, session.id)))).toHaveLength(1);

      const otherUser = await createUserAccount("other-historian", "test123456");
      __setUserForTest(otherUser.id);
      expect((await getLegacyGameHistory("exploration", 1)).rows).toEqual([]);
      expect((await getLegacyGameHistory("raid", 1)).rows).toEqual([]);
      const built = await buildAt("bench", 13);
      expect(built.island.buildings).toContainEqual(expect.objectContaining({ type: "bench", slot: 13 }));
      expect(built.island.learnedWords).toBe(0);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("区域解锁、探索生成、答题战斗与防重复发奖", async () => {
    const map = await getMapState();
    expect(map.regions.find((r) => r.region.key === "beach")?.unlocked).toBe(true);
    expect(map.regions.find((r) => r.region.key === "forest")?.unlocked).toBe(false);
    expect(map.regions.find((r) => r.region.key === "harbor")?.unlockText).toContain("远航小船");
    expect(map.quests.every((q) => !q.unlocked)).toBe(true);

    const run = await startExploration("beach", false);
    expect(run.totalEvents).toBe(6);
    expect(run.events[run.totalEvents - 1].kind).toBe("boss");
    expect(run.hearts).toBe(3);
    await expect(startExploration("beach", false)).rejects.toThrow("正在进行");

    // 读取服务端答案
    const rows = await db.select().from(explorationEvents).where(eq(explorationEvents.explorationId, run.id));
    const byKey = new Map(rows.map((r) => [r.eventKey, r]));
    const events = [...run.events].sort((a, b) => a.order - b.order);

    let coins = 0;
    for (const ev of events) {
      const row = byKey.get(ev.eventKey)!;
      const payload = row.payload as EventPayload;
      for (let i = 0; i < payload.questions.length; i++) {
        const q = payload.questions[i];
        const wrong = i === 0 && ev.kind === "monster";
        const answer = wrong ? `__wrong__${i}` : q.correct;
        const res = await resolveEvent({ eventKey: ev.eventKey, questionIndex: i, answer, responseMs: 1200 });
        expect(res.eventKey).toBe(ev.eventKey);
        expect(res.correct).toBe(!wrong);
        expect(res.attack.label).toBeTruthy();
        coins += res.reward.coins + res.streakBonus + (res.eventReward?.coins ?? 0);
        if (wrong) {
          expect(res.statusAfter).not.toBe("new");
        }
      }
    }

    const after = await getMapState();
    expect(after.player.coins).toBeGreaterThan(4000);
    const finishedRun = await finishExploration(run.id);
    expect(finishedRun.answered).toBeGreaterThan(0);
    expect(finishedRun.wrongWords.length).toBeGreaterThanOrEqual(1);
    expect(finishedRun.report.length).toBeGreaterThan(0);
    // 再次结算不重复发奖
    const coinsAfterFinish = (await getMapState()).player.coins;
    await finishExploration(run.id);
    expect((await getMapState()).player.coins).toBe(coinsAfterFinish);

    // 错词可以在词库错词筛选中找到
    const wrongList = await getWords({ deckId: null, wrongOnly: true });
    expect(wrongList.items.some((w) => w.wrongCount > 0)).toBe(true);

    // 词汇花园记录了答对的单词
    const garden = await getGarden();
    expect(garden.total).toBeGreaterThan(0);
    expect(garden.plants.every((p) => p.correctCount >= 1)).toBe(true);
    expect(["seed", "sprout", "sapling", "tree", "bloom"]).toContain(garden.plants[0].stage);
  });

  it("重复提交同一题不重复发奖", async () => {
    // 用例自建数据（#12）：先开一场沙滩远征并答对第一题，再重复提交同一题；
    // 原先这里直接读用例 1 留下的远征事件，单独运行必失败。
    const { eventKey, payload } = await startBeachAndAnswerFirst();
    const before = (await getMapState()).player.coins;
    const res = await resolveEvent({ eventKey, questionIndex: 0, answer: payload.questions[0].correct, responseMs: 500 });
    expect(res.alreadyAnswered).toBe(true);
    expect(res.reward.coins).toBe(0);
    expect((await getMapState()).player.coins).toBe(before);
  });

  it("NPC 任务解锁、进度与一次性领取", async () => {
    // 用例自建数据（#12）：先完整跑完一场沙滩远征，解锁 NPC 任务并攒够可领取进度；
    // 原先这里依赖用例 1 的远征进度，单独运行无任何任务可领。
    await completeBeachExploration();
    const quests = await getQuestViews();
    const unlocked = quests.filter((q) => q.unlocked);
    expect(unlocked.length).toBeGreaterThan(0);
    const claimable = quests.find((q) => q.claimable);
    expect(claimable).toBeTruthy();
    const before = (await getMapState()).player.coins;
    const res = await claimQuest(claimable!.key);
    expect(res.coins).toBeGreaterThan(0);
    expect((await getMapState()).player.coins).toBe(before + res.coins);
    await expect(claimQuest(claimable!.key)).rejects.toThrow("已经领取");
    await expect(claimQuest("q_master")).rejects.toThrow();
  });

  it("商店购买、道具效果与重复购买限制", async () => {
    const shop = await getShopState();
    expect(shop.items.length).toBeGreaterThan(5);
    const boat = shop.items.find((i) => i.key === "sailboat")!;
    expect(boat.locked).toBe(false);
    const before = shop.coins;
    const bought = await buyItem("sailboat");
    expect(bought.coins).toBe(before - boat.price);
    // #28：buyItem 返回的 owned 列表必须立即包含新购物品且 qty 正确，
    // 无需再调 getShopState() 刷新；item.owned 也须是购买后的数量。
    expect(bought.qty).toBe(1);
    expect(bought.owned.some((o) => o.key === "sailboat" && o.qty === 1)).toBe(true);
    expect(bought.item.owned).toBe(1);
    await expect(buyItem("sailboat")).rejects.toThrow("已经拥有");

    // 买船后港口解锁
    const map = await getMapState();
    expect(map.regions.find((r) => r.region.key === "harbor")?.unlocked).toBe(true);
    expect(map.ownedItems.some((i) => i.key === "sailboat")).toBe(true);

    // 消耗品可重复购买，能量茶可让探索体力 +1
    const teaBought = await buyItem("energy_tea");
    // #28：重复购买的消耗品，返回的 owned 列表也须立即反映最新 qty
    expect(teaBought.qty).toBe(1);
    expect(teaBought.owned.some((o) => o.key === "energy_tea" && o.qty === 1)).toBe(true);
    expect(teaBought.owned.some((o) => o.key === "sailboat" && o.qty === 1)).toBe(true);
    const [tea] = await db.select().from(inventory).where(eq(inventory.itemKey, "energy_tea"));
    expect(tea.qty).toBe(1);
    const run = await startExploration("harbor", true);
    expect(run.maxHearts).toBe(4);
    expect(run.regionKey).toBe("harbor");
    const [teaAfter] = await db.select().from(inventory).where(eq(inventory.itemKey, "energy_tea"));
    expect(teaAfter.qty).toBe(0);
    await finishExploration(run.id);

    // 未解锁商品拒绝购买
    await expect(buyItem("wind_bell")).rejects.toThrow("Lv.");

    // 评审建议 2（#28 must-fix 复核）：消耗品重复购买，qty 与 owned 中的 qty 累加正确
    const teaSecond = await buyItem("energy_tea");
    expect(teaSecond.qty).toBe(1);
    const teaThird = await buyItem("energy_tea");
    expect(teaThird.qty).toBe(2);
    expect(teaThird.owned.some((o) => o.key === "energy_tea" && o.qty === 2)).toBe(true);
    expect(teaThird.item.owned).toBe(2);
  });

  it("探索答题会写入间隔复习记录", async () => {
    // 用例自建数据（#12）：先在沙滩远征里答对一题，写出间隔复习记录；
    // 原先这里直接读用例 1 留下的 wordProgress 行，单独运行必失败。
    await startBeachAndAnswerFirst();
    const [p] = await db.select().from(wordProgress).limit(1);
    expect(p).toBeTruthy();
    expect(p.nextReviewAt).toBeTruthy();
    expect(["new", "learning", "review", "mastered"]).toContain(p.status);
    const [w] = await db.select().from(words).where(eq(words.id, p.wordId));
    expect(w.word.length).toBeGreaterThan(0);
  });

  it("零回答探索立即结算得 0 金币 0 XP 且不写 regionProgress (#149)", async () => {
    const [user] = await db.select({ id: users.id }).from(users).where(eq(users.username, "tester"));
    const run = await startExploration("beach", false);
    const summary = await finishExploration(run.id);
    expect(summary.answered).toBe(0);
    expect(summary.bonusCoins).toBe(0);
    expect(summary.bonusXp).toBe(0);
    expect(summary.coinsEarned).toBe(0);
    expect(summary.xpEarned).toBe(0);
    // 玩家金币 / XP 与开局时一致（beforeEach 设为 5000 / 1200）
    const player = (await getMapState()).player;
    expect(player.coins).toBe(5000);
    expect(player.xp).toBe(1200);
    // regionProgress 无该区域记录，runs 不变（全新库中应无任何行）
    const rows = await db.select().from(regionProgress).where(and(eq(regionProgress.userId, user.id), eq(regionProgress.regionKey, "beach")));
    expect(rows.length).toBe(0);
  });

  it("abandonExplorationAction / abandonExploration 已下线，无任何调用方 (#149)", async () => {
    const gameActions = await import("../game-actions");
    expect("abandonExplorationAction" in gameActions).toBe(false);
    const exploration = await import("../exploration");
    expect("abandonExploration" in exploration).toBe(false);
  });

  it("正常完成远征奖励不变：完成奖 25 金币 20 XP，regionProgress.runs +1 (#149)", async () => {
    const [user] = await db.select({ id: users.id }).from(users).where(eq(users.username, "tester"));
    const summary = await completeBeachExploration();
    expect(summary.completed).toBe(true);
    expect(summary.answered).toBeGreaterThan(0);
    expect(summary.bonusCoins).toBe(25);
    expect(summary.bonusXp).toBe(20);
    const [rp] = await db.select().from(regionProgress).where(and(eq(regionProgress.userId, user.id), eq(regionProgress.regionKey, "beach")));
    expect(rp).toBeTruthy();
    expect(rp.runs).toBe(1);
  });

  it("词池 <4 时生成失败不扣能量茶、无远征产生 (#6)", async () => {
    const [mainUser] = await db.select({ id: users.id }).from(users).where(eq(users.username, "tester"));
    const small = await createUserAccount("tea_tester", "test123456");
    __setUserForTest(small.id);
    // 把该用户沙滩难度区间 [1, 2] 的词删光，词池为 0（<4），并给他 1 个能量茶
    await db.delete(words).where(and(eq(words.userId, small.id), gte(words.difficulty, 1), lte(words.difficulty, 2)));
    await db.insert(inventory).values({ userId: small.id, itemKey: "energy_tea", qty: 1 });

    await expect(startExploration("beach", true)).rejects.toThrow("词库单词不足");

    const [tea] = await db.select().from(inventory).where(and(eq(inventory.userId, small.id), eq(inventory.itemKey, "energy_tea")));
    expect(tea.qty).toBe(1);
    const runs = await db.select().from(explorations).where(eq(explorations.userId, small.id));
    expect(runs.length).toBe(0);
    __setUserForTest(mainUser.id);
  });

  // Issue #174 N7：#24 的唯一约束已落地（schema.ts explorations_user_active_idx
  // 部分唯一索引 + exploration.ts:488 onConflictDoNothing），取消 skip。
  it("两次并发开始只产生一场远征 (#6 / #24)", async () => {
    const [mainUser] = await db.select({ id: users.id }).from(users).where(eq(users.username, "tester"));
    const concurrent = await createUserAccount("concurrent_tester", "test123456");
    __setUserForTest(concurrent.id);
    try {
      const results = await Promise.allSettled([startExploration("beach", false), startExploration("beach", false)]);
      const succeeded = results.filter((r) => r.status === "fulfilled");
      expect(succeeded.length).toBe(1);
      expect(results.filter((r) => r.status === "rejected").length).toBe(1);
      const runs = await db
        .select()
        .from(explorations)
        .where(and(eq(explorations.userId, concurrent.id), eq(explorations.status, "active")));
      expect(runs.length).toBe(1);
    } finally {
      __setUserForTest(mainUser.id);
    }
  });
});
