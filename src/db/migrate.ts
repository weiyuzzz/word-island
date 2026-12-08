import path from "node:path";
import { drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import { pool } from "./index";

/**
 * 以 Drizzle migrations（drizzle/ 目录）为唯一事实源，把数据库结构迁移到
 * src/db/schema.ts 对应的最新版本。
 *
 * - 全新空库：按顺序执行 drizzle/meta/_journal.json 中的全部迁移，建出 34 张表。
 * - 存量库（旧版 ensureSeeded() 手写 DDL 建的库）：0000 基线迁移是幂等的
 *   （建表 / 建索引语句均带 IF NOT EXISTS），已存在的表会被跳过，
 *   随后 0001 收敛迁移补齐缺失的表与列（见 drizzle/0001_*.sql 头部注释）。
 * - user_id 归属不在这里回填：首个注册的管理员账号在注册时接管 user_id 为
 *   NULL 的遗留行（src/server/auth.ts createUserAccount）。
 *
 * 由 docker-compose 的 migrate 服务在应用启动前执行（首选路径），
 * ensureSeeded() 也会在首次请求时调用一次，作为开发环境与测试的兜底。
 *
 * 并发守卫分两层（Issue #1 评审回归）：
 * - 进程内：promise 记忆化。runMigrations() 在调用前就存下进行中的 promise
 *   并返回同一份，后到的并发调用不再进入 migrate()；失败时清掉记忆，
 *   下次调用可重试（失败的 promise 不会被永久缓存）。旧版 boolean 标志
 *   是 await 成功后才置位，两个并发调用都会通过检查、同时进入 migrate()。
 * - 跨进程：会话级 advisory lock（旧版 ensureSeeded() 的
 *   pg_advisory_xact_lock(726001) 的继任者）。drizzle migrator 的
 *   CREATE SCHEMA 在事务外执行，事务级锁覆盖不到它，所以改用会话级锁：
 *   从池里取一个独占连接，在该连接上加锁，再用 drizzle(client) 跑迁移——
 *   全部语句（含事务外的 CREATE SCHEMA 与迁移事务）都走同一会话，
 *   锁全程有效；finally 里先解锁再归还连接，避免带锁连接回池。
 *   docker 部署时 migrate 服务先行仍是正式路径，这把锁只是让兜底路径
 *   （ensureSeeded）在多实例并发启动时也不撞车。
 */
const MIGRATION_ADVISORY_LOCK_KEY = 726001;

let migrationPromise: Promise<void> | null = null;

export function runMigrations(): Promise<void> {
  if (!migrationPromise) {
    migrationPromise = runMigrationsOnce().catch((err) => {
      migrationPromise = null;
      throw err;
    });
  }
  return migrationPromise;
}

async function runMigrationsOnce(): Promise<void> {
  const client = await pool.connect();
  try {
    await client.query(`select pg_advisory_lock(${MIGRATION_ADVISORY_LOCK_KEY})`);
    try {
      await migrate(drizzle(client), {
        migrationsFolder: path.join(process.cwd(), "drizzle"),
      });
    } finally {
      await client.query(`select pg_advisory_unlock(${MIGRATION_ADVISORY_LOCK_KEY})`);
    }
  } finally {
    client.release();
  }
}

/** 仅供测试：清空数据库后调用，让 runMigrations 重新执行迁移。 */
export function resetMigrationsFlagForTest(): void {
  migrationPromise = null;
}
