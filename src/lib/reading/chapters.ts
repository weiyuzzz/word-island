/**
 * 书架 · 章节切分（Issue #126，纯函数，无副作用，可单测）
 *
 * - TXT：有章节标题（第 X 章 / Chapter N / Part N / Prologue 等）时按标题切；
 *   无标题时按长度切，每章约 TXT_TARGET_CHARS 字，上限 TXT_MAX_CHARS。
 * - EPUB：不引第三方 zip 库（仓库无此依赖），用 node:zlib + 手工 ZIP 解析
 *   读 OPF spine，章节结构与原书顺序、标题一一对应。
 *
 * 不变量（测试锁定）：
 * - 不丢内容：各章段落拼回（ headed 文本另加标题行）等于归一化后的原文；
 * - 不断句：切分边界只落在段落末尾或句末标点后；单个超长句是唯一例外，
 *   此时在 TXT_MAX_CHARS 处硬切并在注释里说明。
 */

import { inflateRawSync } from "node:zlib";

export interface SplitChapter {
  title: string;
  paragraphs: string[];
  wordCount: number;
}

/** TXT 无标题切分的目标章长（字符数） */
export const TXT_TARGET_CHARS = 3000;
/** 单章上限；超过时在句末边界处切分 */
export const TXT_MAX_CHARS = 4500;

/** 词数：英文词 + CJK 单字各计 1，与文章词数同一口径的数量级 */
export function countWords(text: string): number {
  return (text.match(/[A-Za-z][A-Za-z'’\-]*|[\u4e00-\u9fff]/g) ?? []).length;
}

function chapterOf(title: string, paragraphs: string[]): SplitChapter {
  const text = paragraphs.join("\n");
  return { title, paragraphs, wordCount: countWords(text) };
}

/** 去 BOM、统一换行、3 个以上连续空行压成一个 */
export function normalizeText(text: string): string {
  return text
    .replace(/^\uFEFF/, "")
    .replace(/\r\n?/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

/**
 * 把一个“块”（空行分隔出的一段）内部的硬换行接回一行：
 * 英文按空格接（换行只是排版折行），中文直接接。
 */
function joinWrappedLines(block: string): string {
  const joined = /[A-Za-z]/.test(block) ? block.replace(/\s*\n\s*/g, " ") : block.replace(/\s*\n\s*/g, "");
  return joined.replace(/[ \t]+/g, " ").trim();
}

/** 拆成段落（空行分隔），去掉空段；块内单换行跟在句末标点后是分段，否则只是折行 */
export function splitParagraphs(text: string): string[] {
  return normalizeText(text)
    .split(/\n\s*\n/)
    .flatMap((block) =>
      block.split(/\n/).reduce<string[]>((acc, line) => {
        const last = acc[acc.length - 1];
        // 标题行本身就是段落边界：单字母罗马数字 "CHAPTER I." 会被缩写
        // 守卫误判为首字母缩写（J. R. R.）而不分段，下一行内容会被吸进
        // 标题行导致标题丢失；标题行后一律断开（Issue #128）
        if (last !== undefined && !lineEndsSentence(last) && !isChapterHeading(last)) {
          acc[acc.length - 1] = `${last}\n${line}`;
        } else {
          acc.push(line);
        }
        return acc;
      }, []),
    )
    .map(joinWrappedLines)
    .map((p) => p.trim())
    .filter((p) => p.length > 0);
}

/** 行尾是否落在句末标点处（可跟一个右引号 / 右括号）；英文缩写行尾不算分段 */
function lineEndsSentence(line: string): boolean {
  const t = line.trimEnd();
  if (!/[。！？!?.…]["'”’）)]?$/.test(t)) return false;
  if (/[.!?]["'”’）)]?$/.test(t)) {
    const word = /([A-Za-z]+)[.!?]["'”’）)]?$/.exec(t)?.[1] ?? "";
    if (/^(mr|mrs|ms|dr|st|sr|jr|vs|etc)$/i.test(word)) return false;
    if (/^[A-Z]$/.test(word)) return false;
  }
  return true;
}

/** 句末标点（中英） */
const SENTENCE_END = /[。！？!?.…]/;
/** 中文句末标点：后无空白也断句（中文句间无空格） */
const CJK_SENTENCE_END = /[。！？…]/;

/** 在句末边界处切句子；返回的句子拼接后与原文完全相等 */
export function splitSentences(text: string): string[] {
  const out: string[] = [];
  let start = 0;
  for (let i = 0; i < text.length; i++) {
    if (!SENTENCE_END.test(text[i])) continue;
    // 连续中文句末标点（…… / ！？）算一处句界
    let end = i + 1;
    while (end < text.length && CJK_SENTENCE_END.test(text[end])) end++;
    // 句末引号 / 右括号跟在标点后，算进同一句
    while (end < text.length && /["'”’）)]/.test(text[end])) end++;
    // ASCII 标点（. ! ?）后须跟空白或文末才是句界（避免 3.14 这类误切）；
    // 中文句末标点（。！？…）后无空白也断句
    if (end < text.length && !/\s/.test(text[end]) && !CJK_SENTENCE_END.test(text[i])) continue;
    if (text[i] === ".") {
      // 英文缩写不是句界：Mr./Dr./St./etc./e.g./i.e./单字母首字母（J. R. R.）
      const word = /([A-Za-z]+)$/.exec(text.slice(0, i))?.[1] ?? "";
      if (/^(mr|mrs|ms|dr|st|sr|jr|vs|etc)$/i.test(word)) continue;
      if (/^[A-Z]$/.test(word)) continue;
      if (/(?:e\.g|i\.e)$/i.test(text.slice(0, i))) continue;
    }
    const sentence = text.slice(start, end).trim();
    if (sentence) out.push(sentence);
    start = end;
    while (start < text.length && /\s/.test(text[start])) start++;
    i = start - 1;
  }
  const tail = text.slice(start).trim();
  if (tail) out.push(tail);
  return out.length > 0 ? out : [text];
}

/**
 * 章节标题行判定：整行匹配，标题 token + 可选短副标题。
 * 注意 CJK 字符不是 \w，\b 在其后失效（“第 3 章”末尾无词界），故中西标题分开判定。
 *
 * 规则（防正文段落误判吞内容）：
 * - 编号标题（第 X 章 / Chapter N / Part N / Section N）：token 后只允许空、
 *   或一个短副标题（可带 : ： — - 、 ， 等分隔符）；副标题不得含句末标点。
 *   中文副标题 ≤ 6 字（“初到岛上”），拉丁副标题 ≤ 24 字符（“The Beginning”）——
 *   超长即正文句（“第 3 章 讲了这个岛的故事”8 字、“Chapter 1 was the best …”38 字符）。
 * - 裸词标题（序言 / 前言 / 后记 / 序章 / 终章 / Prologue / Epilogue /
 *   Introduction / Preface）：整行只能是这个词本身，否则是正文
 *   （“Prologue: the story begins …”、“序言：本书讲述了 …”都不是标题）。
 */
const CJK_NUMBERED_HEADING = /^第\s*[一二三四五六七八九十百千零〇两0-9]+\s*[章回节卷]/;
const CJK_BARE_HEADING = /^(?:序言|前言|后记|序章|终章)$/;
const LATIN_NUMBERED_HEADING = /^(?:Chapter\s+[0-9IVXLC]+|Part\s+[0-9IVXLC]+|Section\s+[0-9]+)/i;
const LATIN_BARE_HEADING = /^(?:Prologue|Epilogue|Introduction|Preface)$/i;
/** 副标题前导分隔符（冒号 / 破折号 / 顿号 / 逗号） */
const SUBTITLE_SEPARATOR = /^[：:—–\-、，,]\s*/;
/** 句末标点：副标题里出现即不是标题（标题不以句号收尾） */
const SENTENCE_END_PUNCT = /[。！？!?.…]/;
/** 副标题长度上限 */
const MAX_CJK_SUBTITLE = 6;
const MAX_LATIN_SUBTITLE = 24;

/** token 后的剩余部分是否为空或一个短副标题 */
function isShortSubtitle(rest: string, maxLen: number): boolean {
  const sub = rest.replace(SUBTITLE_SEPARATOR, "").trim();
  if (sub.length === 0) return true;
  // Gutenberg 惯例：标题行本身以句号收尾（"CHAPTER I."），单独的收尾
  // 句号 / 省略号 / 方括号不是副标题；只在剩余部分全是这类符号时放行，
  // "Chapter 1 was the best." 这种带正文词的仍按副标题规则判（不放行）
  if (/^[.。…\]”’）)]+$/.test(sub)) return true;
  if (sub.length > maxLen) return false;
  return !SENTENCE_END_PUNCT.test(sub);
}

export function isChapterHeading(line: string): boolean {
  const t = line.trim();
  if (!t || t.length > 80 || t.includes("\n")) return false;
  if (CJK_BARE_HEADING.test(t) || LATIN_BARE_HEADING.test(t)) return true;
  const cjk = CJK_NUMBERED_HEADING.exec(t);
  if (cjk) return isShortSubtitle(t.slice(cjk[0].length).trim(), MAX_CJK_SUBTITLE);
  const latin = LATIN_NUMBERED_HEADING.exec(t);
  if (latin) return isShortSubtitle(t.slice(latin[0].length).trim(), MAX_LATIN_SUBTITLE);
  return false;
}

/** 按段落贪心装箱：目标长达标即封章，超上限必封章；段落本身永不拆散 */
function packParagraphs(paragraphs: string[], titleForPart: (part: number) => string): SplitChapter[] {
  const out: SplitChapter[] = [];
  let cur: string[] = [];
  let curLen = 0;
  let part = 0;
  const flush = () => {
    if (cur.length === 0) return;
    part++;
    out.push(chapterOf(titleForPart(part), cur));
    cur = [];
    curLen = 0;
  };
  for (const p of paragraphs) {
    if (p.length > TXT_MAX_CHARS) {
      // 超长单段：在句末边界处拆成句子再装箱（不断句）
      for (const s of splitSentences(p)) {
        if (s.length > TXT_MAX_CHARS) {
          // 单句本身超过上限：无句界可切，硬切是唯一选择（极罕见，见模块头注释）
          flush();
          for (let i = 0; i < s.length; i += TXT_MAX_CHARS) {
            part++;
            out.push(chapterOf(titleForPart(part), [s.slice(i, i + TXT_MAX_CHARS)]));
          }
          continue;
        }
        if (curLen > 0 && curLen + 1 + s.length > TXT_MAX_CHARS) flush();
        cur.push(s);
        curLen += (curLen > 0 ? 1 : 0) + s.length;
        if (curLen >= TXT_TARGET_CHARS) flush();
      }
      continue;
    }
    if (curLen > 0 && curLen + 1 + p.length > TXT_MAX_CHARS) flush();
    cur.push(p);
    curLen += (curLen > 0 ? 1 : 0) + p.length;
    if (curLen >= TXT_TARGET_CHARS) flush();
  }
  flush();
  return out;
}

/** 无标题书的章名：第 1 章 / 第 2 章…… */
const numberedTitle = (part: number) => `第 ${part} 章`;
/** 有标题章过长续切的章名：原标题 / 原标题（续 2）…… */
const continuedTitle = (base: string) => (part: number) => (part === 1 ? base : `${base}（续 ${part}）`);

/**
 * TXT 切分：有标题按标题切（过长章节再按长度续切）；无标题整本按长度切。
 * 空文本返回 []（调用方据此报“内容为空”）。
 */
export function splitTxtToChapters(text: string): SplitChapter[] {
  const paragraphs = splitParagraphs(text);
  if (paragraphs.length === 0) return [];
  const headingAt = paragraphs.map((p) => isChapterHeading(p));
  if (!headingAt.some(Boolean)) {
    return packParagraphs(paragraphs, numberedTitle);
  }
  const out: SplitChapter[] = [];
  let preamble: string[] = [];
  let curTitle = "";
  let cur: string[] = [];
  const flush = () => {
    if (cur.length === 0) return;
    out.push(...packParagraphs(cur, continuedTitle(curTitle)));
    cur = [];
  };
  for (let i = 0; i < paragraphs.length; i++) {
    const p = paragraphs[i];
    if (headingAt[i]) {
      if (curTitle === "" && cur.length === 0) {
        // 第一章标题之前的内容（版权页 / 前言）单独成章
        if (preamble.length > 0) out.push(...packParagraphs(preamble, continuedTitle("前言")));
        preamble = [];
      } else {
        flush();
      }
      curTitle = p;
      continue;
    }
    if (curTitle === "") preamble.push(p);
    else cur.push(p);
  }
  flush();
  if (curTitle === "" && preamble.length > 0) {
    // 全是前言、无任何标题（理论上不会走到：headingAt 有 true）
    out.push(...packParagraphs(preamble, numberedTitle));
  }
  return out;
}

// ---------- EPUB（无依赖 ZIP 解析） ----------

export interface EpubBook {
  title: string;
  author: string;
  chapters: SplitChapter[];
}

const ZIP_EOCD_SIG = 0x06054b50;
const ZIP_CENTRAL_SIG = 0x02014b50;
const ZIP_LOCAL_SIG = 0x04034b50;

/** 单个 ZIP 条目解压后上限：超过即疑似 zip 炸弹，拒绝整本 */
export const MAX_ZIP_ENTRY_BYTES = 5_000_000;
/** 整本 EPUB 解压后总量上限（各条目实际解压字节数累计） */
export const MAX_ZIP_TOTAL_BYTES = 50_000_000;
/** EPUB spine 章节数上限：超过即拒绝（防海量章节拖垮建书事务） */
export const MAX_EPUB_CHAPTERS = 2000;

/** 跨多次 readZipEntry 调用的累计解压量；调用方（splitEpubToChapters）建一个共享传入 */
export interface ZipReadBudget {
  total: number;
}

export function createZipReadBudget(): ZipReadBudget {
  return { total: 0 };
}

function readU16(view: DataView, off: number): number {
  return view.getUint16(off, true);
}

function readU32(view: DataView, off: number): number {
  return view.getUint32(off, true);
}

/** 从 ZIP 包里按文件名取原始字节；支持 stored(0) 与 deflate(8)。
 * 防 zip 炸弹：先按 central directory 的 uncompSize（off+24，与 compSize 相邻）
 * 拒绝超大条目与超总量；解压时再用 maxOutputLength 兜底（防 central 头撒谎）；
 * 解压后按实际字节数补记累计量并重验总量上限（防多章合谋谎报小尺寸）。 */
export function readZipEntry(buf: Buffer, name: string, budget: ZipReadBudget = createZipReadBudget()): Buffer | null {
  const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  // EOCD 在文件尾部 64KB 内
  const scanStart = Math.max(0, buf.length - 65557);
  let eocd = -1;
  for (let i = buf.length - 22; i >= scanStart; i--) {
    if (readU32(view, i) === ZIP_EOCD_SIG) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) return null;
  const cdCount = readU16(view, eocd + 10);
  let off = readU32(view, eocd + 16);
  const decoder = new TextDecoder("utf-8");
  for (let n = 0; n < cdCount; n++) {
    if (readU32(view, off) !== ZIP_CENTRAL_SIG) return null;
    const method = readU16(view, off + 10);
    const compSize = readU32(view, off + 20);
    const uncompSize = readU32(view, off + 24);
    const nameLen = readU16(view, off + 28);
    const extraLen = readU16(view, off + 30);
    const commentLen = readU16(view, off + 32);
    const localOff = readU32(view, off + 42);
    const entryName = decoder.decode(buf.subarray(off + 46, off + 46 + nameLen));
    const nextOff = off + 46 + nameLen + extraLen + commentLen;
    if (entryName === name) {
      // compSize 也验：stored 条目 compSize == uncompSize，防 central 头只谎报其一
      if (uncompSize > MAX_ZIP_ENTRY_BYTES || compSize > MAX_ZIP_ENTRY_BYTES) {
        throw new Error("EPUB 文件无效：单个文件过大（疑似压缩炸弹）");
      }
      if (budget.total + uncompSize > MAX_ZIP_TOTAL_BYTES) {
        throw new Error("EPUB 文件无效：解压后总体积过大（疑似压缩炸弹）");
      }
      budget.total += uncompSize;
      if (readU32(view, localOff) !== ZIP_LOCAL_SIG) return null;
      const lNameLen = readU16(view, localOff + 26);
      const lExtraLen = readU16(view, localOff + 28);
      const dataStart = localOff + 30 + lNameLen + lExtraLen;
      const raw = buf.subarray(dataStart, dataStart + compSize);
      let actual: Buffer | null = null;
      if (method === 0) {
        actual = Buffer.from(raw);
      } else if (method === 8) {
        try {
          // maxOutputLength 兜底：central 头谎报小尺寸时仍不解压出超大内存
          actual = inflateRawSync(raw, { maxOutputLength: MAX_ZIP_ENTRY_BYTES + 1 });
        } catch (e) {
          if ((e as NodeJS.ErrnoException)?.code === "ERR_BUFFER_TOO_LARGE") {
            throw new Error("EPUB 文件无效：单个文件解压后过大（疑似压缩炸弹）");
          }
          throw e;
        }
      } else {
        return null; // 不支持的压缩方法
      }
      // central 头可能谎报 uncompSize：按实际字节数补记累计量（恰好一次，
      // actual.length - uncompSize），超总量上限时与其它超限一样拒绝。
      // stored 与 deflate 两路都走这里。
      const extra = actual.length - uncompSize;
      if (extra > 0 && budget.total + extra > MAX_ZIP_TOTAL_BYTES) {
        throw new Error("EPUB 文件无效：解压后总体积过大（疑似压缩炸弹）");
      }
      budget.total += extra;
      return actual;
    }
    off = nextOff;
  }
  return null;
}

function decodeXmlEntities(s: string): string {
  return s
    .replace(/&#x([0-9a-f]+);/gi, (_, h: string) => String.fromCodePoint(parseInt(h, 16)))
    .replace(/&#(\d+);/g, (_, d: string) => String.fromCodePoint(Number(d)))
    .replace(/&([a-z]+);/gi, (m, name: string) => {
      const map: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " ", mdash: "—", ndash: "–", hellip: "…", rsquo: "’", lsquo: "‘", ldquo: "“", rdquo: "”" };
      return map[name.toLowerCase()] ?? m;
    });
}

/** 去标签 + 解实体 + 压空白（与 reading-source.stripTags 同口径的轻量版） */
function stripXmlTags(html: string): string {
  return decodeXmlEntities(html.replace(/<[^>]*>/g, " ")).replace(/\s+/g, " ").trim();
}

function pickTag(xml: string, tag: string): string {
  const m = xml.match(new RegExp(`<${tag}[^>]*>([\\s\\S]*?)</${tag}>`, "i"));
  return m ? stripXmlTags(m[1]) : "";
}

/** 解析 OPF：manifest(id → href) + spine 顺序 + dc:title / dc:creator */
function parseOpf(opf: string): { title: string; author: string; spineHrefs: string[] } {
  const manifest = new Map<string, string>();
  for (const m of opf.matchAll(/<item\b[^>]*>/gi)) {
    const tag = m[0];
    const id = /id="([^"]+)"/i.exec(tag)?.[1];
    const href = /href="([^"]+)"/i.exec(tag)?.[1];
    if (id && href) manifest.set(id, href);
  }
  const spineHrefs: string[] = [];
  const spine = /<spine\b[^>]*>([\s\S]*?)<\/spine>/i.exec(opf)?.[1] ?? "";
  for (const m of spine.matchAll(/<itemref\b[^>]*>/gi)) {
    const tag = m[0];
    if (/linear\s*=\s*"no"/i.test(tag)) continue; // 非线性内容（封面、导航）不进正文
    const idref = /idref="([^"]+)"/i.exec(tag)?.[1];
    const href = idref ? manifest.get(idref) : undefined;
    if (href) spineHrefs.push(href);
  }
  return { title: pickTag(opf, "dc:title"), author: pickTag(opf, "dc:creator"), spineHrefs };
}

/** 从章节 XHTML 提段落：按文档顺序取 <p> 与 <h1-3>；无段落时整段去标签后按空行切 */
function xhtmlToParagraphs(xhtml: string): string[] {
  const out: string[] = [];
  for (const m of xhtml.matchAll(/<(p|h[123])\b[^>]*>([\s\S]*?)<\/\1>/gi)) {
    const text = stripXmlTags(m[2]);
    if (text) out.push(text);
  }
  if (out.length > 0) return out;
  const body = /<body\b[^>]*>([\s\S]*?)<\/body>/i.exec(xhtml)?.[1] ?? xhtml;
  return stripXmlTags(body)
    .split(/\n\s*\n/)
    .map((p) => p.trim())
    .filter(Boolean);
}

/**
 * EPUB 切分：按 spine 顺序取章节，标题取 <title>，缺失时取首个 <h1>/<h2>，
 * 再缺失用“第 N 章”兜底。文件无效（非 ZIP / 无 container / 无 OPF）时抛错。
 */
export function splitEpubToChapters(epub: Buffer): EpubBook {
  const budget = createZipReadBudget();
  const container = readZipEntry(epub, "META-INF/container.xml", budget);
  if (!container) throw new Error("不是有效的 EPUB 文件：缺少 META-INF/container.xml");
  const opfPath = /full-path="([^"]+)"/i.exec(container.toString("utf-8"))?.[1];
  if (!opfPath) throw new Error("不是有效的 EPUB 文件：container.xml 未指定 OPF");
  const opfRaw = readZipEntry(epub, opfPath, budget);
  if (!opfRaw) throw new Error("不是有效的 EPUB 文件：找不到 OPF");
  const opf = opfRaw.toString("utf-8");
  const { title, author, spineHrefs } = parseOpf(opf);
  if (spineHrefs.length === 0) throw new Error("不是有效的 EPUB 文件：spine 为空");
  if (spineHrefs.length > MAX_EPUB_CHAPTERS) throw new Error("不是有效的 EPUB 文件：章节数过多");
  const baseDir = opfPath.includes("/") ? opfPath.slice(0, opfPath.lastIndexOf("/") + 1) : "";
  const chapters: SplitChapter[] = [];
  spineHrefs.forEach((href, i) => {
    const path = baseDir + decodeURIComponent(href.split("#")[0]);
    const raw = readZipEntry(epub, path, budget);
    if (!raw) return; // spine 引用的缺失文件跳过，不中断整本
    const xhtml = raw.toString("utf-8");
    const docTitle = pickTag(xhtml, "title");
    const paragraphs = xhtmlToParagraphs(xhtml);
    if (paragraphs.length === 0) return;
    const heading = paragraphs[0].length <= 80 ? paragraphs[0] : "";
    const chapterTitle = docTitle || heading || `第 ${i + 1} 章`;
    chapters.push(chapterOf(chapterTitle, paragraphs));
  });
  if (chapters.length === 0) throw new Error("不是有效的 EPUB 文件：没有可读章节");
  return { title: title || "未命名书籍", author, chapters };
}
