/**
 * Issue #139 打卡分享卡：纯逻辑 + SVG 生成单测（node 环境）。
 */
import { describe, expect, it } from "vitest";
import { buildShareCardData, buildShareCardSvg, countFontSize, formatDateLabel, SHARE_CARD_HEIGHT, SHARE_CARD_WIDTH, type ShareCardData } from "../share-card";
import type { StatsData } from "../types";

function makeStats(overrides: Partial<StatsData> = {}): StatsData {
  return {
    player: { coins: 0, xp: 0, level: 1, levelXp: 0, levelNeed: 100, streak: 7, dailyGoal: 10 },
    series: [
      { date: "2026-12-06", label: "12/6", newLearned: 3, reviewed: 5, correct: 8, total: 8, accuracy: 100, sessionsCompleted: 1 },
      { date: "2026-12-07", label: "12/7", newLearned: 12, reviewed: 25, correct: 30, total: 37, accuracy: 81, sessionsCompleted: 2 },
    ],
    heatmap: [],
    weakWords: [],
    knownWords: [],
    statusCounts: { new: 0, learning: 0, review: 0, mastered: 0 },
    totalWords: 0,
    totalAnswered: 0,
    totalCorrect: 0,
    bestStreak: 9,
    thisWeek: { total: 0, newLearned: 0, reviewed: 0, accuracy: null },
    lastWeek: { total: 0, newLearned: 0, reviewed: 0, accuracy: null },
    review: { dueNow: 0, reviewedToday: 0, upcoming24h: 0 },
    activeDays: 2,
    ...overrides,
  };
}

describe("buildShareCardData", () => {
  it("取 series 最后一项作为今日数据（与统计页同源）", () => {
    const data = buildShareCardData(makeStats());
    expect(data.date).toBe("2026-12-07");
    expect(data.newLearned).toBe(12);
    expect(data.reviewed).toBe(25);
  });

  it("连续天数取 player.streak", () => {
    expect(buildShareCardData(makeStats()).streak).toBe(7);
  });

  it("日期格式化为中文", () => {
    expect(buildShareCardData(makeStats()).dateLabel).toBe("2026年12月7日");
  });

  it("series 为空时全 0，不崩溃", () => {
    const data = buildShareCardData(makeStats({ series: [] }), "2026-12-07");
    expect(data).toEqual({ date: "2026-12-07", dateLabel: "2026年12月7日", newLearned: 0, reviewed: 0, streak: 7 });
  });

  it("负数/非有限数按 0 处理", () => {
    const stats = makeStats();
    stats.series[1].newLearned = -3;
    stats.player.streak = Number.NaN;
    const data = buildShareCardData(stats);
    expect(data.newLearned).toBe(0);
    expect(data.streak).toBe(0);
  });
});

describe("formatDateLabel", () => {
  it("YYYY-MM-DD 转中文日期", () => {
    expect(formatDateLabel("2026-01-05")).toBe("2026年1月5日");
  });

  it("非法格式原样返回", () => {
    expect(formatDateLabel("not-a-date")).toBe("not-a-date");
  });
});

describe("countFontSize（不溢出）", () => {
  it("1-2 位数用大字号", () => {
    expect(countFontSize(5)).toBe(76);
    expect(countFontSize(25)).toBe(76);
  });

  it("3 位数缩小字号，数字本身不截断", () => {
    expect(countFontSize(123)).toBe(62);
    expect(countFontSize(999)).toBe(62);
  });

  it("4 位数以上进一步缩小", () => {
    expect(countFontSize(1234)).toBe(50);
  });
});

describe("buildShareCardSvg", () => {
  const card: ShareCardData = { date: "2026-12-07", dateLabel: "2026年12月7日", newLearned: 12, reviewed: 25, streak: 7 };

  it("包含全部必填字段：应用名、日期、今日新词/复习、连续天数", () => {
    const svg = buildShareCardSvg(card);
    expect(svg).toContain("Word Island");
    expect(svg).toContain("2026年12月7日");
    expect(svg).toContain("今日打卡");
    expect(svg).toContain("今日新词");
    expect(svg).toContain("今日复习");
    expect(svg).toContain("连续学习");
    expect(svg).toContain(">12<");
    expect(svg).toContain(">25<");
    expect(svg).toContain(">7<");
  });

  it("包含小岛插画元素（海、岛、棕榈树、太阳）", () => {
    const svg = buildShareCardSvg(card);
    expect(svg).toContain('id="sea"');
    expect(svg).toContain('fill="#f2d492"'); // 沙滩
    expect(svg).toContain('fill="#3da35d"'); // 棕榈叶
    expect(svg).toContain('fill="#ffd95e"'); // 太阳
  });

  it("卡片尺寸为 900x1125（4:5）", () => {
    const svg = buildShareCardSvg(card);
    expect(svg).toContain(`width="${SHARE_CARD_WIDTH}"`);
    expect(svg).toContain(`height="${SHARE_CARD_HEIGHT}"`);
    expect(SHARE_CARD_WIDTH).toBe(900);
    expect(SHARE_CARD_HEIGHT).toBe(1125);
  });

  it("3 位数完整显示且字号缩小，不溢出", () => {
    const svg = buildShareCardSvg({ ...card, newLearned: 123, reviewed: 456, streak: 365 });
    expect(svg).toContain(">123<");
    expect(svg).toContain(">456<");
    expect(svg).toContain(">365<");
    expect(svg).toContain('font-size="62"');
    expect(svg).not.toContain('font-size="76"');
  });

  it("无外部资源引用（xmlns 命名空间除外）", () => {
    const svg = buildShareCardSvg(card);
    expect(svg).not.toContain("<image");
    expect(svg).not.toMatch(/href="https?:/);
    expect(svg).not.toMatch(/url\(https?:/);
  });
});
