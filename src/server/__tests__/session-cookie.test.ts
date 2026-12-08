import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { sql } from "drizzle-orm";
import { eq } from "drizzle-orm";

// ---- next/headers 替身：可控的 cookie jar + x-forwarded-proto ----
// vi.mock 工厂被提升，只能引用 mock 前缀的顶层变量。
const mockCookieStore = new Map<string, string>();
const mockSetCalls: Array<{ name: string; value: string; options: Record<string, unknown> }> = [];
let mockForwardedProto: string | null = null;
let mockHeadersShouldThrow = false;

const mockJar = {
  set: vi.fn((name: string, value: string, options: Record<string, unknown>) => {
    mockSetCalls.push({ name, value, options });
    mockCookieStore.set(name, value);
  }),
  get: vi.fn((name: string) => {
    const value = mockCookieStore.get(name);
    return value === undefined ? undefined : { value };
  }),
  delete: vi.fn((name: string) => {
    mockCookieStore.delete(name);
  }),
};

vi.mock("next/headers", () => ({
  cookies: vi.fn(async () => mockJar),
  headers: vi.fn(async () => {
    if (mockHeadersShouldThrow) throw new Error("no request context");
    return {
      get: (name: string) => (name.toLowerCase() === "x-forwarded-proto" ? mockForwardedProto : null),
    };
  }),
}));

import { db, pool } from "@/db";
import { sessions, users } from "@/db/schema";
import { adminResetPassword, createUserAccount } from "../auth";
import { ensureSeeded, resetSeededFlagForTest } from "../player";
import {
  LEGACY_ADMIN_GATE_COOKIE,
  SESSION_COOKIE,
  createSession,
  markSessionAdminVerified,
  sessionCookieOptions,
  shouldUseSecureCookies,
  verifyPassword,
} from "../session";
import { __setUserForTest } from "../test-session";
import { adminLoginAction } from "../actions";

async function resetDb() {
  await ensureSeeded();
  await db.execute(
    sql`truncate table review_logs, word_progress, study_sessions, daily_stats, task_claims, achievements, buildings, words, decks, players, sessions, users restart identity cascade`,
  );
  resetSeededFlagForTest();
  __setUserForTest(null);
}

function setCallsFor(name: string) {
  return mockSetCalls.filter((c) => c.name === name);
}

describe("secure 标志判定（#8）", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    mockForwardedProto = null;
    mockHeadersShouldThrow = false;
  });

  it("经 HTTPS 反代（x-forwarded-proto=https）→ secure", async () => {
    // Issue #173 N10：协议头只在可信反代声明（TRUST_PROXY）时采信
    vi.stubEnv("TRUST_PROXY", "true");
    mockForwardedProto = "https";
    await expect(shouldUseSecureCookies()).resolves.toBe(true);
    const opts = await sessionCookieOptions(3600);
    expect(opts.secure).toBe(true);
    expect(opts.httpOnly).toBe(true);
    expect(opts.sameSite).toBe("lax");
    expect(opts.path).toBe("/");
    expect(opts.maxAge).toBe(3600);
    // 大小写不敏感
    mockForwardedProto = "HTTPS";
    await expect(shouldUseSecureCookies()).resolves.toBe(true);
  });

  it("直连模式忽略客户端伪造的 x-forwarded-proto=https（Issue #173 N10）", async () => {
    // TRUST_PROXY 未设：即使请求头自称 https，也视为直连明文 HTTP，不带 secure
    mockForwardedProto = "https";
    await expect(shouldUseSecureCookies()).resolves.toBe(false);
    expect((await sessionCookieOptions(3600)).secure).toBe(false);
  });

  it("多值 x-forwarded-proto 取首项判断", async () => {
    vi.stubEnv("TRUST_PROXY", "true");
    mockForwardedProto = "https, http";
    await expect(shouldUseSecureCookies()).resolves.toBe(true);
    mockForwardedProto = "http, https";
    await expect(shouldUseSecureCookies()).resolves.toBe(false);
  });

  it("明文 HTTP 请求 → 不带 secure（本地开发豁免）", async () => {
    mockForwardedProto = "http";
    await expect(shouldUseSecureCookies()).resolves.toBe(false);
    expect((await sessionCookieOptions(3600)).secure).toBe(false);
  });

  it("无反代头（直连 HTTP，如 Tailscale 内网）→ 不带 secure，即使 NODE_ENV=production", async () => {
    // Tailscale 真实路径：headers() 成功、无 x-forwarded-proto、NODE_ENV=production
    // （systemd 配置 Environment=NODE_ENV=production，访问 http://100.x.x.x:3000）。
    // 头缺失 = 直连明文 HTTP，绝不能用 NODE_ENV 兜底误加 secure，否则浏览器不存 Cookie、登录不上。
    mockForwardedProto = null;
    vi.stubEnv("NODE_ENV", "production");
    await expect(shouldUseSecureCookies()).resolves.toBe(false);
    expect((await sessionCookieOptions(3600)).secure).toBe(false);
  });

  it("无请求上下文（headers() 抛错）时兜底用 NODE_ENV", async () => {
    mockHeadersShouldThrow = true;
    vi.stubEnv("NODE_ENV", "production");
    await expect(shouldUseSecureCookies()).resolves.toBe(true);
    vi.stubEnv("NODE_ENV", "test");
    await expect(shouldUseSecureCookies()).resolves.toBe(false);
  });
});

describe("写 Cookie 接线（真实数据库 + 模拟请求头）", () => {
  let adminId = 0;
  let userId = 0;

  beforeAll(async () => {
    await resetDb();
    await ensureSeeded();
    const admin = await createUserAccount("cookieadmin", "test123456");
    adminId = admin.id;
    expect(admin.role).toBe("admin");
    const user = await createUserAccount("cookieuser", "test123456");
    userId = user.id;
  });

  afterAll(async () => {
    await resetDb();
  });

  beforeEach(() => {
    mockSetCalls.length = 0;
    mockCookieStore.clear();
    mockForwardedProto = null;
    mockHeadersShouldThrow = false;
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("HTTPS 下 createSession 的会话 Cookie 带 secure，且 token 与库中一致", async () => {
    // Issue #173 N10：可信反代声明下协议头才采信
    vi.stubEnv("TRUST_PROXY", "true");
    mockForwardedProto = "https";
    await createSession(userId);
    const calls = setCallsFor(SESSION_COOKIE);
    expect(calls).toHaveLength(1);
    expect(calls[0].options).toMatchObject({
      httpOnly: true,
      sameSite: "lax",
      path: "/",
      maxAge: 30 * 24 * 3600,
      secure: true,
    });
    const [row] = await db.select().from(sessions).where(eq(sessions.userId, userId));
    expect(row).toBeDefined();
    expect(row.token).toBe(calls[0].value);
  });

  it("HTTP 下 createSession 的会话 Cookie 不带 secure（本地开发能登录）", async () => {
    mockForwardedProto = "http";
    await db.delete(sessions).where(eq(sessions.userId, userId));
    await createSession(userId);
    const calls = setCallsFor(SESSION_COOKIE);
    expect(calls).toHaveLength(1);
    expect(calls[0].options).toMatchObject({ secure: false, httpOnly: true, sameSite: "lax" });
  });

  it("HTTPS 下后台登录：会话 Cookie 带 secure，服务端二次验证已打标且不再写 gate cookie", async () => {
    // Issue #173 N10：可信反代声明下协议头才采信
    vi.stubEnv("TRUST_PROXY", "true");
    mockForwardedProto = "https";
    const res = await adminLoginAction({ username: "cookieadmin", password: "test123456" });
    expect(res.ok).toBe(true);
    expect(setCallsFor(SESSION_COOKIE)[0].options).toMatchObject({ secure: true });
    // #10 已合并：gate 不再是客户端 cookie，不应再写入任何 gate cookie
    expect(setCallsFor(LEGACY_ADMIN_GATE_COOKIE)).toHaveLength(0);
    // 服务端会话行已打上二次验证标志（30 分钟有效）
    const rows = await db.select().from(sessions).where(eq(sessions.userId, adminId));
    expect(rows.some((r) => r.adminVerifiedUntil != null && r.adminVerifiedUntil.getTime() > Date.now())).toBe(true);
    expect(adminId).toBeGreaterThan(0);
  });

  it("HTTP 下后台登录：会话 Cookie 不带 secure，服务端二次验证已打标且不再写 gate cookie", async () => {
    mockForwardedProto = "http";
    const res = await adminLoginAction({ username: "cookieadmin", password: "test123456" });
    expect(res.ok).toBe(true);
    expect(setCallsFor(SESSION_COOKIE)[0].options).toMatchObject({ secure: false });
    expect(setCallsFor(LEGACY_ADMIN_GATE_COOKIE)).toHaveLength(0);
    const rows = await db.select().from(sessions).where(eq(sessions.userId, adminId));
    expect(rows.some((r) => r.adminVerifiedUntil != null && r.adminVerifiedUntil.getTime() > Date.now())).toBe(true);
  });
});

describe("失窃会话吊销路径（#8 验收：改密作废全部会话）", () => {
  let adminId = 0;
  let victimId = 0;

  beforeAll(async () => {
    await resetDb();
    await ensureSeeded();
    const admin = await createUserAccount("revokeadmin", "test123456");
    adminId = admin.id;
    const victim = await createUserAccount("revokevictim", "oldpassword");
    victimId = victim.id;
    // 管理员持一个有效会话（供 requireAdmin 校验），并按 #10 打上二次验证标志，
    // 否则 adminResetPassword 的 requireAdminGate 会直接抛“需要二次验证”
    await db.insert(sessions).values({
      token: "admin-valid-token",
      userId: adminId,
      expiresAt: new Date(Date.now() + 3600_000),
    });
    await markSessionAdminVerified("admin-valid-token");
    // 受害者两个会话：一个被窃、一个正常
    await db.insert(sessions).values([
      { token: "victim-stolen-token", userId: victimId, expiresAt: new Date(Date.now() + 3600_000) },
      { token: "victim-normal-token", userId: victimId, expiresAt: new Date(Date.now() + 3600_000) },
    ]);
  });

  afterAll(async () => {
    await resetDb();
    // 本文件内只在这里关池：前一个 describe 的 afterAll 关池会导致后一个 describe 拿不到连接
    await pool.end();
  });

  beforeEach(() => {
    mockSetCalls.length = 0;
    mockCookieStore.clear();
    mockCookieStore.set(SESSION_COOKIE, "admin-valid-token");
    mockForwardedProto = "http";
    mockHeadersShouldThrow = false;
  });

  it("管理员重置密码后，受害者全部会话失效、管理员自己的会话不受影响", async () => {
    await adminResetPassword(victimId, "newpassword123");
    const victimSessions = await db.select().from(sessions).where(eq(sessions.userId, victimId));
    expect(victimSessions).toHaveLength(0);
    const adminSessions = await db.select().from(sessions).where(eq(sessions.userId, adminId));
    expect(adminSessions).toHaveLength(1);
    expect(adminSessions[0].token).toBe("admin-valid-token");
    const [victim] = await db.select().from(users).where(eq(users.id, victimId));
    expect(verifyPassword("newpassword123", victim.passwordHash)).toBe(true);
    expect(verifyPassword("oldpassword", victim.passwordHash)).toBe(false);
  });
});
