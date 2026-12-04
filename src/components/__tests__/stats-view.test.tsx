// @vitest-environment jsdom
/**
 * Issue #31（P2）：统计页薄弱词清单无直达入口。
 * 修复后：清单中有错过（wrongCount > 0）的词时，清单下方出现“一键复习薄弱词”
 * 直达按钮，指向 /study?kind=wrong；学习页把 kind=wrong 解析为错题复习
 * （src/app/study/page.tsx），从错词池（wrongCount > 0）抽词。
 *
 * jsdom 下无法做真实路由跳转，断言以链接的 href 为准：href 为 /study?kind=wrong
 * 即进入错题复习；无错词时不展示入口（避免点进去被学习页回退到 mixed）。
 */
import { describe, expect, it, vi } from "vitest";
import type { ReactNode } from "react";
import { cleanup, render, screen } from "@testing-library/react";
import { StatsView } from "../stats-view";
import type { StatsData, WeakWord } from "@/lib/types";

vi.mock("next/link", () => ({
  default: ({ href, children }: { href: string; children: ReactNode }) => <a href={href}>{children}</a>,
}));

// 统计页的图表在 jsdom 下不参与断言：全部桩掉，只保留容器透传 children。
vi.mock("recharts", () => {
  const Null = () => null;
  return {
    Area: Null,
    AreaChart: Null,
    Bar: Null,
    BarChart: Null,
    CartesianGrid: Null,
    Cell: Null,
    Pie: Null,
    PieChart: Null,
    ResponsiveContainer: ({ children }: { children: ReactNode }) => <div>{children}</div>,
    Tooltip: Null,
    XAxis: Null,
    YAxis: Null,
  };
});

// 导入/导出按钮依赖 Toast/Confirm 上下文与 server action，与本入口无关，桩掉。
vi.mock("../export-progress-button", () => ({ ExportProgressButton: () => null }));
vi.mock("../import-progress-button", () => ({ ImportProgressButton: () => null }));

function weakWord(overrides: Partial<WeakWord> & Pick<WeakWord, "id" | "word">): WeakWord {
  return { meaning: "释义", status: "learning", proficiency: 40, wrongCount: 0, correctCount: 1, ...overrides };
}

function statsData(weakWords: WeakWord[]): StatsData {
  const point = (date: string, label: string) => ({ date, label, newLearned: 0, reviewed: 0, correct: 0, total: 0, accuracy: null, sessionsCompleted: 0 });
  const series = Array.from({ length: 14 }, (_, i) => point(`2026-11-${String(20 + i).padStart(2, "0")}`, `${i + 1}日`));
  return {
    player: { coins: 0, xp: 0, level: 1, levelXp: 0, levelNeed: 100, streak: 1, dailyGoal: 20 },
    series,
    heatmap: series,
    weakWords,
    statusCounts: { new: 0, learning: 2, review: 0, mastered: 0 },
    totalWords: 2,
    totalAnswered: 10,
    totalCorrect: 8,
    bestStreak: 1,
    thisWeek: { total: 10, newLearned: 2, reviewed: 8, accuracy: 80 },
    lastWeek: { total: 0, newLearned: 0, reviewed: 0, accuracy: null },
    review: { dueNow: 0, reviewedToday: 0, upcoming24h: 0 },
    activeDays: 1,
  };
}

describe("StatsView 薄弱词直达入口（#31）", () => {
  it("清单中有错词时展示直达入口，指向 /study?kind=wrong", () => {
    render(
      <StatsView
        data={statsData([
          weakWord({ id: 1, word: "abandon", wrongCount: 3 }),
          weakWord({ id: 2, word: "ability", wrongCount: 0 }),
        ])}
      />,
    );
    const link = screen.getByRole("link", { name: "一键复习薄弱词" });
    expect(link.getAttribute("href")).toBe("/study?kind=wrong");
    cleanup();
  });

  it("清单中无错词（全部 wrongCount 为 0）时不展示入口", () => {
    render(<StatsView data={statsData([weakWord({ id: 1, word: "abandon", wrongCount: 0 })])} />);
    expect(screen.queryByRole("link", { name: "一键复习薄弱词" })).toBeNull();
    cleanup();
  });

  it("薄弱词清单为空时不展示入口", () => {
    render(<StatsView data={statsData([])} />);
    expect(screen.queryByRole("link", { name: "一键复习薄弱词" })).toBeNull();
    cleanup();
  });
});
