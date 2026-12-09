// @vitest-environment jsdom
/**
 * Issue #129：书屿首页新版 UI —— 四区渲染 + 窄屏布局。
 * - 阅读文章 tab：标题「推荐文章」+「管理员更新后才替换」说明，不再有「往期阅读」小节（已移入书架 tab）；
 * - 书架 tab：书架区（进度 + 推荐徽标）+ 用户导入文章区 + 往期推荐文章区（含「已替换」标记），入口按钮为「导入我的书」「导入文章」；
 * - 窄屏：根容器居中定宽、行内标题截断、操作区可换行，不用固定宽度（jsdom 无真实布局，断言响应式 class）。
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen } from "@testing-library/react";
import type { ReactNode } from "react";
import { BookshelfView } from "../bookshelf-view";
import { ReadingTodayView } from "../reading-today";
import { ToastProvider } from "../../ui";
import type { BookBrief } from "@/server/books";
import type { PastRecommendedItem, ReadingToday } from "@/server/reading";
import type { UserArticleBrief } from "@/server/user-articles";

afterEach(() => cleanup());

vi.mock("next/link", () => ({
  default: ({ href, children, className }: { href: string; children: ReactNode; className?: string }) => (
    <a href={href} className={className}>
      {children}
    </a>
  ),
}));

vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), back: vi.fn(), refresh: vi.fn() }),
}));

vi.mock("@/server/actions", () => ({
  addToInboxAction: vi.fn(),
  analyzeSentenceAIAction: vi.fn(),
  createBookAction: vi.fn(),
  deleteBookAction: vi.fn(),
  deleteNoteAction: vi.fn(),
  finishArticleAction: vi.fn(),
  importUserArticleFileAction: vi.fn(),
  importUserArticleTextAction: vi.fn(),
  importUserArticleUrlAction: vi.fn(),
  lookupWordAction: vi.fn(),
  noteFamiliarityAction: vi.fn(),
  removeHighlightAction: vi.fn(),
  replaceDeliveryAction: vi.fn(async () => ({ ok: true })),
  saveHighlightAction: vi.fn(),
  saveNoteAction: vi.fn(),
  saveReadingProgressAction: vi.fn(),
}));

function delivery(slot: "deep" | "broad" | "news", id: number, title: string) {
  return {
    id,
    slot,
    reason: "",
    status: "unread",
    progressParagraph: 0,
    readSeconds: 0,
    article: { id, title, author: "Tester", source: "conversation", topic: "science", wordCount: 1200, level: 3 },
  };
}

const todayFixture: ReadingToday = {
  today: [delivery("deep", 1, "精读文章"), delivery("broad", 2, "泛读文章"), delivery("news", 3, "热读文章")],
};

const booksFixture: BookBrief[] = [
  {
    id: 11,
    title: "Alice's Adventures in Wonderland",
    author: "Lewis Carroll",
    source: "system",
    totalChapters: 12,
    wordCount: 27000,
    level: 1,
    ownedByMe: false,
    recommended: true,
    progress: { chapterIndex: 3, paragraphIndex: 0, status: "reading", readSeconds: 600 },
  },
  {
    id: 12,
    title: "我导入的书",
    author: "",
    source: "txt",
    totalChapters: 4,
    wordCount: 8000,
    level: 3,
    ownedByMe: true,
    recommended: false,
    progress: null,
  },
];

const importedFixture: UserArticleBrief[] = [
  {
    id: 21,
    title: "我导入的文章",
    author: "",
    sourceUrl: null,
    wordCount: 1500,
    level: 3,
    createdAt: "2026-12-09",
    progress: null,
  },
];

const pastFixture: PastRecommendedItem[] = [
  {
    id: 31,
    article: { id: 5, title: "被换掉的推荐文章", author: "Tester", source: "conversation", topic: "science", wordCount: 900, level: 3 },
    slot: "broad",
    deliverDate: "2026-12-09",
    status: "unread",
    origin: "replaced",
  },
  {
    id: 32,
    article: { id: 6, title: "昨天的推荐文章", author: "Tester", source: "guardian", topic: "world", wordCount: 1100, level: 3 },
    slot: "deep",
    deliverDate: "2026-12-08",
    status: "finished",
    origin: "delivered",
  },
];

describe("Issue #129：推荐文章区", () => {
  it("标题为推荐文章、有更新后才替换的说明、三个槽位都在、无往期阅读", () => {
    render(
      <ToastProvider>
        <ReadingTodayView initial={todayFixture} rewardCoins={150} />
      </ToastProvider>,
    );
    expect(screen.getByRole("heading", { name: "推荐文章" })).toBeDefined();
    expect(screen.getByText(/管理员更新后才替换/)).toBeDefined();
    expect(screen.getByText("精读文章")).toBeDefined();
    expect(screen.getByText("泛读文章")).toBeDefined();
    expect(screen.getByText("热读文章")).toBeDefined();
    expect(screen.queryByText("往期阅读")).toBeNull();
  });

  it("窄屏：标题区可换行、三槽位网格在桌面才三列", () => {
    const { container } = render(
      <ToastProvider>
        <ReadingTodayView initial={todayFixture} rewardCoins={150} />
      </ToastProvider>,
    );
    const header = container.querySelector("header");
    expect(header?.className).toContain("flex-wrap");
    const grid = container.querySelector(".grid");
    expect(grid?.className).toContain("md:grid-cols-3");
  });
});

describe("Issue #129：书架 tab 四区", () => {
  function renderBookshelf(past: PastRecommendedItem[] = pastFixture) {
    return render(
      <ToastProvider>
        <BookshelfView initial={booksFixture} imported={importedFixture} pastRecommended={past} />
      </ToastProvider>,
    );
  }

  it("四区齐全：书架 + 用户导入文章 + 往期推荐文章，入口为导入我的书 / 导入文章", () => {
    renderBookshelf();
    expect(screen.getByRole("heading", { name: "书架" })).toBeDefined();
    expect(screen.getByRole("heading", { name: "用户导入文章" })).toBeDefined();
    expect(screen.getByRole("heading", { name: "往期推荐文章" })).toBeDefined();
    expect(screen.getByRole("button", { name: "导入我的书" })).toBeDefined();
    expect(screen.getByRole("button", { name: "导入文章" })).toBeDefined();
  });

  it("书架区：推荐书有推荐标记、进度条按章节进度、有断点续读按钮", () => {
    const { container } = renderBookshelf();
    expect(screen.getByText("Alice's Adventures in Wonderland")).toBeDefined();
    expect(screen.getByText("推荐")).toBeDefined();
    expect(screen.getByText("读到第 4 章")).toBeDefined();
    const bar = container.querySelector('[style*="25%"]');
    expect(bar).not.toBeNull();
    expect(screen.getByRole("button", { name: "继续读" })).toBeDefined();
    expect(screen.getAllByRole("button", { name: "开始读" })).toHaveLength(2);
  });

  it("往期推荐区：被替换的文章标已替换、往期文章可点开、空态有文案", () => {
    renderBookshelf();
    expect(screen.getByText("被换掉的推荐文章")).toBeDefined();
    expect(screen.getByText("已替换")).toBeDefined();
    expect(screen.getByText("昨天的推荐文章")).toBeDefined();
    const replacedLink = screen.getByText("被换掉的推荐文章").closest("a");
    expect(replacedLink?.getAttribute("href")).toBe("/reading/5");

    cleanup();
    renderBookshelf([]);
    expect(screen.getByText(/还没有往期推荐文章/)).toBeDefined();
  });

  it("窄屏：根容器居中定宽、行标题截断、操作区不溢出", () => {
    const { container } = renderBookshelf();
    const root = container.firstElementChild;
    expect(root?.className).toContain("mx-auto");
    expect(root?.className).toContain("max-w-3xl");
    // 标题与副文案用 min-w-0 + truncate 收敛，不设固定宽度
    expect(container.querySelector(".min-w-0")).not.toBeNull();
    expect(container.querySelector(".truncate")).not.toBeNull();
    expect(container.innerHTML).not.toMatch(/w-\[\d+px\]/);
  });
});
