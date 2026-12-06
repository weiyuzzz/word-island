// @vitest-environment jsdom
/**
 * Issue #118（P2）：书屿划词词卡释义里的字面 `\n` 直接显示，应按词性分行。
 * ECDICT 的 company 释义是 "n. 公司, 友伴, 交往, 逢队, 朋友, 一群\nvt. 陪伴\nvi. 交往"
 *（字面反斜杠+n），旧渲染直接输出原串；修复后词卡复用 #112 的共享解析
 * parseMeaning（src/lib/vocab/parse-meaning.ts），分三行显示，每行带词性，
 * 且不再单独渲染 data.pos（避免 "n." 出现两次）。
 *
 * 点词交互：按 reader-view.tsx 的逐词渲染，点击文章里的 company 词 span
 * 即触发 openWord → lookupWordAction → 词卡。mock 按 reader-view-flush.test.tsx
 * 的约定（mock `@/server/actions`、next/link、next/navigation、
 * FakeIntersectionObserver、ToastProvider 包裹）。
 *
 * 文案（Perez 2026-12-06 06:02）：按钮「收进拾词」→「收进采集箱」，
 * toast「已收进「拾词」/ 明天就会出现在学习队列里」→「已收进采集箱 /
 * 去采集箱审核后进词库」。本次只改文案，addWord 的实际写入目标不动——
 * 划词入口真正改接到采集箱接口是 #115 落地后的后续项。
 */
import { afterEach, describe, expect, it, vi, type Mock } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import type { ReactNode } from "react";
import { ReaderView } from "../reader-view";
import { ToastProvider } from "../../ui";
import type { ArticleView } from "@/server/reading";
import { addReadingWordAction, lookupWordAction } from "@/server/actions";

vi.mock("@/server/actions", () => ({
  addReadingWordAction: vi.fn(),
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

const mockedLookup = vi.mocked(lookupWordAction) as Mock;
const mockedAdd = vi.mocked(addReadingWordAction) as Mock;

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
    paragraphs: ["The company works well."],
    wordCount: 4,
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

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
  vi.unstubAllGlobals();
});

/** 点 company 一词开词卡；调用方先 mock 好 lookupWordAction 的返回值。 */
async function openCompanyCard() {
  render(
    <ToastProvider>
      <ReaderView initial={initial} aiEnabled={false} />
    </ToastProvider>,
  );
  // 点击文章里的 company 一词，触发 openWord → 词卡。
  fireEvent.click(screen.getByText("company"));
  // 等异步查词完成：第一行释义出现即代表词卡已渲染。
  await screen.findByText("公司, 友伴, 交往, 逢队, 朋友, 一群");
}

describe("ReaderView 词卡释义按词性分行 (#118)", () => {
  it("company 的三段 ECDICT 释义分行显示，无字面 \\n，data.pos 不重复", async () => {
    vi.stubGlobal("IntersectionObserver", FakeIntersectionObserver);
    mockedLookup.mockResolvedValue({
      ok: true,
      data: {
        word: "company",
        phonetic: "/ˈkʌmpəni/",
        pos: "n.",
        // 字面反斜杠+n（ECDICT translation 库内原样）
        meaning: "n. 公司, 友伴, 交往, 逢队, 朋友, 一群\\nvt. 陪伴\\nvi. 交往",
        meaningLang: "zh",
        inVocab: false,
        source: "ecdict",
      },
    });

    await openCompanyCard();

    // 三行释义分别可见。
    expect(screen.getByText("公司, 友伴, 交往, 逢队, 朋友, 一群")).toBeTruthy();
    expect(screen.getByText("陪伴")).toBeTruthy();
    expect(screen.getByText("交往")).toBeTruthy();

    // 无字面 \n 文本可见。
    expect(document.body.textContent).not.toContain("\\n");

    // 三个行内词性各出现一次；data.pos "n." 不再单独渲染，只出现一次。
    expect(screen.getAllByText("n.")).toHaveLength(1);
    expect(screen.getByText("vt.")).toBeTruthy();
    expect(screen.getByText("vi.")).toBeTruthy();

    // 按钮文案已改为「收进采集箱」。
    expect(screen.getByText("收进采集箱")).toBeTruthy();
  });

  it("点「收进采集箱」成功后 toast 为采集箱文案，且仍传原串释义", async () => {
    vi.stubGlobal("IntersectionObserver", FakeIntersectionObserver);
    mockedLookup.mockResolvedValue({
      ok: true,
      data: {
        word: "company",
        phonetic: "/ˈkʌmpəni/",
        pos: "n.",
        meaning: "n. 公司, 友伴, 交往, 逢队, 朋友, 一群\\nvt. 陪伴\\nvi. 交往",
        meaningLang: "zh",
        inVocab: false,
        source: "ecdict",
      },
    });
    mockedAdd.mockResolvedValue({ ok: true, data: undefined });

    await openCompanyCard();

    fireEvent.click(screen.getByText("收进采集箱"));

    // toast 在 ToastProvider 渲染的 DOM 里同步出现（3 秒后自动消失，findByText 足够快）。
    expect(await screen.findByText("已收进采集箱")).toBeTruthy();
    expect(screen.getByText("去采集箱审核后进词库")).toBeTruthy();
    // 实际写入目标未动：仍把原串释义传给 addReadingWordAction。
    expect(mockedAdd).toHaveBeenCalledWith(
      expect.objectContaining({
        word: "company",
        meaning: "n. 公司, 友伴, 交往, 逢队, 朋友, 一群\\nvt. 陪伴\\nvi. 交往",
      }),
    );
  });

  it("无释义时仍显示「（无释义）」", async () => {
    vi.stubGlobal("IntersectionObserver", FakeIntersectionObserver);
    mockedLookup.mockResolvedValue({
      ok: true,
      data: {
        word: "company",
        phonetic: "",
        pos: "",
        meaning: "",
        meaningLang: "zh",
        inVocab: false,
        source: "ecdict",
      },
    });

    render(
      <ToastProvider>
        <ReaderView initial={initial} aiEnabled={false} />
      </ToastProvider>,
    );

    fireEvent.click(screen.getByText("company"));
    expect(await screen.findByText("（无释义）")).toBeTruthy();
  });

  it("单行释义无行内词性时兜底显示 data.pos（#118 建议 3）", async () => {
    vi.stubGlobal("IntersectionObserver", FakeIntersectionObserver);
    mockedLookup.mockResolvedValue({
      ok: true,
      data: {
        word: "company",
        phonetic: "",
        pos: "n.",
        // 单行释义，无行内词性前缀（如用户词库手填释义）
        meaning: "公司，朋友",
        meaningLang: "zh",
        inVocab: false,
        source: "vocab",
      },
    });

    render(
      <ToastProvider>
        <ReaderView initial={initial} aiEnabled={false} />
      </ToastProvider>,
    );

    fireEvent.click(screen.getByText("company"));
    expect(await screen.findByText("公司，朋友")).toBeTruthy();
    // data.pos 兜底显示一次，不重复。
    expect(screen.getAllByText("n.")).toHaveLength(1);
  });
});
