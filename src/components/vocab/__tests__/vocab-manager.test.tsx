// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { DeckSummary, WordView } from "@/lib/types";
import { ToastProvider } from "../../ui";
import { VocabManager } from "../vocab-manager";
import { getWordsAction } from "@/server/actions";

vi.mock("next/link", () => ({
  default: ({ href, children, ...rest }: { href: string; children: React.ReactNode }) => (
    <a href={href} {...rest}>
      {children}
    </a>
  ),
}));

// 只 mock 服务端 action 模块：组件其余依赖（ui、词表数据、工具函数）走真实实现。
vi.mock("@/server/actions", () => ({
  addWordAction: vi.fn(),
  audioStatsAction: vi.fn(),
  backfillAudioAction: vi.fn(),
  checkCrossDeckDuplicatesAction: vi.fn(),
  createDeckAction: vi.fn(),
  deleteDeckAction: vi.fn(),
  deleteWordAction: vi.fn(),
  exportDeckAction: vi.fn(),
  getWordsAction: vi.fn(),
  importWordsAction: vi.fn(),
  listDecksAction: vi.fn(),
  listInboxAction: vi.fn().mockResolvedValue({ ok: true, data: { items: [], pendingCount: 0 } }),
  restoreBuiltinDeckAction: vi.fn(),
  shareDeckAction: vi.fn(),
  updateWordAction: vi.fn(),
}));

const mockedGetWords = vi.mocked(getWordsAction);

function deck(id: number, name: string): DeckSummary {
  return { id, slug: `deck-${id}`, name, description: "", kind: "builtin", color: "", total: 1, learned: 0, mastered: 0, due: 0, wrong: 0 };
}

function word(id: number, deckId: number, text: string): WordView {
  return {
    id,
    deckId,
    word: text,
    phonetic: "",
    pos: "n.",
    meaning: `${text} 的释义`,
    example: "",
    translation: "",
    difficulty: 2,
    status: "new",
    proficiency: 0,
    streak: 0,
    correctCount: 0,
    wrongCount: 0,
    nextReviewAt: null,
    lastReviewedAt: null,
    cachedExamples: [],
  };
}

describe("VocabManager 词库切换竞态（Issue #16）", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("快速切换词库时，旧请求后返回不覆盖新列表", async () => {
    // 每次 getWordsAction 调用返回一个可手动 resolve 的 deferred，
    // 模拟旧请求比新请求晚返回。
    const pending: { deckId: number | null; resolve: (v: unknown) => void }[] = [];
    mockedGetWords.mockImplementation((input: { deckId: number | null }) => {
      return new Promise((resolve) => {
        pending.push({ deckId: input.deckId, resolve });
      }) as never;
    });

    render(
      <ToastProvider>
        <VocabManager initialDecks={[deck(1, "词库A"), deck(2, "词库B")]} initialDeckId={1} initialAudioStats={{ total: 0, cached: 0 }} aiEnabled={false} />
      </ToastProvider>,
    );

    // 挂载后立即发起词库 A 的加载。
    expect(pending).toHaveLength(1);
    expect(pending[0].deckId).toBe(1);

    // 快速切换到词库 B：发起第二次加载，此时第一次尚未返回。
    await act(async () => {
      fireEvent.click(screen.getByText("词库B"));
    });
    expect(pending).toHaveLength(2);
    expect(pending[1].deckId).toBe(2);

    // 新请求先返回：列表显示词库 B 的单词。
    await act(async () => {
      pending[1].resolve({ ok: true, data: { items: [word(2, 2, "banana-new")], total: 1 } });
    });
    expect(await screen.findByText("banana-new")).not.toBeNull();

    // 旧请求后返回：必须被丢弃，不得覆盖新列表。
    await act(async () => {
      pending[0].resolve({ ok: true, data: { items: [word(1, 1, "apple-old")], total: 1 } });
    });
    await act(async () => {});
    expect(screen.queryByText("apple-old")).toBeNull();
    expect(screen.queryByText("banana-new")).not.toBeNull();
  });
});

describe("VocabManager 释义分行（Issue #160）", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("词卡列表多词性释义分行显示，无 \\n 杂字", async () => {
    const multi = { ...word(1, 1, "study"), meaning: "n. 学习；研究\\nv. 学习；研究" };
    mockedGetWords.mockResolvedValue({ ok: true, data: { items: [multi], total: 1 } });

    const { container } = render(
      <ToastProvider>
        <VocabManager initialDecks={[deck(1, "词库A")]} initialDeckId={1} initialAudioStats={{ total: 0, cached: 0 }} aiEnabled={false} />
      </ToastProvider>,
    );

    expect(await screen.findByText("study")).not.toBeNull();
    expect(container.textContent).not.toContain("\\n");
    expect(container.textContent).toContain("n.");
    expect(container.textContent).toContain("v.");
    expect(container.textContent).toContain("学习；研究");
  });
});

describe("VocabManager 状态筛选 aria-pressed（Issue #171 FE-6）", () => {
  beforeEach(() => {
    // 本文件其他 describe 不做 cleanup：先清掉前面测试残留的挂载，避免同名按钮重名。
    cleanup();
    vi.clearAllMocks();
  });

  it("状态筛选：当前选中项 aria-pressed=true，其余 false；切换后跟随；错词开关同理", async () => {
    mockedGetWords.mockResolvedValue({ ok: true, data: { items: [word(1, 1, "apple")], total: 1 } } as never);
    render(
      <ToastProvider>
        <VocabManager initialDecks={[deck(1, "词库A")]} initialDeckId={1} initialAudioStats={{ total: 0, cached: 0 }} aiEnabled={false} />
      </ToastProvider>,
    );
    await act(async () => {});
    const all = screen.getByRole("button", { name: "全部" });
    const learning = screen.getByRole("button", { name: "学习中" });
    expect(all.getAttribute("aria-pressed")).toBe("true");
    expect(learning.getAttribute("aria-pressed")).toBe("false");
    fireEvent.click(learning);
    expect(learning.getAttribute("aria-pressed")).toBe("true");
    expect(all.getAttribute("aria-pressed")).toBe("false");

    const wrongOnly = screen.getByRole("button", { name: /错词/ });
    expect(wrongOnly.getAttribute("aria-pressed")).toBe("false");
    fireEvent.click(wrongOnly);
    expect(wrongOnly.getAttribute("aria-pressed")).toBe("true");
  });
});
