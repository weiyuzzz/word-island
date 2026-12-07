import { createHash, randomBytes } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { normalizeWord } from "@/lib/utils";
import type { ApkgFieldMapping } from "@/lib/types";
import type { WordInput } from "./parse";
import { PASTE_MAX_WORDS } from "./paste";
import { unzipSync, zipListEntries, zipSync, type ZipEntryInfo } from "./zip";

/**
 * Anki .apkg 导入 / 导出（Issue #140）。
 * .apkg 是 zip 包；Anki 用过三种布局：Legacy 1（collection.anki2，schema 11）、
 * Legacy 2（collection.anki21，schema 15）、Latest（collection.anki21b，zstd 压缩，
 * schema 18）。v1 只支持 Legacy 1/2：现代 Anki 默认导出 Latest 版，同时附带一个
 * 只有一条占位笔记的 dummy collection.anki2——读它会静默导错，所以检测到
 * .anki21b（或 meta 却无 .anki21）时必须明确报错，而不是 fallback 到 dummy。
 * 词库结构：notes 表的 flds 列是 \x1f 分隔的字段值，字段名在 col.models 的 JSON 里；
 * 每条 note 按模型模板生成卡片（cards 表）。
 *
 * 依赖：node:sqlite（Node 24 内置，读 + 写都支持）与 node:zlib（zip.ts），零新依赖。
 * v1 只导文字：不导媒体 / 音频，不带 SRS 进度（导出按新卡片算）。
 */

/** 单个 .apkg 文件上限：与导入对话框的文件上限（5MB）一致。 */
export const APKG_MAX_BYTES = 5 * 1024 * 1024;
/** 单批上限：与批量粘贴导入（PASTE_MAX_WORDS）一致，500 词 / 批。 */
export const APKG_MAX_WORDS = PASTE_MAX_WORDS;
/** 导出模型的字段（固定顺序）：词 / 释义 / 例句。 */
export const APKG_MODEL_FIELDS = ["Front", "Back", "Example"] as const;

export interface ApkgNoteRow {
  fields: Record<string, string>;
}

export interface ApkgParseResult {
  /** 主模型（笔记最多的那个）的字段名，按模型定义顺序 */
  fields: string[];
  /** 每字段最多 3 条样本（去 HTML 后），供用户确认映射时参考 */
  fieldSamples: Record<string, string[]>;
  /** 按字段名启发式建议的映射；不明确时仍给出最佳猜测 */
  suggestedMapping: ApkgFieldMapping | null;
  /** 词 / 释义字段不能确定时为 true，调用方须让用户确认一次 */
  needsMapping: boolean;
  /** 主模型的笔记总数 */
  totalNotes: number;
  /** 超过 500 上限被截掉的笔记数 */
  truncated: number;
  /** 非主模型的笔记数（v1 跳过，不导入） */
  skippedOtherModels: number;
  /** 解析出的笔记（已按 500 上限截断），字段值已去 HTML */
  notes: ApkgNoteRow[];
}

interface AnkiModel {
  /** 0 普通模型，1 填空（Cloze）模型——v1 不支持填空卡 */
  type?: number;
  flds: { name: string }[];
}

/** 数字实体解码：超范围（含代理区）返回 null，调用方保留原串而不是抛错。 */
function decodeNumericEntity(code: string, hex: boolean): string | null {
  const n = parseInt(code, hex ? 16 : 10);
  if (!Number.isFinite(n) || n < 0 || n > 0x10ffff || (n >= 0xd800 && n <= 0xdfff)) return null;
  try {
    return String.fromCodePoint(n);
  } catch {
    return null;
  }
}

/** 命名实体（单遍解码用；数字实体走 decodeNumericEntity）。 */
const NAMED_ENTITIES: Record<string, string> = { nbsp: " ", lt: "<", gt: ">", quot: '"', amp: "&" };

/** 去 HTML：块级标签换行、其余标签去掉、实体解码；保留 \n 供释义分行用。 */
export function stripAnkiHtml(value: string): string {
  // 音频 / 输入框标记不是文本：先去掉，否则会残留进词字段（如 apple[sound:pron.mp3]）
  let s = value.replace(/\[(sound|type):[^\]]*\]/gi, "");
  s = s.replace(/<(br|hr|\/div|\/p|\/li|\/tr|\/h[1-6])[^>]*>/gi, "\n");
  s = s.replace(/<[^>]*>/g, "");
  // 实体单遍解码：一次扫描内同时处理命名实体与数字实体，解出的 & 不再被二次扫描——
  // 否则 &amp;#65; 会先变 &#65; 再变 A，字面内容被改写
  s = s.replace(/&(#\d+|#[xX][0-9a-fA-F]+|nbsp|lt|gt|quot|amp);/gi, (m, body: string) => {
    const lower = body.toLowerCase();
    if (lower.startsWith("#x")) return decodeNumericEntity(body.slice(2), true) ?? m;
    if (lower.startsWith("#")) return decodeNumericEntity(body.slice(1), false) ?? m;
    return NAMED_ENTITIES[lower] ?? m;
  });
  return s
    .replace(/\0/g, "")
    .split("\n")
    .map((line) => line.replace(/[ \t]+/g, " ").trim())
    .filter((line) => line !== "")
    .join("\n");
}

/** 字段名归一化：小写、去掉分隔符，中文保留。 */
function normalizeFieldName(name: string): string {
  return name.toLowerCase().replace(/[^a-z0-9\u4e00-\u9fff]+/g, "");
}

/** 字段名切词：驼峰与分隔符处断开，供整词匹配用（"Background" 不含 "back" 这个词）。 */
function fieldWords(name: string): string[] {
  return name
    .replace(/([a-z])([A-Z])/g, "$1 $2")
    .replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2")
    .split(/[^a-zA-Z0-9\u4e00-\u9fff]+/)
    .map((w) => w.toLowerCase())
    .filter(Boolean);
}

const WORD_FIELD_HINTS = ["front", "word", "单词", "正面", "问题", "question", "term", "vocabulary", "english", "expression", "vocab", "headword"];
const MEANING_FIELD_HINTS = ["back", "meaning", "释义", "背面", "中文", "definition", "answer", "答案", "chinese", "translation", "释意", "解释", "def"];
const EXAMPLE_FIELD_HINTS = ["example", "例句", "sentence", "例文", "sample", "usage", "例句翻译"];

/** 在字段名里找命中提示词的字段：先整名精确相等，再整词匹配（不用子串包含，避免 Background→back、Default→def 这类误命中）。 */
function findField(fields: string[], hints: string[], taken: Set<string>): string | null {
  const normalized = fields.map(normalizeFieldName);
  for (const hint of hints) {
    const idx = normalized.findIndex((n, i) => n === hint && !taken.has(fields[i]));
    if (idx >= 0) return fields[idx];
  }
  for (const hint of hints) {
    const idx = fields.findIndex((f, i) => !taken.has(f) && fieldWords(f).includes(hint));
    if (idx >= 0) return fields[idx];
  }
  return null;
}

/**
 * 按字段名启发式建议映射。
 * confident 当且仅当词字段与释义字段都按提示词找到；否则调用方须让用户确认一次。
 * 例句字段找不到时为 null（可选，不影响 confident）。
 */
export function suggestFieldMapping(fieldNames: string[]): { mapping: ApkgFieldMapping | null; confident: boolean } {
  if (fieldNames.length === 0) return { mapping: null, confident: false };
  const taken = new Set<string>();
  // 先找释义再找词：含 "English" 的释义字段（如 "English Meaning"）不能被词提示误判成词字段
  const meaningField = findField(fieldNames, MEANING_FIELD_HINTS, taken);
  if (meaningField) taken.add(meaningField);
  const wordField = findField(fieldNames, WORD_FIELD_HINTS, taken);
  if (wordField) taken.add(wordField);
  const exampleField = findField(fieldNames, EXAMPLE_FIELD_HINTS, taken);
  if (exampleField) taken.add(exampleField);
  if (!wordField || !meaningField) {
    // 不明确：用未被占用的字段按位置补猜测（首字段当词、次字段当释义、其余首个当例句），供确认页预填
    const rest = fieldNames.filter((f) => !taken.has(f));
    const guessWord = wordField ?? rest[0] ?? fieldNames[0];
    const guessMeaning = meaningField ?? rest.find((f) => f !== guessWord) ?? fieldNames[1] ?? fieldNames[0];
    const guessExample = exampleField ?? rest.find((f) => f !== guessWord && f !== guessMeaning) ?? null;
    return {
      mapping: { wordField: guessWord, meaningField: guessMeaning, exampleField: guessExample },
      confident: false,
    };
  }
  return { mapping: { wordField, meaningField, exampleField }, confident: true };
}

function withTempDb<T>(dbBytes: Uint8Array, fn: (db: DatabaseSync) => T): T {
  const dir = mkdtempSync(join(tmpdir(), "wi-apkg-"));
  try {
    const file = join(dir, "collection.anki2");
    writeFileSync(file, dbBytes);
    const db = new DatabaseSync(file, { readOnly: true });
    try {
      return fn(db);
    } finally {
      db.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** 解析 .apkg 文件（只读，不写库）。 */
export function parseApkg(bytes: Uint8Array): ApkgParseResult {
  if (bytes.length > APKG_MAX_BYTES) throw new Error("文件过大（限制 5MB）");
  // 先只读中央目录做布局判断（不解压）：现代 Anki 默认导出是 .anki21b（zstd），同时附带
  // 一个只有一条占位笔记的 dummy collection.anki2——直接读它会静默导错，必须明确拒掉。
  let entries: ZipEntryInfo[];
  try {
    entries = zipListEntries(bytes);
  } catch {
    throw new Error("不是有效的 .apkg 文件（无法解压）");
  }
  const names = entries.map((e) => e.name);
  const has21b = names.includes("collection.anki21b");
  const hasMeta = names.includes("meta");
  const has21 = names.includes("collection.anki21");
  const has2 = names.includes("collection.anki2");
  if (has21b || (hasMeta && !has21)) {
    throw new Error("这是新版 Anki 导出的词包（.anki21b），v1 暂不支持，请在 Anki 导出时勾选“支持旧版 Anki 版本”后重新导出");
  }
  // .anki21 优先于 .anki2：两者并存时 .anki2 只是占位文件
  const picked = has21 ? "collection.anki21" : has2 ? "collection.anki2" : null;
  if (!picked) throw new Error("不是有效的 .apkg 文件（找不到 collection.anki2）");
  let dbBytes: Uint8Array;
  try {
    const found = unzipSync(bytes, { only: new Set([picked]), entries }).get(picked);
    if (!found) throw new Error("missing");
    dbBytes = found;
  } catch (e) {
    // zip 炸弹类错误原样透传（用户要看懂是文件太大，不是文件损坏）；其余才转“无法解压”
    if (e instanceof Error && (e.message.startsWith("zip 条目过大") || e.message.startsWith("zip 解压后体积过大"))) {
      throw e;
    }
    throw new Error("不是有效的 .apkg 文件（无法解压）");
  }
  return withTempDb(dbBytes, (db) => {
    let modelsJson: string;
    try {
      const row = db.prepare("SELECT models FROM col LIMIT 1").get() as { models: string } | undefined;
      if (!row) throw new Error("empty col");
      modelsJson = row.models;
    } catch {
      throw new Error("不是有效的 .apkg 文件（词库结构损坏）");
    }
    let models: Record<string, AnkiModel>;
    try {
      models = JSON.parse(modelsJson) as Record<string, AnkiModel>;
    } catch {
      throw new Error("不是有效的 .apkg 文件（模型定义损坏）");
    }
    // JSON.parse("null") 成功返回 null：后面 models[...] 会抛裸 TypeError，这里先守住
    if (!models || typeof models !== "object") {
      throw new Error("不是有效的 .apkg 文件（模型定义损坏）");
    }
    // 先 COUNT 定主模型，再 LIMIT 取笔记：不把全表读进内存
    let counts: { mid: number; n: number }[];
    try {
      counts = db.prepare("SELECT mid, COUNT(*) AS n FROM notes GROUP BY mid").all() as { mid: number; n: number }[];
    } catch {
      throw new Error("不是有效的 .apkg 文件（笔记表损坏）");
    }
    let primaryMid = -1;
    let totalNotes = 0;
    let totalAll = 0;
    for (const c of counts) {
      totalAll += c.n;
      if (c.n > totalNotes) {
        primaryMid = c.mid;
        totalNotes = c.n;
      }
    }
    if (totalAll === 0) {
      throw new Error("这个词包里没有笔记");
    }
    // 主模型 = 笔记最多的模型；其他模型的笔记 v1 跳过
    const primaryModel = models[String(primaryMid)];
    if (!primaryModel || !Array.isArray(primaryModel.flds)) {
      throw new Error("不是有效的 .apkg 文件（模型定义损坏）");
    }
    if (primaryModel.type === 1) {
      throw new Error("这个词包是填空卡（Cloze），v1 暂不支持");
    }
    const fields = primaryModel.flds.map((f) => f.name).filter(Boolean);
    if (fields.length === 0) {
      throw new Error("不是有效的 .apkg 文件（模型定义损坏）");
    }
    let kept: { flds: string }[];
    try {
      kept = db.prepare("SELECT flds FROM notes WHERE mid = ? ORDER BY id ASC LIMIT ?").all(primaryMid, APKG_MAX_WORDS) as { flds: string }[];
    } catch {
      throw new Error("不是有效的 .apkg 文件（笔记表损坏）");
    }
    const notes: ApkgNoteRow[] = kept.map((r) => {
      const values = r.flds.split("\u001f");
      const record: Record<string, string> = {};
      fields.forEach((name, i) => {
        record[name] = stripAnkiHtml(values[i] ?? "");
      });
      return { fields: record };
    });
    const fieldSamples: Record<string, string[]> = {};
    for (const name of fields) {
      const samples: string[] = [];
      for (const n of notes) {
        const v = n.fields[name];
        if (v && samples.length < 3 && !samples.includes(v)) samples.push(v);
      }
      fieldSamples[name] = samples;
    }
    const { mapping, confident } = suggestFieldMapping(fields);
    return {
      fields,
      fieldSamples,
      suggestedMapping: mapping,
      needsMapping: !confident,
      totalNotes,
      truncated: Math.max(0, totalNotes - kept.length),
      skippedOtherModels: totalAll - totalNotes,
      notes,
    };
  });
}

export interface ApkgRowsResult {
  matched: WordInput[];
  /** 有词无释义：进 review 流程的“待补充”，由用户补中文意思 */
  unmatched: string[];
  errors: { line: number; reason: string }[];
  duplicatesInBatch: number;
}

/** 解析出的笔记按映射转成词条（文件内去重、500 上限已在 parseApkg 截断）。 */
export function apkgNotesToWords(notes: ApkgNoteRow[], mapping: ApkgFieldMapping): ApkgRowsResult {
  const matched: WordInput[] = [];
  const unmatched: string[] = [];
  const errors: { line: number; reason: string }[] = [];
  const seen = new Set<string>();
  let duplicatesInBatch = 0;
  notes.forEach((note, i) => {
    const line = i + 1;
    const word = (note.fields[mapping.wordField] ?? "").trim();
    const meaning = (note.fields[mapping.meaningField] ?? "").trim();
    const example = mapping.exampleField ? (note.fields[mapping.exampleField] ?? "").trim() : "";
    if (!word) {
      errors.push({ line, reason: "缺少单词" });
      return;
    }
    if (word.length > 64) {
      errors.push({ line, reason: `「${word.slice(0, 20)}…」单词过长` });
      return;
    }
    const key = normalizeWord(word);
    if (!key) {
      errors.push({ line, reason: "缺少单词" });
      return;
    }
    if (seen.has(key)) {
      duplicatesInBatch++;
      return;
    }
    seen.add(key);
    if (!meaning) {
      unmatched.push(word);
      return;
    }
    matched.push({ word, phonetic: "", pos: "", meaning, example, translation: "", difficulty: 2 });
  });
  return { matched, unmatched, errors, duplicatesInBatch };
}

// ---------- 导出：生成 .apkg ----------

const COL_DDL = `
CREATE TABLE col (
  id integer primary key, crt integer not null, mod integer not null, scm integer not null,
  ver integer not null, dty integer not null, usn integer not null, ls integer not null,
  conf text not null, models text not null, decks text not null, dconf text not null, tags text not null
);
CREATE TABLE notes (
  id integer primary key, guid text not null, mid integer not null, mod integer not null,
  usn integer not null, tags text not null, flds text not null, sfld integer not null,
  csum integer not null, flags integer not null, data text not null
);
CREATE TABLE cards (
  id integer primary key, nid integer not null, did integer not null, ord integer not null,
  mod integer not null, usn integer not null, type integer not null, queue integer not null,
  due integer not null, ivl integer not null, factor integer not null, reps integer not null,
  lapses integer not null, left integer not null, odue integer not null, odid integer not null,
  flags integer not null, data text not null
);
CREATE TABLE revlog (
  id integer primary key, cid integer not null, usn integer not null, ease integer not null,
  ivl integer not null, lastIvl integer not null, factor integer not null, time integer not null, type integer not null
);
CREATE TABLE graves (usn integer not null, oid integer not null, type integer not null);
CREATE INDEX ix_notes_usn on notes (usn);
CREATE INDEX ix_notes_csum on notes (csum);
CREATE INDEX ix_cards_usn on cards (usn);
CREATE INDEX ix_cards_nid on cards (nid);
CREATE INDEX ix_cards_sched on cards (did, queue, due);
CREATE INDEX ix_revlog_usn on revlog (usn);
CREATE INDEX ix_revlog_cid on revlog (cid);
`;

/** 导出时字段值转义：Anki 字段是 HTML，& < > 须转义，\x1f 是字段分隔符必须剔除（与导入侧 stripAnkiHtml 对称）。 */
export function escapeAnkiField(value: string): string {
  return value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/\u001f/g, "");
}

function makeGuid(seen: Set<string>): string {
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";
  for (;;) {
    let guid = "";
    const bytes = randomBytes(10);
    for (const b of bytes) guid += alphabet[b % alphabet.length];
    if (!seen.has(guid)) {
      seen.add(guid);
      return guid;
    }
  }
}

/**
 * 生成 .apkg 文件字节：词库名 + 词条 → collection.anki2（schema 11）+ media `{}`。
 * 模型固定三字段 Front / Back / Example；每条笔记一张新卡片（type 0 / queue 0，
 * 不带 SRS 进度，Anki 里按新卡片算）。空词库抛错（Anki 要求至少一张卡片）。
 */
export function buildApkg(deckName: string, items: WordInput[], opts?: { fields?: string[] }): Uint8Array {
  if (items.length === 0) throw new Error("词库是空的，没有可导出的单词");
  const fields = opts?.fields ?? [...APKG_MODEL_FIELDS];
  if (fields.length < 2) throw new Error("导出模型至少需要两个字段");
  const nowMs = Date.now();
  const nowSec = Math.floor(nowMs / 1000);
  const modelId = nowMs;
  const deckId = nowMs + 1;
  const model = {
    id: modelId,
    name: "Word Island",
    type: 0,
    mod: nowSec,
    usn: 0,
    sortf: 0,
    did: deckId,
    tmpls: [
      {
        name: "Card 1",
        ord: 0,
        qfmt: `{{${fields[0]}}}`,
        afmt: `{{FrontSide}}\n\n<hr id=answer>\n\n{{${fields[1]}}}${fields[2] ? `\n\n{{#${fields[2]}}}<br><br>{{${fields[2]}}}{{/${fields[2]}}}` : ""}`,
      },
    ],
    flds: fields.map((name, ord) => ({ name, ord, sticky: false, rtl: false, font: "Arial", size: 20 })),
    css: ".card {\n font-family: arial;\n font-size: 20px;\n text-align: center;\n color: black;\n background-color: white;\n}\n",
    latexPre: "\\documentclass[12pt]{article}\n\\special{papersize=3in,5in}\n\\usepackage[utf8]{inputenc}\n\\usepackage{amssymb,amsmath}\n\\pagestyle{empty}\n\\setlength{\\parindent}{0in}\n\\begin{document}\n",
    latexPost: "\\end{document}",
    req: [[0, "any", [0]]],
  };
  const defaultDeck = {
    id: 1,
    mod: nowSec,
    name: "Default",
    desc: "",
    dyn: 0,
    collapsed: false,
    browserCollapsed: false,
    conf: 1,
    newToday: [0, 0],
    revToday: [0, 0],
    lrnToday: [0, 0],
    timeToday: [0, 0],
  };
  const deck = {
    ...defaultDeck,
    id: deckId,
    name: deckName,
  };
  const modelsJson = JSON.stringify({ [String(modelId)]: model });
  const decksJson = JSON.stringify({ "1": defaultDeck, [String(deckId)]: deck });
  const dconfJson = JSON.stringify({
    "1": {
      id: 1,
      name: "Default",
      replayq: true,
      lapse: { leechFails: 8, minInt: 1, delays: [10], leechAction: 1 },
      rev: { perDay: 200, ease4: 1.3, fuzz: 0.05, minSpace: 1, ivlFct: 1, maxIvl: 36500, bury: true },
      new: { perDay: 20, delays: [1, 10], ints: [1, 4, 0], initialFactor: 2500, bury: true, order: 1 },
      maxTaken: 60,
      autoplay: true,
      timer: 0,
      dyn: false,
    },
  });
  const confJson = JSON.stringify({ curModel: modelId, nextPos: items.length + 1 });

  const dir = mkdtempSync(join(tmpdir(), "wi-apkg-build-"));
  try {
    const file = join(dir, "collection.anki2");
    const db = new DatabaseSync(file);
    try {
      db.exec(COL_DDL);
      const insertCol = db.prepare("INSERT INTO col (id, crt, mod, scm, ver, dty, usn, ls, conf, models, decks, dconf, tags) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)");
      insertCol.run(1, nowSec, nowMs, nowMs, 11, 0, 0, 0, confJson, modelsJson, decksJson, dconfJson, "{}");
      const insertNote = db.prepare("INSERT INTO notes (id, guid, mid, mod, usn, tags, flds, sfld, csum, flags, data) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)");
      const insertCard = db.prepare("INSERT INTO cards (id, nid, did, ord, mod, usn, type, queue, due, ivl, factor, reps, lapses, left, odue, odid, flags, data) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)");
      const guids = new Set<string>();
      // 字段值按字段名落位（与解析侧的映射逻辑一致）；自定义字段名无法确定时按位置兜底。
      const { mapping: buildMapping } = suggestFieldMapping(fields);
      items.forEach((item, i) => {
        const noteId = nowMs + 2 + i;
        const cardId = nowMs + 2 + items.length + i;
        const values = fields.map((name, idx) => {
          if (buildMapping && name === buildMapping.wordField) return escapeAnkiField(item.word);
          if (buildMapping && name === buildMapping.meaningField) return escapeAnkiField(item.meaning);
          if (buildMapping?.exampleField && name === buildMapping.exampleField) return escapeAnkiField(item.example);
          if (!buildMapping) return idx === 0 ? escapeAnkiField(item.word) : idx === 1 ? escapeAnkiField(item.meaning) : escapeAnkiField(item.example);
          return "";
        });
        const flds = values.join("\u001f");
        const sfld = stripAnkiHtml(item.word);
        const csum = parseInt(createHash("sha1").update(sfld).digest("hex").slice(0, 8), 16);
        insertNote.run(noteId, makeGuid(guids), modelId, nowSec, -1, "", flds, sfld, csum, 0, "");
        insertCard.run(cardId, noteId, deckId, 0, nowSec, -1, 0, 0, i + 1, 0, 0, 0, 0, 0, 0, 0, 0, "");
      });
    } finally {
      db.close();
    }
    const dbBytes = readFileSync(file);
    return zipSync([
      { name: "collection.anki2", data: dbBytes },
      { name: "media", data: new TextEncoder().encode("{}") },
    ]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
