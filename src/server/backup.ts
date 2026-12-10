import { db } from "@/db";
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
import { and, asc, eq, inArray } from "drizzle-orm";
import type {
  BackupBuilding,
  BackupExploration,
  BackupInventoryItem,
  BackupIslandRaid,
  BackupPlayerQuest,
  BackupRegionProgress,
  BackupReviewLog,
  BackupStudySession,
  BackupTaskClaim,
  BackupWordProgress,
  ProgressBackup,
} from "@/lib/types";
import type { WordInput } from "@/lib/vocab/parse";
import { DAILY_TASKS } from "@/lib/game/tasks";
import { normalizeWord } from "@/lib/utils";
import { ensureSeeded } from "./player";
import { currentUserId } from "./session";
import { legacyGameArchived } from "./legacy-game";
import { backupProgressSchema } from "./validate";

export const BACKUP_VERSION = 2;

const iso = (d: Date | null | undefined): string | null => (d ? d.toISOString() : null);

/**
 * 导出完整学习进度备份（Issue #14，version 2；Issue #155 补齐攻克模型字段与道具/建筑/任务领取记录）：
 * 玩家档案、全部词库及其单词、SRS 核心进度（wordProgress / reviewLogs /
 * studySessions，含 #60 攻克模型 weight / spellStreak / reviewStreak / conquered）、
 * 探索与岛屿保卫战进度、区域进度、NPC 任务进度（playerQuests）、道具（inventory）、
 * 建筑（buildings）、任务领取记录（taskClaims）、已解锁成就、每日统计。
 * 内容为纯 JSON，可供用户本地保存后恢复。
 */
export async function exportProgress(): Promise<{ filename: string; content: string; mime: string }> {
  await ensureSeeded();
  const uid = await currentUserId();
  const [player] = await db.select().from(players).where(eq(players.userId, uid)).limit(1);
  const deckRows = await db.select().from(decks).where(eq(decks.userId, uid)).orderBy(asc(decks.id));
  const achievementRows = await db.select().from(achievements).where(eq(achievements.userId, uid)).orderBy(asc(achievements.key));
  const statRows = await db.select().from(dailyStats).where(eq(dailyStats.userId, uid)).orderBy(asc(dailyStats.date));
  const sessionRows = await db.select().from(studySessions).where(eq(studySessions.userId, uid)).orderBy(asc(studySessions.startedAt));
  const progressRows = await db.select().from(wordProgress).where(eq(wordProgress.userId, uid)).orderBy(asc(wordProgress.wordId));
  const logRows = await db.select().from(reviewLogs).where(eq(reviewLogs.userId, uid)).orderBy(asc(reviewLogs.createdAt));
  const explorationRows = await db.select().from(explorations).where(eq(explorations.userId, uid)).orderBy(asc(explorations.startedAt));
  const raidRows = await db.select().from(islandRaids).where(eq(islandRaids.userId, uid)).orderBy(asc(islandRaids.day));
  const regionRows = await db.select().from(regionProgress).where(eq(regionProgress.userId, uid)).orderBy(asc(regionProgress.regionKey));
  const questRows = await db.select().from(playerQuests).where(eq(playerQuests.userId, uid)).orderBy(asc(playerQuests.questKey));
  const inventoryRows = await db.select().from(inventory).where(eq(inventory.userId, uid)).orderBy(asc(inventory.itemKey));
  const buildingRows = await db.select().from(buildings).where(eq(buildings.userId, uid)).orderBy(asc(buildings.slot));
  const claimRows = await db.select().from(taskClaims).where(eq(taskClaims.userId, uid)).orderBy(asc(taskClaims.date), asc(taskClaims.taskKey));

  const deckById = new Map(deckRows.map((d) => [d.id, d]));

  // 单词按词库分组导出（与 v1 相同结构，另加 slug 供导入时匹配词库）
  const decksPayload = await Promise.all(
    deckRows.map(async (d) => {
      const wordRows = await db.select().from(words).where(eq(words.deckId, d.id)).orderBy(asc(words.id));
      const items: WordInput[] = wordRows.map((r) => ({
        word: r.word,
        phonetic: r.phonetic,
        pos: r.pos,
        meaning: r.meaning,
        example: r.example,
        translation: r.translation,
        difficulty: r.difficulty,
      }));
      return { slug: d.slug, name: d.name, kind: d.kind, color: d.color, description: d.description, words: items };
    }),
  );

  // SRS 进度与答题记录按「词库 slug + 归一化词形」定位单词（恢复后单词 id 会变，不能存 id）
  const wordIds = [...new Set([...progressRows.map((p) => p.wordId), ...logRows.map((l) => l.wordId)])];
  const wordById = new Map<number, { word: string; wordKey: string; deckId: number }>();
  if (wordIds.length > 0) {
    const wordRows = await db.select().from(words).where(inArray(words.id, wordIds));
    for (const w of wordRows) wordById.set(w.id, { word: w.word, wordKey: w.wordKey, deckId: w.deckId });
  }
  const locateWord = (wordId: number): { deckSlug: string | null; deckName: string; word: string; wordKey: string } | null => {
    const w = wordById.get(wordId);
    if (!w) return null;
    const deck = deckById.get(w.deckId);
    return { deckSlug: deck?.slug ?? null, deckName: deck?.name ?? "", word: w.word, wordKey: w.wordKey };
  };

  const wordProgressPayload: BackupWordProgress[] = [];
  for (const p of progressRows) {
    const loc = locateWord(p.wordId);
    if (!loc) continue; // 词库已删、级联残留的进度行不导出
    wordProgressPayload.push({
      ...loc,
      status: p.status,
      proficiency: p.proficiency,
      streak: p.streak,
      correctCount: p.correctCount,
      wrongCount: p.wrongCount,
      lapses: p.lapses,
      intervalMinutes: p.intervalMinutes,
      // Issue #155：攻克模型 4 字段（#60），缺了它们恢复后权重/攻克状态会重置
      weight: p.weight,
      spellStreak: p.spellStreak,
      reviewStreak: p.reviewStreak,
      conquered: p.conquered,
      known: p.known,
      lastReviewedAt: iso(p.lastReviewedAt),
      nextReviewAt: iso(p.nextReviewAt),
      firstLearnedAt: iso(p.firstLearnedAt),
      masteredAt: iso(p.masteredAt),
    });
  }

  const reviewLogsPayload: BackupReviewLog[] = [];
  for (const l of logRows) {
    const loc = locateWord(l.wordId);
    if (!loc) continue;
    reviewLogsPayload.push({
      ...loc,
      sessionId: l.sessionId,
      mode: l.mode,
      correct: l.correct,
      quality: l.quality,
      responseMs: l.responseMs,
      createdAt: l.createdAt.toISOString(),
    });
  }

  const studySessionsPayload: BackupStudySession[] = sessionRows.map((s) => ({
    id: s.id,
    deckSlug: s.deckId != null ? (deckById.get(s.deckId)?.slug ?? null) : null,
    deckName: s.deckName,
    kind: s.kind,
    questions: s.questions,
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
    finishedAt: iso(s.finishedAt),
  }));

  const explorationIds = explorationRows.map((e) => e.id);
  const eventByExploration = new Map<number, typeof explorationEvents.$inferSelect[]>();
  if (explorationIds.length > 0) {
    const eventRows = await db
      .select()
      .from(explorationEvents)
      .where(inArray(explorationEvents.explorationId, explorationIds))
      .orderBy(asc(explorationEvents.position));
    for (const ev of eventRows) {
      const list = eventByExploration.get(ev.explorationId) ?? [];
      list.push(ev);
      eventByExploration.set(ev.explorationId, list);
    }
  }
  const explorationsPayload: BackupExploration[] = explorationRows.map((e) => ({
    regionKey: e.regionKey,
    status: e.status,
    totalEvents: e.totalEvents,
    resolvedEvents: e.resolvedEvents,
    hearts: e.hearts,
    maxHearts: e.maxHearts,
    answered: e.answered,
    correct: e.correct,
    currentStreak: e.currentStreak,
    bestStreak: e.bestStreak,
    coinsEarned: e.coinsEarned,
    xpEarned: e.xpEarned,
    monstersDefeated: e.monstersDefeated,
    chestsFound: e.chestsFound,
    bonusCoins: e.bonusCoins,
    bonusXp: e.bonusXp,
    itemsFound: e.itemsFound,
    report: e.report,
    startedAt: e.startedAt.toISOString(),
    finishedAt: iso(e.finishedAt),
    events: (eventByExploration.get(e.id) ?? []).map((ev) => ({
      eventKey: ev.eventKey,
      kind: ev.kind,
      position: ev.position,
      status: ev.status,
      payload: ev.payload,
      coinsEarned: ev.coinsEarned,
      xpEarned: ev.xpEarned,
      resolvedAt: iso(ev.resolvedAt),
    })),
  }));

  const backup: ProgressBackup = {
    app: "word-island",
    version: BACKUP_VERSION,
    exportedAt: new Date().toISOString(),
    player: {
      name: player?.name ?? "岛主",
      coins: player?.coins ?? 0,
      xp: player?.xp ?? 0,
      streak: player?.streak ?? 0,
      bestStreak: player?.bestStreak ?? 0,
      dailyGoal: player?.dailyGoal ?? 30,
      totalAnswered: player?.totalAnswered ?? 0,
      totalCorrect: player?.totalCorrect ?? 0,
      lastStudyDate: player?.lastStudyDate ?? null,
      lastLoginRewardDate: player?.lastLoginRewardDate ?? null,
    },
    decks: decksPayload,
    achievements: achievementRows.map((a) => ({ key: a.key, unlockedAt: a.unlockedAt.toISOString() })),
    dailyStats: statRows.map((s) => ({
      date: s.date,
      newLearned: s.newLearned,
      reviewed: s.reviewed,
      correct: s.correct,
      total: s.total,
      coinsEarned: s.coinsEarned,
      xpEarned: s.xpEarned,
      sessionsCompleted: s.sessionsCompleted,
      bestStreak: s.bestStreak,
      articlesRead: s.articlesRead,
      readingSeconds: s.readingSeconds,
    })),
    wordProgress: wordProgressPayload,
    reviewLogs: reviewLogsPayload,
    studySessions: studySessionsPayload,
    explorations: explorationsPayload,
    islandRaids: raidRows.map(
      (r): BackupIslandRaid => ({
        day: r.day,
        waves: r.waves,
        status: r.status,
        wavesTotal: r.wavesTotal,
        wavesResolved: r.wavesResolved,
        hearts: r.hearts,
        maxHearts: r.maxHearts,
        coinsEarned: r.coinsEarned,
        createdAt: r.createdAt.toISOString(),
        finishedAt: iso(r.finishedAt),
      }),
    ),
    regionProgress: regionRows.map(
      (r): BackupRegionProgress => ({
        regionKey: r.regionKey,
        runs: r.runs,
        eventsResolved: r.eventsResolved,
        monstersDefeated: r.monstersDefeated,
        chestsFound: r.chestsFound,
        lastRunAt: iso(r.lastRunAt),
      }),
    ),
    playerQuests: questRows.map(
      (q): BackupPlayerQuest => ({
        questKey: q.questKey,
        npcKey: q.npcKey,
        progress: q.progress,
        target: q.target,
        claimedAt: iso(q.claimedAt),
      }),
    ),
    // Issue #155：道具 / 建筑 / 任务领取记录（此前未导出，恢复后全部丢失；
    // taskClaims 缺失还会让已领取任务可再次领取）
    inventory: inventoryRows.map(
      (r): BackupInventoryItem => ({
        itemKey: r.itemKey,
        qty: r.qty,
      }),
    ),
    buildings: buildingRows.map(
      (r): BackupBuilding => ({
        type: r.type,
        level: r.level,
        slot: r.slot,
        builtAt: r.builtAt.toISOString(),
        upgradedAt: iso(r.upgradedAt),
      }),
    ),
    taskClaims: claimRows.map(
      (r): BackupTaskClaim => ({
        date: r.date,
        taskKey: r.taskKey,
        claimedAt: r.claimedAt.toISOString(),
      }),
    ),
  };

  const safeDate = backup.exportedAt.slice(0, 10);
  return { filename: `word-island-backup-${safeDate}.json`, content: JSON.stringify(backup, null, 2), mime: "application/json" };
}

export interface ImportSummary {
  assetRestoreDeferred: boolean;
  decks: number;
  words: number;
  wordProgress: number;
  reviewLogs: number;
  studySessions: number;
  explorations: number;
  explorationEvents: number;
  islandRaids: number;
  regionProgress: number;
  playerQuests: number;
  inventory: number;
  buildings: number;
  taskClaims: number;
  achievements: number;
  dailyStats: number;
  skippedWordProgress: number;
  skippedReviewLogs: number;
}

/**
 * 导入学习进度备份（Issue #14 新增；此前只有导出，恢复功能标注为“后续迭代”）。
 *
 * 幂等：同一份备份重复导入不会产生重复行——词库/单词/成就是按自然键去重，
 * 每日统计与区域进度按自然键更新，学习场次与答题记录按内容指纹去重，
 * 探索与保卫战按（区域/日期 + 开始时间）去重，道具/建筑按自然键覆盖写入，
 * 任务领取记录按自然键去重插入（已领取的不动）。
 * 导入顺序按外键依赖：词库 → 单词 → SRS 进度/场次/记录 → 探索 → 其他进度 → 玩家
 * （玩家放最后：锁顺序要求，见事务末尾注释）。
 * v1 备份（无 SRS 段）仍可导入，缺失的段按空处理；#155 之前的备份缺攻克模型
 * 4 字段与 inventory / buildings / taskClaims 三段，同样按缺省值/空处理。
 */
export async function importProgress(backup: ProgressBackup): Promise<ImportSummary> {
  if (!backup || backup.app !== "word-island") throw new Error("不是 Word Island 的备份文件");
  if (backup.version !== 1 && backup.version !== 2) throw new Error(`不支持的备份版本：${backup.version}`);
  if (!Array.isArray(backup.decks)) throw new Error("备份文件缺少词库数据");
  // Issue #173 N14：入库前用 zod 全量校验备份结构——枚举字段白名单
  //（status / kind / mode 等只接受代码里真实存在的取值），字符串与数组
  // 设上限；crafted 备份的非法枚举值在此被拦下，不再原样写入。
  // 校验用解析后的值继续走（zod 会去掉未知字段、做 trim 等规范化）。
  const parsed = backupProgressSchema.safeParse(backup);
  if (!parsed.success) {
    const first = parsed.error.issues[0];
    throw new Error(`备份文件结构无效：${first.path.join(".")} ${first.message}`);
  }
  backup = parsed.data as ProgressBackup;

  await ensureSeeded();
  const uid = await currentUserId();
  const restoreLegacyAssets = !legacyGameArchived();
  const summary: ImportSummary = {
    assetRestoreDeferred: !restoreLegacyAssets,
    decks: 0,
    words: 0,
    wordProgress: 0,
    reviewLogs: 0,
    studySessions: 0,
    explorations: 0,
    explorationEvents: 0,
    islandRaids: 0,
    regionProgress: 0,
    playerQuests: 0,
    inventory: 0,
    buildings: 0,
    taskClaims: 0,
    achievements: 0,
    dailyStats: 0,
    skippedWordProgress: 0,
    skippedReviewLogs: 0,
  };

  await db.transaction(async (tx) => {
    // 2. 词库：优先按 slug 匹配（内置词库），无 slug 按名称匹配；不存在则新建
    const deckIdByKey = new Map<string, number>();
    const deckKey = (slug: string | null | undefined, name: string): string => (slug ? `slug:${slug}` : `name:${name}`);
    for (const d of backup.decks) {
      const slug = d.slug ?? null;
      let deckId: number | undefined;
      if (slug) {
        const [row] = await tx
          .select({ id: decks.id })
          .from(decks)
          .where(and(eq(decks.userId, uid), eq(decks.slug, slug)))
          .limit(1);
        deckId = row?.id;
      }
      if (!deckId) {
        const [row] = await tx
          .select({ id: decks.id })
          .from(decks)
          .where(and(eq(decks.userId, uid), eq(decks.name, d.name)))
          .limit(1);
        deckId = row?.id;
      }
      if (deckId) {
        // v1 备份无 slug：只在备份提供 slug 时才更新，避免把内置词库的 slug 置 NULL
        // （置 NULL 后 restoreBuiltinDeck 按 slug 查找会失效，且后续 v2 导出也丢 slug）
        await tx
          .update(decks)
          .set({ ...(slug ? { slug } : {}), name: d.name, kind: d.kind, color: d.color, description: d.description ?? "" })
          .where(eq(decks.id, deckId));
      } else {
        const [row] = await tx
          .insert(decks)
          .values({ userId: uid, slug, name: d.name, kind: d.kind, color: d.color, description: d.description ?? "" })
          .returning({ id: decks.id });
        deckId = row.id;
      }
      deckIdByKey.set(deckKey(slug, d.name), deckId);
      summary.decks += 1;
    }

    // 3. 单词：按（词库 id，归一化词形）去重；已存在则保留原行（及其学习记录）
    const wordIdByKey = new Map<string, number>();
    for (const d of backup.decks) {
      const deckId = deckIdByKey.get(deckKey(d.slug ?? null, d.name));
      if (!deckId) continue;
      const existing = await tx.select({ id: words.id, wordKey: words.wordKey }).from(words).where(eq(words.deckId, deckId));
      const idByWordKey = new Map(existing.map((w) => [w.wordKey, w.id]));
      const toInsert: { userId: number; deckId: number; wordKey: string; word: string; phonetic: string; pos: string; meaning: string; example: string; translation: string; difficulty: number }[] = [];
      for (const item of d.words ?? []) {
        const key = normalizeWord(item.word);
        if (!key) continue;
        const existingId = idByWordKey.get(key);
        if (existingId) {
          wordIdByKey.set(`${deckId}:${key}`, existingId);
          continue;
        }
        idByWordKey.set(key, -1); // 本批内去重占位
        toInsert.push({
          userId: uid,
          deckId,
          wordKey: key,
          word: item.word.trim(),
          phonetic: item.phonetic?.trim() ?? "",
          pos: item.pos?.trim() ?? "",
          meaning: item.meaning.trim(),
          example: item.example?.trim() ?? "",
          translation: item.translation?.trim() ?? "",
          difficulty: Math.min(5, Math.max(1, Math.round(Number(item.difficulty) || 2))),
        });
      }
      for (let i = 0; i < toInsert.length; i += 200) {
        const inserted = await tx
          .insert(words)
          .values(toInsert.slice(i, i + 200))
          .onConflictDoNothing()
          .returning({ id: words.id, wordKey: words.wordKey });
        for (const row of inserted) wordIdByKey.set(`${deckId}:${row.wordKey}`, row.id);
      }
      // 占位行（本批内重复或并发插入）回填真实 id
      for (const [key, id] of [...idByWordKey.entries()]) {
        if (id === -1) {
          const [row] = await tx
            .select({ id: words.id })
            .from(words)
            .where(and(eq(words.deckId, deckId), eq(words.wordKey, key)))
            .limit(1);
          if (row) wordIdByKey.set(`${deckId}:${key}`, row.id);
        }
      }
      summary.words += toInsert.length;
    }

    // 单词定位：备份里的进度/记录用（词库 slug 或名 + 归一化词形）找恢复后的单词 id
    const resolveWordId = (deckSlug: string | null | undefined, deckName: string, wordKey: string): number | undefined => {
      const deckId = deckIdByKey.get(deckKey(deckSlug ?? null, deckName));
      if (!deckId) return undefined;
      return wordIdByKey.get(`${deckId}:${normalizeWord(wordKey)}`);
    };

    // 4. SRS 进度：按 wordId 唯一键覆盖写入（恢复后艾宾浩斯间隔与下次复习时间与导出时一致）
    for (const p of backup.wordProgress ?? []) {
      const wordId = resolveWordId(p.deckSlug, p.deckName, p.wordKey);
      if (!wordId) {
        summary.skippedWordProgress += 1;
        continue;
      }
      // #154 后续：写进度行前先锁单词行 + 进度行（锁顺序与 submitAnswer /
      // setFamiliarity 一致：单词行 → 进度行），与并发的作答/标熟悉串行化。
      // 否则恢复的盲写 upsert 会与并发写入交错：无行时答题方已按空 prev 算出
      // next，恢复插入后再被其 onConflictDoUpdate 用空值覆盖（快照计数丢失）；
      // 标熟悉的裸 insert 也会撞上恢复在途的插入行报 23505。
      await tx.select({ id: words.id }).from(words).where(eq(words.id, wordId)).for("update");
      await tx.select({ id: wordProgress.id }).from(wordProgress).where(eq(wordProgress.wordId, wordId)).for("update");
      const values = {
        userId: uid,
        wordId,
        status: p.status,
        proficiency: p.proficiency,
        streak: p.streak,
        correctCount: p.correctCount,
        wrongCount: p.wrongCount,
        lapses: p.lapses,
        intervalMinutes: p.intervalMinutes,
        // Issue #155：旧备份（#155 之前导出）无这 4 字段，按列缺省值处理
        weight: p.weight ?? 1,
        spellStreak: p.spellStreak ?? 0,
        reviewStreak: p.reviewStreak ?? 0,
        conquered: p.conquered ?? false,
        known: p.known ?? false,
        lastReviewedAt: p.lastReviewedAt ? new Date(p.lastReviewedAt) : null,
        nextReviewAt: p.nextReviewAt ? new Date(p.nextReviewAt) : null,
        firstLearnedAt: p.firstLearnedAt ? new Date(p.firstLearnedAt) : null,
        masteredAt: p.masteredAt ? new Date(p.masteredAt) : null,
      };
      await tx
        .insert(wordProgress)
        .values(values)
        .onConflictDoUpdate({ target: wordProgress.wordId, set: values });
      summary.wordProgress += 1;
    }

    // 5. 学习场次：按（词库名、类型、开始时间、题量、答题数、答对数）指纹去重；
    //    同时建立「导出时场次 id → 恢复后场次 id」映射，供答题记录恢复 sessionId 用
    const sessionIdMap = new Map<number, number>();
    const existingSessions = await tx.select().from(studySessions).where(eq(studySessions.userId, uid));
    const sessionKey = (s: { deckName: string; kind: string; startedAt: Date; total: number; answered: number; correct: number }): string =>
      `${s.deckName}|${s.kind}|${s.startedAt.toISOString()}|${s.total}|${s.answered}|${s.correct}`;
    const sessionIdByKey = new Map(existingSessions.map((s) => [sessionKey(s), s.id]));
    for (const s of backup.studySessions ?? []) {
      const deckId = deckIdByKey.get(deckKey(s.deckSlug ?? null, s.deckName)) ?? null;
      const values = {
        userId: uid,
        deckId,
        deckName: s.deckName,
        kind: s.kind,
        questions: s.questions,
        total: s.total,
        answered: s.answered,
        correct: s.correct,
        currentStreak: s.currentStreak,
        bestStreak: s.bestStreak,
        coinsEarned: s.coinsEarned,
        xpEarned: s.xpEarned,
        bonusCoins: s.bonusCoins,
        bonusXp: s.bonusXp,
        startedAt: new Date(s.startedAt),
        finishedAt: s.finishedAt ? new Date(s.finishedAt) : null,
      };
      const key = sessionKey(values);
      const existingId = sessionIdByKey.get(key);
      if (existingId) {
        sessionIdMap.set(s.id, existingId);
        continue;
      }
      const [row] = await tx.insert(studySessions).values(values).returning({ id: studySessions.id });
      sessionIdByKey.set(key, row.id);
      sessionIdMap.set(s.id, row.id);
      summary.studySessions += 1;
    }

    // 6. 答题记录：按（单词、映射后场次、题型、结果、质量、耗时、创建时间）指纹去重
    const existingLogs = await tx.select().from(reviewLogs).where(eq(reviewLogs.userId, uid));
    const logKey = (l: { wordId: number; sessionId: number | null; mode: string; correct: boolean; quality: number; responseMs: number; createdAt: Date }): string =>
      `${l.wordId}|${l.sessionId ?? ""}|${l.mode}|${l.correct}|${l.quality}|${l.responseMs}|${l.createdAt.toISOString()}`;
    const logKeys = new Set(existingLogs.map(logKey));
    for (const l of backup.reviewLogs ?? []) {
      const wordId = resolveWordId(l.deckSlug, l.deckName, l.wordKey);
      if (!wordId) {
        summary.skippedReviewLogs += 1;
        continue;
      }
      const values = {
        userId: uid,
        wordId,
        sessionId: l.sessionId != null ? (sessionIdMap.get(l.sessionId) ?? null) : null,
        mode: l.mode,
        correct: l.correct,
        quality: l.quality,
        responseMs: l.responseMs,
        createdAt: new Date(l.createdAt),
      };
      const key = logKey(values);
      if (logKeys.has(key)) continue;
      logKeys.add(key);
      await tx.insert(reviewLogs).values(values);
      summary.reviewLogs += 1;
    }

    // 7. 探索：按（区域、开始时间）去重；事件随探索一起恢复（position 在同一次探索内唯一）
    const existingExplorations = await tx.select().from(explorations).where(eq(explorations.userId, uid));
    const explorationIdByKey = new Map(existingExplorations.map((e) => [`${e.regionKey}|${e.startedAt.toISOString()}`, e.id]));
    for (const e of restoreLegacyAssets ? backup.explorations ?? [] : []) {
      const key = `${e.regionKey}|${new Date(e.startedAt).toISOString()}`;
      if (explorationIdByKey.has(key)) continue;
      const [row] = await tx
        .insert(explorations)
        .values({
          userId: uid,
          regionKey: e.regionKey,
          status: e.status,
          totalEvents: e.totalEvents,
          resolvedEvents: e.resolvedEvents,
          hearts: e.hearts,
          maxHearts: e.maxHearts,
          answered: e.answered,
          correct: e.correct,
          currentStreak: e.currentStreak,
          bestStreak: e.bestStreak,
          coinsEarned: e.coinsEarned,
          xpEarned: e.xpEarned,
          monstersDefeated: e.monstersDefeated,
          chestsFound: e.chestsFound,
          bonusCoins: e.bonusCoins,
          bonusXp: e.bonusXp,
          itemsFound: e.itemsFound ?? [],
          report: e.report ?? [],
          startedAt: new Date(e.startedAt),
          finishedAt: e.finishedAt ? new Date(e.finishedAt) : null,
        })
        .returning({ id: explorations.id });
      explorationIdByKey.set(key, row.id);
      summary.explorations += 1;
      for (const ev of e.events ?? []) {
        await tx.insert(explorationEvents).values({
          explorationId: row.id,
          eventKey: ev.eventKey,
          kind: ev.kind,
          position: ev.position,
          status: ev.status,
          payload: ev.payload,
          coinsEarned: ev.coinsEarned,
          xpEarned: ev.xpEarned,
          resolvedAt: ev.resolvedAt ? new Date(ev.resolvedAt) : null,
        });
        summary.explorationEvents += 1;
      }
    }

    // 8. 岛屿保卫战：每天最多一场，按（用户、日期）覆盖写入
    for (const r of restoreLegacyAssets ? backup.islandRaids ?? [] : []) {
      const values = {
        userId: uid,
        day: r.day,
        waves: r.waves,
        status: r.status,
        wavesTotal: r.wavesTotal,
        wavesResolved: r.wavesResolved,
        hearts: r.hearts,
        maxHearts: r.maxHearts,
        coinsEarned: r.coinsEarned,
        createdAt: new Date(r.createdAt),
        finishedAt: r.finishedAt ? new Date(r.finishedAt) : null,
      };
      const [existing] = await tx
        .select({ id: islandRaids.id })
        .from(islandRaids)
        .where(and(eq(islandRaids.userId, uid), eq(islandRaids.day, r.day)))
        .limit(1);
      if (existing) {
        await tx.update(islandRaids).set(values).where(eq(islandRaids.id, existing.id));
      } else {
        await tx.insert(islandRaids).values(values);
      }
      summary.islandRaids += 1;
    }

    // 9. 区域进度：按（用户、区域）覆盖写入
    for (const r of restoreLegacyAssets ? backup.regionProgress ?? [] : []) {
      const values = {
        userId: uid,
        regionKey: r.regionKey,
        runs: r.runs,
        eventsResolved: r.eventsResolved,
        monstersDefeated: r.monstersDefeated,
        chestsFound: r.chestsFound,
        lastRunAt: r.lastRunAt ? new Date(r.lastRunAt) : null,
      };
      const [existing] = await tx
        .select({ id: regionProgress.id })
        .from(regionProgress)
        .where(and(eq(regionProgress.userId, uid), eq(regionProgress.regionKey, r.regionKey)))
        .limit(1);
      if (existing) {
        await tx.update(regionProgress).set(values).where(eq(regionProgress.id, existing.id));
      } else {
        await tx.insert(regionProgress).values(values);
      }
      summary.regionProgress += 1;
    }

    // 10. 成就：按 key 去重，已解锁的不动（保留最早解锁时间）
    for (const a of backup.achievements ?? []) {
      const [existing] = await tx
        .select({ id: achievements.id })
        .from(achievements)
        .where(and(eq(achievements.userId, uid), eq(achievements.key, a.key)))
        .limit(1);
      if (existing) continue;
      await tx.insert(achievements).values({ userId: uid, key: a.key, unlockedAt: new Date(a.unlockedAt) });
      summary.achievements += 1;
    }

    // 11. 每日统计：按（用户、日期）覆盖写入（含 coinsEarned / xpEarned，Issue #14 修复点）
    for (const s of backup.dailyStats ?? []) {
      const values = {
        userId: uid,
        date: s.date,
        newLearned: s.newLearned,
        reviewed: s.reviewed,
        correct: s.correct,
        total: s.total,
        coinsEarned: s.coinsEarned ?? 0,
        xpEarned: s.xpEarned ?? 0,
        sessionsCompleted: s.sessionsCompleted,
        bestStreak: s.bestStreak ?? 0,
        articlesRead: s.articlesRead ?? 0,
        readingSeconds: s.readingSeconds ?? 0,
      };
      await tx
        .insert(dailyStats)
        .values(values)
        .onConflictDoUpdate({ target: [dailyStats.userId, dailyStats.date], set: values });
      summary.dailyStats += 1;
    }

    // 12. NPC 任务进度：按（用户、任务 key）自然键覆盖写入（恢复后进度、目标与领取状态与导出时一致）
    for (const q of restoreLegacyAssets ? backup.playerQuests ?? [] : []) {
      const values = {
        userId: uid,
        questKey: q.questKey,
        npcKey: q.npcKey,
        progress: q.progress,
        target: q.target,
        claimedAt: q.claimedAt ? new Date(q.claimedAt) : null,
        updatedAt: new Date(),
      };
      await tx
        .insert(playerQuests)
        .values(values)
        .onConflictDoUpdate({ target: [playerQuests.userId, playerQuests.questKey], set: values });
      summary.playerQuests += 1;
    }

    // 13. 道具 / 建筑 / 任务领取记录（Issue #155）：各按自然键幂等恢复。
    // 道具按 (userId, itemKey) 覆盖数量；建筑按 (userId, slot) 覆盖类型/等级/
    // 建造与升级时间（恢复语义：与 playerQuests 覆盖 claimedAt 一致，导出时刻的状态为准；
    // 否则新账号自带的初始小屋 builtAt 会与备份不一致）；任务领取按 (userId, date, taskKey)
    // 去重插入——已领取的不动，保留最早领取时间，这样恢复后已领任务不会可再次领取。
    for (const item of restoreLegacyAssets ? backup.inventory ?? [] : []) {
      const values = { userId: uid, itemKey: item.itemKey, qty: item.qty };
      await tx
        .insert(inventory)
        .values(values)
        .onConflictDoUpdate({ target: [inventory.userId, inventory.itemKey], set: { qty: item.qty } });
      summary.inventory += 1;
    }
    for (const b of restoreLegacyAssets ? backup.buildings ?? [] : []) {
      const values = {
        userId: uid,
        type: b.type,
        level: b.level,
        slot: b.slot,
        builtAt: new Date(b.builtAt),
        upgradedAt: b.upgradedAt ? new Date(b.upgradedAt) : null,
      };
      await tx
        .insert(buildings)
        .values(values)
        .onConflictDoUpdate({
          target: [buildings.userId, buildings.slot],
          set: { type: b.type, level: b.level, builtAt: values.builtAt, upgradedAt: values.upgradedAt },
        });
      summary.buildings += 1;
    }
    for (const c of backup.taskClaims ?? []) {
      if (!restoreLegacyAssets && !DAILY_TASKS.some(({ key }) => key === c.taskKey)) continue;
      const values = { userId: uid, date: c.date, taskKey: c.taskKey, claimedAt: new Date(c.claimedAt) };
      // 评审 nit 1：onConflictDoNothing 跳过已领取的行时不计数，只统计实际插入的行
      //（与 claimTask 的 .returning({ id }) 模式一致，见 tasks.ts）
      const inserted = await tx
        .insert(taskClaims)
        .values(values)
        .onConflictDoNothing({ target: [taskClaims.userId, taskClaims.date, taskClaims.taskKey] })
        .returning({ id: taskClaims.id });
      if (inserted.length > 0) summary.taskClaims += 1;
    }

    // 最后：玩家档案——有则覆盖恢复，无则创建。
    // #154 后续（死锁修复）：玩家写必须放在事务末尾，绝不能放在第 1 步。
    // 全局锁顺序是 单词行 → 进度行 → 玩家行（submitAnswer / resolveEvent /
    // setFamiliarity / resolveRaidWave 均如此）。若恢复先写玩家行（UPDATE/
    // INSERT 持玩家行锁直到事务提交），再在第 4 步取单词行锁，而并发作答
    // 已持单词行锁、正等 lockPlayer 取玩家行锁，就形成 玩家→单词 /
    // 单词→玩家 的死锁环（40P01：作答报 500，或整个恢复被选为牺牲者失败）。
    // 移到末尾语义不变：第 2–12 步不读玩家行（grep 验证：本函数内 players
    // 只出现在此处；无任何表外键引用 players.id），且整个导入仍是单事务、
    // 要么全有要么全无。
    const playerValues = {
      name: backup.player?.name ?? "岛主",
      ...(restoreLegacyAssets ? { coins: backup.player?.coins ?? 0 } : {}),
      xp: backup.player?.xp ?? 0,
      streak: backup.player?.streak ?? 0,
      bestStreak: backup.player?.bestStreak ?? 0,
      dailyGoal: backup.player?.dailyGoal ?? 30,
      totalAnswered: backup.player?.totalAnswered ?? 0,
      totalCorrect: backup.player?.totalCorrect ?? 0,
      lastStudyDate: backup.player?.lastStudyDate ?? null,
      lastLoginRewardDate: backup.player?.lastLoginRewardDate ?? null,
    };
    const [existingPlayer] = await tx.select({ id: players.id }).from(players).where(eq(players.userId, uid)).limit(1);
    if (existingPlayer) {
      await tx.update(players).set(playerValues).where(eq(players.id, existingPlayer.id));
    } else {
      await tx.insert(players).values({ userId: uid, ...playerValues });
    }
  });

  return summary;
}
