import { describe, expect, it } from "vitest";
import {
  applyConquestRevoke,
  applyWeightReview,
  CONQUEST_LADDER_DAYS,
  CONQUEST_REVIEW_DAYS,
  initialWeightState,
  type WeightState,
} from "../game/srs";

const DAY_MS = 24 * 60 * 60_000;
const now = new Date("2026-12-01T09:00:00+08:00");

function state(patch: Partial<WeightState>): WeightState {
  return { ...initialWeightState(), ...patch };
}

/** 断言间隔天数（分钟与下次复习时间一起验） */
function expectIntervalDays(next: WeightState, days: number) {
  expect(next.intervalMinutes).toBe(days * 24 * 60);
  expect(next.nextReviewAt?.getTime()).toBe(now.getTime() + days * DAY_MS);
}

describe("高频错词权重转移（Issue #60）", () => {
  it("首次出错：w=1.0、wrongCount=1，s、k 清零，间隔回 1 天", () => {
    const next = applyWeightReview(state({}), "en2zh", false, now);
    expect(next.weight).toBe(1);
    expect(next.wrongCount).toBe(1);
    expect(next.spellStreak).toBe(0);
    expect(next.reviewStreak).toBe(0);
    expect(next.conquered).toBe(false);
    expectIntervalDays(next, 1);
  });

  it("每次出错 w×1.5：1.0 → 1.5 → 2.25（3 次出错即高频阈值）", () => {
    const once = applyWeightReview(state({}), "zh2en", false, now);
    expect(once.weight).toBe(1);
    const twice = applyWeightReview(once, "spelling", false, now);
    expect(twice.weight).toBe(1.5);
    expect(twice.wrongCount).toBe(2);
    const thrice = applyWeightReview(twice, "dictation", false, now);
    expect(thrice.weight).toBe(2.25);
    expect(thrice.wrongCount).toBe(3);
  });

  it("权重上限 3.0：2.25 出错 → 3.0，再出错仍为 3.0", () => {
    const atCap = applyWeightReview(state({ weight: 2.25, wrongCount: 3 }), "en2zh", false, now);
    expect(atCap.weight).toBe(3);
    expect(applyWeightReview(atCap, "en2zh", false, now).weight).toBe(3);
  });

  it("中间出错重置：s=3、k=3 时出错，s、k 清零，w×1.5", () => {
    const next = applyWeightReview(state({ weight: 1.5, wrongCount: 2, spellStreak: 3, reviewStreak: 3 }), "spelling", false, now);
    expect(next.weight).toBe(2.25);
    expect(next.spellStreak).toBe(0);
    expect(next.reviewStreak).toBe(0);
    expect(next.wrongCount).toBe(3);
    expectIntervalDays(next, 1);
  });

  it("池外词答对不推进权重模型（原样返回）", () => {
    const prev = state({});
    expect(applyWeightReview(prev, "spelling", true, now)).toBe(prev);
  });

  it("拼对衰减：s 到 3 时不衰减，第 4 次拼对起每次 w×0.8", () => {
    const s2 = state({ weight: 1.5, wrongCount: 2, spellStreak: 2, reviewStreak: 2 });
    const s3 = applyWeightReview(s2, "spelling", true, now);
    expect(s3.spellStreak).toBe(3);
    expect(s3.weight).toBe(1.5); // 第 3 次拼对不衰减
    const s4 = applyWeightReview(s3, "dictation", true, now);
    expect(s4.spellStreak).toBe(4);
    expect(s4.weight).toBeCloseTo(1.2, 10); // 1.5 × 0.8
    // 第 5 次拼对：k 也到 5 且 s≥3，衰减后（1.2 × 0.8 = 0.96）再攻克 ×0.1 → 下限 0.1
    const s5 = applyWeightReview(s4, "spelling", true, now);
    expect(s5.conquered).toBe(true);
    expect(s5.weight).toBe(0.1);
    expectIntervalDays(s5, 21);
  });

  it("衰减下限 0.1：w 很小时多次拼对不跌破 0.1", () => {
    const low = state({ weight: 0.12, wrongCount: 1, spellStreak: 3, reviewStreak: 3 });
    const next = applyWeightReview(low, "spelling", true, now);
    expect(next.weight).toBe(0.1); // 0.12 × 0.8 = 0.096 → 下限 0.1
  });

  it("非拼写答对只推进 k 与间隔阶梯，不衰减 w", () => {
    const prev = state({ weight: 2.25, wrongCount: 3, spellStreak: 3, reviewStreak: 3 });
    const next = applyWeightReview(prev, "en2zh", true, now);
    expect(next.weight).toBe(2.25);
    expect(next.spellStreak).toBe(3); // 非拼写不推进 s
    expect(next.reviewStreak).toBe(4);
    expectIntervalDays(next, 30);
  });
});

describe("间隔阶梯与攻克（Issue #60）", () => {
  it("k=0..4 对应 1/3/7/14/30 天", () => {
    expect(CONQUEST_LADDER_DAYS).toEqual([1, 3, 7, 14, 30]);
    // 出错 → k=0 → 1 天
    expectIntervalDays(applyWeightReview(state({ wrongCount: 1 }), "en2zh", false, now), 1);
    // k=0 答对 → k=1 → 3 天；k=1 → 7 天；k=2 → 14 天；k=3 → 30 天
    expectIntervalDays(applyWeightReview(state({ wrongCount: 1, reviewStreak: 0 }), "en2zh", true, now), 3);
    expectIntervalDays(applyWeightReview(state({ wrongCount: 1, reviewStreak: 1 }), "en2zh", true, now), 7);
    expectIntervalDays(applyWeightReview(state({ wrongCount: 1, reviewStreak: 2 }), "en2zh", true, now), 14);
    expectIntervalDays(applyWeightReview(state({ wrongCount: 1, reviewStreak: 3 }), "en2zh", true, now), 30);
  });

  it("k=5 且 s≥3 ⇒ 攻克：w×0.1（下限 0.1），21 天后复查", () => {
    expect(CONQUEST_REVIEW_DAYS).toBe(21);
    const next = applyWeightReview(state({ weight: 2.25, wrongCount: 3, spellStreak: 3, reviewStreak: 4 }), "zh2en", true, now);
    expect(next.conquered).toBe(true);
    expect(next.reviewStreak).toBe(5);
    expect(next.weight).toBeCloseTo(0.225, 10); // 2.25 × 0.1
    expectIntervalDays(next, 21);
  });

  it("攻克时 w×0.1 同样受下限 0.1 约束", () => {
    const next = applyWeightReview(state({ weight: 0.8, wrongCount: 1, spellStreak: 3, reviewStreak: 4 }), "en2zh", true, now);
    expect(next.conquered).toBe(true);
    expect(next.weight).toBe(0.1); // 0.8 × 0.1 = 0.08 → 下限 0.1
  });

  it("k=5 但 s<3 不攻克：间隔停在 30 天，等拼对补足 s 再攻克", () => {
    const noConquest = applyWeightReview(state({ weight: 1, wrongCount: 1, spellStreak: 2, reviewStreak: 4 }), "en2zh", true, now);
    expect(noConquest.conquered).toBe(false);
    expect(noConquest.reviewStreak).toBe(5);
    expectIntervalDays(noConquest, 30);
    const conquered = applyWeightReview(noConquest, "spelling", true, now);
    expect(conquered.conquered).toBe(true);
    expect(conquered.spellStreak).toBe(3);
    expectIntervalDays(conquered, 21);
  });

  it("攻克后复查答对：间隔 ×2（21→42→84 天），w×0.8，保持攻克", () => {
    const base = state({ weight: 0.3, wrongCount: 3, spellStreak: 5, reviewStreak: 5, conquered: true, intervalMinutes: 21 * 24 * 60 });
    const again = applyWeightReview(base, "en2zh", true, now);
    expect(again.conquered).toBe(true);
    expectIntervalDays(again, 42);
    expect(again.weight).toBeCloseTo(0.24, 10); // 0.3 × 0.8
    const third = applyWeightReview(again, "zh2en", true, now);
    expectIntervalDays(third, 84);
    expect(third.weight).toBeCloseTo(0.192, 10);
  });

  it("攻克后复查答对：w×0.8 不跌破下限 0.1", () => {
    const base = state({ weight: 0.1, wrongCount: 3, spellStreak: 5, reviewStreak: 5, conquered: true, intervalMinutes: 42 * 24 * 60 });
    const next = applyWeightReview(base, "en2zh", true, now);
    expect(next.weight).toBe(0.1);
    expectIntervalDays(next, 84);
  });

  it("攻克后复查答错：w=0.5，间隔回 1 天，攻克撤销，s、k 清零，词回活跃池", () => {
    const base = state({ weight: 0.24, wrongCount: 3, spellStreak: 5, reviewStreak: 5, conquered: true, intervalMinutes: 42 * 24 * 60 });
    const next = applyWeightReview(base, "spelling", false, now);
    expect(next.weight).toBe(0.5);
    expect(next.conquered).toBe(false);
    expect(next.spellStreak).toBe(0);
    expect(next.reviewStreak).toBe(0);
    expect(next.wrongCount).toBe(4);
    expectIntervalDays(next, 1);
  });

  it("攻克撤销 helper（Issue #164）：与 applyWeightReview 攻克后答错分支同口径", () => {
    const base = state({ weight: 2, wrongCount: 3, spellStreak: 3, reviewStreak: 5, conquered: true, intervalMinutes: 21 * 24 * 60 });
    const revoked = applyConquestRevoke(base, now);
    const viaReview = applyWeightReview(base, "en2zh", false, now);
    expect(revoked).toEqual(viaReview);
    expect(revoked.weight).toBe(0.5);
    expect(revoked.conquered).toBe(false);
    expect(revoked.wrongCount).toBe(4);
    expectIntervalDays(revoked, 1);
  });
});

describe("提示/犹豫答对不计拼对 streak（Issue #168 A-7）", () => {
  it("quality=1 的拼对不计 s：s 不增、k 照常推进、不触发衰减与攻克", () => {
    const prev = state({ weight: 1.5, wrongCount: 2, spellStreak: 2, reviewStreak: 3 });
    const next = applyWeightReview(prev, "spelling", true, now, 1);
    expect(next.spellStreak).toBe(2);
    expect(next.reviewStreak).toBe(4);
    expect(next.weight).toBe(1.5); // s 未到 4，不衰减
    expect(next.conquered).toBe(false);
  });

  it("quality=1 的拼对到不了攻克门槛：k=5 但 s 仍 <3 时不攻克", () => {
    const prev = state({ weight: 2.25, wrongCount: 3, spellStreak: 2, reviewStreak: 4 });
    const next = applyWeightReview(prev, "spelling", true, now, 1);
    expect(next.reviewStreak).toBe(5);
    expect(next.spellStreak).toBe(2);
    expect(next.conquered).toBe(false);
    expectIntervalDays(next, 30);
  });

  it("quality=2 的拼对照常计 s：s 2→3，k 到 5 时攻克", () => {
    const prev = state({ weight: 2.25, wrongCount: 3, spellStreak: 2, reviewStreak: 4 });
    const next = applyWeightReview(prev, "spelling", true, now, 2);
    expect(next.spellStreak).toBe(3);
    expect(next.conquered).toBe(true);
    expectIntervalDays(next, 21);
  });

  it("quality 默认按 2 处理：老调用方（不传 quality）行为不变", () => {
    const prev = state({ weight: 1.5, wrongCount: 2, spellStreak: 2, reviewStreak: 2 });
    expect(applyWeightReview(prev, "spelling", true, now)).toEqual(applyWeightReview(prev, "spelling", true, now, 2));
  });

  it("quality=1 的非拼写答对：s 本来就不动，k 与间隔照常推进", () => {
    const prev = state({ weight: 2.25, wrongCount: 3, spellStreak: 3, reviewStreak: 3 });
    const next = applyWeightReview(prev, "en2zh", true, now, 1);
    expect(next.spellStreak).toBe(3);
    expect(next.reviewStreak).toBe(4);
    expect(next.weight).toBe(2.25);
    expectIntervalDays(next, 30);
  });
});
