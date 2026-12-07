/**
 * Collect 安装包直连下载（Issue #203）：纯函数层，不触网络。
 * Release 元数据来自 GitHub 公开 API，无需鉴权；附件走 browser_download_url。
 */
export const COLLECT_RELEASES_API =
  "https://api.github.com/repos/weiyuzzz/word-collector/releases/latest";

export const COLLECT_RELEASES_URL =
  "https://github.com/weiyuzzz/word-collector/releases/latest";

export type CollectOs = "mac" | "windows";

export const COLLECT_OS_LABEL: Record<CollectOs, string> = {
  mac: "macOS",
  windows: "Windows",
};

export type ReleaseAsset = {
  name: string;
  browser_download_url: string;
};

/** 校验 os 参数：只认 mac / windows，其余一律 null（路由层据此报 400）。 */
export function parseCollectOs(value: string | null): CollectOs | null {
  if (!value) return null;
  const v = value.trim().toLowerCase();
  if (v === "mac" || v === "windows") return v;
  return null;
}

/**
 * 按 os 在 Release 附件里找安装包：mac 取 .dmg，windows 取 .exe。
 * 同后缀有多个时取第一个；大小写不敏感；附件名或下载地址缺失的条目跳过。
 */
export function findCollectAsset(
  assets: ReleaseAsset[],
  os: CollectOs,
): ReleaseAsset | null {
  if (!Array.isArray(assets)) return null;
  const suffix = os === "mac" ? ".dmg" : ".exe";
  for (const asset of assets ?? []) {
    if (typeof asset?.name !== "string" || typeof asset?.browser_download_url !== "string") continue;
    if (!asset.browser_download_url) continue;
    if (asset.name.toLowerCase().endsWith(suffix)) return asset;
  }
  return null;
}

export function collectAssetContentType(os: CollectOs): string {
  return os === "mac" ? "application/x-apple-diskimage" : "application/x-msdownload";
}

/**
 * 附件下载响应头：filename（引号包裹，双引号转义）+ filename*（UTF-8 编码），
 * 文件名含空格（如 "Word Collector_0.1.0_aarch64.dmg"）也能正确落地。
 * 控制字符（CR/LF 等）先替换为 _：Node 会拒绝含控制字符的响应头值，
 * 不处理会在此抛错（资产名只有仓库维护者能造，概率极低，但要闭合）。
 */
export function collectAttachmentDisposition(filename: string): string {
  const safe = filename.replace(/[\x00-\x1F\x7F]/g, "_");
  const quoted = safe.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
  return `attachment; filename="${quoted}"; filename*=UTF-8''${encodeURIComponent(safe)}`;
}
