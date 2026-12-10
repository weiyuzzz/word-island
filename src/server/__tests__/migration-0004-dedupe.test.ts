import migrationJournal from "../../../drizzle/meta/_journal.json";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { sql } from "drizzle-orm";
import { db, pool } from "@/db";
import { resetMigrationsFlagForTest, runMigrations } from "@/db/migrate";

/**
 * Issue #159：迁移 0004 建唯一索引前未清理重复行。
 * 0004 原文只有 DROP INDEX + 两条 CREATE UNIQUE INDEX，存量重复行会使
 * 升级失败、整站停摆。修复是改 0004 本身：先删重复行再建索引。
 *
 * 本文件用真实 migrator 验证三件事：
 * 1. 停在 0003 的旧库（含重复行）升级成功，清理后建索引成功，保留的行
 *    符合语义（active 远征留最新 id、同日怪物潮留最大 id；NULL user_id
 *    遗留行与已完成远征不动）。
 * 2. 无重复行的旧库升级行为不变。
 * 3. 已应用迁移的文件内容 hash 不参与比对：把 0004 的迁移记录 hash 改
 *    成假值再跑迁移，仍成功且不重跑任何迁移（改 0004 本身对已应用的
 *    库是 no-op 的直接证据；另见 dialect.js 的跳过逻辑，只比 created_at）。
 *
 * 旧库模拟：清空后只执行 0000–0003 的 SQL 文件，并按 journal 的 when
 * 写入迁移记录（hash 取文件 sha256，与 migrator 的算法一致），再插
 * 重复行；随后调真实的 runMigrations()（跑 0004–0012）。
 * setup 放在 it 内（不用 beforeAll），避开冷库 beforeAll 10 秒 hook
 * 超时的已知 flaky。
 */
const MIGRATIONS_FOLDER = path.join(process.cwd(), "drizzle");
const JOURNAL = JSON.parse(
  fs.readFileSync(path.join(MIGRATIONS_FOLDER, "meta/_journal.json"), "utf8"),
) as { entries: Array<{ idx: number; when: number; tag: string }> };

async function emptyDb() {
  await db.execute(sql`drop schema if exists drizzle cascade`);
  await db.execute(sql`drop schema public cascade`);
  await db.execute(sql`create schema public`);
}

function stripComments(stmt: string): string {
  return stmt
    .split("\n")
    .filter((line) => !line.trimStart().startsWith("--"))
    .join("\n")
    .trim();
}

/** 只应用 journal 前 idx+1 个迁移（0000–0003），模拟停在 0003 的旧库。 */
async function applyMigrationsUpTo(idx: number) {
  await db.execute(sql`CREATE SCHEMA IF NOT EXISTS drizzle`);
  await db.execute(
    sql`CREATE TABLE IF NOT EXISTS drizzle.__drizzle_migrations (id SERIAL PRIMARY KEY, hash text NOT NULL, created_at bigint)`,
  );
  for (const entry of JOURNAL.entries.slice(0, idx + 1)) {
    const content = fs.readFileSync(
      path.join(MIGRATIONS_FOLDER, `${entry.tag}.sql`),
      "utf8",
    );
    for (const chunk of content.split("--> statement-breakpoint")) {
      const stmt = stripComments(chunk);
      if (!stmt) continue;
      await db.execute(sql.raw(stmt));
    }
    const hash = createHash("sha256").update(content).digest("hex");
    await db.execute(
      sql`INSERT INTO drizzle.__drizzle_migrations (hash, created_at) VALUES (${hash}, ${entry.when})`,
    );
  }
}

async function migrationCount(): Promise<number> {
  const r = await db.execute(
    sql`select count(*)::int as n from drizzle.__drizzle_migrations`,
  );
  return r.rows[0].n as number;
}

async function uniqueIndexExists(name: string): Promise<boolean> {
  const r = await db.execute(
    sql`select 1 from pg_indexes where schemaname = 'public' and indexname = ${name}`,
  );
  return r.rows.length === 1;
}

async function insertExploration(
  userId: number | null,
  status: string,
): Promise<number> {
  const r = await db.execute(
    sql`INSERT INTO "explorations" ("user_id", "region_key", "status") VALUES (${userId}, 'forest', ${status}) RETURNING "id"`,
  );
  return r.rows[0].id as number;
}

async function insertRaid(userId: number | null, day: string): Promise<number> {
  const r = await db.execute(
    sql`INSERT INTO "island_raids" ("user_id", "day", "waves") VALUES (${userId}, ${day}, '[]'::jsonb) RETURNING "id"`,
  );
  return r.rows[0].id as number;
}

async function rows<T>(q: ReturnType<typeof sql>): Promise<T[]> {
  const r = await db.execute(q);
  return r.rows as T[];
}

describe("迁移 0004 去重清理（Issue #159）", () => {
  afterAll(async () => {
    await pool.end();
  });

  it("含重复行的旧库升级 0004 成功，保留最新行，其余不动", async () => {
    await emptyDb();
    await applyMigrationsUpTo(3);
    expect(await migrationCount()).toBe(4);

    // 远征：用户 1001 两场 active（旧 + 新）+ 一场已完成；用户 1002 一场 active；
    // user_id 为 NULL 的遗留行两场 active（唯一索引里 NULL 互不冲突，必须保留）。
    const oldActive = await insertExploration(1001, "active");
    const newActive = await insertExploration(1001, "active");
    const finished = await insertExploration(1001, "finished");
    const otherUser = await insertExploration(1002, "active");
    const nullA = await insertExploration(null, "active");
    const nullB = await insertExploration(null, "active");
    // 给旧的那场 active 挂一个事件行：删远征时应随外键级联清理。
    await db.execute(
      sql`INSERT INTO "exploration_events" ("exploration_id", "event_key", "kind", "position", "payload") VALUES (${oldActive}, 'e1', 'battle', 0, '{}'::jsonb)`,
    );
    // 怪物潮：用户 1001 同日两条（旧 + 新）+ 另一天一条；NULL 用户同日两条。
    const oldRaid = await insertRaid(1001, "2026-12-01");
    const newRaid = await insertRaid(1001, "2026-12-01");
    const otherDay = await insertRaid(1001, "2026-12-02");
    const nullRaidA = await insertRaid(null, "2026-12-01");
    const nullRaidB = await insertRaid(null, "2026-12-01");

    resetMigrationsFlagForTest();
    await runMigrations();

    expect(await migrationCount()).toBe(migrationJournal.entries.length);
    expect(await uniqueIndexExists("explorations_user_active_idx")).toBe(true);
    expect(await uniqueIndexExists("island_raids_user_day_idx")).toBe(true);

    // 远征：1001 只剩最新 active；已完成与 1002 的 active 不动；NULL 行两条都在。
    const active1001 = await rows<{ id: number }>(
      sql`SELECT "id" FROM "explorations" WHERE "user_id" = 1001 AND "status" = 'active' ORDER BY "id"`,
    );
    expect(active1001.map((r) => r.id)).toEqual([newActive]);
    const finishedRows = await rows<{ id: number }>(
      sql`SELECT "id" FROM "explorations" WHERE "user_id" = 1001 AND "status" = 'finished'`,
    );
    expect(finishedRows.map((r) => r.id)).toEqual([finished]);
    const active1002 = await rows<{ id: number }>(
      sql`SELECT "id" FROM "explorations" WHERE "user_id" = 1002 AND "status" = 'active'`,
    );
    expect(active1002.map((r) => r.id)).toEqual([otherUser]);
    const nullActive = await rows<{ id: number }>(
      sql`SELECT "id" FROM "explorations" WHERE "user_id" IS NULL AND "status" = 'active' ORDER BY "id"`,
    );
    expect(nullActive.map((r) => r.id)).toEqual([nullA, nullB]);
    // 旧远征的事件行已级联删除。
    const orphanEvents = await rows<{ id: number }>(
      sql`SELECT "id" FROM "exploration_events" WHERE "exploration_id" = ${oldActive}`,
    );
    expect(orphanEvents).toEqual([]);

    // 怪物潮：1001 当日只剩最新；另一天不动；NULL 用户两条都在。
    const raidDay1 = await rows<{ id: number }>(
      sql`SELECT "id" FROM "island_raids" WHERE "user_id" = 1001 AND "day" = '2026-12-01'`,
    );
    expect(raidDay1.map((r) => r.id)).toEqual([newRaid]);
    const raidDay2 = await rows<{ id: number }>(
      sql`SELECT "id" FROM "island_raids" WHERE "user_id" = 1001 AND "day" = '2026-12-02'`,
    );
    expect(raidDay2.map((r) => r.id)).toEqual([otherDay]);
    const nullRaids = await rows<{ id: number }>(
      sql`SELECT "id" FROM "island_raids" WHERE "user_id" IS NULL AND "day" = '2026-12-01' ORDER BY "id"`,
    );
    expect(nullRaids.map((r) => r.id)).toEqual([nullRaidA, nullRaidB]);

    // 幂等：再跑一次迁移，全部跳过，行数不变。
    resetMigrationsFlagForTest();
    await runMigrations();
    expect(await migrationCount()).toBe(migrationJournal.entries.length);
    const active1001Again = await rows<{ id: number }>(
      sql`SELECT "id" FROM "explorations" WHERE "user_id" = 1001 AND "status" = 'active'`,
    );
    expect(active1001Again.map((r) => r.id)).toEqual([newActive]);
  });

  it("无重复行的旧库升级 0004，行为不变", async () => {
    await emptyDb();
    await applyMigrationsUpTo(3);
    const kept = await insertExploration(2001, "active");
    const keptRaid = await insertRaid(2001, "2026-12-01");

    resetMigrationsFlagForTest();
    await runMigrations();

    expect(await migrationCount()).toBe(migrationJournal.entries.length);
    expect(await uniqueIndexExists("explorations_user_active_idx")).toBe(true);
    expect(await uniqueIndexExists("island_raids_user_day_idx")).toBe(true);
    const active = await rows<{ id: number }>(
      sql`SELECT "id" FROM "explorations" WHERE "user_id" = 2001 AND "status" = 'active'`,
    );
    expect(active.map((r) => r.id)).toEqual([kept]);
    const raids = await rows<{ id: number }>(
      sql`SELECT "id" FROM "island_raids" WHERE "user_id" = 2001`,
    );
    expect(raids.map((r) => r.id)).toEqual([keptRaid]);
  });

  it("已应用迁移的 hash 不参与比对：改掉 0004 的记录 hash 再跑迁移，仍成功且不重跑", async () => {
    await emptyDb();
    resetMigrationsFlagForTest();
    await runMigrations();
    expect(await migrationCount()).toBe(migrationJournal.entries.length);

    // 模拟“旧版 0004 文件”的 hash：把记录改成假值。
    const when0004 = JOURNAL.entries[4].when;
    await db.execute(
      sql`UPDATE drizzle.__drizzle_migrations SET hash = 'bogus-old-file-hash' WHERE created_at = ${when0004}`,
    );
    resetMigrationsFlagForTest();
    await runMigrations();

    expect(await migrationCount()).toBe(migrationJournal.entries.length);
    const kept = await rows<{ hash: string }>(
      sql`SELECT hash FROM drizzle.__drizzle_migrations WHERE created_at = ${when0004}`,
    );
    expect(kept.map((r) => r.hash)).toEqual(["bogus-old-file-hash"]);
  });
});
