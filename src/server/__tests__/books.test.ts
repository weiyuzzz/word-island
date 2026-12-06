import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { deflateRawSync } from "node:zlib";
import { sql } from "drizzle-orm";
import { eq } from "drizzle-orm";
import { db, pool } from "@/db";
import { bookHighlights, bookNotes, bookProgress, books, chapters } from "@/db/schema";
import { createUserAccount } from "../auth";
import { ensureSeeded, getPlayer, resetSeededFlagForTest } from "../player";
import { __setUserForTest } from "../test-session";
import {
  createBook,
  deleteBook,
  deleteBookNote,
  finishBook,
  getBook,
  getBookChapterView,
  listBooks,
  removeBookHighlight,
  saveBookHighlight,
  saveBookNote,
  saveBookProgress,
} from "../books";

/**
 * Issue #126：书籍创建 / 章节切分落库 / 进度续读 / 读完领奖 / 高亮笔记 / 删除级联 / 用户隔离。
 * 跑在独立测试库上；每次用例前清空并重建种子用户（flow.test.ts 同款）。
 */

async function resetDb() {
  await ensureSeeded();
  // 须覆盖种子写入的全部表：decks 无指向 users 的外键，TRUNCATE ... CASCADE
  // 从 users 级联不到它，漏列会导致下一用例重建种子时 decks_user_slug_idx 冲突
  await db.execute(
    sql`truncate table review_logs, word_progress, study_sessions, daily_stats, task_claims, achievements, buildings, words, decks, players, explorations, exploration_events, player_quests, inventory, purchases, region_progress, article_deliveries, article_highlights, article_notes, island_raids, articles, word_audio, dictionary_entries, word_examples, sessions, users, book_notes, book_highlights, book_progress, chapters, books restart identity cascade`,
  );
  resetSeededFlagForTest();
  __setUserForTest(null);
}

// 与 lib/reading/__tests__/chapters.test.ts 同款最小 ZIP 构造器（测试内自包含）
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

function makeEpubBase64(): string {
  const container = `<?xml version="1.0"?>
<container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container">
  <rootfiles><rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/></rootfiles>
</container>`;
  const opf = `<?xml version="1.0" encoding="UTF-8"?>
<package xmlns="http://www.idpf.org/2007/opf" version="3.0">
  <metadata xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:title>Epub Tales</dc:title><dc:creator>Jane Tester</dc:creator></metadata>
  <manifest><item id="c1" href="chap1.xhtml" media-type="application/xhtml+xml"/></manifest>
  <spine><itemref idref="c1"/></spine>
</package>`;
  const chap1 = `<?xml version="1.0" encoding="UTF-8"?>
<html xmlns="http://www.w3.org/1999/xhtml"><head><title>Opening</title></head>
<body><p>Once upon a time, there was a small island.</p><p>People came to learn words there.</p></body></html>`;
  return makeZip([
    ["META-INF/container.xml", container, false],
    ["OEBPS/content.opf", opf, true],
    ["OEBPS/chap1.xhtml", chap1, true],
  ]).toString("base64");
}

/** 两章 TXT：每章 2 段，每段约 900 字，便于断点与“未到最后一章”断言 */
function twoChapterTxt(): string {
  const para = (label: string) => `${label} ` + "The island was quiet in the morning light, and the learners walked slowly along the shore. ".repeat(14);
  return ["第 1 章 到来", "", para("First chapter."), "", para("Still first chapter."), "", "第 2 章 离开", "", para("Second chapter."), "", para("Still second chapter.")].join("\n");
}

describe("书籍模型（Issue #126）", () => {
  beforeEach(async () => {
    await resetDb();
    await ensureSeeded();
    const user = await createUserAccount("booktester", "test123456");
    __setUserForTest(user.id);
  });

  afterAll(async () => {
    await resetDb();
    await pool.end();
  });

  it("TXT 创建：书 + 章节落库，章名与段落完整", async () => {
    const { bookId, chapterCount } = await createBook({ title: "My Island Book", author: "Tester", format: "txt", content: twoChapterTxt() });
    expect(chapterCount).toBe(2);
    const got = await getBook(bookId);
    expect(got?.book.title).toBe("My Island Book");
    expect(got?.book.totalChapters).toBe(2);
    expect(got?.book.wordCount).toBeGreaterThan(100);
    expect(got?.chapters.map((c) => c.title)).toEqual(["第 1 章 到来", "第 2 章 离开"]);
    const rows = await db.select().from(chapters).where(eq(chapters.bookId, bookId));
    expect(rows).toHaveLength(2);
    expect(rows[0].paragraphs).toHaveLength(2);
  });

  it("EPUB 创建：spine 章节结构保留，作者取自 OPF", async () => {
    const { bookId, chapterCount } = await createBook({ title: "Epub Tales", format: "epub", content: makeEpubBase64() });
    expect(chapterCount).toBe(1);
    const got = await getBook(bookId);
    expect(got?.book.author).toBe("Jane Tester");
    expect(got?.book.source).toBe("epub");
    expect(got?.chapters[0].title).toBe("Opening");
    const view = await getBookChapterView(bookId, 0);
    expect(view?.article.paragraphs).toEqual(["Once upon a time, there was a small island.", "People came to learn words there."]);
  });

  it("创建校验：空文本与无效 EPUB 拒绝", async () => {
    await expect(createBook({ title: "Empty", format: "txt", content: "   " })).rejects.toThrow("内容为空");
    await expect(createBook({ title: "Bad", format: "epub", content: Buffer.from("hello").toString("base64") })).rejects.toThrow("不是有效的 EPUB 文件");
    await expect(createBook({ title: "  ", format: "txt", content: "some text" })).rejects.toThrow("书名");
  });

  it("进度只前进不回退，退出后可断点续读", async () => {
    const { bookId } = await createBook({ title: "Resume Book", format: "txt", content: twoChapterTxt() });
    await saveBookProgress(bookId, 0, 1, 30);
    await saveBookProgress(bookId, 1, 0, 30);
    // 回到第 0 章写进度：章节不回退
    await saveBookProgress(bookId, 0, 0, 10);
    const got = await getBook(bookId);
    expect(got?.book.progress?.chapterIndex).toBe(1);
    expect(got?.book.progress?.paragraphIndex).toBe(0);
    expect(got?.book.progress?.readSeconds).toBe(70);
    // 续读视图回到第 1 章第 0 段
    const view = await getBookChapterView(bookId, 1);
    expect(view?.progressParagraph).toBe(0);
    expect(view?.book.chapterTitle).toBe("第 2 章 离开");
    expect(view?.book.totalChapters).toBe(2);
  });

  it("读完领奖：未到最后一章拒绝；到最后一章发奖且只发一次", async () => {
    const { bookId } = await createBook({ title: "Finish Book", format: "txt", content: twoChapterTxt() });
    await saveBookProgress(bookId, 0, 1, 30);
    await expect(finishBook(bookId)).rejects.toThrow("还没读到最后一章");
    // 全书约 960 词，防刷下限约 144 秒：单次最多记 30 秒，累计 7 次
    await saveBookProgress(bookId, 1, 1, 30);
    for (let i = 0; i < 6; i++) await saveBookProgress(bookId, 1, 1, 30);
    const before = await getPlayer();
    const result = await finishBook(bookId);
    expect(result.coins).toBe(150);
    expect(result.xp).toBe(50);
    expect((await getPlayer()).coins).toBe(before.coins + 150);
    const got = await getBook(bookId);
    expect(got?.book.progress?.status).toBe("finished");
    await expect(finishBook(bookId)).rejects.toThrow("已经读完");
  });

  it("读完防刷：时长不足拒绝", async () => {
    const { bookId } = await createBook({ title: "Short Read", format: "txt", content: "第 1 章\n\nA short paragraph here." });
    await saveBookProgress(bookId, 0, 0, 10);
    await expect(finishBook(bookId)).rejects.toThrow("阅读时长有点短");
  });

  it("高亮与笔记在书籍章节上可用，删除生效", async () => {
    const { bookId } = await createBook({ title: "Notes Book", format: "txt", content: twoChapterTxt() });
    const view0 = await getBookChapterView(bookId, 0);
    const firstPara = view0!.article.paragraphs[0];
    const hl = await saveBookHighlight({ bookId, chapterIndex: 0, paragraphIndex: 0, startOffset: 0, endOffset: 5, color: "sun" });
    expect(hl.id).toBeGreaterThan(0);
    // 同一选区改色不产生新行
    const hl2 = await saveBookHighlight({ bookId, chapterIndex: 0, paragraphIndex: 0, startOffset: 0, endOffset: 5, color: "leaf" });
    expect(hl2.id).toBe(hl.id);
    const note = await saveBookNote({
      bookId,
      chapterIndex: 0,
      paragraphIndex: 0,
      startOffset: 0,
      endOffset: 5,
      quote: firstPara.slice(0, 5),
      noteType: "phrase",
      content: "章节笔记",
      tags: ["test"],
    });
    expect(note.id).toBeGreaterThan(0);
    const view = await getBookChapterView(bookId, 0);
    expect(view?.highlights).toHaveLength(1);
    expect(view?.highlights[0].color).toBe("leaf");
    expect(view?.notes).toHaveLength(1);
    expect(view?.notes[0].content).toBe("章节笔记");
    await removeBookHighlight(hl.id);
    await deleteBookNote(note.id);
    const after = await getBookChapterView(bookId, 0);
    expect(after?.highlights).toHaveLength(0);
    expect(after?.notes).toHaveLength(0);
    const hlRows = await db.select().from(bookHighlights);
    const noteRows = await db.select().from(bookNotes);
    expect(hlRows).toHaveLength(0);
    expect(noteRows).toHaveLength(0);
  });

  it("删除书籍级联删除章节与进度", async () => {
    const { bookId } = await createBook({ title: "Delete Me", format: "txt", content: twoChapterTxt() });
    await saveBookProgress(bookId, 0, 0, 30);
    await deleteBook(bookId);
    expect(await getBook(bookId)).toBeNull();
    expect(await db.select().from(chapters).where(eq(chapters.bookId, bookId))).toHaveLength(0);
    expect(await db.select().from(bookProgress).where(eq(bookProgress.bookId, bookId))).toHaveLength(0);
  });

  it("用户隔离：别人的私有书看不见、删不掉；系统书人人可见", async () => {
    const { bookId } = await createBook({ title: "Private Book", format: "txt", content: twoChapterTxt() });
    const [systemBook] = await db
      .insert(books)
      .values({ userId: null, title: "System Book", author: "Admin", source: "system", totalChapters: 1, wordCount: 10, level: 3 })
      .returning({ id: books.id });
    await db.insert(chapters).values({ bookId: systemBook.id, chapterIndex: 0, title: "第 1 章", paragraphs: ["System content."], wordCount: 2 });
    // 书架只列自己的 + 系统书
    expect((await listBooks()).map((b) => b.title).sort()).toEqual(["Private Book", "System Book"]);
    // 换一个用户
    const other = await createUserAccount("bookother", "test123456");
    __setUserForTest(other.id);
    expect((await listBooks()).map((b) => b.title)).toEqual(["System Book"]);
    expect(await getBook(bookId)).toBeNull();
    expect(await getBookChapterView(bookId, 0)).toBeNull();
    await expect(deleteBook(bookId)).rejects.toThrow("书籍不存在");
    expect(await getBook(systemBook.id)).not.toBeNull();
    // 高亮 / 笔记同样不可写到别人的私有书上（也不得以“摘录不一致”泄露章节内容）
    await expect(
      saveBookHighlight({ bookId, chapterIndex: 0, paragraphIndex: 0, startOffset: 0, endOffset: 5, color: "sun" }),
    ).rejects.toThrow("书籍不存在");
    await expect(
      saveBookNote({
        bookId,
        chapterIndex: 0,
        paragraphIndex: 0,
        startOffset: 0,
        endOffset: 5,
        quote: "First",
        noteType: "phrase",
        content: "x",
        tags: [],
      }),
    ).rejects.toThrow("书籍不存在");
    expect(await db.select().from(bookHighlights)).toHaveLength(0);
    expect(await db.select().from(bookNotes)).toHaveLength(0);
  });

  it("大文件：超过 1MB 的 TXT 与 EPUB 可创建（bodySizeLimit 15mb 覆盖）", async () => {
    // TXT：1.1MB 正文（zod 上限 2M 字符内、Next 默认 1MB 上限外）
    const bigPara = "The island was quiet in the morning light, and the learners walked slowly along the shore. ".repeat(800);
    const bigTxt = Array.from({ length: 16 }, () => bigPara).join("\n\n");
    expect(bigTxt.length).toBeGreaterThan(1_000_000);
    const txt = await createBook({ title: "Big TXT", format: "txt", content: bigTxt });
    expect(txt.chapterCount).toBeGreaterThan(1);
    expect((await getBook(txt.bookId))?.book.wordCount).toBeGreaterThan(100_000);
    // EPUB：stored（不压缩）1.2MB 章节 → base64 约 1.6MB，同样在默认 1MB 上限外
    const bigXhtml = `<?xml version="1.0" encoding="UTF-8"?>
<html xmlns="http://www.w3.org/1999/xhtml"><head><title>Big Chapter</title></head>
<body><p>${"The island was quiet in the morning light. ".repeat(30000)}</p></body></html>`;
    const container = `<?xml version="1.0"?>
<container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container">
  <rootfiles><rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/></rootfiles>
</container>`;
    const opf = `<?xml version="1.0" encoding="UTF-8"?>
<package xmlns="http://www.idpf.org/2007/opf" version="3.0">
  <metadata xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:title>Big Epub</dc:title></metadata>
  <manifest><item id="c1" href="chap1.xhtml" media-type="application/xhtml+xml"/></manifest>
  <spine><itemref idref="c1"/></spine>
</package>`;
    const epubB64 = makeZip([
      ["META-INF/container.xml", container, false],
      ["OEBPS/content.opf", opf, false],
      ["OEBPS/chap1.xhtml", bigXhtml, false],
    ]).toString("base64");
    expect(epubB64.length).toBeGreaterThan(1_000_000);
    const epub = await createBook({ title: "Big Epub", format: "epub", content: epubB64 });
    expect(epub.chapterCount).toBe(1);
    expect((await getBook(epub.bookId))?.book.wordCount).toBeGreaterThan(100_000);
  });
});
