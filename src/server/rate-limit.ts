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

/**
 * 登录限流（#9）：连续失败 N 次后锁定一段时间，成功登录后计数清零。
 *
 * - 同一用户名连续失败 LOGIN_MAX_FAILED_ATTEMPTS 次后锁定：窗口内再登录
 *   直接抛限流错误，不查库、不跑 scrypt（锁定期间的试探也不延长锁定，
 *   锁定时长固定为窗口长度）。
 * - 同一出口 IP 连续失败 LOGIN_IP_MAX_FAILED_ATTEMPTS 次后同样锁定：
 *   防止用同一 IP 对多个用户名轮流试密码（撞库/喷洒）；IP 阈值高于
 *   用户阈值，避免 NAT 后多用户共用 IP 时被一人连累。
 * - 只有拿到真实 IP 时才记 IP 维度（拿不到时只按用户名限流），避免
 *   所有无头请求共用 "unknown" 键互相连累。
 * - 锁定 15 分钟是产品默认值，调整只改这里，不动调用方。
 */
export const LOGIN_MAX_FAILED_ATTEMPTS = 5;
export const LOGIN_IP_MAX_FAILED_ATTEMPTS = 20;
export const LOGIN_LOCKOUT_WINDOW_MS = 15 * 60_000;
export const LOGIN_RATE_LIMIT_MESSAGE = "登录失败次数过多，请 15 分钟后再试";

/**
 * 管理员二次确认限流（Issue #161）：与登录限流同阈值（连续失败 5 次后
 * 锁定 15 分钟），但 key 只按管理员 userId 计，不含 IP 维度：
 * - 攻击者已持有管理员会话 token，IP 维度防不住“同一会话换 IP 猜”，
 *   反而会在 NAT 后连累其他管理员/用户；
 * - 同一管理员多会话共享计数，换会话也绕不过锁定。
 * 锁定期间直接抛限流错误，不取密码哈希、不跑 scrypt；锁定期间的试探
 * 不记数、不延长锁定（锁定时长固定为窗口长度）。
 */
export const ADMIN_CONFIRM_MAX_FAILED_ATTEMPTS = LOGIN_MAX_FAILED_ATTEMPTS;
export const ADMIN_CONFIRM_LOCKOUT_WINDOW_MS = LOGIN_LOCKOUT_WINDOW_MS;
export const ADMIN_CONFIRM_RATE_LIMIT_MESSAGE = "二次确认失败次数过多，请 15 分钟后再试";
/**
 * 注册限流（#162）：同一出口 IP 每小时最多注册 REGISTER_IP_MAX_ATTEMPTS 次，
 * 防单 IP 批量建号（每账号一套词库副本 + 会话行，还会放大 TTS 表滥用）。
 * 正常用户一生只注册一次，10 次/小时不影响正常注册；每次注册尝试都计一次
 * （含用户名重复/格式错误），避免用无效请求反复试探烧掉 DB 资源。
 * 无真实 IP 时不限流（与登录 IP 维度同款约定，避免无头请求共用一个键）。
 */
export const REGISTER_IP_MAX_ATTEMPTS = 10;
export const REGISTER_IP_WINDOW_MS = 60 * 60_000;
export const REGISTER_RATE_LIMIT_MESSAGE = "注册过于频繁，请 1 小时后再试";

export const AI_QUOTA_EXCEEDED_MESSAGE = "今日 AI 解析次数已用完，请明天再试";
export const TTS_RATE_LIMIT_MESSAGE = "请求过于频繁，请稍后再试";
/** 采集箱写入（Issue #115）：每用户每分钟上限。Collect 同步是低频操作，正常使用远低于此值。 */
export const INBOX_USER_LIMIT_PER_MINUTE = 60;
export const INBOX_RATE_LIMIT_MESSAGE = "采集请求过于频繁，请稍后再试";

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
  /** 清空单个键的全部记录（成功登录后清零该账号的失败计数）。 */
  resetKey(key: string): void;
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
    resetKey(key) {
      hits.delete(key);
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
/** 采集箱写入限流（Issue #115）：每用户 60 次/分钟滑动窗口。 */
export const inboxUserLimiter = createSlidingWindowLimiter(INBOX_USER_LIMIT_PER_MINUTE, 60_000);
/** 登录失败计数：按用户名（5 次 / 15 分钟）与按 IP（20 次 / 15 分钟）各一个。 */
export const loginUserFailureLimiter = createSlidingWindowLimiter(LOGIN_MAX_FAILED_ATTEMPTS, LOGIN_LOCKOUT_WINDOW_MS);
export const loginIpFailureLimiter = createSlidingWindowLimiter(LOGIN_IP_MAX_FAILED_ATTEMPTS, LOGIN_LOCKOUT_WINDOW_MS);
/** 二次确认失败计数（Issue #161）：按管理员 userId（5 次 / 15 分钟）。 */
export const adminConfirmFailureLimiter = createSlidingWindowLimiter(ADMIN_CONFIRM_MAX_FAILED_ATTEMPTS, ADMIN_CONFIRM_LOCKOUT_WINDOW_MS);
/** 注册计数：按出口 IP（10 次 / 1 小时），见 #162。 */
export const registerIpLimiter = createSlidingWindowLimiter(REGISTER_IP_MAX_ATTEMPTS, REGISTER_IP_WINDOW_MS);

/** 仅供测试：清空全部单例的计数（含登录、二次确认失败计数与注册计数）。 */
export function resetRateLimitsForTest(): void {
  aiDailyQuota.reset();
  ttsUserLimiter.reset();
  ttsIpLimiter.reset();
  inboxUserLimiter.reset();
  loginUserFailureLimiter.reset();
  loginIpFailureLimiter.reset();
  adminConfirmFailureLimiter.reset();
  registerIpLimiter.reset();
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

/** 采集箱写入限流（Issue #115）：每用户 60 次/分钟，超限抛 429。 */
export function checkInboxRateLimit(userId: number, nowMs = Date.now()): void {
  const userKey = `inbox:user:${userId}`;
  if (!inboxUserLimiter.tryConsume(userKey, nowMs)) {
    throw new RateLimitError(INBOX_RATE_LIMIT_MESSAGE, inboxUserLimiter.retryAfterMs(userKey, nowMs));
  }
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

/**
 * 登录限流（#9）：只查不限流、不扣减。用户名与 IP 任一维度触顶即抛
 * RateLimitError（429，Retry-After 为距解锁的秒数）。调用点唯一：
 * src/server/auth.ts 的 loginUser（校验密码之前），锁定期间不查库、
 * 不跑 scrypt，高频试探也不会拖慢主线程。注意：不存在的用户名的
 * 失败同样计数、同样锁定，错误文案与存在用户完全一致，不泄露用户
 * 是否存在（见 PR 正文的用户枚举评估）。
 */
export function checkLoginRateLimit(username: string, ip?: string, nowMs = Date.now()): void {
  const userKey = `login:user:${username.trim()}`;
  if (!loginUserFailureLimiter.allowed(userKey, nowMs)) {
    throw new RateLimitError(LOGIN_RATE_LIMIT_MESSAGE, loginUserFailureLimiter.retryAfterMs(userKey, nowMs));
  }
  if (ip && ip !== "unknown") {
    const ipKey = `login:ip:${ip}`;
    if (!loginIpFailureLimiter.allowed(ipKey, nowMs)) {
      throw new RateLimitError(LOGIN_RATE_LIMIT_MESSAGE, loginIpFailureLimiter.retryAfterMs(ipKey, nowMs));
    }
  }
}

/** 登录失败记一次：用户名维度必记；有真实 IP 时 IP 维度也记一次。 */
export function recordLoginFailure(username: string, ip?: string, nowMs = Date.now()): void {
  loginUserFailureLimiter.tryConsume(`login:user:${username.trim()}`, nowMs);
  if (ip && ip !== "unknown") loginIpFailureLimiter.tryConsume(`login:ip:${ip}`, nowMs);
}

/**
 * 登录成功后清零（Issue #173 N9）：只清该用户名的失败计数，绝不清 IP 维度——
 * 同一 NAT/CGNAT 出口后，任意一人的成功登录都会清掉攻击者在该 IP 上累计的
 * 失败计数，削弱 IP 锁。IP 维度的计数只随时间窗口自然过期。
 * `ip` 参数保留在签名里供调用方原样传递，避免改动调用点；本函数不再使用它。
 */
export function resetLoginFailures(username: string, _ip?: string): void {
  loginUserFailureLimiter.resetKey(`login:user:${username.trim()}`);
}

/**
 * 二次确认限流（Issue #161）：只查不限流、不扣减。同一管理员 15 分钟内
 * 连续失败 5 次后直接抛限流错误（429，Retry-After 为距解锁的秒数），
 * 不取密码哈希、不跑 scrypt。调用点唯一：src/server/session.ts 的
 * confirmAdminPassword（requireAdmin 之后、verifyPassword 之前）。
 */
export function checkAdminConfirmRateLimit(adminId: number, nowMs = Date.now()): void {
  const key = `admin-confirm:user:${adminId}`;
  if (!adminConfirmFailureLimiter.allowed(key, nowMs)) {
    throw new RateLimitError(ADMIN_CONFIRM_RATE_LIMIT_MESSAGE, adminConfirmFailureLimiter.retryAfterMs(key, nowMs));
  }
}

/** 二次确认失败记一次：按管理员 userId 计。 */
export function recordAdminConfirmFailure(adminId: number, nowMs = Date.now()): void {
  adminConfirmFailureLimiter.tryConsume(`admin-confirm:user:${adminId}`, nowMs);
}

/** 二次确认成功后清零：该管理员的失败计数清掉（下次失败从 0 重新计）。 */
export function resetAdminConfirmFailures(adminId: number): void {
  adminConfirmFailureLimiter.resetKey(`admin-confirm:user:${adminId}`);
}

/**
 * 从请求头取客户端 IP（Issue #163 + #162/#163 后续：TRUST_PROXY）。
 *
 * 部署方式决定 IP 头是否可信，部署者用环境变量 TRUST_PROXY 声明：
 * - 直连模式（默认，TRUST_PROXY 未设置或为 false）：Tailscale / 路由器
 *   端口转发等直连部署。客户端自带的 XFF / CF-Connecting-IP /
 *   True-Client-IP / x-real-ip 一律不信任，直接返回 "unknown"，调用方
 *   按既有约定跳过 IP 维度（只按用户名 / 每用户维度限流）。直连时
 *   Next.js Server Actions / Route Handlers 不暴露连接对端 IP，所以
 *   没有更可信的 IP 可取——返回 "unknown" 是唯一不误伤的选项。
 * - 代理模式（TRUST_PROXY=true）：Cloudflare Tunnel / 反向代理在前。
 *   只信任反代追加的值，优先级如下：
 *   1. `CF-Connecting-IP` / `True-Client-IP`：Cloudflare 在边缘改写为
 *      真实客户端 IP，客户端自带的值到不了应用（Cloudflare Tunnel 部署）；
 *   2. `x-forwarded-for` **末项**：反代把直连它的对端 IP 追加到末尾，
 *      只有这一项不是客户端能伪造的；前面的项全部忽略；
 *   3. `x-real-ip`；4. 缺失为 "unknown"（调用方按既有约定跳过 IP 维度）。
 *
 * 旧实现（#163 之前）无条件取 x-forwarded-for 首项——首项是客户端可
 * 任意填写的值，每次换一个伪造首项就能换一个限流桶，IP 维度限流形同
 * 虚设。#163 修为末项优先，但仍假设“头到达应用时至少经过一层追加型
 * 反代”；直连部署下客户端自带的头仍是自选值——本变量关闭了这一残留
 * 口子：直连部署直接忽略所有 IP 头。
 *
 * 绝不在 "unknown" 上 fail-closed：Tailscale / 直连部署正常情况下根本
 * 不带这些头，fail-closed 会拦住全部直连流量（推荐部署方式本身）。
 * 用户名 / 每用户维度限流在两种模式下都照常生效。
 * 部署说明见 docs/deploy-raspberry-pi.md「限流 IP 信任设置」。
 */

/**
 * 部署是否声明了“应用前面有可信反代”（Cloudflare Tunnel / 反向代理）。
 * TRUST_PROXY=true / 1 / yes（大小写不敏感）时为代理模式；未设置或
 * 其它值时为直连模式（默认）。`env` 参数仅供单测注入，生产调用方
 * 不传（默认读 process.env，与 ai.ts / session.ts 的读法一致）。
 */
export function isProxyTrusted(env: Record<string, string | undefined> = process.env): boolean {
  const value = env.TRUST_PROXY?.trim().toLowerCase();
  return value === "true" || value === "1" || value === "yes";
}

/**
 * 注册限流（#162）：同一出口 IP 一小时内注册满 REGISTER_IP_MAX_ATTEMPTS 次
 * 后直接抛 RateLimitError（429，Retry-After 为距解锁的秒数），不建账号、
 * 不跑 seedUserGames。每次调用都扣减一次（成功与否都计），调用点唯一：
 * src/server/auth.ts 的 registerAndLogin（入口处，先于一切 DB 操作）。
 * 无真实 IP（undefined / "unknown"）时不限流——与登录 IP 维度同款约定，
 * 避免所有无头请求共用一个键互相连累。
 */
export function checkRegisterRateLimit(ip?: string, nowMs = Date.now()): void {
  if (!ip || ip === "unknown") return;
  const ipKey = `register:ip:${ip}`;
  if (!registerIpLimiter.tryConsume(ipKey, nowMs)) {
    throw new RateLimitError(REGISTER_RATE_LIMIT_MESSAGE, registerIpLimiter.retryAfterMs(ipKey, nowMs));
  }
}

export function clientIpFromHeaders(headers: Headers, env: Record<string, string | undefined> = process.env): string {
  // 直连模式（默认）：不信任任何客户端自带的 IP 头，直接返回 "unknown"，
  // 调用方跳过 IP 维度。见上方 TRUST_PROXY 说明。
  if (!isProxyTrusted(env)) return "unknown";
  const cloudflareIp =
    headers.get("cf-connecting-ip")?.trim() || headers.get("true-client-ip")?.trim();
  if (cloudflareIp) return cloudflareIp;
  const forwarded = headers.get("x-forwarded-for");
  if (forwarded) {
    const hops = forwarded.split(",").map((h) => h.trim()).filter(Boolean);
    const lastHop = hops[hops.length - 1];
    if (lastHop) return lastHop;
  }
  return headers.get("x-real-ip")?.trim() || "unknown";
}
