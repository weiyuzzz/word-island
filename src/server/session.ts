import { randomBytes, scryptSync, timingSafeEqual } from "node:crypto";
import { cookies, headers } from "next/headers";
import { db } from "@/db";
import { sessions, users } from "@/db/schema";
import { and, eq, gt } from "drizzle-orm";

export const SESSION_COOKIE = "wi_session";
export const ADMIN_GATE_COOKIE = "wi_admin_gate";
const SESSION_DAYS = 30;
const ADMIN_GATE_SECONDS = 12 * 3600;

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

// ---------- 会话 ----------

export interface SessionUser {
  id: number;
  username: string;
  role: string;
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

/** 会话类 Cookie 的公共属性：会话 Cookie 与后台 gate Cookie 共用，避免两处漂移 */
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
  jar.delete(ADMIN_GATE_COOKIE);
}

export async function getSessionUser(): Promise<SessionUser | null> {
  try {
    const jar = await cookies();
    const token = jar.get(SESSION_COOKIE)?.value;
    if (!token) return null;
    const [row] = await db
      .select({ id: users.id, username: users.username, role: users.role })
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

let testUserId: number | null | undefined;

/** 仅供测试：没有 HTTP 请求上下文时固定当前用户 */
export function __setUserForTest(userId: number | null): void {
  testUserId = userId;
}

/** 服务端模块统一从这里取当前用户；未登录抛错（页面组件上层先做重定向） */
export async function currentUserId(): Promise<number> {
  if (testUserId != null) return testUserId;
  const user = await getSessionUser();
  if (!user) throw new Error("未登录，请先登录");
  return user.id;
}

export async function requireAdmin(): Promise<SessionUser> {
  const user = await getSessionUser();
  if (!user || user.role !== "admin") throw new Error("需要管理员权限");
  return user;
}

/** 后台独立验证：普通会话 + 管理员身份 + 后台登录时写入的校验 cookie 三者齐全才放行 */
export async function isAdminGateVerified(): Promise<boolean> {
  const user = await getSessionUser();
  if (!user || user.role !== "admin") return false;
  const jar = await cookies();
  const token = jar.get(SESSION_COOKIE)?.value;
  const gate = jar.get(ADMIN_GATE_COOKIE)?.value;
  return !!token && gate === token;
}

export const ADMIN_GATE_MAX_AGE = ADMIN_GATE_SECONDS;
