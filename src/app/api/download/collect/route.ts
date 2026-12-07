import type { NextRequest } from "next/server";
import {
  COLLECT_RELEASES_API,
  COLLECT_RELEASES_URL,
  COLLECT_OS_LABEL,
  collectAssetContentType,
  collectAttachmentDisposition,
  findCollectAsset,
  parseCollectOs,
  type ReleaseAsset,
} from "@/lib/collect-download";

export const dynamic = "force-dynamic";

/**
 * Collect 安装包直连下载（Issue #203）：GET /api/download/collect?os=mac|windows
 * - 服务端读 GitHub 最新 Release（复用下载页的 LATEST_API，1 小时缓存兜住
 *   未鉴权 60 次/小时的 API 限流；附件文件流走 browser_download_url，不占 API 限流）；
 * - 按 os 找附件（mac 取 .dmg，windows 取 .exe），流式代理回传并带
 *   Content-Disposition: attachment，浏览器直接下载、页面不跳转；
 * - 找不到附件或 GitHub 失败时返回明确的 JSON 错误，不静默跳 GitHub。
 * 公开仓库无需鉴权，不写任何 token。
 */
export async function GET(req: NextRequest) {
  const os = parseCollectOs(req.nextUrl.searchParams.get("os"));
  if (!os) {
    return Response.json({ error: "参数 os 须为 mac 或 windows" }, { status: 400 });
  }

  let assets: ReleaseAsset[];
  try {
    const res = await fetch(COLLECT_RELEASES_API, { next: { revalidate: 3600 } });
    if (!res.ok) {
      const limited = res.status === 403 || res.status === 429;
      console.error("[api/download/collect] latest release failed", res.status, os);
      return Response.json(
        { error: limited ? "GitHub API 限流，请稍后再试" : "GitHub 服务暂时不可用，请稍后再试" },
        { status: 502 },
      );
    }
    const data: unknown = await res.json();
    // 元数据本身不是对象（null 等）是上游返回异常 → 502；assets 非数组则按无附件走 404
    if (typeof data !== "object" || data === null) {
      console.error("[api/download/collect] latest release invalid json", os);
      return Response.json(
        { error: "GitHub 服务暂时不可用，请稍后再试" },
        { status: 502 },
      );
    }
    const maybeAssets = (data as { assets?: unknown }).assets;
    assets = Array.isArray(maybeAssets) ? (maybeAssets as ReleaseAsset[]) : [];
  } catch {
    console.error("[api/download/collect] latest release error", os);
    return Response.json(
      { error: "GitHub 服务暂时不可用，请稍后再试" },
      { status: 502 },
    );
  }

  const asset = findCollectAsset(assets, os);
  if (!asset) {
    return Response.json(
      {
        error: `该版本暂无 ${COLLECT_OS_LABEL[os]} 安装包，请到 GitHub Releases 页查看`,
        releasesUrl: COLLECT_RELEASES_URL,
      },
      { status: 404 },
    );
  }

  let upstream: Response;
  try {
    upstream = await fetch(asset.browser_download_url, { cache: "no-store" });
  } catch {
    console.error("[api/download/collect] asset fetch error", os, asset.name);
    return Response.json(
      { error: "安装包下载失败，请稍后再试" },
      { status: 502 },
    );
  }
  if (!upstream.ok || !upstream.body) {
    console.error("[api/download/collect] asset fetch failed", upstream.status, os, asset.name);
    return Response.json(
      { error: "安装包下载失败，请稍后再试" },
      { status: 502 },
    );
  }

  const headers: Record<string, string> = {
    "Content-Type": collectAssetContentType(os),
    "Content-Disposition": collectAttachmentDisposition(asset.name),
    "Cache-Control": "private, no-store",
  };
  const length = upstream.headers.get("content-length");
  if (length) headers["Content-Length"] = length;
  return new Response(upstream.body, { status: 200, headers });
}
