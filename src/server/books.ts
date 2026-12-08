import { db } from "@/db";
import { bookHighlights, bookNotes, bookProgress, books, chapters, players, words, wordProgress } from "@/db/schema";
import { and, asc, desc, eq, inArray, isNull, or, sql } from "drizzle-orm";
import { estimateLevel, noteKeyFor, type NoteType } from "@/lib/reading/text";
import { splitEpubToChapters, splitTxtToChapters, type SplitChapter } from "@/lib/reading/chapters";
import { dateKey } from "@/lib/utils";
import { levelFromXp } from "@/lib/game/economy";
import { bumpDaily, lockPlayer } from "./player";
import { currentUserId, requireAdmin } from "./session";

/**
 * 书架 · 书籍数据层（Issue #126）
 *
 * 独立通道：书籍不进 article_deliveries，不占每日三槽名额，不参与每日推送；
 * 读完奖励与文章一致（150 金币 / 50 XP），防刷规则也一致（时长下限）。
 * 划词查卡 / 拾词 / AI 解析复用 reading.ts 的 lookupWord / addToReadingVocab /
 * analyzeSentenceAction（内容无关的纯能力），高亮与笔记因键不同（章节 vs
 * 文章）用 book_highlights / book_notes 两张同形表，逻辑与 reading.ts 镜像。
 */

export const BOOK_FINISH_REWARD = { coins: 150, xp: 50 } as const;
/** Issue #127：单本文件上限 50MB（EPUB/TXT 均为原始文件字节数） */
export const MAX_BOOK_FILE_BYTES = 50 * 1024 * 1024;
/** Issue #127：一次导入最多 3 本 */
export const MAX_BOOKS_PER_IMPORT = 3;
/** Server Actions 入口的 EPUB base64 字符上限（约 10MB 原文件；框架 bodySizeLimit 15mb 兜底） */
export const MAX_EPUB_BASE64_CHARS = 14_000_000;

export interface BookBrief {
  id: number;
  title: string;
  author: string;
  source: string;
  totalChapters: number;
  wordCount: number;
  level: number;
  ownedByMe: boolean;
  /** 管理员标的推荐（Issue #128）：书架里置顶展示 */
  recommended: boolean;
  progress: { chapterIndex: number; paragraphIndex: number; status: string; readSeconds: number } | null;
}

export interface ChapterBrief {
  index: number;
  title: string;
  wordCount: number;
}

/** 用户可见的书：自己的 + 系统书（userId 为 NULL） */
function visibleBookCondition(uid: number) {
  return or(eq(books.userId, uid), isNull(books.userId));
}

/** 取一本用户可见的书；不可见 / 不存在返回 null（不透露归属） */
async function getVisibleBook(bookId: number, uid: number) {
  const [row] = await db
    .select()
    .from(books)
    .where(and(eq(books.id, bookId), visibleBookCondition(uid)));
  return row ?? null;
}

// ---------- 创建 / 列表 / 删除 ----------

export interface CreateBookInput {
  title: string;
  author?: string;
  /** txt：content 为原文；epub：content 为 base64 编码的 .epub 文件 */
  format: "txt" | "epub";
  content: string;
}

interface ParsedBook {
  title: string;
  author: string;
  chapters: SplitChapter[];
}

/** 按原始文件字节解析并校验导入内容（txt/epub），与归属无关；createBook 与 importMyBooks 共用 */
function parseBookData(title: string, author: string, format: "txt" | "epub", data: Buffer): ParsedBook {
  if (data.length > MAX_BOOK_FILE_BYTES) throw new Error("文件过大（单本最多 50MB）");
  if (format === "txt") {
    const split = splitTxtToChapters(data.toString("utf-8"));
    if (split.length === 0) throw new Error("文本内容为空，切不出章节");
    return { title, author, chapters: split };
  }
  const epub = splitEpubToChapters(data);
  return { title, author: author || epub.author, chapters: epub.chapters };
}

/** 解析并校验导入内容（txt/epub），与归属无关；createBook 与 insertSystemBook 共用 */
function parseBookContent(input: CreateBookInput): ParsedBook {
  const title = input.title.trim();
  if (!title) throw new Error("请输入书名");
  if (title.length > 300) throw new Error("书名过长");
  const author = (input.author ?? "").trim().slice(0, 200);
  if (input.format === "txt") {
    // 旧 2M 字符上限改为文件字节上限（Issue #127：单本 50MB）；粘贴路径仍受 Server Actions 体积限制
    return parseBookData(title, author, "txt", Buffer.from(input.content, "utf-8"));
  }
  if (input.content.length > MAX_EPUB_BASE64_CHARS) throw new Error("EPUB 文件过大（单次最多约 10MB）");
  let buf: Buffer;
  try {
    buf = Buffer.from(input.content, "base64");
  } catch {
    throw new Error("EPUB 文件无效");
  }
  if (buf.length === 0) throw new Error("EPUB 文件无效");
  return parseBookData(title, author, "epub", buf);
}

type DbTx = Parameters<Parameters<typeof db.transaction>[0]>[0];

/** 把解析好的章节写入 books + chapters，返回 bookId（调用方负责事务与归属字段） */
async function insertParsedBook(
  tx: DbTx,
  owner: { userId: number | null; source: string; recommended: boolean },
  parsed: ParsedBook,
): Promise<number> {
  const allParagraphs = parsed.chapters.flatMap((c) => c.paragraphs);
  const wordCount = parsed.chapters.reduce((n, c) => n + c.wordCount, 0);
  const level = estimateLevel(allParagraphs);
  const [book] = await tx
    .insert(books)
    .values({ userId: owner.userId, title: parsed.title, author: parsed.author, source: owner.source, totalChapters: parsed.chapters.length, wordCount, level, recommended: owner.recommended })
    .returning({ id: books.id });
  const rows = parsed.chapters.map((c, i) => ({ bookId: book.id, chapterIndex: i, title: c.title, paragraphs: c.paragraphs, wordCount: c.wordCount }));
  // Postgres 单条语句最多 65535 个绑定参数，每章 5 个参数，一次写入 >13107 章必失败
  //（Issue #127：50MB TXT 约 1.7 万章）。分批写入，仍在同一事务内。
  const CHAPTER_INSERT_BATCH = 1000;
  for (let i = 0; i < rows.length; i += CHAPTER_INSERT_BATCH) {
    await tx.insert(chapters).values(rows.slice(i, i + CHAPTER_INSERT_BATCH));
  }
  return book.id;
}

export async function createBook(input: CreateBookInput): Promise<{ bookId: number; chapterCount: number }> {
  const uid = await currentUserId();
  const parsed = parseBookContent(input);
  const bookId = await db.transaction(async (tx) => insertParsedBook(tx, { userId: uid, source: input.format, recommended: false }, parsed));
  return { bookId, chapterCount: parsed.chapters.length };
}

export interface ImportBookFile {
  filename: string;
  title?: string;
  author?: string;
  /** 原始文件字节（路由直传，不走 base64） */
  data: Buffer;
}

export type ImportBookResult =
  | { filename: string; ok: true; bookId: number; title: string; chapterCount: number }
  | { filename: string; ok: false; error: string };

/** 逐本导入可透传给用户的业务错误（精确匹配）：其它错误一律返回通用文案。
 * 注意不能用 validate.ts 的 sanitizeError（子串白名单）：数据库/驱动错误会把
 * 完整 INSERT 语句与全书内容塞进 message，一旦正文含有“阅读/文章”等词就会漏过，
 * 泄露表结构与原文。白名单新增业务文案时同步加在这里。 */
const IMPORT_ERROR_EXACT = new Set([
  "只支持 .txt / .epub 文件",
  "请输入书名",
  "书名过长",
  "标题无效",
  "作者无效",
  "文件过大（单本最多 50MB）",
  "文本内容为空，切不出章节",
]);

function toImportError(e: unknown): string {
  if (e instanceof Error) {
    if (IMPORT_ERROR_EXACT.has(e.message)) return e.message;
    if (e.message.startsWith("EPUB 文件无效") || e.message.startsWith("不是有效的 EPUB 文件")) return e.message;
  }
  return "导入失败，请稍后重试";
}

/** 导入一本：扩展名 / 体积 / 标题 / 作者校验、解析、落库（独立事务）。
 * 调用方是 importMyBooks（批量）与 /api/books/import 路由（逐本直调，避免
 * 一次性持有全部 Buffer）。 */
async function importOneBook(uid: number, f: ImportBookFile): Promise<ImportBookResult> {
  const filename = (f.filename ?? "").trim();
  try {
    if (typeof f.title !== "undefined" && typeof f.title !== "string") throw new Error("标题无效");
    if (typeof f.author !== "undefined" && typeof f.author !== "string") throw new Error("作者无效");
    if (!/\.(txt|epub)$/i.test(filename)) throw new Error("只支持 .txt / .epub 文件");
    const title = (f.title ?? "").trim() || filename.replace(/\.(txt|epub)$/i, "");
    if (!title) throw new Error("请输入书名");
    if (title.length > 300) throw new Error("书名过长");
    const author = (f.author ?? "").trim().slice(0, 200);
    const format = filename.toLowerCase().endsWith(".epub") ? "epub" : "txt";
    const parsed = parseBookData(title, author, format, f.data);
    const bookId = await db.transaction(async (tx) => insertParsedBook(tx, { userId: uid, source: format, recommended: false }, parsed));
    return { filename, ok: true, bookId, title, chapterCount: parsed.chapters.length };
  } catch (e) {
    console.error("[importMyBooks] 导入失败", filename, e);
    return { filename, ok: false, error: toImportError(e) };
  }
}

/**
 * 用户批量导入自己的书（Issue #127）：
 * 一次 1–3 本，单本文件 ≤50MB；EPUB 按 spine 章节结构，TXT 按标题/长度切章；
 * 每本独立事务：一本失败不影响其它本，逐本返回结果；归属一律当前用户，
 * 仅本人可见（listBooks/getVisibleBook 已隔离，不进公共库、不可分享）。
 * 同一文件重复导入会产生两本相同的书（Issue 未要求去重，见 docs/books.md）。
 */
export async function importMyBooks(files: ImportBookFile[]): Promise<{ results: ImportBookResult[] }> {
  const uid = await currentUserId();
  if (files.length === 0) throw new Error("请至少选择一本书");
  if (files.length > MAX_BOOKS_PER_IMPORT) throw new Error("一次最多导入 3 本书");
  const results: ImportBookResult[] = [];
  for (const f of files) {
    results.push(await importOneBook(uid, f));
  }
  return { results };
}

/** 路由逐本直调入口：与 importMyBooks 同一本逻辑，不做批量数校验（路由已验过）。 */
export async function importOneBookFile(f: ImportBookFile): Promise<ImportBookResult> {
  const uid = await currentUserId();
  return importOneBook(uid, f);
}

export interface InsertSystemBookInput extends CreateBookInput {
  /** 标推荐（默认 false）；仅系统书可标 */
  recommended?: boolean;
}

export interface InsertSystemBookResult {
  bookId: number;
  chapterCount: number;
  /** 已有同名系统书，本次未写入 */
  skipped: boolean;
}

/**
 * 写入系统书（Issue #128）：userId NULL，所有用户可见；source 固定 "system"。
 * 自带 requireAdmin 鉴权（与 setBookRecommended / listSystemBooksForAdmin 一致，
 * 不靠调用方注释维持）；种子脚本不用它（走裸 SQL），管理员推书经 action 层
 * requireAdminGate 二次验证后再调这里。
 * 幂等：同名系统书已存在时不重复写，返回 skipped: true；并发重跑由部分唯一
 * 索引 books_system_title_uidx 兜底（23505 时读回已存在行当作 skipped）。
 */
export async function insertSystemBook(input: InsertSystemBookInput): Promise<InsertSystemBookResult> {
  await requireAdmin();
  const parsed = parseBookContent(input);
  try {
    const { bookId, skipped } = await db.transaction(async (tx) => {
      const [dup] = await tx
        .select({ id: books.id })
        .from(books)
        .where(and(isNull(books.userId), eq(books.source, "system"), eq(books.title, parsed.title)))
        .limit(1);
      if (dup) return { bookId: dup.id, skipped: true };
      const id = await insertParsedBook(tx, { userId: null, source: "system", recommended: input.recommended ?? false }, parsed);
      return { bookId: id, skipped: false };
    });
    return { bookId, chapterCount: parsed.chapters.length, skipped };
  } catch (e) {
    // 并发重跑：另一方在检查后先写入同名系统书，唯一索引报 23505；读回它当作 skipped
    if (isUniqueViolation(e)) {
      const [dup] = await db
        .select({ id: books.id })
        .from(books)
        .where(and(isNull(books.userId), eq(books.source, "system"), eq(books.title, parsed.title)))
        .limit(1);
      if (dup) return { bookId: dup.id, chapterCount: parsed.chapters.length, skipped: true };
    }
    throw e;
  }
}

/** 是否唯一冲突（23505）：drizzle 把原始 pg 错误包在 cause 里 */
function isUniqueViolation(e: unknown): boolean {
  const err = e as { code?: unknown; cause?: { code?: unknown } } | null;
  return err?.code === "23505" || err?.cause?.code === "23505";
}

/** 后台系统书列表行（Issue #128） */
export interface SystemBookRow {
  id: number;
  title: string;
  author: string;
  source: string;
  totalChapters: number;
  wordCount: number;
  recommended: boolean;
}

/** 管理员：系统书列表（后台推书管理用）；推荐的排前面 */
export async function listSystemBooksForAdmin(): Promise<SystemBookRow[]> {
  await requireAdmin();
  const rows = await db
    .select()
    .from(books)
    .where(and(isNull(books.userId), eq(books.source, "system")))
    .orderBy(desc(books.recommended), desc(books.id));
  return rows.map((b) => ({ id: b.id, title: b.title, author: b.author, source: b.source, totalChapters: b.totalChapters, wordCount: b.wordCount, recommended: b.recommended }));
}

/** 管理员：给系统书标 / 取消推荐（Issue #128）；私有书不可标 */
export async function setBookRecommended(bookId: number, recommended: boolean): Promise<void> {
  await requireAdmin();
  const [book] = await db.select().from(books).where(eq(books.id, bookId));
  if (!book || book.userId !== null || book.source !== "system") throw new Error("书籍不存在");
  await db.update(books).set({ recommended }).where(eq(books.id, bookId));
}

export async function listBooks(): Promise<BookBrief[]> {
  const uid = await currentUserId();
  const rows = await db
    .select({ b: books, p: bookProgress })
    .from(books)
    .leftJoin(bookProgress, and(eq(bookProgress.bookId, books.id), eq(bookProgress.userId, uid)))
    .where(visibleBookCondition(uid))
    .orderBy(desc(books.recommended), desc(books.id));
  return rows.map(({ b, p }) => ({
    id: b.id,
    title: b.title,
    author: b.author,
    source: b.source,
    totalChapters: b.totalChapters,
    wordCount: b.wordCount,
    level: b.level,
    ownedByMe: b.userId === uid,
    recommended: b.recommended,
    progress: p
      ? { chapterIndex: p.chapterIndex, paragraphIndex: p.paragraphIndex, status: p.status, readSeconds: p.readSeconds }
      : null,
  }));
}

export async function getBook(bookId: number): Promise<{ book: BookBrief; chapters: ChapterBrief[] } | null> {
  const uid = await currentUserId();
  const book = await getVisibleBook(bookId, uid);
  if (!book) return null;
  const [progressRows, chapterRows] = await Promise.all([
    db.select().from(bookProgress).where(and(eq(bookProgress.userId, uid), eq(bookProgress.bookId, bookId))).limit(1),
    db
      .select({ chapterIndex: chapters.chapterIndex, title: chapters.title, wordCount: chapters.wordCount })
      .from(chapters)
      .where(eq(chapters.bookId, bookId))
      .orderBy(asc(chapters.chapterIndex)),
  ]);
  const p = progressRows[0];
  return {
    book: {
      id: book.id,
      title: book.title,
      author: book.author,
      source: book.source,
      totalChapters: book.totalChapters,
      wordCount: book.wordCount,
      level: book.level,
      ownedByMe: book.userId === uid,
      recommended: book.recommended,
      progress: p
        ? { chapterIndex: p.chapterIndex, paragraphIndex: p.paragraphIndex, status: p.status, readSeconds: p.readSeconds }
        : null,
    },
    chapters: chapterRows.map((c) => ({ index: c.chapterIndex, title: c.title, wordCount: c.wordCount })),
  };
}

/** 删除：自己的书直接删；别人的私有书不可见；系统书仅管理员可删 */
export async function deleteBook(bookId: number): Promise<void> {
  const uid = await currentUserId();
  const [book] = await db.select().from(books).where(eq(books.id, bookId));
  if (!book) throw new Error("书籍不存在");
  if (book.userId === null) {
    await requireAdmin();
  } else if (book.userId !== uid) {
    throw new Error("书籍不存在");
  }
  // 章节 / 进度 / 高亮 / 笔记随外键 onDelete: cascade 一并删除
  await db.delete(books).where(eq(books.id, bookId));
}

// ---------- 章节阅读视图（复用 ReaderView 的 ArticleView 形态） ----------

export interface BookChapterView {
  /** 与 ArticleView 同形：ReaderView 直接渲染，article.id 在书籍模式下是 bookId */
  article: {
    id: number;
    title: string;
    author: string;
    source: string;
    topic: string;
    paragraphs: string[];
    wordCount: number;
    level: number;
    url: string | null;
  };
  deliveryId: number | null;
  deliveryStatus: string;
  progressParagraph: number;
  highlights: { id: number; paragraphIndex: number; startOffset: number; endOffset: number; text: string; color: string }[];
  notes: {
    id: number;
    paragraphIndex: number;
    startOffset: number;
    endOffset: number;
    quote: string;
    noteType: NoteType;
    content: string;
    tags: string[];
    familiarity: string;
    aiAnalysis: string | null;
  }[];
  known: Record<string, string>;
  book: { bookId: number; bookTitle: string; chapterIndex: number; chapterTitle: string; totalChapters: number };
}

export async function getBookChapterView(bookId: number, chapterIndex: number): Promise<BookChapterView | null> {
  const uid = await currentUserId();
  const book = await getVisibleBook(bookId, uid);
  if (!book) return null;
  const [chapter] = await db
    .select()
    .from(chapters)
    .where(and(eq(chapters.bookId, bookId), eq(chapters.chapterIndex, chapterIndex)));
  if (!chapter) return null;
  const [hl, notes, progressRows, knownRows] = await Promise.all([
    db
      .select()
      .from(bookHighlights)
      .where(and(eq(bookHighlights.userId, uid), eq(bookHighlights.bookId, bookId), eq(bookHighlights.chapterIndex, chapterIndex)))
      .orderBy(bookHighlights.id),
    db
      .select()
      .from(bookNotes)
      .where(and(eq(bookNotes.userId, uid), eq(bookNotes.bookId, bookId), eq(bookNotes.chapterIndex, chapterIndex)))
      .orderBy(bookNotes.id),
    db
      .select()
      .from(bookProgress)
      .where(and(eq(bookProgress.userId, uid), eq(bookProgress.bookId, bookId)))
      .limit(1),
    db
      .select({ key: words.wordKey, status: wordProgress.status })
      .from(words)
      .innerJoin(wordProgress, eq(wordProgress.wordId, words.id))
      .where(and(eq(words.userId, uid), sql`${wordProgress.status} <> 'new'`)),
  ]);
  const known: Record<string, string> = {};
  for (const r of knownRows) known[r.key] = r.status;
  const progress = progressRows[0];
  const inThisChapter = progress?.chapterIndex === chapterIndex;
  return {
    article: {
      id: book.id,
      title: `${book.title} · ${chapter.title}`,
      author: book.author,
      source: "book",
      topic: `第 ${chapterIndex + 1} / ${book.totalChapters} 章`,
      paragraphs: chapter.paragraphs,
      wordCount: chapter.wordCount,
      level: book.level,
      url: null,
    },
    deliveryId: null,
    deliveryStatus: progress?.status === "finished" ? "finished" : inThisChapter || !progress ? "unread" : "reading",
    progressParagraph: inThisChapter ? progress.paragraphIndex : 0,
    highlights: hl.map((h) => ({ id: h.id, paragraphIndex: h.paragraphIndex, startOffset: h.startOffset, endOffset: h.endOffset, text: h.text, color: h.color })),
    notes: notes.map((n) => ({
      id: n.id,
      paragraphIndex: n.paragraphIndex,
      startOffset: n.startOffset,
      endOffset: n.endOffset,
      quote: n.quote,
      noteType: n.noteType as NoteType,
      content: n.content,
      tags: n.tags,
      familiarity: n.familiarity,
      aiAnalysis: n.aiAnalysis,
    })),
    known,
    book: { bookId: book.id, bookTitle: book.title, chapterIndex, chapterTitle: chapter.title, totalChapters: book.totalChapters },
  };
}

// ---------- 进度与完成 ----------

/** 记录书籍阅读进度（前端每 ~10s 调一次，与文章 saveProgress 同口径） */
export async function saveBookProgress(bookId: number, chapterIndex: number, paragraphIndex: number, addSeconds: number): Promise<void> {
  const uid = await currentUserId();
  const book = await getVisibleBook(bookId, uid);
  if (!book) throw new Error("书籍不存在");
  if (chapterIndex < 0 || chapterIndex >= book.totalChapters) throw new Error("章节不存在");
  const chapter = Math.max(0, chapterIndex);
  const paragraph = Math.max(0, Math.round(paragraphIndex));
  const seconds = Math.max(0, Math.min(30, Math.round(addSeconds)));
  const now = new Date();
  await db
    .insert(bookProgress)
    .values({ userId: uid, bookId, chapterIndex: chapter, paragraphIndex: paragraph, readSeconds: seconds, status: "reading", updatedAt: now })
    .onConflictDoUpdate({
      target: [bookProgress.userId, bookProgress.bookId],
      // 只前进不回退：章节优先，章内段落取最大；已读完的不再改回 reading
      set: {
        chapterIndex: sql`greatest(${bookProgress.chapterIndex}, ${chapter})`,
        paragraphIndex: sql`case when ${chapter} > ${bookProgress.chapterIndex} then ${paragraph} when ${chapter} = ${bookProgress.chapterIndex} then greatest(${bookProgress.paragraphIndex}, ${paragraph}) else ${bookProgress.paragraphIndex} end`,
        readSeconds: sql`least(${bookProgress.readSeconds} + ${seconds}, 43200)`,
        status: sql`case when ${bookProgress.status} = 'finished' then 'finished' else 'reading' end`,
        updatedAt: now,
      },
    });
}

export interface BookFinishResult {
  coins: number;
  xp: number;
  leveledUp: boolean;
  level: number;
}

/** 读完最后一章领奖：与 finishArticle 同奖励、同防刷（时长下限） */
export async function finishBook(bookId: number): Promise<BookFinishResult> {
  const uid = await currentUserId();
  const today = dateKey();
  return db.transaction(async (tx) => {
    const player = await lockPlayer(tx, uid);
    const [book] = await tx.select().from(books).where(eq(books.id, bookId));
    if (!book || !(book.userId === uid || book.userId === null)) throw new Error("书籍不存在");
    const [row] = await tx.select().from(bookProgress).where(and(eq(bookProgress.userId, uid), eq(bookProgress.bookId, bookId)));
    if (!row) throw new Error("还没有这本书的阅读进度");
    if (row.status === "finished") throw new Error("这本书已经读完了");
    // 必须读到最后一章才算读完整本（先于时长校验：未到末章是状态问题）
    if (row.chapterIndex < book.totalChapters - 1) throw new Error("还没读到最后一章");
    // 防刷：阅读时长至少 = 全书词数 × 0.15s，且不少于 30 秒（与文章一致）
    const minSeconds = Math.max(30, Math.round(book.wordCount * 0.15));
    if (row.readSeconds < minSeconds) throw new Error("阅读时长有点短，再读一会儿吧（正在读才可以完成）");
    const [updated] = await tx
      .update(bookProgress)
      .set({ status: "finished", finishedAt: new Date(), updatedAt: new Date() })
      .where(eq(bookProgress.id, row.id))
      .returning();
    await tx
      .update(players)
      .set({ coins: player.coins + BOOK_FINISH_REWARD.coins, xp: player.xp + BOOK_FINISH_REWARD.xp })
      .where(eq(players.id, player.id));
    await bumpDaily(tx, uid, today, {
      coinsEarned: BOOK_FINISH_REWARD.coins,
      xpEarned: BOOK_FINISH_REWARD.xp,
      articlesRead: 1,
      readingSeconds: updated.readSeconds,
    });
    return {
      coins: BOOK_FINISH_REWARD.coins,
      xp: BOOK_FINISH_REWARD.xp,
      leveledUp: levelFromXp(player.xp + BOOK_FINISH_REWARD.xp).level > levelFromXp(player.xp).level,
      level: levelFromXp(player.xp + BOOK_FINISH_REWARD.xp).level,
    };
  });
}

// ---------- 高亮（与 reading.ts saveHighlight / removeHighlight 镜像） ----------

export async function saveBookHighlight(input: {
  bookId: number;
  chapterIndex: number;
  paragraphIndex: number;
  startOffset: number;
  endOffset: number;
  color: string;
}): Promise<{ id: number }> {
  const uid = await currentUserId();
  const book = await getVisibleBook(input.bookId, uid);
  if (!book) throw new Error("书籍不存在");
  const [chapter] = await db
    .select({ paragraphs: chapters.paragraphs })
    .from(chapters)
    .where(and(eq(chapters.bookId, input.bookId), eq(chapters.chapterIndex, input.chapterIndex)));
  if (!chapter) throw new Error("章节不存在");
  const text = chapter.paragraphs[input.paragraphIndex]?.slice(input.startOffset, input.endOffset);
  if (!text || text.trim().length === 0 || text.length > 400) throw new Error("选区无效");
  const [existing] = await db
    .select()
    .from(bookHighlights)
    .where(
      and(
        eq(bookHighlights.userId, uid),
        eq(bookHighlights.bookId, input.bookId),
        eq(bookHighlights.chapterIndex, input.chapterIndex),
        eq(bookHighlights.paragraphIndex, input.paragraphIndex),
        eq(bookHighlights.startOffset, input.startOffset),
        eq(bookHighlights.endOffset, input.endOffset),
      ),
    );
  if (existing) {
    const [updated] = await db
      .update(bookHighlights)
      .set({ color: input.color })
      .where(eq(bookHighlights.id, existing.id))
      .returning({ id: bookHighlights.id });
    return { id: updated.id };
  }
  const [row] = await db
    .insert(bookHighlights)
    .values({ userId: uid, bookId: input.bookId, chapterIndex: input.chapterIndex, paragraphIndex: input.paragraphIndex, startOffset: input.startOffset, endOffset: input.endOffset, text, color: input.color })
    .returning({ id: bookHighlights.id });
  return { id: row.id };
}

export async function removeBookHighlight(id: number): Promise<void> {
  const uid = await currentUserId();
  await db.delete(bookHighlights).where(and(eq(bookHighlights.id, id), eq(bookHighlights.userId, uid)));
}

// ---------- 笔记（与 reading.ts saveNote / deleteNote 镜像） ----------

export async function saveBookNote(input: {
  bookId: number;
  chapterIndex: number;
  paragraphIndex: number;
  startOffset: number;
  endOffset: number;
  quote: string;
  noteType: NoteType;
  content: string;
  tags: string[];
  aiAnalysis?: string | null;
}): Promise<{ id: number }> {
  const uid = await currentUserId();
  const book = await getVisibleBook(input.bookId, uid);
  if (!book) throw new Error("书籍不存在");
  const [chapter] = await db
    .select({ paragraphs: chapters.paragraphs })
    .from(chapters)
    .where(and(eq(chapters.bookId, input.bookId), eq(chapters.chapterIndex, input.chapterIndex)));
  if (!chapter) throw new Error("章节不存在");
  const paragraph = chapter.paragraphs[input.paragraphIndex] ?? "";
  const storedQuote = input.quote.trim();
  if (!storedQuote || storedQuote.length > 600) throw new Error("摘录无效");
  if (paragraph && !paragraph.includes(storedQuote.slice(0, 40)) && input.startOffset > 0) {
    throw new Error("摘录与章节内容不一致");
  }
  const [row] = await db
    .insert(bookNotes)
    .values({
      userId: uid,
      bookId: input.bookId,
      chapterIndex: input.chapterIndex,
      paragraphIndex: input.paragraphIndex,
      startOffset: input.startOffset,
      endOffset: input.endOffset,
      quote: storedQuote,
      noteKey: noteKeyFor(storedQuote),
      noteType: input.noteType,
      content: input.content.trim().slice(0, 2000),
      tags: input.tags.slice(0, 6).map((t) => t.trim().slice(0, 24)).filter(Boolean),
      aiAnalysis: input.aiAnalysis?.slice(0, 4000) ?? null,
    })
    .returning({ id: bookNotes.id });
  return { id: row.id };
}

export async function setBookNoteFamiliarity(ids: number[], familiarity: string): Promise<void> {
  const uid = await currentUserId();
  if (!["unmarked", "familiar", "ok", "forgotten"].includes(familiarity)) throw new Error("无效的熟悉度");
  if (ids.length === 0) return;
  await db
    .update(bookNotes)
    .set({ familiarity, markedAt: new Date(), updatedAt: new Date() })
    .where(and(eq(bookNotes.userId, uid), inArray(bookNotes.id, ids)));
}

export async function deleteBookNote(id: number): Promise<void> {
  const uid = await currentUserId();
  await db.delete(bookNotes).where(and(eq(bookNotes.id, id), eq(bookNotes.userId, uid)));
}
