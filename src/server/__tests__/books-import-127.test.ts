import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { deflateRawSync } from "node:zlib";
import { sql } from "drizzle-orm";
import { eq } from "drizzle-orm";
import { db, pool } from "@/db";
import { books, chapters } from "@/db/schema";
import { createUserAccount } from "../auth";
import { ensureSeeded, resetSeededFlagForTest } from "../player";
import { __setUserForTest } from "../test-session";
import { getBook, getBookChapterView, importMyBooks, listBooks, MAX_BOOK_FILE_BYTES } from "../books";
import { POST } from "@/app/api/books/import/route";

/**
 * Issue #127：用户批量导入英文书（EPUB/TXT，一次最多 3 本，单本 ≤50MB）。
 * 跑在独立测试库上；每次用例前清空并重建种子用户（books.test.ts 同款）。
 */

async function resetDb() {
  await ensureSeeded();
  await db.execute(
    sql`truncate table review_logs, word_progress, study_sessions, daily_stats, task_claims, achievements, buildings, words, decks, players, explorations, exploration_events, player_quests, inventory, purchases, region_progress, article_deliveries, article_highlights, article_notes, island_raids, articles, word_audio, dictionary_entries, word_examples, sessions, users, book_notes, book_highlights, book_progress, chapters, books restart identity cascade`,
  );
  resetSeededFlagForTest();
  __setUserForTest(null);
}

// 与 books.test.ts 同款最小 ZIP 构造器（测试内自包含）
const CRC_TABLE = (() => {
  const table = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c;
  }
  return table;
})();

function crc32(buf: Buffer): number {
  let c = 0xffffffff;
  for (const b of buf) c = CRC_TABLE[(c ^ b) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function makeZip(entries: [string, string, boolean][]): Buffer {
  const localParts: Buffer[] = [];
  const centralParts: Buffer[] = [];
  let offset = 0;
  for (const [name, content, deflate] of entries) {
    const data = Buffer.from(content, "utf-8");
    const raw = deflate ? deflateRawSync(data) : data;
    const nameBuf = Buffer.from(name, "utf-8");
    const crc = crc32(data);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x0800, 6);
    local.writeUInt16LE(deflate ? 8 : 0, 8);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(raw.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    localParts.push(local, nameBuf, raw);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0x0800, 8);
    central.writeUInt16LE(deflate ? 8 : 0, 10);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(raw.length, 20);
    central.writeUInt32LE(data.length, 24);
    central.writeUInt16LE(nameBuf.length, 28);
    central.writeUInt32LE(offset, 42);
    centralParts.push(central, nameBuf);
    offset += local.length + nameBuf.length + raw.length;
  }
  const centralStart = offset;
  const centralSize = centralParts.reduce((n, p) => n + p.length, 0);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralSize, 12);
  eocd.writeUInt32LE(centralStart, 16);
  return Buffer.concat([...localParts, ...centralParts, eocd]);
}

/** 两章 EPUB：spine 顺序 chap1 → chap2，作者取自 OPF */
function makeEpubBuffer(): Buffer {
  const container = `<?xml version="1.0"?>
<container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container">
  <rootfiles><rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/></rootfiles>
</container>`;
  const opf = `<?xml version="1.0" encoding="UTF-8"?>
<package xmlns="http://www.idpf.org/2007/opf" version="3.0">
  <metadata xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:title>Two Tales</dc:title><dc:creator>Jane Tester</dc:creator></metadata>
  <manifest><item id="c1" href="chap1.xhtml" media-type="application/xhtml+xml"/><item id="c2" href="chap2.xhtml" media-type="application/xhtml+xml"/></manifest>
  <spine><itemref idref="c1"/><itemref idref="c2"/></spine>
</package>`;
  const chap1 = `<?xml version="1.0" encoding="UTF-8"?>
<html xmlns="http://www.w3.org/1999/xhtml"><head><title>Opening</title></head>
<body><p>Once upon a time, there was a small island.</p><p>People came to learn words there.</p></body></html>`;
  const chap2 = `<?xml version="1.0" encoding="UTF-8"?>
<html xmlns="http://www.w3.org/1999/xhtml"><head><title>Leaving</title></head>
<body><p>One day they sailed away, carrying the words with them.</p></body></html>`;
  return makeZip([
    ["META-INF/container.xml", container, false],
    ["OEBPS/content.opf", opf, true],
    ["OEBPS/chap1.xhtml", chap1, true],
    ["OEBPS/chap2.xhtml", chap2, true],
  ]);
}

/** 两章 TXT：每章 2 段（books.test.ts 同款） */
function twoChapterTxt(): string {
  const para = (label: string) => `${label} ` + "The island was quiet in the morning light, and the learners walked slowly along the shore. ".repeat(14);
  return ["第 1 章 到来", "", para("First chapter."), "", para("Still first chapter."), "", "第 2 章 离开", "", para("Second chapter."), "", para("Still second chapter.")].join("\n");
}

describe("批量导入（Issue #127）", () => {
  beforeEach(async () => {
    await resetDb();
    await ensureSeeded();
    const user = await createUserAccount("importer", "test123456");
    __setUserForTest(user.id);
  });

  it("TXT 批量：一次 2 本，章节与归属正确", async () => {
    const { results } = await importMyBooks([
      { filename: "island-one.txt", title: "Island One", author: "Tester", data: Buffer.from(twoChapterTxt(), "utf-8") },
      { filename: "island-two.txt", title: "Island Two", data: Buffer.from(twoChapterTxt(), "utf-8") },
    ]);
    expect(results).toHaveLength(2);
    expect(results[0]).toMatchObject({ filename: "island-one.txt", ok: true, title: "Island One", chapterCount: 2 });
    expect(results[1]).toMatchObject({ filename: "island-two.txt", ok: true, chapterCount: 2 });
    const mine = await listBooks();
    expect(mine).toHaveLength(2);
    expect(mine.every((b) => b.ownedByMe && b.source === "txt")).toBe(true);
  });

  it("EPUB 批量：spine 顺序与标题保留，作者取自 OPF", async () => {
    const { results } = await importMyBooks([{ filename: "tales.epub", data: makeEpubBuffer() }]);
    expect(results).toHaveLength(1);
    expect(results[0]).toMatchObject({ ok: true, title: "tales", chapterCount: 2 });
    const bookId = (results[0] as { bookId: number }).bookId;
    const got = await getBook(bookId);
    expect(got?.book.author).toBe("Jane Tester");
    expect(got?.book.source).toBe("epub");
    expect(got?.chapters.map((c) => c.title)).toEqual(["Opening", "Leaving"]);
    const rows = await db.select().from(chapters).where(eq(chapters.bookId, bookId));
    expect(rows[0].paragraphs).toEqual(["Once upon a time, there was a small island.", "People came to learn words there."]);
  });

  it("混合批次：TXT + EPUB 都成功", async () => {
    const { results } = await importMyBooks([
      { filename: "a.txt", data: Buffer.from(twoChapterTxt(), "utf-8") },
      { filename: "b.epub", data: makeEpubBuffer() },
    ]);
    expect(results.filter((r) => r.ok)).toHaveLength(2);
    expect(await db.select().from(books)).toHaveLength(2);
  });

  it("0 本与 4 本：整批拒绝", async () => {
    await expect(importMyBooks([])).rejects.toThrow("请至少选择一本书");
    const four = Array.from({ length: 4 }, (_, i) => ({ filename: `b${i}.txt`, data: Buffer.from("第 1 章\n\nSome text here.", "utf-8") }));
    await expect(importMyBooks(four)).rejects.toThrow("一次最多导入 3 本书");
    expect(await db.select().from(books)).toHaveLength(0);
  });

  it("超大文件：单本失败不影响其它本", async () => {
    const big = Buffer.alloc(MAX_BOOK_FILE_BYTES + 1, "a");
    const { results } = await importMyBooks([
      { filename: "huge.txt", data: big },
      { filename: "ok.txt", data: Buffer.from(twoChapterTxt(), "utf-8") },
    ]);
    expect(results[0]).toMatchObject({ filename: "huge.txt", ok: false });
    expect((results[0] as { error: string }).error).toContain("50MB");
    expect(results[1]).toMatchObject({ filename: "ok.txt", ok: true, chapterCount: 2 });
    expect(await db.select().from(books)).toHaveLength(1);
  });

  it("无效 EPUB / .pdf：逐本报错，其它本照常入库", async () => {
    const { results } = await importMyBooks([
      { filename: "bad.epub", data: Buffer.from("hello", "utf-8") },
      { filename: "notes.pdf", data: Buffer.from("not a book", "utf-8") },
      { filename: "ok.txt", data: Buffer.from(twoChapterTxt(), "utf-8") },
    ]);
    // bad.epub 在解析处失败，.pdf 在扩展名校验处失败，ok.txt 成功
    expect(results).toHaveLength(3);
    expect(results[0].ok).toBe(false);
    expect((results[0] as { error: string }).error).toContain("EPUB");
    expect(results[1]).toMatchObject({ ok: false });
    expect((results[1] as { error: string }).error).toContain("只支持 .txt / .epub 文件");
    expect(results[2]).toMatchObject({ ok: true });
    expect(await db.select().from(books)).toHaveLength(1);
  });

  it("空 TXT：逐本报错", async () => {
    const { results } = await importMyBooks([{ filename: "empty.txt", data: Buffer.from("   ", "utf-8") }]);
    expect(results).toHaveLength(1);
    expect(results[0]).toMatchObject({ ok: false });
    expect((results[0] as { error: string }).error).toContain("内容为空");
    expect(await db.select().from(books)).toHaveLength(0);
  });

  it("标题默认文件名，显式标题优先，作者落库", async () => {
    const { results } = await importMyBooks([
      { filename: "My Book.txt", data: Buffer.from(twoChapterTxt(), "utf-8") },
      { filename: "other.txt", title: "Given Title", author: "Someone", data: Buffer.from(twoChapterTxt(), "utf-8") },
    ]);
    expect(results[0]).toMatchObject({ ok: true, title: "My Book" });
    expect(results[1]).toMatchObject({ ok: true, title: "Given Title" });
    const mine = await listBooks();
    expect(mine.find((b) => b.title === "Given Title")?.author).toBe("Someone");
  });

  it("用户隔离：别人的书看不见", async () => {
    const { results } = await importMyBooks([{ filename: "mine.txt", data: Buffer.from(twoChapterTxt(), "utf-8") }]);
    const bookId = (results[0] as { bookId: number }).bookId;
    const other = await createUserAccount("otheruser", "test123456");
    __setUserForTest(other.id);
    expect(await listBooks()).toHaveLength(0);
    expect(await getBook(bookId)).toBeNull();
    expect(await getBookChapterView(bookId, 0)).toBeNull();
  });

  it(
    "超大章节数：14000 章 TXT 一次写入不超参数上限（评审 must-fix 1）",
    { timeout: 120000 },
    async () => {
      const lines: string[] = [];
      for (let i = 1; i <= 14000; i++) lines.push(`第 ${i} 章`, "", "一小段正文内容。", "");
      const { results } = await importMyBooks([{ filename: "big.txt", data: Buffer.from(lines.join("\n"), "utf-8") }]);
      expect(results[0]).toMatchObject({ ok: true, chapterCount: 14000 });
      const [book] = await db.select().from(books);
      expect(book.totalChapters).toBe(14000);
      const count = await db.select({ n: sql<number>`count(*)` }).from(chapters);
      expect(Number(count[0].n)).toBe(14000);
    },
  );

  it("数据库错误不回传 SQL/原文：只给通用文案（评审 must-fix 2）", async () => {
    const spy = vi.spyOn(db, "transaction").mockRejectedValueOnce(new Error('insert into "chapters" ("book_id") values (1) -- 阅读理解机密'));
    try {
      const { results } = await importMyBooks([{ filename: "a.txt", data: Buffer.from(twoChapterTxt(), "utf-8") }]);
      expect(results[0]).toMatchObject({ ok: false, error: "导入失败，请稍后重试" });
      expect((results[0] as { error: string }).error).not.toContain("机密");
    } finally {
      spy.mockRestore();
    }
    expect(await db.select().from(books)).toHaveLength(0);
  });

  it("非字符串标题/作者：逐本中文报错（评审 must-fix 4）", async () => {
    const { results } = await importMyBooks([
      { filename: "a.txt", title: 123 as unknown as string, data: Buffer.from(twoChapterTxt(), "utf-8") },
      { filename: "b.txt", author: { x: 1 } as unknown as string, data: Buffer.from(twoChapterTxt(), "utf-8") },
    ]);
    expect(results[0]).toMatchObject({ ok: false, error: "标题无效" });
    expect(results[1]).toMatchObject({ ok: false, error: "作者无效" });
    expect(await db.select().from(books)).toHaveLength(0);
  });

  it("0 字节 EPUB / 无扩展名文件名：逐本报错（评审 must-fix 6d）", async () => {
    const { results } = await importMyBooks([
      { filename: "empty.epub", data: Buffer.alloc(0) },
      { filename: "noext", data: Buffer.from(twoChapterTxt(), "utf-8") },
    ]);
    expect(results[0].ok).toBe(false);
    expect((results[0] as { error: string }).error).toContain("EPUB");
    expect(results[1]).toMatchObject({ ok: false, error: "只支持 .txt / .epub 文件" });
    expect(await db.select().from(books)).toHaveLength(0);
  });

  it("重复上传同一本书：允许，两本都入库（评审 must-fix 6e）", async () => {
    const file = { filename: "dup.txt", data: Buffer.from(twoChapterTxt(), "utf-8") };
    const { results } = await importMyBooks([file, { ...file }]);
    expect(results.filter((r) => r.ok)).toHaveLength(2);
    expect((results[0] as { bookId: number }).bookId).not.toBe((results[1] as { bookId: number }).bookId);
    expect(await db.select().from(books)).toHaveLength(2);
  });
});

describe("导入路由（Issue #127）", () => {
  beforeEach(async () => {
    await resetDb();
    await ensureSeeded();
    const user = await createUserAccount("importer", "test123456");
    __setUserForTest(user.id);
  });

  function postImport(
    files: { name: string; data: Buffer; type?: string }[],
    meta?: { title?: string; author?: string }[],
    origin?: string,
  ) {
    const form = new FormData();
    for (const f of files) form.append("file", new File([Uint8Array.from(f.data)], f.name, { type: f.type ?? "application/octet-stream" }));
    if (meta !== undefined) form.append("meta", JSON.stringify(meta));
    return POST(
      new Request("http://localhost/api/books/import", {
        method: "POST",
        headers: origin ? { Origin: origin } : {},
        body: form,
      }) as never,
    );
  }

  it("未登录 → 401", async () => {
    __setUserForTest(null);
    const res = await postImport([{ name: "a.txt", data: Buffer.from("第 1 章\n\nText.", "utf-8") }]);
    expect(res.status).toBe(401);
    expect((await res.json()) as { ok: boolean }).toEqual({ ok: false, error: "请先登录" });
  });

  it("跨站 Origin → 403", async () => {
    const res = await postImport([{ name: "a.txt", data: Buffer.from("第 1 章\n\nText.", "utf-8") }], undefined, "https://evil.example");
    expect(res.status).toBe(403);
  });

  it("正常批量 → 200，逐本结果", async () => {
    const res = await postImport(
      [
        { name: "a.txt", data: Buffer.from(twoChapterTxt(), "utf-8") },
        { name: "b.epub", data: makeEpubBuffer() },
      ],
      [{ title: "A Book" }, {}],
      "http://localhost",
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as { ok: boolean; results: { ok: boolean; title?: string; chapterCount?: number }[] };
    expect(body.ok).toBe(true);
    expect(body.results).toHaveLength(2);
    expect(body.results[0]).toMatchObject({ ok: true, title: "A Book", chapterCount: 2 });
    expect(body.results[1]).toMatchObject({ ok: true, chapterCount: 2 });
  });

  it("4 本 → 400", async () => {
    const files = Array.from({ length: 4 }, (_, i) => ({ name: `b${i}.txt`, data: Buffer.from("第 1 章\n\nText.", "utf-8") }));
    const res = await postImport(files);
    expect(res.status).toBe(400);
    expect(((await res.json()) as { error: string }).error).toContain("一次最多导入 3 本书");
  });

  it(".pdf 混在批次里 → 200，坏文件逐本报错、好文件照常入库（评审 must-fix 3）", async () => {
    const res = await postImport([
      { name: "notes.pdf", data: Buffer.from("x", "utf-8") },
      { name: "ok.txt", data: Buffer.from(twoChapterTxt(), "utf-8") },
    ]);
    expect(res.status).toBe(200);
    const body = (await res.json()) as { ok: boolean; results: { ok: boolean; error?: string }[] };
    expect(body.ok).toBe(true);
    expect(body.results[0]).toMatchObject({ ok: false });
    expect(body.results[0].error).toContain("只支持 .txt / .epub 文件");
    expect(body.results[1]).toMatchObject({ ok: true });
    expect(await db.select().from(books)).toHaveLength(1);
  });

  it("超大文件混在批次里 → 200，好文件照常入库（评审 must-fix 3）", async () => {
    const res = await postImport([
      { name: "huge.txt", data: Buffer.alloc(MAX_BOOK_FILE_BYTES + 1, "a") },
      { name: "ok.txt", data: Buffer.from(twoChapterTxt(), "utf-8") },
    ]);
    expect(res.status).toBe(200);
    const body = (await res.json()) as { ok: boolean; results: { ok: boolean; error?: string }[] };
    expect(body.results[0].ok).toBe(false);
    expect(body.results[0].error).toContain("50MB");
    expect(body.results[1]).toMatchObject({ ok: true });
    expect(await db.select().from(books)).toHaveLength(1);
  });

  it("meta 含非字符串标题 → 400（评审 must-fix 4）", async () => {
    const form = new FormData();
    form.append("file", new File([Uint8Array.from(Buffer.from(twoChapterTxt(), "utf-8"))], "a.txt"));
    form.append("meta", JSON.stringify([{ title: 123 }]));
    const res = await POST(new Request("http://localhost/api/books/import", { method: "POST", body: form }) as never);
    expect(res.status).toBe(400);
    expect(((await res.json()) as { error: string }).error).toContain("导入信息格式错误");
  });

  it("0 字节 EPUB → 200 逐本报错（评审 must-fix 6d）", async () => {
    const res = await postImport([{ name: "empty.epub", data: Buffer.alloc(0) }]);
    expect(res.status).toBe(200);
    const body = (await res.json()) as { results: { ok: boolean; error?: string }[] };
    expect(body.results[0].ok).toBe(false);
    expect(body.results[0].error).toContain("EPUB");
  });

  it("meta 长度不一致 → 400", async () => {
    const res = await postImport([{ name: "a.txt", data: Buffer.from("第 1 章\n\nText.", "utf-8") }], [{}, {}]);
    expect(res.status).toBe(400);
    expect(((await res.json()) as { error: string }).error).toContain("导入信息与文件数量不一致");
  });
});

// 文件级收尾：两个 describe 共用一个连接池，只在这里关闭一次
//（各 describe 自带 afterAll(pool.end()) 会让后一个 describe 拿不到连接）。
afterAll(async () => {
  await resetDb();
  await pool.end();
});
