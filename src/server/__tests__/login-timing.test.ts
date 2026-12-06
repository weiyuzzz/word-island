import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { sql } from "drizzle-orm";
import { db, pool } from "@/db";
import { createUserAccount, loginUser } from "../auth";
import { ensureSeeded, resetSeededFlagForTest } from "../player";
import { __setUserForTest } from "../test-session";
import { resetRateLimitsForTest } from "../rate-limit";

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

function median(xs: number[]): number {
  const sorted = [...xs].sort((a, b) => a - b);
  return sorted[Math.floor(sorted.length / 2)]!;
}

/** 一次失败登录的耗时（毫秒）；期望恒为“用户名或密码错误”。 */
async function timeFailedLogin(username: string, password: string): Promise<number> {
  const start = performance.now();
  await expect(loginUser(username, password)).rejects.toThrow("用户名或密码错误");
  return performance.now() - start;
}

describe("登录时序侧信道（#146，真实数据库）", () => {
  beforeAll(async () => {
    await resetDb();
    await ensureSeeded();
    await createUserAccount("timingvictim", "correct-password-1");
  });

  beforeEach(() => {
    resetRateLimitsForTest();
  });

  afterAll(async () => {
    await resetDb();
    await pool.end();
  });

  it("不存在的用户与错误密码行为一致：同文案、正确密码仍可登录", async () => {
    await expect(loginUser("ghost-timing-user", "any-password-1")).rejects.toThrow("用户名或密码错误");
    await expect(loginUser("timingvictim", "wrong-password-1")).rejects.toThrow("用户名或密码错误");
    const ok = await loginUser("timingvictim", "correct-password-1");
    expect(ok.username).toBe("timingvictim");
  });

  it("不存在的用户登录耗时与错误密码同一量级（dummy scrypt 在跑）", async () => {
    // 口径：用比值不用绝对毫秒——scrypt 耗时随机器而变（2026-12-04 另一台
    // 机器上错误密码 ≈130ms；本机修前实测 ghost ≈2ms、错误密码 ≈50ms），
    // 绝对阈值换台机器就失真；同一台机器上两条路径的中位数之比则稳定。
    // 修前 ghost/wrong ≈ 0.04（2ms vs 50ms）；修后两条路径都跑一次 scrypt，
    // 比值应接近 1。取 [0.5, 1.5]：下限锁死“dummy scrypt 真的在跑”
    // （修前 0.04 远低于 0.5），上限锁死“没多做额外工作”，中位数取 5 轮
    // 可抵消 CI 抖动。
    // 限流注意：每轮用不同的 ghost 用户名、不传 IP，避免触顶 5 次/用户名
    // 与 20 次/IP 的上限；每轮开始重置限流计数，timingvictim 的失败永不
    // 累积——将来多加失败断言也不会误触 429（评审 S2）。
    const ROUNDS = 5;
    // 热身一轮，去掉首跑 JIT/连接预热的影响；两条路径交错采样，抵消顺序偏差。
    await timeFailedLogin("ghost-timing-warmup", "wrong-password-1");
    await timeFailedLogin("timingvictim", "wrong-password-1");
    const ghostTimes: number[] = [];
    const wrongTimes: number[] = [];
    for (let i = 0; i < ROUNDS; i++) {
      resetRateLimitsForTest();
      ghostTimes.push(await timeFailedLogin(`ghost-timing-${i}`, "wrong-password-1"));
      wrongTimes.push(await timeFailedLogin("timingvictim", "wrong-password-1"));
    }
    const ghostMedian = median(ghostTimes);
    const wrongMedian = median(wrongTimes);
    // 把实测中位数打出来：修前/修后对比的直接证据。
    console.log(`[login-timing] ghost median=${ghostMedian.toFixed(1)}ms wrong median=${wrongMedian.toFixed(1)}ms ratio=${(ghostMedian / wrongMedian).toFixed(2)}`);
    expect(ghostMedian).toBeGreaterThanOrEqual(wrongMedian * 0.5);
    expect(ghostMedian).toBeLessThanOrEqual(wrongMedian * 1.5);
  });
});
