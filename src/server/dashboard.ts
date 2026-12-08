import { db } from "@/db";
import { buildings, dailyStats, decks, players, wordProgress, words } from "@/db/schema";
import { and, asc, desc, eq, gt, gte, lte, ne, sql } from "drizzle-orm";
import { LOGIN_REWARD, levelFromXp } from "@/lib/game/economy";
import type { DashboardData, DailyStatPoint, KnownWord, StatsData, WeakWord, WordStatus } from "@/lib/types";
import { dateKey, shiftDateKey, shortDateLabel } from "@/lib/utils";
import { islandProgress } from "./island";
import { bumpDaily, effectiveStreak, ensureSeeded, getPlayer, getTodayStats, lockPlayer, snapshot } from "./player";
import { currentUserId } from "./session";
import { getDailyTasks, listAchievements } from "./tasks";

export async function getDashboard(): Promise<DashboardData> {
  await ensureSeeded();
  const uid = await currentUserId();
  const player = await getPlayer(db, uid);
  const today = dateKey();
  const todayStats = await getTodayStats(db, uid, today);
  const now = new Date();

  const [dueRow] = await db
    .select({ count: sql<number>`count(*)::int` })
    .from(wordProgress)
    .where(and(eq(wordProgress.userId, uid), ne(wordProgress.status, "new"), eq(wordProgress.known, false), lte(wordProgress.nextReviewAt, now)));
  const [progressRow] = await db
    .select({
      learned: sql<number>`count(*) filter (where ${wordProgress.status} <> 'new')::int`,
      mastered: sql<number>`count(*) filter (where ${wordProgress.status} = 'mastered')::int`,
      // 已标熟悉的新词（Issue #98）：有进度行但从未学过，newAvailable 里要扣掉，
      // 否则首页会把它们算成可学新词（createSession 的新词抽样已排除它们）
      knownNew: sql<number>`count(*) filter (where ${wordProgress.status} = 'new' and ${wordProgress.known})::int`,
    })
    .from(wordProgress)
    .where(eq(wordProgress.userId, uid));
  const [wordsRow] = await db.select({ count: sql<number>`count(*)::int` }).from(words).where(eq(words.userId, uid));
  const buildingRows = await db.select().from(buildings).where(eq(buildings.userId, uid));
  const tasks = await getDailyTasks(db, uid, player.dailyGoal, today);
  const achievements = await listAchievements(db, uid);
  const deckRows = await db
    .select({
      id: decks.id,
      name: decks.name,
      kind: decks.kind,
      total: sql<number>`count(${words.id})::int`,
      learned: sql<number>`count(${wordProgress.id}) filter (where ${wordProgress.status} <> 'new')::int`,
      due: sql<number>`count(${wordProgress.id}) filter (where ${wordProgress.status} <> 'new' and ${wordProgress.nextReviewAt} <= now() and not ${wordProgress.known})::int`,
    })
    .from(decks)
    .leftJoin(words, eq(words.deckId, decks.id))
    .leftJoin(wordProgress, eq(wordProgress.wordId, words.id))
    .where(eq(decks.userId, uid))
    .groupBy(decks.id)
    .orderBy(asc(decks.kind), asc(decks.id));

  const snap = snapshot(player);
  snap.streak = effectiveStreak(player, today);
  const learned = progressRow?.learned ?? 0;

  return {
    player: snap,
    today: {
      total: todayStats.total,
      newLearned: todayStats.newLearned,
      reviewed: todayStats.reviewed,
      correct: todayStats.correct,
      coinsEarned: todayStats.coinsEarned,
      xpEarned: todayStats.xpEarned,
    },
    dueCount: dueRow?.count ?? 0,
    newAvailable: Math.max(0, (wordsRow?.count ?? 0) - learned - (progressRow?.knownNew ?? 0)),
    tasks,
    achievements,
    island: islandProgress(
      buildingRows.map((b) => ({ id: b.id, type: b.type, level: b.level, slot: b.slot })),
      snap.level,
    ),
    loginRewardAvailable: player.lastLoginRewardDate !== today,
    totalLearned: learned,
    totalMastered: progressRow?.mastered ?? 0,
    decks: deckRows,
  };
}

export async function claimLoginReward() {
  const uid = await currentUserId();
  const today = dateKey();
  return db.transaction(async (tx) => {
    const player = await lockPlayer(tx, uid);
    if (player.lastLoginRewardDate === today) throw new Error("今天的登录奖励已经领取过了");
    const [updated] = await tx
      .update(players)
      .set({ coins: player.coins + LOGIN_REWARD.coins, xp: player.xp + LOGIN_REWARD.xp, lastLoginRewardDate: today })
      .where(eq(players.id, player.id))
      .returning();
    await bumpDaily(tx, uid, today, { coinsEarned: LOGIN_REWARD.coins, xpEarned: LOGIN_REWARD.xp });
    return { player: snapshot(updated), reward: LOGIN_REWARD, leveledUp: levelFromXp(updated.xp).level > levelFromXp(player.xp).level };
  });
}

export async function updateDailyGoal(goal: number) {
  const uid = await currentUserId();
  const value = Math.min(200, Math.max(10, Math.round(goal)));
  const player = await getPlayer(db, uid);
  await db.update(players).set({ dailyGoal: value }).where(eq(players.id, player.id));
  return value;
}

function summarize(points: DailyStatPoint[]) {
  const total = points.reduce((n, p) => n + p.total, 0);
  const correct = points.reduce((n, p) => n + p.correct, 0);
  return {
    total,
    newLearned: points.reduce((n, p) => n + p.newLearned, 0),
    reviewed: points.reduce((n, p) => n + p.reviewed, 0),
    accuracy: total ? correct / total : null,
  };
}

/**
 * 攻克休整判定（Issue #105）定义在 @/lib/utils，供服务端与客户端共用；
 * 这里只做 re-export，老的 `from "./dashboard"` / `from "../dashboard"` 导入保持可用。
 */
export { isConqueredResting } from "@/lib/utils";

/**
 * 统计页薄弱词 Top 12（Issue #105 共享查询；Issue #166 选 A 收紧过滤）：known=false、
 * status 不为 "new" 且不为 "mastered"，且 wrongCount > 0；按 wrongCount DESC、
 * proficiency ASC、id ASC（并列决胜键）取 12 个；不过滤 conquered / nextReviewAt。
 * 统计页与精确会话（study.ts kind=weak）共用此函数：同一查询、同一顺序；
 * 但两次调用是两次独立查询、无快照（Issue #168 D-3），“稳定”只在数据不变时
 * 成立——用户在统计页停留期间另一标签页答题或休整到期，都会让“一键复习”
 * 抽到的集合偏离屏幕 Top 12；且会话侧再去掉攻克休整词且不补位（Issue #168
 * D-2），故会话题集是 Top 12 的子集，不一定是同一组词。
 */
export async function getWeakWords(uid: number): Promise<WeakWord[]> {
  const weakRows = await db
    .select({
      id: words.id,
      word: words.word,
      meaning: words.meaning,
      status: wordProgress.status,
      proficiency: wordProgress.proficiency,
      wrongCount: wordProgress.wrongCount,
      correctCount: wordProgress.correctCount,
      conquered: wordProgress.conquered,
      nextReviewAt: wordProgress.nextReviewAt,
    })
    .from(words)
    .innerJoin(wordProgress, eq(wordProgress.wordId, words.id))
    .where(
      and(
        eq(words.userId, uid),
        eq(wordProgress.known, false),
        ne(wordProgress.status, "new"),
        ne(wordProgress.status, "mastered"),
        gt(wordProgress.wrongCount, 0),
      ),
    )
    .orderBy(desc(wordProgress.wrongCount), asc(wordProgress.proficiency), asc(words.id))
    .limit(12);
  return weakRows.map((r) => ({
    id: r.id,
    word: r.word,
    meaning: r.meaning,
    status: r.status as WordStatus,
    proficiency: r.proficiency,
    wrongCount: r.wrongCount,
    correctCount: r.correctCount,
    conquered: r.conquered,
    nextReviewAt: r.nextReviewAt?.toISOString() ?? null,
  }));
}

export async function getStats(): Promise<StatsData> {
  await ensureSeeded();
  const uid = await currentUserId();
  const player = await getPlayer(db, uid);
  const today = dateKey();
  const start = shiftDateKey(today, -29);
  const rows = await db.select().from(dailyStats).where(and(eq(dailyStats.userId, uid), gte(dailyStats.date, start))).orderBy(asc(dailyStats.date));
  const map = new Map(rows.map((r) => [r.date, r]));
  const series: DailyStatPoint[] = [];
  const heatmap: DailyStatPoint[] = [];
  for (let i = 29; i >= 0; i--) {
    const key = shiftDateKey(today, -i);
    const r = map.get(key);
    const point: DailyStatPoint = {
      date: key,
      label: shortDateLabel(key),
      newLearned: r?.newLearned ?? 0,
      reviewed: r?.reviewed ?? 0,
      correct: r?.correct ?? 0,
      total: r?.total ?? 0,
      accuracy: r && r.total > 0 ? Math.round((r.correct / r.total) * 100) : null,
      sessionsCompleted: r?.sessionsCompleted ?? 0,
    };
    heatmap.push(point);
    if (i <= 13) series.push(point);
  }

  const statusRows = await db
    .select({ status: wordProgress.status, count: sql<number>`count(*)::int` })
    .from(wordProgress)
    .where(eq(wordProgress.userId, uid))
    .groupBy(wordProgress.status);
  // 已标熟悉的新词（Issue #98）：有进度行但从未学过，掌握分布的“新词”里要扣掉，
  // 否则统计页会把它们算回未学习（Issue #168 A-9）；与 getDashboard 的 knownNew 同口径
  const [knownNewRow] = await db
    .select({ count: sql<number>`count(*)::int` })
    .from(wordProgress)
    .where(and(eq(wordProgress.userId, uid), eq(wordProgress.status, "new"), eq(wordProgress.known, true)));
  const [wordsRow] = await db.select({ count: sql<number>`count(*)::int` }).from(words).where(eq(words.userId, uid));
  const statusCounts: Record<WordStatus, number> = { new: 0, learning: 0, review: 0, mastered: 0 };
  for (const r of statusRows) statusCounts[r.status as WordStatus] = r.count;
  const totalWords = wordsRow?.count ?? 0;
  statusCounts.new = Math.max(0, totalWords - statusCounts.learning - statusCounts.review - statusCounts.mastered - (knownNewRow?.count ?? 0));

  const now = new Date();
  const in24h = new Date(now.getTime() + 24 * 3600 * 1000);
  const [reviewRow] = await db
    .select({
      dueNow: sql<number>`count(*) filter (where ${wordProgress.status} <> 'new' and not ${wordProgress.known} and ${wordProgress.nextReviewAt} <= ${now.toISOString()}::timestamptz)::int`,
      upcoming: sql<number>`count(*) filter (where ${wordProgress.status} <> 'new' and not ${wordProgress.known} and ${wordProgress.nextReviewAt} > ${now.toISOString()}::timestamptz and ${wordProgress.nextReviewAt} <= ${in24h.toISOString()}::timestamptz)::int`,
    })
    .from(wordProgress)
    .where(eq(wordProgress.userId, uid));
  const [activeRow] = await db.select({ count: sql<number>`count(*)::int` }).from(dailyStats).where(and(eq(dailyStats.userId, uid), sql`${dailyStats.total} > 0`));
  const todayStats = series[series.length - 1];

  const weakWords = await getWeakWords(uid);

  // 熟悉的词（Issue #98）：已标熟悉、永久退出复习的词，统计页列出、可逐个恢复复习
  // #169 C-7：不再 LIMIT 100 静默截断——熟悉词超 100 个时其余的词也要能看到并恢复。
  // 全量返回，数量级由用户词库决定（恢复按钮在列表行内，截断会丢恢复入口）。
  const knownRows = await db
    .select({
      id: words.id,
      word: words.word,
      meaning: words.meaning,
      status: wordProgress.status,
      proficiency: wordProgress.proficiency,
    })
    .from(words)
    .innerJoin(wordProgress, eq(wordProgress.wordId, words.id))
    .where(and(eq(words.userId, uid), eq(wordProgress.known, true)))
    .orderBy(asc(words.word));
  const knownWords: KnownWord[] = knownRows.map((r) => ({
    id: r.id,
    word: r.word,
    meaning: r.meaning,
    status: r.status as WordStatus,
    proficiency: r.proficiency,
  }));

  const snap = snapshot(player);
  snap.streak = effectiveStreak(player, today);

  return {
    player: snap,
    series,
    heatmap,
    weakWords,
    knownWords,
    statusCounts,
    totalWords,
    totalAnswered: player.totalAnswered,
    totalCorrect: player.totalCorrect,
    bestStreak: player.bestStreak,
    thisWeek: summarize(series.slice(7)),
    lastWeek: summarize(series.slice(0, 7)),
    review: { dueNow: reviewRow?.dueNow ?? 0, reviewedToday: todayStats.reviewed, upcoming24h: reviewRow?.upcoming ?? 0 },
    activeDays: activeRow?.count ?? 0,
  };
}
