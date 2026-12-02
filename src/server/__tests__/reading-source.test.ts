import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { pool } from "@/db";
import { httpGet, ingestNews, sanitizeIngestError } from "../reading-source";

describe("ingest 错误脱敏（#21）", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    delete process.env.GUARDIAN_API_KEY;
  });

  afterAll(async () => {
    await pool.end();
  });

  it("sanitizeIngestError：去掉完整 URL 与 api-key 参数，保留其余摘要", () => {
    const withUrl = sanitizeIngestError("请求失败 https://content.guardianapis.com/search?api-key=SECRET123&foo=1");
    expect(withUrl).not.toContain("SECRET123");
    expect(withUrl).not.toContain("guardianapis.com");
    expect(withUrl).toContain("[url]");
    expect(sanitizeIngestError("fetch failed: api-key=SECRET123")).toBe("fetch failed: api-key=[已脱敏]");
    expect(sanitizeIngestError("正文过短，跳过：标题")).toBe("正文过短，跳过：标题");
    expect(sanitizeIngestError("x".repeat(500))).toHaveLength(200);
  });

  it("httpGet：非 200 错误不含 URL；网络异常抛出脱敏后的错误", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue({ ok: false, status: 403 }),
    );
    await expect(httpGet("https://content.guardianapis.com/search?api-key=SECRET123")).rejects.toThrow("请求失败 403");

    const leak = new Error("request to https://content.guardianapis.com/search?api-key=SECRET123 failed");
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(leak));
    await expect(httpGet("https://content.guardianapis.com/search?api-key=SECRET123")).rejects.toThrow("[url]");
    try {
      await httpGet("https://content.guardianapis.com/search?api-key=SECRET123");
      expect.unreachable();
    } catch (e) {
      expect(String(e)).not.toContain("SECRET123");
      expect(String(e)).not.toContain("guardianapis.com");
    }
  });

  it("ingestNews：上游失败时返回的 errors 不含密钥与完整 URL", async () => {
    process.env.GUARDIAN_API_KEY = "TESTKEY-123";
    vi.stubGlobal(
      "fetch",
      vi.fn().mockRejectedValue(new Error("request to https://content.guardianapis.com/search?api-key=TESTKEY-123 failed")),
    );
    const result = await ingestNews();
    const joined = result.errors.join("\n");
    expect(joined).not.toContain("TESTKEY-123");
    expect(joined).not.toContain("guardianapis.com");
    expect(joined).not.toContain("api-key=TESTKEY");
    expect(result.fetched).toBe(0);
    expect(result.inserted).toBe(0);
  });
});
