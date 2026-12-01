import type { WordInput } from "@/lib/vocab/parse";

export type WordStatus = "new" | "learning" | "review" | "mastered";
export type QuizMode = "en2zh" | "zh2en" | "spelling" | "context" | "listen" | "synonym" | "antonym" | "sentence" | "dictation";
/**
 * mixed 混合练习；mixed_dictation 纯听写（仅从待复习 + 新词组合出题，全部逐字母听写）；
 * dictation 纯拼写（选词范围更广：含未来到期词兜底）；
 * wrong / wrong_dictation 高频错词随机复习（正常题型 / 全听写），结果不计入统计。
 */
export type SessionKind = "mixed" | "mixed_dictation" | "review" | "new" | "dictation" | "wrong" | "wrong_dictation";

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
}

/** 跨词库查重结果：某词在用户其他词库中的命中情况 */
export interface CrossDeckDuplicate {
  word: string;
  deckId: number;
  deckName: string;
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
}

export interface StatsData {
  player: PlayerSnapshot;
  series: DailyStatPoint[];
  heatmap: DailyStatPoint[];
  weakWords: WeakWord[];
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

export interface ProgressBackup {
  app: string;
  version: number;
  exportedAt: string;
  player: { name: string; coins: number; xp: number; streak: number; bestStreak: number; dailyGoal: number; totalAnswered: number; totalCorrect: number };
  decks: { name: string; kind: string; color: string; description: string; words: WordInput[] }[];
  achievements: { key: string; unlockedAt: string }[];
  dailyStats: { date: string; newLearned: number; reviewed: number; correct: number; total: number; sessionsCompleted: number }[];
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
