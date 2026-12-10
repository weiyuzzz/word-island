import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { sql } from "drizzle-orm";
import { db, pool } from "@/db";
import {
  achievements,
  buildings,
  dailyStats,
  decks,
  explorationEvents,
  explorations,
  inventory,
  islandRaids,
  playerQuests,
  players,
  regionProgress,
  reviewLogs,
  studySessions,
  taskClaims,
  wordProgress,
  words,
} from "@/db/schema";
import { and, eq } from "drizzle-orm";
import { createUserAccount } from "../auth";
import { ensureSeeded, resetSeededFlagForTest } from "../player";
import { __setUserForTest } from "../test-session";
import { createSession, finishSession, submitAnswer } from "../study";
import { exportProgress, importProgress } from "../backup";
import { importProgressAction } from "../actions";
import { MAX_BACKUP_JSON_BYTES } from "../backup-constants";
import type { ProgressBackup } from "@/lib/types";

async function resetDb() {
  await ensureSeeded();
  await db.execute(
    sql`truncate table review_logs, word_progress, study_sessions, daily_stats, task_claims, achievements, buildings, inventory, exploration_events, explorations, island_raids, region_progress, player_quests, words, decks, players, sessions, users restart identity cascade`,
  );
  resetSeededFlagForTest();
  __setUserForTest(null);
}

async function setupUser(username: string) {
  await ensureSeeded();
  const user = await createUserAccount(username, "test123456");
  __setUserForTest(user.id);
  return user.id;
}

/** 学习一场真实对局，产生 SRS 数据：进度、答题记录、场次、每日统计 */
async function playOneSession() {
  const session = await createSession({ deckId: null, kind: "mixed", size: 10 });
  expect(session.questions).toHaveLength(10);
  const [stored] = await db.select().from(studySessions).where(eq(studySessions.id, session.id));
  const answers = stored.questions.map((q) => q.correct);
  for (let i = 0; i < 10; i++) {
    const wrong = i === 3 || i === 7;
    const answer = wrong ? stored.questions[i].options.find((o) => o !== answers[i])! : answers[i];
    await submitAnswer({ sessionId: session.id, index: i, answer, responseMs: 1500, usedHint: false });
  }
  const summary = await finishSession(session.id);
  expect(summary.completed).toBe(true);
  expect(summary.correct).toBe(8);
}

async function seedExplorationData(uid: number) {
  const [exp] = await db
    .insert(explorations)
    .values({
      userId: uid,
      regionKey: "meadow",
      status: "finished",
      totalEvents: 2,
      resolvedEvents: 2,
      hearts: 2,
      maxHearts: 3,
      answered: 5,
      correct: 4,
      currentStreak: 2,
      bestStreak: 3,
      coinsEarned: 40,
      xpEarned: 25,
      monstersDefeated: 1,
      chestsFound: 1,
      bonusCoins: 5,
      bonusXp: 0,
      itemsFound: ["tea_leaf"],
      report: [],
      startedAt: new Date("2026-11-30T10:00:00.000Z"),
      finishedAt: new Date("2026-11-30T10:20:00.000Z"),
    })
    .returning({ id: explorations.id });
  await db.insert(explorationEvents).values([
    {
      explorationId: exp.id,
      eventKey: "ev-1",
      kind: "monster",
      position: 0,
      status: "resolved",
      payload: { title: "史莱姆", description: "一只史莱姆", questions: [], coinsReward: 10, xpReward: 5, itemReward: null },
      coinsEarned: 10,
      xpEarned: 5,
      resolvedAt: new Date("2026-11-30T10:05:00.000Z"),
    },
    {
      explorationId: exp.id,
      eventKey: "ev-2",
      kind: "treasure",
      position: 1,
      status: "resolved",
      payload: { title: "宝箱", description: "一个宝箱", questions: [], coinsReward: 30, xpReward: 20, itemReward: "tea_leaf" },
      coinsEarned: 30,
      xpEarned: 20,
      resolvedAt: new Date("2026-11-30T10:15:00.000Z"),
    },
  ]);
  await db.insert(islandRaids).values({
    userId: uid,
    day: "2026-11-30",
    waves: [{ wordId: 1, word: "apple", meaning: "苹果", mode: "en2zh", options: ["苹果", "香蕉"], correctIndex: 0, monster: "slime" }],
    status: "won",
    wavesTotal: 1,
    wavesResolved: 1,
    hearts: 3,
    maxHearts: 3,
    coinsEarned: 20,
    createdAt: new Date("2026-11-30T12:00:00.000Z"),
    finishedAt: new Date("2026-11-30T12:10:00.000Z"),
  });
  await db.insert(regionProgress).values({ userId: uid, regionKey: "meadow", runs: 3, eventsResolved: 6, monstersDefeated: 2, chestsFound: 1 });
}

const canonProgress = async () => {
  const rows = await db
    .select({
      wordKey: words.wordKey,
      status: wordProgress.status,
      proficiency: wordProgress.proficiency,
      streak: wordProgress.streak,
      correctCount: wordProgress.correctCount,
      wrongCount: wordProgress.wrongCount,
      lapses: wordProgress.lapses,
      intervalMinutes: wordProgress.intervalMinutes,
      // Issue #155：攻克模型 4 字段必须参与比对，否则 round-trip 测试对丢失不敏感
      weight: wordProgress.weight,
      spellStreak: wordProgress.spellStreak,
      reviewStreak: wordProgress.reviewStreak,
      conquered: wordProgress.conquered,
      lastReviewedAt: wordProgress.lastReviewedAt,
      nextReviewAt: wordProgress.nextReviewAt,
      firstLearnedAt: wordProgress.firstLearnedAt,
      masteredAt: wordProgress.masteredAt,
    })
    .from(wordProgress)
    .innerJoin(words, eq(words.id, wordProgress.wordId));
  return rows
    .map((r) => ({ ...r, lastReviewedAt: r.lastReviewedAt?.toISOString() ?? null, nextReviewAt: r.nextReviewAt?.toISOString() ?? null, firstLearnedAt: r.firstLearnedAt?.toISOString() ?? null, masteredAt: r.masteredAt?.toISOString() ?? null }))
    .sort((a, b) => a.wordKey.localeCompare(b.wordKey));
};

const canonLogs = async () => {
  const rows = await db
    .select({ wordKey: words.wordKey, mode: reviewLogs.mode, correct: reviewLogs.correct, quality: reviewLogs.quality, responseMs: reviewLogs.responseMs, createdAt: reviewLogs.createdAt })
    .from(reviewLogs)
    .innerJoin(words, eq(words.id, reviewLogs.wordId));
  return rows
    .map((r) => ({ ...r, createdAt: r.createdAt.toISOString() }))
    .sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)));
};

const canonSessions = async () => {
  const rows = await db.select().from(studySessions).orderBy(studySessions.startedAt);
  return rows.map((s) => ({
    deckName: s.deckName,
    kind: s.kind,
    total: s.total,
    answered: s.answered,
    correct: s.correct,
    currentStreak: s.currentStreak,
    bestStreak: s.bestStreak,
    coinsEarned: s.coinsEarned,
    xpEarned: s.xpEarned,
    bonusCoins: s.bonusCoins,
    bonusXp: s.bonusXp,
    startedAt: s.startedAt.toISOString(),
    finishedAt: s.finishedAt?.toISOString() ?? null,
    questionCount: s.questions.length,
    questionModes: s.questions.map((q) => q.mode),
    questionCorrects: s.questions.map((q) => q.correct),
  }));
};

const canonDaily = async () => {
  const rows = await db.select().from(dailyStats).orderBy(dailyStats.date);
  return rows.map((s) => ({ ...s, userId: undefined }));
};

/** 道具快照（Issue #155，按 itemKey 排序） */
const canonInventory = async () => {
  const rows = await db.select().from(inventory).orderBy(inventory.itemKey);
  return rows.map((r) => ({ itemKey: r.itemKey, qty: r.qty }));
};

/** 建筑快照（Issue #155，按 slot 排序） */
const canonBuildings = async () => {
  const rows = await db.select().from(buildings).orderBy(buildings.slot);
  return rows.map((r) => ({ type: r.type, level: r.level, slot: r.slot, builtAt: r.builtAt.toISOString(), upgradedAt: r.upgradedAt?.toISOString() ?? null }));
};

/** 任务领取记录快照（Issue #155，按 date + taskKey 排序） */
const canonTaskClaims = async () => {
  const rows = await db.select().from(taskClaims).orderBy(taskClaims.date, taskClaims.taskKey);
  return rows.map((r) => ({ date: r.date, taskKey: r.taskKey, claimedAt: r.claimedAt.toISOString() }));
};

/** NPC 任务进度快照（按 questKey 排序，便于导出前后比对） */
const canonQuests = async () => {
  const rows = await db.select().from(playerQuests).orderBy(playerQuests.questKey);
  return rows.map((q) => ({ questKey: q.questKey, npcKey: q.npcKey, progress: q.progress, target: q.target, claimedAt: q.claimedAt?.toISOString() ?? null }));
};

/** Issue #155：给一条真实进度行写上攻克模型字段，并造道具/建筑/任务领取数据 */
async function seedGameData(uid: number) {
  const [row] = await db.select({ id: wordProgress.id }).from(wordProgress).where(eq(wordProgress.userId, uid)).limit(1);
  expect(row).toBeDefined();
  await db
    .update(wordProgress)
    .set({ weight: 2.5, spellStreak: 3, reviewStreak: 4, conquered: true })
    .where(eq(wordProgress.id, row.id));
  await db.insert(inventory).values([
    { userId: uid, itemKey: "energy_tea", qty: 3 },
    { userId: uid, itemKey: "tea_leaf", qty: 5 },
  ]);
  await db.insert(buildings).values([
    { userId: uid, type: "windmill", level: 3, slot: 1, builtAt: new Date("2026-11-29T10:00:00.000Z"), upgradedAt: new Date("2026-11-30T09:00:00.000Z") },
    { userId: uid, type: "lighthouse", level: 1, slot: 2, builtAt: new Date("2026-11-30T08:00:00.000Z"), upgradedAt: null },
  ]);
  await db.insert(taskClaims).values([
    { userId: uid, date: "2026-11-30", taskKey: "lighthouse-checkin", claimedAt: new Date("2026-11-30T08:00:00.000Z") },
    { userId: uid, date: "2026-11-30", taskKey: "isle:daily-1", claimedAt: new Date("2026-11-30T08:05:00.000Z") },
  ]);
}

/** 造两条任务进度：一条进行中、一条已领取 */
async function seedQuestData(uid: number) {
  await db.insert(playerQuests).values([
    { userId: uid, questKey: "q_catch_words", npcKey: "fisherman", progress: 2, target: 3, claimedAt: null },
    { userId: uid, questKey: "q_hunt", npcKey: "explorer", progress: 2, target: 2, claimedAt: new Date("2026-11-30T11:00:00.000Z") },
  ]);
}

describe("备份导出 / 导入（Issue #14）", () => {
  it("归档模式恢复学习记录，同时保留账户当前的余额、建筑和库存", async () => {
    const sourceId = await setupUser("p0_archive_source");
    await playOneSession();
    await db.update(players).set({ coins: 999 }).where(eq(players.userId, sourceId));
    await db.insert(inventory).values({ userId: sourceId, itemKey: "energy_tea", qty: 9 });
    const backup = JSON.parse((await exportProgress()).content) as ProgressBackup;

    const destinationId = await setupUser("p0_archive_target");
    await db.update(players).set({ coins: 57 }).where(eq(players.userId, destinationId));
    await db.insert(inventory).values({ userId: destinationId, itemKey: "energy_tea", qty: 2 });
    const beforeBuildings = await db.select().from(buildings).where(eq(buildings.userId, destinationId));

    vi.stubEnv("WORD_ISLAND_GAME_ARCHIVE", "true");
    try {
      const result = await importProgress(backup);
      expect(result.assetRestoreDeferred).toBe(true);
      expect(result.wordProgress).toBeGreaterThan(0);
      expect((await db.select().from(players).where(eq(players.userId, destinationId)))[0].coins).toBe(57);
      expect((await db.select().from(inventory).where(eq(inventory.userId, destinationId)))[0].qty).toBe(2);
      expect(await db.select().from(buildings).where(eq(buildings.userId, destinationId))).toEqual(beforeBuildings);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  let uid = 0;

  beforeAll(async () => {
    await resetDb();
    uid = await setupUser("backuptester");
    await playOneSession();
    await seedExplorationData(uid);
    await seedGameData(uid);
  });

  afterAll(async () => {
    await resetDb();
    await pool.end();
  });

  it("导出含 SRS 核心表且 dailyStats 含 coinsEarned / xpEarned", async () => {
    const { content } = await exportProgress();
    const backup = JSON.parse(content) as ProgressBackup;
    expect(backup.app).toBe("word-island");
    expect(backup.version).toBe(2);
    expect(backup.wordProgress!.length).toBeGreaterThan(0);
    expect(backup.reviewLogs).toHaveLength(10);
    expect(backup.studySessions).toHaveLength(1);
    expect(backup.explorations).toHaveLength(1);
    expect(backup.explorations![0].events).toHaveLength(2);
    expect(backup.islandRaids).toHaveLength(1);
    expect(backup.regionProgress).toHaveLength(1);

    // Issue #155：攻克模型字段与道具/建筑/任务领取记录随备份导出
    const conquered = backup.wordProgress!.find((p) => p.conquered === true)!;
    expect(conquered).toBeDefined();
    expect(conquered.weight).toBe(2.5);
    expect(conquered.spellStreak).toBe(3);
    expect(conquered.reviewStreak).toBe(4);
    expect(backup.inventory).toHaveLength(2);
    expect(backup.inventory!.find((i) => i.itemKey === "energy_tea")!.qty).toBe(3);
    // 3 座：seedGameData 的 2 座 + 注册时自带的初始小屋（auth.ts seedUserGames，slot 5）
    expect(backup.buildings).toHaveLength(3);
    expect(backup.buildings!.find((b) => b.slot === 1)!.level).toBe(3);
    expect(backup.buildings!.find((b) => b.slot === 1)!.type).toBe("windmill");
    expect(backup.buildings!.find((b) => b.slot === 5)!.type).toBe("cabin");
    expect(backup.taskClaims).toHaveLength(2);
    expect(backup.taskClaims!.find((c) => c.taskKey === "lighthouse-checkin")!.claimedAt).toBe("2026-11-30T08:00:00.000Z");

    const [dbStat] = await db.select().from(dailyStats).orderBy(dailyStats.date);
    expect(dbStat.coinsEarned).toBeGreaterThan(0);
    const exportedStat = backup.dailyStats.find((s) => s.date === dbStat.date)!;
    expect(exportedStat).toBeDefined();
    expect(exportedStat.coinsEarned).toBe(dbStat.coinsEarned);
    expect(exportedStat.xpEarned).toBe(dbStat.xpEarned);
    expect(exportedStat.sessionsCompleted).toBe(dbStat.sessionsCompleted);
  });

  it("导出 → 清空 → 导入后 SRS 进度与恢复前一致，且重复导入幂等", async () => {
    const { content } = await exportProgress();
    const backup = JSON.parse(content) as ProgressBackup;

    const progressBefore = await canonProgress();
    const logsBefore = await canonLogs();
    const sessionsBefore = await canonSessions();
    const dailyBefore = await canonDaily();
    const inventoryBefore = await canonInventory();
    const buildingsBefore = await canonBuildings();
    const claimsBefore = await canonTaskClaims();
    const [playerBefore] = await db.select().from(players).where(eq(players.userId, uid));
    const explorationsBefore = await db.select().from(explorations).where(eq(explorations.userId, uid));
    const eventsBefore = await db.select().from(explorationEvents);
    const raidsBefore = await db.select().from(islandRaids).where(eq(islandRaids.userId, uid));
    const regionsBefore = await db.select().from(regionProgress).where(eq(regionProgress.userId, uid));
    expect(progressBefore.length).toBeGreaterThan(0);

    // 清空全部数据后重建账号再导入
    await resetDb();
    uid = await setupUser("backuptester");

    const summary = await importProgress(backup);
    expect(summary.wordProgress).toBe(progressBefore.length);
    expect(summary.reviewLogs).toBe(logsBefore.length);
    expect(summary.studySessions).toBe(1);
    expect(summary.explorations).toBe(1);
    expect(summary.explorationEvents).toBe(2);
    expect(summary.islandRaids).toBe(1);
    expect(summary.regionProgress).toBe(1);
    expect(summary.inventory).toBe(inventoryBefore.length);
    expect(summary.buildings).toBe(buildingsBefore.length);
    expect(summary.taskClaims).toBe(claimsBefore.length);
    expect(summary.skippedWordProgress).toBe(0);
    expect(summary.skippedReviewLogs).toBe(0);

    expect(await canonProgress()).toEqual(progressBefore);
    expect(await canonLogs()).toEqual(logsBefore);
    expect(await canonSessions()).toEqual(sessionsBefore);
    expect(await canonDaily()).toEqual(dailyBefore);
    expect(await canonInventory()).toEqual(inventoryBefore);
    expect(await canonBuildings()).toEqual(buildingsBefore);
    expect(await canonTaskClaims()).toEqual(claimsBefore);

    const [playerAfter] = await db.select().from(players).where(eq(players.userId, uid));
    expect(playerAfter.coins).toBe(playerBefore.coins);
    expect(playerAfter.xp).toBe(playerBefore.xp);
    expect(playerAfter.totalAnswered).toBe(playerBefore.totalAnswered);
    expect(playerAfter.totalCorrect).toBe(playerBefore.totalCorrect);

    const explorationsAfter = await db.select().from(explorations).where(eq(explorations.userId, uid));
    expect(explorationsAfter).toHaveLength(1);
    expect(explorationsAfter[0].regionKey).toBe(explorationsBefore[0].regionKey);
    expect(explorationsAfter[0].coinsEarned).toBe(explorationsBefore[0].coinsEarned);
    expect(explorationsAfter[0].status).toBe(explorationsBefore[0].status);
    const eventsAfter = await db.select().from(explorationEvents);
    expect(eventsAfter).toHaveLength(eventsBefore.length);
    expect(eventsAfter.map((e) => e.eventKey).sort()).toEqual(eventsBefore.map((e) => e.eventKey).sort());

    const raidsAfter = await db.select().from(islandRaids).where(eq(islandRaids.userId, uid));
    expect(raidsAfter).toHaveLength(1);
    expect(raidsAfter[0].status).toBe(raidsBefore[0].status);
    expect(raidsAfter[0].coinsEarned).toBe(raidsBefore[0].coinsEarned);
    const regionsAfter = await db.select().from(regionProgress).where(eq(regionProgress.userId, uid));
    expect(regionsAfter).toHaveLength(1);
    expect(regionsAfter[0].runs).toBe(regionsBefore[0].runs);

    // 恢复后的答题记录仍指向恢复后的场次（不悬垂）
    const [sessionAfter] = await db.select().from(studySessions).where(eq(studySessions.userId, uid));
    const logsAfter = await db.select().from(reviewLogs).where(eq(reviewLogs.userId, uid));
    expect(logsAfter.every((l) => l.sessionId === sessionAfter.id)).toBe(true);

    // 重复导入：各表行数不变
    const counts = async () => ({
      progress: (await db.select().from(wordProgress)).length,
      logs: (await db.select().from(reviewLogs)).length,
      sessions: (await db.select().from(studySessions)).length,
      explorations: (await db.select().from(explorations)).length,
      events: (await db.select().from(explorationEvents)).length,
      raids: (await db.select().from(islandRaids)).length,
      regions: (await db.select().from(regionProgress)).length,
      daily: (await db.select().from(dailyStats)).length,
      achievements: (await db.select().from(achievements)).length,
      decks: (await db.select().from(decks)).length,
      words: (await db.select().from(words)).length,
      inventory: (await db.select().from(inventory)).length,
      buildings: (await db.select().from(buildings)).length,
      taskClaims: (await db.select().from(taskClaims)).length,
    });
    const before2 = await counts();
    // 评审 nit 1：重复导入已领取的任务记录不应计入 summary.taskClaims
    //（onConflictDoNothing 跳过的行不是新恢复的行）
    const summary2 = await importProgress(backup);
    expect(summary2.taskClaims).toBe(0);
    expect(await counts()).toEqual(before2);
    expect(await canonProgress()).toEqual(progressBefore);
    expect(await canonLogs()).toEqual(logsBefore);
    expect(await canonInventory()).toEqual(inventoryBefore);
    expect(await canonBuildings()).toEqual(buildingsBefore);
    expect(await canonTaskClaims()).toEqual(claimsBefore);
  });

  it("v1 旧备份仍可导入（缺失 SRS 段按空处理）", async () => {
    await resetDb();
    uid = await setupUser("backuptesterv1");
    const v1: ProgressBackup = {
      app: "word-island",
      version: 1,
      exportedAt: new Date().toISOString(),
      player: { name: "岛主", coins: 50, xp: 10, streak: 2, bestStreak: 3, dailyGoal: 30, totalAnswered: 5, totalCorrect: 4 },
      decks: [{ name: "自建词库", kind: "custom", color: "leaf", description: "", words: [{ word: "apple", phonetic: "", pos: "n.", meaning: "苹果", example: "", translation: "", difficulty: 2 }] }],
      achievements: [{ key: "first_voyage", unlockedAt: new Date().toISOString() }],
      dailyStats: [{ date: "2026-11-30", newLearned: 1, reviewed: 0, correct: 0, total: 1, coinsEarned: 5, xpEarned: 2, sessionsCompleted: 0 }],
    };
    const summary = await importProgress(v1);
    expect(summary.decks).toBe(1);
    expect(summary.words).toBe(1);
    expect(summary.wordProgress).toBe(0);
    const [player] = await db.select().from(players).where(eq(players.userId, uid));
    expect(player.coins).toBe(50);
    const deckRows = await db.select().from(decks).where(eq(decks.userId, uid));
    expect(deckRows.some((d) => d.name === "自建词库")).toBe(true);
  });

  it("#155 之前的旧备份仍可导入：攻克字段缺失按缺省值，道具/建筑/任务领取段缺失按空处理", async () => {
    await resetDb();
    uid = await setupUser("backuptesterlegacy");
    // 模拟 #155 之前导出的 v2 备份：wordProgress 无 weight/spellStreak/reviewStreak/conquered，
    // 且无 inventory / buildings / taskClaims 三段
    const legacy: ProgressBackup = {
      app: "word-island",
      version: 2,
      exportedAt: new Date().toISOString(),
      player: { name: "岛主", coins: 10, xp: 5, streak: 1, bestStreak: 1, dailyGoal: 30, totalAnswered: 3, totalCorrect: 3 },
      decks: [{ name: "自建词库", kind: "custom", color: "leaf", description: "", words: [{ word: "apple", phonetic: "", pos: "n.", meaning: "苹果", example: "", translation: "", difficulty: 2 }] }],
      achievements: [],
      dailyStats: [],
      wordProgress: [
        {
          deckSlug: null,
          deckName: "自建词库",
          word: "apple",
          wordKey: "apple",
          status: "review",
          proficiency: 3,
          streak: 2,
          correctCount: 5,
          wrongCount: 1,
          lapses: 0,
          intervalMinutes: 1440,
          lastReviewedAt: null,
          nextReviewAt: null,
          firstLearnedAt: null,
          masteredAt: null,
        },
      ],
    };
    const summary = await importProgress(legacy);
    expect(summary.wordProgress).toBe(1);
    expect(summary.inventory).toBe(0);
    expect(summary.buildings).toBe(0);
    expect(summary.taskClaims).toBe(0);
    const [progress] = await db.select().from(wordProgress).where(eq(wordProgress.userId, uid));
    expect(progress).toBeDefined();
    expect(progress.weight).toBe(1);
    expect(progress.spellStreak).toBe(0);
    expect(progress.reviewStreak).toBe(0);
    expect(progress.conquered).toBe(false);
    expect(progress.status).toBe("review");
    expect(progress.proficiency).toBe(3);
    expect(await db.select().from(inventory).where(eq(inventory.userId, uid))).toHaveLength(0);
    // 缺失 buildings 段不碰已有建筑：注册时自带的初始小屋（slot 5）仍在
    const buildingRows = await db.select().from(buildings).where(eq(buildings.userId, uid));
    expect(buildingRows).toHaveLength(1);
    expect(buildingRows[0].type).toBe("cabin");
    expect(buildingRows[0].slot).toBe(5);
    expect(await db.select().from(taskClaims).where(eq(taskClaims.userId, uid))).toHaveLength(0);
  });

  it("v1 导入不清空已有内置词库的 slug（must-fix 1 回归）", async () => {
    await resetDb();
    uid = await setupUser("backuptesterslug");
    // 新账号播种的内置词库自带 slug
    const [deckBefore] = await db.select().from(decks).where(and(eq(decks.userId, uid), eq(decks.name, "IELTS 高频核心词")));
    expect(deckBefore).toBeDefined();
    expect(deckBefore.slug).toBe("ielts-core");

    // v1 备份的同名词库无 slug 字段（按名匹配到已有词库）
    const v1: ProgressBackup = {
      app: "word-island",
      version: 1,
      exportedAt: new Date().toISOString(),
      player: { name: "岛主", coins: 0, xp: 0, streak: 0, bestStreak: 0, dailyGoal: 30, totalAnswered: 0, totalCorrect: 0 },
      decks: [{ name: "IELTS 高频核心词", kind: "builtin", color: "ocean", description: "雅思听说读写通用的高频学术词汇", words: [{ word: "abandon", phonetic: "", pos: "v.", meaning: "放弃；抛弃", example: "", translation: "", difficulty: 2 }] }],
      achievements: [],
      dailyStats: [],
    };
    await importProgress(v1);

    const [deckAfter] = await db.select().from(decks).where(and(eq(decks.userId, uid), eq(decks.name, "IELTS 高频核心词")));
    expect(deckAfter.slug).toBe("ielts-core");
  });

  it("NPC 任务进度随备份恢复且重复导入幂等（must-fix 2）", async () => {
    await resetDb();
    uid = await setupUser("backuptesterquests");
    await seedQuestData(uid);
    const questsBefore = await canonQuests();
    expect(questsBefore).toHaveLength(2);

    const { content } = await exportProgress();
    const backup = JSON.parse(content) as ProgressBackup;
    expect(backup.playerQuests).toHaveLength(2);
    expect(backup.playerQuests!.find((q) => q.questKey === "q_hunt")!.claimedAt).toBe("2026-11-30T11:00:00.000Z");

    await resetDb();
    uid = await setupUser("backuptesterquests");
    const summary = await importProgress(backup);
    expect(summary.playerQuests).toBe(2);
    expect(await canonQuests()).toEqual(questsBefore);

    // 重复导入：任务进度行数不变、内容不变
    await importProgress(backup);
    const questsAfter = await db.select().from(playerQuests).where(eq(playerQuests.userId, uid));
    expect(questsAfter).toHaveLength(2);
    expect(await canonQuests()).toEqual(questsBefore);
  });

  describe("备份导入结构校验（Issue #173 N14）+ 日志脱敏（N13）", () => {
  /** 最小合法备份骨架：其余段缺省，v1 兼容路径 */
  function minimalBackup(): Record<string, unknown> {
    return {
      app: "word-island",
      version: 2,
      exportedAt: new Date().toISOString(),
      player: { name: "岛主", coins: 0, xp: 0, streak: 0, bestStreak: 0, dailyGoal: 30, totalAnswered: 0, totalCorrect: 0 },
      decks: [],
      achievements: [],
      dailyStats: [],
    };
  }

  function oneWordProgress(overrides: Record<string, unknown>): Record<string, unknown> {
    return {
      deckSlug: null,
      deckName: "自建词库",
      word: "apple",
      wordKey: "apple",
      status: "new",
      proficiency: 0,
      streak: 0,
      correctCount: 0,
      wrongCount: 0,
      lapses: 0,
      intervalMinutes: 0,
      lastReviewedAt: null,
      nextReviewAt: null,
      firstLearnedAt: null,
      masteredAt: null,
      ...overrides,
    };
  }

  it("非法 wordProgress.status 被拒绝，不入库", async () => {
    const bad = minimalBackup();
    bad.wordProgress = [oneWordProgress({ status: "hacked-status" })];
    await expect(importProgress(bad as unknown as ProgressBackup)).rejects.toThrow("备份文件结构无效");
  });

  it("非法 studySessions.kind / reviewLogs.mode 被拒绝", async () => {
    const badKind = minimalBackup();
    badKind.studySessions = [
      {
        id: 1,
        deckSlug: null,
        deckName: "自建词库",
        kind: "hacked-kind",
        questions: [],
        total: 0,
        answered: 0,
        correct: 0,
        currentStreak: 0,
        bestStreak: 0,
        coinsEarned: 0,
        xpEarned: 0,
        bonusCoins: 0,
        bonusXp: 0,
        startedAt: new Date().toISOString(),
        finishedAt: null,
      },
    ];
    await expect(importProgress(badKind as unknown as ProgressBackup)).rejects.toThrow("备份文件结构无效");

    const badMode = minimalBackup();
    badMode.reviewLogs = [
      {
        deckSlug: null,
        deckName: "自建词库",
        word: "apple",
        wordKey: "apple",
        sessionId: null,
        mode: "hacked-mode",
        correct: true,
        quality: 1,
        responseMs: 1000,
        createdAt: new Date().toISOString(),
      },
    ];
    await expect(importProgress(badMode as unknown as ProgressBackup)).rejects.toThrow("备份文件结构无效");
  });

  it("探索 status 只接受 active/finished/retreated，won/lost 被拒绝（那是保卫战的取值）", async () => {
    const bad = minimalBackup();
    bad.explorations = [
      {
        regionKey: "meadow",
        status: "won",
        totalEvents: 0,
        resolvedEvents: 0,
        hearts: 3,
        maxHearts: 3,
        answered: 0,
        correct: 0,
        currentStreak: 0,
        bestStreak: 0,
        coinsEarned: 0,
        xpEarned: 0,
        monstersDefeated: 0,
        chestsFound: 0,
        bonusCoins: 0,
        bonusXp: 0,
        itemsFound: [],
        report: [],
        startedAt: new Date().toISOString(),
        finishedAt: null,
        events: [],
      },
    ];
    await expect(importProgress(bad as unknown as ProgressBackup)).rejects.toThrow("备份文件结构无效");

    // 合法取值应能导入：先建用户（外层 afterAll 之前，池仍可用）
    await resetDb();
    await setupUser("backuptester173exp");
    const ok = minimalBackup();
    (ok as { explorations: Record<string, unknown>[] }).explorations = [
      { ...(bad.explorations as Record<string, unknown>[])[0], status: "finished" },
    ];
    await expect(importProgress(ok as unknown as ProgressBackup)).resolves.toBeDefined();
  });

  it("非法事件 kind / 保卫战 status 被拒绝", async () => {
    const badEvent = minimalBackup();
    badEvent.explorations = [
      {
        regionKey: "meadow",
        status: "active",
        totalEvents: 1,
        resolvedEvents: 0,
        hearts: 3,
        maxHearts: 3,
        answered: 0,
        correct: 0,
        currentStreak: 0,
        bestStreak: 0,
        coinsEarned: 0,
        xpEarned: 0,
        monstersDefeated: 0,
        chestsFound: 0,
        bonusCoins: 0,
        bonusXp: 0,
        itemsFound: [],
        report: [],
        startedAt: new Date().toISOString(),
        finishedAt: null,
        events: [
          { eventKey: "e1", kind: "hacked-kind", position: 0, status: "pending", payload: {}, coinsEarned: 0, xpEarned: 0, resolvedAt: null },
        ],
      },
    ];
    await expect(importProgress(badEvent as unknown as ProgressBackup)).rejects.toThrow("备份文件结构无效");

    const badRaid = minimalBackup();
    badRaid.islandRaids = [
      {
        day: "2026-12-09",
        waves: [],
        status: "finished",
        wavesTotal: 0,
        wavesResolved: 0,
        hearts: 3,
        maxHearts: 3,
        coinsEarned: 0,
        createdAt: new Date().toISOString(),
        finishedAt: null,
      },
    ];
    await expect(importProgress(badRaid as unknown as ProgressBackup)).rejects.toThrow("备份文件结构无效");
  });

  it("超大 JSON 文本被 importProgressAction 直接拒绝（5MB 上限）", async () => {
    await resetDb();
    const uid = await setupUser("backuptester173size");
    void uid;
    const { content } = await exportProgress();
    const padded = content + " ".repeat(MAX_BACKUP_JSON_BYTES + 1);
    expect(padded.length).toBeGreaterThan(MAX_BACKUP_JSON_BYTES);
    const res = await importProgressAction(padded);
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.error).toContain("备份文件过大");
  });

  it("run() 日志不打印原始错误对象（Issue #173 N13）：crafted 备份里的标记串不出现在 console.error 里", async () => {
    const marker = "SECRET_MARKER_173_N13";
    const bad = minimalBackup();
    bad.wordProgress = [oneWordProgress({ status: marker })];
    const spy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const res = await importProgressAction(JSON.stringify(bad));
      expect(res.ok).toBe(false);
      const logged = spy.mock.calls.map((c) => c.map(String).join(" ")).join("\n");
      expect(logged).not.toContain(marker);
      // 脱敏后只剩通用文案，不回显 zod 原始错误（含 received 值）
      expect(logged).toContain("操作失败，请稍后重试");
    } finally {
      spy.mockRestore();
    }
  });
});
});
