import migrationJournal from "../../../drizzle/meta/_journal.json";
import { afterAll, describe, expect, it } from "vitest";
import { sql } from "drizzle-orm";
import { db, pool } from "@/db";
import { resetMigrationsFlagForTest, runMigrations } from "@/db/migrate";
import { ensureSeeded, resetSeededFlagForTest } from "../player";

/**
 * Issue #1 评审回归：runMigrations() / ensureSeeded() 的“只跑一次”守卫
 * 原先是 await 成功后才置位的 boolean 标志，两个并发调用都会通过检查、
 * 同时进入 migrate()；而 drizzle migrator 的 CREATE SCHEMA IF NOT EXISTS
 * 在事务外执行、本身非并发安全，全新空库上其一会抛
 * duplicate key value violates unique constraint "pg_namespace_nspname_index"，
 * 失败后库内 0 张表、0 条迁移记录。
 * 修复：promise 记忆化（调用前就存下进行中的 promise）+ 会话级 advisory lock
 * 跨进程串行化。本文件在全新空库上打两个并发调用验证。
 */
async function emptyDb() {
  await db.execute(sql`drop schema if exists drizzle cascade`);
  await db.execute(sql`drop schema public cascade`);
  await db.execute(sql`create schema public`);
  resetSeededFlagForTest();
  resetMigrationsFlagForTest();
}

async function assertMigrated() {
  const tables = await db.execute(
    sql`select count(*)::int as n from information_schema.tables where table_schema = 'public'`,
  );
  expect(tables.rows[0].n).toBe(35);
  const migs = await db.execute(sql`select count(*)::int as n from drizzle.__drizzle_migrations`);
  // 迁移记录数 = 0000 + 0001 + #60 新增的 0002（权重字段）+ #10 新增的 0003（管理员验证标志）+ #24 新增的 0004（并发唯一约束）+ #22 新增的 0005（须改密标志）+ #96 新增的 0006（ECDICT 词典表）+ #98 新增的 0007（熟悉标志 known）+ #25 新增的 0008（userId 索引）+ #137 新增的 0009（AI 例句缓存表）+ #115 新增的 0010（应用令牌与采集箱）+ #126 新增的 0011（书籍模型 5 张表）+ #125 新增的 0012（用户导入文章 owner_id / source_url）+ #128 新增的 0013（系统书推荐标志）+ #128 新增的 0014（系统书同名唯一索引）+ #173 新增的 0015（sessions userId / expiresAt 索引）+ #174 新增的 0016（word_progress (user_id, next_review_at) 索引）+ #173 新增的 0017（存量弱口令强制轮换）+ #129 新增的 0018（换一篇归档表）；以后新增迁移时同步改这里
  expect(migs.rows[0].n).toBe(migrationJournal.entries.length);
}

describe("并发迁移守卫（Issue #1 评审回归）", () => {
  afterAll(async () => {
    await pool.end();
  });

  it("两个并发 runMigrations() 都成功，迁移结果齐全", async () => {
    await emptyDb();
    await Promise.all([runMigrations(), runMigrations()]);
    await assertMigrated();
  });

  it("两个并发 ensureSeeded() 都成功，迁移结果齐全", async () => {
    await emptyDb();
    await Promise.all([ensureSeeded(), ensureSeeded()]);
    await assertMigrated();
  });
});
