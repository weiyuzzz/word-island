import type { NextRequest } from "next/server";
import { db } from "@/db";
import { wordAudio } from "@/db/schema";
import { and, eq } from "drizzle-orm";
import { normalizeWord } from "@/lib/utils";
import { fetchAndStoreAudio } from "@/server/audio";
import { RateLimitError, UnauthorizedError, checkTtsAccess, clientIpFromHeaders } from "@/server/rate-limit";
import { currentUserId } from "@/server/session";

export const dynamic = "force-dynamic";

/**
 * 单词发音：优先返回数据库里预取的音频（导入时/后台补齐时存储，离线可用）；
 * 未命中时向上游（有道）拉取并回存，上游失败返回 502（客户端回退系统 TTS）。
 *
 * #3 鉴权与限流：
 * - 未登录返回 401：currentUserId() 会查 sessions 表校验 token 有效性与
 *   过期时间，伪造任意 wi_session 值查不到记录即失败；middleware 也已把
 *   /api/tts 移出白名单，先拦一道。
 * - 已登录用户按用户（120/分钟）与出口 IP（300/分钟）限流，超限返回 429
 *   并带 Retry-After；客户端 <audio> 加载失败会走 onerror 回退系统 TTS。
 *   限流前先校验 word 参数：空、超长或归一化后为空的请求直接 400，
 *   不消耗配额。
 * - 同站 Cookie：wi_session 是 SameSite=Lax、HttpOnly、Path=/（见
 *   session.ts createSession）。/api/tts 与页面同源，<audio> 元素的
 *   同源 GET 请求浏览器会自动带上 cookie，无需也不应设置 crossOrigin
 *   （设置后会走 CORS，反而可能被挡）；PWA 同样同源，Service Worker
 *   只缓存图标/清单，不拦截 /api/tts（见 public/sw.js），因此已登录
 *   正常发音不受影响。
 * - 音频响应改用 Cache-Control: private，避免共享缓存把已鉴权内容
 *   提供给未登录请求。
 */
export async function GET(req: NextRequest) {
  let userId: number;
  try {
    userId = await currentUserId();
  } catch {
    return new Response("unauthorized", { status: 401, headers: { "Cache-Control": "no-store" } });
  }
  // #3：先校验 word 参数再做限流——空 word、超长 word、归一化后为空
  // （如纯标点）直接 400，不消耗用户/IP 配额。
  const word = (req.nextUrl.searchParams.get("word") ?? "").trim();
  if (!word) return new Response("missing word", { status: 400 });
  if (word.length > 64) return new Response("word too long", { status: 400 });
  const accent = req.nextUrl.searchParams.get("accent") === "uk" ? "uk" : "us";
  const key = normalizeWord(word);
  if (!key) return new Response("missing word", { status: 400 });
  try {
    checkTtsAccess(userId, clientIpFromHeaders(req.headers));
  } catch (e) {
    if (e instanceof RateLimitError) {
      return new Response("too many requests", {
        status: 429,
        headers: { "Cache-Control": "no-store", "Retry-After": String(e.retryAfterSeconds) },
      });
    }
    if (e instanceof UnauthorizedError) {
      return new Response("unauthorized", { status: 401, headers: { "Cache-Control": "no-store" } });
    }
    throw e;
  }

  // 1) 本地缓存
  const [cached] = await db
    .select({ audio: wordAudio.audio, contentType: wordAudio.contentType })
    .from(wordAudio)
    .where(and(eq(wordAudio.wordKey, key), eq(wordAudio.accent, accent)))
    .limit(1);
  if (cached) {
    return new Response(new Uint8Array(cached.audio), {
      status: 200,
      headers: { "Content-Type": cached.contentType, "Cache-Control": "private, max-age=86400" },
    });
  }

  // 2) 回源并回存（并发请求只会有一个真正写成功，onConflictDoNothing 兜底）
  const ok = await fetchAndStoreAudio(key, accent);
  if (ok) {
    const [row] = await db
      .select({ audio: wordAudio.audio, contentType: wordAudio.contentType })
      .from(wordAudio)
      .where(and(eq(wordAudio.wordKey, key), eq(wordAudio.accent, accent)))
      .limit(1);
    if (row) {
      return new Response(new Uint8Array(row.audio), {
        status: 200,
        headers: { "Content-Type": row.contentType, "Cache-Control": "private, max-age=86400" },
      });
    }
  }

  return new Response("tts upstream unavailable", { status: 502, headers: { "Cache-Control": "no-store" } });
}
