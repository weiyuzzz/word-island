import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  AI_DAILY_LIMIT,
  RateLimitError,
  TTS_IP_LIMIT_PER_MINUTE,
  TTS_USER_LIMIT_PER_MINUTE,
  UnauthorizedError,
  checkAiDailyQuota,
  checkTtsAccess,
  checkTtsRateLimit,
  clientIpFromHeaders,
  createDailyQuota,
  createSlidingWindowLimiter,
  msUntilUtcMidnight,
  resetRateLimitsForTest,
} from "../rate-limit";
import { sanitizeError } from "../validate";

describe("滑动窗口限流器（纯函数）", () => {
  it("窗口内超限拒绝、窗口滑过后恢复", () => {
    const limiter = createSlidingWindowLimiter(3, 60_000);
    const t0 = 1_000_000;
    expect(limiter.tryConsume("u1", t0)).toBe(true);
    expect(limiter.tryConsume("u1", t0 + 1)).toBe(true);
    expect(limiter.tryConsume("u1", t0 + 2)).toBe(true);
    expect(limiter.tryConsume("u1", t0 + 3)).toBe(false);
    expect(limiter.allowed("u1", t0 + 3)).toBe(false);
    expect(limiter.retryAfterMs("u1", t0 + 3)).toBeGreaterThan(0);
    // 最早一条记录滑出窗口后恢复
    expect(limiter.tryConsume("u1", t0 + 60_001)).toBe(true);
    // 不同 key 互不干扰
    expect(limiter.tryConsume("u2", t0 + 3)).toBe(true);
  });
});

describe("每日配额（纯函数）", () => {
  it("达到上限拒绝、次日清零、用户隔离", () => {
    const quota = createDailyQuota(2);
    const day1 = Date.parse("2026-11-30T10:00:00Z");
    const day2 = Date.parse("2026-12-01T10:00:00Z");
    expect(quota.tryConsume("u1", day1)).toBe(true);
    expect(quota.tryConsume("u1", day1)).toBe(true);
    expect(quota.tryConsume("u1", day1)).toBe(false);
    expect(quota.count("u1", day1)).toBe(2);
    expect(quota.tryConsume("u2", day1)).toBe(true);
    expect(quota.tryConsume("u1", day2)).toBe(true);
    expect(quota.count("u1", day2)).toBe(1);
  });

  it("refund 返还一次扣减、不低于 0、不影响次日", () => {
    const quota = createDailyQuota(2);
    const day1 = Date.parse("2026-11-30T10:00:00Z");
    const day2 = Date.parse("2026-12-01T10:00:00Z");
    quota.tryConsume("u1", day1);
    quota.tryConsume("u1", day1);
    quota.refund("u1", day1);
    expect(quota.count("u1", day1)).toBe(1);
    // 返还后可再次扣减
    expect(quota.tryConsume("u1", day1)).toBe(true);
    // 无扣减记录时返还是空操作
    quota.refund("u2", day1);
    expect(quota.count("u2", day1)).toBe(0);
    quota.refund("u1", day2);
    expect(quota.count("u1", day2)).toBe(0);
  });
});

describe("AI 每日配额 Retry-After（UTC 午夜）", () => {
  it("msUntilUtcMidnight 返回距下一个 UTC 午夜的毫秒数", () => {
    expect(msUntilUtcMidnight(Date.parse("2026-11-30T10:00:00Z"))).toBe(14 * 3_600_000);
    expect(msUntilUtcMidnight(Date.parse("2026-11-30T23:59:00Z"))).toBe(60_000);
    expect(msUntilUtcMidnight(Date.parse("2026-11-30T00:00:00Z"))).toBe(86_400_000);
    expect(msUntilUtcMidnight(Date.parse("2026-11-30T23:59:59.500Z"))).toBe(500);
  });

  it("超限时 Retry-After 为距 UTC 午夜的秒数，不再是固定 60 秒", () => {
    resetRateLimitsForTest();
    const t = Date.parse("2026-11-30T10:00:00Z");
    for (let i = 0; i < AI_DAILY_LIMIT; i++) checkAiDailyQuota(7, t);
    let caught: unknown;
    try {
      checkAiDailyQuota(7, t);
    } catch (e) {
      caught = e;
    }
    expect(caught).toBeInstanceOf(RateLimitError);
    // 10:00 UTC 距午夜 14 小时
    expect((caught as RateLimitError).retryAfterSeconds).toBe(14 * 3_600);
  });
});

describe("AI 每用户每日上限（单例）", () => {
  beforeEach(() => resetRateLimitsForTest());

  it("第 50 次通过、第 51 次抛限流错误", () => {
    const t = Date.parse("2026-11-30T10:00:00Z");
    for (let i = 0; i < AI_DAILY_LIMIT; i++) checkAiDailyQuota(7, t);
    expect(() => checkAiDailyQuota(7, t)).toThrow(RateLimitError);
    expect(() => checkAiDailyQuota(7, t)).toThrow("今日 AI 解析次数已用完");
    // 其他用户不受影响
    expect(checkAiDailyQuota(8, t)).toBe(1);
  });
});

describe("TTS 按用户/IP 限流（单例）", () => {
  beforeEach(() => resetRateLimitsForTest());

  it("同一用户每分钟超限抛 429", () => {
    const t = 1_000_000;
    for (let i = 0; i < TTS_USER_LIMIT_PER_MINUTE; i++) checkTtsRateLimit(7, "1.2.3.4", t);
    expect(() => checkTtsRateLimit(7, "1.2.3.4", t)).toThrow(RateLimitError);
  });

  it("同一 IP 下不同用户共享 IP 限额", () => {
    const t = 1_000_000;
    // 3 个用户各打 100 次（均未触及单用户 120 上限），合计触及 IP 上限 300
    for (const userId of [7, 8, 9]) {
      for (let i = 0; i < 100; i++) checkTtsRateLimit(userId, "9.9.9.9", t);
    }
    expect(() => checkTtsRateLimit(10, "9.9.9.9", t)).toThrow(RateLimitError);
    // 换 IP 则放行
    checkTtsRateLimit(10, "8.8.8.8", t);
  });

  it("checkTtsAccess：未登录抛 401，已登录放行", () => {
    expect(() => checkTtsAccess(null, "1.2.3.4")).toThrow(UnauthorizedError);
    expect(() => checkTtsAccess(7, "1.2.3.4")).not.toThrow();
  });

  it("clientIpFromHeaders 取 x-forwarded-for 末项（#163：首项可伪造，代理模式）", () => {
    // 代理模式（TRUST_PROXY=true）才信任反代追加的头；直连模式见
    // ip-trust-env-162-163.test.ts。
    const proxyEnv = { TRUST_PROXY: "true" };
    const h = new Headers({ "x-forwarded-for": "203.0.113.1, 10.0.0.1" });
    expect(clientIpFromHeaders(h, proxyEnv)).toBe("10.0.0.1");
    expect(clientIpFromHeaders(new Headers(), proxyEnv)).toBe("unknown");
  });
});

describe("sanitizeError 透传鉴权与限流信息", () => {
  it("未登录 / 限流错误不再被抹成通用文案", () => {
    expect(sanitizeError(new Error("未登录，请先登录"))).toBe("未登录，请先登录");
    expect(sanitizeError(new RateLimitError("今日 AI 解析次数已用完，请明天再试", 60_000))).toBe(
      "今日 AI 解析次数已用完，请明天再试",
    );
    expect(sanitizeError(new RateLimitError("请求过于频繁，请稍后再试", 60_000))).toBe("请求过于频繁，请稍后再试");
    // #154 后续：保卫战波次数据变化的可重试错误也要原样透传
    expect(sanitizeError(new Error("波次数据已变化，请重试"))).toBe("波次数据已变化，请重试");
    // 未知错误仍抹掉细节
    expect(sanitizeError(new Error("boom https://secret.example/x?api-key=abc"))).toBe("操作失败，请稍后重试");
  });
});

describe("httpGet 错误不再含完整 URL / 密钥（#3 与 #21 联合验收）", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("上游 503 时错误只有状态码，不含 URL 与 api-key", async () => {
    const { httpGet } = await import("../reading-source");
    const secretUrl = "https://content.guardianapis.com/search?api-key=SECRET_KEY_123";
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => ({ ok: false, status: 503, text: async () => "" })),
    );
    let caught: unknown;
    try {
      await httpGet(secretUrl);
    } catch (e) {
      caught = e;
    }
    expect(caught).toBeInstanceOf(Error);
    const message = (caught as Error).message;
    expect(message).toBe("请求失败 503");
    expect(message).not.toContain("guardianapis.com");
    expect(message).not.toContain("SECRET_KEY_123");
    expect(message).not.toContain("api-key");
  });
});

describe("currentUserId 会话校验（__setUserForTest 模拟）", () => {
  beforeEach(() => resetRateLimitsForTest());
  afterEach(async () => {
    const { __setUserForTest } = await import("../test-session");
    __setUserForTest(null);
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  });

  it("未登录抛未登录（伪造 cookie 的场景由路由/动作层复用同一路径）", async () => {
    const { __setUserForTest } = await import("../test-session");
    const { currentUserId } = await import("../session");
    __setUserForTest(null);
    await expect(currentUserId()).rejects.toThrow("未登录");
  });

  it("已登录返回用户 id", async () => {
    const { __setUserForTest } = await import("../test-session");
    const { currentUserId } = await import("../session");
    __setUserForTest(42);
    await expect(currentUserId()).resolves.toBe(42);
  });

  it("未登录调用 AI 入口返回未授权，不触及 AI 上游", async () => {
    const { __setUserForTest } = await import("../test-session");
    const { analyzeSentenceAIAction } = await import("../actions");
    const fetchMock = vi.fn(async () => {
      throw new Error("must not call upstream");
    });
    vi.stubGlobal("fetch", fetchMock);
    __setUserForTest(null);
    const res = await analyzeSentenceAIAction("This is a very long and difficult sentence to analyze.");
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.error).toBe("未登录，请先登录");
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("已登录调用 AI 入口正常解析且只扣一次配额", async () => {
    const { __setUserForTest } = await import("../test-session");
    const { analyzeSentenceAIAction } = await import("../actions");
    const { aiDailyQuota } = await import("../rate-limit");
    vi.stubEnv("AI_API_KEY", "test-key");
    vi.stubEnv("AI_BASE_URL", "https://ai.example.test");
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => ({
        ok: true,
        json: async () => ({ choices: [{ message: { content: "主干：This is …" } }] }),
      })),
    );
    __setUserForTest(7);
    const res = await analyzeSentenceAIAction("This is a very long and difficult sentence to analyze.");
    expect(res.ok).toBe(true);
    if (res.ok) expect(res.data).toContain("主干");
    expect(aiDailyQuota.count("user:7")).toBe(1);
  });

  it("已登录但当日配额用完时 AI 入口返回限流且不调上游", async () => {
    const { __setUserForTest } = await import("../test-session");
    const { analyzeSentenceAIAction } = await import("../actions");
    const { aiDailyQuota } = await import("../rate-limit");
    vi.stubEnv("AI_API_KEY", "test-key");
    vi.stubEnv("AI_BASE_URL", "https://ai.example.test");
    const fetchMock = vi.fn(async () => ({
      ok: true,
      json: async () => ({ choices: [{ message: { content: "x" } }] }),
    }));
    vi.stubGlobal("fetch", fetchMock);
    __setUserForTest(7);
    // 先把当日配额打满（直接扣减，避免调 50 次上游）
    for (let i = 0; i < AI_DAILY_LIMIT; i++) aiDailyQuota.tryConsume("user:7");
    const res = await analyzeSentenceAIAction("This is a very long and difficult sentence to analyze.");
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.error).toBe("今日 AI 解析次数已用完，请明天再试");
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("上游失败（500）不扣配额：失败后当日已用仍为 0", async () => {
    const { __setUserForTest } = await import("../test-session");
    const { analyzeSentenceAIAction } = await import("../actions");
    const { aiDailyQuota } = await import("../rate-limit");
    vi.stubEnv("AI_API_KEY", "test-key");
    vi.stubEnv("AI_BASE_URL", "https://ai.example.test");
    const fetchMock = vi.fn(async () => ({
      ok: false,
      status: 500,
      json: async () => ({}),
    }));
    vi.stubGlobal("fetch", fetchMock);
    __setUserForTest(7);
    const res = await analyzeSentenceAIAction("This is a very long and difficult sentence to analyze.");
    expect(res.ok).toBe(false);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(aiDailyQuota.count("user:7")).toBe(0);
  });

  it("上游超时/网络异常不扣配额", async () => {
    const { __setUserForTest } = await import("../test-session");
    const { analyzeSentenceAIAction } = await import("../actions");
    const { aiDailyQuota } = await import("../rate-limit");
    vi.stubEnv("AI_API_KEY", "test-key");
    vi.stubEnv("AI_BASE_URL", "https://ai.example.test");
    const fetchMock = vi.fn(async () => {
      throw new Error("network down");
    });
    vi.stubGlobal("fetch", fetchMock);
    __setUserForTest(7);
    const res = await analyzeSentenceAIAction("This is a very long and difficult sentence to analyze.");
    expect(res.ok).toBe(false);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(aiDailyQuota.count("user:7")).toBe(0);
  });

  it("AI 未配置不扣配额", async () => {
    const { __setUserForTest } = await import("../test-session");
    const { analyzeSentenceAIAction } = await import("../actions");
    const { aiDailyQuota } = await import("../rate-limit");
    vi.stubEnv("AI_API_KEY", "");
    vi.stubEnv("AI_BASE_URL", "");
    const fetchMock = vi.fn(async () => {
      throw new Error("must not call upstream");
    });
    vi.stubGlobal("fetch", fetchMock);
    __setUserForTest(7);
    const res = await analyzeSentenceAIAction("This is a very long and difficult sentence to analyze.");
    expect(res.ok).toBe(false);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(aiDailyQuota.count("user:7")).toBe(0);
  });
});

describe("/api/tts 路由鉴权与限流", () => {
  beforeEach(() => resetRateLimitsForTest());
  afterEach(async () => {
    const { __setUserForTest } = await import("../test-session");
    __setUserForTest(null);
  });

  it("未登录返回 401，不查库不调上游", async () => {
    const { __setUserForTest } = await import("../test-session");
    const { NextRequest } = await import("next/server");
    const { GET } = await import("../../app/api/tts/route");
    __setUserForTest(null);
    const res = await GET(new NextRequest("http://localhost/api/tts?word=hello&accent=us"));
    expect(res.status).toBe(401);
    expect(await res.text()).toBe("unauthorized");
  });

  it("已登录但用户维度超限返回 429 且带 Retry-After", async () => {
    const { __setUserForTest } = await import("../test-session");
    const { NextRequest } = await import("next/server");
    const { GET } = await import("../../app/api/tts/route");
    const { ttsUserLimiter } = await import("../rate-limit");
    __setUserForTest(7);
    for (let i = 0; i < TTS_USER_LIMIT_PER_MINUTE; i++) ttsUserLimiter.tryConsume("user:7");
    const res = await GET(new NextRequest("http://localhost/api/tts?word=hello&accent=us"));
    expect(res.status).toBe(429);
    expect(res.headers.get("Retry-After")).toBeTruthy();
  });

  it("空 word 直接 400 且不消耗用户/IP 配额", async () => {
    const { __setUserForTest } = await import("../test-session");
    const { NextRequest } = await import("next/server");
    const { GET } = await import("../../app/api/tts/route");
    const { ttsIpLimiter, ttsUserLimiter } = await import("../rate-limit");
    __setUserForTest(7);
    const res = await GET(new NextRequest("http://localhost/api/tts?accent=us"));
    expect(res.status).toBe(400);
    // 无任何一次限流器命中记录：配额未被消耗
    expect(ttsUserLimiter.retryAfterMs("user:7")).toBe(0);
    expect(ttsIpLimiter.retryAfterMs("ip:unknown")).toBe(0);
  });

  it("超长 word（65 字符）直接 400 且不消耗配额", async () => {
    const { __setUserForTest } = await import("../test-session");
    const { NextRequest } = await import("next/server");
    const { GET } = await import("../../app/api/tts/route");
    const { ttsUserLimiter } = await import("../rate-limit");
    __setUserForTest(7);
    const res = await GET(new NextRequest(`http://localhost/api/tts?word=${"a".repeat(65)}&accent=us`));
    expect(res.status).toBe(400);
    expect(ttsUserLimiter.retryAfterMs("user:7")).toBe(0);
  });

  it("纯标点 word（归一化后为空）直接 400 且不消耗配额", async () => {
    const { __setUserForTest } = await import("../test-session");
    const { NextRequest } = await import("next/server");
    const { GET } = await import("../../app/api/tts/route");
    const { ttsUserLimiter } = await import("../rate-limit");
    __setUserForTest(7);
    const res = await GET(new NextRequest("http://localhost/api/tts?word=!!!&accent=us"));
    expect(res.status).toBe(400);
    expect(ttsUserLimiter.retryAfterMs("user:7")).toBe(0);
  });
});
