import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { sql } from "drizzle-orm";
import { db, pool } from "@/db";
import { createUserAccount } from "../auth";
import { ensureSeeded, resetSeededFlagForTest } from "../player";
import { __setUserForTest } from "../test-session";

async function resetDb() {
  // 与 flow.test.ts 相同的清空方式：先建表再清空
  await ensureSeeded();
  await db.execute(sql`truncate table review_logs, word_progress, study_sessions, daily_stats, task_claims, achievements, buildings, words, decks, players, sessions, users restart identity cascade`);
  resetSeededFlagForTest();
  __setUserForTest(null);
}

describe("首注册竞态 #20 / #45（真实数据库）", () => {
  // 每个用例前清空，保证“首注册”判定从空库开始
  beforeEach(async () => {
    await resetDb();
  });

  afterAll(async () => {
    await resetDb();
    await pool.end();
  });

  it("并发注册两人：只有一人成为管理员，另一人为普通用户（#20 修复）", async () => {
    const [first, second] = await Promise.all([
      createUserAccount("racea", "test123456"),
      createUserAccount("raceb", "test123456"),
    ]);
    // 事务内咨询锁把首注册判定串行化：先拿到锁的事务看到 count=0 成为
    // 管理员，后拿到锁的事务看到 count=1 成为普通用户
    const roles = [first.role, second.role].sort();
    expect(roles).toEqual(["admin", "user"]);
  });

  it("串行注册：第一人为管理员，第二人为普通用户（防回归）", async () => {
    const first = await createUserAccount("seriala", "test123456");
    const second = await createUserAccount("serialb", "test123456");
    expect(first.role).toBe("admin");
    expect(second.role).toBe("user");
  });
});
