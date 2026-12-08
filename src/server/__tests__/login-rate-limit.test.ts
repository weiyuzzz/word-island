import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { sql } from "drizzle-orm";
import { db, pool } from "@/db";
import { adminResetPassword, createUserAccount, loginUser } from "../auth";
import { ensureSeeded, resetSeededFlagForTest } from "../player";
import { confirmAdminPassword } from "../session";
import { __setUserForTest } from "../test-session";
import { loginAction } from "../actions";
import { schemas } from "../validate";
import {
  LOGIN_IP_MAX_FAILED_ATTEMPTS,
  LOGIN_LOCKOUT_WINDOW_MS,
  LOGIN_MAX_FAILED_ATTEMPTS,
  RateLimitError,
  checkLoginRateLimit,
  recordLoginFailure,
  resetLoginFailures,
  resetRateLimitsForTest,
} from "../rate-limit";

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

async function resetDb() {
  await ensureSeeded();
  await db.execute(
    sql`truncate table review_logs, word_progress, study_sessions, daily_stats, task_claims, achievements, buildings, words, decks, players, sessions, users restart identity cascade`,
  );
  resetSeededFlagForTest();
  __setUserForTest(null);
  cookieStore.clear();
}

async function wrongLogin(username: string, ip?: string) {
  return loginUser(username, "wrong-password-1", ip === undefined ? {} : { ip });
}

describe("登录限流（#9，真实数据库）", () => {
  let victimId = 0;
  let bystanderId = 0;
  let actionUserId = 0;
  let resetUserId = 0;

  beforeAll(async () => {
    await resetDb();
    await ensureSeeded();
    // 首个注册用户自动成为管理员
    victimId = (await createUserAccount("victim", "correct-password-1")).id;
    bystanderId = (await createUserAccount("bystander", "correct-password-2")).id;
    actionUserId = (await createUserAccount("actionuser", "correct-password-3")).id;
    resetUserId = (await createUserAccount("resetuser", "old-password-1")).id;
    expect([victimId, bystanderId, actionUserId, resetUserId].every((id) => id > 0)).toBe(true);
  });

  beforeEach(() => {
    resetRateLimitsForTest();
  });

  afterAll(async () => {
    // 注意：不要在这里 pool.end()，后面的 describe 还要用同一个连接池，
    // 池只在文件末尾的 afterAll 里关闭一次。
    await resetDb();
  });

  it(`连续失败 ${LOGIN_MAX_FAILED_ATTEMPTS} 次后被限流，即使密码正确也被拒`, async () => {
    for (let i = 0; i < LOGIN_MAX_FAILED_ATTEMPTS; i++) {
      await expect(wrongLogin("victim")).rejects.toThrow("用户名或密码错误");
    }
    // 第 6 次：密码正确也被限流，不再验密码
    let caught: unknown;
    try {
      await loginUser("victim", "correct-password-1");
    } catch (e) {
      caught = e;
    }
    expect(caught).toBeInstanceOf(RateLimitError);
    expect((caught as Error).message).toBe("登录失败次数过多，请 15 分钟后再试");
    expect((caught as RateLimitError).status).toBe(429);
    expect((caught as RateLimitError).retryAfterSeconds).toBeGreaterThan(0);
  });

  it("成功登录后计数清零：失败 4 次后成功，再连错 5 次才限流", async () => {
    for (let i = 0; i < LOGIN_MAX_FAILED_ATTEMPTS - 1; i++) {
      await expect(wrongLogin("victim")).rejects.toThrow("用户名或密码错误");
    }
    // 成功登录清零
    const ok = await loginUser("victim", "correct-password-1");
    expect(ok.username).toBe("victim");
    // 清零后重新计：前 5 次失败都只报密码错（若不清零，第 2 次就已锁）
    for (let i = 0; i < LOGIN_MAX_FAILED_ATTEMPTS; i++) {
      await expect(wrongLogin("victim")).rejects.toThrow("用户名或密码错误");
    }
    await expect(loginUser("victim", "correct-password-1")).rejects.toThrow("登录失败次数过多");
  });

  it("不同用户互不干扰：锁定 A 后 B 仍可正常登录", async () => {
    for (let i = 0; i < LOGIN_MAX_FAILED_ATTEMPTS; i++) {
      await expect(wrongLogin("victim")).rejects.toThrow("用户名或密码错误");
    }
    await expect(loginUser("victim", "correct-password-1")).rejects.toThrow("登录失败次数过多");
    const ok = await loginUser("bystander", "correct-password-2");
    expect(ok.username).toBe("bystander");
  });

  it("不存在的用户名同样限流，且错误文案与存在用户一致（不泄露用户是否存在）", async () => {
    for (let i = 0; i < LOGIN_MAX_FAILED_ATTEMPTS; i++) {
      await expect(wrongLogin("ghost-user")).rejects.toThrow("用户名或密码错误");
    }
    await expect(loginUser("ghost-user", "any-password-1")).rejects.toThrow("登录失败次数过多");
    // 换一个不存在的用户名不受连累
    await expect(wrongLogin("another-ghost")).rejects.toThrow("用户名或密码错误");
  });

  it("loginAction 同样限流：错误经 sanitize 后仍透传限流文案", async () => {
    const ok = await loginAction({ username: "actionuser", password: "correct-password-3" });
    expect(ok.ok).toBe(true);
    for (let i = 0; i < LOGIN_MAX_FAILED_ATTEMPTS; i++) {
      const res = await loginAction({ username: "actionuser", password: "wrong-password-1" });
      expect(res.ok).toBe(false);
      if (!res.ok) expect(res.error).toBe("用户名或密码错误");
    }
    const locked = await loginAction({ username: "actionuser", password: "correct-password-3" });
    expect(locked.ok).toBe(false);
    if (!locked.ok) expect(locked.error).toBe("登录失败次数过多，请 15 分钟后再试");
  });
});

describe("登录限流辅助函数（虚拟时间）", () => {
  beforeEach(() => {
    resetRateLimitsForTest();
  });

  it("窗口滑过后自动解锁", () => {
    const t = 1_000_000;
    for (let i = 0; i < LOGIN_MAX_FAILED_ATTEMPTS; i++) recordLoginFailure("u1", undefined, t);
    expect(() => checkLoginRateLimit("u1", undefined, t)).toThrow(RateLimitError);
    // 15 分钟窗口滑过后恢复
    expect(() => checkLoginRateLimit("u1", undefined, t + LOGIN_LOCKOUT_WINDOW_MS + 1)).not.toThrow();
  });

  it("同一 IP 对多个用户名轮流失败会触顶 IP 限流，换 IP 不受影响", () => {
    const t = 1_000_000;
    const ip = "203.0.113.55";
    for (let i = 0; i < LOGIN_IP_MAX_FAILED_ATTEMPTS; i++) {
      recordLoginFailure(`spray-user-${i}`, ip, t);
    }
    expect(() => checkLoginRateLimit("brand-new-user", ip, t)).toThrow(RateLimitError);
    expect(() => checkLoginRateLimit("brand-new-user", "198.51.100.7", t)).not.toThrow();
  });

  it("resetLoginFailures 只清用户名计数、不清 IP 计数（Issue #173 N9）", () => {
    const t = 1_000_000;
    const ip = "203.0.113.56";
    for (let i = 0; i < LOGIN_MAX_FAILED_ATTEMPTS; i++) recordLoginFailure("u9", ip, t);
    expect(() => checkLoginRateLimit("u9", ip, t)).toThrow(RateLimitError);
    resetLoginFailures("u9", ip);
    // 用户名维度已清零：同一用户名不再被用户名锁拦住…
    expect(() => checkLoginRateLimit("u9", "198.51.100.99", t)).not.toThrow();
    // …但 IP 维度的累计失败仍在：同一 IP 换用户名仍被 IP 锁拦住
    //（5 次失败未到 IP 阈值 20 次，此处补满到 20 次再断言）
    for (let i = 0; i < LOGIN_IP_MAX_FAILED_ATTEMPTS - LOGIN_MAX_FAILED_ATTEMPTS; i++) {
      recordLoginFailure(`spray-9-${i}`, ip, t);
    }
    expect(() => checkLoginRateLimit("another-user", ip, t)).toThrow(RateLimitError);
  });

  it("无真实 IP 时只按用户名限流（unknown 不共用一个键）", () => {
    const t = 1_000_000;
    for (let i = 0; i < LOGIN_IP_MAX_FAILED_ATTEMPTS; i++) {
      recordLoginFailure(`unknown-ip-user-${i}`, "unknown", t);
    }
    // 20 次 unknown 失败也不应锁住一个无关用户
    expect(() => checkLoginRateLimit("innocent-user", "unknown", t)).not.toThrow();
  });
});

describe("密码下限 8 位（#9，产品可见改动）", () => {
  beforeAll(async () => {
    await resetDb();
    await ensureSeeded();
    // 首个注册用户自动成为管理员，后面的 adminResetPassword 测试用它登录
    await createUserAccount("pwdadmin", "admin-password-1");
  });

  beforeEach(() => {
    resetRateLimitsForTest();
  });

  afterAll(async () => {
    await resetDb();
    await pool.end();
  });

  it("7 位密码注册被拒，8 位通过；现有长密码不受影响", async () => {
    await expect(createUserAccount("shortpwd", "1234567")).rejects.toThrow("密码至少 8 位");
    const user = await createUserAccount("eightpwd", "12345678");
    expect(user.username).toBe("eightpwd");
    // 旧用户用原密码仍可登录
    const ok = await loginUser("eightpwd", "12345678");
    expect(ok.username).toBe("eightpwd");
  });

  it("注册 / 建号 / 重置密码的 zod schema 与服务端下限一致", () => {
    expect(schemas.register.safeParse({ username: "u1", password: "1234567" }).success).toBe(false);
    expect(schemas.register.safeParse({ username: "u1", password: "12345678" }).success).toBe(true);
    // #22：建号 schema 不再含密码字段（初始密码由服务端随机生成），只校验用户名
    expect(schemas.adminCreateUser.safeParse({ username: "u" }).success).toBe(false);
    expect(schemas.adminCreateUser.safeParse({ username: "u1" }).success).toBe(true);
    expect(schemas.adminResetPassword.safeParse({ userId: 1, password: "1234567" }).success).toBe(false);
    expect(schemas.adminResetPassword.safeParse({ userId: 1, password: "12345678" }).success).toBe(true);
    // 登录 schema 不变：只要求非空，不在登录口泄露密码策略
    expect(schemas.login.safeParse({ username: "u1", password: "1234567" }).success).toBe(true);
  });

  it("adminResetPassword：7 位被拒，8 位通过且旧密码失效、新密码可登录", async () => {
    // 管理员登录拿到会话（cookie 写进内存 jar），requireAdmin 靠它校验
    await loginUser("pwdadmin", "admin-password-1");
    // #10：adminResetPassword 前置 requireAdminGate()，只登录不够，还要真实二次验证
    await confirmAdminPassword("admin-password-1");
    const target = await createUserAccount("resettarget", "old-password-1");
    await expect(adminResetPassword(target.id, "1234567")).rejects.toThrow("密码至少 8 位");
    await adminResetPassword(target.id, "new-password-8");
    await expect(loginUser("resettarget", "old-password-1")).rejects.toThrow("用户名或密码错误");
    const ok = await loginUser("resettarget", "new-password-8");
    expect(ok.username).toBe("resettarget");
  });
});
