// @vitest-environment jsdom
/**
 * Issue #19（P2）：阅读计时 flush 超 30 秒丢弃且无 .catch。
 * 旧逻辑：add = min(30, unsent) 后先把 unsent 置 0 再 void 发送——超过 30 秒的部分
 * 直接丢弃；发送失败（{ ok: false } 或抛错）时也无重试、无提示，秒数同样丢失。
 * 修复后：flush 分片发送（每片 ≤30 秒，成功才扣减），某片失败时 3 秒后重试一次，
 * 两次都失败则保留剩余秒数并显示同步失败提示，下次 flush 再发。
 *
 * 计时说明：组件内 1 秒 ticker 只在 document.visibilityState === "visible" 时累计，
 * flush 每 15 秒触发。测试用 fake timers 推进时间；为精确断言分片大小，在需要时把
 * visibilityState 切到 hidden，让 ticker 暂停累计（flush 本身不受 visibility 影响）。
 */
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from "vitest";
import { act, cleanup, render, screen } from "@testing-library/react";
import type { ReactNode } from "react";
import { ReaderView } from "../reader-view";
import { ToastProvider } from "../../ui";
import type { ArticleView } from "@/server/reading";
import { saveReadingProgressAction } from "@/server/actions";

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

// 结算后 summary 里有 next/link；jsdom 下用普通 <a> 代替，避免 App Router 上下文。
vi.mock("next/link", () => ({
  default: ({ href, children }: { href: string; children: ReactNode }) => (
    <a href={href}>{children}</a>
  ),
}));

vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), back: vi.fn(), refresh: vi.fn() }),
}));

const mockedSave = vi.mocked(saveReadingProgressAction) as Mock;

// jsdom 没有 IntersectionObserver，阅读器的滚动进度 effect 需要一个空实现。
class FakeIntersectionObserver {
  observe() {}
  unobserve() {}
  disconnect() {}
}

const SYNC_FAIL_TEXT = "阅读进度同步失败，将在下次保存时重试";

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

function renderReader() {
  return render(
    <ToastProvider>
      <ReaderView initial={initial} aiEnabled={false} />
    </ToastProvider>,
  );
}

function setVisible(visible: boolean) {
  Object.defineProperty(document, "visibilityState", {
    value: visible ? "visible" : "hidden",
    configurable: true,
  });
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal("IntersectionObserver", FakeIntersectionObserver);
  setVisible(true);
});

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("ReaderView 阅读计时 flush (#19)", () => {
  it("backlog 75 秒：分 3 次发出 30/30/15，累计 75 秒不丢", async () => {
    // 前几次 flush 全部失败，秒数不断累积到 75；随后恢复成功，下一次发送分片补齐。
    let fail = true;
    const sent: number[] = [];
    mockedSave.mockImplementation(async (input: { addSeconds: number }) => {
      if (fail) return { ok: false, error: "boom" };
      sent.push(input.addSeconds);
      return { ok: true, data: undefined };
    });
    renderReader();

    await act(async () => {
      await vi.advanceTimersByTimeAsync(75000);
    });
    // 15/30/45/60s 的 flush 各失败两次（首次 + 3 秒后重试），75s 的 flush 首次失败、
    // 重试定时器排在 78s；期间 unsent 从 15 累积到 75，一秒都没丢。
    expect(mockedSave).toHaveBeenCalledTimes(9);
    expect(sent).toEqual([]);
    expect(screen.getByText(SYNC_FAIL_TEXT)).toBeTruthy();

    // 恢复成功，并暂停 ticker 累计，让 78s 的重试精确发出 30/30/15。
    fail = false;
    setVisible(false);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(3000);
    });
    expect(sent).toEqual([30, 30, 15]);
    expect(sent.reduce((a, b) => a + b, 0)).toBe(75);
    expect(mockedSave.mock.calls.every((c) => (c[0] as { addSeconds: number }).addSeconds <= 30)).toBe(true);
    // 同步恢复后提示消失。
    expect(screen.queryByText(SYNC_FAIL_TEXT)).toBeNull();
  });

  it("第一次失败、重试成功：秒数不丢，不显示失败提示", async () => {
    let calls = 0;
    const sent: number[] = [];
    mockedSave.mockImplementation(async (input: { addSeconds: number }) => {
      calls += 1;
      if (calls === 1) return { ok: false, error: "boom" };
      sent.push(input.addSeconds);
      return { ok: true, data: undefined };
    });
    renderReader();

    // 15s flush：首次失败，3 秒后重试同一片成功（其间新累计的秒数由同一轮 flush 排空）；
    // 30s flush 正常发送；全程不显示失败提示。
    await act(async () => {
      await vi.advanceTimersByTimeAsync(30000);
    });
    expect(mockedSave).toHaveBeenCalledTimes(4);
    expect(mockedSave.mock.calls[0][0]).toEqual(
      expect.objectContaining({ addSeconds: (mockedSave.mock.calls[1][0] as { addSeconds: number }).addSeconds }),
    );
    expect(screen.queryByText(SYNC_FAIL_TEXT)).toBeNull();

    // 暂停累计，等 45s flush 把残留秒数也发出：成功发出的总数应等于 30 秒整，一秒不丢。
    setVisible(false);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(15000);
    });
    expect(sent.reduce((a, b) => a + b, 0)).toBe(30);
    expect(sent.every((s) => s <= 30)).toBe(true);
  });

  it("两次都失败：秒数保留，下次 flush 会把保留的秒数再发出去", async () => {
    let fail = true;
    const sent: number[] = [];
    mockedSave.mockImplementation(async (input: { addSeconds: number }) => {
      if (fail) return { ok: false, error: "boom" };
      sent.push(input.addSeconds);
      return { ok: true, data: undefined };
    });
    renderReader();

    // 15s flush 两次失败：提示出现，秒数保留；30s flush 把保留的秒数连同新累计的一起再发
    // （发送量大于 15s 那轮，证明保留的秒数没有丢）。
    await act(async () => {
      await vi.advanceTimersByTimeAsync(30000);
    });
    expect(mockedSave).toHaveBeenCalledTimes(3);
    const firstAdd = (mockedSave.mock.calls[0][0] as { addSeconds: number }).addSeconds;
    const thirdAdd = (mockedSave.mock.calls[2][0] as { addSeconds: number }).addSeconds;
    expect(thirdAdd).toBeGreaterThan(firstAdd);
    expect(mockedSave.mock.calls[2][0]).toEqual(expect.objectContaining({ deliveryId: 42 }));
    expect(screen.getByText(SYNC_FAIL_TEXT)).toBeTruthy();

    // 恢复成功：33s 的重试把保留的秒数发出，45s flush 补齐残留——成功总数等于 30 秒整，一秒不丢。
    fail = false;
    setVisible(false);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(15000);
    });
    expect(sent.reduce((a, b) => a + b, 0)).toBe(30);
    expect(sent.every((s) => s <= 30)).toBe(true);
    expect(screen.queryByText(SYNC_FAIL_TEXT)).toBeNull();
  });
});
