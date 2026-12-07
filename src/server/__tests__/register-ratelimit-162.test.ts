import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { sql } from "drizzle-orm";
import { db, pool } from "@/db";
import { createUserAccount, registerAndLogin } from "../auth";
import { ensureSeeded, resetSeededFlagForTest } from "../player";
import { __setUserForTest } from "../test-session";
import { registerAction } from "../actions";
import {
  REGISTER_IP_MAX_ATTEMPTS,
  REGISTER_IP_WINDOW_MS,
  REGISTER_RATE_LIMIT_MESSAGE,
  RateLimitError,
  checkRegisterRateLimit,
  resetRateLimitsForTest,
} from "../rate-limit";

// registerAndLogin 成功后要写会话 cookie，而 vitest 里没有 Next 请求上下文，
// 用内存 cookie jar 替掉 next/headers（只替上下文，不管业务逻辑）。
// headers 固定返回一个出口 IP，让 registerAction 走 IP 限流分支。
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

describe("注册限流（#162，真实数据库）", () => {
  beforeAll(async () => {
    await resetDb();
    await ensureSeeded();
  });

  beforeEach(() => {
    resetRateLimitsForTest();
    // 本文件 mock 的 headers 返回 x-forwarded-for：只有代理模式
    // （TRUST_PROXY=true）下该头才会被信任、走 IP 限流分支。
    // 直连模式下 registerAction 忽略该头，见 ip-trust-env-162-163.test.ts。
    vi.stubEnv("TRUST_PROXY", "true");
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  afterAll(async () => {
    await resetDb();
    await pool.end();
  });

  it(`同一 IP 注册 ${REGISTER_IP_MAX_ATTEMPTS} 次后被限流，第 ${REGISTER_IP_MAX_ATTEMPTS + 1} 次抛 429`, async () => {
    const ip = "203.0.113.77";
    for (let i = 0; i < REGISTER_IP_MAX_ATTEMPTS; i++) {
      const user = await registerAndLogin(`bulk${i}`, "password-123", { ip });
      expect(user.username).toBe(`bulk${i}`);
    }
    // 第 11 次：用户名全新、密码合法，仍被限流
    let caught: unknown;
    try {
      await registerAndLogin("bulk10", "password-123", { ip });
    } catch (e) {
      caught = e;
    }
    expect(caught).toBeInstanceOf(RateLimitError);
    expect((caught as Error).message).toBe(REGISTER_RATE_LIMIT_MESSAGE);
    expect((caught as RateLimitError).status).toBe(429);
    expect((caught as RateLimitError).retryAfterSeconds).toBeGreaterThan(0);
  });

  it("换 IP 不受影响：A 被限流后 B 仍可正常注册", async () => {
    const ipA = "203.0.113.78";
    const ipB = "198.51.100.23";
    for (let i = 0; i < REGISTER_IP_MAX_ATTEMPTS; i++) {
      await registerAndLogin(`ab${i}`, "password-123", { ip: ipA });
    }
    await expect(registerAndLogin("ab10", "password-123", { ip: ipA })).rejects.toThrow(
      REGISTER_RATE_LIMIT_MESSAGE,
    );
    const ok = await registerAndLogin("bystander1", "password-123", { ip: ipB });
    expect(ok.username).toBe("bystander1");
  });

  it("registerAction 同样限流：错误经 sanitize 后仍透传限流文案", async () => {
    // mock 的 headers 返回 x-forwarded-for: 203.0.113.99
    for (let i = 0; i < REGISTER_IP_MAX_ATTEMPTS; i++) {
      const res = await registerAction({ username: `act${i}`, password: "password-123" });
      expect(res.ok).toBe(true);
    }
    const locked = await registerAction({ username: "act10", password: "password-123" });
    expect(locked.ok).toBe(false);
    if (!locked.ok) expect(locked.error).toBe(REGISTER_RATE_LIMIT_MESSAGE);
  });

  it("管理员建号不受注册限流影响（createUserAccount 本身不限流）", async () => {
    // adminCreateUser 走 createUserAccount 而非 registerAndLogin，且是已登录
    // 管理员的操作，不应被公开注册的 IP 限流波及。直接调 createUserAccount
    // 11 次应全部成功（adminCreateUser 与之相同路径，见 auth.ts）。
    for (let i = 0; i < REGISTER_IP_MAX_ATTEMPTS + 1; i++) {
      const user = await createUserAccount(`direct${i}`, "password-123");
      expect(user.username).toBe(`direct${i}`);
    }
  });
});

describe("注册限流辅助函数（虚拟时间）", () => {
  beforeEach(() => {
    resetRateLimitsForTest();
  });

  it("窗口滑过后自动解锁", () => {
    const t = 1_000_000;
    const ip = "203.0.113.80";
    for (let i = 0; i < REGISTER_IP_MAX_ATTEMPTS; i++) {
      checkRegisterRateLimit(ip, t);
    }
    expect(() => checkRegisterRateLimit(ip, t)).toThrow(RateLimitError);
    // 1 小时窗口滑过后恢复
    expect(() => checkRegisterRateLimit(ip, t + REGISTER_IP_WINDOW_MS + 1)).not.toThrow();
  });

  it("无真实 IP 时不限流（unknown 不共用一个键）", () => {
    const t = 1_000_000;
    for (let i = 0; i < REGISTER_IP_MAX_ATTEMPTS * 2; i++) {
      checkRegisterRateLimit("unknown", t);
      checkRegisterRateLimit(undefined, t);
    }
    // 20 次 unknown 调用也不应锁住一个真实 IP
    expect(() => checkRegisterRateLimit("203.0.113.81", t)).not.toThrow();
  });

  it("不同 IP 互不干扰", () => {
    const t = 1_000_000;
    for (let i = 0; i < REGISTER_IP_MAX_ATTEMPTS; i++) {
      checkRegisterRateLimit("203.0.113.82", t);
    }
    expect(() => checkRegisterRateLimit("203.0.113.82", t)).toThrow(RateLimitError);
    expect(() => checkRegisterRateLimit("203.0.113.83", t)).not.toThrow();
  });
});
