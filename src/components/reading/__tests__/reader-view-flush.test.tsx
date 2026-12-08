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
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import type { ReactNode } from "react";
import { ReaderView } from "../reader-view";
import { ToastProvider } from "../../ui";
import type { ArticleView } from "@/server/reading";
import { finishArticleAction, saveReadingProgressAction } from "@/server/actions";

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
const mockedFinish = vi.mocked(finishArticleAction) as Mock;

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

describe("ReaderView 完成结算与卸载上报（#169 B-11）", () => {
  it("完成结算成功后 1 秒计时器停止：clearInterval 收到 ticker 的 id，15 秒 flush 计时器继续", async () => {
    const setIntervalSpy = vi.spyOn(globalThis, "setInterval");
    const clearIntervalSpy = vi.spyOn(globalThis, "clearInterval");
    mockedSave.mockImplementation(async () => ({ ok: true, data: undefined }));
    mockedFinish.mockImplementation(async () => ({ ok: true, data: { coins: 5, xp: 10, leveledUp: false, level: 1 } }));
    renderReader();

    // ticker（1000ms）先于 flush（15000ms）创建
    const tickerIdx = setIntervalSpy.mock.calls.findIndex((c) => c[1] === 1000);
    const flushIdx = setIntervalSpy.mock.calls.findIndex((c) => c[1] === 15000);
    expect(tickerIdx).toBeGreaterThanOrEqual(0);
    expect(flushIdx).toBeGreaterThanOrEqual(0);
    const tickerId = setIntervalSpy.mock.results[tickerIdx].value;
    const flushId = setIntervalSpy.mock.results[flushIdx].value;

    // 推进 1 秒：jsdom 里滚动触底条件恒真，currentParagraph 到最后一段，按钮可用
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1000);
    });
    await act(async () => {
      fireEvent.click(screen.getByText("读完领奖"));
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(mockedFinish).toHaveBeenCalledWith(42);
    expect(clearIntervalSpy).toHaveBeenCalledWith(tickerId);
    expect(clearIntervalSpy).not.toHaveBeenCalledWith(flushId);

    // 结算后再推进 30 秒：ticker 已停，不再有新的进度上报
    const saveCalls = mockedSave.mock.calls.length;
    await act(async () => {
      await vi.advanceTimersByTimeAsync(30000);
    });
    expect(mockedSave.mock.calls.length).toBe(saveCalls);
    setIntervalSpy.mockRestore();
    clearIntervalSpy.mockRestore();
  });

  it("完成结算失败时计时器不停：下次成功结算才清", async () => {
    const clearIntervalSpy = vi.spyOn(globalThis, "clearInterval");
    mockedSave.mockImplementation(async () => ({ ok: true, data: undefined }));
    mockedFinish.mockImplementationOnce(async () => ({ ok: false, error: "还差一段" }));
    renderReader();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1000);
    });
    const callsBefore = clearIntervalSpy.mock.calls.length;
    await act(async () => {
      fireEvent.click(screen.getByText("读完领奖"));
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(mockedFinish).toHaveBeenCalledTimes(1);
    // 失败不清除计时器（清理函数只在 unmount 时跑，finish 成功前不应多清）
    expect(clearIntervalSpy.mock.calls.length).toBe(callsBefore);
    clearIntervalSpy.mockRestore();
  });

  it("卸载时用 sendBeacon 上报剩余秒数，不再走普通 fetch", async () => {
    const beacon = vi.fn((_url: string, _data?: BodyInit) => true);
    (navigator as unknown as Record<string, unknown>).sendBeacon = beacon;
    try {
      mockedSave.mockImplementation(async () => ({ ok: false, error: "boom" }));
      const { unmount } = renderReader();
      await act(async () => {
        await vi.advanceTimersByTimeAsync(20000);
      });
      expect(beacon).not.toHaveBeenCalled();
      const saveCallsBefore = mockedSave.mock.calls.length;
      expect(saveCallsBefore).toBeGreaterThan(0);

      unmount();
      expect(beacon).toHaveBeenCalledTimes(1);
      expect(beacon.mock.calls[0][0]).toBe("/api/reading-progress");
      const payload = JSON.parse(await (beacon.mock.calls[0][1] as Blob).text());
      expect(payload).toEqual(expect.objectContaining({ kind: "article", deliveryId: 42, paragraphIndex: 1, addSeconds: 20 }));
      // 卸载后不再有普通 fetch flush
      expect(mockedSave.mock.calls.length).toBe(saveCallsBefore);
    } finally {
      delete (navigator as unknown as Record<string, unknown>).sendBeacon;
    }
  });

  it("pagehide 时用 sendBeacon 上报一次，之后卸载不再重复发", async () => {
    const beacon = vi.fn((_url: string, _data?: BodyInit) => true);
    (navigator as unknown as Record<string, unknown>).sendBeacon = beacon;
    try {
      mockedSave.mockImplementation(async () => ({ ok: false, error: "boom" }));
      const { unmount } = renderReader();
      await act(async () => {
        await vi.advanceTimersByTimeAsync(20000);
      });
      window.dispatchEvent(new Event("pagehide"));
      expect(beacon).toHaveBeenCalledTimes(1);
      const payload = JSON.parse(await (beacon.mock.calls[0][1] as Blob).text());
      expect(payload).toEqual(expect.objectContaining({ kind: "article", deliveryId: 42, addSeconds: 20 }));
      unmount();
      expect(beacon).toHaveBeenCalledTimes(1);
    } finally {
      delete (navigator as unknown as Record<string, unknown>).sendBeacon;
    }
  });

  it("在途 flush 成功时 beacon 不重复发：beacon 只发未认领的秒数，服务端合计恰好等于流逝秒数（#169 B-11 复审 must-fix）", async () => {
    const beacon = vi.fn((_url: string, _data?: BodyInit) => true);
    (navigator as unknown as Record<string, unknown>).sendBeacon = beacon;
    try {
      // 15 秒那片 flush 已发出但尚未返回（在途）；此后才返回成功。
      let resolveFirst!: (v: { ok: true; data: undefined }) => void;
      const firstFlush = new Promise<{ ok: true; data: undefined }>((resolve) => {
        resolveFirst = resolve;
      });
      let calls = 0;
      mockedSave.mockImplementation(async (input: { addSeconds: number }) => {
        calls += 1;
        if (calls === 1) return firstFlush;
        return { ok: true, data: undefined };
      });
      const { unmount } = renderReader();
      await act(async () => {
        await vi.advanceTimersByTimeAsync(20000);
      });
      // 15s flush 已发出（在途未返回）。注意边界：15s 时刻的 ticker 与 flush
      // 计时器同刻到期，flush 先跑时首片为 14 秒（第 15 秒随后才累计），
      // 因此不断言首片固定 15 秒，而以首片实测值为准推导剩余秒数。
      expect(mockedSave).toHaveBeenCalledTimes(1);
      const firstAdd = (mockedSave.mock.calls[0][0] as { addSeconds: number }).addSeconds;
      expect(firstAdd).toBeGreaterThan(0);
      expect(firstAdd).toBeLessThanOrEqual(15);

      window.dispatchEvent(new Event("pagehide"));
      expect(beacon).toHaveBeenCalledTimes(1);
      const payload = JSON.parse(await (beacon.mock.calls[0][1] as Blob).text());
      // 旧逻辑：beacon 会把在途的首片也重发一次（addSeconds 20），服务端累计 20 + 首片。
      // 修复后：beacon 只发未认领的剩余秒数（20 − 首片）。
      expect(payload).toEqual(expect.objectContaining({ kind: "article", deliveryId: 42, addSeconds: 20 - firstAdd }));

      // 放行在途 flush：成功后不重复发送、不重复扣减。
      await act(async () => {
        resolveFirst({ ok: true, data: undefined });
        await vi.advanceTimersByTimeAsync(0);
      });
      expect(mockedSave).toHaveBeenCalledTimes(1);
      // 服务端合计：action 首片 + beacon 剩余 = 20 秒，恰好等于流逝秒数。
      expect(firstAdd + (payload.addSeconds as number)).toBe(20);
      expect(screen.queryByText(SYNC_FAIL_TEXT)).toBeNull();

      unmount();
      expect(beacon).toHaveBeenCalledTimes(1);
    } finally {
      delete (navigator as unknown as Record<string, unknown>).sendBeacon;
    }
  });

  it("flush 两次失败后认领的秒数归还：卸载 beacon 仍能发出全部秒数，不丢秒（#169 B-11 复审 must-fix 回归锁）", async () => {
    const beacon = vi.fn((_url: string, _data?: BodyInit) => true);
    (navigator as unknown as Record<string, unknown>).sendBeacon = beacon;
    try {
      mockedSave.mockImplementation(async () => ({ ok: false, error: "boom" }));
      const { unmount } = renderReader();
      await act(async () => {
        await vi.advanceTimersByTimeAsync(18000);
      });
      // 15s flush 首次失败、18s 重试失败：认领的 15 秒已归还，unsent 为 18 秒。
      expect(mockedSave).toHaveBeenCalledTimes(2);
      expect(screen.getByText(SYNC_FAIL_TEXT)).toBeTruthy();

      window.dispatchEvent(new Event("pagehide"));
      expect(beacon).toHaveBeenCalledTimes(1);
      const payload = JSON.parse(await (beacon.mock.calls[0][1] as Blob).text());
      expect(payload).toEqual(expect.objectContaining({ kind: "article", deliveryId: 42, addSeconds: 18 }));
      unmount();
      expect(beacon).toHaveBeenCalledTimes(1);
    } finally {
      delete (navigator as unknown as Record<string, unknown>).sendBeacon;
    }
  });
});
