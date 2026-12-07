import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import type { WordInput } from "../parse";
import {
  APKG_MAX_WORDS,
  apkgNotesToWords,
  buildApkg,
  parseApkg,
  stripAnkiHtml,
  suggestFieldMapping,
} from "../apkg";
import { unzipSync, zipSync } from "../zip";

const enc = new TextEncoder();
const FS = "\u001f"; // Anki 字段分隔符

function item(word: string, meaning: string, example = ""): WordInput {
  return { word, phonetic: "", pos: "", meaning, example, translation: "", difficulty: 2 };
}

function openDb(bytes: Uint8Array): { db: DatabaseSync; file: string; cleanup: () => void } {
  const dir = mkdtempSync(join(tmpdir(), "wi-apkg-test-"));
  const file = join(dir, "collection.anki2");
  writeFileSync(file, bytes);
  const db = new DatabaseSync(file);
  return {
    db,
    file,
    cleanup: () => {
      try {
        db.close();
      } catch {
        // 已关闭时忽略
      }
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

describe("stripAnkiHtml", () => {
  it("块级标签换行、行内标签去掉、实体解码", () => {
    expect(stripAnkiHtml("<b>你好</b><br>世界 &amp; 朋友")).toBe("你好\n世界 & 朋友");
    expect(stripAnkiHtml("<div>第一行</div><div>第二行</div>")).toBe("第一行\n第二行");
    expect(stripAnkiHtml("a &nbsp; b &#39;c&#39;")).toBe("a b 'c'");
    expect(stripAnkiHtml("  plain  ")).toBe("plain");
  });

  it("[sound:] / [type:] 标记去掉，不进词字段", () => {
    expect(stripAnkiHtml("apple[sound:pron.mp3]")).toBe("apple");
    expect(stripAnkiHtml("[type:answer] banana")).toBe("banana");
  });

  it("超范围数字实体保留原串，\\0 被去掉（不抛 RangeError、不进 Postgres 报错）", () => {
    expect(stripAnkiHtml("a&#1114112;b")).toBe("a&#1114112;b");
    expect(stripAnkiHtml("&#x110000;")).toBe("&#x110000;");
    expect(stripAnkiHtml("a&#0;b")).toBe("ab");
  });

  it("实体单遍解码：字面 &amp;#65; 不被二次解成 A，大写 X 的十六进制实体也解", () => {
    expect(stripAnkiHtml("&amp;#65;")).toBe("&#65;");
    expect(stripAnkiHtml("&#X41;")).toBe("A");
    expect(stripAnkiHtml("&#65;")).toBe("A");
    expect(stripAnkiHtml("&amp;lt;")).toBe("&lt;");
  });
});

describe("suggestFieldMapping", () => {
  it("Front/Back/Example 直接命中", () => {
    const { mapping, confident } = suggestFieldMapping(["Front", "Back", "Example"]);
    expect(confident).toBe(true);
    expect(mapping).toEqual({ wordField: "Front", meaningField: "Back", exampleField: "Example" });
  });

  it("中文 单词/释义/例句 命中", () => {
    const { mapping, confident } = suggestFieldMapping(["单词", "释义", "例句"]);
    expect(confident).toBe(true);
    expect(mapping).toEqual({ wordField: "单词", meaningField: "释义", exampleField: "例句" });
  });

  it("Question/Answer 命中", () => {
    const { confident } = suggestFieldMapping(["Question", "Answer"]);
    expect(confident).toBe(true);
  });

  it("Term/Definition/Sample 是标准字段名，直接命中", () => {
    const { mapping, confident } = suggestFieldMapping(["Term", "Definition", "Sample"]);
    expect(confident).toBe(true);
    expect(mapping).toEqual({ wordField: "Term", meaningField: "Definition", exampleField: "Sample" });
  });

  it("自定义字段名不明确：needsMapping，但给出位置猜测", () => {
    const { mapping, confident } = suggestFieldMapping(["Field1", "Field2", "Field3"]);
    expect(confident).toBe(false);
    expect(mapping).toEqual({ wordField: "Field1", meaningField: "Field2", exampleField: "Field3" });
  });

  it("English Meaning 是释义字段，不是词字段", () => {
    const { mapping, confident } = suggestFieldMapping(["English Meaning", "Word"]);
    expect(confident).toBe(true);
    expect(mapping).toEqual({ wordField: "Word", meaningField: "English Meaning", exampleField: null });
  });

  it("Background / Default 不被子串误判：不 confident", () => {
    expect(suggestFieldMapping(["Background", "Word"]).confident).toBe(false);
    expect(suggestFieldMapping(["Default", "Front"]).confident).toBe(false);
  });

  it("只有一个字段时不 confident", () => {
    expect(suggestFieldMapping(["Front"]).confident).toBe(false);
    expect(suggestFieldMapping([]).mapping).toBeNull();
  });
});

describe("buildApkg / parseApkg 往返", () => {
  const items = [
    item("serendipity", "意外发现美好事物的运气", "Finding this café was pure serendipity."),
    item("resilient", "有韧性的；能快速恢复的", "Children are often remarkably resilient."),
    item("flibbertigibbet", ""),
  ];

  it("导出再解析：词 / 释义 / 例句一致，映射 confident", () => {
    const parsed = parseApkg(buildApkg("我的词库", items));
    expect(parsed.fields).toEqual(["Front", "Back", "Example"]);
    expect(parsed.needsMapping).toBe(false);
    expect(parsed.suggestedMapping).toEqual({ wordField: "Front", meaningField: "Back", exampleField: "Example" });
    expect(parsed.totalNotes).toBe(3);
    expect(parsed.truncated).toBe(0);
    expect(parsed.notes).toEqual([
      { fields: { Front: "serendipity", Back: "意外发现美好事物的运气", Example: "Finding this café was pure serendipity." } },
      { fields: { Front: "resilient", Back: "有韧性的；能快速恢复的", Example: "Children are often remarkably resilient." } },
      { fields: { Front: "flibbertigibbet", Back: "", Example: "" } },
    ]);
  });

  it("解析后按映射转词条：有释义进 matched，无释义进 unmatched", () => {
    const parsed = parseApkg(buildApkg("我的词库", items));
    const res = apkgNotesToWords(parsed.notes, parsed.suggestedMapping!);
    expect(res.matched.map((m) => m.word)).toEqual(["serendipity", "resilient"]);
    expect(res.unmatched).toEqual(["flibbertigibbet"]);
    expect(res.errors).toEqual([]);
    expect(res.duplicatesInBatch).toBe(0);
  });

  it("导出字段是纯文本：含 < & 的字面内容原样往返（Anki 里按字面显示，不丢字）", () => {
    // buildApkg 的输入是用户在词岛里敲的纯文本，不是 HTML：导出时转义，进 Anki 显示字面内容，
    // 再导回也原样。真正的 Anki HTML 标记（如 <b>apple</b>）由 stripAnkiHtml 在导入侧去掉，见上面单测。
    const parsed = parseApkg(buildApkg("D", [item("<b>apple</b>", "苹果<br>一种水果 &amp; 食物", "An <i>apple</i> a day.")]));
    expect(parsed.notes[0].fields).toEqual({ Front: "<b>apple</b>", Back: "苹果<br>一种水果 &amp; 食物", Example: "An <i>apple</i> a day." });
  });

  it("导出文件结构符合 Anki schema 11：col ver=11、每条笔记一张新卡片、media 为 {}", () => {
    const entries = unzipSync(buildApkg("结构检查", items));
    expect(entries.get("media")).toBeDefined();
    expect(new TextDecoder().decode(entries.get("media")!)).toBe("{}");
    const { db, cleanup } = openDb(entries.get("collection.anki2")!);
    try {
      const col = db.prepare("SELECT ver, models, decks, dconf FROM col").get() as { ver: number; models: string; decks: string; dconf: string };
      expect(col.ver).toBe(11);
      const models = JSON.parse(col.models) as Record<string, { flds: { name: string }[] }>;
      expect(Object.values(models)[0].flds.map((f) => f.name)).toEqual(["Front", "Back", "Example"]);
      const decks = JSON.parse(col.decks) as Record<string, { name: string }>;
      expect(Object.values(decks).map((d) => d.name)).toContain("结构检查");
      expect(JSON.parse(col.dconf)).toHaveProperty("1");
      const notes = db.prepare("SELECT id, guid, mid, flds, sfld, csum FROM notes ORDER BY id").all() as { id: number; guid: string; mid: number; flds: string; sfld: string; csum: number }[];
      expect(notes).toHaveLength(3);
      expect(new Set(notes.map((n) => n.guid)).size).toBe(3);
      expect(notes[0].sfld).toBe("serendipity");
      expect(notes[0].csum).toBeGreaterThan(0);
      expect(notes[0].flds.split(FS)).toEqual(["serendipity", "意外发现美好事物的运气", "Finding this café was pure serendipity."]);
      const cards = db.prepare("SELECT nid, did, ord, type, queue, due FROM cards ORDER BY due").all() as { nid: number; did: number; ord: number; type: number; queue: number; due: number }[];
      expect(cards).toHaveLength(3);
      expect(cards.map((c) => c.nid)).toEqual(notes.map((n) => n.id));
      expect(cards.every((c) => c.type === 0 && c.queue === 0 && c.ord === 0)).toBe(true);
      expect(cards.map((c) => c.due)).toEqual([1, 2, 3]);
    } finally {
      cleanup();
    }
  });

  it("空词库导出抛错", () => {
    expect(() => buildApkg("空", [])).toThrow("词库是空的");
  });

  it("字段顺序打乱仍按字段名映射", () => {
    const parsed = parseApkg(buildApkg("D", items, { fields: ["Back", "Front", "Example"] }));
    expect(parsed.suggestedMapping).toEqual({ wordField: "Front", meaningField: "Back", exampleField: "Example" });
    const res = apkgNotesToWords(parsed.notes, parsed.suggestedMapping!);
    expect(res.matched.map((m) => m.word)).toEqual(["serendipity", "resilient"]);
  });

  it("自定义字段名：needsMapping，确认映射后仍能正确转词条", () => {
    const parsed = parseApkg(buildApkg("D", items, { fields: ["Field1", "Field2", "Field3"] }));
    expect(parsed.needsMapping).toBe(true);
    expect(parsed.suggestedMapping).toEqual({ wordField: "Field1", meaningField: "Field2", exampleField: "Field3" });
    const res = apkgNotesToWords(parsed.notes, parsed.suggestedMapping!);
    expect(res.matched.map((m) => m.word)).toEqual(["serendipity", "resilient"]);
    expect(res.unmatched).toEqual(["flibbertigibbet"]);
  });

  it("导出转义往返：< & 与 \\x1f 不破坏字段", () => {
    const parsed = parseApkg(buildApkg("D", [item("a<b", "x & y \u001fz", "see <this>")]));
    expect(parsed.notes[0].fields).toEqual({ Front: "a<b", Back: "x & y z", Example: "see <this>" });
  });

  it("超过 500 上限截断并报告数", () => {
    const many = Array.from({ length: 520 }, (_v, i) => item(`word${i}`, `释义${i}`));
    const parsed = parseApkg(buildApkg("大词库", many));
    expect(parsed.totalNotes).toBe(520);
    expect(parsed.truncated).toBe(20);
    expect(parsed.notes).toHaveLength(APKG_MAX_WORDS);
  });

  it("多模型：只取笔记最多的主模型，其余计数跳过", () => {
    const entries = unzipSync(buildApkg("D", items));
    const { db, file, cleanup } = openDb(entries.get("collection.anki2")!);
    const col = db.prepare("SELECT models FROM col").get() as { models: string };
    const models = JSON.parse(col.models) as Record<string, unknown>;
    const otherMid = 2222222222222;
    models[String(otherMid)] = { id: otherMid, flds: [{ name: "Q" }, { name: "A" }] };
    db.prepare("UPDATE col SET models = ?").run(JSON.stringify(models));
    const insert = db.prepare("INSERT INTO notes (id, guid, mid, mod, usn, tags, flds, sfld, csum, flags, data) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)");
    insert.run(9999999999991, "otherguid1", otherMid, 0, -1, "", `q1${FS}a1`, "q1", 1, 0, "");
    insert.run(9999999999992, "otherguid2", otherMid, 0, -1, "", `q2${FS}a2`, "q2", 2, 0, "");
    db.close();
    const rebuilt = zipSync([
      { name: "collection.anki2", data: readFileSync(file) },
      { name: "media", data: enc.encode("{}") },
    ]);
    cleanup();
    const parsed = parseApkg(rebuilt);
    expect(parsed.totalNotes).toBe(3);
    expect(parsed.skippedOtherModels).toBe(2);
    expect(parsed.fields).toEqual(["Front", "Back", "Example"]);
  });
});

describe("parseApkg 异常输入", () => {
  it("非 zip 抛错", () => {
    expect(() => parseApkg(enc.encode("hello"))).toThrow("不是有效的 .apkg");
  });

  it("zip 里没有 collection.anki2 抛错", () => {
    expect(() => parseApkg(zipSync([{ name: "media", data: enc.encode("{}") }]))).toThrow("找不到 collection.anki2");
  });

  it("collection.anki2 不是 SQLite 抛错", () => {
    const bad = zipSync([{ name: "collection.anki2", data: enc.encode("not sqlite") }]);
    expect(() => parseApkg(bad)).toThrow("不是有效的 .apkg");
  });

  it("超 5MB 抛错", () => {
    expect(() => parseApkg(new Uint8Array(5 * 1024 * 1024 + 1))).toThrow("文件过大");
  });

  it(".anki21 优先于 .anki2：并存时不读 dummy 占位笔记", () => {
    const real = buildApkg("真实词库", [item("apple", "苹果")]);
    const dummy = buildApkg("占位", [item("Please update to the latest Anki version", "请升级 Anki")]);
    const realEntries = unzipSync(real);
    const dummyEntries = unzipSync(dummy);
    const packed = zipSync([
      { name: "collection.anki21", data: realEntries.get("collection.anki2")! },
      { name: "collection.anki2", data: dummyEntries.get("collection.anki2")! },
      { name: "media", data: enc.encode("{}") },
    ]);
    const parsed = parseApkg(packed);
    expect(parsed.totalNotes).toBe(1);
    expect(parsed.notes[0].fields.Front).toBe("apple");
  });

  it("新版 .anki21b 词包明确报错，不静默读 dummy", () => {
    const dummy = buildApkg("占位", [item("Please update to the latest Anki version", "请升级 Anki")]);
    const dummyEntries = unzipSync(dummy);
    const packed = zipSync([
      { name: "meta", data: enc.encode("v2") },
      { name: "collection.anki21b", data: enc.encode("zstd-framed-sqlite") },
      { name: "collection.anki2", data: dummyEntries.get("collection.anki2")! },
      { name: "media", data: enc.encode("{}") },
    ]);
    expect(() => parseApkg(packed)).toThrow(/新版 Anki/);
  });

  it("只有 meta + dummy .anki2 时同样明确报错", () => {
    const dummy = buildApkg("占位", [item("Please update to the latest Anki version", "请升级 Anki")]);
    const dummyEntries = unzipSync(dummy);
    const packed = zipSync([
      { name: "meta", data: enc.encode("v2") },
      { name: "collection.anki2", data: dummyEntries.get("collection.anki2")! },
    ]);
    expect(() => parseApkg(packed)).toThrow(/新版 Anki/);
  });

  it("填空（Cloze）模型明确报错", () => {
    const entries = unzipSync(buildApkg("D", [item("apple", "苹果")]));
    const { db, file, cleanup } = openDb(entries.get("collection.anki2")!);
    const col = db.prepare("SELECT models FROM col").get() as { models: string };
    const models = JSON.parse(col.models) as Record<string, { type?: number }>;
    Object.values(models)[0].type = 1;
    db.prepare("UPDATE col SET models = ?").run(JSON.stringify(models));
    db.close();
    const rebuilt = zipSync([
      { name: "collection.anki2", data: readFileSync(file) },
      { name: "media", data: enc.encode("{}") },
    ]);
    cleanup();
    expect(() => parseApkg(rebuilt)).toThrow(/填空/);
  });

  it("笔记的模型在 col.models 里找不到时报模型定义损坏", () => {
    const entries = unzipSync(buildApkg("D", [item("apple", "苹果")]));
    const { db, file, cleanup } = openDb(entries.get("collection.anki2")!);
    db.prepare("UPDATE col SET models = ?").run("{}");
    db.close();
    const rebuilt = zipSync([
      { name: "collection.anki2", data: readFileSync(file) },
      { name: "media", data: enc.encode("{}") },
    ]);
    cleanup();
    expect(() => parseApkg(rebuilt)).toThrow(/模型定义损坏/);
  });

  it("col.models 是 JSON null 时报模型定义损坏（不抛裸 TypeError）", () => {
    const entries = unzipSync(buildApkg("D", [item("apple", "苹果")]));
    const { db, file, cleanup } = openDb(entries.get("collection.anki2")!);
    db.prepare("UPDATE col SET models = ?").run("null");
    db.close();
    const rebuilt = zipSync([
      { name: "collection.anki2", data: readFileSync(file) },
      { name: "media", data: enc.encode("{}") },
    ]);
    cleanup();
    expect(() => parseApkg(rebuilt)).toThrow(/模型定义损坏/);
  });

  it("0 条笔记的空包报“这个词包里没有笔记”", () => {
    const entries = unzipSync(buildApkg("D", [item("apple", "苹果")]));
    const { db, file, cleanup } = openDb(entries.get("collection.anki2")!);
    db.prepare("DELETE FROM notes").run();
    db.prepare("DELETE FROM cards").run();
    db.close();
    const rebuilt = zipSync([
      { name: "collection.anki2", data: readFileSync(file) },
      { name: "media", data: enc.encode("{}") },
    ]);
    cleanup();
    expect(() => parseApkg(rebuilt)).toThrow(/这个词包里没有笔记/);
  });

  it("zip 炸弹谎报大小：.apkg 层透传“zip 条目过大”而不是“无法解压”", () => {
    // 25MB 全零：压缩后只有约 25KB，中央目录谎称解压后 100 字节；默认单条上限 20MB，inflate 时触发
    const packed = zipSync([{ name: "collection.anki2", data: new Uint8Array(25 * 1024 * 1024) }]);
    const buf = new Uint8Array(packed);
    const view = new DataView(buf.buffer);
    let eocd = -1;
    for (let i = buf.length - 22; i >= 0; i--) {
      if (view.getUint32(i, true) === 0x06054b50) {
        eocd = i;
        break;
      }
    }
    expect(eocd).toBeGreaterThan(0);
    const cdOffset = view.getUint32(eocd + 16, true);
    view.setUint32(cdOffset + 24, 100, true);
    expect(() => parseApkg(buf)).toThrow(/zip 条目过大/);
  });

  it("collection.anki21 同样能读，额外媒体文件被忽略", () => {
    const packed = buildApkg("D", [item("apple", "苹果")]);
    const entries = unzipSync(packed);
    const rebuilt = zipSync([
      { name: "collection.anki21", data: entries.get("collection.anki2")! },
      { name: "media", data: enc.encode('{"0":"pic.jpg"}') },
      { name: "0", data: enc.encode("fake-image-bytes") },
    ]);
    const parsed = parseApkg(rebuilt);
    expect(parsed.totalNotes).toBe(1);
    expect(parsed.notes[0].fields.Front).toBe("apple");
  });
});

describe("apkgNotesToWords 细节", () => {
  const mapping = { wordField: "Front", meaningField: "Back", exampleField: "Example" };
  it("空词 / 过长词进 errors，文件内重复只计一次", () => {
    const res = apkgNotesToWords(
      [
        { fields: { Front: "", Back: "有释义无词", Example: "" } },
        { fields: { Front: "a".repeat(65), Back: "太长", Example: "" } },
        { fields: { Front: "Apple", Back: "苹果", Example: "" } },
        { fields: { Front: "apple", Back: "苹果2", Example: "" } },
      ],
      mapping,
    );
    expect(res.errors).toHaveLength(2);
    expect(res.matched).toHaveLength(1);
    expect(res.duplicatesInBatch).toBe(1);
  });
});
