import { db } from "@/db";
import {
  explorationEvents,
  explorations,
  inventory,
  playerQuests,
  players,
  purchases,
  regionProgress,
  reviewLogs,
  wordProgress,
  words,
  decks,
} from "@/db/schema";
import { and, asc, eq, gte, inArray, lte, ne, notInArray, sql } from "drizzle-orm";
import { getItemDef, ITEMS } from "@/data/items";
import { MONSTERS, NPCS, REGIONS, getRegion, type RegionDef } from "@/data/world";
import { answerReward, levelFromXp } from "@/lib/game/economy";
import type { EventKind, EventPayload, EventResult, ClientEventView, ExpeditionSummary, ExpeditionView, MapState, QuestView, RunReportWord, RegionState } from "@/lib/game/model";
import { ATTACK, availableModes, buildChallenge, isCorrectAnswer, type WordLike } from "@/lib/game/questions";
import { applyReview, applyWeightReview, gradeAnswer, initialProgress, initialWeightState, type ProgressState, type WeightState } from "@/lib/game/srs";
import type { ClientQuestion, QuizMode, WordDetail, WordStatus } from "@/lib/types";
import { pickRandom, shuffle } from "@/lib/utils";
import { getPlayer, lockPlayer, snapshot, type DbExecutor, type PlayerRow, type Tx } from "./player";
import { currentUserId } from "./session";
import { bumpQuest, getQuestViews, unlockQuestsForNpc } from "./quests";
import { assertLegacyGameWritable } from "./legacy-game";

type WordRow = typeof words.$inferSelect;
type ProgressRow = typeof wordProgress.$inferSelect;
type EventRow = typeof explorationEvents.$inferSelect;
type ExplorationRow = typeof explorations.$inferSelect;

const RARE_ITEM_POOL = ["lucky_charm", "explorer_kit", "guard_charm", "telescope", "wind_bell"];
const COMMON_ITEM_POOL = ["energy_tea", "energy_tea", "shell_chime", "sailor_hat"];

export interface PlayerEffects {
  luck: boolean;
  kit: boolean;
  guard: boolean;
  boat: boolean;
  telescope: boolean;
  windBell: boolean;
}

export async function getEffects(executor: DbExecutor = db): Promise<PlayerEffects> {
  const uid = await currentUserId();
  const rows = await executor.select({ key: inventory.itemKey }).from(inventory).where(eq(inventory.userId, uid));
  const owned = new Set(rows.map((r) => r.key));
  return {
    luck: owned.has("lucky_charm"),
    kit: owned.has("explorer_kit"),
    guard: owned.has("guard_charm"),
    boat: owned.has("sailboat"),
    telescope: owned.has("telescope"),
    windBell: owned.has("wind_bell"),
  };
}

function toState(p: ProgressRow | undefined): ProgressState {
  if (!p) return initialProgress();
  return {
    status: p.status as WordStatus,
    proficiency: p.proficiency,
    streak: p.streak,
    correctCount: p.correctCount,
    wrongCount: p.wrongCount,
    lapses: p.lapses,
    intervalMinutes: p.intervalMinutes,
    nextReviewAt: p.nextReviewAt,
    lastReviewedAt: p.lastReviewedAt,
  };
}

/** 错词权重与攻克模型状态（Issue #60），与基础 SRS 状态分开存放；与 study.ts 同款接线 */
function toWeight(p: ProgressRow | undefined): WeightState {
  if (!p) return initialWeightState();
  return {
    weight: p.weight,
    spellStreak: p.spellStreak,
    reviewStreak: p.reviewStreak,
    conquered: p.conquered,
    wrongCount: p.wrongCount,
    intervalMinutes: p.intervalMinutes,
    nextReviewAt: p.nextReviewAt,
  };
}

function toDetail(w: WordRow): WordDetail {
  return {
    id: w.id,
    deckId: w.deckId,
    word: w.word,
    phonetic: w.phonetic,
    pos: w.pos,
    meaning: w.meaning,
    example: w.example,
    translation: w.translation,
    difficulty: w.difficulty,
  };
}

interface WordEntry {
  w: WordRow;
  proficiency: number;
}

function toClientQuestion(q: { wordId: number; mode: QuizMode; options: string[]; prompt: string | null; isNew: boolean }, entry: WordEntry, index: number): ClientQuestion {
  const { w, proficiency } = entry;
  // speakWord 始终带上标准拼写，供所有题型在单词出现时自动朗读；题干是否显示英文仍由各分支决定。
  const base: ClientQuestion = { index, wordId: q.wordId, mode: q.mode, isNew: q.isNew, speakWord: w.word, proficiency };
  switch (q.mode) {
    case "en2zh":
      return { ...base, word: w.word, phonetic: w.phonetic, pos: w.pos, options: q.options };
    case "listen":
      return { ...base, word: w.word, phonetic: w.phonetic, pos: w.pos, options: q.options };
    case "zh2en":
      return { ...base, meaning: w.meaning, pos: w.pos, options: q.options };
    case "context":
      return { ...base, prompt: q.prompt, meaning: w.meaning, pos: w.pos, options: q.options };
    case "sentence":
      return { ...base, prompt: q.prompt, meaning: w.meaning, pos: w.pos, options: q.options };
    case "synonym":
    case "antonym":
      return { ...base, word: w.word, phonetic: w.phonetic, pos: w.pos, options: q.options };
    case "spelling":
    default:
      return { ...base, meaning: w.meaning, pos: w.pos, prompt: q.prompt, length: w.word.length, firstLetter: w.word[0] };
  }
}

// ---------- 事件生成 ----------

function pickMode(region: RegionDef, word: WordLike, prefer: QuizMode[] = []): QuizMode {
  const allowed = availableModes(word, true).filter((m) => region.modes.includes(m));
  const fromPrefer = prefer.filter((m) => allowed.includes(m));
  const choices = fromPrefer.length ? fromPrefer : allowed;
  if (choices.length === 0) return "en2zh";
  return choices[Math.floor(Math.random() * choices.length)];
}

async function loadPool(region: RegionDef, userId: number, executor: DbExecutor = db): Promise<WordRow[]> {
  // 探索词池取当前账号的全部词库（含自定义词库），再按区域难度区间过滤。
  // 旧逻辑只匹配区域写死的 slug，自定义词库用户会取不到任何词。
  // #152：已标熟悉（known，Issue #98）的词永久退出探索词池——与 study.ts
  // createSession 同口径（无进度行 = 未标熟悉，照常入池）。
  const deckIds = (await executor.select({ id: decks.id }).from(decks).where(eq(decks.userId, userId))).map((d) => d.id);
  if (deckIds.length === 0) return [];
  // 子查询排除法（不用 leftJoin，避免 .select() 返回形状从 WordRow[] 变成
  // 连接行）：无进度行 = 未标熟悉，照常入池。
  const knownIds = executor
    .select({ id: wordProgress.wordId })
    .from(wordProgress)
    .where(and(eq(wordProgress.userId, userId), eq(wordProgress.known, true)));
  return executor
    .select()
    .from(words)
    .where(
      and(
        eq(words.userId, userId),
        inArray(words.deckId, deckIds),
        gte(words.difficulty, region.difficulty[0]),
        lte(words.difficulty, region.difficulty[1]),
        notInArray(words.id, knownIds),
      ),
    )
    .orderBy(asc(words.id));
}

function buildEvent(kind: EventKind, region: RegionDef, wordsForEvent: WordRow[], pool: WordRow[], statuses: Map<number, WordStatus>, useAdvanced: boolean): EventPayload {
  const make = (word: WordRow, prefer: QuizMode[] = []) => {
    const mode = pickMode(region, word, prefer);
    return buildChallenge(mode, word, pool, statuses.get(word.id) ?? "review");
  };
  const status = (w: WordRow) => statuses.get(w.id) ?? "review";

  if (kind === "monster" || kind === "boss") {
    const monsterKey = kind === "boss" ? region.boss : pickRandom(region.monsters, 1)[0];
    const config = MONSTERS[monsterKey];
    return {
      title: kind === "boss" ? `首领战 · ${config.name}` : `遭遇 · ${config.name}`,
      description: config.flavor,
      monster: { key: config.key, name: config.name, hp: config.hp, maxHp: config.hp, art: config.art, flavor: config.flavor },
      questions: wordsForEvent.map((w) => make(w)),
      coinsReward: kind === "boss" ? 55 : 28,
      xpReward: kind === "boss" ? 35 : 18,
      itemReward: kind === "boss" ? pickRandom([...RARE_ITEM_POOL, "energy_tea"], 1)[0] : null,
    };
  }

  const npcKey = region.npcs[Math.floor(Math.random() * region.npcs.length)];
  const npc = NPCS[npcKey];
  const flavor = npc.lines[Math.floor(Math.random() * npc.lines.length)];

  switch (kind) {
    case "npc":
      return {
        title: `${npc.name} · ${npc.role}`,
        description: flavor,
        npc: { key: npc.key, name: npc.name, role: npc.role, line: npc.greeting },
        questions: wordsForEvent.map((w) => make(w, ["en2zh", "zh2en", "context"])),
        coinsReward: 18,
        xpReward: 12,
        itemReward: null,
      };
    case "treasure":
      return {
        title: "发现宝箱",
        description: "宝箱上刻着一个英文单词，拼写正确才能打开它。",
        questions: wordsForEvent.map((w) => make(w, ["spelling"])),
        coinsReward: 38,
        xpReward: 15,
        itemReward: Math.random() < 0.35 ? pickRandom(COMMON_ITEM_POOL, 1)[0] : null,
      };
    case "bottle":
      return {
        title: "漂流瓶",
        description: "瓶中的纸条写着一条英文线索，读懂它。",
        questions: wordsForEvent.map((w) => make(w, ["listen", "synonym", "en2zh"])),
        coinsReward: 26,
        xpReward: 14,
        itemReward: Math.random() < 0.2 ? pickRandom(COMMON_ITEM_POOL, 1)[0] : null,
      };
    case "stone":
      return {
        title: "神秘石碑",
        description: "石碑上刻着近义与相反的词，辨析它们以获得祝福。",
        questions: wordsForEvent.map((w) => make(w, useAdvanced ? ["synonym", "antonym"] : ["context"])),
        coinsReward: 32,
        xpReward: 18,
        itemReward: null,
      };
    case "cave":
      return {
        title: "隐藏洞穴",
        description: "洞口的谜题需要用语境填空来解开。",
        questions: wordsForEvent.map((w) => make(w, ["context", "sentence"])),
        coinsReward: 30,
        xpReward: 16,
        itemReward: Math.random() < 0.25 ? pickRandom(COMMON_ITEM_POOL, 1)[0] : null,
      };
    case "rest":
    default:
      return {
        title: "营地休息",
        description: "回忆一个已经学过的单词，就能恢复 1 点体力。",
        questions: wordsForEvent.map((w) => make(w, ["en2zh", "listen"])),
        coinsReward: 10,
        xpReward: 8,
        itemReward: null,
      };
  }
}

async function generateEvents(region: RegionDef, userId: number, kit: boolean, effects: PlayerEffects, executor: DbExecutor = db): Promise<EventPayload[]> {
  const pool = await loadPool(region, userId, executor);
  if (pool.length < 4) throw new Error("该区域的词库单词不足，先去导入或学习更多单词吧");

  const progressRows = await executor.select().from(wordProgress).where(eq(wordProgress.userId, userId));
  const statuses = new Map<number, WordStatus>(progressRows.map((p) => [p.wordId, p.status as WordStatus]));
  const learned = pool.filter((w) => statuses.has(w.id) && statuses.get(w.id) !== "new");
  const fresh = pool.filter((w) => !statuses.has(w.id) || statuses.get(w.id) === "new");

  const plan = [...pickRandom(region.plans, 1)[0]];
  if (kit) plan.splice(plan.length - 1, 0, pickRandom(["treasure", "cave", "stone", "bottle"] as EventKind[], 1)[0]);

  const used = new Set<number>();
  const takeWords = (n: number, prefer: WordRow[]) => {
    const source = shuffle(prefer.length >= n ? prefer : [...prefer, ...pool.filter((w) => !prefer.includes(w))]);
    const out: WordRow[] = [];
    for (const w of source) {
      if (used.has(w.id)) continue;
      used.add(w.id);
      out.push(w);
      if (out.length >= n) break;
    }
    for (const w of shuffle(pool)) {
      if (out.length >= n) break;
      if (used.has(w.id)) continue;
      used.add(w.id);
      if (!out.includes(w)) out.push(w);
    }
    return out;
  };

  return plan.map((kind) => {
    const isBoss = kind === "boss";
    const count = isBoss ? 3 : 1;
    const source = isBoss || kind === "rest" ? learned : Math.random() < 0.5 ? [...learned, ...fresh] : [...fresh, ...learned];
    const picked = takeWords(count, source.length ? source : pool);
    return buildEvent(kind, region, picked, pool, statuses, true);
  });
}

// ---------- 视图构建 ----------

function eventView(row: EventRow, wordMap: Map<number, WordEntry>, damage = 0): ClientEventView {
  const payload = row.payload;
  const nextIndex = payload.questions.findIndex((q) => !q.answered);
  const q = nextIndex >= 0 ? payload.questions[nextIndex] : null;
  const answeredCount = payload.questions.filter((x) => x.answered).length;
  return {
    eventKey: row.eventKey,
    kind: row.kind as EventKind,
    order: row.position,
    status: row.status as "pending" | "resolved",
    title: payload.title,
    description: payload.description,
    monster: payload.monster
      ? { ...payload.monster, damage }
      : undefined,
    npc: payload.npc,
    coinsReward: payload.coinsReward,
    xpReward: payload.xpReward,
    itemReward: payload.itemReward,
    question: q && wordMap.has(q.wordId) ? toClientQuestion(q, wordMap.get(q.wordId)!, payload.questions.indexOf(q)) : null,
    questionIndex: nextIndex >= 0 ? nextIndex : payload.questions.length,
    questionCount: payload.questions.length,
    answeredCount,
  };
}

async function loadWordMap(eventRows: EventRow[]): Promise<Map<number, WordEntry>> {
  const ids = [...new Set(eventRows.flatMap((e) => e.payload.questions.map((q) => q.wordId)))];
  if (ids.length === 0) return new Map();
  const uid = await currentUserId();
  const rows = await db
    .select({ w: words, proficiency: wordProgress.proficiency })
    .from(words)
    .leftJoin(wordProgress, and(eq(wordProgress.wordId, words.id), eq(wordProgress.userId, uid)))
    .where(inArray(words.id, ids));
  return new Map(rows.map((r) => [r.w.id, { w: r.w, proficiency: r.proficiency ?? 0 }]));
}

async function expeditionView(executor: DbExecutor, run: ExplorationRow, events: EventRow[], wordMap: Map<number, WordEntry>, region: RegionDef, player: PlayerRow): Promise<ExpeditionView> {
  return {
    id: run.id,
    regionKey: run.regionKey,
    regionName: region.name,
    hearts: run.hearts,
    maxHearts: run.maxHearts,
    totalEvents: run.totalEvents,
    resolvedEvents: run.resolvedEvents,
    coinsEarned: run.coinsEarned,
    xpEarned: run.xpEarned,
    currentStreak: run.currentStreak,
    bestStreak: run.bestStreak,
    events: events.sort((a, b) => a.position - b.position).map((e) => eventView(e, wordMap)),
  };
}

// ---------- 对外接口 ----------

/**
 * 区域解锁文案（纯函数，getMapState 与 checkRegionUnlocked 共用同一口径）：
 * 顺序为等级 → 已学词数 → 道具，只取第一个不满足的条件。
 * learned/hasItem 传 null 表示“该项尚未查询”，视为满足——checkRegionUnlocked
 * 按需逐项查询时用它先做已查部分的判断，避免为文案多查一次。
 */
function regionUnlockText(region: RegionDef, level: number, learned: number | null, hasItem: ((key: string) => boolean) | null): string {
  const u = region.unlock;
  if (u.level && level < u.level) return `达到 Lv.${u.level} 解锁（当前 Lv.${level}）`;
  if (u.learned && learned !== null && learned < u.learned) return `学习 ${u.learned} 个单词解锁（当前 ${learned}）`;
  if (u.item && hasItem && !hasItem(u.item)) return `需要道具「${getItemDef(u.item)?.name ?? u.item}」`;
  return "";
}

/**
 * 轻量解锁检查（#169 C-9）：startExploration 只需要知道区域是否解锁，不需要
 * getMapState() 的全部内容（进行中远征 + 事件词表 + 任务视图约 10 次查询）。
 * 按解锁条件的顺序逐项检查，只查实际需要的项：等级（玩家行）→ 已学词数 →
 * 指定道具持有；任一不满足即返回，不再往下查。
 */
export async function checkRegionUnlocked(regionKey: string, uid: number): Promise<{ unlocked: boolean; unlockText: string }> {
  const region = getRegion(regionKey);
  if (!region) throw new Error("区域不存在");
  const u = region.unlock;
  const player = await getPlayer(db, uid);
  const level = levelFromXp(player.xp).level;
  let text = regionUnlockText(region, level, null, null);
  if (text) return { unlocked: false, unlockText: text };
  let learned: number | null = null;
  if (u.learned) {
    const [row] = await db
      .select({ count: sql<number>`count(*)::int` })
      .from(wordProgress)
      .where(and(eq(wordProgress.userId, uid), ne(wordProgress.status, "new")));
    learned = row?.count ?? 0;
    text = regionUnlockText(region, level, learned, null);
    if (text) return { unlocked: false, unlockText: text };
  }
  if (u.item) {
    const [row] = await db
      .select({ key: inventory.itemKey })
      .from(inventory)
      .where(and(eq(inventory.userId, uid), eq(inventory.itemKey, u.item)))
      .limit(1);
    text = regionUnlockText(region, level, learned, (k) => k === u.item && Boolean(row));
    if (text) return { unlocked: false, unlockText: text };
  }
  return { unlocked: true, unlockText: "" };
}

export async function getMapState(): Promise<MapState> {
  const uid = await currentUserId();
  const player = await getPlayer(db, uid);
  const effects = await getEffects();
  const [learnedRow] = await db.select({ count: sql<number>`count(*)::int` }).from(wordProgress).where(and(eq(wordProgress.userId, uid), ne(wordProgress.status, "new")));
  const learned = learnedRow?.count ?? 0;
  const level = levelFromXp(player.xp).level;
  const owned = new Map((await db.select().from(inventory).where(eq(inventory.userId, uid))).map((r) => [r.itemKey, r.qty] as const));
  const progressRows = await db.select().from(regionProgress).where(eq(regionProgress.userId, uid));
  const progressMap = new Map(progressRows.map((p) => [p.regionKey, p]));

  const regions: RegionState[] = REGIONS.map((region) => {
    const unlockText = regionUnlockText(region, level, learned, (k) => owned.has(k));
    const p = progressMap.get(region.key);
    return {
      region,
      unlocked: !unlockText,
      unlockText,
      runs: p?.runs ?? 0,
      eventsResolved: p?.eventsResolved ?? 0,
      monstersDefeated: p?.monstersDefeated ?? 0,
      chestsFound: p?.chestsFound ?? 0,
    };
  });

  const active = await getActiveExpedition();

  return {
    regions,
    player: snapshot(player),
    active,
    ownedItems: [...owned.entries()].map(([key, qty]) => ({ key, qty })),
    learnedCount: learned,
    quests: await getQuestViews(db, uid),
  };
}

export async function getActiveExpedition(): Promise<ExpeditionView | null> {
  const uid = await currentUserId();
  const [run] = await db.select().from(explorations).where(and(eq(explorations.userId, uid), eq(explorations.status, "active"))).orderBy(asc(explorations.id)).limit(1);
  if (!run) return null;
  const region = getRegion(run.regionKey);
  if (!region) return null;
  const events = await db.select().from(explorationEvents).where(eq(explorationEvents.explorationId, run.id));
  const wordMap = await loadWordMap(events);
  const player = await getPlayer(db, uid);
  return expeditionView(db, run, events, wordMap, region, player);
}

export async function startExploration(regionKey: string, useTea = false): Promise<ExpeditionView> {
  const uid = await currentUserId();
  assertLegacyGameWritable();
  const region = getRegion(regionKey);
  if (!region) throw new Error("区域不存在");
  // #169 C-9：只查解锁状态，不跑全量 getMapState()（约 10 次查询只为取 unlocked）
  const { unlocked, unlockText } = await checkRegionUnlocked(regionKey, uid);
  if (!unlocked) throw new Error(unlockText || "该区域尚未解锁");

  // #6：扣茶、生成事件、插远征与事件必须在同一事务内。生成失败（词池 <4、
  // loadPool/buildChallenge/insert 任一失败）时事务回滚，茶不扣、无远征产生。
  // #24：并发去重靠 explorations 上的部分唯一索引
  // explorations_user_active_idx（userId，where status='active'）：两事务
  // 并发开始时都通过上面的 active 检查，后插入的一方触发
  // ON CONFLICT DO NOTHING、returning 为空，这里抛与先查到 active 时
  // 相同的错误，事务回滚（茶不扣）。
  const runId = await db.transaction(async (tx) => {
    const [active] = await tx.select({ id: explorations.id }).from(explorations).where(and(eq(explorations.userId, uid), eq(explorations.status, "active")));
    if (active) throw new Error("还有一场探索正在进行，请先完成或撤退");

    let maxHearts = 3;
    if (useTea) {
      const updated = await tx
        .update(inventory)
        .set({ qty: sql`${inventory.qty} - 1` })
        .where(and(eq(inventory.userId, uid), eq(inventory.itemKey, "energy_tea"), sql`${inventory.qty} > 0`))
        .returning({ id: inventory.id });
      if (updated.length === 0) throw new Error("还没有能量茶，可在商店购买");
      maxHearts = 4;
    }

    const effects = await getEffects(tx);
    const payloads = await generateEvents(region, uid, effects.kit, effects, tx);

    const [run] = await tx
      .insert(explorations)
      .values({ userId: uid, regionKey, totalEvents: payloads.length, hearts: maxHearts, maxHearts })
      .onConflictDoNothing({ target: explorations.userId, where: sql`${explorations.status} = 'active'` })
      .returning();
    if (!run) throw new Error("还有一场探索正在进行，请先完成或撤退");

    const rows = payloads.map((payload, i) => ({
      explorationId: run.id,
      eventKey: `${regionKey}-${run.id}-${i}-${Math.random().toString(36).slice(2, 8)}`,
      kind: i === payloads.length - 1 && payload.monster ? "boss" : inferKind(payload, i, payloads.length),
      position: i,
      payload,
    }));
    await tx.insert(explorationEvents).values(rows);
    return run.id;
  });

  const [run] = await db.select().from(explorations).where(eq(explorations.id, runId));
  const events = await db.select().from(explorationEvents).where(eq(explorationEvents.explorationId, run.id));
  const wordMap = await loadWordMap(events);
  const fresh = await getPlayer(db, uid);
  return expeditionView(db, run, events, wordMap, region, fresh);
}

function inferKind(payload: EventPayload, index: number, total: number): EventKind {
  if (payload.npc) return "npc";
  if (payload.monster) return index === total - 1 ? "boss" : "monster";
  if (payload.title.includes("宝箱")) return "treasure";
  if (payload.title.includes("漂流瓶")) return "bottle";
  if (payload.title.includes("石碑")) return "stone";
  if (payload.title.includes("洞穴")) return "cave";
  return "rest";
}

export interface ResolveInput {
  eventKey: string;
  questionIndex: number;
  answer: string;
  responseMs: number;
}

export async function resolveEvent(input: ResolveInput): Promise<EventResult> {
  const uid = await currentUserId();
  assertLegacyGameWritable();
  return db.transaction(async (tx) => {
    const [row] = await tx.select().from(explorationEvents).where(eq(explorationEvents.eventKey, input.eventKey)).for("update");
    if (!row) throw new Error("事件不存在");
    const [run] = await tx.select().from(explorations).where(and(eq(explorations.id, row.explorationId), eq(explorations.userId, uid))).for("update");
    if (!run) throw new Error("探索不存在");
    const region = getRegion(run.regionKey);
    if (!region) throw new Error("区域配置缺失");

    const payload = row.payload;
    const q = payload.questions[input.questionIndex];
    if (!q) throw new Error("题目不存在");
    // #26：同 study.ts submitAnswer——单词与进度查询按当前用户过滤，防止伪造
        // 事件 payload 里混入他人 wordId 时读到 / 覆盖他人的 wordProgress 行。
    // #154：与 study.ts submitAnswer 对齐——单词行与进度行都加行锁，同一词并发
    // 作答（学习会话 + 探索远征重叠）时增量不丢失；锁顺序与 submitAnswer 一致
    // （事件/远征行 → 单词行 → 进度行 → 玩家行），防死锁。
    const [word] = await tx.select().from(words).where(and(eq(words.id, q.wordId), eq(words.userId, uid))).for("update");
    if (!word) throw new Error("单词已被删除");

    const [existing] = await tx.select().from(wordProgress).where(and(eq(wordProgress.wordId, q.wordId), eq(wordProgress.userId, uid))).for("update");
    const prev = toState(existing);
    // #152：已标熟悉（known，Issue #98）的词同 study.ts submitAnswer 口径：
    // 陈旧远征里残留的已知词作答只作纯展示——不更新 SRS、不发奖（含事件完成奖）、
    // 不写 reviewLogs、不进错词池；远征记账（体力 / 事件解决 / 怪物伤害）照常，
    // 不卡死。known 标志只由 setFamiliarity / 恢复复习改动。
    const practiceOnly = existing?.known === true;
    const player = await lockPlayer(tx, uid);

    if (q.answered) {
      return buildResult({
        row, run, region, payload, q, word, prev, player,
        correct: Boolean(q.wasCorrect), alreadyAnswered: true, rewardCoins: 0, rewardXp: 0, streakBonus: 0,
        quality: q.wasCorrect ? 2 : 0, next: prev, eventReward: null, quests: await getQuestViews(tx, uid),
        leveledUp: false, wordMap: await loadWordMap([row]),
      });
    }

    const correct = isCorrectAnswer(q.mode, q.correct, input.answer);
    const responseMs = Math.max(0, Math.min(10 * 60_000, Math.round(input.responseMs || 0)));
    const quality = gradeAnswer(correct, q.mode, responseMs, false);
    const now = new Date();
    const srsNext = practiceOnly ? prev : applyReview(prev, q.mode, quality, now);
    // 高频错词权重与攻克模型（Issue #60 MF-1）：探索作答与学习会话同样推进权重模型；
    // 错词池内的词（答错过，或本次答错）按攻克阶梯排期，取代基础 SRS 的间隔
    // Issue #168 A-7：把 quality 传给权重模型，提示/犹豫答对的拼对不计 s
    const weightNext = practiceOnly ? toWeight(existing) : applyWeightReview(toWeight(existing), q.mode, correct, now, quality);
    const inWrongPool = prev.wrongCount > 0 || !correct;
    const next: ProgressState = practiceOnly
      ? prev
      : inWrongPool
        ? { ...srsNext, intervalMinutes: weightNext.intervalMinutes, nextReviewAt: weightNext.nextReviewAt }
        : srsNext;

    if (!practiceOnly) {
      await tx
        .insert(wordProgress)
        .values({
          userId: uid,
          wordId: q.wordId,
          status: next.status,
          proficiency: next.proficiency,
          streak: next.streak,
          correctCount: next.correctCount,
          wrongCount: next.wrongCount,
          lapses: next.lapses,
          intervalMinutes: next.intervalMinutes,
          weight: weightNext.weight,
          spellStreak: weightNext.spellStreak,
          reviewStreak: weightNext.reviewStreak,
          conquered: weightNext.conquered,
          lastReviewedAt: now,
          nextReviewAt: next.nextReviewAt,
          firstLearnedAt: now,
          masteredAt: next.status === "mastered" ? now : null,
        })
        .onConflictDoUpdate({
          target: wordProgress.wordId,
          set: {
            status: next.status,
            proficiency: next.proficiency,
            streak: next.streak,
            correctCount: next.correctCount,
            wrongCount: next.wrongCount,
            lapses: next.lapses,
            intervalMinutes: next.intervalMinutes,
            weight: weightNext.weight,
            spellStreak: weightNext.spellStreak,
            reviewStreak: weightNext.reviewStreak,
            conquered: weightNext.conquered,
            lastReviewedAt: now,
            nextReviewAt: next.nextReviewAt,
            firstLearnedAt: sql`coalesce(${wordProgress.firstLearnedAt}, ${now.toISOString()}::timestamptz)`,
            masteredAt: next.status === "mastered" ? sql`coalesce(${wordProgress.masteredAt}, ${now.toISOString()}::timestamptz)` : null,
          },
        });
      await tx.insert(reviewLogs).values({ userId: uid, wordId: q.wordId, sessionId: null, mode: q.mode, correct, quality, responseMs });
    }

    const isReview = prev.status !== "new";
    const reward = practiceOnly ? { coins: 0, xp: 0, streakBonus: 0 } : answerReward({ quality, isNew: q.isNew, isReview, streakAfter: run.currentStreak + (correct ? 1 : 0) });
    const effects = await getEffects(tx);
    const coinMultiplier = (effects.luck ? 1.15 : 1) * (effects.windBell ? 1.05 : 1);
    const coins = Math.round(reward.coins * coinMultiplier) + reward.streakBonus;

    // 状态与奖励
    q.answered = true;
    q.wasCorrect = correct;
    const attack = ATTACK[q.mode];
    const damage = correct ? attack.damage : 0;
    let hearts = run.hearts;
    let guardUsed = payload.guardUsed ?? false;
    if (!correct) {
      if (effects.guard && !guardUsed && (payload.monster || row.kind === "boss")) {
        guardUsed = true;
      } else {
        hearts = Math.max(0, run.hearts - 1);
      }
    } else if (row.kind === "rest") {
      hearts = Math.min(run.maxHearts, run.hearts + 1);
    }
    payload.guardUsed = guardUsed;

    if (payload.monster && damage > 0) {
      payload.monster.hp = Math.max(0, payload.monster.hp - damage);
    }

    const answeredAll = payload.questions.every((x) => x.answered);
    const monsterDead = payload.monster ? payload.monster.hp <= 0 : false;
    const resolved = answeredAll || monsterDead;
    if (resolved) payload.questions.forEach((x) => (x.answered = true));

    const currentStreak = correct ? run.currentStreak + 1 : 0;
    // #152：已知词作答不发事件完成奖（纯展示口径与本题奖励一致）
    const eventReward = resolved && !practiceOnly ? { coins: Math.round(payload.coinsReward * coinMultiplier), xp: payload.xpReward, item: payload.itemReward } : null;

    const reportEntry: RunReportWord = {
      id: word.id,
      word: word.word,
      meaning: word.meaning,
      correct,
      mode: q.mode,
      nextReviewAt: next.nextReviewAt?.toISOString() ?? null,
      status: next.status,
    };

    await tx
      .update(explorationEvents)
      .set({
        payload,
        status: resolved ? "resolved" : row.status,
        resolvedAt: resolved ? now : row.resolvedAt,
        coinsEarned: row.coinsEarned + coins + (eventReward?.coins ?? 0),
        xpEarned: row.xpEarned + reward.xp + (eventReward?.xp ?? 0),
      })
      .where(eq(explorationEvents.id, row.id));

    await tx
      .update(explorations)
      .set({
        answered: run.answered + 1,
        correct: run.correct + (correct ? 1 : 0),
        currentStreak,
        bestStreak: Math.max(run.bestStreak, currentStreak),
        hearts,
        coinsEarned: run.coinsEarned + coins + (eventReward?.coins ?? 0),
        xpEarned: run.xpEarned + reward.xp + (eventReward?.xp ?? 0),
        resolvedEvents: run.resolvedEvents + (resolved && row.status === "pending" ? 1 : 0),
        monstersDefeated: run.monstersDefeated + (resolved && row.status === "pending" && payload.monster && monsterDead ? 1 : 0),
        chestsFound: run.chestsFound + (resolved && row.status === "pending" && (row.kind === "treasure" || row.kind === "cave") ? 1 : 0),
        itemsFound: eventReward?.item ? [...run.itemsFound, eventReward.item] : run.itemsFound,
        report: [...run.report, reportEntry],
        status: hearts <= 0 ? "retreated" : run.status,
        finishedAt: hearts <= 0 ? now : run.finishedAt,
      })
      .where(eq(explorations.id, run.id));

    // #152：已知词作答不计入玩家统计（同 study.ts practiceOnly 早返口径）；
    // 本题奖励与事件完成奖已为 0，这里跳过 totalAnswered / totalCorrect 累计。
    const levelBefore = levelFromXp(player.xp).level;
    if (!practiceOnly) {
      await tx
        .update(players)
        .set({
          coins: player.coins + coins + (eventReward?.coins ?? 0),
          xp: player.xp + reward.xp + (eventReward?.xp ?? 0),
          totalAnswered: player.totalAnswered + 1,
          totalCorrect: player.totalCorrect + (correct ? 1 : 0),
        })
        .where(eq(players.id, player.id));
    }

    // 任务进度（#152：已知词答对不计 correct / spelling / monsters / treasures
    // 任务进度，也不为 NPC 解锁任务；run 级 monstersDefeated / chestsFound
    // 计数仍递增，那是远征账本，不属奖励/任务口径）
    if (correct && !practiceOnly) {
      await bumpQuest(tx, uid, "correct", 1);
      if (q.mode === "spelling") await bumpQuest(tx, uid, "spelling", 1);
    }
    if (resolved && row.status === "pending" && payload.monster && monsterDead && !practiceOnly) await bumpQuest(tx, uid, "monsters", 1);
    const foundChest = resolved && row.status === "pending" && (row.kind === "treasure" || row.kind === "cave");
    if (foundChest && !practiceOnly) await bumpQuest(tx, uid, "treasures", 1);
    if (payload.npc && !practiceOnly) {
      await unlockQuestsForNpc(tx, uid, payload.npc.key, {
        correct: run.correct + (correct ? 1 : 0),
        spelling: 0,
        monsters: run.monstersDefeated + (resolved && row.status === "pending" && payload.monster && monsterDead ? 1 : 0),
        treasures: run.chestsFound + (foundChest ? 1 : 0),
      });
    }

    const [updatedPlayer] = await tx.select().from(players).where(eq(players.id, player.id));
    const [updatedRow] = await tx.select().from(explorationEvents).where(eq(explorationEvents.id, row.id));
    const [updatedRun] = await tx.select().from(explorations).where(eq(explorations.id, run.id));
    const wordMap = await loadWordMap([updatedRow]);

    return buildResult({
      row: updatedRow, run: updatedRun, region, payload, q, word, prev, player: updatedPlayer,
      correct, alreadyAnswered: false, rewardCoins: Math.round(reward.coins * coinMultiplier), rewardXp: reward.xp,
      streakBonus: reward.streakBonus, quality, next, eventReward,
      quests: await getQuestViews(tx, uid),
      leveledUp: levelFromXp(updatedPlayer.xp).level > levelBefore,
      wordMap,
    });
  });
}

interface BuildResultInput {
  row: EventRow;
  run: ExplorationRow;
  region: RegionDef;
  payload: EventPayload;
  q: { wordId: number; mode: QuizMode; correct: string; options: string[]; prompt: string | null; isNew: boolean; answered: boolean; wasCorrect: boolean | null };
  word: WordRow;
  prev: ProgressState;
  player: PlayerRow;
  correct: boolean;
  alreadyAnswered: boolean;
  rewardCoins: number;
  rewardXp: number;
  streakBonus: number;
  quality: 0 | 1 | 2;
  next: ProgressState;
  eventReward: { coins: number; xp: number; item: string | null } | null;
  quests: QuestView[];
  leveledUp: boolean;
  wordMap: Map<number, WordEntry>;
}

function buildResult(input: BuildResultInput): EventResult {
  const { row, run, payload, q, word, prev, next } = input;
  const wordMap = input.wordMap;
  const attack = ATTACK[q.mode];
  return {
    eventKey: row.eventKey,
    questionIndex: payload.questions.indexOf(q),
    correct: input.correct,
    correctAnswer: q.correct,
    word: toDetail(word),
    mode: q.mode,
    attack: { label: attack.label, damage: input.correct ? attack.damage : 0 },
    quality: input.quality,
    monsterHp: payload.monster?.hp ?? 0,
    monsterMaxHp: payload.monster?.maxHp ?? 0,
    hearts: run.hearts,
    reward: { coins: input.rewardCoins, xp: input.rewardXp },
    streakBonus: input.streakBonus,
    statusBefore: prev.status,
    statusAfter: next.status,
    proficiency: next.proficiency,
    nextReviewAt: next.nextReviewAt?.toISOString() ?? null,
    alreadyAnswered: input.alreadyAnswered,
    eventStatus: row.status as "pending" | "resolved",
    eventReward: input.eventReward,
    questProgress: input.quests,
    event: eventView(row, wordMap, input.correct ? attack.damage : 0),
    player: snapshot(input.player),
    leveledUp: input.leveledUp,
    expeditionOver: run.hearts <= 0 || run.status !== "active",
  };
}

export async function finishExploration(explorationId: number): Promise<ExpeditionSummary> {
  const uid = await currentUserId();
  assertLegacyGameWritable();
  return db.transaction(async (tx) => {
    const [run] = await tx.select().from(explorations).where(and(eq(explorations.id, explorationId), eq(explorations.userId, uid))).for("update");
    if (!run) throw new Error("探索不存在");
    const region = getRegion(run.regionKey);
    const completed = run.resolvedEvents >= run.totalEvents && run.status === "active";
    // #149：零回答结算不发任何奖励、不写 regionProgress——开局免费（useTea=false
    // 时不扣茶），否则开始→立即结算可零成本循环刷 8 金币 + 5 XP 并虚增 runs。
    const zeroAnswered = run.answered === 0;
    const bonusCoins = zeroAnswered ? 0 : completed ? 25 : 8;
    const bonusXp = zeroAnswered ? 0 : completed ? 20 : 5;
    const player = await lockPlayer(tx, uid);
    const levelBefore = levelFromXp(player.xp).level;

    if (!run.finishedAt) {
      await tx
        .update(explorations)
        .set({
          status: completed ? "finished" : "retreated",
          finishedAt: new Date(),
          bonusCoins,
          bonusXp,
          coinsEarned: run.coinsEarned + bonusCoins,
          xpEarned: run.xpEarned + bonusXp,
        })
        .where(and(eq(explorations.id, run.id), sql`${explorations.finishedAt} is null`));
      await tx
        .update(players)
        .set({ coins: player.coins + bonusCoins, xp: player.xp + bonusXp })
        .where(eq(players.id, player.id));
      // #149：零回答不写 regionProgress，不虚增区域“跑图次数”。
      if (!zeroAnswered) {
        await tx
          .insert(regionProgress)
          .values({
            userId: uid,
            regionKey: run.regionKey,
            runs: 1,
            eventsResolved: run.resolvedEvents,
            monstersDefeated: run.monstersDefeated,
            chestsFound: run.chestsFound,
            lastRunAt: new Date(),
          })
          .onConflictDoUpdate({
            target: [regionProgress.userId, regionProgress.regionKey],
            set: {
              runs: sql`${regionProgress.runs} + 1`,
              eventsResolved: sql`${regionProgress.eventsResolved} + ${run.resolvedEvents}`,
              monstersDefeated: sql`${regionProgress.monstersDefeated} + ${run.monstersDefeated}`,
              chestsFound: sql`${regionProgress.chestsFound} + ${run.chestsFound}`,
              lastRunAt: new Date(),
            },
          });
      }
    }

    const [finalRun] = await tx.select().from(explorations).where(eq(explorations.id, run.id));
    const [finalPlayer] = await tx.select().from(players).where(eq(players.id, player.id));
    const report = finalRun.report;
    return {
      id: finalRun.id,
      regionKey: finalRun.regionKey,
      regionName: region?.name ?? finalRun.regionKey,
      completed: finalRun.status === "finished",
      eventsResolved: finalRun.resolvedEvents,
      totalEvents: finalRun.totalEvents,
      answered: finalRun.answered,
      correct: finalRun.correct,
      accuracy: finalRun.answered ? finalRun.correct / finalRun.answered : 0,
      monstersDefeated: finalRun.monstersDefeated,
      chestsFound: finalRun.chestsFound,
      coinsEarned: finalRun.coinsEarned,
      xpEarned: finalRun.xpEarned,
      bonusCoins: finalRun.bonusCoins,
      bonusXp: finalRun.bonusXp,
      itemsFound: finalRun.itemsFound,
      report: report.slice(-20),
      wrongWords: report.filter((r) => !r.correct),
      player: snapshot(finalPlayer),
      leveledUp: levelFromXp(finalPlayer.xp).level > levelBefore,
      quests: await getQuestViews(tx, uid),
    };
  });
}

export { ITEMS, purchases };
