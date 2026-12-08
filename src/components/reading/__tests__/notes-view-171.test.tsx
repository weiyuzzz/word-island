// @vitest-environment jsdom
/**
 * Issue #171 FE-5：笔记删除先确认（文案注明含几处复现），多处复现并行删除。
 * Issue #171 FE-6：熟悉度/类型筛选与每条笔记的熟悉度标记按钮补 aria-pressed。
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import type { ReactNode } from "react";
import { NotesView } from "../notes-view";
import { ToastProvider } from "../../ui";
import { deleteNoteAction, noteFamiliarityAction } from "@/server/actions";
import type { NotesLibrary } from "@/server/reading";

vi.mock("@/server/actions", () => ({
  deleteNoteAction: vi.fn(),
  noteFamiliarityAction: vi.fn(),
}));

vi.mock("next/link", () => ({
  default: ({ href, children }: { href: string; children: ReactNode }) => (
    <a href={href}>{children}</a>
  ),
}));

vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), back: vi.fn(), refresh: vi.fn() }),
}));

const mockedDelete = vi.mocked(deleteNoteAction);
const mockedMark = vi.mocked(noteFamiliarityAction);

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

const library: NotesLibrary = {
  groups: [
    {
      key: "g1",
      noteType: "phrase",
      ids: [11, 12],
      occurrences: [
        { quote: "break the ice", articleId: 1, articleTitle: "文章一", paragraphIndex: 0, createdAt: "2026-12-08" },
        { quote: "break the ice", articleId: 2, articleTitle: "文章二", paragraphIndex: 3, createdAt: "2026-12-07" },
      ],
      content: "打破僵局",
      tags: [],
      familiarity: "unmarked",
      aiAnalysis: null,
      latestAt: "2026-12-08",
    },
  ],
  stats: { total: 2, byType: { phrase: 2 }, byFamiliarity: { unmarked: 2 } },
};

function renderNotes() {
  return render(
    <ToastProvider>
      <NotesView initial={library} />
    </ToastProvider>,
  );
}

describe("NotesView 笔记删除确认 + 并行删除（Issue #171 FE-5）", () => {
  it("点垃圾桶先弹确认框，确认前不发删除请求", async () => {
    mockedDelete.mockResolvedValue({ ok: true } as never);
    renderNotes();
    fireEvent.click(screen.getByTitle("删除"));
    expect(mockedDelete).not.toHaveBeenCalled();
    expect(screen.getByText("删除这条笔记？")).not.toBeNull();
    // 文案注明含 2 处复现
    expect(screen.getByText(/该笔记在 2 处出现/)).not.toBeNull();
  });

  it("确认删除后两个 id 并行删除，笔记组从列表移除", async () => {
    // 延期解析的 mock：两个删除调用必须在任一回包前同时在途，否则门闩不放行
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    mockedDelete.mockImplementation(() => gate.then(() => ({ ok: true }) as never));
    renderNotes();
    fireEvent.click(screen.getByTitle("删除"));
    const dialog = screen.getByRole("dialog", { name: "删除这条笔记？" });
    await act(async () => {
      fireEvent.click(within(dialog).getByRole("button", { name: "删除" }));
    });
    // 门闩未放行时两个调用已同时发出（串行实现下第二个调用不会出现）
    await waitFor(() => expect(mockedDelete).toHaveBeenCalledTimes(2));
    expect(mockedDelete).toHaveBeenCalledWith(11);
    expect(mockedDelete).toHaveBeenCalledWith(12);
    release();
    await waitFor(() => expect(screen.queryByText("break the ice")).toBeNull());
  });

  it("确认框点取消：不发删除请求，笔记仍在", async () => {
    mockedDelete.mockResolvedValue({ ok: true } as never);
    renderNotes();
    fireEvent.click(screen.getByTitle("删除"));
    const dialog = screen.getByRole("dialog", { name: "删除这条笔记？" });
    fireEvent.click(within(dialog).getByRole("button", { name: "取消" }));
    expect(mockedDelete).not.toHaveBeenCalled();
    expect(screen.getByText("break the ice")).not.toBeNull();
  });
});

describe("NotesView 筛选与标记按钮 aria-pressed（Issue #171 FE-6）", () => {
  /** 同名按钮有两处：筛选 tab（无 title）与每条笔记的标记按钮（title="标记为…"），按 title 区分。 */
  const tabButton = (name: string) =>
    screen.getAllByRole("button", { name }).find((b) => !b.hasAttribute("title"))!;

  it("熟悉度/类型筛选：当前选中项 aria-pressed=true，其余 false；切换后跟随", () => {
    renderNotes();
    const all = tabButton("全部");
    const forgotten = tabButton("遗忘");
    expect(all.getAttribute("aria-pressed")).toBe("true");
    expect(forgotten.getAttribute("aria-pressed")).toBe("false");
    fireEvent.click(forgotten);
    expect(forgotten.getAttribute("aria-pressed")).toBe("true");
    expect(all.getAttribute("aria-pressed")).toBe("false");

    const allTypes = screen.getByRole("button", { name: "全部类型" });
    const phrase = screen.getByRole("button", { name: "词组" });
    expect(allTypes.getAttribute("aria-pressed")).toBe("true");
    expect(phrase.getAttribute("aria-pressed")).toBe("false");
    fireEvent.click(phrase);
    expect(phrase.getAttribute("aria-pressed")).toBe("true");
    expect(allTypes.getAttribute("aria-pressed")).toBe("false");
  });

  it("每条笔记的熟悉度标记按钮带 aria-pressed，标记后跟随", async () => {
    mockedMark.mockResolvedValue({ ok: true } as never);
    renderNotes();
    // 标记“一般”而非“熟悉”：熟悉组会沉底折叠导致按钮卸载，一般组仍留在列表里。
    const okBtn = screen.getByTitle("标记为一般");
    expect(okBtn.getAttribute("aria-pressed")).toBe("false");
    await act(async () => {
      fireEvent.click(okBtn);
    });
    expect(mockedMark).toHaveBeenCalledWith([11, 12], "ok");
    expect(screen.getByTitle("标记为一般").getAttribute("aria-pressed")).toBe("true");
    expect(screen.getByTitle("标记为熟悉").getAttribute("aria-pressed")).toBe("false");
  });
});
