import type { WordInput } from "@/lib/vocab/parse";
import type { EventPayload, RunReportWord } from "./game/model";

/** 备份文件里的单条单词 SRS 进度：以词库 slug（回退词库名）+ 归一化词形定位单词 */
export interface BackupWordProgress {
  deckSlug: string | null;
  deckName: string;
  word: string;
  wordKey: string;
  status: string;
  proficiency: number;
  streak: number;
  correctCount: number;
  wrongCount: number;
  lapses: number;
  intervalMinutes: number;
  /** 攻克模型（Issue #60，Issue #155 补进备份）：权重 w、连续拼对 s、复习连续答对 k、是否已攻克；旧备份缺失时按 1 / 0 / 0 / false 处理 */
  weight?: number;
  spellStreak?: number;
  reviewStreak?: number;
  conquered?: boolean;
  /** 熟悉程度（Issue #98）：known=true 的词永久退出复习；旧备份缺失时按 false 处理 */
  known?: boolean;
  lastReviewedAt: string | null;
  nextReviewAt: string | null;
  firstLearnedAt: string | null;
  masteredAt: string | null;
}

export interface BackupReviewLog {
  deckSlug: string | null;
  deckName: string;
  word: string;
  wordKey: string;
  /** 导出时的场次 id，仅用于导入时把 reviewLogs.sessionId 映射到恢复后的新场次 */
  sessionId: number | null;
  mode: string;
  correct: boolean;
  quality: number;
  responseMs: number;
  createdAt: string;
}

export interface BackupStudySession {
  /** 导出时的场次 id，仅用于导入时映射 reviewLogs.sessionId */
  id: number;
  deckSlug: string | null;
  deckName: string;
  kind: string;
  questions: QuestionRecord[];
  total: number;
  answered: number;
  correct: number;
  currentStreak: number;
  bestStreak: number;
  coinsEarned: number;
  xpEarned: number;
  bonusCoins: number;
  bonusXp: number;
  startedAt: string;
  finishedAt: string | null;
}

export interface BackupExplorationEvent {
  eventKey: string;
  kind: string;
  position: number;
  status: string;
  payload: EventPayload;
  coinsEarned: number;
  xpEarned: number;
  resolvedAt: string | null;
}

export interface BackupExploration {
  regionKey: string;
  status: string;
  totalEvents: number;
  resolvedEvents: number;
  hearts: number;
  maxHearts: number;
  answered: number;
  correct: number;
  currentStreak: number;
  bestStreak: number;
  coinsEarned: number;
  xpEarned: number;
  monstersDefeated: number;
  chestsFound: number;
  bonusCoins: number;
  bonusXp: number;
  itemsFound: string[];
  report: RunReportWord[];
  startedAt: string;
  finishedAt: string | null;
  events: BackupExplorationEvent[];
}

export interface BackupIslandRaid {
  day: string;
  waves: RaidWave[];
  status: string;
  wavesTotal: number;
  wavesResolved: number;
  hearts: number;
  maxHearts: number;
  coinsEarned: number;
  createdAt: string;
  finishedAt: string | null;
}

export interface BackupRegionProgress {
  regionKey: string;
  runs: number;
  eventsResolved: number;
  monstersDefeated: number;
  chestsFound: number;
  lastRunAt: string | null;
}

/** 备份文件里的单条 NPC 任务进度：以 questKey 自然键定位（playerQuests 有 (userId, questKey) 唯一索引） */
export interface BackupPlayerQuest {
  questKey: string;
  npcKey: string;
  progress: number;
  target: number;
  claimedAt: string | null;
}

/** 备份文件里的单件道具：以 itemKey 自然键定位（inventory 有 (userId, itemKey) 唯一索引，Issue #155） */
export interface BackupInventoryItem {
  itemKey: string;
  qty: number;
}

/** 备份文件里的单座建筑：以 slot 自然键定位（buildings 有 (userId, slot) 唯一索引，Issue #155） */
export interface BackupBuilding {
  type: string;
  level: number;
  slot: number;
  builtAt: string;
  upgradedAt: string | null;
}

/** 备份文件里的单条任务领取记录：以 (date, taskKey) 自然键定位（taskClaims 有 (userId, date, taskKey) 唯一索引，Issue #155） */
export interface BackupTaskClaim {
  date: string;
  taskKey: string;
  claimedAt: string;
}

export type WordStatus = "new" | "learning" | "review" | "mastered";
export type QuizMode = "en2zh" | "zh2en" | "spelling" | "context" | "listen" | "synonym" | "antonym" | "sentence" | "dictation";
/**
 * 学习方式 = 学什么（范围）× 怎么练（题型）：
 * mixed 混合练习（待复习 + 新词）；review 只复习（到期词）；new 只学新词；
 * dictation 混合练习 + 全部听写；review_dictation 只复习 + 全部听写；
 * new_dictation 只学新词 + 全部听写；
 * wrong / wrong_dictation 高频错词随机复习（正常题型 / 全听写），结果不计入统计。
 * weak / weak_dictation 薄弱词精确复习（Issue #105）：题目 = 统计页 Top 12 的集合与顺序，
 * 跳过攻克未到期词且不补位；像 review 一样计入统计 / SRS（正常题型 / 全听写）。
 */
export type SessionKind = "mixed" | "review" | "new" | "dictation" | "review_dictation" | "new_dictation" | "wrong" | "wrong_dictation" | "weak" | "weak_dictation";

/** 存在数据库里的题目记录（包含正确答案，不会原样发给客户端） */
export interface QuestionRecord {
  wordId: number;
  mode: QuizMode;
  options: string[];
  correct: string;
  prompt: string | null;
  isNew: boolean;
  answered: boolean;
  wasCorrect: boolean | null;
}

/** 发给客户端的题目（不包含答案） */
export interface ClientQuestion {
  index: number;
  wordId: number;
  mode: QuizMode;
  isNew: boolean;
  word?: string;
  /** 始终为本词的标准拼写，仅用于题目出现时自动朗读（含题干不显示英文的题型） */
  speakWord?: string;
  /** 本词当前熟练度（0~100），用于题干上的认识/熟悉分级标签 */
  proficiency?: number;
  phonetic?: string;
  pos?: string;
  meaning?: string;
  prompt?: string | null;
  options?: string[];
  length?: number;
  firstLetter?: string;
}

export interface ClientSession {
  id: number;
  kind: SessionKind;
  deckName: string;
  total: number;
  questions: ClientQuestion[];
}

/** AI 例句（Issue #137）：一句英文 + 中文翻译 + 语域（日常口语 / 学术雅思） */
export interface WordExample {
  en: string;
  zh: string;
  register: "daily" | "academic";
}

export interface WordDetail {
  id: number;
  deckId: number;
  word: string;
  phonetic: string;
  pos: string;
  meaning: string;
  example: string;
  translation: string;
  difficulty: number;
}

export interface WordView extends WordDetail {
  status: WordStatus;
  proficiency: number;
  streak: number;
  correctCount: number;
  wrongCount: number;
  nextReviewAt: string | null;
  lastReviewedAt: string | null;
  /** AI 例句全局缓存（Issue #137）：该词已生成的两句，无则 []；用户自改的 words.example 另见 WordDetail.example */
  cachedExamples: WordExample[];
}

export interface PlayerSnapshot {
  coins: number;
  xp: number;
  level: number;
  levelXp: number;
  levelNeed: number;
  streak: number;
  dailyGoal: number;
}

export interface Reward {
  coins: number;
  xp: number;
}

export interface AnswerResult {
  correct: boolean;
  correctAnswer: string;
  word: WordDetail;
  reward: { coins: number; xp: number; streakBonus: number };
  quality: 0 | 1 | 2;
  sessionStreak: number;
  player: PlayerSnapshot;
  leveledUp: boolean;
  statusBefore: WordStatus;
  statusAfter: WordStatus;
  proficiency: number;
  nextReviewAt: string | null;
  alreadyAnswered: boolean;
  /**
   * 仅在 alreadyAnswered 为 true 的重复提交时有意义：本次重试作答本身是否拼对。
   * correct 始终返回首次作答的存储值（与 DB / 会话统计一致），重试拼对不改写它，
   * 客户端用本字段展示“重试拼对”的反馈。
   */
  retryCorrect?: boolean;
}

export interface AchievementView {
  key: string;
  title: string;
  description: string;
  icon: string;
  reward: Reward;
  unlockedAt: string | null;
}

export interface DailyTaskView {
  key: string;
  title: string;
  description: string;
  target: number;
  progress: number;
  reward: Reward;
  claimed: boolean;
  claimable: boolean;
}

export interface SessionSummary {
  sessionId: number;
  total: number;
  answered: number;
  correct: number;
  accuracy: number;
  coinsEarned: number;
  xpEarned: number;
  bonusCoins: number;
  bonusXp: number;
  bonusReasons: string[];
  completed: boolean;
  player: PlayerSnapshot;
  leveledUp: boolean;
  newAchievements: AchievementView[];
  wrongWords: { id: number; word: string; meaning: string }[];
  claimableTasks: DailyTaskView[];
}

export interface DeckSummary {
  id: number;
  slug: string | null;
  name: string;
  description: string;
  kind: "builtin" | "custom";
  color: string;
  total: number;
  learned: number;
  mastered: number;
  due: number;
  wrong: number;
}

export interface BuildingView {
  id: number;
  type: string;
  level: number;
  slot: number;
}

export interface IslandProgress {
  ownedTypes: number;
  totalTypes: number;
  totalBuildings: number;
  totalLevels: number;
  nextUnlock: { type: string; name: string; level: number } | null;
}

export interface IslandResident {
  name: string;
  quote: string;
  color: string;
}

export interface ArchipelagoIsle {
  slug: string;
  name: string;
  total: number;
  learned: number;
  unlockNeed: number;
  unlocked: boolean;
  claimed: boolean;
}

export interface RaidSummary {
  id: number;
  status: "active" | "won" | "lost";
  wavesTotal: number;
  wavesResolved: number;
  hearts: number;
  maxHearts: number;
}

export interface RaidWave {
  wordId: number;
  word: string;
  meaning: string;
  mode: "en2zh" | "zh2en";
  options: string[];
  correctIndex: number;
  monster: string;
}

export interface IslandState {
  buildings: BuildingView[];
  player: PlayerSnapshot;
  progress: IslandProgress;
  /** 背包里的建筑（拆除收进背包的建筑，itemKey 形如 bld:<type>:L<level>） */
  backpack: { itemKey: string; qty: number }[];
  /** 累计已学（非 new）与已掌握词数：驱动槽位解锁与居民入住 */
  learnedWords: number;
  masteredWords: number;
  /** 岛上居民（随掌握词数与建筑数入住） */
  residents: IslandResident[];
  /** 群岛：按内置词库学习进度解锁的邻岛 */
  archipelago: ArchipelagoIsle[];
  /** 已拥有的岛屿主题（tropical 永久拥有） */
  themes: string[];
  /** 今日保卫战状态；无则今天尚未刷怪 */
  raid: RaidSummary | null;
  /** #169 C-8：怪物潮加载失败（DB 异常等非预期失败），岛屿页提示重试；词库空不算失败 */
  raidError: boolean;
}

export interface ImportResult {
  deckId: number;
  deckName: string;
  imported: number;
  duplicates: number;
  duplicatesInFile: number;
  /** 跨词库重复：词已存在于用户的其他词库（导入未跳过，仅统计提示） */
  crossDeckDuplicates: number;
  errors: { line: number; reason: string }[];
  /** 本次实际写入的去重后 wordKey（归一化后）；采集箱据此标记 imported（Issue #115 M1） */
  importedWords: string[];
  /** 已在目标词库（duplicates）或已在其他词库（crossDeckDuplicates）的 wordKey；
   * 词已在词库中，采集箱这行的使命已完成，同样标记 imported（Issue #115 M1） */
  alreadyInVocabWords: string[];
}

/** 跨词库查重结果：某词在用户其他词库中的命中情况 */
export interface CrossDeckDuplicate {
  word: string;
  deckId: number;
  deckName: string;
}

/** Anki .apkg 字段映射（Issue #140）：词包字段名 → 词 / 释义 / 例句；例句字段可选 */
export interface ApkgFieldMapping {
  wordField: string;
  meaningField: string;
  exampleField: string | null;
}

/** 批量粘贴自动匹配（Issue #97）：一条已匹配的词，字段已由匹配链填好 */
export interface MatchedWord extends WordInput {
  /** 命中来源：builtin 内置词表 / ecdict ECDICT 词典表（Issue #112：用户词库的词改走去重，不再进已匹配）/ apkg Anki 词包（Issue #140） */
  source: "builtin" | "ecdict" | "apkg";
}

/** 批量粘贴自动匹配（Issue #97）：点「下一步」后的预览结果 */
export interface PasteMatchResult {
  /** 已匹配：字段已填好，可逐条改 */
  matched: MatchedWord[];
  /** 待补充：未匹配到中文释义，需用户补中文意思和例句 */
  unmatched: string[];
  /** 已在目标词库中：导入时跳过 */
  duplicates: string[];
  /** 已在用户的其他词库中（Issue #112）：导入时跳过，附词库名 */
  crossDeckDuplicates: CrossDeckDuplicate[];
  /** 格式非法的行 */
  errors: { line: number; reason: string }[];
  /** 提示（非错误）：如跳过非主模型的笔记数，复核页单独展示 */
  notices?: string[];
  /** 超过 500 上限被截掉的有效单词数 */
  truncated: number;
  /** 批量内重复的个数 */
  duplicatesInBatch: number;
  /** 格式有效的总行数 */
  validCount: number;
}

export interface DailyStatPoint {
  date: string;
  label: string;
  newLearned: number;
  reviewed: number;
  correct: number;
  total: number;
  accuracy: number | null;
  sessionsCompleted: number;
}

export interface WeakWord {
  id: number;
  word: string;
  meaning: string;
  status: WordStatus;
  proficiency: number;
  wrongCount: number;
  correctCount: number;
  /** 是否已攻克（Issue #60）：攻克后 21 天休整，期间不在精确复习里出题 */
  conquered: boolean;
  /** 下次复查时间；攻克未到期时统计页据此显示「已攻克 · N天后复查」 */
  nextReviewAt: string | null;
}

/** 已标熟悉、永久退出复习的词（Issue #98），统计页列出、可逐个恢复复习 */
export interface KnownWord {
  id: number;
  word: string;
  meaning: string;
  status: WordStatus;
  proficiency: number;
}

export interface StatsData {
  player: PlayerSnapshot;
  series: DailyStatPoint[];
  heatmap: DailyStatPoint[];
  weakWords: WeakWord[];
  knownWords: KnownWord[];
  statusCounts: Record<WordStatus, number>;
  totalWords: number;
  totalAnswered: number;
  totalCorrect: number;
  bestStreak: number;
  thisWeek: { total: number; newLearned: number; reviewed: number; accuracy: number | null };
  lastWeek: { total: number; newLearned: number; reviewed: number; accuracy: number | null };
  review: { dueNow: number; reviewedToday: number; upcoming24h: number };
  activeDays: number;
}

/**
 * 学习进度备份（JSON）。
 * version 1：玩家档案、词库（含单词）、成就、每日统计（Issue #14 之前只有这些，
 * 且 dailyStats 丢 coinsEarned / xpEarned；导入时缺失字段按空处理以便兼容旧备份）。
 * version 2（Issue #14）：补齐 SRS 核心表 wordProgress / reviewLogs / studySessions，
 * 以及 explorations（含 events）、islandRaids、regionProgress、playerQuests（NPC 任务进度）；
 * dailyStats 补齐 coinsEarned / xpEarned / bestStreak / articlesRead / readingSeconds；
 * decks 增加 slug（导入时按 slug 匹配词库）、player 增加 lastStudyDate /
 * lastLoginRewardDate。Issue #155 在 version 2 内补齐：wordProgress 的攻克模型
 * 4 字段（weight / spellStreak / reviewStreak / conquered，旧备份缺失时按缺省值处理）、
 * inventory / buildings / taskClaims 三段（可选段，v1/v2 旧备份缺失时按空处理）。
 * 仍未包含：商城购买记录（purchases）、阅读笔记与投递、账号与会话、单词发音缓存
 * （这些可重建或与账号绑定，不属于学习进度备份）。
 */
export interface ProgressBackup {
  app: string;
  version: number;
  exportedAt: string;
  player: { name: string; coins: number; xp: number; streak: number; bestStreak: number; dailyGoal: number; totalAnswered: number; totalCorrect: number; lastStudyDate?: string | null; lastLoginRewardDate?: string | null };
  decks: { slug?: string | null; name: string; kind: string; color: string; description: string; words: WordInput[] }[];
  achievements: { key: string; unlockedAt: string }[];
  dailyStats: { date: string; newLearned: number; reviewed: number; correct: number; total: number; coinsEarned: number; xpEarned: number; sessionsCompleted: number; bestStreak?: number; articlesRead?: number; readingSeconds?: number }[];
  wordProgress?: BackupWordProgress[];
  reviewLogs?: BackupReviewLog[];
  studySessions?: BackupStudySession[];
  explorations?: BackupExploration[];
  islandRaids?: BackupIslandRaid[];
  regionProgress?: BackupRegionProgress[];
  playerQuests?: BackupPlayerQuest[];
  inventory?: BackupInventoryItem[];
  buildings?: BackupBuilding[];
  taskClaims?: BackupTaskClaim[];
}

export interface DashboardData {
  player: PlayerSnapshot;
  today: { total: number; newLearned: number; reviewed: number; correct: number; coinsEarned: number; xpEarned: number };
  dueCount: number;
  newAvailable: number;
  tasks: DailyTaskView[];
  achievements: AchievementView[];
  island: IslandProgress;
  loginRewardAvailable: boolean;
  totalLearned: number;
  totalMastered: number;
  decks: { id: number; name: string; kind: string; due: number; total: number; learned: number }[];
}

export type ActionResult<T> = { ok: true; data: T } | { ok: false; error: string };
