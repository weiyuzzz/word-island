import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  LOGIN_IP_MAX_FAILED_ATTEMPTS,
  RateLimitError,
  checkLoginRateLimit,
  clientIpFromHeaders,
  recordLoginFailure,
  resetRateLimitsForTest,
} from "../rate-limit";

/**
 * Issue #163：clientIpFromHeaders 无条件信任 XFF 首项，伪造首项可绕过
 * IP 维度限流。修后：只信任反代追加的值——CF-Connecting-IP 优先，其次
 * XFF 末项（反代追加的最后一跳），再回退 x-real-ip，缺失为 "unknown"。
 *
 * 本文件测的是代理模式（TRUST_PROXY=true）：下面的用例都声明部署在
 * 反代后面。直连模式（默认，忽略所有 IP 头）见
 * ip-trust-env-162-163.test.ts。
 */

// 本文件全部用例在代理模式下跑：每个用例前声明反代，用例后恢复环境变量。
beforeEach(() => {
  vi.stubEnv("TRUST_PROXY", "true");
});
afterEach(() => {
  vi.unstubAllEnvs();
});

function headersFromIpChain(forgedFirst: string, realLast: string): Headers {
  return new Headers({ "x-forwarded-for": `${forgedFirst}, ${realLast}` });
}

describe("clientIpFromHeaders 只信任反代追加的 IP（#163）", () => {
  it("伪造 XFF 首项不影响限流键：取末项", () => {
    expect(clientIpFromHeaders(headersFromIpChain("1.2.3.1", "203.0.113.9"))).toBe("203.0.113.9");
    expect(clientIpFromHeaders(headersFromIpChain("9.9.9.9", "203.0.113.9"))).toBe("203.0.113.9");
  });

  it("正常反代链路：多跳 XFF 取最后一跳（真实客户端 IP）", () => {
    const h = new Headers({ "x-forwarded-for": "203.0.113.1, 198.51.100.2, 192.0.2.3" });
    expect(clientIpFromHeaders(h)).toBe("192.0.2.3");
  });

  it("单项 XFF（反代只追加了一项）仍取该项", () => {
    expect(clientIpFromHeaders(new Headers({ "x-forwarded-for": "203.0.113.5" }))).toBe("203.0.113.5");
  });

  it("CF-Connecting-IP 优先于 XFF（Cloudflare Tunnel）", () => {
    const h = new Headers({
      "cf-connecting-ip": "198.51.100.7",
      "x-forwarded-for": "1.2.3.4, 203.0.113.9",
    });
    expect(clientIpFromHeaders(h)).toBe("198.51.100.7");
  });

  it("无 CF-Connecting-IP 时 True-Client-IP 次之", () => {
    const h = new Headers({
      "true-client-ip": "198.51.100.8",
      "x-forwarded-for": "1.2.3.4, 203.0.113.9",
    });
    expect(clientIpFromHeaders(h)).toBe("198.51.100.8");
  });

  it("XFF 末尾空项被跳过", () => {
    const h = new Headers({ "x-forwarded-for": "1.2.3.4, 203.0.113.9, " });
    expect(clientIpFromHeaders(h)).toBe("203.0.113.9");
  });

  it("无 XFF/CF 头时回退 x-real-ip，缺失为 unknown", () => {
    expect(clientIpFromHeaders(new Headers({ "x-real-ip": "203.0.113.6" }))).toBe("203.0.113.6");
    expect(clientIpFromHeaders(new Headers())).toBe("unknown");
  });
});

describe("伪造 XFF 首项不再绕过登录 IP 限流（#163 行为复现）", () => {
  beforeEach(() => resetRateLimitsForTest());

  it("同一出口 IP 轮换伪造首项登录失败 20 次后，第 21 次触发 IP 维度 429", () => {
    const t = 1_000_000;
    const realIp = "203.0.113.9";
    // 攻击者每次换一个伪造首项、换一个用户名（用户名维度不触顶），
    // 真实出口 IP 不变：反代追加的末项始终是 realIp。
    for (let i = 0; i < LOGIN_IP_MAX_FAILED_ATTEMPTS; i++) {
      const ip = clientIpFromHeaders(headersFromIpChain(`1.2.3.${i + 1}`, realIp));
      expect(ip).toBe(realIp);
      recordLoginFailure(`victim${i}`, ip, t);
    }
    // 第 21 次：换一个全新的伪造首项与用户名，IP 维度仍应拦截。
    const ip21 = clientIpFromHeaders(headersFromIpChain("8.8.8.8", realIp));
    expect(ip21).toBe(realIp);
    expect(() => checkLoginRateLimit("victim20", ip21, t)).toThrow(RateLimitError);
  });

  it("换真实出口 IP（末项不同）不受影响", () => {
    const t = 1_000_000;
    for (let i = 0; i < LOGIN_IP_MAX_FAILED_ATTEMPTS; i++) {
      recordLoginFailure(`victim${i}`, clientIpFromHeaders(headersFromIpChain(`1.2.3.${i + 1}`, "203.0.113.9")), t);
    }
    const otherIp = clientIpFromHeaders(headersFromIpChain("1.2.3.99", "198.51.100.1"));
    expect(otherIp).toBe("198.51.100.1");
    expect(() => checkLoginRateLimit("someone-else", otherIp, t)).not.toThrow();
  });
});
