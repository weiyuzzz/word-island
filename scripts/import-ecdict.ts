#!/usr/bin/env node
/**
 * ECDICT 一次性导入脚本（Issue #96）。
 *
 * 数据源：skywind3000/ECDICT（MIT 许可证，Copyright (c) 2025 Linwei），
 * 用法见 docs/dictionary.md。只跑一次即可；重复跑是幂等的（word_key
 * 冲突时跳过，已入库的行不会重复插入）。
 *
 * 用法：
 *   # 1. 先下载 ecdict.csv 到仓库外（不要放进仓库、不要提交）：
 *   curl -L -o /tmp/ecdict.csv https://raw.githubusercontent.com/skywind3000/ECDICT/master/ecdict.csv
 *   # 2. 确保数据库已迁移到 0006（含 dictionary_entries 表），然后：
 *   DATABASE_URL=postgresql://postgres:postgres@127.0.0.1:5432/app_db \
 *     node scripts/import-ecdict.ts /tmp/ecdict.csv
 *
 * 直接用 Node 运行（Node 22.18+ 内置类型剥离，无需 tsx / ts-node）：
 * 脚本只用 node 内置模块 + pg + dotenv，且只用相对路径导入源码，
 * 因此不需要 tsconfig 的 @/ 路径别名。
 */
import { createReadStream } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import dotenv from "dotenv";
import { Pool } from "pg";
import { parseEcdictCsv, type EcdictCsvRow } from "../src/lib/ecdict-csv.ts";
import { normalizeWord } from "../src/lib/utils.ts";

export interface EcdictImportStats {
  /** 读到的 ECDICT 数据行数（不含表头与空行） */
  read: number;
  /** 本次新插入的行数 */
  inserted: number;
  /** 因 word_key 已存在而跳过的行数 */
  skipped: number;
  /** word 为空而丢弃的行数 */
  empty: number;
}

export interface EcdictImportOptions {
  /** 每批 INSERT 的行数，默认 1000 */
  batchSize?: number;
  /** 只导入前 N 行（冒烟测试用） */
  limit?: number;
  /** 每批提交后回调（进度打印用） */
  onProgress?: (stats: EcdictImportStats) => void;
}

export interface DictionaryEntryInput {
  word: string;
  wordKey: string;
  phonetic: string;
  definition: string;
  translation: string;
  pos: string;
  collins: number | null;
  oxford: boolean;
  tag: string;
  bnc: number | null;
  frq: number | null;
  exchange: string;
}

function parseIntOrNull(s: string): number | null {
  const t = s.trim();
  if (t === "") return null;
  const n = Number(t);
  return Number.isInteger(n) ? n : null;
}

/** ECDICT 原始行 → 入库行：word_key 归一化，空数字转 NULL，oxford "1" 转 true。 */
export function mapEcdictRow(row: EcdictCsvRow): DictionaryEntryInput {
  const word = row.word.trim();
  return {
    word,
    wordKey: normalizeWord(word),
    phonetic: row.phonetic.trim(),
    definition: row.definition,
    translation: row.translation,
    pos: row.pos.trim(),
    collins: parseIntOrNull(row.collins),
    oxford: row.oxford.trim() === "1",
    tag: row.tag.trim(),
    bnc: parseIntOrNull(row.bnc),
    frq: parseIntOrNull(row.frq),
    exchange: row.exchange.trim(),
  };
}

const INSERT_COLUMNS =
  "(word, word_key, phonetic, definition, translation, pos, collins, oxford, tag, bnc, frq, exchange)";

/**
 * 流式导入 ecdict.csv：边读边按批 INSERT，绝不整文件读进内存。
 * 失败时抛错，已提交的批次保留；重跑会跳过已入库的行。
 */
export async function importEcdictCsv(
  pool: Pool,
  csvPath: string,
  opts: EcdictImportOptions = {},
): Promise<EcdictImportStats> {
  const batchSize = opts.batchSize ?? 1000;
  if (batchSize < 1) throw new Error("batchSize 必须 ≥ 1");
  const stats: EcdictImportStats = { read: 0, inserted: 0, skipped: 0, empty: 0 };
  let batch: DictionaryEntryInput[] = [];

  const flush = async (): Promise<void> => {
    if (batch.length === 0) return;
    const values: unknown[] = [];
    const placeholders = batch
      .map((r, i) => {
        const o = i * 12;
        values.push(
          r.word,
          r.wordKey,
          r.phonetic,
          r.definition,
          r.translation,
          r.pos,
          r.collins,
          r.oxford,
          r.tag,
          r.bnc,
          r.frq,
          r.exchange,
        );
        return `($${o + 1}, $${o + 2}, $${o + 3}, $${o + 4}, $${o + 5}, $${o + 6}, $${o + 7}, $${o + 8}, $${o + 9}, $${o + 10}, $${o + 11}, $${o + 12})`;
      })
      .join(", ");
    const res = await pool.query(
      `INSERT INTO dictionary_entries ${INSERT_COLUMNS} VALUES ${placeholders} ON CONFLICT (word_key) DO NOTHING`,
      values,
    );
    stats.inserted += res.rowCount ?? 0;
    stats.skipped += batch.length - (res.rowCount ?? 0);
    batch = [];
    opts.onProgress?.({ ...stats });
  };

  const stream = createReadStream(csvPath, { encoding: "utf-8" });
  try {
    for await (const row of parseEcdictCsv(stream)) {
      if (opts.limit !== undefined && stats.read >= opts.limit) break;
      stats.read++;
      const mapped = mapEcdictRow(row);
      if (!mapped.word || !mapped.wordKey) {
        stats.empty++;
        continue;
      }
      batch.push(mapped);
      if (batch.length >= batchSize) await flush();
    }
  } finally {
    stream.destroy();
  }
  await flush();
  return stats;
}

function printUsage(): void {
  console.log(`用法：node scripts/import-ecdict.ts <ecdict.csv 路径> [--limit N] [--batch-size N]

ECDICT 一次性导入脚本（Issue #96）：把 ecdict.csv 流式导入 dictionary_entries 表。
CSV 文件必须放在仓库外（脚本会拒绝仓库内的路径，避免把原始数据误提交）。
数据库连接取 DATABASE_URL（可用 .env）；导入前请先跑迁移到 0006。`);
}

async function main(): Promise<void> {
  dotenv.config();
  const args = process.argv.slice(2);
  const csvArg = args.find((a) => !a.startsWith("--"));
  // 支持 --limit N / --limit=N 两种写法（--batch-size 同理）
  const flagValue = (name: string): string | undefined => {
    const eq = args.find((a) => a.startsWith(`${name}=`));
    if (eq) return eq.slice(name.length + 1);
    const i = args.indexOf(name);
    if (i >= 0 && i + 1 < args.length) return args[i + 1];
    return undefined;
  };
  const limitArg = flagValue("--limit");
  const batchArg = flagValue("--batch-size");
  if (!csvArg || args.includes("--help") || args.includes("-h")) {
    printUsage();
    process.exit(args.includes("--help") || args.includes("-h") ? 0 : 1);
  }
  const csvPath = path.resolve(csvArg);
  // 绝不把原始 CSV 提交进仓库：拒绝位于仓库内的文件
  const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
  if (csvPath === repoRoot || csvPath.startsWith(repoRoot + path.sep)) {
    throw new Error(
      `拒绝导入仓库内的 CSV 文件：${csvPath}。请把 ecdict.csv 放在仓库外（如 /tmp 或 ~/Downloads），避免误提交。`,
    );
  }
  const databaseUrl = process.env.DATABASE_URL;
  if (!databaseUrl) throw new Error("DATABASE_URL 未设置：请在 .env 里配置，或用环境变量传入。");
  const pool = new Pool({ connectionString: databaseUrl });
  try {
    const startedAt = Date.now();
    const stats = await importEcdictCsv(pool, csvPath, {
      limit: limitArg ? Number(limitArg) : undefined,
      batchSize: batchArg ? Number(batchArg) : undefined,
      onProgress: (s) => {
        process.stdout.write(`\r已读 ${s.read} 行 · 新插入 ${s.inserted} 行 · 跳过 ${s.skipped} 行`);
      },
    });
    process.stdout.write("\n");
    console.log(
      `导入完成：读取 ${stats.read} 行，新插入 ${stats.inserted} 行，跳过已存在 ${stats.skipped} 行，丢弃空词 ${stats.empty} 行，用时 ${((Date.now() - startedAt) / 1000).toFixed(1)}s。`,
    );
  } finally {
    await pool.end();
  }
}

const isMain =
  process.argv[1] !== undefined && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  main().catch((err) => {
    console.error(`导入失败：${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  });
}
