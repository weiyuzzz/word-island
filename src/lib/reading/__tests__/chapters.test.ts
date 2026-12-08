import { describe, expect, it } from "vitest";
import { deflateRawSync } from "node:zlib";
import {
  TXT_MAX_CHARS,
  TXT_TARGET_CHARS,
  countWords,
  isChapterHeading,
  splitEpubToChapters,
  splitParagraphs,
  splitSentences,
  splitTxtToChapters,
} from "../chapters";

// ---------- 测试用最小 ZIP/EPUB 构造器（stored + deflate 两种方法都覆盖） ----------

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

/** 仅够测试用的最小 ZIP：entries 为 [文件名, 内容, 是否压缩] */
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
    local.writeUInt16LE(0x0800, 6); // UTF-8 文件名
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

const CONTAINER_XML = `<?xml version="1.0"?>
<container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container">
  <rootfiles><rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/></rootfiles>
</container>`;

function makeTestEpub(): Buffer {
  const opf = `<?xml version="1.0" encoding="UTF-8"?>
<package xmlns="http://www.idpf.org/2007/opf" version="3.0">
  <metadata xmlns:dc="http://purl.org/dc/elements/1.1/">
    <dc:title>Test Book of Tales</dc:title>
    <dc:creator>Jane Tester</dc:creator>
    <dc:language>en</dc:language>
  </metadata>
  <manifest>
    <item id="c1" href="chap1.xhtml" media-type="application/xhtml+xml"/>
    <item id="c2" href="chap2.xhtml" media-type="application/xhtml+xml"/>
    <item id="nav" href="nav.xhtml" media-type="application/xhtml+xml"/>
  </manifest>
  <spine>
    <itemref idref="c1"/>
    <itemref idref="c2"/>
    <itemref idref="nav" linear="no"/>
  </spine>
</package>`;
  const chap1 = `<?xml version="1.0" encoding="UTF-8"?>
<html xmlns="http://www.w3.org/1999/xhtml"><head><title>The First Morning</title></head>
<body><h1>The First Morning</h1><p>Mr. Smith woke up early. The sun was shining.</p><p>He made tea &amp; toast.</p></body></html>`;
  const chap2 = `<?xml version="1.0" encoding="UTF-8"?>
<html xmlns="http://www.w3.org/1999/xhtml"><head><title>The Long Road</title></head>
<body><p>The road went on and on, past fields and rivers.</p><p>At last they saw the town.</p></body></html>`;
  return makeZip([
    ["mimetype", "application/epub+zip", false],
    ["META-INF/container.xml", CONTAINER_XML, false],
    ["OEBPS/content.opf", opf, true],
    ["OEBPS/chap1.xhtml", chap1, true],
    ["OEBPS/chap2.xhtml", chap2, false],
    ["OEBPS/nav.xhtml", `<html xmlns="http://www.w3.org/1999/xhtml"><body><p>Nav</p></body></html>`, false],
  ]);
}

// ---------- TXT ----------

describe("splitSentences", () => {
  it("句末标点处切分，拼接后与原文完全相等", () => {
    const text = "Hello world! How are you? I'm fine. Thanks.";
    const parts = splitSentences(text);
    expect(parts.join(" ")).toBe(text);
    expect(parts).toEqual(["Hello world!", "How are you?", "I'm fine.", "Thanks."]);
  });

  it("Mr. / Dr. 等缩写不断句", () => {
    const parts = splitSentences("Mr. Smith met Dr. Lee. They talked.");
    expect(parts).toEqual(["Mr. Smith met Dr. Lee.", "They talked."]);
  });

  it("中文句号不断错", () => {
    expect(splitSentences("春眠不觉晓。处处闻啼鸟。夜来风雨声。")).toEqual(["春眠不觉晓。", "处处闻啼鸟。", "夜来风雨声。"]);
  });
});

describe("splitTxtToChapters（无标题）", () => {
  const para = (n: number) => `This is paragraph ${n}, with enough words to make the text long enough to matter. `.repeat(12).trim();

  it("按长度切分：不丢内容、不超上限、章名连续", () => {
    const text = Array.from({ length: 12 }, (_, i) => para(i + 1)).join("\n\n");
    const chapters = splitTxtToChapters(text);
    expect(chapters.length).toBeGreaterThan(1);
    chapters.forEach((c, i) => {
      expect(c.title).toBe(`第 ${i + 1} 章`);
      expect(c.paragraphs.join("").length).toBeLessThanOrEqual(TXT_MAX_CHARS);
    });
    // 不丢内容：各章段落拼回等于归一化原文
    expect(chapters.flatMap((c) => c.paragraphs).join("\n\n")).toBe(splitParagraphs(text).join("\n\n"));
  });

  it("短文本只切一章", () => {
    const chapters = splitTxtToChapters("A short story.\n\nIt ends here.");
    expect(chapters).toHaveLength(1);
    expect(chapters[0].title).toBe("第 1 章");
    expect(chapters[0].paragraphs).toEqual(["A short story.", "It ends here."]);
  });

  it("空文本返回空数组", () => {
    expect(splitTxtToChapters("   \n\n  ")).toEqual([]);
    expect(splitTxtToChapters("")).toEqual([]);
  });
});

describe("splitTxtToChapters（超长单段）", () => {
  it("只在句末边界处切分，不断句", () => {
    const sentence = "The river flowed quietly under the old stone bridge.";
    const text = Array.from({ length: 200 }, () => sentence).join(" ");
    expect(text.length).toBeGreaterThan(TXT_MAX_CHARS);
    const chapters = splitTxtToChapters(text);
    expect(chapters.length).toBeGreaterThan(1);
    // 除最后一章外，每章的最后一段都以句末标点收尾
    for (const c of chapters.slice(0, -1)) {
      const last = c.paragraphs[c.paragraphs.length - 1];
      expect(last.trim()).toMatch(/[.!?…。！？]$/);
    }
    // 不丢内容
    expect(chapters.flatMap((c) => c.paragraphs).join(" ")).toBe(splitParagraphs(text).join(" "));
    expect(chapters.every((c) => c.paragraphs.join("").length <= TXT_MAX_CHARS)).toBe(true);
  });
});

describe("splitTxtToChapters（有标题）", () => {
  it("第 X 章标题保留为章名，内容不丢不串章", () => {
    const text = [
      "Copyright page. All rights reserved.",
      "",
      "第 1 章 初到岛上",
      "",
      "The ship arrived at dawn. The island was quiet.",
      "",
      "第 2 章 风暴",
      "",
      "A storm came at night. Nobody slept.",
      "The wind tore the sails.",
    ].join("\n");
    const chapters = splitTxtToChapters(text);
    expect(chapters.map((c) => c.title)).toEqual(["前言", "第 1 章 初到岛上", "第 2 章 风暴"]);
    expect(chapters[0].paragraphs).toEqual(["Copyright page. All rights reserved."]);
    expect(chapters[1].paragraphs).toEqual(["The ship arrived at dawn. The island was quiet."]);
    expect(chapters[2].paragraphs).toEqual(["A storm came at night. Nobody slept.", "The wind tore the sails."]);
  });

  it("英文 Chapter 标题同样识别", () => {
    const text = "Chapter 1\n\nIt was a bright day.\n\nChapter 2\n\nIt rained.";
    const chapters = splitTxtToChapters(text);
    expect(chapters.map((c) => c.title)).toEqual(["Chapter 1", "Chapter 2"]);
  });

  it("isChapterHeading 不把普通短句误判为标题", () => {
    expect(isChapterHeading("The ship arrived at dawn.")).toBe(false);
    expect(isChapterHeading("第 3 章")).toBe(true);
    expect(isChapterHeading("Chapter 12")).toBe(true);
    expect(isChapterHeading("Prologue")).toBe(true);
  });

  it("isChapterHeading 回归：疑似标题的正文长句不是标题", () => {
    // 五个已验证的误判：前缀匹配曾把它们当标题，正文段落随之丢失
    expect(isChapterHeading("Introduction to the history of the island, a long preface paragraph.")).toBe(false);
    expect(isChapterHeading("Chapter 1 was the best chapter of the whole book.")).toBe(false);
    expect(isChapterHeading("Prologue: the story begins here in a small town.")).toBe(false);
    expect(isChapterHeading("第 3 章 讲了这个岛的故事")).toBe(false);
    expect(isChapterHeading("序言：本书讲述了一个岛屿的故事")).toBe(false);
    // 真标题仍识别：编号标题 + 短副标题、裸词标题
    expect(isChapterHeading("Chapter 1")).toBe(true);
    expect(isChapterHeading("Chapter 1: The Beginning")).toBe(true);
    expect(isChapterHeading("Prologue")).toBe(true);
    expect(isChapterHeading("第 3 章")).toBe(true);
    expect(isChapterHeading("第 1 章 初到岛上")).toBe(true);
    expect(isChapterHeading("第 3 章：序幕")).toBe(true);
  });

  it("isChapterHeading 回归：Gutenberg 惯例的收尾句号是标题（Issue #128）", () => {
    // Project Gutenberg 全文标题行常带收尾句号（"CHAPTER I."），单独的句号
    // 不是副标题；不放行会让整本公版书回退到按长度切章，章目失去意义
    expect(isChapterHeading("CHAPTER I.")).toBe(true);
    expect(isChapterHeading("CHAPTER II.")).toBe(true);
    expect(isChapterHeading("Chapter 1.")).toBe(true);
    expect(isChapterHeading("Chapter 1 …")).toBe(true);
    expect(isChapterHeading("Chapter I.]")).toBe(true);
    expect(isChapterHeading("第一章。")).toBe(true);
    // 带正文词的仍不是标题（收尾句号不能救回长副标题）
    expect(isChapterHeading("Chapter 1 was the best chapter of the whole book.")).toBe(false);
    expect(isChapterHeading("Chapter 1 was the best.")).toBe(false);
  });

  it("splitTxtToChapters 回归：CHAPTER I. 不被缩写守卫吞掉（Issue #128）", () => {
    // "CHAPTER I." 行尾的单字母 I 曾被 lineEndsSentence 当成首字母缩写
    // （J. R. R.），下一行副标题被吸进标题行，第一章随之丢失
    const text = [
      "CHAPTER I.",
      "Down the Rabbit-Hole",
      "",
      "Alice was beginning to get very tired.",
      "",
      "CHAPTER II.",
      "The Pool of Tears",
      "",
      "Curiouser and curiouser!",
    ].join("\n");
    const chapters = splitTxtToChapters(text);
    expect(chapters.map((c) => c.title)).toEqual(["CHAPTER I.", "CHAPTER II."]);
    expect(chapters[0].paragraphs[0]).toBe("Down the Rabbit-Hole");
    expect(chapters[0].paragraphs).toContain("Alice was beginning to get very tired.");
    expect(chapters[1].paragraphs[0]).toBe("The Pool of Tears");
  });

  it("splitTxtToChapters 回归：疑似标题的正文段落不丢失、不串章", () => {
    const text = [
      "第 1 章 开始",
      "",
      "Chapter 1 was the best chapter of the whole book.",
      "",
      "第 2 章 继续",
      "",
      "The story goes on.",
    ].join("\n");
    const chapters = splitTxtToChapters(text);
    expect(chapters.map((c) => c.title)).toEqual(["第 1 章 开始", "第 2 章 继续"]);
    expect(chapters[0].paragraphs).toEqual(["Chapter 1 was the best chapter of the whole book."]);
    expect(chapters[1].paragraphs).toEqual(["The story goes on."]);
  });
});

describe("countWords", () => {
  it("英文词 + CJK 单字计数", () => {
    expect(countWords("Hello world, this is a test.")).toBe(6);
    expect(countWords("春眠不觉晓")).toBe(5);
  });
});

describe("splitTxtToChapters 目标长度", () => {
  it("目标章长约 3000 字", () => {
    expect(TXT_TARGET_CHARS).toBe(3000);
    expect(TXT_MAX_CHARS).toBe(4500);
  });
});

// ---------- EPUB ----------

describe("splitEpubToChapters", () => {
  it("保留 spine 顺序与标题，跳过 linear=no 的导航页", () => {
    const book = splitEpubToChapters(makeTestEpub());
    expect(book.title).toBe("Test Book of Tales");
    expect(book.author).toBe("Jane Tester");
    expect(book.chapters).toHaveLength(2);
    expect(book.chapters[0].title).toBe("The First Morning");
    expect(book.chapters[1].title).toBe("The Long Road");
    expect(book.chapters[0].paragraphs).toEqual(["The First Morning", "Mr. Smith woke up early. The sun was shining.", "He made tea & toast."]);
    expect(book.chapters[1].paragraphs).toEqual(["The road went on and on, past fields and rivers.", "At last they saw the town."]);
    expect(book.chapters[0].wordCount).toBe(countWords(book.chapters[0].paragraphs.join("\n")));
  });

  it("spine 引用的缺失文件跳过，不中断整本", () => {
    const opf = `<?xml version="1.0" encoding="UTF-8"?>
<package xmlns="http://www.idpf.org/2007/opf" version="3.0">
  <metadata xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:title>T</dc:title></metadata>
  <manifest>
    <item id="c1" href="chap1.xhtml" media-type="application/xhtml+xml"/>
    <item id="gone" href="gone.xhtml" media-type="application/xhtml+xml"/>
  </manifest>
  <spine><itemref idref="c1"/><itemref idref="gone"/></spine>
</package>`;
    const epub = makeZip([
      ["META-INF/container.xml", CONTAINER_XML, false],
      ["OEBPS/content.opf", opf, false],
      ["OEBPS/chap1.xhtml", `<html xmlns="http://www.w3.org/1999/xhtml"><head><title>Only</title></head><body><p>Only chapter.</p></body></html>`, false],
    ]);
    const book = splitEpubToChapters(epub);
    expect(book.chapters).toHaveLength(1);
    expect(book.chapters[0].title).toBe("Only");
  });

  it("无效文件抛错：非 ZIP / 无 container / 无 OPF / 空 spine", () => {
    expect(() => splitEpubToChapters(Buffer.from("not a zip at all"))).toThrow("不是有效的 EPUB 文件");
    expect(() => splitEpubToChapters(makeZip([["META-INF/container.xml", CONTAINER_XML, false]]))).toThrow("不是有效的 EPUB 文件");
    const noOpf = makeZip([["META-INF/container.xml", `<?xml version="1.0"?><container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container"><rootfiles><rootfile full-path="OEBPS/missing.opf"/></rootfiles></container>`, false]]);
    expect(() => splitEpubToChapters(noOpf)).toThrow("不是有效的 EPUB 文件");
  });

  it("zip 炸弹：单条目解压后超 5MB 拒绝（高压缩比小包）", () => {
    const opf = `<?xml version="1.0" encoding="UTF-8"?>
<package xmlns="http://www.idpf.org/2007/opf" version="3.0">
  <metadata xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:title>Bomb</dc:title></metadata>
  <manifest><item id="c1" href="chap1.xhtml" media-type="application/xhtml+xml"/></manifest>
  <spine><itemref idref="c1"/></spine>
</package>`;
    // 20MB 重复字节压成几 KB：zip 包本身很小，解压后远超单条目 5MB 上限
    const chap1 = `<html xmlns="http://www.w3.org/1999/xhtml"><head><title>Bomb</title></head><body><p>${"A".repeat(20_000_000)}</p></body></html>`;
    const epub = makeZip([
      ["META-INF/container.xml", CONTAINER_XML, false],
      ["OEBPS/content.opf", opf, true],
      ["OEBPS/chap1.xhtml", chap1, true],
    ]);
    expect(epub.length).toBeLessThan(100_000);
    expect(() => splitEpubToChapters(epub)).toThrow("过大");
  });

  it("zip 炸弹：central 头谎报小尺寸时解压兜底仍拒绝", () => {
    const opf = `<?xml version="1.0" encoding="UTF-8"?>
<package xmlns="http://www.idpf.org/2007/opf" version="3.0">
  <metadata xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:title>Lying Bomb</dc:title></metadata>
  <manifest><item id="c1" href="chap1.xhtml" media-type="application/xhtml+xml"/></manifest>
  <spine><itemref idref="c1"/></spine>
</package>`;
    const chap1 = `<html xmlns="http://www.w3.org/1999/xhtml"><head><title>Bomb</title></head><body><p>${"A".repeat(6_000_000)}</p></body></html>`;
    const epub = makeZip([
      ["META-INF/container.xml", CONTAINER_XML, false],
      ["OEBPS/content.opf", opf, true],
      ["OEBPS/chap1.xhtml", chap1, true],
    ]);
    // 篡改 central directory 的 uncompSize（off+24）为 100，模拟撒谎的 zip 头
    const lying = Buffer.from(epub);
    let patched = false;
    for (let i = 0; i + 46 <= lying.length; i++) {
      if (lying.readUInt32LE(i) !== 0x02014b50) continue;
      const nameLen = lying.readUInt16LE(i + 28);
      const extraLen = lying.readUInt16LE(i + 30);
      const commentLen = lying.readUInt16LE(i + 32);
      const entryName = lying.subarray(i + 46, i + 46 + nameLen).toString("utf-8");
      if (entryName === "OEBPS/chap1.xhtml") {
        lying.writeUInt32LE(100, i + 24);
        patched = true;
        break;
      }
      i += 46 + nameLen + extraLen + commentLen - 1;
    }
    expect(patched).toBe(true);
    expect(() => splitEpubToChapters(lying)).toThrow("过大");
  });

  it("zip 炸弹：多章 central 头谎报小尺寸，实际累计超 50MB 拒绝", () => {
    const n = 11;
    const items = Array.from({ length: n }, (_, i) => `<item id="c${i}" href="chap${i}.xhtml" media-type="application/xhtml+xml"/>`).join("");
    const refs = Array.from({ length: n }, (_, i) => `<itemref idref="c${i}"/>`).join("");
    const opf = `<?xml version="1.0" encoding="UTF-8"?>
<package xmlns="http://www.idpf.org/2007/opf" version="3.0">
  <metadata xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:title>Lying Total</dc:title></metadata>
  <manifest>${items}</manifest>
  <spine>${refs}</spine>
</package>`;
    // 每章实际约 4.9MB（重复字节压后仅几 KB），11 章实际累计约 53.9MB > 50MB；
    // 但 central 头谎报每章 uncompSize=100，只按申报值累计（1100 字节）会放行
    const entries: [string, string, boolean][] = [
      ["META-INF/container.xml", CONTAINER_XML, false],
      ["OEBPS/content.opf", opf, true],
    ];
    for (let i = 0; i < n; i++) {
      entries.push([
        `OEBPS/chap${i}.xhtml`,
        `<html xmlns="http://www.w3.org/1999/xhtml"><head><title>C${i}</title></head><body><p>${"A".repeat(4_900_000)}</p></body></html>`,
        true,
      ]);
    }
    const epub = makeZip(entries);
    // 篡改全部章节条目的 central uncompSize（off+24）为 100，模拟撒谎的 zip 头
    const lying = Buffer.from(epub);
    let patched = 0;
    for (let i = 0; i + 46 <= lying.length; i++) {
      if (lying.readUInt32LE(i) !== 0x02014b50) continue;
      const nameLen = lying.readUInt16LE(i + 28);
      const extraLen = lying.readUInt16LE(i + 30);
      const commentLen = lying.readUInt16LE(i + 32);
      const entryName = lying.subarray(i + 46, i + 46 + nameLen).toString("utf-8");
      if (entryName.startsWith("OEBPS/chap")) {
        lying.writeUInt32LE(100, i + 24);
        patched++;
      }
      i += 46 + nameLen + extraLen + commentLen - 1;
    }
    expect(patched).toBe(n);
    expect(epub.length).toBeLessThan(200_000);
    expect(() => splitEpubToChapters(lying)).toThrow("解压后总体积过大");
  });

  it("zip 炸弹：spine 章节数超 2000 拒绝", () => {
    const n = 2001;
    const items = Array.from({ length: n }, (_, i) => `<item id="c${i}" href="chap${i}.xhtml" media-type="application/xhtml+xml"/>`).join("");
    const refs = Array.from({ length: n }, (_, i) => `<itemref idref="c${i}"/>`).join("");
    const opf = `<?xml version="1.0" encoding="UTF-8"?>
<package xmlns="http://www.idpf.org/2007/opf" version="3.0">
  <metadata xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:title>Too Many</dc:title></metadata>
  <manifest>${items}</manifest>
  <spine>${refs}</spine>
</package>`;
    const epub = makeZip([
      ["META-INF/container.xml", CONTAINER_XML, false],
      ["OEBPS/content.opf", opf, true],
      ["OEBPS/chap0.xhtml", `<html xmlns="http://www.w3.org/1999/xhtml"><head><title>C0</title></head><body><p>First.</p></body></html>`, false],
    ]);
    expect(() => splitEpubToChapters(epub)).toThrow("章节数过多");
  });
});
