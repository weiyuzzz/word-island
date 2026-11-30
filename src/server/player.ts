import { db } from "@/db";
import { resetMigrationsFlagForTest, runMigrations } from "@/db/migrate";
import { dailyStats, players } from "@/db/schema";
import { and, eq, sql } from "drizzle-orm";
import { levelFromXp } from "@/lib/game/economy";
import type { PlayerSnapshot } from "@/lib/types";
import { dateKey, shiftDateKey } from "@/lib/utils";
import { currentUserId } from "./session";

export type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];
export type DbExecutor = typeof db | Tx;
export type PlayerRow = typeof players.$inferSelect;

let seededPromise: Promise<void> | null = null;

/**
 * 确保数据库结构就绪：以 Drizzle migrations（drizzle/ 目录）为唯一事实源执行迁移。
 * 本函数不再包含任何手写 DDL——旧版在这里手写建表语句建 19 张表，缺
 * articles、article_deliveries、article_highlights、article_notes、island_raids
 * 5 张，且 daily_stats 缺 articles_read / reading_seconds 两列，全新空库首次
 * 答题就可能在 bumpDaily() 失败（Issue #1）。
 * 播种逻辑不在此处：玩家档案与内置词库在账号注册时按用户创建（auth.ts seedUserGames）。
 *
 * 并发守卫：promise 记忆化（与 runMigrations() 同款，见 src/db/migrate.ts）——
 * 调用前就存下进行中的 promise 并返回同一份；失败时清掉记忆可重试。
 * 旧版 boolean 标志是 await 成功后才置位，并发调用会同时进入 runMigrations()。
 */
export function ensureSeeded(): Promise<void> {
  if (!seededPromise) {
    seededPromise = runMigrations().catch((err) => {
      seededPromise = null;
      throw err;
    });
  }
  return seededPromise;
}

/** 仅供测试：测试清空数据库后调用，让 ensureSeeded 重新执行迁移 */
export function resetSeededFlagForTest(): void {
  seededPromise = null;
  resetMigrationsFlagForTest();
}

/** 按当前登录用户取玩家档案（注册时已创建，这里只做兜底） */
export async function getPlayer(executor: DbExecutor = db, userId?: number): Promise<PlayerRow> {
  await ensureSeeded();
  const uid = userId ?? (await currentUserId());
  const [p] = await executor.select().from(players).where(eq(players.userId, uid)).limit(1);
  if (!p) throw new Error("玩家档案初始化失败，请重新登录");
  return p;
}

export async function lockPlayer(tx: Tx, userId: number): Promise<PlayerRow> {
  const [p] = await tx.select().from(players).where(eq(players.userId, userId)).limit(1).for("update");
  if (!p) throw new Error("玩家档案不存在");
  return p;
}

export function snapshot(p: PlayerRow): PlayerSnapshot {
  const lv = levelFromXp(p.xp);
  return {
    coins: p.coins,
    xp: p.xp,
    level: lv.level,
    levelXp: lv.levelXp,
    levelNeed: lv.levelNeed,
    streak: p.streak,
    dailyGoal: p.dailyGoal,
  };
}

/** 计算学习连续天数（在当天第一次学习时触发） */
export function nextStreak(p: PlayerRow, today: string): { streak: number; bestStreak: number; lastStudyDate: string } {
  if (p.lastStudyDate === today) {
    return { streak: p.streak, bestStreak: p.bestStreak, lastStudyDate: today };
  }
  const yesterday = shiftDateKey(today, -1);
  const streak = p.lastStudyDate === yesterday ? p.streak + 1 : 1;
  return { streak, bestStreak: Math.max(p.bestStreak, streak), lastStudyDate: today };
}

/** 如果昨天没学习，当前连续天数视为中断（用于展示） */
export function effectiveStreak(p: PlayerRow, today: string = dateKey()): number {
  if (!p.lastStudyDate) return 0;
  if (p.lastStudyDate === today || p.lastStudyDate === shiftDateKey(today, -1)) return p.streak;
  return 0;
}

export async function grantRewards(tx: Tx, playerId: number, coins: number, xp: number): Promise<PlayerRow> {
  const [updated] = await tx
    .update(players)
    .set({
      coins: sql`${players.coins} + ${coins}`,
      xp: sql`${players.xp} + ${xp}`,
    })
    .where(eq(players.id, playerId))
    .returning();
  return updated;
}

export interface DailyDelta {
  newLearned?: number;
  reviewed?: number;
  correct?: number;
  total?: number;
  coinsEarned?: number;
  xpEarned?: number;
  sessionsCompleted?: number;
  bestStreak?: number;
  articlesRead?: number;
  readingSeconds?: number;
}

export async function bumpDaily(tx: DbExecutor, userId: number, date: string, d: DailyDelta): Promise<void> {
  const v = {
    newLearned: d.newLearned ?? 0,
    reviewed: d.reviewed ?? 0,
    correct: d.correct ?? 0,
    total: d.total ?? 0,
    coinsEarned: d.coinsEarned ?? 0,
    xpEarned: d.xpEarned ?? 0,
    sessionsCompleted: d.sessionsCompleted ?? 0,
    bestStreak: d.bestStreak ?? 0,
    articlesRead: d.articlesRead ?? 0,
    readingSeconds: d.readingSeconds ?? 0,
  };
  await tx
    .insert(dailyStats)
    .values({ userId, date, ...v })
    .onConflictDoUpdate({
      target: [dailyStats.userId, dailyStats.date],
      set: {
        newLearned: sql`${dailyStats.newLearned} + ${v.newLearned}`,
        reviewed: sql`${dailyStats.reviewed} + ${v.reviewed}`,
        correct: sql`${dailyStats.correct} + ${v.correct}`,
        total: sql`${dailyStats.total} + ${v.total}`,
        coinsEarned: sql`${dailyStats.coinsEarned} + ${v.coinsEarned}`,
        xpEarned: sql`${dailyStats.xpEarned} + ${v.xpEarned}`,
        sessionsCompleted: sql`${dailyStats.sessionsCompleted} + ${v.sessionsCompleted}`,
        bestStreak: sql`greatest(${dailyStats.bestStreak}, ${v.bestStreak})`,
        articlesRead: sql`${dailyStats.articlesRead} + ${v.articlesRead}`,
        readingSeconds: sql`${dailyStats.readingSeconds} + ${v.readingSeconds}`,
      },
    });
}

export async function getTodayStats(executor: DbExecutor = db, userId?: number, today: string = dateKey()) {
  const uid = userId ?? (await currentUserId());
  const [row] = await executor.select().from(dailyStats).where(and(eq(dailyStats.userId, uid), eq(dailyStats.date, today)));
  return (
    row ?? {
      date: today,
      newLearned: 0,
      reviewed: 0,
      correct: 0,
      total: 0,
      coinsEarned: 0,
      xpEarned: 0,
      sessionsCompleted: 0,
      bestStreak: 0,
      articlesRead: 0,
      readingSeconds: 0,
    }
  );
}
