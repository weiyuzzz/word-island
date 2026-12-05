// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ToastProvider } from "../../ui";
import { ImportDialog } from "../import-dialog";
import { matchPastedWordsAction } from "@/server/actions";

// 只 mock 服务端 action 模块：组件其余依赖（ui、解析、工具函数）走真实实现。
vi.mock("@/server/actions", () => ({
  checkCrossDeckDuplicatesAction: vi.fn(),
  importWordsAction: vi.fn(),
  matchPastedWordsAction: vi.fn(),
}));

const mockedMatch = vi.mocked(matchPastedWordsAction);

/** 粘贴 textarea 的 placeholder（Issue #107 要求不动，测试顺带锁定它）。 */
const PASTE_PLACEHOLDER =
  "每行一个单词，粘贴后点「下一步」自动匹配释义：\nserendipity\nresilient\nflibbertigibbet";
/** 下方说明行文案（Issue #107 要求一字不动）。 */
const HINT_TEXT =
  "只支持英文字母、连字符与撇号；超 500 词自动截断并提示；已匹配的词性、音标、中文释义、例句会自动填好。";

function renderDialog() {
  render(
    <ToastProvider>
      <ImportDialog open onClose={() => {}} decks={[]} defaultDeckId={null} onDone={() => {}} />
    </ToastProvider>,
  );
  // placeholder 含换行，Testing Library 会把节点文本的空白归一化，
  // 故用正则定位；原值用 placeholder 属性逐字断言。
  return screen.getByPlaceholderText(/每行一个单词，粘贴后点「下一步」自动匹配释义/) as HTMLTextAreaElement;
}

describe("ImportDialog 导入弹窗修复（Issue #107）", () => {
  afterEach(() => {
    cleanup();
  });

  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("标签行空时显示简化文案，不带“· 释义自动匹配”后缀", () => {
    const paste = renderDialog();
    expect(screen.getByText("每行一词，单次导入上限 500 词")).not.toBeNull();
    expect(screen.queryByText(/释义自动匹配/)).toBeNull();
    // 下方说明行与粘贴 placeholder 一字不动
    expect(screen.getByText(HINT_TEXT)).not.toBeNull();
    expect(paste.placeholder).toBe(PASTE_PLACEHOLDER);
  });

  it("标签行有输入时显示“已输入 N 行”，不带后缀", () => {
    const paste = renderDialog();
    fireEvent.change(paste, { target: { value: "serendipity\nresilient\n" } });
    expect(screen.getByText("已输入 2 行")).not.toBeNull();
    expect(screen.queryByText(/释义自动匹配/)).toBeNull();
    expect(screen.getByText(HINT_TEXT)).not.toBeNull();
  });

  it("“下一步”按钮含不换行样式 whitespace-nowrap + shrink-0", () => {
    renderDialog();
    const btn = screen.getByRole("button", { name: /下一步/ });
    expect(btn.className).toContain("whitespace-nowrap");
    expect(btn.className).toContain("shrink-0");
  });

  it("复核页音标框宽、词性框窄：class 无 w-full 冲突，音标 placeholder 可见", async () => {
    mockedMatch.mockResolvedValue({
      ok: true,
      data: {
        matched: [
          {
            word: "serendipity",
            phonetic: "",
            pos: "n.",
            meaning: "意外发现美好事物的运气",
            example: "",
            translation: "",
            difficulty: 2,
            source: "builtin",
          },
        ],
        unmatched: [],
        duplicates: [],
        errors: [],
        truncated: 0,
        duplicatesInBatch: 0,
        validCount: 1,
      },
    } as never);

    const paste = renderDialog();
    // 新建词库目标下需先填词库名，下一步才会放行
    fireEvent.change(screen.getByPlaceholderText("新词库名称，如：我的生词本"), { target: { value: "测试词库" } });
    fireEvent.change(paste, { target: { value: "serendipity" } });
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: /下一步/ }));
    });

    const phonetic = (await screen.findByPlaceholderText("音标")) as HTMLInputElement;
    const pos = screen.getByPlaceholderText("词性") as HTMLInputElement;
    // 音标框：flex-1 占满剩余宽度、可缩到 0（不被内容撑开），且不再被 w-full 干扰
    expect(phonetic.className).toContain("flex-1");
    expect(phonetic.className).toContain("min-w-0");
    expect(phonetic.className.split(/\s+/)).not.toContain("w-full");
    // 词性框：w-20 窄框生效且不被挤压，同样不再含 w-full
    expect(pos.className.split(/\s+/)).toContain("w-20");
    expect(pos.className).toContain("shrink-0");
    expect(pos.className.split(/\s+/)).not.toContain("w-full");
  });
});
