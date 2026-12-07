import { describe, expect, it } from "vitest";
import { DEFAULT_BOOKS, fetchGutenbergText, gutenbergTextUrl, stripGutenbergBoilerplate } from "../gutenberg";

/** Issue #128：Gutenberg 页眉页脚剥离 + 默认书单 + 下载地址 */

const SAMPLE = [
  "The Project Gutenberg eBook of Sample",
  "",
  "This eBook is for the use of anyone anywhere.",
  "*** START OF THE PROJECT GUTENBERG EBOOK SAMPLE ***",
  "Chapter 1",
  "",
  "It was a bright cold day in April.",
  "*** END OF THE PROJECT GUTENBERG EBOOK SAMPLE ***",
  "",
  "End of the Project Gutenberg EBook of Sample",
  "*** END OF THIS PROJECT GUTENBERG EBOOK SAMPLE ***",
  "This file is licensed under ...",
].join("\n");

describe("stripGutenbergBoilerplate", () => {
  it("去掉 START 之前的页眉与 END 之后的许可证，只留正文", () => {
    const body = stripGutenbergBoilerplate(SAMPLE);
    expect(body).toContain("It was a bright cold day in April.");
    expect(body).not.toContain("START OF THE PROJECT GUTENBERG");
    expect(body).not.toContain("This eBook is for the use of anyone");
    expect(body).not.toContain("licensed under");
  });

  it("兼容旧式 THIS 写法", () => {
    const oldStyle = SAMPLE.replace("*** START OF THE PROJECT GUTENBERG EBOOK SAMPLE ***", "*** START OF THIS PROJECT GUTENBERG EBOOK SAMPLE ***").replace(
      "*** END OF THE PROJECT GUTENBERG EBOOK SAMPLE ***",
      "*** END OF THIS PROJECT GUTENBERG EBOOK SAMPLE ***",
    );
    const body = stripGutenbergBoilerplate(oldStyle);
    expect(body).toContain("It was a bright cold day in April.");
    expect(body).not.toContain("START OF THIS PROJECT GUTENBERG");
  });

  it("没有标记时原样返回（不静默丢内容），只去首尾空白", () => {
    const plain = "\n\nHello world.\n\n";
    expect(stripGutenbergBoilerplate(plain)).toBe("Hello world.");
  });
});

describe("DEFAULT_BOOKS", () => {
  it("8 本齐全，编号与书名均不重复", () => {
    expect(DEFAULT_BOOKS).toHaveLength(8);
    expect(new Set(DEFAULT_BOOKS.map((b) => b.gutenbergId)).size).toBe(8);
    expect(new Set(DEFAULT_BOOKS.map((b) => b.title)).size).toBe(8);
  });

  it("下载地址用规范的 cache/epub 地址", () => {
    for (const b of DEFAULT_BOOKS) {
      expect(gutenbergTextUrl(b.gutenbergId)).toBe(`https://www.gutenberg.org/cache/epub/${b.gutenbergId}/pg${b.gutenbergId}.txt`);
    }
  });

  it("清单与 Zephyr 定稿一致", () => {
    expect(DEFAULT_BOOKS.map((b) => b.title)).toEqual([
      "Alice's Adventures in Wonderland",
      "The Adventures of Sherlock Holmes",
      "Pride and Prejudice",
      "Frankenstein",
      "The Time Machine",
      "Jane Eyre",
      "Dracula",
      "The Great Gatsby",
    ]);
  });
});

describe("fetchGutenbergText", () => {
  it("下载后剥离页眉页脚；HTTP 失败时抛错", async () => {
    const stubFetch = (async () => ({ ok: true, text: async () => SAMPLE })) as unknown as typeof fetch;
    await expect(fetchGutenbergText(11, stubFetch)).resolves.toContain("It was a bright cold day in April.");

    const failingFetch = (async () => ({ ok: false, status: 404, text: async () => "" })) as unknown as typeof fetch;
    await expect(fetchGutenbergText(11, failingFetch)).rejects.toThrow("HTTP 404");
  });
});
