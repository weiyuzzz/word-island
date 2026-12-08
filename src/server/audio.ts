import { db } from "@/db";
import { wordAudio, words } from "@/db/schema";
import { eq, sql } from "drizzle-orm";
import { normalizeWord } from "@/lib/utils";

export type Accent = "us" | "uk";

const CONCURRENCY = 6;
const UPSTREAM_TIMEOUT_MS = 8000;

/** 查询某单词是否已有本地发音缓存 */
export async function hasAudio(wordKey: string, accent: Accent = "us"): Promise<boolean> {
  const [row] = await db.select({ wordKey: wordAudio.wordKey }).from(wordAudio).where(sql`${wordAudio.wordKey} = ${wordKey} and ${wordAudio.accent} = ${accent}`).limit(1);
  return Boolean(row);
}

/** Issue #172：入库前校验上游响应确为音频，否则拒存。纵深防御，两项同时满足才入库：
 * - Content-Type：响应头存在时必须以 audio/ 开头（大小写不敏感，去 `;` 后参数）；
 *   缺失时以魔数为准（不上游头不可信时仍不放行 HTML 体）。
 * - 魔数：MP3（`ID3` 标签或 MPEG 帧同步 `0xFF` + 第二字节高 3 位为 1）或
 *   MP4（偏移 4 处 `ftyp`）。
 * 任一不符返回 false，不写库；route 已有 502 路径，无需改 route。 */
function isAudioPayload(contentType: string | null, buf: Buffer): boolean {
  if (contentType !== null) {
    const mediaType = contentType.split(";")[0]?.trim().toLowerCase();
    if (!mediaType?.startsWith("audio/")) return false;
  }
  const isMp3 = buf.subarray(0, 3).toString("ascii") === "ID3" || (buf[0] === 0xff && ((buf[1] ?? 0) & 0xe0) === 0xe0);
  const isMp4 = buf.length >= 8 && buf.subarray(4, 8).toString("ascii") === "ftyp";
  return isMp3 || isMp4;
}

/** 从有道拉取单个单词发音并写入缓存；失败返回 null */
export async function fetchAndStoreAudio(wordKey: string, accent: Accent = "us"): Promise<boolean> {
  try {
    const res = await fetch(`https://dict.youdao.com/dictvoice?audio=${encodeURIComponent(wordKey)}&type=${accent === "uk" ? 2 : 1}`, {
      cache: "no-store",
      signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS),
    });
    if (!res.ok || !res.body) return false;
    const buf = Buffer.from(await res.arrayBuffer());
    if (buf.length < 512) return false; // 明显不是有效音频
    const contentType = res.headers.get("content-type");
    if (!isAudioPayload(contentType, buf)) return false; // Issue #172：非音频上游响应不入库
    await db
      .insert(wordAudio)
      .values({ wordKey, accent, audio: buf, contentType: contentType ?? "audio/mpeg" })
      .onConflictDoNothing();
    return true;
  } catch {
    return false;
  }
}

export interface PrefetchResult {
  total: number;
  cached: number;
  fetched: number;
  failed: string[];
}

/** 批量预取发音：跳过已有缓存，并发拉取缺失的单词 */
export async function prefetchAudio(rawWords: string[], accent: Accent = "us"): Promise<PrefetchResult> {
  const keys = [...new Set(rawWords.map((w) => normalizeWord(w)).filter(Boolean))];
  const missing: string[] = [];
  for (const key of keys) {
    if (!(await hasAudio(key, accent))) missing.push(key);
  }
  const failed: string[] = [];
  let fetched = 0;
  let index = 0;
  const worker = async () => {
    while (index < missing.length) {
      const key = missing[index++];
      const ok = await fetchAndStoreAudio(key, accent);
      if (ok) fetched += 1;
      else failed.push(key);
    }
  };
  await Promise.all(Array.from({ length: Math.min(CONCURRENCY, missing.length) }, worker));
  return { total: keys.length, cached: keys.length - missing.length, fetched, failed };
}

/** 后台预取：不阻塞调用方，失败静默（播放时 /api/tts 会按需补拉） */
export function prefetchAudioInBackground(rawWords: string[], accent: Accent = "us"): void {
  void prefetchAudio(rawWords, accent).catch(() => {});
}

/** 补齐发音缓存：传 userId 时只处理该用户词库，不传则处理全库（管理员维护用） */
export async function backfillAllAudio(accent: Accent = "us", userId?: number): Promise<PrefetchResult> {
  const query = db.select({ word: words.word }).from(words);
  const rows = userId == null ? await query : await query.where(eq(words.userId, userId));
  return prefetchAudio(rows.map((r) => r.word), accent);
}

export interface AudioStats {
  /** 词库中不同单词总数 */
  total: number;
  /** 其中已有本地发音缓存的单词数（美音） */
  cached: number;
}

/** 发音缓存覆盖情况：传 userId 时只统计该用户词库，不传则统计全库 */
export async function audioStats(accent: Accent = "us", userId?: number): Promise<AudioStats> {
  const query = db
    .select({
      total: sql<number>`count(distinct ${words.wordKey})::int`,
      cached: sql<number>`count(distinct ${words.wordKey}) filter (where exists (select 1 from ${wordAudio} a where a.word_key = ${words.wordKey} and a.accent = ${accent}))::int`,
    })
    .from(words);
  const [row] = userId == null ? await query : await query.where(eq(words.userId, userId));
  return { total: row?.total ?? 0, cached: row?.cached ?? 0 };
}
