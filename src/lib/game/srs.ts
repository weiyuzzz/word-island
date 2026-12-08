import type { QuizMode, WordStatus } from "@/lib/types";

/**
 * 简化版间隔复习算法（非 SM-2）：
 * - 每个单词有 proficiency(0~100)、连续答对 streak、复习间隔阶梯。
 * - 答错：熟练度下降、streak 归零、10 分钟后再次出现。
 * - 答对但犹豫（用时过长 / 用了提示）：小幅提升，间隔回退一档。
 * - 正常答对：按题型权重提升熟练度，间隔沿阶梯延长。
 * - 熟练度、连续答对次数、总答对次数同时达标才算“已掌握”，
 *   已掌握的单词仍会在 30 天左右周期性复习。
 */

export interface ProgressState {
  status: WordStatus;
  proficiency: number;
  streak: number;
  correctCount: number;
  wrongCount: number;
  lapses: number;
  intervalMinutes: number;
  nextReviewAt: Date | null;
  lastReviewedAt: Date | null;
}

export const MODE_WEIGHT: Record<QuizMode, number> = {
  en2zh: 1,
  zh2en: 1.2,
  context: 1.3,
  spelling: 1.5,
  listen: 1.3,
  synonym: 1.4,
  antonym: 1.4,
  sentence: 1.5,
  dictation: 1.6,
};

export const MODE_META: Record<QuizMode, { label: string; short: string; description: string }> = {
  en2zh: { label: "英译中", short: "英→中", description: "看英文选中文释义" },
  zh2en: { label: "中译英", short: "中→英", description: "看中文释义选英文单词" },
  spelling: { label: "拼写挑战", short: "拼写", description: "根据释义与例句拼写单词" },
  context: { label: "语境选择", short: "语境", description: "根据例句上下文选择单词" },
  listen: { label: "听音辨词", short: "听音", description: "听发音，选择正确的释义" },
  synonym: { label: "同义词辨析", short: "同义", description: "选择与单词意思最接近的表达" },
  antonym: { label: "反义词匹配", short: "反义", description: "选择单词的反义词" },
  sentence: { label: "句子构建", short: "构句", description: "选择在句中正确的单词形式" },
  dictation: { label: "纯拼写", short: "听拼", description: "听发音，逐字母拼出整个单词" },
};

/** 超过该用时视为“犹豫” */
export const HESITATION_MS: Record<QuizMode, number> = {
  en2zh: 8000,
  zh2en: 10000,
  context: 14000,
  spelling: 25000,
  listen: 12000,
  synonym: 12000,
  antonym: 12000,
  sentence: 18000,
  dictation: 30000,
};

const MIN = 1;
const HOUR = 60;
const DAY = 24 * HOUR;

export const INTERVAL_LADDER_MINUTES = [10 * MIN, 4 * HOUR, 1 * DAY, 3 * DAY, 7 * DAY, 14 * DAY, 30 * DAY, 60 * DAY];

export const MASTERY_RULE = { proficiency: 85, streak: 5, correctCount: 5 } as const;
export const MASTERED_MIN_INTERVAL = 30 * DAY;

export const STATUS_META: Record<WordStatus, { label: string; order: number }> = {
  new: { label: "未学习", order: 0 },
  learning: { label: "学习中", order: 1 },
  review: { label: "复习中", order: 2 },
  mastered: { label: "已掌握", order: 3 },
};

export function initialProgress(): ProgressState {
  return {
    status: "new",
    proficiency: 0,
    streak: 0,
    correctCount: 0,
    wrongCount: 0,
    lapses: 0,
    intervalMinutes: 0,
    nextReviewAt: null,
    lastReviewedAt: null,
  };
}

/** 0 = 答错，1 = 答对但犹豫 / 用了提示，2 = 干脆答对 */
export function gradeAnswer(correct: boolean, mode: QuizMode, responseMs: number, usedHint = false): 0 | 1 | 2 {
  if (!correct) return 0;
  if (usedHint) return 1;
  if (responseMs > HESITATION_MS[mode]) return 1;
  return 2;
}

export function resolveStatus(prev: WordStatus, next: Omit<ProgressState, "status">): WordStatus {
  if (
    next.proficiency >= MASTERY_RULE.proficiency &&
    next.streak >= MASTERY_RULE.streak &&
    next.correctCount >= MASTERY_RULE.correctCount
  ) {
    return "mastered";
  }
  if (next.proficiency >= 40 && next.streak >= 2) return "review";
  if (prev === "mastered" || prev === "review") {
    // 掉出掌握/复习区间后回到复习中或学习中
    return next.proficiency >= 40 ? "review" : "learning";
  }
  return "learning";
}

export function applyReview(prev: ProgressState, mode: QuizMode, quality: 0 | 1 | 2, now: Date = new Date()): ProgressState {
  const weight = MODE_WEIGHT[mode];
  let proficiency = prev.proficiency;
  let streak = prev.streak;
  let correctCount = prev.correctCount;
  let wrongCount = prev.wrongCount;
  let lapses = prev.lapses;
  let intervalMinutes: number;

  if (quality === 0) {
    const penalty = prev.status === "mastered" ? 30 : 20;
    proficiency = Math.max(0, proficiency - penalty);
    streak = 0;
    wrongCount += 1;
    if (prev.status !== "new") lapses += 1;
    intervalMinutes = INTERVAL_LADDER_MINUTES[0];
  } else {
    streak += 1;
    correctCount += 1;
    const gain = quality === 1 ? 6 : 12;
    proficiency = Math.min(100, proficiency + Math.round(gain * weight));
    const stage = Math.min(streak, INTERVAL_LADDER_MINUTES.length - 1);
    const effectiveStage = quality === 1 ? Math.max(1, stage - 1) : stage;
    intervalMinutes = INTERVAL_LADDER_MINUTES[effectiveStage];
  }

  const partial = { proficiency, streak, correctCount, wrongCount, lapses, intervalMinutes, nextReviewAt: null, lastReviewedAt: now };
  const status = resolveStatus(prev.status, partial);
  if (status === "mastered") {
    intervalMinutes = Math.max(intervalMinutes, MASTERED_MIN_INTERVAL);
  }
  const nextReviewAt = new Date(now.getTime() + intervalMinutes * 60_000);
  return { ...partial, status, intervalMinutes, nextReviewAt };
}

/** 根据掌握状态选择题型：越熟练越偏向主动回忆（中译英、语境、拼写） */
export function chooseMode(status: WordStatus, hasContext: boolean, rng: () => number = Math.random): QuizMode {
  const r = rng();
  switch (status) {
    case "new":
      return "en2zh";
    case "learning":
      return r < 0.55 ? "en2zh" : "zh2en";
    case "review":
      if (hasContext && r < 0.35) return "context";
      if (r < 0.65) return "zh2en";
      return "spelling";
    case "mastered":
      return hasContext && r < 0.5 ? "context" : "spelling";
  }
}

export function proficiencyLabel(p: number): string {
  if (p >= 85) return "非常熟悉";
  if (p >= 60) return "比较熟悉";
  if (p >= 40) return "有印象";
  if (p > 0) return "刚接触";
  return "未学习";
}

// ---------- 高频错词权重与攻克模型（Issue #60；PD-03/PD-04 已裁决，#35/#36） ----------
/**
 * 设计（Perez 2026-11-30 裁决）：
 * - 权重 w：首次出错 w=1.0；此后每次出错（任何题型）w×1.5，上限 3.0；3 次出错 ⇒ w=2.25（高频阈值）。
 * - s：连续拼对次数（spelling / dictation 题型）；k：复习中连续答对次数（任何题型）。
 * - 衰减：s≥3 后，每多一次拼对 w×0.8，下限 0.1（词永不出池）；中间出错则 w×1.5，s、k 清零。
 * - 提示/犹豫答对（quality=1，Issue #168 A-7）：拼对不计 s（s 不增），其余与干脆答对相同；
 *   即 s 只由无提示、无犹豫的拼对累积。
 * - 间隔阶梯（按 k）：k=0→1 天，k=1→3 天，k=2→7 天，k=3→14 天，k=4→30 天，k=5→攻克。
 * - 攻克：k=5 且 s≥3 ⇒ w×0.1（下限 0.1），词留在错词池，nextReviewAt 定 21 天后（到期前不参与抽样）。
 * - 攻克后复查：答对 ⇒ 间隔 ×2（21→42→84 天…），w×0.8；答错 ⇒ w=0.5，间隔回 1 天，攻克撤销，s、k 清零。
 * - #164（Zephyr 2026-12-09 裁决 A）：自评遗忘与保卫战答错也算“攻克后答错”，
 *   同样 w=0.5、间隔回 1 天、攻克撤销；#61 留下的“conquered 一律不动”例外已废除。
 * - ×1.5 / ×0.8 是设计选择，不是论文数字。
 *
 * 实现口径（本函数只负责权重模型本身，与基础 SRS 互不干扰）：
 * - 本模型只作用于错词池内的词（wrongCount > 0）；池外词答对时原样返回，不推进 s/k。
 * - 「前 3 次须拼对」以 k 到 5 时 s≥3 计：s 只在连续拼对中累积、出错即清零，k=5 时 s≥3
 *   意味着本次连续答对 streak 内至少拼对 3 次； streak 内前 3 题是否恰好全是拼写的
 *   先后顺序不单独追踪（需额外字段，收益小），已在 PR 说明里注明、请 Perez 确认。
 * - 错题复习（wrong / wrong_dictation）是纯练习，不调用本函数（见 study.ts），
 *   权重只在普通作答会话中变化；抽样时按 w 加权、攻克未到期词不抽。
 */

export const WEIGHT_MAX = 3;
export const WEIGHT_MIN = 0.1;
export const WEIGHT_ERROR_FACTOR = 1.5;
export const WEIGHT_DECAY_FACTOR = 0.8;
export const WEIGHT_CONQUEST_FACTOR = 0.1;
export const CONQUEST_REVOKE_WEIGHT = 0.5;
export const CONQUEST_REVIEW_DAYS = 21;
/** 攻克前间隔阶梯（天），按 k=0..4 */
export const CONQUEST_LADDER_DAYS = [1, 3, 7, 14, 30] as const;

const DAY_MINUTES = 24 * 60;

/** 拼写类题型：拼对计入 s */
export function isSpellingMode(mode: QuizMode): boolean {
  return mode === "spelling" || mode === "dictation";
}

export interface WeightState {
  weight: number;
  spellStreak: number;
  reviewStreak: number;
  conquered: boolean;
  wrongCount: number;
  intervalMinutes: number;
  nextReviewAt: Date | null;
}

export function initialWeightState(): WeightState {
  return { weight: 1, spellStreak: 0, reviewStreak: 0, conquered: false, wrongCount: 0, intervalMinutes: 0, nextReviewAt: null };
}

/**
 * 权重模型错误侧（Issue #60 错误分支，不含间隔/攻克副作用）：
 * - 首次出错 w=1.0；此后每次出错 w×1.5，上限 3.0；s、k 清零。
 * - 只返回 weight / spellStreak / reviewStreak：wrongCount、intervalMinutes、
 *   nextReviewAt 与 conquered 由调用方自行决定。
 * - 注意（Issue #164，Zephyr 2026-12-09 裁决 A）：本函数不处理攻克撤销；
 *   自评遗忘与保卫战答错在已攻克词上也算“攻克后答错”，调用方须另行撤销
 *   攻克（conquered=false、w=0.5、间隔回 1 天，见 applyConquestRevoke），
 *   不能只调本函数。#61 的“conquered 一律不动”例外已废除。
 *   未攻克词仍只做权重维护，不加 SRS lapse 效果。
 * applyWeightReview 的非攻克错误分支复用本函数，保证两处口径一致。
 */
export function applyWeightError(prev: Pick<WeightState, "weight" | "wrongCount">): { weight: number; spellStreak: 0; reviewStreak: 0 } {
  const weight = prev.wrongCount === 0 ? 1 : Math.min(WEIGHT_MAX, prev.weight * WEIGHT_ERROR_FACTOR);
  return { weight, spellStreak: 0, reviewStreak: 0 };
}

/**
 * 攻克撤销（Issue #164，Zephyr 2026-12-09 裁决 A）：已攻克词在任何路径
 * 答错/遗忘都算“攻克后答错”：w=0.5、间隔回 1 天、攻克撤销、s、k 清零。
 * 学习页由 applyWeightReview 的攻克分支调用；自评遗忘（study.ts）调用；
 * 保卫战（island-raid.ts）用 SQL 字面量走同一口径。
 */
export function applyConquestRevoke(prev: Pick<WeightState, "wrongCount">, now: Date = new Date()): WeightState {
  const atDays = (days: number): Date => new Date(now.getTime() + days * DAY_MINUTES * 60_000);
  return {
    weight: CONQUEST_REVOKE_WEIGHT,
    spellStreak: 0,
    reviewStreak: 0,
    conquered: false,
    wrongCount: prev.wrongCount + 1,
    intervalMinutes: DAY_MINUTES,
    nextReviewAt: atDays(1),
  };
}

/**
 * 按权重模型推进一次作答后的错词状态。只改权重模型字段（weight / s / k /
 * conquered / wrongCount / intervalMinutes / nextReviewAt），不碰熟练度与状态，
 * 调用方（study.ts）负责与 applyReview 的结果合并。
 *
 * quality（Issue #168 A-7）：与 applyReview 同一套 0/1/2 口径；quality=1
 *（用了提示 / 犹豫答对）的拼对不计 s（spellStreak 不增），避免一路“提示通关”
 * 刷满 s 达成攻克；k（reviewStreak）照常推进，与基础 SRS 把 quality=1 算答对一致。
 * 未传 quality 的老调用方默认按 2（干脆答对）处理，行为不变。
 */
export function applyWeightReview(prev: WeightState, mode: QuizMode, correct: boolean, now: Date = new Date(), quality: 0 | 1 | 2 = 2): WeightState {
  const atDays = (days: number): Date => new Date(now.getTime() + days * DAY_MINUTES * 60_000);

  if (!correct) {
    if (prev.conquered) {
      // 攻克后复查答错：w=0.5，间隔回 1 天，攻克撤销，s、k 清零
      return applyConquestRevoke(prev, now);
    }
    // 首次出错 w=1.0；此后每次出错 w×1.5，上限 3.0；s、k 清零，间隔回 1 天
    // （权重部分复用 applyWeightError，与 #61 自评/保卫战入池同口径）
    const wErr = applyWeightError(prev);
    return {
      ...wErr,
      conquered: false,
      wrongCount: prev.wrongCount + 1,
      intervalMinutes: DAY_MINUTES,
      nextReviewAt: atDays(1),
    };
  }

  // 池外词答对：权重模型不生效
  if (prev.wrongCount === 0) return prev;

  if (prev.conquered) {
    // 攻克后复查答对：间隔 ×2，w×0.8（下限 0.1），保持攻克
    const intervalMinutes = Math.max(prev.intervalMinutes, CONQUEST_REVIEW_DAYS * DAY_MINUTES) * 2;
    return {
      ...prev,
      weight: Math.max(WEIGHT_MIN, prev.weight * WEIGHT_DECAY_FACTOR),
      intervalMinutes,
      nextReviewAt: new Date(now.getTime() + intervalMinutes * 60_000),
    };
  }

  const spelling = isSpellingMode(mode);
  // A-7：quality=1 的拼对不计 s；干脆答对才推进 s。非拼写答对本来就不动 s。
  const spellStreak = spelling && quality !== 1 ? prev.spellStreak + 1 : prev.spellStreak;
  const reviewStreak = Math.min(prev.reviewStreak + 1, 5);
  let weight = prev.weight;
  // 衰减：s≥3 后，每多一次拼对（即本次使 s 达到 4 及以上）w×0.8，下限 0.1；
  // 非拼写答对只推进 k 与间隔阶梯，不衰减 w
  if (spelling && spellStreak >= 4) weight = Math.max(WEIGHT_MIN, weight * WEIGHT_DECAY_FACTOR);
  // 攻克：k=5 且 s≥3 ⇒ w×0.1（下限 0.1），21 天后复查
  if (reviewStreak >= 5 && spellStreak >= 3) {
    return {
      weight: Math.max(WEIGHT_MIN, weight * WEIGHT_CONQUEST_FACTOR),
      spellStreak,
      reviewStreak,
      conquered: true,
      wrongCount: prev.wrongCount,
      intervalMinutes: CONQUEST_REVIEW_DAYS * DAY_MINUTES,
      nextReviewAt: atDays(CONQUEST_REVIEW_DAYS),
    };
  }
  const intervalDays = CONQUEST_LADDER_DAYS[Math.min(reviewStreak, 4)];
  return {
    weight,
    spellStreak,
    reviewStreak,
    conquered: false,
    wrongCount: prev.wrongCount,
    intervalMinutes: intervalDays * DAY_MINUTES,
    nextReviewAt: atDays(intervalDays),
  };
}
