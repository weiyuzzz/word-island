import { beforeEach, describe, expect, it } from "vitest";
import {
  LOGIN_IP_MAX_FAILED_ATTEMPTS,
  LOGIN_MAX_FAILED_ATTEMPTS,
  RateLimitError,
  checkLoginRateLimit,
  checkRegisterRateLimit,
  clientIpFromHeaders,
  isProxyTrusted,
  recordLoginFailure,
  resetRateLimitsForTest,
} from "../rate-limit";

/**
 * #162/#163 后续：部署声明的代理信任设置 TRUST_PROXY。
 *
 * - 直连模式（默认，TRUST_PROXY 未设置/false）：忽略客户端自带的所有
 *   IP 头（XFF / CF-Connecting-IP / True-Client-IP / x-real-ip），一律
 *   返回 "unknown"，调用方跳过 IP 维度——Tailscale / 直连部署正常情况
 *   下本来就没有这些头；伪造头再也进不了限流键。
 * - 代理模式（TRUST_PROXY=true）：信任反代追加的头，保持 #163 的行为
 *   （CF-Connecting-IP 优先，其次 XFF 末项，再回退 x-real-ip）。
 * - 两种模式下 "unknown" 都跳过 IP 维度，永不 fail-closed（fail-closed
 *   会拦住全部 Tailscale / 直连流量）；用户名 / 每用户维度照常生效。
 *
 * 环境变量的控制方式：优先用 clientIpFromHeaders 的第二个参数注入
 * env（不碰全局 process.env）；测默认参数读 process.env 的用例用
 * try/finally 恢复，绝不留下全局污染。
 */

const directEnv = { TRUST_PROXY: undefined };
const proxyEnv = { TRUST_PROXY: "true" };

function forgedHeaders(): Headers {
  return new Headers({
    "cf-connecting-ip": "198.51.100.7",
    "true-client-ip": "198.51.100.8",
    "x-forwarded-for": "1.2.3.4, 203.0.113.9",
    "x-real-ip": "203.0.113.6",
  });
}

/** 在恢复保证下临时改 process.env.TRUST_PROXY，跑一次回调。 */
function withTrustProxy(value: string | undefined, fn: () => void): void {
  const prev = process.env.TRUST_PROXY;
  try {
    if (value === undefined) delete process.env.TRUST_PROXY;
    else process.env.TRUST_PROXY = value;
    fn();
  } finally {
    if (prev === undefined) delete process.env.TRUST_PROXY;
    else process.env.TRUST_PROXY = prev;
  }
}

describe("isProxyTrusted 解析 TRUST_PROXY", () => {
  it("true / 1 / yes（大小写、空白不敏感）为代理模式", () => {
    expect(isProxyTrusted({ TRUST_PROXY: "true" })).toBe(true);
    expect(isProxyTrusted({ TRUST_PROXY: "TRUE" })).toBe(true);
    expect(isProxyTrusted({ TRUST_PROXY: "  true  " })).toBe(true);
    expect(isProxyTrusted({ TRUST_PROXY: "1" })).toBe(true);
    expect(isProxyTrusted({ TRUST_PROXY: "yes" })).toBe(true);
    expect(isProxyTrusted({ TRUST_PROXY: "Yes" })).toBe(true);
  });

  it("未设置 / false / 0 / no / 空串 / 其它值为直连模式（默认）", () => {
    expect(isProxyTrusted({})).toBe(false);
    expect(isProxyTrusted({ TRUST_PROXY: undefined })).toBe(false);
    expect(isProxyTrusted({ TRUST_PROXY: "false" })).toBe(false);
    expect(isProxyTrusted({ TRUST_PROXY: "FALSE" })).toBe(false);
    expect(isProxyTrusted({ TRUST_PROXY: "0" })).toBe(false);
    expect(isProxyTrusted({ TRUST_PROXY: "no" })).toBe(false);
    expect(isProxyTrusted({ TRUST_PROXY: "" })).toBe(false);
    expect(isProxyTrusted({ TRUST_PROXY: "on" })).toBe(false);
  });
});

describe("直连模式（默认）：忽略所有 IP 头", () => {
  it("伪造 XFF / CF-Connecting-IP / True-Client-IP / x-real-ip 一律返回 unknown", () => {
    expect(clientIpFromHeaders(forgedHeaders(), directEnv)).toBe("unknown");
    expect(
      clientIpFromHeaders(new Headers({ "x-forwarded-for": "1.2.3.4, 203.0.113.9" }), directEnv),
    ).toBe("unknown");
    expect(
      clientIpFromHeaders(new Headers({ "cf-connecting-ip": "198.51.100.7" }), directEnv),
    ).toBe("unknown");
    expect(
      clientIpFromHeaders(new Headers({ "true-client-ip": "198.51.100.8" }), directEnv),
    ).toBe("unknown");
    expect(clientIpFromHeaders(new Headers({ "x-real-ip": "203.0.113.6" }), directEnv)).toBe(
      "unknown",
    );
    expect(clientIpFromHeaders(new Headers(), directEnv)).toBe("unknown");
  });

  it("默认参数读 process.env：未设置 / false 时同样忽略伪造头（恢复保证）", () => {
    const before = process.env.TRUST_PROXY;
    withTrustProxy(undefined, () => {
      expect(clientIpFromHeaders(forgedHeaders())).toBe("unknown");
    });
    withTrustProxy("false", () => {
      expect(clientIpFromHeaders(forgedHeaders())).toBe("unknown");
    });
    // 用例结束后 process.env 恢复原值，不污染其它测试。
    expect(process.env.TRUST_PROXY).toBe(before);
  });
});

describe("代理模式：保持 #163 行为", () => {
  it("伪造 XFF 首项被忽略，取末项；CF-Connecting-IP 优先", () => {
    expect(clientIpFromHeaders(forgedHeaders(), proxyEnv)).toBe("198.51.100.7");
    expect(
      clientIpFromHeaders(new Headers({ "x-forwarded-for": "1.2.3.4, 203.0.113.9" }), proxyEnv),
    ).toBe("203.0.113.9");
    expect(
      clientIpFromHeaders(
        new Headers({
          "true-client-ip": "198.51.100.8",
          "x-forwarded-for": "1.2.3.4, 203.0.113.9",
        }),
        proxyEnv,
      ),
    ).toBe("198.51.100.8");
    expect(clientIpFromHeaders(new Headers({ "x-real-ip": "203.0.113.6" }), proxyEnv)).toBe(
      "203.0.113.6",
    );
    expect(clientIpFromHeaders(new Headers(), proxyEnv)).toBe("unknown");
  });
});

describe("两种模式下 unknown 都跳过 IP 维度，永不 fail-closed", () => {
  beforeEach(() => resetRateLimitsForTest());

  it("直连模式：同一出口 IP 轮换伪造首项登录失败 20 次后，第 21 次不触发 IP 维度 429", () => {
    const t = 1_000_000;
    for (let i = 0; i < LOGIN_IP_MAX_FAILED_ATTEMPTS; i++) {
      const ip = clientIpFromHeaders(
        new Headers({ "x-forwarded-for": `1.2.3.${i + 1}, 203.0.113.9` }),
        directEnv,
      );
      expect(ip).toBe("unknown");
      recordLoginFailure(`victim${i}`, ip, t);
    }
    const ip21 = clientIpFromHeaders(
      new Headers({ "x-forwarded-for": "8.8.8.8, 203.0.113.9" }),
      directEnv,
    );
    expect(ip21).toBe("unknown");
    // IP 维度被跳过（unknown 不计数），第 21 次不抛限流错误。
    expect(() => checkLoginRateLimit("victim20", ip21, t)).not.toThrow();
  });

  it("代理模式：同一出口 IP 轮换伪造首项登录失败 20 次后，第 21 次触发 IP 维度 429", () => {
    const t = 1_000_000;
    for (let i = 0; i < LOGIN_IP_MAX_FAILED_ATTEMPTS; i++) {
      const ip = clientIpFromHeaders(
        new Headers({ "x-forwarded-for": `1.2.3.${i + 1}, 203.0.113.9` }),
        proxyEnv,
      );
      expect(ip).toBe("203.0.113.9");
      recordLoginFailure(`victim${i}`, ip, t);
    }
    const ip21 = clientIpFromHeaders(
      new Headers({ "x-forwarded-for": "8.8.8.8, 203.0.113.9" }),
      proxyEnv,
    );
    expect(ip21).toBe("203.0.113.9");
    expect(() => checkLoginRateLimit("victim20", ip21, t)).toThrow(RateLimitError);
  });

  it("直连模式下用户名维度照常生效：同一用户名失败 5 次后锁定", () => {
    const t = 1_000_000;
    for (let i = 0; i < LOGIN_MAX_FAILED_ATTEMPTS; i++) {
      recordLoginFailure("alice", "unknown", t);
    }
    expect(() => checkLoginRateLimit("alice", "unknown", t)).toThrow(RateLimitError);
  });

  it("注册限流：unknown 时不限流（两种模式同款约定）", () => {
    const t = 1_000_000;
    for (let i = 0; i < 11; i++) {
      expect(() => checkRegisterRateLimit("unknown", t)).not.toThrow();
      expect(() => checkRegisterRateLimit(undefined, t)).not.toThrow();
    }
  });
});
