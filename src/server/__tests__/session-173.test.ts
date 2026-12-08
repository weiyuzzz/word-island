import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { sql } from "drizzle-orm";
import { eq } from "drizzle-orm";

// ---- next/headers 替身：createSession 要写会话 cookie，vitest 里没有
// Next 请求上下文，用内存 cookie jar 替掉（只替上下文，不管业务逻辑）。
const mockCookieStore = new Map<string, string>();

vi.mock("next/headers", () => ({
  cookies: vi.fn(async () => ({
    get: (name: string) => {
      const value = mockCookieStore.get(name);
      return value === undefined ? undefined : { value };
    },
    set: (name: string, value: string) => {
      mockCookieStore.set(name, value);
    },
    delete: (name: string) => {
      mockCookieStore.delete(name);
    },
  })),
  headers: vi.fn(async () => {
    throw new Error("no request context");
  }),
}));

import { db, pool } from "@/db";
import { sessions } from "@/db/schema";
import { createUserAccount } from "../auth";
import { ensureSeeded, resetSeededFlagForTest } from "../player";
import { MAX_SESSIONS_PER_USER, cleanupExpiredSessions, createSession } from "../session";
import { __setUserForTest } from "../test-session";

async function resetDb() {
  await ensureSeeded();
  await db.execute(
    sql`truncate table review_logs, word_progress, study_sessions, daily_stats, task_claims, achievements, buildings, words, decks, players, sessions, users restart identity cascade`,
  );
  resetSeededFlagForTest();
  __setUserForTest(null);
}

describe("会话盘点（Issue #173 N8）", () => {
  let userId = 0;
  let otherId = 0;

  beforeAll(async () => {
    await resetDb();
    await ensureSeeded();
    userId = (await createUserAccount("session173user", "test123456")).id;
    otherId = (await createUserAccount("session173other", "test123456")).id;
  });

  afterAll(async () => {
    await resetDb();
    await pool.end();
  });

  it("登录建新会话时回收该用户最旧的会话，只保留最新 MAX_SESSIONS_PER_USER 个", async () => {
    await db.delete(sessions).where(eq(sessions.userId, userId));
    let lastToken = "";
    for (let i = 0; i < MAX_SESSIONS_PER_USER + 2; i++) {
      mockCookieStore.clear();
      await createSession(userId);
      lastToken = mockCookieStore.get("wi_session")!;
      expect(lastToken).toBeTruthy();
    }
    const rows = await db.select().from(sessions).where(eq(sessions.userId, userId));
    expect(rows).toHaveLength(MAX_SESSIONS_PER_USER);
    // 最新建的会话一定在保留之列
    expect(rows.some((r) => r.token === lastToken)).toBe(true);
  });

  it("过期会话在登录时被顺带清理（他人的过期行也清）", async () => {
    await db.delete(sessions).where(eq(sessions.userId, userId));
    await db.delete(sessions).where(eq(sessions.userId, otherId));
    const past = new Date(Date.now() - 60_000);
    await db.insert(sessions).values([
      { token: "expired-173-a", userId, expiresAt: past },
      { token: "expired-173-b", userId: otherId, expiresAt: past },
    ]);
    mockCookieStore.clear();
    await createSession(userId);
    const rows = await db.select().from(sessions);
    expect(rows.some((r) => r.token === "expired-173-a")).toBe(false);
    expect(rows.some((r) => r.token === "expired-173-b")).toBe(false);
    // 新会话仍在
    expect(rows.some((r) => r.userId === userId && r.expiresAt.getTime() > Date.now())).toBe(true);
  });

  it("cleanupExpiredSessions 只删过期行并返回删除行数", async () => {
    await db.delete(sessions).where(eq(sessions.userId, userId));
    const past = new Date(Date.now() - 60_000);
    const future = new Date(Date.now() + 60_000);
    await db.insert(sessions).values([
      { token: "expired-173-c", userId, expiresAt: past },
      { token: "alive-173-c", userId, expiresAt: future },
    ]);
    await expect(cleanupExpiredSessions()).resolves.toBe(1);
    const rows = await db.select().from(sessions).where(eq(sessions.userId, userId));
    expect(rows.map((r) => r.token)).toEqual(["alive-173-c"]);
    await db.delete(sessions).where(eq(sessions.userId, userId));
  });

  it("sessions.token 是主键，重复 token 插不进第二行", async () => {
    await db.delete(sessions).where(eq(sessions.userId, userId));
    const future = new Date(Date.now() + 60_000);
    await db.insert(sessions).values({ token: "dup-173-token", userId, expiresAt: future });
    try {
      await db.insert(sessions).values({ token: "dup-173-token", userId, expiresAt: future });
      expect.unreachable("重复 token 应抛唯一冲突");
    } catch (e) {
      // pg 唯一冲突 23505（drizzle 把原始错误包在 cause 里）
      expect((e as { cause?: { code?: string } }).cause?.code).toBe("23505");
    }
    await db.delete(sessions).where(eq(sessions.userId, userId));
  });
});
