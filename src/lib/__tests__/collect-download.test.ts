import { describe, expect, it } from "vitest";
import {
  collectAssetContentType,
  collectAttachmentDisposition,
  findCollectAsset,
  parseCollectOs,
} from "../collect-download";

describe("parseCollectOs", () => {
  it("认 mac / windows（大小写与首尾空格不敏感）", () => {
    expect(parseCollectOs("mac")).toBe("mac");
    expect(parseCollectOs("Windows")).toBe("windows");
    expect(parseCollectOs(" MAC ")).toBe("mac");
  });

  it("其余一律 null", () => {
    expect(parseCollectOs(null)).toBeNull();
    expect(parseCollectOs("")).toBeNull();
    expect(parseCollectOs("linux")).toBeNull();
    expect(parseCollectOs("msi")).toBeNull();
  });
});

describe("findCollectAsset", () => {
  const assets = [
    { name: "Word Collector_0.1.0_aarch64.dmg", browser_download_url: "https://example.com/a.dmg" },
    { name: "Word Collector_0.1.0_x64-setup.exe", browser_download_url: "https://example.com/b.exe" },
    { name: "Word Collector_0.1.0_x64_en-US.msi", browser_download_url: "https://example.com/c.msi" },
  ];

  it("mac 取 .dmg，windows 取 .exe", () => {
    expect(findCollectAsset(assets, "mac")?.name).toContain(".dmg");
    expect(findCollectAsset(assets, "windows")?.name).toContain(".exe");
  });

  it("后缀大小写不敏感", () => {
    expect(findCollectAsset([{ name: "X.DMG", browser_download_url: "https://example.com/x" }], "mac")?.name).toBe("X.DMG");
  });

  it("找不到返回 null；缺下载地址的条目跳过；非数组返回 null", () => {
    expect(findCollectAsset(assets, "mac")).not.toBeNull();
    expect(findCollectAsset([{ name: "only.msi", browser_download_url: "https://example.com/m" }], "mac")).toBeNull();
    expect(findCollectAsset([{ name: "bad.dmg", browser_download_url: "" }], "mac")).toBeNull();
    expect(findCollectAsset([], "windows")).toBeNull();
    expect(findCollectAsset("nope" as unknown as [], "mac")).toBeNull();
  });
});

describe("collectAssetContentType", () => {
  it("dmg / exe 各有正确类型", () => {
    expect(collectAssetContentType("mac")).toBe("application/x-apple-diskimage");
    expect(collectAssetContentType("windows")).toBe("application/x-msdownload");
  });
});

describe("collectAttachmentDisposition", () => {
  it("含空格的文件名能正确落地（filename + filename*）", () => {
    const header = collectAttachmentDisposition("Word Collector_0.1.0_aarch64.dmg");
    expect(header).toContain('filename="Word Collector_0.1.0_aarch64.dmg"');
    expect(header).toContain("filename*=UTF-8''Word%20Collector_0.1.0_aarch64.dmg");
    expect(header.startsWith("attachment;")).toBe(true);
  });

  it("文件名里的双引号会被转义", () => {
    expect(collectAttachmentDisposition('a"b.dmg')).toContain('filename="a\\"b.dmg"');
  });

  it("文件名里的控制字符（CR/LF）会被替换为 _，不抛错", () => {
    const header = collectAttachmentDisposition("a\r\nb.dmg");
    expect(header).toContain('filename="a__b.dmg"');
    expect(header).not.toMatch(/[\r\n]/);
    // 能直接用作响应头而不被 Node 拒绝
    expect(() => new Response("x", { headers: { "content-disposition": header } })).not.toThrow();
  });
});
