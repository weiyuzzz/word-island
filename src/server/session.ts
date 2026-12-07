import { randomBytes, scryptSync, timingSafeEqual } from "node:crypto";
import { cookies, headers } from "next/headers";
import { db } from "@/db";
import { sessions, users } from "@/db/schema";
import { and, eq, gt } from "drizzle-orm";
import { checkAdminConfirmRateLimit, recordAdminConfirmFailure, resetAdminConfirmFailures } from "./rate-limit";

export const SESSION_COOKIE = "wi_session";
/** 历史遗留 cookie 名：旧版 gate 直接把该 cookie 设为会话 token（Issue #10），
 *  客户端可自行伪造。验证已改为服务端标志，该 cookie 不再写入、不再读取，
 *  仅在登出时清理老客户端残留。 */
export const LEGACY_ADMIN_GATE_COOKIE = "wi_admin_gate";
const SESSION_DAYS = 30;
/** 管理员二次验证有效期（Issue #10）：密码二次确认后 30 分钟内有效，过期重验 */
export const ADMIN_GATE_MINUTES = 30;
const ADMIN_GATE_TTL_MS = ADMIN_GATE_MINUTES * 60 * 1000;

// ---------- 密码 ----------

export function hashPassword(password: string): string {
  const salt = randomBytes(16).toString("hex");
  const hash = scryptSync(password, salt, 64).toString("hex");
  return `${salt}:${hash}`;
}

export function verifyPassword(password: string, stored: string): boolean {
  const [salt, hash] = stored.split(":");
  if (!salt || !hash) return false;
  const candidate = scryptSync(password, salt, 64);
  const expected = Buffer.from(hash, "hex");
  return candidate.length === expected.length && timingSafeEqual(candidate, expected);
}

/**
 * Issue #146：不存在的用户的 dummy 校验。
 * 固定假盐（16 字节 → 32 位 hex）+ 假哈希（64 字节 → 128 位 hex），与真实
 * 密码哈希同一格式、同一 scrypt 参数（默认 N=16384, r=8, p=1，输出 64 字节），
 * 因此跑一次 verifyPassword 的工作量与真实校验完全相同。
 * 结果实际上恒为 false（仅当 scrypt 输出恰好全零时才可能为 true，概率约
 * 2^-512，可忽略）；调用方不取返回值，只取其耗时。
 * 切勿把该常量存入数据库、切勿用作任何真实校验——它只是用来消耗时间的。
 */
const DUMMY_PASSWORD_HASH = `${"0".repeat(32)}:${"0".repeat(128)}`;

/**
 * 对不存在的用户跑一次与真实校验同等工作量的 dummy scrypt，使登录耗时
 * 不泄露用户名是否存在。无返回值；调用方应在调用后按“用户名或密码
 * 错误”处理，与存在用户走同一分支。
 */
export function runDummyPasswordCheck(password: string): void {
  verifyPassword(password, DUMMY_PASSWORD_HASH);
}

// ---------- 会话 ----------

export interface SessionUser {
  id: number;
  username: string;
  role: string;
  /** Issue #22：管理员创建的账号首次登录后须先改密 */
  mustChangePassword: boolean;
}

export async function createSession(userId: number): Promise<void> {
  const token = randomBytes(32).toString("hex");
  const expiresAt = new Date(Date.now() + SESSION_DAYS * 24 * 3600 * 1000);
  await db.insert(sessions).values({ token, userId, expiresAt });
  const jar = await cookies();
  jar.set(SESSION_COOKIE, token, await sessionCookieOptions(SESSION_DAYS * 24 * 3600));
}

/**
 * Cookie 是否带 secure 标志（#8）：
 * - 有请求上下文时按实际协议决定：反代传来的 x-forwarded-proto=https 才加 secure。
 *   生产 HTTPS（Cloudflare Tunnel 等 TLS 终止）→ secure；明文 HTTP → 明确豁免。
 * - 明文 HTTP 必须豁免：本地开发是 http://localhost，树莓派部署文档推荐的
 *   Tailscale 访问也是 http://100.x.x.x:3000；secure cookie 在明文 HTTP 下浏览器
 *   根本不会存，加了就登录不上。
 * - 区分“无请求上下文”与“有请求上下文但头缺失”：只有 headers() 抛错（真正无
 *   请求上下文，如测试/脚本）时才兜底用 NODE_ENV；headers() 成功但头缺失说明
 *   是直连请求、即明文 HTTP，必须返回 false——不能用 NODE_ENV=production
 *   兜底，否则 Tailscale 直连部署（NODE_ENV=production、无反代头）会误加 secure。
 */
export async function shouldUseSecureCookies(): Promise<boolean> {
  let proto: string | undefined;
  try {
    proto = (await headers())
      .get("x-forwarded-proto")
      ?.split(",")[0]
      ?.trim()
      .toLowerCase();
  } catch {
    // 真正无请求上下文，兜底用 NODE_ENV：production 视为 HTTPS 部署。
    return process.env.NODE_ENV === "production";
  }
  // 有请求上下文但头缺失 = 直连明文 HTTP → 不带 secure。
  if (!proto) return false;
  return proto === "https";
}

/** 会话类 Cookie 的公共属性（#8）：secure 标志按实际请求协议判定 */
export async function sessionCookieOptions(maxAgeSeconds: number): Promise<{
  httpOnly: boolean;
  sameSite: "lax";
  path: string;
  maxAge: number;
  secure: boolean;
}> {
  return {
    httpOnly: true,
    sameSite: "lax",
    path: "/",
    maxAge: maxAgeSeconds,
    secure: await shouldUseSecureCookies(),
  };
}

export async function destroySession(): Promise<void> {
  const jar = await cookies();
  const token = jar.get(SESSION_COOKIE)?.value;
  if (token) await db.delete(sessions).where(eq(sessions.token, token));
  jar.delete(SESSION_COOKIE);
  // 会话行已删，服务端二次验证标志随之失效；顺带清理老客户端的遗留 gate cookie
  jar.delete(LEGACY_ADMIN_GATE_COOKIE);
}

/** 当前会话 token：测试环境没有 HTTP 请求上下文时可用测试注入（见 test-session.ts） */
async function currentSessionToken(): Promise<string | null> {
  const testToken = getTestSessionToken();
  if (testToken != null) return testToken;
  try {
    const jar = await cookies();
    return jar.get(SESSION_COOKIE)?.value ?? null;
  } catch {
    // 无请求上下文（如测试环境）时视为无会话
    return null;
  }
}

export async function getSessionUser(): Promise<SessionUser | null> {
  try {
    const token = await currentSessionToken();
    if (!token) return null;
    const [row] = await db
      .select({ id: users.id, username: users.username, role: users.role, mustChangePassword: users.mustChangePassword })
      .from(sessions)
      .innerJoin(users, eq(users.id, sessions.userId))
      .where(and(eq(sessions.token, token), gt(sessions.expiresAt, new Date())))
      .limit(1);
    return row ?? null;
  } catch {
    // 无请求上下文（如测试环境）时视为未登录
    return null;
  }
}

// ---------- 当前用户 ----------
//
// Issue #30：测试注入状态存在 globalThis 上，由仅测试导入的 test-session.ts
// 写入；本模块只读下面两个键，绝不导入 test-session.ts，因此生产构建产物
// 中不含测试后门标识。非测试环境（NODE_ENV !== "test"）
// 一律视作未注入。

const TEST_USER_ID_KEY = "__wiTestUserId";
const TEST_SESSION_TOKEN_KEY = "__wiTestSessionToken";

function getTestUserId(): number | null | undefined {
  if (process.env.NODE_ENV !== "test") return undefined;
  return (globalThis as Record<string, unknown>)[TEST_USER_ID_KEY] as number | null | undefined;
}

function getTestSessionToken(): string | null | undefined {
  if (process.env.NODE_ENV !== "test") return undefined;
  return (globalThis as Record<string, unknown>)[TEST_SESSION_TOKEN_KEY] as string | null | undefined;
}

/**
 * 服务端模块统一从这里取当前用户；未登录抛错（页面组件上层先做重定向）。
 * Issue #22：带 mustChangePassword 标志的用户，在改密前调任何关键操作都
 * 会在这里被拦（“请先修改初始密码”）；只有改密接口本身用
 * allowPendingPasswordChange: true 绕过——改密要靠它认出当前用户。
 * 登出与改密页渲染不走这里，不受影响。
 */
export async function currentUserId(opts: { allowPendingPasswordChange?: boolean } = {}): Promise<number> {
  const testUserId = getTestUserId();
  if (testUserId != null) {
    if (!opts.allowPendingPasswordChange) {
      const [row] = await db
        .select({ mustChangePassword: users.mustChangePassword })
        .from(users)
        .where(eq(users.id, testUserId))
        .limit(1);
      if (row?.mustChangePassword) throw new Error("请先修改初始密码");
    }
    return testUserId;
  }
  const user = await getSessionUser();
  if (!user) throw new Error("未登录，请先登录");
  if (!opts.allowPendingPasswordChange && user.mustChangePassword) throw new Error("请先修改初始密码");
  return user.id;
}

export async function requireAdmin(): Promise<SessionUser> {
  const user = await getSessionUser();
  if (!user || user.role !== "admin") throw new Error("需要管理员权限");
  return user;
}

// ---------- 管理员二次验证（Issue #10） ----------
//
// 旧版 gate 形同虚设：`wi_admin_gate` cookie 与会话 token 设为同一值，两者
// 都是客户端 Cookie，拿到 admin 会话 token 即可自行伪造 gate 通过。
// 新版：验证状态只存在服务端 —— 会话行的 `admin_verified_until` 字段，
// 由管理员密码二次确认后写入，有效期 30 分钟。客户端 cookie 里只有随机
// 会话 token，验证标志本身不在客户端出现，因此无法伪造；登出删除会话行
// 即失效，过期后需重新输入密码验证。
// 管理操作仍以 requireAdmin（查 DB 的 role 字段）为准，二次验证只做前置门禁。

/** 纯服务端校验：该会话是否属于管理员且二次验证标志仍在有效期内 */
export async function isSessionAdminGateVerified(token: string): Promise<boolean> {
  const [row] = await db
    .select({ role: users.role, verifiedUntil: sessions.adminVerifiedUntil })
    .from(sessions)
    .innerJoin(users, eq(users.id, sessions.userId))
    .where(and(eq(sessions.token, token), gt(sessions.expiresAt, new Date())))
    .limit(1);
  if (!row || row.role !== "admin" || !row.verifiedUntil) return false;
  return row.verifiedUntil.getTime() > Date.now();
}

/** 当前会话（cookie / 测试注入的 token）是否通过二次验证 */
export async function isAdminGateVerified(): Promise<boolean> {
  const token = await currentSessionToken();
  if (!token) return false;
  return isSessionAdminGateVerified(token);
}

/**
 * 把当前会话标记为已通过二次验证（有效期 ADMIN_GATE_MINUTES 分钟）。
 * 调用方必须先完成管理员密码校验（登录或二次确认）；只给管理员会话打标，
 * 非管理员会话直接抛错。
 */
export async function markSessionAdminVerified(token: string): Promise<void> {
  const [row] = await db
    .select({ role: users.role })
    .from(sessions)
    .innerJoin(users, eq(users.id, sessions.userId))
    .where(and(eq(sessions.token, token), gt(sessions.expiresAt, new Date())))
    .limit(1);
  if (!row || row.role !== "admin") throw new Error("需要管理员权限");
  await db
    .update(sessions)
    .set({ adminVerifiedUntil: new Date(Date.now() + ADMIN_GATE_TTL_MS) })
    .where(eq(sessions.token, token));
}

/**
 * 管理员密码二次确认：校验当前登录管理员本人的密码，通过后把当前会话
 * 标记为已验证（30 分钟有效）。密码错误不透露账号是否存在，只报密码不对。
 * Issue #161：先查限流再验密码——锁定期间直接抛 429，不取密码哈希、
 * 不跑 scrypt；失败记一次，成功清零（与登录限流 #9 同一模式）。
 */
export async function confirmAdminPassword(password: string): Promise<SessionUser> {
  const admin = await requireAdmin();
  checkAdminConfirmRateLimit(admin.id);
  const [row] = await db.select({ passwordHash: users.passwordHash }).from(users).where(eq(users.id, admin.id)).limit(1);
  if (!row || !verifyPassword(password, row.passwordHash)) {
    recordAdminConfirmFailure(admin.id);
    throw new Error("密码不正确，请重新输入");
  }
  resetAdminConfirmFailures(admin.id);
  const token = await currentSessionToken();
  if (!token) throw new Error("登录状态异常，请重试");
  await markSessionAdminVerified(token);
  return admin;
}

/** 管理操作前置门禁：requireAdmin + 二次验证标志，二者缺一不可 */
export async function requireAdminGate(): Promise<SessionUser> {
  const admin = await requireAdmin();
  if (!(await isAdminGateVerified())) throw new Error("需要二次验证，请重新输入管理员密码");
  return admin;
}
