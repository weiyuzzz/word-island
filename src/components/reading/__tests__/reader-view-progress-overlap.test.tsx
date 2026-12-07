// @vitest-environment jsdom
/**
 * Issue #214（P3）：阅读页底部悬浮进度条盖住正文最后两行。
 * 根因：文末留空 `h-24`=96px 不够。悬浮条 pill 高约 58px（按钮 h-9=36 + py-2.5=20 + 边框），
 * 占用的视口底部区：桌面 24+58=82px，手机 72+58=130px（手机 bottom-72px 是避开底部导航）。
 * 桌面余量仅 96-82=14px（不到半行），用户须滚到距绝对底部 14px 内末行才露出；手机余量
 * 96-130=-34px，即使滚到底末行仍被盖一行。截图实测：用户在进度 100% 时停住滚轮，
 * 距绝对底部还差约 74px，末两行停在条下。
 * 修复：留空改为 `h-48 md:h-36`——手机余量 192-130=62px、桌面余量 144-82=62px（约 2 行）。
 * 悬浮条本身（位置、进度、读完领奖/下一章按钮）不动；文章与书籍共用同一留空与悬浮条。
 * 注：jsdom 无法做真实布局测量，本测试断言类名；尺寸验算见注释与运行记录，真机目视
 * 确认留待 Pi 重部署后做。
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
  bookNoteFamiliarityAction: vi.fn(),
  deleteBookNoteAction: vi.fn(),
  deleteNoteAction: vi.fn(),
  finishArticleAction: vi.fn(),
  finishBookAction: vi.fn(),
  lookupWordAction: vi.fn(),
  noteFamiliarityAction: vi.fn(),
  removeBookHighlightAction: vi.fn(),
  removeHighlightAction: vi.fn(),
  saveBookHighlightAction: vi.fn(),
  saveBookNoteAction: vi.fn(),
  saveBookProgressAction: vi.fn(async () => ({ ok: true })),
  saveHighlightAction: vi.fn(),
  saveNoteAction: vi.fn(),
  saveReadingProgressAction: vi.fn(async () => ({ ok: true })),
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

const book = {
  bookId: 7,
  bookTitle: "测试书",
  chapterIndex: 0,
  chapterTitle: "第一章",
  totalChapters: 3,
};

beforeEach(() => {
  vi.stubGlobal("IntersectionObserver", FakeIntersectionObserver);
});

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
  vi.unstubAllGlobals();
});

function spacerOf(container: HTMLElement): HTMLElement {
  const article = container.querySelector("article");
  expect(article).not.toBeNull();
  // 留空 div 紧跟在 <article> 之后
  const spacer = article!.nextElementSibling as HTMLElement | null;
  expect(spacer).not.toBeNull();
  return spacer!;
}

describe("ReaderView 文末留空不被悬浮条盖住 (#214)", () => {
  it("文章模式：留空 h-48 md:h-36，悬浮条位置与按钮不变", () => {
    const { container } = render(
      <ToastProvider>
        <ReaderView initial={initial} aiEnabled={false} />
      </ToastProvider>,
    );
    const spacer = spacerOf(container);
    expect(spacer.className).toContain("h-48");
    expect(spacer.className).toContain("md:h-36");
    expect(spacer.className).not.toContain("h-24");
    // 悬浮条本身未动：fixed 定位、手机底 72px、桌面底 24px
    const bar = container.querySelector(".fixed.inset-x-0");
    expect(bar).not.toBeNull();
    expect(bar!.className).toContain("bottom-[72px]");
    expect(bar!.className).toContain("md:bottom-6");
    // 进度条与读完领奖按钮仍在
    expect(bar!.querySelector(".bg-ocean-500")).not.toBeNull();
    expect(bar!.textContent).toContain("读完领奖");
  });

  it("书籍模式（非末章）：同一留空，下一章按钮仍在", () => {
    const { container } = render(
      <ToastProvider>
        <ReaderView initial={{ ...initial, deliveryId: null }} aiEnabled={false} book={book} />
      </ToastProvider>,
    );
    const spacer = spacerOf(container);
    expect(spacer.className).toContain("h-48");
    expect(spacer.className).toContain("md:h-36");
    const bar = container.querySelector(".fixed.inset-x-0");
    expect(bar).not.toBeNull();
    expect(bar!.textContent).toContain("下一章");
  });

  it("书籍模式（末章）：同一留空，读完领奖按钮仍在", () => {
    const { container } = render(
      <ToastProvider>
        <ReaderView
          initial={{ ...initial, deliveryId: null }}
          aiEnabled={false}
          book={{ ...book, chapterIndex: 2 }}
        />
      </ToastProvider>,
    );
    const spacer = spacerOf(container);
    expect(spacer.className).toContain("h-48");
    expect(spacer.className).toContain("md:h-36");
    const bar = container.querySelector(".fixed.inset-x-0");
    expect(bar).not.toBeNull();
    expect(bar!.textContent).toContain("读完领奖");
  });
});
