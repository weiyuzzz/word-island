import { z } from "zod";
import type { NextRequest } from "next/server";
import { importOneBookFile, MAX_BOOK_FILE_BYTES, MAX_BOOKS_PER_IMPORT } from "@/server/books";
import { currentUserId } from "@/server/session";
import { sanitizeError } from "@/server/validate";

export const dynamic = "force-dynamic";

/**
 * 用户批量导入自己的书（Issue #127）：multipart/form-data，一次 1–3 本，单本 ≤50MB。
 *
 * 为什么不用 Server Action：50MB EPUB 经 base64 后约 67MB 字符，Server Actions
 * bodySizeLimit（15mb）装不下；路由直传原始字节，无此上限（先例见
 * /api/reading-progress，#169 B-11）。
 *
 * 安全（与 reading-progress 同口径）：
 * - middleware 已要求 wi_session cookie（未登录跳 /login），路由内再用
 *   currentUserId() 查库校验 token，伪造 cookie 过不去；
 * - Origin 校验：跨站 POST 直接 403；
 * - 文件数 0 本 / 超过 3 本整批 400；其余校验逐本做：扩展名与体积在读字节前
 *   先验（File.size），不合格只记入本本的 results，不拖垮整批好文件；
 * - meta 用 zod 校验（元素须为 { title?: string(≤300), author?: string(≤200) }），
 *   非法直接 400；
 * - 每本逐本读入 → 解析 → 入库 → 释放，不一次性持有全部 Buffer。
 *
 * 残留风险（已接受，见 docs/books.md）：Next.js 的 req.formData() 会把整包先
 * 缓冲进内存，路由层没有流式 multipart 解析；3×50MB 场景峰值仍可能数百 MB。
 * 真正的上传硬上限应在反代层做（Pi 目前无反代）。
 *
 * 请求：file（可重复，1–3 个）+ meta（可选，JSON 数组，与 file 一一对应：
 * [{ title?, author? }]，缺省标题用文件名）。
 * 响应：200 + { ok: true, results }，逐本 { ok, bookId/title/chapterCount | error }。
 */
export async function POST(req: NextRequest) {
  const origin = req.headers.get("origin");
  if (origin) {
    try {
      if (new URL(origin).origin !== new URL(req.url).origin) {
        return Response.json({ ok: false, error: "跨站请求" }, { status: 403 });
      }
    } catch {
      return Response.json({ ok: false, error: "跨站请求" }, { status: 403 });
    }
  }
  try {
    await currentUserId();
  } catch {
    return Response.json({ ok: false, error: "请先登录" }, { status: 401 });
  }
  let form: FormData;
  try {
    form = await req.formData();
  } catch {
    return Response.json({ ok: false, error: "表单解析失败" }, { status: 400 });
  }
  const files = form.getAll("file").filter((f): f is File => f instanceof File);
  if (files.length === 0) return Response.json({ ok: false, error: "请至少选择一本书" }, { status: 400 });
  if (files.length > MAX_BOOKS_PER_IMPORT) return Response.json({ ok: false, error: "一次最多导入 3 本书" }, { status: 400 });
  let meta: { title?: string; author?: string }[] = [];
  const metaRaw = form.get("meta");
  if (typeof metaRaw === "string" && metaRaw.trim()) {
    try {
      const parsed: unknown = JSON.parse(metaRaw);
      meta = z
        .array(z.object({ title: z.string().max(300).optional(), author: z.string().max(200).optional() }))
        .parse(parsed);
    } catch {
      return Response.json({ ok: false, error: "导入信息格式错误" }, { status: 400 });
    }
  }
  if (meta.length > 0 && meta.length !== files.length) {
    return Response.json({ ok: false, error: "导入信息与文件数量不一致" }, { status: 400 });
  }
  try {
    const results = [];
    for (let i = 0; i < files.length; i++) {
      const file = files[i];
      if (!/\.(txt|epub)$/i.test(file.name)) {
        results.push({ filename: file.name, ok: false, error: "只支持 .txt / .epub 文件" });
        continue;
      }
      if (file.size > MAX_BOOK_FILE_BYTES) {
        results.push({ filename: file.name, ok: false, error: "文件过大（单本最多 50MB）" });
        continue;
      }
      // 逐本读入 → 导入 → 释放：同一时间只持有一本的 Buffer
      const data = Buffer.from(await file.arrayBuffer());
      results.push(await importOneBookFile({ filename: file.name, title: meta[i]?.title, author: meta[i]?.author, data }));
    }
    return Response.json({ ok: true, results });
  } catch (e) {
    return Response.json({ ok: false, error: sanitizeError(e) }, { status: 400 });
  }
}
