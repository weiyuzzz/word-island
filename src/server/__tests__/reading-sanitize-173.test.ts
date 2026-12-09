import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { sql } from "drizzle-orm";
import { db, pool } from "@/db";
import { articleDeliveries, articles } from "@/db/schema";
import { createUserAccount } from "../auth";
import { ensureSeeded } from "../player";
import { getReadingToday } from "../reading";
import { __setUserForTest } from "../test-session";

// Issue #173 N13 reading.ts:303：ensureSlot 的 catch 原样打印错误对象，
// 错误原文可能含完整 URL / api-key。改动后应只记 sanitizeIngestError 的摘要。
// 用 vi.mock 把 @/lib/utils 的 shuffle 换成抛含 URL + api-key 的错误，
// 精读（无学习词 → shuffle 兜底）与泛读（shuffle 选篇）都会走到 catch。
// 其余 utils 函数保持原实现（importOriginal）。
vi.mock("@/lib/utils", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/utils")>();
  return {
    ...actual,
    shuffle: (() => {
      throw new Error(
        "上游失败 https://example.com/search?foo=1 api-key=FAKEKEY123",
      );
    }) as typeof actual.shuffle,
  };
});

describe("reading.ts:303 日志脱敏（#173 N13）", () => {
  let userId = 0;

  beforeAll(async () => {
    await ensureSeeded();
    await db.execute(sql`truncate table ${articleDeliveries}, ${articles} restart identity cascade`);
    const user = await createUserAccount("reader173", "reader-password-1");
    userId = user.id;
    __setUserForTest(userId);
    await db.insert(articles).values({
      source: "manual",
      title: "Seed Article for N13",
      author: "test",
      url: null,
      paragraphs: ["First paragraph of the story, with enough words to read."],
      wordCount: 100,
      topic: "general",
      level: 3,
      vocabIndex: {},
    });
  }, 60000);

  afterAll(async () => {
    __setUserForTest(null);
    await db.execute(sql`truncate table ${articleDeliveries}, ${articles} restart identity cascade`);
    await pool.end();
  }, 60000);

  it("生成推送失败时日志只含脱敏摘要，不含原始错误对象 / URL / 密钥", async () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      // 精读与泛读都因 shuffle 抛错走 catch；热读无新闻降级为空槽（不抛错）。
      const result = await getReadingToday();

      // 行为不变：三槽位都返回（失败槽位为空槽），不抛错。
      expect(result.today).toHaveLength(3);
      expect(result.today.map((v) => v.slot)).toEqual(["deep", "broad", "news"]);
      expect(result.today.find((v) => v.slot === "deep")?.status).toBe("empty");
      expect(result.today.find((v) => v.slot === "broad")?.status).toBe("empty");

      // 两处失败都记了日志，且第二参数是脱敏后的字符串，不是原始 Error 对象。
      const readingErrors = errorSpy.mock.calls.filter((c) =>
        String(c[0]).startsWith("[reading] 生成"),
      );
      expect(readingErrors).toHaveLength(2);
      for (const call of readingErrors) {
        expect(typeof call[1]).toBe("string");
        expect(call[1] as string).toContain("[url]");
        expect(call[1] as string).toContain("[已脱敏]");
        expect(call[1] as string).not.toContain("FAKEKEY123");
        expect(call[1] as string).not.toContain("example.com");
        expect((call[1] as string).length).toBeLessThanOrEqual(200);
      }
    } finally {
      errorSpy.mockRestore();
    }
  }, 60000);
});
