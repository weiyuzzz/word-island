// @vitest-environment jsdom
/**
 * Issue #204（P3）：电脑宽屏上阅读页正文栏太窄。
 * 根因：reader-view.tsx 根容器 `max-w-[65ch]`（#123 定：18px、行高 1.7、65ch），
 * 1920 宽屏上正文只有约 555px 一栏。
 * 修复：窄屏保持 65ch，桌面端（lg 及以上）放宽到 75ch；字号与行高不变，
 * 行长不超过 80ch，避免过长难读。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, render } from "@testing-library/react";
import type { ReactNode } from "react";
import { ReaderView } from "../reader-view";
import { ToastProvider } from "../../ui";
import type { ArticleView } from "@/server/reading";

vi.mock("@/server/actions", () => ({
  addToInboxAction: vi.fn(),
  analyzeSentenceAIAction: vi.fn(),
  deleteNoteAction: vi.fn(),
  finishArticleAction: vi.fn(),
  lookupWordAction: vi.fn(),
  noteFamiliarityAction: vi.fn(),
  removeHighlightAction: vi.fn(),
  saveHighlightAction: vi.fn(),
  saveNoteAction: vi.fn(),
  saveReadingProgressAction: vi.fn(),
}));

vi.mock("next/link", () => ({
  default: ({ href, children }: { href: string; children: ReactNode }) => (
    <a href={href}>{children}</a>
  ),
}));

vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), back: vi.fn(), refresh: vi.fn() }),
}));

class FakeIntersectionObserver {
  observe() {}
  unobserve() {}
  disconnect() {}
}

const initial: ArticleView = {
  article: {
    id: 1,
    title: "测试文章",
    author: "Tester",
    source: "manual",
    topic: "测试",
    paragraphs: ["Hello world. This is a test paragraph.", "Second paragraph here."],
    wordCount: 12,
    level: 1,
    url: null,
  },
  deliveryId: 42,
  deliveryStatus: "reading",
  progressParagraph: 0,
  highlights: [],
  notes: [],
  known: {},
};

beforeEach(() => {
  vi.stubGlobal("IntersectionObserver", FakeIntersectionObserver);
});

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
  vi.unstubAllGlobals();
});

describe("ReaderView 正文栏宽 (#204)", () => {
  it("窄屏 65ch、桌面端 lg 放宽到 75ch，字号 18px 与行高 1.7 不变", () => {
    const { container } = render(
      <ToastProvider>
        <ReaderView initial={initial} aiEnabled={false} />
      </ToastProvider>,
    );
    const root = container.firstChild as HTMLElement;
    expect(root.className).toContain("max-w-[65ch]");
    expect(root.className).toContain("lg:max-w-[75ch]");
    const article = container.querySelector("article");
    expect(article?.className).toContain("text-[18px]");
    expect(article?.className).toContain("leading-[1.7]");
  });
});
