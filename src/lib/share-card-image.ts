/**
 * 打卡分享卡（Issue #139）：SVG -> PNG + 分享 / 下载。
 *
 * 流程：SVG 字符串 -> PNG Blob -> 支持 navigator.canShare({ files }) 时
 * 用 Web Share API 分享文件（移动端），否则下载 PNG（桌面端）。
 * 用户取消分享（AbortError）静默处理，不报错、不弹 toast。
 *
 * DOM 依赖通过可选的 `deps` 注入，便于在 jsdom 单测里用替身；
 * 不传 deps 时使用真实的浏览器 API。
 */
import { SHARE_CARD_HEIGHT, SHARE_CARD_WIDTH, buildShareCardSvg, type ShareCardData } from "./share-card";

export type ShareResult = "shared" | "downloaded" | "cancelled";

interface ImageLike {
  onload: (() => void) | null;
  onerror: (() => void) | null;
  src: string;
}

interface CanvasRenderingContextLike {
  drawImage(image: ImageLike, x: number, y: number, width: number, height: number): void;
}

interface CanvasLike {
  width: number;
  height: number;
  getContext(kind: "2d"): CanvasRenderingContextLike | null;
  toBlob(callback: (blob: Blob | null) => void, type: string): void;
}

interface DocumentLike {
  createElement(tag: "a"): HTMLAnchorElementLike;
  createElement(tag: "canvas"): CanvasLike;
  body: { appendChild(el: unknown): void; removeChild(el: unknown): void };
}

interface HTMLAnchorElementLike {
  href: string;
  download: string;
  click(): void;
}

export interface RasterDeps {
  createImage: () => ImageLike;
  createCanvas: () => CanvasLike;
  createObjectURL: (blob: Blob) => string;
  revokeObjectURL: (url: string) => void;
}

export interface ShareDeps {
  navigator?: Navigator;
  document?: DocumentLike;
  createObjectURL?: (blob: Blob) => string;
  revokeObjectURL?: (url: string) => void;
  /** 测试注入：绕过真实 canvas 光栅化，直接返回给定的 PNG Blob。 */
  rasterize?: (svg: string) => Promise<Blob>;
}

function defaultRasterDeps(): RasterDeps {
  return {
    createImage: () => new Image() as unknown as ImageLike,
    createCanvas: () => document.createElement("canvas") as unknown as CanvasLike,
    createObjectURL: (blob: Blob) => URL.createObjectURL(blob),
    revokeObjectURL: (url: string) => URL.revokeObjectURL(url),
  };
}

/** SVG 字符串光栅化为 PNG Blob（默认 900x1125，与卡片同尺寸）。 */
export async function svgToPngBlob(svg: string, width = SHARE_CARD_WIDTH, height = SHARE_CARD_HEIGHT, deps: RasterDeps = defaultRasterDeps()): Promise<Blob> {
  const svgUrl = deps.createObjectURL(new Blob([svg], { type: "image/svg+xml;charset=utf-8" }));
  try {
    const img = deps.createImage();
    await new Promise<void>((resolve, reject) => {
      img.onload = () => resolve();
      img.onerror = () => reject(new Error("分享卡图片加载失败"));
      img.src = svgUrl;
    });
    const canvas = deps.createCanvas();
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext("2d");
    if (!ctx) throw new Error("当前浏览器不支持 Canvas");
    ctx.drawImage(img, 0, 0, width, height);
    return await new Promise<Blob>((resolve, reject) => {
      canvas.toBlob((blob) => {
        if (blob) resolve(blob);
        else reject(new Error("分享卡图片生成失败"));
      }, "image/png");
    });
  } finally {
    deps.revokeObjectURL(svgUrl);
  }
}

/** 是否可用 Web Share API 分享文件（移动端有该能力时为 true）。 */
export function canShareFiles(nav: Navigator | undefined): boolean {
  if (!nav || typeof nav.canShare !== "function") return false;
  try {
    const probe = new File([], "word-island-checkin.png", { type: "image/png" });
    return nav.canShare({ files: [probe] });
  } catch {
    return false;
  }
}

export function shareCardFilename(data: ShareCardData): string {
  return `word-island-checkin-${data.date}.png`;
}

function downloadBlob(blob: Blob, filename: string, doc: DocumentLike, createObjectURL: (blob: Blob) => string, revokeObjectURL: (url: string) => void): void {
  const url = createObjectURL(blob);
  const a = doc.createElement("a");
  a.href = url;
  a.download = filename;
  doc.body.appendChild(a);
  a.click();
  doc.body.removeChild(a);
  setTimeout(() => revokeObjectURL(url), 1000);
}

/**
 * 分享今日打卡：能分享文件时走 navigator.share，否则下载 PNG。
 * 返回 "shared" / "downloaded"；用户取消分享返回 "cancelled"（调用方不弹错）。
 * 其他异常（生成失败、分享失败）直接抛出，由调用方弹 toast。
 */
export async function shareCheckinCard(data: ShareCardData, deps: ShareDeps = {}): Promise<ShareResult> {
  const svg = buildShareCardSvg(data);
  const blob = deps.rasterize ? await deps.rasterize(svg) : await svgToPngBlob(svg);
  const filename = shareCardFilename(data);
  const nav = deps.navigator ?? (typeof navigator !== "undefined" ? navigator : undefined);
  if (canShareFiles(nav)) {
    const file = new File([blob], filename, { type: "image/png" });
    try {
      await nav!.share({
        files: [file],
        title: "Word Island 今日打卡",
        text: `Word Island 今日打卡：新词 ${data.newLearned} 个，复习 ${data.reviewed} 个，已连续学习 ${data.streak} 天。`,
      });
    } catch (e) {
      if (e instanceof Error && e.name === "AbortError") return "cancelled";
      throw e;
    }
    return "shared";
  }
  const doc = deps.document ?? (typeof document !== "undefined" ? (document as unknown as DocumentLike) : undefined);
  if (!doc) throw new Error("当前环境不支持下载");
  downloadBlob(blob, filename, doc, deps.createObjectURL ?? URL.createObjectURL, deps.revokeObjectURL ?? URL.revokeObjectURL);
  return "downloaded";
}
