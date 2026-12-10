import migrationJournal from "../../../drizzle/meta/_journal.json";
import { readFileSync } from "node:fs";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { and, eq, sql } from "drizzle-orm";
import { db, pool } from "@/db";
import { dailyStats, decks, players, studySessions, wordProgress, words } from "@/db/schema";
import { createUserAccount } from "../auth";
import { ensureSeeded, getTodayStats, resetSeededFlagForTest } from "../player";
import { __setUserForTest } from "../test-session";
import { createSession, finishSession, submitAnswer } from "../study";
import { dateKey } from "@/lib/utils";

/**
 * Issue #1 验收 #4：存量库迁移后数据不丢失。
 * 本文件自包含：先把测试库整个 public schema 恢复成旧版 ensureSeeded()
 * 手写 DDL 建出的形状（夹具 fixtures/legacy-schema.sql，原样摘录自
 * main@f29f60c），并写入几行 user_id 为 NULL 的遗留单人数据；再跑 drizzle
 * 迁移，验证结构收敛且数据原样保留，随后首个注册账号接管遗留数据并能
 * 正常答题。跑完后把库清空回迁移后的干净状态，不影响其他测试文件。
 */
const LEGACY_SQL = readFileSync(new URL("./fixtures/legacy-schema.sql", import.meta.url), "utf8");

const LEGACY_FKS = [
  "words_deck_id_fkey",
  "word_progress_word_id_fkey",
  "review_logs_word_id_fkey",
  "exploration_events_exploration_id_fkey",
  "sessions_user_id_fkey",
];

const DRIZZLE_FKS = [
  "article_deliveries_article_id_articles_id_fk",
  "article_highlights_article_id_articles_id_fk",
  "article_notes_article_id_articles_id_fk",
  "exploration_events_exploration_id_explorations_id_fk",
  "review_logs_word_id_words_id_fk",
  "sessions_user_id_users_id_fk",
  "word_progress_word_id_words_id_fk",
  "words_deck_id_decks_id_fk",
];

async function rebuildLegacyDb() {
  await db.execute(sql`drop schema if exists drizzle cascade`);
  await db.execute(sql`drop schema public cascade`);
  await db.execute(sql`create schema public`);
  await db.execute(sql.raw(LEGACY_SQL));
  resetSeededFlagForTest();
  __setUserForTest(null);
}

async function cleanupDb() {
  await db.execute(sql`truncate table review_logs, word_progress, study_sessions, daily_stats, task_claims, achievements, buildings, words, decks, players, explorations, exploration_events, player_quests, inventory, purchases, region_progress, article_deliveries, article_highlights, article_notes, island_raids, articles, word_audio, sessions, users restart identity cascade`);
  resetSeededFlagForTest();
  __setUserForTest(null);
}

describe("存量库迁移收敛（Issue #1）", () => {
  beforeAll(async () => {
    await rebuildLegacyDb();
    // 应用路径：ensureSeeded() → drizzle 迁移（0000 基线 + 0001 收敛）
    await ensureSeeded();
  });

  afterAll(async () => {
    await cleanupDb();
    await pool.end();
  });

  it("迁移后表齐全，遗留行原样保留", async () => {
    const tables = await db.execute<{ table_name: string }>(
      sql`select table_name from information_schema.tables where table_schema = 'public' and table_type = 'BASE TABLE'`,
    );
    expect(tables.rows).toHaveLength(35);

    // 遗留玩家档案：金币 / 经验 / 答题数一个不少，user_id 仍为 NULL（迁移不替它做归属）
    const [p] = await db.select().from(players);
    expect(p.name).toBe("岛主");
    expect(p.coins).toBe(500);
    expect(p.xp).toBe(100);
    expect(p.totalAnswered).toBe(42);
    expect(p.totalCorrect).toBe(30);
    expect(p.userId).toBeNull();

    // 遗留词库与昨日统计
    expect(await db.select().from(words)).toHaveLength(3);
    expect(await db.select().from(decks)).toHaveLength(1);
    const [legacy] = await db.select().from(dailyStats).where(eq(dailyStats.date, "2026-11-28"));
    expect(legacy.total).toBe(5);
    expect(legacy.correct).toBe(4);
    expect(legacy.coinsEarned).toBe(50);
    expect(legacy.userId).toBeNull();
    // 0001 补的两列以默认值 0 落地，不覆盖已有值
    expect(legacy.articlesRead).toBe(0);
    expect(legacy.readingSeconds).toBe(0);

    const applied = await db.execute<{ hash: string }>(sql`select hash from drizzle.__drizzle_migrations`);
    // 0000 + 0001 + #60 新增的 0002（权重字段）+ #10 新增的 0003（管理员验证标志）+ #24 新增的 0004（并发唯一约束）+ #22 新增的 0005（须改密标志）+ #96 新增的 0006（ECDICT 词典表）+ #98 新增的 0007（熟悉标志 known）+ #25 新增的 0008（userId 索引）+ #137 新增的 0009（AI 例句缓存表）+ #115 新增的 0010（应用令牌与采集箱）+ #126 新增的 0011（书籍模型 5 张表）+ #125 新增的 0012（用户导入文章 owner_id / source_url）+ #128 新增的 0013（系统书推荐标志）+ #128 新增的 0014（系统书同名唯一索引）+ #173 新增的 0015（sessions userId / expiresAt 索引）+ #174 新增的 0016（word_progress (user_id, next_review_at) 索引）+ #173 新增的 0017（存量弱口令强制轮换）+ #129 新增的 0018（换一篇归档表）
    expect(applied.rows.length).toBe(migrationJournal.entries.length);
  });

  it("旧自动命名外键已被 drizzle 命名外键取代", async () => {
    const rows = await db.execute<{ conname: string }>(
      sql`select conname from pg_constraint where contype = 'f' and conname in (${sql.join(
        LEGACY_FKS.map((n) => sql`${n}`),
        sql`, `,
      )})`,
    );
    expect(rows.rows).toHaveLength(0);
    const drizzle = await db.execute<{ conname: string }>(
      sql`select conname from pg_constraint where contype = 'f' and conname in (${sql.join(
        DRIZZLE_FKS.map((n) => sql`${n}`),
        sql`, `,
      )})`,
    );
    expect(drizzle.rows.map((r) => r.conname).sort()).toEqual([...DRIZZLE_FKS].sort());
  });

  it("首个注册账号接管遗留数据，随后可正常答题", async () => {
    const user = await createUserAccount("adopter", "test123456");
    expect(user.role).toBe("admin");
    __setUserForTest(user.id);

    // 遗留行挂到首个账号名下（auth.ts 的接管逻辑），不是迁移做的
    const [p] = await db.select().from(players);
    expect(p.userId).toBe(user.id);
    const adoptedWords = await db.select().from(words).where(eq(words.userId, user.id));
    expect(adoptedWords).toHaveLength(3);

    // 接管后立刻能答题并结算：bumpDaily 写当天统计不再因缺列失败
    const session = await createSession({ deckId: null, kind: "mixed", size: 3 });
    const [stored] = await db.select().from(studySessions).where(eq(studySessions.id, session.id));
    for (let i = 0; i < 3; i++) {
      const res = await submitAnswer({ sessionId: session.id, index: i, answer: stored.questions[i].correct, responseMs: 1000, usedHint: false });
      expect(res.correct).toBe(true);
    }
    const summary = await finishSession(session.id);
    expect(summary.completed).toBe(true);
    expect(summary.correct).toBe(3);
    const today = await getTodayStats(db, user.id, dateKey());
    expect(today.total).toBe(3);
    // 昨日遗留统计不受影响
    const [legacy] = await db.select().from(dailyStats).where(eq(dailyStats.date, "2026-11-28"));
    expect(legacy.total).toBe(5);
    // 答过的 3 个词各产生一条进度行
    const progress = await db.select().from(wordProgress);
    expect(progress).toHaveLength(3);
  });
});
