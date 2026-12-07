import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { and, eq, sql } from "drizzle-orm";
import { db, pool } from "@/db";
import { explorationEvents, explorations, islandRaids, playerQuests, players, reviewLogs, wordProgress, words } from "@/db/schema";
import type { EventPayload } from "@/lib/game/model";
import { createUserAccount } from "../auth";
import { ensureTodayRaid, getRaidDetail, resolveRaidWave } from "../island-raid";
import { getMapState, resolveEvent, startExploration } from "../exploration";
import { ensureSeeded, resetSeededFlagForTest } from "../player";
import { setFamiliarity } from "../study";
import { __setUserForTest } from "../test-session";

/**
 * Issue #152 验收：熟悉（known）词退出探索与保卫战词池（#98 缺口）。
 * - 探索 loadPool 不再返回 known 词：只剩 4 个非已知词时远征题目全出自这 4 个；
 *   沙滩难度词全标熟悉时开局报“词库单词不足”
 * - 陈旧远征里残留的已知词作答（答对 / 答错）：纯展示——不更新 SRS、不发奖
 *   （含事件完成奖）、不写 reviewLogs、不进错词池；远征记账（体力 / 事件
 *   解决）照常，不卡死
 * - 保卫战 buildWaves 两路查询都不再返回 known 词：只剩 6 个非已知词时怪物
 *   潮全出自这 6 个；全标熟悉时当天无怪物潮
 * - 保卫战答错已知词：wrongCount 不涨
 * - （复审 must-fix）陈旧远征里已知词作答：monsters / treasures 任务进度不动、
 *   NPC 任务不解锁；但远征 monstersDefeated / chestsFound 记账照常
 * - （复审 must-fix）陈旧怪物潮里答对已知词：波次金币不发（coinsEarned 不动）；
 *   答对未知词照常 +15；胜利奖励 WIN_BONUS 不动（整场结算账本）
 * - 已知词作答：玩家 totalAnswered / totalCorrect 不动
 * 本文件只在测试库（<库名>_test）上跑；beforeEach 会先把库里全部表清空。
 */
async function resetDb() {
  await ensureSeeded();
  await db.execute(sql`truncate table review_logs, word_progress, study_sessions, daily_stats, task_claims, achievements, buildings, words, decks, players, explorations, exploration_events, player_quests, inventory, purchases, region_progress, article_deliveries, article_highlights, article_notes, island_raids, articles, word_audio, sessions, users restart identity cascade`);
  resetSeededFlagForTest();
  __setUserForTest(null);
}

describe("Issue #152：熟悉词退出探索与保卫战词池", () => {
  let testerId = 0;

  beforeEach(async () => {
    await resetDb();
    await ensureSeeded();
    const user = await createUserAccount("known152", "test123456");
    testerId = user.id;
    __setUserForTest(user.id);
  });

  afterAll(async () => {
    await resetDb();
    await pool.end();
  });

  /** 当前用户指定难度区间内的词 id（按 id 排序） */
  async function wordsInDifficulty(min: number, max: number): Promise<number[]> {
    const rows = await db
      .select({ id: words.id })
      .from(words)
      .where(sql`${words.userId} = ${testerId} and ${words.difficulty} >= ${min} and ${words.difficulty} <= ${max}`)
      .orderBy(words.id);
    return rows.map((r) => r.id);
  }

  /** 当前用户全部词 id（按 id 排序） */
  async function allWordIds(): Promise<number[]> {
    const rows = await db.select({ id: words.id }).from(words).where(eq(words.userId, testerId)).orderBy(words.id);
    return rows.map((r) => r.id);
  }

  /** 批量标熟悉（测试布数用直接插行，与 setFamiliarity 同一 known 标志） */
  async function markKnownBulk(wordIds: number[], patch: Partial<typeof wordProgress.$inferInsert> = {}) {
    if (wordIds.length === 0) return;
    await db.insert(wordProgress).values(
      wordIds.map((wordId) => ({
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
        known: true,
        lastReviewedAt: new Date(),
        nextReviewAt: new Date(Date.now() - 60_000),
        ...patch,
      })),
    );
  }

  /** 批量写受控进度行（known=false 的对照组） */
  async function setProgressBulk(wordIds: number[], patch: Partial<typeof wordProgress.$inferInsert> = {}) {
    if (wordIds.length === 0) return;
    await db.insert(wordProgress).values(
      wordIds.map((wordId) => ({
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
        known: false,
        lastReviewedAt: new Date(),
        nextReviewAt: new Date(Date.now() - 60_000),
        ...patch,
      })),
    );
  }

  async function progressOf(wordId: number) {
    const [p] = await db.select().from(wordProgress).where(eq(wordProgress.wordId, wordId));
    return p ?? null;
  }

  /** 读某任务进度；未解锁返回 null（bumpQuest 只更新已存在的行） */
  async function questProgressOf(questKey: string): Promise<number | null> {
    const [r] = await db.select().from(playerQuests).where(and(eq(playerQuests.userId, testerId), eq(playerQuests.questKey, questKey)));
    return r ? r.progress : null;
  }

  /** 某 NPC 名下已解锁的任务行 */
  async function questRowsForNpc(npcKey: string) {
    return db.select().from(playerQuests).where(and(eq(playerQuests.userId, testerId), eq(playerQuests.npcKey, npcKey)));
  }

  /** 预解锁任务行（bumpQuest 只更新已存在的行，不会凭空建行） */
  async function unlockQuestRows(list: { questKey: string; npcKey: string; target: number }[]) {
    if (list.length === 0) return;
    await db.insert(playerQuests).values(list.map((q) => ({ userId: testerId, ...q, progress: 0 })));
  }

  async function playerRow() {
    const [p] = await db.select().from(players).where(eq(players.userId, testerId));
    return p!;
  }

  /**
   * 开一场含指定 kind 事件的沙滩远征。monster / npc 每场必有；treasure 只有
   * plan 1 有（plan 2 是 bottle），无则删档重开，最多 8 次。
   */
  async function startExpeditionWithKind(kind: string) {
    for (let attempt = 0; attempt < 8; attempt++) {
      const run = await startExploration("beach", false);
      const rows = await db.select().from(explorationEvents).where(eq(explorationEvents.explorationId, run.id)).orderBy(explorationEvents.id);
      const row = rows.find((r) => r.kind === kind);
      if (row) return { run, row };
      await db.delete(explorationEvents).where(eq(explorationEvents.explorationId, run.id));
      await db.delete(explorations).where(eq(explorations.id, run.id));
    }
    throw new Error(`8 次开局都没刷出 ${kind} 事件`);
  }

  it("探索：只剩 4 个非已知词时，远征题目全出自这 4 个", async () => {
    const beach = await wordsInDifficulty(1, 2);
    expect(beach.length).toBe(58); // 种子词难度 1: 25 个、2: 33 个
    const survivors = beach.slice(0, 4);
    await markKnownBulk(beach.slice(4));

    const run = await startExploration("beach", false);
    const rows = await db.select().from(explorationEvents).where(eq(explorationEvents.explorationId, run.id));
    const asked = rows.flatMap((r) => (r.payload as EventPayload).questions.map((q) => q.wordId));
    expect(asked.length).toBeGreaterThan(0);
    expect(asked.every((id) => survivors.includes(id))).toBe(true);
  });

  it("探索：沙滩难度词全标熟悉时，开局报词库不足且不产生远征", async () => {
    const beach = await wordsInDifficulty(1, 2);
    await markKnownBulk(beach);
    await expect(startExploration("beach", false)).rejects.toThrow("词库单词不足");
    const runs = await db.select().from(explorations).where(eq(explorations.userId, testerId));
    expect(runs.length).toBe(0);
  });

  it("探索：陈旧远征里已知词答错——不更新 SRS、不发奖、不写 reviewLogs、不进错词池", async () => {
    const run = await startExploration("beach", false);
    const [row] = await db.select().from(explorationEvents).where(eq(explorationEvents.explorationId, run.id)).orderBy(explorationEvents.id).limit(1);
    const payload = row.payload as EventPayload;
    const q = payload.questions[0];
    // 开局后才标熟悉，模拟陈旧远征
    await setFamiliarity(q.wordId, "familiar");
    const coinsBefore = (await getMapState()).player.coins;
    const xpBefore = (await getMapState()).player.xp;

    const res = await resolveEvent({ eventKey: row.eventKey, questionIndex: 0, answer: "__wrong__", responseMs: 1000 });
    expect(res.correct).toBe(false);
    expect(res.reward.coins).toBe(0);
    expect(res.reward.xp).toBe(0);
    expect(res.eventReward).toBeNull();
    expect(res.statusAfter).toBe("new");
    expect(res.proficiency).toBe(0);

    const p = await progressOf(q.wordId);
    expect(p!.known).toBe(true);
    expect(p!.wrongCount).toBe(0);
    expect(p!.correctCount).toBe(0);
    expect(p!.status).toBe("new");
    const logs = await db.select().from(reviewLogs).where(eq(reviewLogs.wordId, q.wordId));
    expect(logs.length).toBe(0);
    const player = (await getMapState()).player;
    expect(player.coins).toBe(coinsBefore);
    expect(player.xp).toBe(xpBefore);

    // 远征记账照常：答错扣 1 心，事件已解决，不卡死
    const [runAfter] = await db.select().from(explorations).where(eq(explorations.id, run.id));
    expect(runAfter.hearts).toBe(2);
    expect(runAfter.answered).toBe(1);
  });

  it("探索：陈旧远征里已知词答对——不更新 SRS、不发奖（含事件完成奖）", async () => {
    const run = await startExploration("beach", false);
    const [row] = await db.select().from(explorationEvents).where(eq(explorationEvents.explorationId, run.id)).orderBy(explorationEvents.id).limit(1);
    const payload = row.payload as EventPayload;
    const q = payload.questions[0];
    await setFamiliarity(q.wordId, "familiar");
    const coinsBefore = (await getMapState()).player.coins;
    const xpBefore = (await getMapState()).player.xp;

    const res = await resolveEvent({ eventKey: row.eventKey, questionIndex: 0, answer: q.correct, responseMs: 1000 });
    expect(res.correct).toBe(true);
    expect(res.reward.coins).toBe(0);
    expect(res.reward.xp).toBe(0);
    expect(res.eventReward).toBeNull();

    const p = await progressOf(q.wordId);
    expect(p!.known).toBe(true);
    expect(p!.correctCount).toBe(0);
    expect(p!.proficiency).toBe(0);
    const logs = await db.select().from(reviewLogs).where(eq(reviewLogs.wordId, q.wordId));
    expect(logs.length).toBe(0);
    const player = (await getMapState()).player;
    expect(player.coins).toBe(coinsBefore);
    expect(player.xp).toBe(xpBefore);
  });

  it("探索：陈旧远征里已知词杀怪——monsters 任务不动，远征 monstersDefeated 照常记", async () => {
    // q_hunt（explorer）与 q_sea（captain）都是 monsters 口径，须先解锁，
    // 否则 bumpQuest 无行可更新、测试空转
    await unlockQuestRows([
      { questKey: "q_hunt", npcKey: "explorer", target: 2 },
      { questKey: "q_sea", npcKey: "captain", target: 3 },
    ]);
    const { run, row } = await startExpeditionWithKind("monster");
    const payload = row.payload as EventPayload;
    const q = payload.questions[0];
    expect(payload.monster).toBeDefined();
    // 单题伤害至多 30 < 蟹王 72 血：把存量血量压到 1，本题答对即击杀，
    // 否则 monsterDead 恒为 false，任务分支测不到
    payload.monster!.hp = 1;
    await db.update(explorationEvents).set({ payload }).where(eq(explorationEvents.id, row.id));
    await setFamiliarity(q.wordId, "familiar");
    const before = await playerRow();

    const res = await resolveEvent({ eventKey: row.eventKey, questionIndex: 0, answer: q.correct, responseMs: 1000 });
    expect(res.correct).toBe(true);
    expect(await questProgressOf("q_hunt")).toBe(0);
    expect(await questProgressOf("q_sea")).toBe(0);
    const after = await playerRow();
    expect(after.totalAnswered).toBe(before.totalAnswered);
    expect(after.totalCorrect).toBe(before.totalCorrect);
    // run 级记账照常：击杀计入 monstersDefeated（远征账本，不属奖励口径）
    const [runAfter] = await db.select().from(explorations).where(eq(explorations.id, run.id));
    expect(runAfter.monstersDefeated).toBe(1);
  });

  it("探索：陈旧远征里已知词开宝箱——treasures 任务不动，远征 chestsFound 照常记", async () => {
    await unlockQuestRows([{ questKey: "q_treasure", npcKey: "merchant", target: 1 }]);
    const { run, row } = await startExpeditionWithKind("treasure");
    const payload = row.payload as EventPayload;
    const q = payload.questions[0];
    await setFamiliarity(q.wordId, "familiar");
    const before = await playerRow();

    const res = await resolveEvent({ eventKey: row.eventKey, questionIndex: 0, answer: q.correct, responseMs: 1000 });
    expect(res.correct).toBe(true);
    expect(await questProgressOf("q_treasure")).toBe(0);
    const after = await playerRow();
    expect(after.totalAnswered).toBe(before.totalAnswered);
    expect(after.totalCorrect).toBe(before.totalCorrect);
    // run 级记账照常：宝箱计入 chestsFound（远征账本，不属奖励口径）
    const [runAfter] = await db.select().from(explorations).where(eq(explorations.id, run.id));
    expect(runAfter.chestsFound).toBe(1);
  });

  it("探索：陈旧远征里已知词答 NPC 题——不为该 NPC 解锁任务", async () => {
    const { row } = await startExpeditionWithKind("npc");
    const payload = row.payload as EventPayload;
    const npcKey = payload.npc!.key;
    expect(await questRowsForNpc(npcKey)).toHaveLength(0);
    const q = payload.questions[0];
    await setFamiliarity(q.wordId, "familiar");
    const before = await playerRow();

    const res = await resolveEvent({ eventKey: row.eventKey, questionIndex: 0, answer: q.correct, responseMs: 1000 });
    expect(res.correct).toBe(true);
    expect(await questRowsForNpc(npcKey)).toHaveLength(0);
    const after = await playerRow();
    expect(after.totalAnswered).toBe(before.totalAnswered);
    expect(after.totalCorrect).toBe(before.totalCorrect);
  });

  it("保卫战：只剩 6 个非已知词时，怪物潮全出自这 6 个", async () => {
    const all = await allWordIds();
    expect(all.length).toBe(130);
    const survivors = all.slice(0, 6);
    // 其余全部标熟悉且 status=learning（优先路也须排除它们）；幸存者 learning 且未标熟悉
    await markKnownBulk(all.slice(6));
    await setProgressBulk(survivors);

    const summary = await ensureTodayRaid(testerId);
    expect(summary).not.toBeNull();
    const detail = await getRaidDetail(summary!.id);
    expect(detail.waves).toHaveLength(6);
    expect(detail.waves.every((w) => survivors.includes(w.wordId))).toBe(true);
  });

  it("保卫战：全部词标熟悉时，当天无怪物潮", async () => {
    const all = await allWordIds();
    await markKnownBulk(all);
    expect(await ensureTodayRaid(testerId)).toBeNull();
    const rows = await db.select().from(islandRaids).where(eq(islandRaids.userId, testerId));
    expect(rows.length).toBe(0);
  });

  it("保卫战：答错已知词不涨 wrongCount；答错未知词照常 +1", async () => {
    const summary = await ensureTodayRaid(testerId);
    expect(summary).not.toBeNull();
    const detail = await getRaidDetail(summary!.id);
    const w0 = detail.waves[0];
    const w1 = detail.waves[1];
    // w0 标熟悉且已有错词记录，w1 未标熟悉且已有错词记录
    await markKnownBulk([w0.wordId], { wrongCount: 5 });
    await setProgressBulk([w1.wordId], { wrongCount: 2 });

    const wrong0 = (w0.correctIndex + 1) % w0.options.length;
    const r0 = await resolveRaidWave(summary!.id, 0, wrong0);
    expect(r0.hit).toBe(false);
    expect((await progressOf(w0.wordId))!.wrongCount).toBe(5);
    expect(r0.raid.wavesResolved).toBe(1);
    expect(r0.raid.hearts).toBe(2);

    const wrong1 = (w1.correctIndex + 1) % w1.options.length;
    const r1 = await resolveRaidWave(summary!.id, 1, wrong1);
    expect(r1.hit).toBe(false);
    expect((await progressOf(w1.wordId))!.wrongCount).toBe(3);
    expect(r1.raid.wavesResolved).toBe(2);
  });

  it("保卫战：陈旧怪物潮里答对已知词不拿波次金币；答对未知词照常 +15", async () => {
    const summary = await ensureTodayRaid(testerId);
    expect(summary).not.toBeNull();
    const detail = await getRaidDetail(summary!.id);
    const w0 = detail.waves[0];
    const w1 = detail.waves[1];
    // w0 开局后才标熟悉，模拟陈旧怪物潮；w1 未标熟悉作对照
    await markKnownBulk([w0.wordId]);
    await setProgressBulk([w1.wordId]);
    const coinsOf = async () => (await db.select().from(islandRaids).where(eq(islandRaids.id, summary!.id)))[0]!.coinsEarned;
    expect(await coinsOf()).toBe(0);

    const r0 = await resolveRaidWave(summary!.id, 0, w0.correctIndex);
    expect(r0.hit).toBe(true);
    expect(r0.settled).toBeNull();
    expect(await coinsOf()).toBe(0);

    const r1 = await resolveRaidWave(summary!.id, 1, w1.correctIndex);
    expect(r1.hit).toBe(true);
    expect(r1.settled).toBeNull();
    expect(await coinsOf()).toBe(15);
  });
});
