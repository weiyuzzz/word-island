import { describe, expect, it } from "vitest";
import { PASTE_MAX_WORDS, parsePastedWords } from "../paste";

/** Issue #97 验收：粘贴解析（纯函数，不碰数据库） */
describe("parsePastedWords（Issue #97）", () => {
  it("基本解析：空行跳过、首尾空白与大小写归一", () => {
    const r = parsePastedWords("serendipity\nResilient\n\n  abandon  \n");
    expect(r.words).toEqual(["serendipity", "resilient", "abandon"]);
    expect(r.issues).toEqual([]);
    expect(r.truncated).toBe(0);
    expect(r.duplicatesInBatch).toBe(0);
    expect(r.validCount).toBe(3);
  });

  it("批量内去重：大小写归一后相同算重复，保留第一次出现", () => {
    const r = parsePastedWords("Apple\napple\nAPPLE\nbanana");
    expect(r.words).toEqual(["apple", "banana"]);
    expect(r.duplicatesInBatch).toBe(2);
    expect(r.validCount).toBe(4);
  });

  it("500 上限：超过的截断并计数", () => {
    const suffix = (i: number) =>
      [i % 26, Math.floor(i / 26) % 26, Math.floor(i / 676) % 26].map((c) => String.fromCharCode(97 + c)).join("");
    const lines = Array.from({ length: 501 }, (_, i) => `word${suffix(i)}`).join("\n");
    const r = parsePastedWords(lines);
    expect(r.words).toHaveLength(PASTE_MAX_WORDS);
    expect(r.truncated).toBe(1);
    expect(r.validCount).toBe(501);
    expect(r.words[0]).toBe("wordaaa");
  });

  it("非法格式被拒并带行号：数字、中文、多词、过长、纯标点", () => {
    const long = "x".repeat(65);
    const r = parsePastedWords(`hello123\n你好\nhello world\ndon't\nwell-known\n--\n${long}`);
    expect(r.words).toEqual(["don't", "well-known"]);
    expect(r.issues.map((e) => e.line)).toEqual([1, 2, 3, 6, 7]);
    expect(r.validCount).toBe(2);
  });

  it("连字符、撇号合法；首尾标点由 normalizeWord 剥掉后合法", () => {
    const r = parsePastedWords("O'Brien\nwell-known\nhello,\n\"quoted\"");
    expect(r.words).toEqual(["o'brien", "well-known", "hello", "quoted"]);
    expect(r.issues).toEqual([]);
  });

  it("空文本：零词零错误", () => {
    const r = parsePastedWords("\n  \n");
    expect(r).toEqual({ words: [], issues: [], truncated: 0, duplicatesInBatch: 0, validCount: 0 });
  });
});
