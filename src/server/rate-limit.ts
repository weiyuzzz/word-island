/**
 * #3 鉴权 + 限流：纯函数 / 内存实现，不依赖数据库与 Redis。
 *
 * 设计要点：
 * - 计数与窗口逻辑抽成可注入的纯结构（createSlidingWindowLimiter /
 *   createDailyQuota），单测可直接传入虚拟 now，不依赖真实时间；
 * - 生产默认用模块级内存单例；多实例部署下内存限流只做单机防护，
 *   不是分布式配额（上线 Redis 后可替换 store，本文件接口不变）。
 * - 限额（常量见下）是产品默认值，调整只改这里，不动调用方。
 */

/** 未登录：调用方据此返回 401。 */
export class UnauthorizedError extends Error {
  readonly status = 401;
  constructor(message = "未登录，请先登录") {
    super(message);
    this.name = "UnauthorizedError";
  }
}

/** 触发限流：调用方据此返回 429，并在响应头写 Retry-After。 */
export class RateLimitError extends Error {
  readonly status = 429;
  /** 建议客户端等待的秒数（向上取整，至少 1 秒）。 */
  readonly retryAfterSeconds: number;
  constructor(message: string, retryAfterMs: number) {
    super(message);
    this.name = "RateLimitError";
    this.retryAfterSeconds = Math.max(1, Math.ceil(retryAfterMs / 1000));
  }
}

/** AI 长难句解析：每用户每日上限（UTC 自然日）。 */
export const AI_DAILY_LIMIT = 50;
/** TTS：每用户每分钟上限。正常学习每分钟点读远低于此值。 */
export const TTS_USER_LIMIT_PER_MINUTE = 120;
/** TTS：每出口 IP 每分钟上限（多用户共用 NAT 时的兜底防刷）。 */
export const TTS_IP_LIMIT_PER_MINUTE = 300;

export const AI_QUOTA_EXCEEDED_MESSAGE = "今日 AI 解析次数已用完，请明天再试";
export const TTS_RATE_LIMIT_MESSAGE = "请求过于频繁，请稍后再试";

/** UTC 自然日的 key，避免时区导致跨日边界判断不一致。 */
export function dayKey(nowMs: number): string {
  return new Date(nowMs).toISOString().slice(0, 10);
}

export interface WindowLimiter {
  /** 键在窗口内是否还有余量（不扣减）。 */
  allowed(key: string, nowMs?: number): boolean;
  /** 尝试扣减一次：有余量返回 true 并扣减，否则返回 false（不扣减）。 */
  tryConsume(key: string, nowMs?: number): boolean;
  /** 距窗口内最早一次记录过期还剩多少毫秒（用于 Retry-After）。 */
  retryAfterMs(key: string, nowMs?: number): number;
  reset(): void;
}

/** 滑动窗口限流器：窗口内超过 limit 次即拒绝，最早的记录滑出后恢复。 */
export function createSlidingWindowLimiter(limit: number, windowMs: number): WindowLimiter {
  const hits = new Map<string, number[]>();
  const prune = (key: string, now: number): number[] => {
    const list = (hits.get(key) ?? []).filter((t) => t > now - windowMs);
    if (list.length === 0) hits.delete(key);
    else hits.set(key, list);
    return list;
  };
  return {
    allowed(key, nowMs = Date.now()) {
      return prune(key, nowMs).length < limit;
    },
    tryConsume(key, nowMs = Date.now()) {
      const list = prune(key, nowMs);
      if (list.length >= limit) return false;
      list.push(nowMs);
      hits.set(key, list);
      return true;
    },
    retryAfterMs(key, nowMs = Date.now()) {
      const list = prune(key, nowMs);
      if (list.length === 0) return 0;
      return Math.max(0, list[0]! + windowMs - nowMs);
    },
    reset() {
      hits.clear();
    },
  };
}

export interface DailyQuota {
  /** 当日已用次数（不扣减）。 */
  count(key: string, nowMs?: number): number;
  /** 尝试扣减一次：当日未超限返回 true 并扣减，否则返回 false。 */
  tryConsume(key: string, nowMs?: number): boolean;
  /** 返还一次：把当日已用次数减 1（不低于 0），用于上游失败时不消耗配额。 */
  refund(key: string, nowMs?: number): void;
  reset(): void;
}

/** 每键每日配额：按 UTC 自然日切分，跨日自动清零。 */
export function createDailyQuota(limit: number): DailyQuota {
  const usage = new Map<string, { day: string; count: number }>();
  return {
    count(key, nowMs = Date.now()) {
      const entry = usage.get(key);
      return entry && entry.day === dayKey(nowMs) ? entry.count : 0;
    },
    tryConsume(key, nowMs = Date.now()) {
      const day = dayKey(nowMs);
      const entry = usage.get(key);
      const count = entry && entry.day === day ? entry.count : 0;
      if (count >= limit) return false;
      usage.set(key, { day, count: count + 1 });
      return true;
    },
    refund(key, nowMs = Date.now()) {
      const day = dayKey(nowMs);
      const entry = usage.get(key);
      if (!entry || entry.day !== day || entry.count <= 0) return;
      usage.set(key, { day, count: entry.count - 1 });
    },
    reset() {
      usage.clear();
    },
  };
}

// ---------- 模块级内存单例（生产默认） ----------

export const aiDailyQuota = createDailyQuota(AI_DAILY_LIMIT);
export const ttsUserLimiter = createSlidingWindowLimiter(TTS_USER_LIMIT_PER_MINUTE, 60_000);
export const ttsIpLimiter = createSlidingWindowLimiter(TTS_IP_LIMIT_PER_MINUTE, 60_000);

/** 仅供测试：清空三个单例的计数。 */
export function resetRateLimitsForTest(): void {
  aiDailyQuota.reset();
  ttsUserLimiter.reset();
  ttsIpLimiter.reset();
}

/** 距下一个 UTC 午夜还剩多少毫秒（每日配额的真实重置点）。 */
export function msUntilUtcMidnight(nowMs: number): number {
  const d = new Date(nowMs);
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() + 1) - nowMs;
}

/**
 * AI 入口配额：未超限则扣减一次并返回当日已用次数；超限抛 RateLimitError，
 * Retry-After 为距 UTC 午夜的剩余时间（配额按 UTC 自然日重置）。
 * 调用点唯一：src/server/reading.ts 的 analyzeSentenceAction（Server Action
 * 包装层只做参数校验，不再重复扣减，避免一次解析计两次）。
 * 注意：调用方须在上游调用失败时调 refundAiDailyQuota 返还本次扣减，
 * 否则失败的解析也会白白消耗一次配额。
 */
export function checkAiDailyQuota(userId: number, nowMs = Date.now()): number {
  if (!aiDailyQuota.tryConsume(`user:${userId}`, nowMs)) {
    throw new RateLimitError(AI_QUOTA_EXCEEDED_MESSAGE, msUntilUtcMidnight(nowMs));
  }
  return aiDailyQuota.count(`user:${userId}`, nowMs);
}

/** 返还一次 AI 每日配额（上游调用失败时调用；当日无扣减记录时无操作）。 */
export function refundAiDailyQuota(userId: number, nowMs = Date.now()): void {
  aiDailyQuota.refund(`user:${userId}`, nowMs);
}

/**
 * TTS 限流：用户维度和 IP 维度都要通过才放行；任一超限都不扣减。
 * userId 为 null 表示未登录，调用方应先返回 401，不走到这里。
 */
export function checkTtsRateLimit(userId: number, ip: string, nowMs = Date.now()): void {
  const userKey = `user:${userId}`;
  const ipKey = `ip:${ip || "unknown"}`;
  const userOk = ttsUserLimiter.allowed(userKey, nowMs);
  const ipOk = ttsIpLimiter.allowed(ipKey, nowMs);
  if (!userOk) {
    throw new RateLimitError(TTS_RATE_LIMIT_MESSAGE, ttsUserLimiter.retryAfterMs(userKey, nowMs));
  }
  if (!ipOk) {
    throw new RateLimitError(TTS_RATE_LIMIT_MESSAGE, ttsIpLimiter.retryAfterMs(ipKey, nowMs));
  }
  ttsUserLimiter.tryConsume(userKey, nowMs);
  ttsIpLimiter.tryConsume(ipKey, nowMs);
}

/** TTS 路由入口判定（可单测）：未登录抛 401，超限抛 429。 */
export function checkTtsAccess(userId: number | null, ip: string, nowMs = Date.now()): void {
  if (userId == null) throw new UnauthorizedError();
  checkTtsRateLimit(userId, ip, nowMs);
}

/** 从请求头取客户端 IP：取 x-forwarded-for 第一项，缺失时回退 x-real-ip。 */
export function clientIpFromHeaders(headers: Headers): string {
  const forwarded = headers.get("x-forwarded-for");
  if (forwarded) return forwarded.split(",")[0]!.trim();
  return headers.get("x-real-ip")?.trim() || "unknown";
}

// CI GATE TEST — DELIBERATE TYPE ERROR, DO NOT MERGE.
// 故意写错类型，验证 CI 门禁能拦下坏 PR；验证完立即关闭本 PR 并删分支。
export const __ciGateDeliberateFail: number = "this-string-is-not-a-number";
