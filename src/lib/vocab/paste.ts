import { normalizeWord } from "@/lib/utils";
import type { ParseIssue } from "./parse";

/** 批量粘贴导入（Issue #97）：每行一个单词，上限 500 词 */
export const PASTE_MAX_WORDS = 500;
/** 与 CSV/JSON 解析（parse.ts sanitizeItem）一致的单词长度上限 */
export const PASTE_MAX_WORD_LENGTH = 64;

/**
 * 粘贴行的格式：归一化后只允许英文字母（含拉丁扩展字母）、连字符、撇号。
 * 空格、多词短语、数字、中文、标点（首尾标点会被 normalizeWord 先剥掉）
 * 都不合法；长度超过 64 也拒绝。
 */
const PASTE_WORD_RE = /^[a-z\u00c0-\u024f][a-z\u00c0-\u024f'-]*$/i;

/**
 * 单词格式校验（Issue #115）：归一化后的 key 只允许英文字母（含拉丁扩展
 * 字母）、连字符、撇号。采集箱（API / 网页手动添加 / 书屿划词）与批量粘贴
 * 共用同一份正则，不另写。注意：调用方先 normalizeWord 再调这里；
 * 长度上限（64）由调用方另行校验。
 */
export function isValidWordFormat(key: string): boolean {
  return PASTE_WORD_RE.test(key);
}

export interface PasteParseResult {
  /** 校验通过、去重、截断后的单词（归一化小写，按粘贴顺序） */
  words: string[];
  /** 格式非法的行（行号按原文本计，空行不计） */
  issues: ParseIssue[];
  /** 超过 500 上限被截掉的有效单词数 */
  truncated: number;
  /** 批量内重复（大小写归一后相同）的个数 */
  duplicatesInBatch: number;
  /** 格式有效的总行数（words + duplicatesInBatch + truncated） */
  validCount: number;
}

export function parsePastedWords(text: string, maxWords: number = PASTE_MAX_WORDS): PasteParseResult {
  const lines = text.split(/\r\n|\r|\n/);
  const words: string[] = [];
  const issues: ParseIssue[] = [];
  const seen = new Set<string>();
  let truncated = 0;
  let duplicatesInBatch = 0;

  lines.forEach((rawLine, i) => {
    const line = i + 1;
    const raw = rawLine.trim();
    if (!raw) return;
    const key = normalizeWord(raw);
    if (!key) {
      issues.push({ line, reason: `「${raw.slice(0, 20)}」不是有效单词` });
      return;
    }
    if (key.length > PASTE_MAX_WORD_LENGTH) {
      issues.push({ line, reason: `「${key.slice(0, 20)}…」单词过长（超过 ${PASTE_MAX_WORD_LENGTH} 字符）` });
      return;
    }
    if (!PASTE_WORD_RE.test(key)) {
      issues.push({ line, reason: `「${raw.slice(0, 20)}」格式无效，仅支持英文字母、连字符与撇号，每行一个单词` });
      return;
    }
    if (seen.has(key)) {
      duplicatesInBatch++;
      return;
    }
    seen.add(key);
    if (words.length >= maxWords) {
      truncated++;
      return;
    }
    words.push(key);
  });

  return { words, issues, truncated, duplicatesInBatch, validCount: words.length + duplicatesInBatch + truncated };
}
