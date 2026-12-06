import type { NextRequest } from "next/server";
import { z } from "zod";
import { issueAppToken, revokeOwnAppToken, bearerTokenFromHeader } from "@/server/inbox";
import { clientIpFromHeaders, LOGIN_RATE_LIMIT_MESSAGE, RateLimitError } from "@/server/rate-limit";
import { DEVICE_LIMIT_MESSAGE } from "@/server/inbox";

export const dynamic = "force-dynamic";

const issueSchema = z.object({
  username: z.string().trim().min(1).max(20),
  password: z.string().min(1).max(64),
  deviceName: z.string().trim().min(1).max(64),
  deviceOs: z.string().trim().max(64).optional(),
});

/**
 * 应用令牌签发（Issue #115）：Collect 登录时调这里换 token。
 * - 凭证错 401（与网页登录同一文案，不泄露用户是否存在）；
 * - 满 5 台 403；登录限流 429（带 Retry-After）。
 * 请求体非法返回 400。原始 token 只在本次响应里出现一次，服务端只存哈希。
 */
export async function POST(req: NextRequest) {
  let body: unknown;
  try {
    body = await req.json();
  } catch {
    return Response.json({ error: "请求体不是有效的 JSON" }, { status: 400 });
  }
  const parsed = issueSchema.safeParse(body);
  if (!parsed.success) {
    return Response.json({ error: `参数校验失败：${parsed.error.issues[0].path.join(".")} ${parsed.error.issues[0].message}` }, { status: 400 });
  }
  const ip = clientIpFromHeaders(req.headers);
  try {
    const res = await issueAppToken(
      parsed.data.username,
      parsed.data.password,
      parsed.data.deviceName,
      parsed.data.deviceOs ?? "",
      ip === "unknown" ? undefined : ip,
    );
    return Response.json({ token: res.token, expiresAt: res.expiresAt });
  } catch (e) {
    if (e instanceof RateLimitError) {
      return Response.json({ error: LOGIN_RATE_LIMIT_MESSAGE }, { status: 429, headers: { "Retry-After": String(e.retryAfterSeconds) } });
    }
    if (e instanceof Error && e.message === "用户名或密码错误") {
      return Response.json({ error: "用户名或密码错误" }, { status: 401 });
    }
    if (e instanceof Error && e.message === DEVICE_LIMIT_MESSAGE) {
      return Response.json({ error: DEVICE_LIMIT_MESSAGE }, { status: 403 });
    }
    console.error("[api/auth/app-token]", e);
    return Response.json({ error: "操作失败，请稍后重试" }, { status: 500 });
  }
}

/** 撤销自己的令牌（Collect 退出登录用）：Authorization: Bearer <token> */
export async function DELETE(req: NextRequest) {
  const token = bearerTokenFromHeader(req.headers.get("authorization"));
  if (!token) return Response.json({ error: "未提供应用令牌" }, { status: 401 });
  const ok = await revokeOwnAppToken(token);
  if (!ok) return Response.json({ error: "应用令牌无效或已过期，请重新登录" }, { status: 401 });
  return Response.json({ ok: true });
}
