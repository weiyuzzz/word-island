import migrationJournal from "../../../drizzle/meta/_journal.json";
import { afterAll, describe, expect, it, vi } from "vitest";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { eq, sql } from "drizzle-orm";
import { db, pool } from "@/db";
import { users } from "@/db/schema";
import { resetMigrationsFlagForTest, runMigrations } from "@/db/migrate";
import { changePassword, loginUser } from "../auth";
import { hashPassword } from "../session";
import { __setUserForTest } from "../test-session";
import { createDeck } from "../vocab";

// loginUser 成功后要写会话 cookie，而 vitest 里没有 Next 请求上下文，
// 用内存 cookie jar 替掉 next/headers（只替上下文，不管业务逻辑）。
const cookieStore = vi.hoisted(() => new Map<string, string>());
vi.mock("next/headers", () => ({
  cookies: vi.fn(async () => ({
    get: (name: string) => {
      const v = cookieStore.get(name);
      return v === undefined ? undefined : { value: v };
    },
    set: (name: string, value: string) => {
      cookieStore.set(name, value);
    },
    delete: (name: string) => {
      cookieStore.delete(name);
    },
  })),
  headers: vi.fn(async () => new Headers({ "x-forwarded-for": "203.0.113.99" })),
}));

/**
 * 存量弱口令一次性强制轮换（Issue #173 N12，迁移 0017）。
 *
 * #22 修复（PR #89，2026-12-03 20:20:57 +08 合并）之前创建的账号可能持有
 * 弱口令：管理员创建的 123456 默认密码，或 #9（2026-12-01）之前自注册的
 * 6–7 位口令。迁移按创建时间一次性置位 mustChangePassword，下次登录强制改密。
 *
 * 已知偏差（见迁移 0017 头部注释与运行记录）："未改过密"无法精确实现——
 * 库里没有任何密码变更记录（无 password_changed_at、无 updatedAt），哈希
 * 格式也无法区分口令强弱；因此 #22 之前创建、之后自行改过强密码的账号
 * 也会被置位一次（legacy_strong 用例锁定该行为：多一次强制改密，无数据损失）。
 *
 * 旧库模拟复用 migration-0004-dedupe.test.ts 的模式：清空后只执行
 * 0000–0016 的 SQL 文件并按 journal 写入迁移记录，再插回溯 created_at
 * 的账号行；随后调真实的 runMigrations() 跑 0017。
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

/** 只应用 journal 前 idx+1 个迁移（0000–0016），模拟停在 0016 的旧库。 */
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

async function insertLegacyUser(
  username: string,
  password: string,
  createdAt: string,
  mustChangePassword = false,
): Promise<number> {
  const r = await db.execute(
    sql`INSERT INTO "users" ("username", "password_hash", "role", "must_change_password", "created_at") VALUES (${username}, ${hashPassword(password)}, 'user', ${mustChangePassword}, ${createdAt}) RETURNING "id"`,
  );
  return r.rows[0].id as number;
}

async function flagOf(username: string): Promise<boolean> {
  const [row] = await db.select().from(users).where(eq(users.username, username));
  return row.mustChangePassword;
}

describe("存量弱口令一次性强制轮换（#173 N12，迁移 0017）", () => {
  afterAll(async () => {
    await pool.end();
  });

  it(
    "迁移 0017 只置位 #22 修复之前创建的账号，之后创建的不动",
    async () => {
      await emptyDb();
      await applyMigrationsUpTo(16);
      expect(await migrationCount()).toBe(17);

      await insertLegacyUser("legacy_default", "123456", "2026-11-30 10:00:00+08");
      await insertLegacyUser("legacy_6char", "abcdef", "2026-11-30 10:00:00+08");
      // 已知偏差：#22 之前创建、之后已自行改过强密码的账号，因无改密记录可查，
      // 也会被置位一次（多一次强制改密）；锁定该行为，不静默漏掉。
      await insertLegacyUser("legacy_strong", "already-rotated-1", "2026-11-30 10:00:00+08");
      await insertLegacyUser("legacy_flagged", "some-password-1", "2026-11-30 10:00:00+08", true);
      await insertLegacyUser("boundary_before", "boundary-pass-1", "2026-12-03 20:20:56+08");
      await insertLegacyUser("boundary_after", "boundary-pass-1", "2026-12-03 20:21:00+08");
      await insertLegacyUser("post22_user", "post22-password-1", "2026-12-04 09:00:00+08");

      resetMigrationsFlagForTest();
      await runMigrations();

      expect(await migrationCount()).toBe(migrationJournal.entries.length);
      expect(await flagOf("legacy_default")).toBe(true);
      expect(await flagOf("legacy_6char")).toBe(true);
      expect(await flagOf("legacy_strong")).toBe(true);
      expect(await flagOf("legacy_flagged")).toBe(true);
      expect(await flagOf("boundary_before")).toBe(true);
      expect(await flagOf("boundary_after")).toBe(false);
      expect(await flagOf("post22_user")).toBe(false);

      // 幂等：再跑一次迁移，记录数与标志都不变。
      resetMigrationsFlagForTest();
      await runMigrations();
      expect(await migrationCount()).toBe(migrationJournal.entries.length);
      expect(await flagOf("legacy_default")).toBe(true);
      expect(await flagOf("post22_user")).toBe(false);
    },
    60000,
  );

  it(
    "被置位的存量账号：登录返回须改密、关键操作被拦、改密后恢复正常",
    async () => {
      await emptyDb();
      await applyMigrationsUpTo(16);
      const userId = await insertLegacyUser("legacy_login", "123456", "2026-11-30 10:00:00+08");

      resetMigrationsFlagForTest();
      await runMigrations();
      expect(await migrationCount()).toBe(migrationJournal.entries.length);
      expect(await flagOf("legacy_login")).toBe(true);

      // 旧默认密码仍可登录（口令本身没错），但返回须改密标志
      const ok = await loginUser("legacy_login", "123456");
      expect(ok.mustChangePassword).toBe(true);

      // 改密前关键操作被拦（复用 #22 的执行路径）
      __setUserForTest(userId);
      await expect(createDeck("存量账号词库", "")).rejects.toThrow("请先修改初始密码");

      // 改密后标志清除、关键操作放行、旧密码失效
      await changePassword("123456", "legacy-new-pass-1");
      const [after] = await db.select().from(users).where(eq(users.id, userId));
      expect(after.mustChangePassword).toBe(false);
      const deck = await createDeck("存量账号词库", "");
      expect(deck.name).toBe("存量账号词库");
      __setUserForTest(null);
      await expect(loginUser("legacy_login", "123456")).rejects.toThrow("用户名或密码错误");
      const relogin = await loginUser("legacy_login", "legacy-new-pass-1");
      expect(relogin.mustChangePassword).toBe(false);
    },
    60000,
  );
});
