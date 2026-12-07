import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { sql } from "drizzle-orm";
import { db, pool } from "@/db";
import { createUserAccount } from "../auth";
import { __setUserForTest } from "../test-session";
import { ensureSeeded } from "../player";
import { addWord, createDeck, deleteDeck, exportDeckApkg, getWords, importWords, matchApkgWords } from "../vocab";
import { sanitizeError } from "../validate";
import { buildApkg, parseApkg } from "@/lib/vocab/apkg";
import { unzipSync, zipSync } from "@/lib/vocab/zip";
import type { WordInput } from "@/lib/vocab/parse";

function toBase64(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString("base64");
}

function item(word: string, meaning: string, example = ""): WordInput {
  return { word, phonetic: "", pos: "", meaning, example, translation: "", difficulty: 2 };
}

async function resetDb() {
  await ensureSeeded();
  await db.execute(
    sql`truncate table dictionary_entries, word_progress, words, decks, sessions, players, users restart identity cascade`,
  );
  __setUserForTest(null);
}

/**
 * Issue #140 验收：真实 .apkg 导入/导出往返。
 * 导出 → 解析 → 词一致；导入进 review 数据 → importWords 写库；去重与映射确认分支。
 */
describe("Anki .apkg 导入 / 导出（Issue #140）", () => {
  let sourceDeckId = 0;
  let targetDeckId = 0;
  let otherDeckId = 0;
  let emptyDeckId = 0;
  let exportedBase64 = "";

  const sourceItems = [
    item("apple", "苹果", "An apple a day."),
    item("serendipity", "意外发现美好事物的运气", "Finding this café was pure serendipity."),
    item("resilient", "adj. 有韧性的\nadj. 能快速恢复的", "Children are often remarkably resilient."),
  ];

  beforeAll(async () => {
    await resetDb();
    const user = await createUserAccount("ankitester", "test123456");
    __setUserForTest(user.id);
    const source = await createDeck("Anki 导出源", "");
    sourceDeckId = source.id;
    for (const it of sourceItems) await addWord(sourceDeckId, it);
    const target = await createDeck("Anki 导入目标", "");
    targetDeckId = target.id;
    const other = await createDeck("其他词库", "");
    otherDeckId = other.id;
    await addWord(otherDeckId, { word: "serendipity", phonetic: "", pos: "", meaning: "已在其他词库", example: "", translation: "", difficulty: 2 });
    const empty = await createDeck("空词库", "");
    emptyDeckId = empty.id;
    const exported = await exportDeckApkg(sourceDeckId);
    exportedBase64 = exported.contentBase64;
    expect(exported.filename).toMatch(/\.apkg$/);
    expect(exported.mime).toBe("application/octet-stream");
    // 导出后删掉源词库，避免它干扰跨词库去重（否则导出的词全算“已在其他词库”）
    await deleteDeck(sourceDeckId);
  });

  afterAll(async () => {
    await resetDb();
    await pool.end();
  });

  it("导出后再解析：词 / 释义（含多行）/ 例句一致", () => {
    const parsed = parseApkg(Buffer.from(exportedBase64, "base64"));
    expect(parsed.needsMapping).toBe(false);
    expect(parsed.totalNotes).toBe(3);
    expect(parsed.notes.map((n) => n.fields.Front)).toEqual(["apple", "serendipity", "resilient"]);
    expect(parsed.notes[2].fields.Back).toBe("adj. 有韧性的\nadj. 能快速恢复的");
    expect(parsed.notes[0].fields.Example).toBe("An apple a day.");
  });

  it("导入预览：进 review 数据（matched），跨词库命中进 crossDeckDuplicates", async () => {
    const res = await matchApkgWords(null, exportedBase64);
    expect(res.needsMapping).toBe(false);
    expect(res.result).not.toBeNull();
    // serendipity 已在“其他词库”，不进已匹配
    expect(res.result!.matched.map((m) => m.word)).toEqual(["apple", "resilient"]);
    expect(res.result!.matched.every((m) => m.source === "apkg")).toBe(true);
    expect(res.result!.crossDeckDuplicates.map((d) => d.word)).toEqual(["serendipity"]);
    expect(res.result!.duplicates).toEqual([]);
    expect(res.result!.unmatched).toEqual([]);
  });

  it("确认导入写库：词一致；重复导入时目标词库去重", async () => {
    const preview = await matchApkgWords(targetDeckId, exportedBase64);
    const toImport = preview.result!.matched;
    expect(toImport).toHaveLength(2);
    const first = await importWords({ deckId: targetDeckId, newDeckName: null, text: JSON.stringify(toImport), format: "json" });
    expect(first.imported).toBe(2);
    expect(first.duplicates).toBe(0);
    const { items } = await getWords({ deckId: targetDeckId, limit: 100 });
    expect(items.map((w) => w.word).sort()).toEqual(["apple", "resilient"]);
    expect(items.find((w) => w.word === "resilient")?.meaning).toBe("adj. 有韧性的\nadj. 能快速恢复的");
    // 同一个包再导一次：目标词库命中进 duplicates，不重复写
    const again = await matchApkgWords(targetDeckId, exportedBase64);
    expect(again.result!.duplicates).toEqual(["apple", "resilient"]);
    expect(again.result!.matched).toEqual([]);
    const second = await importWords({ deckId: targetDeckId, newDeckName: null, text: JSON.stringify(toImport), format: "json" });
    expect(second.imported).toBe(0);
    expect(second.duplicates).toBe(2);
  });

  it("目标词库已有词进 duplicates", async () => {
    await addWord(targetDeckId, { word: "banana", phonetic: "", pos: "", meaning: "香蕉", example: "", translation: "", difficulty: 2 });
    const packed = buildApkg("D", [item("banana", "香蕉"), item("cherry", "樱桃")]);
    const res = await matchApkgWords(targetDeckId, toBase64(packed));
    expect(res.result!.duplicates).toEqual(["banana"]);
    expect(res.result!.matched.map((m) => m.word)).toEqual(["cherry"]);
  });

  it("字段名不明确时返回 needsMapping，带映射确认后正常出结果", async () => {
    // 用未进任何词库的新词，避免受前面用例已导入的词干扰跨词库去重
    const fresh = [item("quixotic", "异想天开的"), item("petrichor", "雨后泥土的清香", "Petrichor filled the air.")];
    const packed = buildApkg("D", fresh, { fields: ["Field1", "Field2", "Field3"] });
    const b64 = toBase64(packed);
    const pending = await matchApkgWords(null, b64);
    expect(pending.needsMapping).toBe(true);
    expect(pending.result).toBeNull();
    expect(pending.fields).toEqual(["Field1", "Field2", "Field3"]);
    expect(pending.suggestedMapping).toEqual({ wordField: "Field1", meaningField: "Field2", exampleField: "Field3" });
    expect(pending.fieldSamples.Field1).toContain("quixotic");
    const confirmed = await matchApkgWords(null, b64, pending.suggestedMapping);
    expect(confirmed.needsMapping).toBe(false);
    expect(confirmed.result!.matched.map((m) => m.word)).toEqual(["quixotic", "petrichor"]);
    expect(confirmed.result!.crossDeckDuplicates).toEqual([]);
  });

  it("不存在的映射字段抛错", async () => {
    await expect(matchApkgWords(null, exportedBase64, { wordField: "Nope", meaningField: "Back", exampleField: null })).rejects.toThrow("映射字段不存在");
  });

  it("空词库导出抛错", async () => {
    await expect(exportDeckApkg(emptyDeckId)).rejects.toThrow("词库是空的");
  });

  it("非法文件抛明确错误", async () => {
    await expect(matchApkgWords(null, toBase64(new TextEncoder().encode("hello")))).rejects.toThrow("不是有效的 .apkg");
    await expect(matchApkgWords(null, "")).rejects.toThrow("文件内容为空");
  });

  it(".apkg 业务错误原样透传给客户端（不是通用文案）", () => {
    for (const msg of [
      "不是有效的 .apkg 文件（无法解压）",
      "文件过大（限制 5MB）",
      "zip 条目过大：collection.anki2（解压后超过 20MB）",
      "zip 解压后体积过大（超过 50MB）",
      "文件内容为空",
      "映射字段不存在：Nope",
      "无法确定字段映射",
      "词库是空的",
      "这是新版 Anki 导出的词包（.anki21b），v1 暂不支持，请在 Anki 导出时勾选“支持旧版 Anki 版本”后重新导出",
      "这个词包是填空卡（Cloze），v1 暂不支持",
      "这个词包里没有笔记",
      "词和释义不能是同一个字段",
      "例句不能与词或释义是同一个字段",
    ]) {
      expect(sanitizeError(new Error(msg))).toBe(msg);
    }
    expect(sanitizeError(new Error("某个未知内部错误"))).toBe("操作失败，请稍后重试");
  });

  it("词和释义 / 例句选同一字段时抛错", async () => {
    await expect(
      matchApkgWords(null, exportedBase64, { wordField: "Front", meaningField: "Front", exampleField: null }),
    ).rejects.toThrow("词和释义不能是同一个字段");
    await expect(
      matchApkgWords(null, exportedBase64, { wordField: "Front", meaningField: "Back", exampleField: "Front" }),
    ).rejects.toThrow("例句不能与词或释义是同一个字段");
  });

  it("跳过非主模型是提示（notices），不是第 0 行错误", async () => {
    const fresh = [item("zephyrone", "释义一"), item("zephyrtwo", "释义二")];
    const entries = unzipSync(buildApkg("D", fresh));
    const dir = mkdtempSync(join(tmpdir(), "wi-apkg-srv-"));
    const file = join(dir, "collection.anki2");
    writeFileSync(file, entries.get("collection.anki2")!);
    const db2 = new DatabaseSync(file);
    try {
      const col = db2.prepare("SELECT models FROM col").get() as { models: string };
      const models = JSON.parse(col.models) as Record<string, unknown>;
      const otherMid = 2222222222222;
      models[String(otherMid)] = { id: otherMid, flds: [{ name: "Q" }, { name: "A" }] };
      db2.prepare("UPDATE col SET models = ?").run(JSON.stringify(models));
      db2
        .prepare("INSERT INTO notes (id, guid, mid, mod, usn, tags, flds, sfld, csum, flags, data) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)")
        .run(9999999999991, "otherguid1", otherMid, 0, -1, "", "q1\u001fa1", "q1", 1, 0, "");
    } finally {
      db2.close();
    }
    const rebuilt = zipSync([
      { name: "collection.anki2", data: readFileSync(file) },
      { name: "media", data: new TextEncoder().encode("{}") },
    ]);
    rmSync(dir, { recursive: true, force: true });
    const res = await matchApkgWords(null, toBase64(rebuilt));
    expect(res.result!.matched.map((m) => m.word)).toEqual(["zephyrone", "zephyrtwo"]);
    expect(res.result!.errors).toEqual([]);
    expect(res.result!.notices).toEqual(["跳过 1 条非主模型的笔记（v1 只导入笔记最多的模型）"]);
  });
});
