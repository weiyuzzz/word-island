// @vitest-environment jsdom
/**
 * Issue #171 FE-7：书屿今日页死表达式删除 + 奖励数改由服务端常量传入。
 * - 奖励文案随 rewardCoins prop 走，不再硬编码 150；
 * - 死表达式 `{SLOT_DESC[d.slot] ? "" : ""}` 已删（SLOT_DESC 本身亦删）。
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen } from "@testing-library/react";
import type { ReactNode } from "react";
import { ReadingTodayView } from "../reading-today";
import { ToastProvider } from "../../ui";
import type { ReadingToday } from "@/server/reading";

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

const initial: ReadingToday = {
  today: [
    {
      id: 1,
      slot: "deep",
      reason: "与你正在学的单词相关",
      status: "unread",
      progressParagraph: 0,
      readSeconds: 0,
      article: { id: 11, title: "测试文章标题", author: "Tester", source: "manual", topic: "测试", wordCount: 440, level: 2 },
    },
  ],
  history: [],
};

describe("ReadingTodayView 奖励数由服务端传入（Issue #171 FE-7）", () => {
  it("rewardCoins=150 时文案为“读完拿 150 金币”，槽位标题正常显示", () => {
    render(
      <ToastProvider>
        <ReadingTodayView initial={initial} rewardCoins={150} />
      </ToastProvider>,
    );
    expect(screen.getByText(/读完拿 150 金币/)).not.toBeNull();
    expect(screen.getByText("精读 · 学以致用")).not.toBeNull();
    expect(screen.getByText("测试文章标题")).not.toBeNull();
  });

  it("奖励改值时文案跟着变：rewardCoins=200 显示“读完拿 200 金币”", () => {
    render(
      <ToastProvider>
        <ReadingTodayView initial={initial} rewardCoins={200} />
      </ToastProvider>,
    );
    expect(screen.getByText(/读完拿 200 金币/)).not.toBeNull();
    expect(screen.queryByText(/读完拿 150 金币/)).toBeNull();
  });
});
