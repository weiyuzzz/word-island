#!/usr/bin/env node
/**
 * 默认内置 8 本公版书种子脚本（Issue #128）。
 *
 * 数据源：Project Gutenberg（公版书，无版权问题），8 本清单由 Zephyr
 * 2026-12-06 定稿，见 src/lib/reading/gutenberg.ts。下载用规范的
 * cache/epub 地址，带可识别的 User-Agent；洗掉 Gutenberg 页眉页脚
 * 后用现有 splitTxtToChapters 切章，以系统书（user_id NULL，
 * source='system'）写入，所有用户开箱即读。
 *
 * 幂等：同名系统书已存在时跳过不重复写；重跑只补缺失的书。
 * 全文不进仓库、不进 migration（几 MB 文本不适合放迁移文件）。
 *
 * 用法：
 *   # 1. 先确保数据库已迁移到 0014（含 books_system_title_uidx 唯一索引），然后：
 *   DATABASE_URL=postgresql://... node scripts/seed-default-books.ts
 *   # 只看结果不写库：
 *   DATABASE_URL=postgresql://... node scripts/seed-default-books.ts --dry-run
 *   # 只补某几本（Gutenberg 编号，逗号分隔）：
 *   DATABASE_URL=postgresql://... node scripts/seed-default-books.ts --only 11,1342
 *   # 离线：从本地目录读已下载的 pg{id}.txt（不联网）：
 *   DATABASE_URL=postgresql://... node scripts/seed-default-books.ts --from-dir /path/to/txt
 *
 * 直接用 Node 运行（Node 22.18+ 内置类型剥离，无需 tsx / ts-node）：
 * 脚本只用 node 内置模块 + pg + dotenv，且只用相对路径导入源码，
 * 因此不需要 tsconfig 的 @/ 路径别名。
 *
 * 生产库（树莓派）上跑之前务必先备份数据库，见 docs/deploy-raspberry-pi.md。
 */
import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import dotenv from "dotenv";
import { Pool } from "pg";
import { DEFAULT_BOOKS, fetchGutenbergText, gutenbergTextUrl, stripGutenbergBoilerplate, type DefaultBook } from "../src/lib/reading/gutenberg.ts";
import { splitTxtToChapters } from "../src/lib/reading/chapters.ts";
import { estimateLevel } from "../src/lib/reading/text.ts";

dotenv.config();

export interface SeedBookStats {
  title: string;
  gutenbergId: number;
  status: "inserted" | "skipped" | "failed";
  chapters: number;
  wordCount: number;
  error?: string;
}

export interface SeedBooksOptions {
  dryRun?: boolean;
  onlyIds?: number[];
  fromDir?: string;
  fetchImpl?: typeof fetch;
  pool?: Pool;
}

function parseArgs(argv: string[]): { dryRun: boolean; onlyIds?: number[]; fromDir?: string } {
  const out: { dryRun: boolean; onlyIds?: number[]; fromDir?: string } = { dryRun: false };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--dry-run") out.dryRun = true;
    else if (arg === "--only") {
      const raw = argv[++i] ?? "";
      const tokens = raw.split(",").map((s) => s.trim()).filter((s) => s.length > 0);
      const bad = tokens.find((s) => !/^[0-9]+$/.test(s));
      if (bad !== undefined) throw new Error(`--only 里的编号须为数字，收到“${bad}”（可用：--only 11,1342）`);
      out.onlyIds = tokens.map((s) => Number(s));
    } else if (arg === "--from-dir") {
      out.fromDir = argv[++i];
    } else {
      throw new Error(`未知参数：${arg}（可用：--dry-run / --only <id,...> / --from-dir <dir>）`);
    }
  }
  return out;
}

async function loadBookText(book: DefaultBook, opts: SeedBooksOptions): Promise<string> {
  if (opts.fromDir) {
    const file = path.join(opts.fromDir, `pg${book.gutenbergId}.txt`);
    const raw = await readFile(file, "utf-8");
    return stripGutenbergBoilerplate(raw);
  }
  return fetchGutenbergText(book.gutenbergId, opts.fetchImpl);
}

export async function seedDefaultBooks(opts: SeedBooksOptions = {}): Promise<SeedBookStats[]> {
  const databaseUrl = process.env.DATABASE_URL;
  if (!databaseUrl) throw new Error("缺少 DATABASE_URL（可用 dotenv 从 .env 读，或直接传环境变量）");
  const pool = opts.pool ?? new Pool({ connectionString: databaseUrl });
  const ownPool = !opts.pool;
  const results: SeedBookStats[] = [];
  try {
    // 先确认迁移已到 0014（books_system_title_uidx 唯一索引），否则报错别硬写
    const idx = await pool.query(`select 1 from pg_indexes where indexname = 'books_system_title_uidx'`);
    if (idx.rowCount === 0) throw new Error("数据库还没迁移到 0014（缺少 books_system_title_uidx 唯一索引），请先跑迁移再种书");

    if (opts.onlyIds) {
      const unknown = opts.onlyIds.filter((id) => !DEFAULT_BOOKS.some((b) => b.gutenbergId === id));
      if (unknown.length > 0) throw new Error(`--only 里没有这几本：${unknown.join("、")}（可用编号：${DEFAULT_BOOKS.map((b) => b.gutenbergId).join("、")}）`);
    }
    const targets = DEFAULT_BOOKS.filter((b) => !opts.onlyIds || opts.onlyIds.includes(b.gutenbergId));
    if (targets.length === 0) throw new Error("--only 未匹配到任何书，请检查 Gutenberg 编号");
    for (const book of targets) {
      try {
        const existing = await pool.query(`select id from books where user_id is null and source = 'system' and title = $1 limit 1`, [book.title]);
        if (existing.rowCount && existing.rowCount > 0) {
          results.push({ title: book.title, gutenbergId: book.gutenbergId, status: "skipped", chapters: 0, wordCount: 0 });
          continue;
        }
        const text = await loadBookText(book, opts);
        if (text.length < 1000) throw new Error(`正文过短（${text.length} 字符），可能下载不完整或页眉页脚剥离失败`);
        const chapters = splitTxtToChapters(text);
        if (chapters.length === 0) throw new Error("切不出章节");
        // 写后自检：正文里不应再有 Gutenberg 标记，页眉页脚剥离失败时整本不写
        if (chapters.some((c) => c.paragraphs.some((p) => /PROJECT GUTENBERG EBOOK|\*\*\* START OF/.test(p)))) {
          throw new Error("正文仍含 Gutenberg 标记，页眉页脚剥离失败");
        }
        const wordCount = chapters.reduce((n, c) => n + c.wordCount, 0);
        const level = estimateLevel(chapters.flatMap((c) => c.paragraphs));
        if (opts.dryRun) {
          results.push({ title: book.title, gutenbergId: book.gutenbergId, status: "skipped", chapters: chapters.length, wordCount });
          continue;
        }
        // 每本一个事务：中途失败整体回滚，不留只有部分章节的残书，重跑可重试（MF-1）
        const client = await pool.connect();
        try {
          await client.query("BEGIN");
          const inserted = await client.query(
            `insert into books (user_id, title, author, source, total_chapters, word_count, level, recommended)
             values (null, $1, $2, 'system', $3, $4, $5, false) returning id`,
            [book.title, book.author, chapters.length, wordCount, level],
          );
          const bookId = inserted.rows[0].id as number;
          for (let i = 0; i < chapters.length; i++) {
            const c = chapters[i];
            await client.query(`insert into chapters (book_id, chapter_index, title, paragraphs, word_count) values ($1, $2, $3, $4::jsonb, $5)`, [
              bookId,
              i,
              c.title,
              JSON.stringify(c.paragraphs),
              c.wordCount,
            ]);
          }
          await client.query("COMMIT");
          results.push({ title: book.title, gutenbergId: book.gutenbergId, status: "inserted", chapters: chapters.length, wordCount });
        } catch (e) {
          await client.query("ROLLBACK").catch(() => {});
          // 并发重跑：另一方在检查后先写入同名系统书，唯一索引报 23505；确认为已在架后当作 skipped（MF-2）
          if ((e as { code?: unknown } | null)?.code === "23505") {
            const again = await pool.query(`select id from books where user_id is null and source = 'system' and title = $1 limit 1`, [book.title]);
            if (again.rowCount && again.rowCount > 0) {
              results.push({ title: book.title, gutenbergId: book.gutenbergId, status: "skipped", chapters: 0, wordCount: 0 });
              continue;
            }
          }
          throw e;
        } finally {
          client.release();
        }
      } catch (e) {
        results.push({ title: book.title, gutenbergId: book.gutenbergId, status: "failed", chapters: 0, wordCount: 0, error: e instanceof Error ? e.message : String(e) });
      }
    }
    return results;
  } finally {
    if (ownPool) await pool.end();
  }
}

function printResults(results: SeedBookStats[], dryRun: boolean): void {
  for (const r of results) {
    if (r.status === "inserted") console.log(`+ 已上架 ${r.title}（${r.chapters} 章，${r.wordCount} 词）`);
    else if (r.status === "skipped") console.log(`= 跳过 ${r.title}${dryRun ? `（试跑：${r.chapters} 章，${r.wordCount} 词）` : "（已在架）"}`);
    else console.log(`! 失败 ${r.title}：${r.error}`);
  }
  const inserted = results.filter((r) => r.status === "inserted").length;
  const skipped = results.filter((r) => r.status === "skipped").length;
  const failed = results.filter((r) => r.status === "failed").length;
  console.log(`完成：新上架 ${inserted} 本，跳过 ${skipped} 本，失败 ${failed} 本${dryRun ? "（试跑，未写库）" : ""}`);
}

async function main(): Promise<void> {
  // Node 类型剥离（直接跑 .ts 源码）需要 Node >= 22.18；版本不够时直接报错别跑一半
  const [major, minor] = process.versions.node.split(".").map((n) => Number(n));
  if (major < 22 || (major === 22 && minor < 18)) {
    throw new Error(`种子脚本需要 Node >= 22.18（当前 ${process.versions.node}），请先升级 Node 再跑`);
  }
  const args = parseArgs(process.argv.slice(2));
  const results = await seedDefaultBooks(args);
  printResults(results, args.dryRun);
  if (results.some((r) => r.status === "failed")) process.exitCode = 1;
}

const isMain = process.argv[1] !== undefined && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  main().catch((e: unknown) => {
    console.error(e instanceof Error ? e.message : String(e));
    process.exit(1);
  });
}
