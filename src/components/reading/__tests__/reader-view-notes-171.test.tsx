// @vitest-environment jsdom
/**
 * Issue #171 FE-5：阅读器笔记查看弹窗里的删除先确认，再调服务端删除。
 * 笔记查看弹窗的打开方式：点击带笔记标记的非单词片段（此处为句末 "."）。
 */
import { afterEach, describe, expect, it, vi, type Mock } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import type { ReactNode } from "react";
import { ReaderView } from "../reader-view";
import { ToastProvider } from "../../ui";
import type { ArticleView } from "@/server/reading";
import { deleteNoteAction } from "@/server/actions";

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

const mockedDelete = vi.mocked(deleteNoteAction) as Mock;

class FakeIntersectionObserver {
  observe() {}
  unobserve() {}
  disconnect() {}
}

/** 段落 "The company works well."：句末 "." 在 offset 22–23，非单词片段。 */
const initial: ArticleView = {
  article: {
    id: 1,
    title: "测试文章",
    author: "Tester",
    source: "manual",
    topic: "测试",
    paragraphs: ["The company works well."],
    wordCount: 4,
    level: 1,
    url: null,
  },
  deliveryId: 42,
  deliveryStatus: "reading",
  progressParagraph: 0,
  highlights: [],
  notes: [
    {
      id: 5,
      paragraphIndex: 0,
      startOffset: 22,
      endOffset: 23,
      quote: "well.",
      noteType: "phrase",
      content: "干得好",
      tags: [],
      familiarity: "unmarked",
      aiAnalysis: null,
    },
  ],
  known: {},
};

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
  vi.unstubAllGlobals();
});

describe("ReaderView 笔记查看弹窗删除确认（Issue #171 FE-5）", () => {
  it("点删除先弹确认框，确认前不发请求；确认后删除并关闭弹窗", async () => {
    vi.stubGlobal("IntersectionObserver", FakeIntersectionObserver);
    mockedDelete.mockResolvedValue({ ok: true });
    const { container } = render(
      <ToastProvider>
        <ReaderView initial={initial} aiEnabled={false} />
      </ToastProvider>,
    );
    // 句末 "." 片段：有笔记标记、无单词 token，点它开笔记查看弹窗
    // （段内空格片段同样无 token，用文本内容精确定位 "."）
    const dot = Array.from(container.querySelectorAll('span[data-p="0"]')).find((el) => el.textContent === ".");
    expect(dot).not.toBeNull();
    fireEvent.click(dot!);
    expect(screen.getByText("well.")).not.toBeNull();
    expect(screen.getByText("干得好")).not.toBeNull();

    // 点查看弹窗里的删除：先弹确认框，不直接删
    const viewer = screen.getByRole("dialog", { name: "词组笔记" });
    fireEvent.click(within(viewer).getByRole("button", { name: "删除" }));
    expect(mockedDelete).not.toHaveBeenCalled();
    const dialog = screen.getByRole("dialog", { name: "删除这条笔记？" });
    expect(dialog).not.toBeNull();

    await act(async () => {
      fireEvent.click(within(dialog).getByRole("button", { name: "删除" }));
    });
    await waitFor(() => expect(mockedDelete).toHaveBeenCalledTimes(1));
    expect(mockedDelete).toHaveBeenCalledWith(5);
    // 弹窗关闭
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "词组笔记" })).toBeNull());
  });

  it("确认框点取消：不发删除请求，查看弹窗仍在", async () => {
    vi.stubGlobal("IntersectionObserver", FakeIntersectionObserver);
    mockedDelete.mockResolvedValue({ ok: true });
    const { container } = render(
      <ToastProvider>
        <ReaderView initial={initial} aiEnabled={false} />
      </ToastProvider>,
    );
    const dot = Array.from(container.querySelectorAll('span[data-p="0"]')).find((el) => el.textContent === ".");
    fireEvent.click(dot!);
    const viewer = screen.getByRole("dialog", { name: "词组笔记" });
    fireEvent.click(within(viewer).getByRole("button", { name: "删除" }));
    const dialog = screen.getByRole("dialog", { name: "删除这条笔记？" });
    fireEvent.click(within(dialog).getByRole("button", { name: "取消" }));
    expect(mockedDelete).not.toHaveBeenCalled();
    expect(screen.getByRole("dialog", { name: "词组笔记" })).not.toBeNull();
  });
});
