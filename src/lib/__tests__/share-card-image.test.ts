// @vitest-environment jsdom
/**
 * Issue #139 打卡分享卡：分享 / 下载决策与 PNG 生成单测。
 * jsdom 没有真实 canvas，所以光栅化用注入的替身验证；分享/下载分支用
 * navigator 与 document 替身验证。
 */
import { describe, expect, it, vi } from "vitest";
import { canShareFiles, shareCardFilename, shareCheckinCard, svgToPngBlob } from "../share-card-image";
import type { ShareCardData } from "../share-card";

const card: ShareCardData = { date: "2026-12-07", dateLabel: "2026年12月7日", newLearned: 12, reviewed: 25, streak: 7 };
const pngBlob = new Blob(["fake-png"], { type: "image/png" });

function fakeNavigator(overrides: Record<string, unknown> = {}): Navigator {
  return {
    canShare: vi.fn(() => false),
    share: vi.fn(async () => undefined),
    ...overrides,
  } as unknown as Navigator;
}

describe("canShareFiles", () => {
  it("canShare 返回 true 时可分享文件", () => {
    expect(canShareFiles(fakeNavigator({ canShare: () => true }))).toBe(true);
  });

  it("canShare 返回 false 时不可分享", () => {
    expect(canShareFiles(fakeNavigator({ canShare: () => false }))).toBe(false);
  });

  it("没有 canShare（桌面旧浏览器）时返回 false", () => {
    expect(canShareFiles(fakeNavigator({ canShare: undefined }))).toBe(false);
  });

  it("navigator 缺失时返回 false", () => {
    expect(canShareFiles(undefined)).toBe(false);
  });
});

describe("shareCardFilename", () => {
  it("文件名带日期", () => {
    expect(shareCardFilename(card)).toBe("word-island-checkin-2026-12-07.png");
  });
});

describe("svgToPngBlob（注入替身）", () => {
  it("把 SVG 画到 canvas 并返回 PNG Blob", async () => {
    const drawImage = vi.fn();
    const toBlob = vi.fn((cb: (b: Blob | null) => void) => cb(pngBlob));
    let imageSrc = "";
    const deps = {
      createImage: () => {
        const img = {
          onload: null as (() => void) | null,
          onerror: null as (() => void) | null,
          set src(v: string) {
            imageSrc = v;
            queueMicrotask(() => img.onload?.());
          },
          get src() {
            return imageSrc;
          },
        };
        return img;
      },
      createCanvas: () => ({
        width: 0,
        height: 0,
        getContext: () => ({ drawImage }),
        toBlob,
      }),
      createObjectURL: vi.fn(() => "blob:svg"),
      revokeObjectURL: vi.fn(),
    };
    const blob = await svgToPngBlob("<svg/>", 900, 1125, deps as never);
    expect(blob).toBe(pngBlob);
    expect(imageSrc).toBe("blob:svg");
    expect(drawImage).toHaveBeenCalledTimes(1);
    expect(deps.revokeObjectURL).toHaveBeenCalledWith("blob:svg");
  });

  it("图片加载失败时抛错", async () => {
    const deps = {
      createImage: () => {
        const img = {
          onload: null as (() => void) | null,
          onerror: null as (() => void) | null,
          set src(_v: string) {
            queueMicrotask(() => img.onerror?.());
          },
          get src() {
            return "";
          },
        };
        return img;
      },
      createCanvas: () => ({ width: 0, height: 0, getContext: () => null, toBlob: vi.fn() }),
      createObjectURL: () => "blob:svg",
      revokeObjectURL: vi.fn(),
    };
    await expect(svgToPngBlob("<svg/>", 900, 1125, deps as never)).rejects.toThrow();
  });
});

describe("shareCheckinCard", () => {
  it("支持分享文件时走 navigator.share", async () => {
    const share = vi.fn(async () => undefined);
    const nav = fakeNavigator({ canShare: () => true, share });
    const result = await shareCheckinCard(card, { navigator: nav, rasterize: async () => pngBlob });
    expect(result).toBe("shared");
    expect(share).toHaveBeenCalledTimes(1);
    const arg = (share.mock.calls[0] as unknown as [{ files: File[] }])[0];
    expect(arg.files).toHaveLength(1);
    expect(arg.files[0].name).toBe("word-island-checkin-2026-12-07.png");
    expect(arg.files[0].type).toBe("image/png");
  });

  it("不支持分享时走 <a download> 下载", async () => {
    const click = vi.fn();
    const anchor = { href: "", download: "", click };
    const appended: unknown[] = [];
    const doc = {
      createElement: vi.fn(() => anchor),
      body: {
        appendChild: vi.fn((el: unknown) => {
          appended.push(el);
        }),
        removeChild: vi.fn(),
      },
    };
    const nav = fakeNavigator({ canShare: () => false });
    const result = await shareCheckinCard(card, {
      navigator: nav,
      document: doc as never,
      rasterize: async () => pngBlob,
      createObjectURL: () => "blob:png",
      revokeObjectURL: vi.fn(),
    });
    expect(result).toBe("downloaded");
    expect(doc.createElement).toHaveBeenCalledWith("a");
    expect(anchor.href).toBe("blob:png");
    expect(anchor.download).toBe("word-island-checkin-2026-12-07.png");
    expect(click).toHaveBeenCalledTimes(1);
    expect(appended).toContain(anchor);
  });

  it("用户取消分享（AbortError）静默返回 cancelled，不抛错", async () => {
    const err = new Error("share cancelled");
    err.name = "AbortError";
    const nav = fakeNavigator({
      canShare: () => true,
      share: vi.fn(async () => {
        throw err;
      }),
    });
    const result = await shareCheckinCard(card, { navigator: nav, rasterize: async () => pngBlob });
    expect(result).toBe("cancelled");
  });

  it("非取消的分享失败会抛出", async () => {
    const nav = fakeNavigator({
      canShare: () => true,
      share: vi.fn(async () => {
        throw new Error("share failed");
      }),
    });
    await expect(shareCheckinCard(card, { navigator: nav, rasterize: async () => pngBlob })).rejects.toThrow("share failed");
  });
});
