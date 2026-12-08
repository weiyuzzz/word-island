import type { NextRequest } from "next/server";
import { z } from "zod";
import { saveBookProgress } from "@/server/books";
import { saveProgress } from "@/server/reading";
import { currentUserId } from "@/server/session";

export const dynamic = "force-dynamic";

/**
 * 阅读进度卸载上报（#169 B-11）：供 reader-view 卸载时 navigator.sendBeacon 调用。
 *
 * 为什么需要这个路由：Next.js Server Action（saveReadingProgressAction /
 * saveBookProgressAction）走 RSC multipart 协议，sendBeacon 发不出；
 * 卸载时用普通 fetch 又可能被浏览器丢弃（硬关闭最多丢约 15 秒）。
 * Beacon 同源 POST + 同站 cookie 鉴权，服务端与 Action 共用同一
 * saveProgress/saveBookProgress（单次钳制 30 秒，见 reading.ts/books.ts）。
 *
 * 安全：
 * - middleware 已要求 wi_session cookie（未登录跳 /login），路由内再用
 *   currentUserId() 查库校验 token，伪造 cookie 过不去；
 * - Origin 校验：Beacon 会带 Origin，跨站 POST 直接 403；
 * - addSeconds 上限 43200（与 saveProgress 的日上限同口径），分片后单次仍 ≤30 秒。
 */
const bodySchema = z.union([
  z.object({
    kind: z.literal("article"),
    deliveryId: z.number().int().positive(),
    paragraphIndex: z.number().int().min(0).max(500),
    addSeconds: z.number().int().min(0).max(43200),
  }),
  z.object({
    kind: z.literal("book"),
    bookId: z.number().int().positive(),
    chapterIndex: z.number().int().min(0),
    paragraphIndex: z.number().int().min(0).max(500),
    addSeconds: z.number().int().min(0).max(43200),
  }),
]);

export async function POST(req: NextRequest) {
  const origin = req.headers.get("origin");
  if (origin) {
    try {
      if (new URL(origin).origin !== new URL(req.url).origin) {
        return Response.json({ ok: false }, { status: 403 });
      }
    } catch {
      return Response.json({ ok: false }, { status: 403 });
    }
  }
  try {
    await currentUserId();
  } catch {
    return Response.json({ ok: false }, { status: 401 });
  }
  let body: unknown;
  try {
    body = await req.json();
  } catch {
    return Response.json({ ok: false }, { status: 400 });
  }
  const parsed = bodySchema.safeParse(body);
  if (!parsed.success) return Response.json({ ok: false }, { status: 400 });
  const data = parsed.data;
  try {
    // 服务端单次最多接受 30 秒，beacon 一次上报可能携带多个 15 秒周期的积压，
    // 分片发送，不丢秒数（直接传大会被 SQL 钳制丢掉超出部分）。
    let remaining = data.addSeconds;
    while (remaining > 0) {
      const chunk = Math.min(30, remaining);
      if (data.kind === "article") await saveProgress(data.deliveryId, data.paragraphIndex, chunk);
      else await saveBookProgress(data.bookId, data.chapterIndex, data.paragraphIndex, chunk);
      remaining -= chunk;
    }
    return Response.json({ ok: true });
  } catch {
    return Response.json({ ok: false }, { status: 500 });
  }
}
