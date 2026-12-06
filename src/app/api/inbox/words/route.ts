import type { NextRequest } from "next/server";
import { z } from "zod";
import { bearerTokenFromHeader, captureInboxWords, findInvalidWords, INBOX_MAX_WORDS_PER_REQUEST } from "@/server/inbox";
import { INBOX_RATE_LIMIT_MESSAGE, RateLimitError } from "@/server/rate-limit";

export const dynamic = "force-dynamic";

const captureSchema = z.object({
  words: z.array(z.string().trim().min(1).max(64)).min(1).max(INBOX_MAX_WORDS_PER_REQUEST),
  device: z.string().trim().max(64).optional(),
});

/**
 * 采集箱写入（Issue #115）：Collect 同步模式调这里。
 * - Authorization: Bearer <应用令牌>，无效/过期/已撤销 → 401；
 * - 单次 1–100 词，超限 400；任一词格式非法 → 400 并列出非法词；
 * - 每用户 60 次/分钟，超限 429（带 Retry-After）；
 * - 不做批量内去重，重复词原样保留两行；返回存入的原形词。
 */
export async function POST(req: NextRequest) {
  const token = bearerTokenFromHeader(req.headers.get("authorization"));
  if (!token) return Response.json({ error: "未提供应用令牌" }, { status: 401 });
  let body: unknown;
  try {
    body = await req.json();
  } catch {
    return Response.json({ error: "请求体不是有效的 JSON" }, { status: 400 });
  }
  const parsed = captureSchema.safeParse(body);
  if (!parsed.success) {
    return Response.json({ error: `参数校验失败：${parsed.error.issues[0].path.join(".")} ${parsed.error.issues[0].message}` }, { status: 400 });
  }
  const invalid = findInvalidWords(parsed.data.words);
  if (invalid.length > 0) {
    return Response.json(
      { error: `以下单词格式无效，仅支持英文字母、连字符与撇号，每行一个单词：${invalid.slice(0, 10).join("、")}${invalid.length > 10 ? " 等" : ""}`, invalidWords: invalid },
      { status: 400 },
    );
  }
  try {
    const res = await captureInboxWords(token, parsed.data.words, parsed.data.device);
    return Response.json({ accepted: res.accepted });
  } catch (e) {
    if (e instanceof RateLimitError) {
      return Response.json({ error: INBOX_RATE_LIMIT_MESSAGE }, { status: 429, headers: { "Retry-After": String(e.retryAfterSeconds) } });
    }
    if (e instanceof Error && e.message.includes("应用令牌无效")) {
      return Response.json({ error: e.message }, { status: 401 });
    }
    if (e instanceof Error && e.message.includes("格式无效")) {
      return Response.json({ error: e.message }, { status: 400 });
    }
    console.error("[api/inbox/words]", e);
    return Response.json({ error: "操作失败，请稍后重试" }, { status: 500 });
  }
}
