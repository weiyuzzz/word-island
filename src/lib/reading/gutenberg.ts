/**
 * 书架 · Project Gutenberg 公版书（Issue #128，纯函数，无副作用，可单测）
 *
 * 默认内置 8 本书由 Zephyr 2026-12-06 定稿，均出自 Project Gutenberg。
 * 下载地址用规范的 cache/epub 地址，8 个编号已逐一核实（HEAD 200 +
 * 文件内 Title/Author 对照，见运行记录）。
 *
 * 本文件不引任何 @/ 模块，可被纯 Node 脚本（scripts/seed-default-books.ts）
 * 用相对路径直接导入；只用可擦除的 TS 语法（Node 类型剥离可用）。
 */

export interface DefaultBook {
  /** 书架上显示的书名（短标题，与 Zephyr 定稿一致） */
  title: string;
  author: string;
  /** Project Gutenberg 图书编号 */
  gutenbergId: number;
  /** 难度提示（方案里的定级，仅作展示参考，不写入 level 字段） */
  note: string;
}

/** 默认内置 8 本书（顺序即书架展示顺序的初始顺序） */
export const DEFAULT_BOOKS: readonly DefaultBook[] = [
  { title: "Alice's Adventures in Wonderland", author: "Lewis Carroll", gutenbergId: 11, note: "易" },
  { title: "The Adventures of Sherlock Holmes", author: "Arthur Conan Doyle", gutenbergId: 1661, note: "中" },
  { title: "Pride and Prejudice", author: "Jane Austen", gutenbergId: 1342, note: "中难" },
  { title: "Frankenstein", author: "Mary Wollstonecraft Shelley", gutenbergId: 84, note: "中" },
  { title: "The Time Machine", author: "H. G. Wells", gutenbergId: 35, note: "易中、短" },
  { title: "Jane Eyre", author: "Charlotte Brontë", gutenbergId: 1260, note: "中难" },
  { title: "Dracula", author: "Bram Stoker", gutenbergId: 345, note: "中" },
  { title: "The Great Gatsby", author: "F. Scott Fitzgerald", gutenbergId: 64317, note: "中，2021 年起公版" },
];

/** Project Gutenberg 纯文本（UTF-8）下载地址 */
export function gutenbergTextUrl(gutenbergId: number): string {
  return `https://www.gutenberg.org/cache/epub/${gutenbergId}/pg${gutenbergId}.txt`;
}

/** 种子下载用的 User-Agent（Gutenberg 要求可识别的 UA） */
export const GUTENBERG_USER_AGENT = "WordIsland/1.0 (book seed; +https://github.com/weiyuzzz/word-island)";

const START_MARKER = /^\*\*\* START OF (?:THIS|THE) PROJECT GUTENBERG EBOOK.*\*\*\*\s*$/m;
const END_MARKER = /^\*\*\* END OF (?:THIS|THE) PROJECT GUTENBERG EBOOK.*\*\*\*\s*$/m;

/**
 * 剥掉 Gutenberg 页眉页脚：
 * - START 标记之前是版权/制作说明，整段去掉；
 * - END 标记之后是许可证全文，整段去掉；
 * - 找不到标记时原样返回（不静默丢内容），由调用方按长度校验兜底。
 */
export function stripGutenbergBoilerplate(text: string): string {
  const normalized = text.replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n");
  const start = START_MARKER.exec(normalized);
  const end = END_MARKER.exec(normalized);
  // 两个下标都在原串上取，再一次性切片，避免先切 START 后 END 下标错位
  const from = start ? start.index + start[0].length : 0;
  const to = end ? end.index : normalized.length;
  return normalized.slice(from, to).trim();
}

/** 按 Gutenberg 编号取一本纯文本（下载失败时抛错，不吞错；30 秒超时防挂起） */
export async function fetchGutenbergText(gutenbergId: number, fetchImpl: typeof fetch = fetch): Promise<string> {
  const url = gutenbergTextUrl(gutenbergId);
  const res = await fetchImpl(url, { headers: { "User-Agent": GUTENBERG_USER_AGENT }, signal: AbortSignal.timeout(30_000) });
  if (!res.ok) throw new Error(`下载失败：${url}（HTTP ${res.status}）`);
  return stripGutenbergBoilerplate(await res.text());
}
