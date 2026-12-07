import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { sql } from "drizzle-orm";
import { db, pool } from "@/db";
import { createUserAccount, loginUser } from "../auth";
import { ensureSeeded, resetSeededFlagForTest } from "../player";
import { confirmAdminPassword } from "../session";
import { confirmAdminPasswordAction } from "../actions";
import { __setUserForTest } from "../test-session";
import {
  ADMIN_CONFIRM_LOCKOUT_WINDOW_MS,
  ADMIN_CONFIRM_MAX_FAILED_ATTEMPTS,
  ADMIN_CONFIRM_RATE_LIMIT_MESSAGE,
  RateLimitError,
  checkAdminConfirmRateLimit,
  recordAdminConfirmFailure,
  resetAdminConfirmFailures,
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

describe("管理员二次确认限流（#161，真实数据库）", () => {
  const ADMIN_PASSWORD = "confirm-password-1";
  let adminId = 0;

  beforeAll(async () => {
    await resetDb();
    await ensureSeeded();
    // 首个注册用户自动成为管理员
    adminId = (await createUserAccount("confirmadmin", ADMIN_PASSWORD)).id;
    expect(adminId).toBeGreaterThan(0);
    await loginUser("confirmadmin", ADMIN_PASSWORD);
  });

  beforeEach(() => {
    resetRateLimitsForTest();
  });

  afterAll(async () => {
    await resetDb();
    await pool.end();
  });

  it(`连续失败 ${ADMIN_CONFIRM_MAX_FAILED_ATTEMPTS} 次后被限流，即使密码正确也被拒（不跑 scrypt）`, async () => {
    for (let i = 0; i < ADMIN_CONFIRM_MAX_FAILED_ATTEMPTS; i++) {
      await expect(confirmAdminPassword("wrong-password-1")).rejects.toThrow("密码不正确");
    }
    // 第 6 次：密码正确也被限流——锁定期内根本不验密码（不跑 scrypt）
    let caught: unknown;
    try {
      await confirmAdminPassword(ADMIN_PASSWORD);
    } catch (e) {
      caught = e;
    }
    expect(caught).toBeInstanceOf(RateLimitError);
    expect((caught as Error).message).toBe(ADMIN_CONFIRM_RATE_LIMIT_MESSAGE);
    expect((caught as RateLimitError).status).toBe(429);
    expect((caught as RateLimitError).retryAfterSeconds).toBeGreaterThan(0);
    // 锁定期内再试错密码，仍是限流错误而不是“密码不正确”
    await expect(confirmAdminPassword("wrong-password-1")).rejects.toThrow(ADMIN_CONFIRM_RATE_LIMIT_MESSAGE);
  });

  it("成功确认后计数清零：失败 4 次后成功，再连错 5 次才限流", async () => {
    for (let i = 0; i < ADMIN_CONFIRM_MAX_FAILED_ATTEMPTS - 1; i++) {
      await expect(confirmAdminPassword("wrong-password-1")).rejects.toThrow("密码不正确");
    }
    // 成功确认清零
    const ok = await confirmAdminPassword(ADMIN_PASSWORD);
    expect(ok.username).toBe("confirmadmin");
    // 清零后重新计：前 5 次失败都只报密码错（若不清零，第 2 次就已锁）
    for (let i = 0; i < ADMIN_CONFIRM_MAX_FAILED_ATTEMPTS; i++) {
      await expect(confirmAdminPassword("wrong-password-1")).rejects.toThrow("密码不正确");
    }
    await expect(confirmAdminPassword(ADMIN_PASSWORD)).rejects.toThrow(ADMIN_CONFIRM_RATE_LIMIT_MESSAGE);
  });

  it("confirmAdminPasswordAction 同样限流：锁定后透传限流文案", async () => {
    // 注意：密码错误经 sanitizeError 后是通用文案（isKnownError 不含
    // "密码不正确"，改动前即如此，与本次修复无关）；锁定文案因含
    // "二次确认失败次数过多"（#161 新增透传子串）原样透传，二者可区分。
    for (let i = 0; i < ADMIN_CONFIRM_MAX_FAILED_ATTEMPTS; i++) {
      const res = await confirmAdminPasswordAction({ password: "wrong-password-1" });
      expect(res.ok).toBe(false);
      if (!res.ok) expect(res.error).toBe("操作失败，请稍后重试");
    }
    const locked = await confirmAdminPasswordAction({ password: ADMIN_PASSWORD });
    expect(locked.ok).toBe(false);
    if (!locked.ok) expect(locked.error).toBe(ADMIN_CONFIRM_RATE_LIMIT_MESSAGE);
  });
});

describe("二次确认限流辅助函数（虚拟时间）", () => {
  beforeEach(() => {
    resetRateLimitsForTest();
  });

  it("窗口滑过后自动解锁", () => {
    const t = 1_000_000;
    for (let i = 0; i < ADMIN_CONFIRM_MAX_FAILED_ATTEMPTS; i++) recordAdminConfirmFailure(11, t);
    expect(() => checkAdminConfirmRateLimit(11, t)).toThrow(RateLimitError);
    // 15 分钟窗口滑过后恢复
    expect(() => checkAdminConfirmRateLimit(11, t + ADMIN_CONFIRM_LOCKOUT_WINDOW_MS + 1)).not.toThrow();
  });

  it("不同管理员互不干扰：锁定 A 后 B 仍可正常确认", () => {
    const t = 1_000_000;
    for (let i = 0; i < ADMIN_CONFIRM_MAX_FAILED_ATTEMPTS; i++) recordAdminConfirmFailure(21, t);
    expect(() => checkAdminConfirmRateLimit(21, t)).toThrow(RateLimitError);
    expect(() => checkAdminConfirmRateLimit(22, t)).not.toThrow();
  });

  it("resetAdminConfirmFailures 只清掉该管理员的失败计数", () => {
    const t = 1_000_000;
    for (let i = 0; i < ADMIN_CONFIRM_MAX_FAILED_ATTEMPTS; i++) recordAdminConfirmFailure(31, t);
    expect(() => checkAdminConfirmRateLimit(31, t)).toThrow(RateLimitError);
    resetAdminConfirmFailures(31);
    expect(() => checkAdminConfirmRateLimit(31, t)).not.toThrow();
  });
});
