import { db } from "@/db";
import { articleNotes, decks, dictionaryEntries, wordProgress, words } from "@/db/schema";
import { and, asc, desc, eq, gt, ilike, inArray, ne, or, sql } from "drizzle-orm";
import { BUILTIN_DECKS, rowToWord } from "@/data/vocabulary";
import { parseImport, toCsv, toJson, type ImportFormat, type WordInput } from "@/lib/vocab/parse";
import { apkgNotesToWords, buildApkg, parseApkg } from "@/lib/vocab/apkg";
import { normalizeEcdictPos } from "@/lib/vocab/parse-meaning";
import { parsePastedWords } from "@/lib/vocab/paste";
import { lemmatize } from "@/lib/reading/text";
import type { ApkgFieldMapping, CrossDeckDuplicate, DeckSummary, ImportResult, MatchedWord, PasteMatchResult, WordStatus, WordView } from "@/lib/types";
import { normalizeWord } from "@/lib/utils";
import { prefetchAudioInBackground } from "./audio";
import { ensureSeeded } from "./player";
import { currentUserId } from "./session";
import { wrongPoolCondition } from "./study";
import { getCachedExamplesMany } from "./examples";

export async function listDecks(): Promise<DeckSummary[]> {
  await ensureSeeded();
  const uid = await currentUserId();
  const rows = await db
    .select({
      id: decks.id,
      slug: decks.slug,
      name: decks.name,
      description: decks.description,
      kind: decks.kind,
      color: decks.color,
      createdAt: decks.createdAt,
      total: sql<number>`count(${words.id})::int`,
      learned: sql<number>`count(${wordProgress.id}) filter (where ${wordProgress.status} <> 'new')::int`,
      mastered: sql<number>`count(${wordProgress.id}) filter (where ${wordProgress.status} = 'mastered')::int`,
      due: sql<number>`count(${wordProgress.id}) filter (where ${wordProgress.status} <> 'new' and ${wordProgress.nextReviewAt} <= now() and not ${wordProgress.known})::int`,
      // 错题计数与抽样同一口径（Issue #153）：攻克休整期的词不计入
      wrong: sql<number>`count(${wordProgress.id}) filter (where ${wordProgress.wrongCount} > 0 and not ${wordProgress.known} and ${wrongPoolCondition(new Date())})::int`,
    })
    .from(decks)
    .leftJoin(words, eq(words.deckId, decks.id))
    .leftJoin(wordProgress, eq(wordProgress.wordId, words.id))
    .where(eq(decks.userId, uid))
    .groupBy(decks.id)
    .orderBy(asc(decks.kind), asc(decks.id));
  return rows.map((r) => ({
    id: r.id,
    slug: r.slug,
    name: r.name,
    description: r.description,
    kind: r.kind === "builtin" ? "builtin" : "custom",
    color: r.color,
    total: r.total,
    learned: r.learned,
    mastered: r.mastered,
    due: r.due,
    wrong: r.wrong,
  }));
}

export interface WordFilter {
  deckId: number | null;
  q?: string;
  status?: WordStatus | "all";
  wrongOnly?: boolean;
  limit?: number;
  offset?: number;
}

export async function getWords(filter: WordFilter): Promise<{ items: WordView[]; total: number }> {
  await ensureSeeded();
  const uid = await currentUserId();
  const limit = Math.min(200, Math.max(1, filter.limit ?? 60));
  const offset = Math.max(0, filter.offset ?? 0);
  const conditions = [eq(words.userId, uid)];
  if (filter.deckId) conditions.push(eq(words.deckId, filter.deckId));
  if (filter.q?.trim()) {
    const pattern = `%${filter.q.trim()}%`;
    conditions.push(or(ilike(words.word, pattern), ilike(words.meaning, pattern))!);
  }
  if (filter.status && filter.status !== "all") {
    if (filter.status === "new") {
      // Issue #168 A-9：已标熟悉的新词（known）不算“新词”，与统计页 statusCounts.new 同口径
      conditions.push(or(sql`${wordProgress.id} is null`, and(eq(wordProgress.status, "new"), eq(wordProgress.known, false)))!);
    } else {
      conditions.push(eq(wordProgress.status, filter.status));
    }
  }
  // 错词筛选即错词池口径（Issue #153）：已标熟悉（known，Issue #98）的词已退出错词池，
  // 攻克休整期的词也不再列出，与 countDue / 抽样一致
  if (filter.wrongOnly) conditions.push(and(gt(wordProgress.wrongCount, 0), eq(wordProgress.known, false), wrongPoolCondition(new Date()))!);
  const where = and(...conditions);

  const [countRow] = await db
    .select({ count: sql<number>`count(*)::int` })
    .from(words)
    .leftJoin(wordProgress, eq(wordProgress.wordId, words.id))
    .where(where);

  const rows = await db
    .select({ w: words, p: wordProgress })
    .from(words)
    .leftJoin(wordProgress, eq(wordProgress.wordId, words.id))
    .where(where)
    .orderBy(filter.wrongOnly ? desc(wordProgress.wrongCount) : asc(words.id))
    .limit(limit)
    .offset(offset);

  // AI 例句缓存（Issue #137）：一次查完本页词的缓存，随词条一起返回
  const cached = await getCachedExamplesMany(rows.map(({ w }) => w.wordKey));

  return {
    total: countRow?.count ?? 0,
    items: rows.map(({ w, p }) => ({
      id: w.id,
      deckId: w.deckId,
      word: w.word,
      phonetic: w.phonetic,
      pos: w.pos,
      meaning: w.meaning,
      example: w.example,
      translation: w.translation,
      difficulty: w.difficulty,
      status: (p?.status as WordStatus) ?? "new",
      proficiency: p?.proficiency ?? 0,
      streak: p?.streak ?? 0,
      correctCount: p?.correctCount ?? 0,
      wrongCount: p?.wrongCount ?? 0,
      nextReviewAt: p?.nextReviewAt?.toISOString() ?? null,
      lastReviewedAt: p?.lastReviewedAt?.toISOString() ?? null,
      cachedExamples: cached.get(w.wordKey) ?? [],
    })),
  };
}

export async function createDeck(name: string, description = ""): Promise<{ id: number; name: string }> {
  const uid = await currentUserId();
  const trimmed = name.trim();
  if (!trimmed) throw new Error("请输入词库名称");
  if (trimmed.length > 40) throw new Error("词库名称请控制在 40 字以内");
  const [deck] = await db.insert(decks).values({ userId: uid, name: trimmed, description: description.trim(), kind: "custom", color: "leaf" }).returning();
  return { id: deck.id, name: deck.name };
}

/**
 * 删除词书（含内置词库）。
 * 联动影响：
 * - words 按 FK 级联删除 → wordProgress（学习进度/间隔计划）级联消失 → reviewLogs 级联消失
 * - studySessions 只保留 deckId 数字（无外键），deckName 文本保留，历史场次仍可读
 * - 群岛的解锁进度基于内置词库的已学词数，删除内置词书会导致对应邻岛回落锁定（重新学习后可再解锁）
 * - articleNotes.wordId 是无外键的软引用，删除词书后置空避免悬垂
 */
export async function deleteDeck(id: number): Promise<void> {
  const uid = await currentUserId();
  await db.transaction(async (tx) => {
    const [deck] = await tx.select().from(decks).where(and(eq(decks.id, id), eq(decks.userId, uid)));
    if (!deck) throw new Error("词库不存在");
    // 该词书下笔记的 wordId 软引用置空（笔记本身保留，只是断开与单词的关联）
    const wordIds = await tx.select({ id: words.id }).from(words).where(eq(words.deckId, id));
    if (wordIds.length > 0) {
      await tx
        .update(articleNotes)
        .set({ wordId: null })
        .where(and(eq(articleNotes.userId, uid), inArray(articleNotes.wordId, wordIds.map((w) => w.id))));
    }
    await tx.delete(decks).where(eq(decks.id, id));
  });
}

/** 恢复内置词书：按官方词表重新播种（学习进度从零开始） */
export async function restoreBuiltinDeck(slug: string): Promise<{ deckId: number; wordCount: number }> {
  const uid = await currentUserId();
  const def = BUILTIN_DECKS.find((d) => d.slug === slug);
  if (!def) throw new Error("没有这个内置词书");
  const [existing] = await db.select({ id: decks.id }).from(decks).where(and(eq(decks.userId, uid), eq(decks.slug, slug)));
  if (existing) throw new Error(`「${def.name}」已经存在，无需恢复`);
  const deckWords = def.words.map(rowToWord);
  const deckId = await db.transaction(async (tx) => {
    const [deck] = await tx
      .insert(decks)
      .values({ userId: uid, slug: def.slug, name: def.name, description: def.description, kind: "builtin", color: def.color })
      .returning();
    for (let i = 0; i < deckWords.length; i += 200) {
      await tx
        .insert(words)
        .values(deckWords.slice(i, i + 200).map((w) => ({ userId: uid, deckId: deck.id, wordKey: normalizeWord(w.word), ...w })))
        .onConflictDoNothing();
    }
    return deck.id;
  });
  prefetchAudioInBackground(deckWords.map((w) => w.word));
  return { deckId, wordCount: deckWords.length };
}

function validateInput(input: WordInput): WordInput {
  const word = input.word.trim();
  const meaning = input.meaning.trim();
  if (!word) throw new Error("请输入单词");
  if (!meaning) throw new Error("请输入中文释义");
  return {
    word,
    meaning,
    phonetic: input.phonetic?.trim() ?? "",
    pos: input.pos?.trim() ?? "",
    example: input.example?.trim() ?? "",
    translation: input.translation?.trim() ?? "",
    difficulty: Math.min(5, Math.max(1, Math.round(Number(input.difficulty) || 2))),
  };
}

/** 校验词库归属，返回词库行 */
async function ownedDeck(deckId: number, uid: number) {
  const [deck] = await db.select().from(decks).where(and(eq(decks.id, deckId), eq(decks.userId, uid)));
  if (!deck) throw new Error("词库不存在");
  return deck;
}

/**
 * 跨词库查重：查询这些词在当前用户的其他词库（可排除一个目标词库）中是否已存在。
 * 用于添加/导入单词时提示用户「该词已在 XX 词库中出现」，避免跨词库重复录入。
 */
export async function findCrossDeckDuplicates(wordsToCheck: string[], excludeDeckId?: number | null): Promise<CrossDeckDuplicate[]> {
  const keys = [...new Set(wordsToCheck.map(normalizeWord).filter(Boolean))];
  if (keys.length === 0) return [];
  const uid = await currentUserId();
  const conditions = [eq(words.userId, uid), inArray(words.wordKey, keys)];
  if (excludeDeckId) conditions.push(ne(words.deckId, excludeDeckId));
  const rows = await db
    .selectDistinct({ word: words.word, deckId: words.deckId, deckName: decks.name })
    .from(words)
    .innerJoin(decks, eq(decks.id, words.deckId))
    .where(and(...conditions));
  return rows;
}

export async function addWord(deckId: number, input: WordInput): Promise<number> {
  const uid = await currentUserId();
  await ownedDeck(deckId, uid);
  const clean = validateInput(input);
  const inserted = await db
    .insert(words)
    .values({ userId: uid, ...clean, deckId, wordKey: normalizeWord(clean.word) })
    .onConflictDoNothing()
    .returning({ id: words.id });
  if (inserted.length === 0) throw new Error(`「${clean.word}」已经在这个词库中了`);
  prefetchAudioInBackground([clean.word]);
  return inserted[0].id;
}

export async function updateWord(id: number, input: WordInput): Promise<void> {
  const uid = await currentUserId();
  const [existing] = await db.select().from(words).where(and(eq(words.id, id), eq(words.userId, uid)));
  if (!existing) throw new Error("单词不存在");
  const clean = validateInput(input);
  const key = normalizeWord(clean.word);
  if (key !== existing.wordKey) {
    const [dup] = await db.select({ id: words.id }).from(words).where(and(eq(words.deckId, existing.deckId), eq(words.wordKey, key)));
    if (dup) throw new Error(`「${clean.word}」已经在这个词库中了`);
  }
  await db.update(words).set({ ...clean, wordKey: key }).where(eq(words.id, id));
}

export async function deleteWord(id: number): Promise<void> {
  const uid = await currentUserId();
  await db.delete(words).where(and(eq(words.id, id), eq(words.userId, uid)));
}

export interface ImportInput {
  deckId: number | null;
  newDeckName: string | null;
  text: string;
  format: ImportFormat;
}

/** 导入：跳过已存在的单词（保留其学习记录），分批写入 */
export async function importWords(input: ImportInput): Promise<ImportResult> {
  const uid = await currentUserId();
  const parsed = parseImport(input.text, input.format);
  if (parsed.items.length === 0 && parsed.issues.length > 0 && !input.deckId && !input.newDeckName) {
    return { deckId: 0, deckName: "", imported: 0, duplicates: 0, duplicatesInFile: parsed.duplicatesInFile, crossDeckDuplicates: 0, errors: parsed.issues, importedWords: [], alreadyInVocabWords: [] };
  }
  return db.transaction(async (tx) => {
    let deckId = input.deckId;
    let deckName = "";
    if (!deckId) {
      const name = input.newDeckName?.trim();
      if (!name) throw new Error("请选择词库或输入新词库名称");
      const [deck] = await tx.insert(decks).values({ userId: uid, name, kind: "custom", color: "leaf" }).returning();
      deckId = deck.id;
      deckName = deck.name;
    } else {
      const [deck] = await tx.select().from(decks).where(and(eq(decks.id, deckId), eq(decks.userId, uid)));
      if (!deck) throw new Error("词库不存在");
      deckName = deck.name;
    }
    const existing = await tx.select({ key: words.wordKey }).from(words).where(eq(words.deckId, deckId));
    const existingKeys = new Set(existing.map((e) => e.key));
    let duplicates = 0;
    // 已在目标词库而跳过的 key（Issue #115 M1）：词已在词库中，
    // 采集箱标记 imported 时同样算“已处理”，见 alreadyInVocabWords。
    const duplicateKeys = new Set<string>();
    const toInsert = [];
    for (const item of parsed.items) {
      const key = normalizeWord(item.word);
      if (existingKeys.has(key)) {
        duplicates++;
        duplicateKeys.add(key);
        continue;
      }
      existingKeys.add(key);
      toInsert.push({ userId: uid, ...item, deckId, wordKey: key });
    }
    for (let i = 0; i < toInsert.length; i += 200) {
      await tx.insert(words).values(toInsert.slice(i, i + 200)).onConflictDoNothing();
    }
    // 跨词库查重：统计本次导入的词里，有多少已在用户的其他词库出现过（不跳过，仅提示）
    let crossDeckDuplicates = 0;
    const insertKeys = [...new Set(toInsert.map((w) => w.wordKey))];
    // 已在其他词库的 key（Issue #115 M1）：与目标词库重复的一并进
    // alreadyInVocabWords，采集箱按 importedWords ∪ alreadyInVocabWords 标记。
    const crossKeys: string[] = [];
    if (insertKeys.length > 0) {
      const crossRows = await tx
        .selectDistinct({ key: words.wordKey })
        .from(words)
        .where(and(eq(words.userId, uid), ne(words.deckId, deckId), inArray(words.wordKey, insertKeys)));
      crossDeckDuplicates = crossRows.length;
      crossKeys.push(...crossRows.map((r) => r.key));
    }
    // 后台预取本次导入单词的发音（不阻塞返回；漏拉的会在播放时按需补拉）
    prefetchAudioInBackground(toInsert.map((w) => w.word));
    return {
      deckId,
      deckName,
      // N1（re-review）：计数与标记同源——imported 取 insertKeys.length，
      // 与 importedWords 是同一集合，不再依赖 toInsert 内部去重的不变量。
      imported: insertKeys.length,
      duplicates,
      duplicatesInFile: parsed.duplicatesInFile,
      crossDeckDuplicates,
      errors: parsed.issues.slice(0, 50),
      importedWords: insertKeys,
      alreadyInVocabWords: [...new Set([...duplicateKeys, ...crossKeys])],
    };
  });
}

/**
 * 批量粘贴自动匹配（Issue #97）：点「下一步」后的预览。
 * 去重（Issue #112）：扩大到用户全部本地词库——命中目标词库进 duplicates，
 * 命中其他词库进 crossDeckDuplicates（附词库名）；deckId 为 null 时同样去重，
 * 全部算其他词库。已删的词库无 words 行、自动排除；已恢复的内置词库有行、
 * 自动包含。命中用户词库的词不再进“已匹配”。
 * 匹配链：内置词表 → ECDICT 表；两处都没有中文释义的进待补充。
 * 注意：在线词典（dictionaryapi.dev）只返回英文释义，而导入要求中文释义，
 * 所以它永远给不出已匹配项——匹配链到此为止，不调在线 API（也避免了
 * 一次粘贴最多 500 次网络请求）。ECDICT 只有英文释义（definition、无
 * translation）时同样算未匹配，不拿英文释义占中文释义的位置。
 * 写入不走这里：确认导入时把已匹配 + 已补齐的词拼成 JSON 调 importWords，
 * 复用它的分批写入、去重与发音预取。
 */
export async function matchPastedWords(deckId: number | null, text: string): Promise<PasteMatchResult> {
  const uid = await currentUserId();
  const parsed = parsePastedWords(text);
  const base = {
    errors: parsed.issues,
    truncated: parsed.truncated,
    duplicatesInBatch: parsed.duplicatesInBatch,
    validCount: parsed.validCount,
  };
  if (parsed.words.length === 0) {
    return { ...base, matched: [], unmatched: [], duplicates: [], crossDeckDuplicates: [] };
  }

  // 与目标词库去重：原形或词元已在库中都算重复（粘贴 studies 而库里有 study 也跳过）。
  // deckId 为空 = 导入到新建词库，库里没有词，跳过这步（其他词库的去重在下面统一做）。
  let candidates = parsed.words;
  const duplicates: string[] = [];
  if (deckId) {
    await ownedDeck(deckId, uid);
    const existing = await db.select({ key: words.wordKey }).from(words).where(eq(words.deckId, deckId));
    const existingKeys = new Set(existing.map((e) => e.key));
    candidates = [];
    for (const w of parsed.words) {
      const lemma = lemmatize(w);
      if (existingKeys.has(w) || existingKeys.has(lemma)) duplicates.push(w);
      else candidates.push(w);
    }
  }
  if (candidates.length === 0) {
    return { ...base, matched: [], unmatched: [], duplicates, crossDeckDuplicates: [] };
  }

  // 原形 + 词元两套 key 一次查完，避免逐词 N+1
  const allKeys = new Set<string>();
  const lemmaByKey = new Map<string, string>();
  for (const w of candidates) {
    const lemma = lemmatize(w);
    lemmaByKey.set(w, lemma);
    allKeys.add(w);
    allKeys.add(lemma);
  }
  const keyList = [...allKeys];

  // 用户全部本地词库命中（Issue #112）：一次查完，inner join 取词库名。
  // words.deckId 非空且带级联删除，已删的词库无行、自动排除；已恢复的
  // 内置词库有行、自动包含；自定义词库同理。
  const userWordRows = await db
    .select({
      wordKey: words.wordKey,
      deckId: words.deckId,
      deckName: decks.name,
    })
    .from(words)
    .innerJoin(decks, eq(decks.id, words.deckId))
    .where(and(eq(words.userId, uid), inArray(words.wordKey, keyList)))
    .orderBy(asc(words.id));
  const userWordByKey = new Map<string, { deckId: number; deckName: string }>();
  for (const r of userWordRows) {
    if (!userWordByKey.has(r.wordKey)) userWordByKey.set(r.wordKey, { deckId: r.deckId, deckName: r.deckName });
  }

  // 去重优先级（两者都按“先命中者胜”，互不冲突）：
  // ① 原形优先于词元：同一词先查原形 key（w），未命中再查词元 key（lemma）；
  // ② 同一 key 在多个词库时取 id 最小的行（先播种/先建的词库）——
  // userWordRows 已按 id 升序，userWordByKey 只保留每 key 的首个命中。
  // 命中用户词库的词进 crossDeckDuplicates，不再进“已匹配”（vocab 来源已失效）。
  const crossDeckDuplicates: CrossDeckDuplicate[] = [];
  const matchCandidates: string[] = [];
  for (const w of candidates) {
    const lemma = lemmaByKey.get(w)!;
    const hit = userWordByKey.get(w) ?? userWordByKey.get(lemma);
    if (hit) crossDeckDuplicates.push({ word: w, deckId: hit.deckId, deckName: hit.deckName });
    else matchCandidates.push(w);
  }

  const builtinByKey = new Map<string, WordInput>();
  for (const deck of BUILTIN_DECKS) {
    for (const r of deck.words) {
      const k = normalizeWord(r[0]);
      if (!builtinByKey.has(k)) builtinByKey.set(k, rowToWord(r));
    }
  }

  const ecdictRows = await db
    .select({
      word: dictionaryEntries.word,
      wordKey: dictionaryEntries.wordKey,
      phonetic: dictionaryEntries.phonetic,
      pos: dictionaryEntries.pos,
      definition: dictionaryEntries.definition,
      translation: dictionaryEntries.translation,
    })
    .from(dictionaryEntries)
    .where(inArray(dictionaryEntries.wordKey, keyList));
  const ecdictByKey = new Map<string, (typeof ecdictRows)[number]>();
  for (const r of ecdictRows) {
    if (!ecdictByKey.has(r.wordKey)) ecdictByKey.set(r.wordKey, r);
  }

  const matched: MatchedWord[] = [];
  const unmatched: string[] = [];
  for (const w of matchCandidates) {
    const lemma = lemmaByKey.get(w)!;
    const builtin = builtinByKey.get(w) ?? builtinByKey.get(lemma);
    if (builtin) {
      matched.push({ ...builtin, source: "builtin" });
      continue;
    }
    const ecdict = ecdictByKey.get(w) ?? ecdictByKey.get(lemma);
    if (ecdict?.translation) {
      // ECDICT 表没有例句字段，example 留空由用户补
      // ECDICT pos 是百分比格式（如 n:46/v:54），归一化后才进复核页与词库（Issue #158）
      matched.push({
        word: ecdict.word,
        phonetic: ecdict.phonetic,
        pos: normalizeEcdictPos(ecdict.pos),
        meaning: ecdict.translation,
        example: "",
        translation: "",
        difficulty: 2,
        source: "ecdict",
      });
      continue;
    }
    unmatched.push(w);
  }
  return { ...base, matched, unmatched, duplicates, crossDeckDuplicates };
}

export interface ApkgMatchResult {
  /** 映射不明确时为 true：字段名与样本已返回，待用户确认映射后再调一次 */
  needsMapping: boolean;
  fields: string[];
  fieldSamples: Record<string, string[]>;
  suggestedMapping: ApkgFieldMapping | null;
  /** 映射确定后才有：与粘贴匹配同一形状的 review 数据，可直接进复核页 */
  result: PasteMatchResult | null;
}

/**
 * Anki .apkg 导入预览（Issue #140）：解析 → 字段映射 → 转词条 → 去重，只预览不写库。
 * 写入不走这里：确认导入时把已匹配 + 已补齐的词拼成 JSON 调 importWords（与粘贴流程同一出口）。
 * 去重只按词形精确匹配（不做词元归一）：Anki 词包里 studies / study 常是两个独立卡片，
 * 按词元去重会误伤；写库时 importWords 同样按精确 key 去重，两处口径一致。
 */
export async function matchApkgWords(deckId: number | null, dataBase64: string, mapping?: ApkgFieldMapping | null): Promise<ApkgMatchResult> {
  const uid = await currentUserId();
  // 先鉴权再解析：别让未授权请求走到解压 + 写临时 SQLite 这步
  if (deckId) await ownedDeck(deckId, uid);
  // Buffer.from(dataBase64, "base64") 对非法 base64 永不抛错，只会产出空/短 buffer，所以这里不用 try/catch
  const bytes = Buffer.from(dataBase64, "base64");
  if (bytes.length === 0) throw new Error("文件内容为空");
  const parsed = parseApkg(bytes);
  if (!mapping && parsed.needsMapping) {
    return { needsMapping: true, fields: parsed.fields, fieldSamples: parsed.fieldSamples, suggestedMapping: parsed.suggestedMapping, result: null };
  }
  const useMapping = mapping ?? parsed.suggestedMapping;
  if (!useMapping) throw new Error("无法确定字段映射");
  const unknown = [useMapping.wordField, useMapping.meaningField, useMapping.exampleField]
    .filter((f): f is string => !!f)
    .filter((f) => !parsed.fields.includes(f));
  if (unknown.length > 0) throw new Error(`映射字段不存在：${unknown.join("、")}`);
  if (useMapping.wordField === useMapping.meaningField) throw new Error("词和释义不能是同一个字段");
  if (useMapping.exampleField && (useMapping.exampleField === useMapping.wordField || useMapping.exampleField === useMapping.meaningField)) {
    throw new Error("例句不能与词或释义是同一个字段");
  }
  const rows = apkgNotesToWords(parsed.notes, useMapping);
  // 跳过非主模型是提示不是错误：不进 errors（第 0 行的错误在复核页会显示成“第 0 行”）
  const notices: string[] = [];
  if (parsed.skippedOtherModels > 0) {
    notices.push(`跳过 ${parsed.skippedOtherModels} 条非主模型的笔记（v1 只导入笔记最多的模型）`);
  }
  const base = {
    errors: rows.errors,
    notices,
    truncated: parsed.truncated,
    duplicatesInBatch: rows.duplicatesInBatch,
    validCount: rows.matched.length + rows.unmatched.length + rows.duplicatesInBatch,
  };
  if (rows.matched.length === 0 && rows.unmatched.length === 0) {
    return {
      needsMapping: false,
      fields: parsed.fields,
      fieldSamples: parsed.fieldSamples,
      suggestedMapping: parsed.suggestedMapping,
      result: { ...base, matched: [], unmatched: [], duplicates: [], crossDeckDuplicates: [] },
    };
  }
  // 与目标词库去重（精确 key）；deckId 为空 = 新建词库，跳过这步
  const duplicates: string[] = [];
  let candidates = [...rows.matched.map((m) => m.word), ...rows.unmatched];
  if (deckId) {
    const existing = await db.select({ key: words.wordKey }).from(words).where(eq(words.deckId, deckId));
    const existingKeys = new Set(existing.map((e) => e.key));
    const kept: string[] = [];
    for (const w of candidates) {
      if (existingKeys.has(normalizeWord(w))) duplicates.push(w);
      else kept.push(w);
    }
    candidates = kept;
  }
  // 用户全部本地词库命中：命中者进 crossDeckDuplicates，不再进“已匹配”。
  // 注意与粘贴流程（Issue #112）不同：这里只按词形精确 key 查，不查词元——
  // apkg 包里的 studies 在别库已有 study 时不会命中，会当新词导入（函数头注释已说明取舍）。
  const crossDeckDuplicates: CrossDeckDuplicate[] = [];
  const matchCandidates: string[] = [];
  if (candidates.length > 0) {
    const keys = [...new Set(candidates.map((w) => normalizeWord(w)).filter(Boolean))];
    const userWordRows = await db
      .select({ wordKey: words.wordKey, deckId: words.deckId, deckName: decks.name })
      .from(words)
      .innerJoin(decks, eq(decks.id, words.deckId))
      .where(and(eq(words.userId, uid), inArray(words.wordKey, keys)))
      .orderBy(asc(words.id));
    const userWordByKey = new Map<string, { deckId: number; deckName: string }>();
    for (const r of userWordRows) {
      if (!userWordByKey.has(r.wordKey)) userWordByKey.set(r.wordKey, { deckId: r.deckId, deckName: r.deckName });
    }
    for (const w of candidates) {
      const hit = userWordByKey.get(normalizeWord(w));
      if (hit) crossDeckDuplicates.push({ word: w, deckId: hit.deckId, deckName: hit.deckName });
      else matchCandidates.push(w);
    }
  }
  const matchedByWord = new Map(rows.matched.map((m) => [normalizeWord(m.word), m]));
  const matched: MatchedWord[] = [];
  const unmatched: string[] = [];
  for (const w of matchCandidates) {
    const m = matchedByWord.get(normalizeWord(w));
    if (m) matched.push({ ...m, source: "apkg" });
    else unmatched.push(w);
  }
  return {
    needsMapping: false,
    fields: parsed.fields,
    fieldSamples: parsed.fieldSamples,
    suggestedMapping: parsed.suggestedMapping,
    result: { ...base, matched, unmatched, duplicates, crossDeckDuplicates },
  };
}

/** 导出文件名消毒：非法字符 + 控制字符都换成 _，并截断防超长（CSV/JSON 与 .apkg 共用）。截断按码点计，避免劈开代理对（如 emoji）。 */
function safeDeckFileName(name: string): string {
  const cleaned = name.replace(/[\\/:*?"<>|]/g, "_").replace(/[\u0000-\u001f\u007f]/g, "_");
  return [...cleaned].slice(0, 100).join("") || "deck";
}

export async function exportDeck(deckId: number, format: ImportFormat): Promise<{ filename: string; content: string; mime: string }> {
  const uid = await currentUserId();
  const deck = await ownedDeck(deckId, uid);
  const rows = await db.select().from(words).where(eq(words.deckId, deckId)).orderBy(asc(words.id));
  const items: WordInput[] = rows.map((r) => ({
    word: r.word,
    phonetic: r.phonetic,
    pos: r.pos,
    meaning: r.meaning,
    example: r.example,
    translation: r.translation,
    difficulty: r.difficulty,
  }));
  const safeName = safeDeckFileName(deck.name);
  if (format === "json") {
    return { filename: `${safeName}.json`, content: toJson(items), mime: "application/json" };
  }
  return { filename: `${safeName}.csv`, content: `\uFEFF${toCsv(items)}`, mime: "text/csv" };
}

/**
 * 导出词库为 Anki .apkg（Issue #140）：词 + 释义 + 例句，不带媒体、不带 SRS 进度
 * （Anki 里按新卡片算）。空词库抛错——Anki 要求词包至少一张卡片。
 * 返回 base64（Server Action 只能传可序列化数据），客户端解码后下载。
 */
export async function exportDeckApkg(deckId: number): Promise<{ filename: string; contentBase64: string; mime: string }> {
  const uid = await currentUserId();
  const deck = await ownedDeck(deckId, uid);
  const rows = await db.select().from(words).where(eq(words.deckId, deckId)).orderBy(asc(words.id));
  const items: WordInput[] = rows.map((r) => ({
    word: r.word,
    phonetic: r.phonetic,
    pos: r.pos,
    meaning: r.meaning,
    example: r.example,
    translation: r.translation,
    difficulty: r.difficulty,
  }));
  const safeName = safeDeckFileName(deck.name);
  const bytes = buildApkg(deck.name, items);
  return { filename: `${safeName}.apkg`, contentBase64: Buffer.from(bytes).toString("base64"), mime: "application/octet-stream" };
}

/** 生成可分享的词库内容：带名称与版本标记的 JSON，对方可在「导入」时粘贴 */
export async function shareDeck(deckId: number): Promise<{ name: string; content: string }> {
  const uid = await currentUserId();
  const deck = await ownedDeck(deckId, uid);
  const rows = await db.select().from(words).where(eq(words.deckId, deckId)).orderBy(asc(words.id));
  const items: WordInput[] = rows.map((r) => ({
    word: r.word,
    phonetic: r.phonetic,
    pos: r.pos,
    meaning: r.meaning,
    example: r.example,
    translation: r.translation,
    difficulty: r.difficulty,
  }));
  const payload = { name: deck.name, version: 1, words: items };
  return { name: deck.name, content: JSON.stringify(payload, null, 2) };
}
