// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from "vitest";
import type { ImportResult } from "@/lib/types";
import { ToastProvider } from "../../ui";
import { InboxView } from "../inbox-view";

// 只 mock 服务端 action 模块：组件其余依赖（ui、解析、工具函数）走真实实现。
vi.mock("@/server/actions", () => ({
  addInboxWordsAction: vi.fn(),
  checkCrossDeckDuplicatesAction: vi.fn(),
  generateExamplesAction: vi.fn(),
  ignoreInboxWordsAction: vi.fn(),
  importWordsAction: vi.fn(),
  listInboxAction: vi.fn(),
  markInboxImportedAction: vi.fn(),
  matchPastedWordsAction: vi.fn(),
  updateInboxWordAction: vi.fn(),
}));

import {
  importWordsAction,
  listInboxAction,
  markInboxImportedAction,
  matchPastedWordsAction,
} from "@/server/actions";

const mockedList = vi.mocked(listInboxAction);
const mockedMark = vi.mocked(markInboxImportedAction);
const mockedMatch = vi.mocked(matchPastedWordsAction);
const mockedImport = vi.mocked(importWordsAction);

const DECKS = [
  { id: 1, slug: null, name: "测试词库", description: "", kind: "custom", color: "leaf", total: 0, learned: 0, mastered: 0, due: 0, wrong: 0 },
] as const;

interface FakeRow {
  id: number;
  word: string;
  source: string;
  capturedAt: string;
  createdAt: string;
}

function row(id: number, word: string): FakeRow {
  return { id, word, source: "网页", capturedAt: new Date().toISOString(), createdAt: new Date().toISOString() };
}

/**
 * M1 回归（Issue #115）：采集箱批量导入后，未填释义被跳过的待补充词
 * 绝不能被标记 imported——否则词既没进词库，又从采集箱消失（静默丢失）。
 * 链路：InboxView 全选 3 词 → ImportDialog 自动匹配（2 已匹配 + 1 待补充）
 * → 待补充不填释义点「确认导入」→ 只标记 2 个已导入词。
 */
describe("InboxView 批量导入标记（Issue #115 M1）", () => {
  let inbox: FakeRow[];
  let onImported: Mock<(result: ImportResult) => void>;

  beforeEach(() => {
    vi.clearAllMocks();
    inbox = [row(1, "serendipity"), row(2, "resilient"), row(3, "flibbertigibbet")];
    onImported = vi.fn();
    // 列表 mock 跟随可变的 fake 采集箱：mark 掉的行从后续刷新里消失
    mockedList.mockImplementation(async () => ({
      ok: true,
      data: { items: [...inbox], pendingCount: inbox.length },
    }) as never);
    mockedMark.mockImplementation(async (ids: number[]) => {
      inbox = inbox.filter((r) => !ids.includes(r.id));
      return { ok: true, data: { count: ids.length } } as never;
    });
    mockedMatch.mockResolvedValue({
      ok: true,
      data: {
        matched: [
          { word: "serendipity", phonetic: "", pos: "n.", meaning: "意外发现美好事物的运气", example: "", translation: "", difficulty: 2, source: "builtin" },
          { word: "resilient", phonetic: "", pos: "adj.", meaning: "有韧性的；能快速恢复的", example: "", translation: "", difficulty: 2, source: "ecdict" },
        ],
        unmatched: ["flibbertigibbet"],
        duplicates: [],
        crossDeckDuplicates: [],
        errors: [],
        truncated: 0,
        duplicatesInBatch: 0,
        validCount: 3,
      },
    } as never);
  });

  afterEach(() => {
    cleanup();
  });

  /** 渲染采集箱，等 3 个词出现，全选并打开导入弹窗，等复核页出现 */
  async function openReview() {
    render(
      <ToastProvider>
        <InboxView decks={[...DECKS]} defaultDeckId={1} aiEnabled={false} onImported={onImported} onCountChange={() => {}} />
      </ToastProvider>,
    );
    await screen.findByText("serendipity");
    await screen.findByText("flibbertigibbet");
    fireEvent.click(screen.getByRole("button", { name: "全选" }));
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: /导入选中/ }));
    });
    // 自动匹配跑完进复核页：待补充卡出现
    await screen.findByPlaceholderText("中文意思 *");
  }

  it("未填释义的待补充词不导入也不标记：仍在 pending，已导入词被标记", async () => {
    mockedImport.mockResolvedValue({
      ok: true,
      data: {
        deckId: 1, deckName: "测试词库", imported: 2, duplicates: 0, duplicatesInFile: 0, crossDeckDuplicates: 0, errors: [],
        importedWords: ["serendipity", "resilient"], alreadyInVocabWords: [],
      },
    } as never);
    await openReview();

    // 待补充行不填释义，直接确认导入；导入请求里只有 2 个已匹配词
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: /确认导入/ }));
    });
    const payload = mockedImport.mock.calls[0]![0] as { text: string; format: string };
    const items = JSON.parse(payload.text) as { word: string }[];
    expect(items.map((i) => i.word).sort()).toEqual(["resilient", "serendipity"]);

    // 只标记 2 个已导入词的 id，未填词的 id 不在其中
    await waitFor(() => expect(mockedMark).toHaveBeenCalledTimes(1));
    expect(mockedMark.mock.calls[0]![0]).toEqual([1, 2]);
    expect(onImported).toHaveBeenCalledTimes(1);

    // 刷新后：未填词仍在采集箱列表里，已导入词已消失
    await waitFor(() => expect(screen.queryByText("serendipity")).toBeNull());
    expect(screen.getByText("flibbertigibbet")).not.toBeNull();
  });

  it("已在词库的词（alreadyInVocabWords）同样标记 imported", async () => {
    // resilient 本次被当作目标词库重复而跳过（duplicates: 1）：词已在词库，
    // 采集箱这行的使命已完成，应随已导入词一起标记
    mockedImport.mockResolvedValue({
      ok: true,
      data: {
        deckId: 1, deckName: "测试词库", imported: 1, duplicates: 1, duplicatesInFile: 0, crossDeckDuplicates: 0, errors: [],
        importedWords: ["serendipity"], alreadyInVocabWords: ["resilient"],
      },
    } as never);
    await openReview();

    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: /确认导入/ }));
    });
    await waitFor(() => expect(mockedMark).toHaveBeenCalledTimes(1));
    expect(mockedMark.mock.calls[0]![0]).toEqual([1, 2]);

    await waitFor(() => expect(screen.queryByText("serendipity")).toBeNull());
    expect(screen.getByText("flibbertigibbet")).not.toBeNull();
  });
});
