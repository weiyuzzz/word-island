// @vitest-environment jsdom
/**
 * Issue #214（P3）：阅读页底部悬浮进度条盖住正文最后两行。
 *
 * 真根因（第一轮评审指出，独立核实成立）：100% 与读完按钮是段落驱动、提前触发的。
 * IntersectionObserver（rootMargin "0px 0px -55% 0px"）在末段顶沿进入视口上 45% 时即
 * 判定“读完”，100% + 按钮可用随即出现，用户在那里停住滚轮，而末行还盖在悬浮条下。
 * 留空在全部段落之下，给定 scrollY 下的视口内容与留空高度无关——只加高留空修不了。
 * 主修复：atEnd 再要求真正滚到底附近（滚动监听 nearBottom，距文档底 ≤64px 才放行
 * 读完领奖/下一章按钮）；留空加高保留作纵深防御。
 *
 * 尺寸（已更正：计入 AppShell main 内边距 pb-28=112px、md:pb-10=40px；阅读页不走沉浸模式）：
 * 悬浮条 pill 高约 58px（按钮 h-9=36 + py-2.5=20 + 边框），占用的视口底部区桌面
 * 24+58=82px、手机 72+58=130px（手机 bottom-72px 是避开底部导航）。滚到底时末行距
 * 视口底 = 留空 + main 内边距，余量桌面 144+40−82=+102px、手机 192+112−130=+174px。
 * nearBottom 阈值 64px 的推导：末行露出须距文档底 d <（留空+内边距）−条区，即桌面
 * d<102、手机 d<174；取 64 时翻转瞬间末行在条上方约 38px（桌面）/ 110px（手机）。
 *
 * 注：jsdom 无法做真实布局测量，行为测试用桩滚动尺寸（scrollY/innerHeight/scrollHeight）
 * 驱动组件的滚动监听；真机目视确认留待 Pi 重部署后做。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render } from "@testing-library/react";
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
  // 从末段开始读：段落条件已满足，只剩 nearBottom 门控，隔离测试按钮门控行为
  progressParagraph: 1,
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

// 距文档底 d = scrollHeight − (scrollY + innerHeight)；nearBottom 阈值 64px
const SCROLL_HEIGHT = 5000;
const INNER_HEIGHT = 900;

function stubScroll(scrollY: number) {
  Object.defineProperty(window, "scrollY", { value: scrollY, configurable: true });
  Object.defineProperty(window, "innerHeight", { value: INNER_HEIGHT, configurable: true });
  Object.defineProperty(document.documentElement, "scrollHeight", { value: SCROLL_HEIGHT, configurable: true });
}

function restoreScroll() {
  delete (window as unknown as Record<string, unknown>).scrollY;
  delete (window as unknown as Record<string, unknown>).innerHeight;
  delete (document.documentElement as unknown as Record<string, unknown>).scrollHeight;
}

beforeEach(() => {
  vi.stubGlobal("IntersectionObserver", FakeIntersectionObserver);
});

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
  vi.unstubAllGlobals();
  restoreScroll();
});

function barOf(container: HTMLElement): HTMLElement {
  const bar = container.querySelector(".fixed.inset-x-0") as HTMLElement | null;
  expect(bar).not.toBeNull();
  return bar!;
}

describe("ReaderView 文末留空不被悬浮条盖住 (#214)", () => {
  it("文章模式：留空 h-48 md:h-36，悬浮条位置与按钮不变", () => {
    stubScroll(0);
    const { container } = render(
      <ToastProvider>
        <ReaderView initial={initial} aiEnabled={false} />
      </ToastProvider>,
    );
    const spacer = container.querySelector('[data-testid="reader-bottom-spacer"]') as HTMLElement | null;
    expect(spacer).not.toBeNull();
    expect(spacer!.className).toContain("h-48");
    expect(spacer!.className).toContain("md:h-36");
    expect(spacer!.className).not.toContain("h-24");
    // 悬浮条本身未动：fixed 定位、手机底 72px、桌面底 24px
    const bar = barOf(container);
    expect(bar.className).toContain("bottom-[72px]");
    expect(bar.className).toContain("md:bottom-6");
    // 进度条仍在
    expect(bar.querySelector(".bg-ocean-500")).not.toBeNull();
  });

  it("文章模式：100% 已出现但未滚到底时按钮仍 disabled，滚到底附近后才可用", () => {
    stubScroll(0); // d = 5000 − 900 = 4100，远未到底
    const { container, getByRole } = render(
      <ToastProvider>
        <ReaderView initial={initial} aiEnabled={false} />
      </ToastProvider>,
    );
    const button = getByRole("button", { name: "读完领奖" });
    const bar = barOf(container);
    // 段落条件已满足，进度 100%，但按钮须仍禁用（真根因：只看段落会提前放行）
    expect(bar.textContent).toContain("100%");
    expect((button as HTMLButtonElement).disabled).toBe(true);
    // 距文档底 100px（>64px 阈值）：仍禁用
    stubScroll(SCROLL_HEIGHT - INNER_HEIGHT - 100);
    fireEvent.scroll(window);
    expect((button as HTMLButtonElement).disabled).toBe(true);
    // 距文档底 32px（≤64px 阈值）：可用；此时末行已在条上方约 38px（桌面）
    stubScroll(SCROLL_HEIGHT - INNER_HEIGHT - 32);
    fireEvent.scroll(window);
    expect((button as HTMLButtonElement).disabled).toBe(false);
    // 视口变高/变矮会改变 innerHeight：resize 后重算，d 变大则重新禁用
    Object.defineProperty(window, "innerHeight", { value: 600, configurable: true });
    fireEvent.resize(window);
    expect((button as HTMLButtonElement).disabled).toBe(true);
    Object.defineProperty(window, "innerHeight", { value: INNER_HEIGHT, configurable: true });
    fireEvent.resize(window);
    expect((button as HTMLButtonElement).disabled).toBe(false);
  });

  it("书籍模式（非末章）：同一留空，下一章按钮同样受 nearBottom 门控", () => {
    stubScroll(0);
    const { container, getByRole } = render(
      <ToastProvider>
        <ReaderView initial={{ ...initial, deliveryId: null }} aiEnabled={false} book={book} />
      </ToastProvider>,
    );
    const spacer = container.querySelector('[data-testid="reader-bottom-spacer"]') as HTMLElement | null;
    expect(spacer).not.toBeNull();
    expect(spacer!.className).toContain("h-48");
    expect(spacer!.className).toContain("md:h-36");
    const nextButton = getByRole("button", { name: "下一章" });
    expect((nextButton as HTMLButtonElement).disabled).toBe(true);
    stubScroll(SCROLL_HEIGHT - INNER_HEIGHT - 32);
    fireEvent.scroll(window);
    expect((nextButton as HTMLButtonElement).disabled).toBe(false);
  });

  it("书籍模式（末章）：同一留空，读完领奖按钮同样受 nearBottom 门控", () => {
    stubScroll(0);
    const { getByRole } = render(
      <ToastProvider>
        <ReaderView
          initial={{ ...initial, deliveryId: null }}
          aiEnabled={false}
          book={{ ...book, chapterIndex: 2 }}
        />
      </ToastProvider>,
    );
    const button = getByRole("button", { name: "读完领奖" });
    expect((button as HTMLButtonElement).disabled).toBe(true);
    stubScroll(SCROLL_HEIGHT - INNER_HEIGHT - 32);
    fireEvent.scroll(window);
    expect((button as HTMLButtonElement).disabled).toBe(false);
  });
});
