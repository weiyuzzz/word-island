// @vitest-environment jsdom
/**
 * Issue #160（P2）：释义字面 `\n` 在统计页薄弱词行仍原样显示。
 * 薄弱词行是单行截断行，释义改为各段以 `；` 连接的扁平串，
 * 不再出现字面 `\n` 杂字；行内其他内容（进度条、错题数）不变。
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen } from "@testing-library/react";
import type { ReactNode } from "react";
import { StatsView } from "../stats-view";
import { ToastProvider } from "../ui";
import type { StatsData } from "@/lib/types";

vi.mock("@/server/actions", () => ({
  restoreKnownWordAction: vi.fn(),
  exportProgressAction: vi.fn(),
  importProgressAction: vi.fn(),
}));

vi.mock("next/link", () => ({
  default: ({ href, children }: { href: string; children: ReactNode }) => (
    <a href={href}>{children}</a>
  ),
}));

vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), back: vi.fn(), refresh: vi.fn() }),
}));

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

const data: StatsData = {
  player: { coins: 0, xp: 5, level: 1, levelXp: 5, levelNeed: 100, streak: 1, dailyGoal: 10 },
  series: [],
  heatmap: [],
  weakWords: [
    {
      id: 1,
      word: "study",
      meaning: "n. 学习；研究\\nv. 学习；研究",
      status: "learning",
      proficiency: 10,
      wrongCount: 2,
      correctCount: 3,
      conquered: false,
      nextReviewAt: null,
    },
  ],
  knownWords: [],
  statusCounts: { new: 0, learning: 1, review: 0, mastered: 0 },
  totalWords: 1,
  totalAnswered: 5,
  totalCorrect: 3,
  bestStreak: 1,
  thisWeek: { total: 5, newLearned: 1, reviewed: 4, accuracy: 60 },
  lastWeek: { total: 0, newLearned: 0, reviewed: 0, accuracy: null },
  review: { dueNow: 0, reviewedToday: 1, upcoming24h: 0 },
  activeDays: 1,
};

describe("StatsView 薄弱词释义（Issue #160）", () => {
  it("薄弱词行释义扁平显示，无 \\n 杂字", () => {
    const { container } = render(
      <ToastProvider>
        <StatsView data={data} />
      </ToastProvider>,
    );
    expect(screen.getByText("study")).toBeTruthy();
    // 单行截断：两段以 ； 连接，词性保留
    expect(screen.getByText("n. 学习；研究；v. 学习；研究")).toBeTruthy();
    expect(container.textContent).not.toContain("\\n");
    // 行内其他内容不变
    expect(screen.getByText("错 2")).toBeTruthy();
  });
});
