// @vitest-environment jsdom
/**
 * Issue #127：书架「导入我的书」批量导入表单。
 * 客户端守卫：一次最多 3 本、只收 .txt/.epub、单本 ≤50MB；
 * 提交走 POST /api/books/import（FormData：file + meta），逐本结果渲染，
 * 成功的从待导入里去掉，失败的留着重试。
 */
import { afterEach, describe, expect, it, vi, type Mock } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import type { ReactNode } from "react";
import { BookshelfView } from "../bookshelf-view";
import { ToastProvider } from "../../ui";
import { createBookAction } from "@/server/actions";

vi.mock("@/server/actions", () => ({
  createBookAction: vi.fn(),
  deleteBookAction: vi.fn(),
  importUserArticleFileAction: vi.fn(),
  importUserArticleTextAction: vi.fn(),
  importUserArticleUrlAction: vi.fn(),
}));

vi.mock("next/link", () => ({
  default: ({ href, children }: { href: string; children: ReactNode }) => <a href={href}>{children}</a>,
}));

vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), back: vi.fn(), refresh: vi.fn() }),
}));

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

function renderView() {
  return render(
    <ToastProvider>
      <BookshelfView initial={[]} imported={[]} />
    </ToastProvider>,
  );
}

function openForm(container: HTMLElement) {
  fireEvent.click(screen.getByRole("button", { name: "导入我的书" }));
  const input = container.querySelector('input[accept=".txt,.epub"]') as HTMLInputElement;
  expect(input).not.toBeNull();
  return input;
}

function txtFile(name: string, content = "第 1 章\n\nSome text here."): File {
  return new File([content], name, { type: "text/plain" });
}

/** 只改 size，不真分配大内存：组件只读 file.size 做客户端守卫 */
function oversizeFile(name: string): File {
  const f = new File(["x"], name, { type: "text/plain" });
  Object.defineProperty(f, "size", { value: 51 * 1024 * 1024 });
  return f;
}

describe("Issue #127：书架批量导入表单", () => {
  it("选 4 本：报错并只保留前 3 本", async () => {
    const { container } = renderView();
    const input = openForm(container);
    fireEvent.change(input, { target: { files: [txtFile("a.txt"), txtFile("b.txt"), txtFile("c.txt"), txtFile("d.txt")] } });
    expect(await screen.findByText("一次最多导入 3 本书")).not.toBeNull();
    expect(screen.getByDisplayValue("a")).not.toBeNull();
    expect(screen.getByDisplayValue("b")).not.toBeNull();
    expect(screen.getByDisplayValue("c")).not.toBeNull();
    expect(screen.queryByDisplayValue("d")).toBeNull();
    expect(screen.getByRole("button", { name: "导入 3 本" })).not.toBeNull();
  });

  it("选 .pdf / 超大文件：报错且不加入待导入", async () => {
    const { container } = renderView();
    const input = openForm(container);
    fireEvent.change(input, { target: { files: [new File(["x"], "notes.pdf"), oversizeFile("huge.txt")] } });
    expect(await screen.findByText("只支持 .txt / .epub 文件")).not.toBeNull();
    expect(await screen.findByText("文件过大（单本最多 50MB）")).not.toBeNull();
    expect(screen.queryByRole("button", { name: /导入 \d+ 本/ })).toBeNull();
  });

  it("提交 2 本：fetch 带 file + meta，成功结果渲染、成功行移除", async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({
        ok: true,
        results: [
          { filename: "a.txt", ok: true, bookId: 11, title: "A Book", chapterCount: 2 },
          { filename: "b.txt", ok: true, bookId: 12, title: "B Book", chapterCount: 1 },
        ],
      }),
    });
    vi.stubGlobal("fetch", fetchMock);
    const { container } = renderView();
    const input = openForm(container);
    fireEvent.change(input, { target: { files: [txtFile("a.txt"), txtFile("b.txt")] } });
    fireEvent.click(screen.getByRole("button", { name: "导入 2 本" }));
    expect(await screen.findByText("已上架 2 本")).not.toBeNull();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0] as [string, { method: string; body: FormData }];
    expect(url).toBe("/api/books/import");
    expect(init.method).toBe("POST");
    expect(init.body.getAll("file")).toHaveLength(2);
    expect(JSON.parse(init.body.get("meta") as string)).toEqual([{ title: "a" }, { title: "b" }]);
    expect(screen.getByText(/「A Book」已上架，共 2 章/)).not.toBeNull();
    const readLinks = screen.getAllByRole("link", { name: "去读" });
    expect(readLinks).toHaveLength(2);
    expect(readLinks[0].getAttribute("href")).toBe("/books/11");
    expect(readLinks[1].getAttribute("href")).toBe("/books/12");
    // 成功的两行已从待导入里去掉（标题输入框消失）
    expect(screen.queryByDisplayValue("a")).toBeNull();
    expect(screen.queryByDisplayValue("b")).toBeNull();
  });

  it("逐本失败：失败行留着重试，错误原因展示", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue({
        ok: true,
        json: async () => ({
          ok: true,
          results: [
            { filename: "a.txt", ok: true, bookId: 11, title: "A Book", chapterCount: 2 },
            { filename: "bad.epub", ok: false, error: "不是有效的 EPUB 文件" },
          ],
        }),
      }),
    );
    const { container } = renderView();
    const input = openForm(container);
    fireEvent.change(input, { target: { files: [txtFile("a.txt"), new File(["hello"], "bad.epub")] } });
    fireEvent.click(screen.getByRole("button", { name: "导入 2 本" }));
    expect(await screen.findByText("已上架 1 本")).not.toBeNull();
    expect(screen.getByText(/「bad\.epub」导入失败：不是有效的 EPUB 文件/)).not.toBeNull();
    // 失败的 bad.epub 还在待导入里（标题输入框还在），成功的 a 已去掉
    expect(screen.getByDisplayValue("bad")).not.toBeNull();
    expect(screen.queryByDisplayValue("a")).toBeNull();
  });

  it("粘贴 TXT 仍走 createBookAction（单本旧路径）", async () => {
    const mockedCreate = vi.mocked(createBookAction) as Mock;
    mockedCreate.mockResolvedValue({ ok: true, data: { bookId: 21, chapterCount: 2 } });
    const { container } = renderView();
    openForm(container);
    fireEvent.change(screen.getByPlaceholderText("书名（必填）"), { target: { value: "Pasted Book" } });
    fireEvent.change(screen.getByPlaceholderText(/粘贴 TXT 全文/), { target: { value: "第 1 章\n\nSome text." } });
    fireEvent.click(screen.getByRole("button", { name: "上架" }));
    expect(await screen.findByText("已上架，共 2 章")).not.toBeNull();
    expect(mockedCreate).toHaveBeenCalledWith({ title: "Pasted Book", author: undefined, format: "txt", content: "第 1 章\n\nSome text." });
  });
});
