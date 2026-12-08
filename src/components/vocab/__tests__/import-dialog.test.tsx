// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ToastProvider } from "../../ui";
import { ImportDialog } from "../import-dialog";
import { matchPastedWordsAction, importWordsAction, parseApkgAction, checkCrossDeckDuplicatesAction } from "@/server/actions";

// 只 mock 服务端 action 模块：组件其余依赖（ui、解析、工具函数）走真实实现。
vi.mock("@/server/actions", () => ({
  checkCrossDeckDuplicatesAction: vi.fn(),
  importWordsAction: vi.fn(),
  matchPastedWordsAction: vi.fn(),
  parseApkgAction: vi.fn(),
}));

const mockedMatch = vi.mocked(matchPastedWordsAction);
const mockedImport = vi.mocked(importWordsAction);
const mockedParseApkg = vi.mocked(parseApkgAction);
const mockedCross = vi.mocked(checkCrossDeckDuplicatesAction);

/** 粘贴 textarea 的 placeholder（Issue #107 要求不动，测试顺带锁定它）。 */
const PASTE_PLACEHOLDER =
  "每行一个单词，粘贴后点「下一步」自动匹配释义：\nserendipity\nresilient\nflibbertigibbet";
/** 下方说明行文案（Issue #107 要求一字不动）。 */
const HINT_TEXT =
  "只支持英文字母、连字符与撇号；超 500 词自动截断并提示；已匹配的词性、音标、中文释义、例句会自动填好。";

function renderDialog() {
  render(
    <ToastProvider>
      <ImportDialog open onClose={() => {}} decks={[]} defaultDeckId={null} aiEnabled={false} onDone={() => {}} />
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
    // Issue #112 已取代本用例的旧方案（音标输入框整个删掉，释义按词性分行）：
    // 旧断言移到下方 #112 用例组，这里只保留“下一步进入复核页”的基本链路。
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
        crossDeckDuplicates: [],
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

    expect(await screen.findByText("serendipity")).not.toBeNull();
    expect(screen.getByPlaceholderText("中文释义")).not.toBeNull();
  });
});

describe("ImportDialog 释义按词性分行、去掉音标（Issue #112）", () => {
  afterEach(() => {
    cleanup();
  });

  beforeEach(() => {
    vi.clearAllMocks();
  });

  /** 填词库名 + 粘贴一个词，进入复核页 */
  async function goReview(matchData: unknown) {
    mockedMatch.mockResolvedValue({ ok: true, data: matchData } as never);
    const paste = renderDialog();
    fireEvent.change(screen.getByPlaceholderText("新词库名称，如：我的生词本"), { target: { value: "测试词库" } });
    fireEvent.change(paste, { target: { value: "study" } });
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: /下一步/ }));
    });
    return paste;
  }

  const studyMatched = {
    word: "study",
    phonetic: "/ˈstʌdi/",
    pos: "n/v",
    // 字面 \n（反斜杠 + n）分隔两段词性
    meaning: "n. 学习；研究\\nv. 学习；研究",
    example: "",
    translation: "",
    difficulty: 2,
    source: "ecdict",
  };

  it("多词性释义分行：每行词性小框 + 中文意思输入框，词性框内容包裹不溢出", async () => {
    await goReview({
      matched: [studyMatched],
      unmatched: [],
      duplicates: [],
      crossDeckDuplicates: [],
      errors: [],
      truncated: 0,
      duplicatesInBatch: 0,
      validCount: 1,
    });

    const posInputs = screen.getAllByPlaceholderText("词性") as HTMLInputElement[];
    expect(posInputs.map((i) => i.value)).toEqual(["n.", "v."]);
    for (const input of posInputs) {
      expect(input.className).toContain("whitespace-nowrap");
      expect(input.className).toContain("shrink-0");
      expect(input.className.split(/\s+/)).not.toContain("w-full");
    }
    const meaningInputs = screen.getAllByPlaceholderText("中文释义") as HTMLInputElement[];
    expect(meaningInputs.map((i) => i.value)).toEqual(["学习；研究", "学习；研究"]);
    // 例句行在最后，placeholder 不变
    expect(screen.getByPlaceholderText("英文例句（可选）")).not.toBeNull();
  });

  it("已匹配卡与待补充卡都没有音标字段", async () => {
    await goReview({
      matched: [studyMatched],
      unmatched: ["zzzqqqx"],
      duplicates: [],
      crossDeckDuplicates: [],
      errors: [],
      truncated: 0,
      duplicatesInBatch: 0,
      validCount: 2,
    });
    expect(screen.queryByPlaceholderText("音标")).toBeNull();
    expect(screen.queryByLabelText(/音标/)).toBeNull();
    // 待补充卡仍是中文意思 + 英文例句两输入
    expect(screen.getByPlaceholderText("中文意思 *")).not.toBeNull();
    expect(screen.getAllByPlaceholderText("英文例句（可选）")).toHaveLength(2);
  });

  it("无词性标记降级：整段作中文意思，显示一个空词性输入框（Issue #168 D-10）", async () => {
    await goReview({
      matched: [{ ...studyMatched, word: "accommodate", phonetic: "/əˈkɒmədeɪt/", pos: "v.", meaning: "容纳；为…提供住宿；适应", source: "builtin" }],
      unmatched: [],
      duplicates: [],
      crossDeckDuplicates: [],
      errors: [],
      truncated: 0,
      duplicatesInBatch: 0,
      validCount: 1,
    });
    // D-10 改动：无词性段也显示空词性输入框（旧行为是不显示词性框），
    // 空值确认时忽略，可直接在框里补词性
    const posInputs = screen.getAllByPlaceholderText("词性") as HTMLInputElement[];
    expect(posInputs).toHaveLength(1);
    expect(posInputs[0]!.value).toBe("");
    const meaning = screen.getByPlaceholderText("中文释义") as HTMLInputElement;
    expect(meaning.value).toBe("容纳；为…提供住宿；适应");
  });

  it("逐行编辑 + 确认导入：各段按字面 \\n 拼回，行级 pos 取首段词性，音标随导入写入", async () => {
    mockedImport.mockResolvedValue({
      ok: true,
      data: { deckId: 1, deckName: "测试词库", imported: 1, duplicates: 0, duplicatesInFile: 0, crossDeckDuplicates: 0, errors: [] },
    } as never);
    await goReview({
      matched: [studyMatched],
      unmatched: [],
      duplicates: [],
      crossDeckDuplicates: [],
      errors: [],
      truncated: 0,
      duplicatesInBatch: 0,
      validCount: 1,
    });

    const meaningInputs = screen.getAllByPlaceholderText("中文释义") as HTMLInputElement[];
    fireEvent.change(meaningInputs[1]!, { target: { value: "学习；研究（改）" } });
    // 第一行未动，第二行已改
    expect((screen.getAllByPlaceholderText("中文释义") as HTMLInputElement[]).map((i) => i.value)).toEqual(["学习；研究", "学习；研究（改）"]);

    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: /确认导入/ }));
    });
    expect(mockedImport).toHaveBeenCalledTimes(1);
    const payload = mockedImport.mock.calls[0]![0] as { text: string; format: string };
    expect(payload.format).toBe("json");
    const items = JSON.parse(payload.text) as { word: string; phonetic: string; pos: string; meaning: string }[];
    expect(items).toHaveLength(1);
    // 字面 \n 连接；行级 pos 取首段 "n."（不是来源 pos "n/v"）；音标仍写入
    expect(items[0]!.meaning).toBe("n. 学习；研究\\nv. 学习；研究（改）");
    expect(items[0]!.pos).toBe("n.");
    expect(items[0]!.phonetic).toBe("/ˈstʌdi/");
  });

  it("词性逐字改写不丢框：n. → v → v.，中间态词性框仍在且确认导入不污染释义", async () => {
    mockedImport.mockResolvedValue({
      ok: true,
      data: { deckId: 1, deckName: "测试词库", imported: 1, duplicates: 0, duplicatesInFile: 0, crossDeckDuplicates: 0, errors: [] },
    } as never);
    await goReview({
      matched: [studyMatched],
      unmatched: [],
      duplicates: [],
      crossDeckDuplicates: [],
      errors: [],
      truncated: 0,
      duplicatesInBatch: 0,
      validCount: 1,
    });

    // 第一步：全选第一行词性 n. 后只敲 v（还没敲 .）——中间态无法重解析，
    // 旧实现会在此丢掉词性框、把 v 并入中文意思。
    fireEvent.change(screen.getAllByPlaceholderText("词性")[0]!, { target: { value: "v" } });
    expect((screen.getAllByPlaceholderText("词性") as HTMLInputElement[]).map((i) => i.value)).toEqual(["v", "v."]);
    expect((screen.getAllByPlaceholderText("中文释义") as HTMLInputElement[]).map((i) => i.value)).toEqual(["学习；研究", "学习；研究"]);

    // 第二步：补上 .，词性框仍在且值正确
    fireEvent.change(screen.getAllByPlaceholderText("词性")[0]!, { target: { value: "v." } });
    expect((screen.getAllByPlaceholderText("词性") as HTMLInputElement[]).map((i) => i.value)).toEqual(["v.", "v."]);

    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: /确认导入/ }));
    });
    expect(mockedImport).toHaveBeenCalledTimes(1);
    const payload = mockedImport.mock.calls[0]![0] as { text: string; format: string };
    const items = JSON.parse(payload.text) as { word: string; pos: string; meaning: string }[];
    expect(items).toHaveLength(1);
    // 释义不被污染：没有 "v 学习；研究" 这种半截词性混入中文意思
    expect(items[0]!.meaning).toBe("v. 学习；研究\\nv. 学习；研究");
    expect(items[0]!.pos).toBe("v.");
  });

  it("词性只改成 v（无点号）就确认导入：存库前自动补点（Issue #168 D-9）", async () => {
    mockedImport.mockResolvedValue({
      ok: true,
      data: { deckId: 1, deckName: "测试词库", imported: 1, duplicates: 0, duplicatesInFile: 0, crossDeckDuplicates: 0, errors: [] },
    } as never);
    await goReview({
      matched: [studyMatched],
      unmatched: [],
      duplicates: [],
      crossDeckDuplicates: [],
      errors: [],
      truncated: 0,
      duplicatesInBatch: 0,
      validCount: 1,
    });

    // 第一行词性改成无点号的 v 就点确认（不补 .）
    fireEvent.change(screen.getAllByPlaceholderText("词性")[0]!, { target: { value: "v" } });

    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: /确认导入/ }));
    });
    expect(mockedImport).toHaveBeenCalledTimes(1);
    const payload = mockedImport.mock.calls[0]![0] as { text: string; format: string };
    const items = JSON.parse(payload.text) as { word: string; pos: string; meaning: string }[];
    expect(items).toHaveLength(1);
    // 旧行为：meaning 是 "v 学习；研究\nv. 学习；研究"，行级 pos 是 "v"，
    // 下次解析首段无法识别词性，v 会作为正文显示
    expect(items[0]!.meaning).toBe("v. 学习；研究\\nv. 学习；研究");
    expect(items[0]!.pos).toBe("v.");
  });

  it("无词性段补词性：空词性框填 v，确认导入后行级 pos 与释义都带点（Issue #168 D-10）", async () => {
    mockedImport.mockResolvedValue({
      ok: true,
      data: { deckId: 1, deckName: "测试词库", imported: 1, duplicates: 0, duplicatesInFile: 0, crossDeckDuplicates: 0, errors: [] },
    } as never);
    await goReview({
      matched: [{ ...studyMatched, word: "accommodate", phonetic: "/əˈkɒmədeɪt/", pos: "v.", meaning: "容纳；为…提供住宿；适应", source: "builtin" }],
      unmatched: [],
      duplicates: [],
      crossDeckDuplicates: [],
      errors: [],
      truncated: 0,
      duplicatesInBatch: 0,
      validCount: 1,
    });

    // 无词性段的空词性框填 v（D-9 归一化在确认时补点）
    const posInput = screen.getByPlaceholderText("词性") as HTMLInputElement;
    expect(posInput.value).toBe("");
    fireEvent.change(posInput, { target: { value: "v" } });
    expect(posInput.value).toBe("v");

    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: /确认导入/ }));
    });
    expect(mockedImport).toHaveBeenCalledTimes(1);
    const payload = mockedImport.mock.calls[0]![0] as { text: string; format: string };
    const items = JSON.parse(payload.text) as { word: string; pos: string; meaning: string }[];
    expect(items).toHaveLength(1);
    expect(items[0]!.meaning).toBe("v. 容纳；为…提供住宿；适应");
    expect(items[0]!.pos).toBe("v.");
  });

  it("无词性段留空确认导入：空词性被忽略，释义不被污染（Issue #168 D-10）", async () => {
    mockedImport.mockResolvedValue({
      ok: true,
      data: { deckId: 1, deckName: "测试词库", imported: 1, duplicates: 0, duplicatesInFile: 0, crossDeckDuplicates: 0, errors: [] },
    } as never);
    await goReview({
      matched: [{ ...studyMatched, word: "accommodate", phonetic: "/əˈkɒmədeɪt/", pos: "v.", meaning: "容纳；为…提供住宿；适应", source: "builtin" }],
      unmatched: [],
      duplicates: [],
      crossDeckDuplicates: [],
      errors: [],
      truncated: 0,
      duplicatesInBatch: 0,
      validCount: 1,
    });

    // 空词性框不填，直接确认：行级 pos 回落到来源 pos，释义原样
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: /确认导入/ }));
    });
    const payload = mockedImport.mock.calls[0]![0] as { text: string; format: string };
    const items = JSON.parse(payload.text) as { word: string; pos: string; meaning: string }[];
    expect(items[0]!.meaning).toBe("容纳；为…提供住宿；适应");
    expect(items[0]!.pos).toBe("v.");
  });

  it("清空某段意思后行仍在：无词性段清空可重新输入，不丢行", async () => {
    mockedImport.mockResolvedValue({
      ok: true,
      data: { deckId: 1, deckName: "测试词库", imported: 1, duplicates: 0, duplicatesInFile: 0, crossDeckDuplicates: 0, errors: [] },
    } as never);
    // 第二段无词性：旧实现清空意思后 joinMeaning 会 filter 掉空串，
    // 重解析只剩 1 行，该行永久丢失。
    await goReview({
      matched: [{ ...studyMatched, meaning: "n. 学习；研究\\n自学；钻研" }],
      unmatched: [],
      duplicates: [],
      crossDeckDuplicates: [],
      errors: [],
      truncated: 0,
      duplicatesInBatch: 0,
      validCount: 1,
    });

    expect(screen.getAllByPlaceholderText("词性")).toHaveLength(2);
    expect((screen.getAllByPlaceholderText("中文释义") as HTMLInputElement[]).map((i) => i.value)).toEqual(["学习；研究", "自学；钻研"]);

    // 清空第二段意思：行仍在（2 行），第一行与词性框不受影响
    fireEvent.change(screen.getAllByPlaceholderText("中文释义")[1]!, { target: { value: "" } });
    expect(screen.getAllByPlaceholderText("中文释义")).toHaveLength(2);
    expect((screen.getAllByPlaceholderText("中文释义") as HTMLInputElement[]).map((i) => i.value)).toEqual(["学习；研究", ""]);
    expect(screen.getAllByPlaceholderText("词性")).toHaveLength(2);

    // 可重新输入
    fireEvent.change(screen.getAllByPlaceholderText("中文释义")[1]!, { target: { value: "温习" } });
    expect((screen.getAllByPlaceholderText("中文释义") as HTMLInputElement[]).map((i) => i.value)).toEqual(["学习；研究", "温习"]);

    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: /确认导入/ }));
    });
    const payload = mockedImport.mock.calls[0]![0] as { text: string; format: string };
    const items = JSON.parse(payload.text) as { word: string; pos: string; meaning: string }[];
    expect(items[0]!.meaning).toBe("n. 学习；研究\\n温习");
    expect(items[0]!.pos).toBe("n.");
  });

  it("复核页汇总行区分显示两类跳过，附其他词库名", async () => {
    await goReview({
      matched: [],
      unmatched: ["zzzqqqx"],
      duplicates: ["abandon"],
      crossDeckDuplicates: [{ word: "fat", deckId: 2, deckName: "我的词库" }],
      errors: [],
      truncated: 0,
      duplicatesInBatch: 0,
      validCount: 2,
    });
    expect(screen.getByText(/已在词库跳过 1/)).not.toBeNull();
    expect(screen.getByText(/已在其他词库跳过 1/)).not.toBeNull();
    expect(screen.getByText(/我的词库/)).not.toBeNull();
  });
});

describe("ImportDialog Anki .apkg 导入（Issue #140）", () => {
  afterEach(() => {
    cleanup();
  });

  beforeEach(() => {
    vi.clearAllMocks();
  });

  /** 填新词库名 + 选一个 .apkg 文件，触发 onApkgFile 流程 */
  async function selectApkgFile() {
    renderDialog();
    fireEvent.change(screen.getByPlaceholderText("新词库名称，如：我的生词本"), { target: { value: "测试词库" } });
    const input = document.querySelector('input[type="file"]') as HTMLInputElement;
    const file = new File(["fake-apkg-bytes"], "deck.apkg", { type: "application/octet-stream" });
    await act(async () => {
      fireEvent.change(input, { target: { files: [file] } });
    });
  }

  const mappingResponse = {
    needsMapping: true,
    fields: ["Field1", "Field2", "Field3"],
    fieldSamples: { Field1: ["quixotic"], Field2: ["异想天开的"], Field3: [""] },
    suggestedMapping: { wordField: "Field1", meaningField: "Field2", exampleField: "Field3" },
    result: null,
  };

  const reviewResponse = {
    needsMapping: false,
    fields: ["Field1", "Field2", "Field3"],
    fieldSamples: {},
    suggestedMapping: { wordField: "Field1", meaningField: "Field2", exampleField: "Field3" },
    result: {
      matched: [
        { word: "quixotic", phonetic: "", pos: "", meaning: "异想天开的", example: "", translation: "", difficulty: 2, source: "apkg" },
      ],
      unmatched: [],
      duplicates: [],
      crossDeckDuplicates: [],
      errors: [],
      truncated: 0,
      duplicatesInBatch: 0,
      validCount: 1,
    },
  };

  it("字段名不明确时进映射确认页：显示字段样本与三个下拉框，预填建议映射", async () => {
    mockedParseApkg.mockResolvedValue({ ok: true, data: mappingResponse } as never);
    await selectApkgFile();
    expect(await screen.findByText(/这个词包的字段名没法直接对应/)).not.toBeNull();
    expect(screen.getByText("quixotic")).not.toBeNull();
    const selects = document.querySelectorAll("select");
    expect(selects).toHaveLength(3);
    expect((selects[0] as HTMLSelectElement).value).toBe("Field1");
    expect((selects[1] as HTMLSelectElement).value).toBe("Field2");
    expect((selects[2] as HTMLSelectElement).value).toBe("Field3");
  });

  it("映射确认后进复核页：已匹配行显示 Anki 来源，且确认时把映射传给服务端", async () => {
    mockedParseApkg
      .mockResolvedValueOnce({ ok: true, data: mappingResponse } as never)
      .mockResolvedValueOnce({ ok: true, data: reviewResponse } as never);
    await selectApkgFile();
    await screen.findByText(/这个词包的字段名没法直接对应/);
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: /确认并预览/ }));
    });
    expect(await screen.findByText("quixotic")).not.toBeNull();
    expect(screen.getByText("Anki")).not.toBeNull();
    expect(mockedParseApkg.mock.calls[1]![0]).toEqual({
      deckId: null,
      dataBase64: expect.any(String),
      mapping: { wordField: "Field1", meaningField: "Field2", exampleField: "Field3" },
    });
  });

  it("映射明确的 .apkg 直接进复核页，不经过确认页", async () => {
    mockedParseApkg.mockResolvedValue({ ok: true, data: reviewResponse } as never);
    await selectApkgFile();
    expect(await screen.findByText("quixotic")).not.toBeNull();
    expect(screen.queryByText(/这个词包的字段名没法直接对应/)).toBeNull();
  });

  it("解析失败时 toast 显示服务端给的具体原因，不是通用文案", async () => {
    mockedParseApkg.mockResolvedValue({ ok: false, error: "不是有效的 .apkg 文件（无法解压）" } as never);
    await selectApkgFile();
    expect(await screen.findByText("不是有效的 .apkg 文件（无法解压）")).not.toBeNull();
    expect(screen.queryByText("操作失败，请稍后重试")).toBeNull();
  });

  it("全是重复词也进复核页，显示已在词库跳过清单", async () => {
    const dupResponse = {
      ...reviewResponse,
      result: { ...reviewResponse.result, matched: [], duplicates: ["apple", "resilient"] },
    };
    mockedParseApkg.mockResolvedValue({ ok: true, data: dupResponse } as never);
    await selectApkgFile();
    expect(await screen.findByText(/已在词库跳过 2/)).not.toBeNull();
    expect(screen.queryByText("没有可导入的有效单词")).toBeNull();
  });

  it("例句与词选同一字段时确认按钮禁用并提示", async () => {
    mockedParseApkg.mockResolvedValue({ ok: true, data: mappingResponse } as never);
    await selectApkgFile();
    await screen.findByText(/这个词包的字段名没法直接对应/);
    const selects = document.querySelectorAll("select");
    await act(async () => {
      fireEvent.change(selects[2]!, { target: { value: "Field1" } });
    });
    expect(screen.getByText("例句不能与词或释义选同一个字段。")).not.toBeNull();
    expect((screen.getByRole("button", { name: /确认并预览/ }) as HTMLButtonElement).disabled).toBe(true);
  });
});

describe("ImportDialog 跨词库查重防抖 + 序号守卫（Issue #171 FE-3）", () => {
  afterEach(() => {
    cleanup();
    vi.useRealTimers();
  });

  beforeEach(() => {
    vi.clearAllMocks();
    vi.useFakeTimers();
  });

  /** CSV 文本输入框：placeholder 即 CSV_TEMPLATE，取第一行表头 + 一行数据。 */
  function typeCsv(value: string) {
    const textarea = screen.getByPlaceholderText(/word,phonetic,pos,meaning/) as HTMLTextAreaElement;
    fireEvent.change(textarea, { target: { value } });
    return textarea;
  }

  const oneWord = "word,phonetic,pos,meaning,example,translation,difficulty\napple,,,苹果,,,2";
  const twoWords = "word,phonetic,pos,meaning,example,translation,difficulty\napple,,,苹果,,,2\nbanana,,,香蕉,,,2";

  it("连续敲键 300ms 内不发请求，停下 300ms 后只发一次", async () => {
    mockedCross.mockResolvedValue({ ok: true, data: [] } as never);
    renderDialog();
    typeCsv(oneWord);
    // 300ms 内：一次都不发
    await act(async () => {
      vi.advanceTimersByTime(299);
    });
    expect(mockedCross).toHaveBeenCalledTimes(0);
    // 再敲一键（加一个词），防抖计时重置
    typeCsv(twoWords);
    await act(async () => {
      vi.advanceTimersByTime(299);
    });
    expect(mockedCross).toHaveBeenCalledTimes(0);
    // 停下满 300ms：只发一次，且是最新输入的两个词
    await act(async () => {
      vi.advanceTimersByTime(1);
    });
    expect(mockedCross).toHaveBeenCalledTimes(1);
    expect(mockedCross.mock.calls[0]![0]).toEqual(["apple", "banana"]);
  });

  it("慢回包被序号守卫丢弃：只显示最新一次输入的查重结果", async () => {
    let resolveFirst!: (v: unknown) => void;
    const first = new Promise((resolve) => {
      resolveFirst = resolve;
    });
    mockedCross
      .mockReturnValueOnce(first as never)
      .mockResolvedValueOnce({ ok: true, data: [{ word: "banana", deckId: 2, deckName: "词库B" }] } as never);
    renderDialog();
    typeCsv(oneWord);
    await act(async () => {
      vi.advanceTimersByTime(300);
    });
    expect(mockedCross).toHaveBeenCalledTimes(1);
    // 第二次输入触发第二次请求（先 resolve 掉旧的定时器外的新请求）
    typeCsv(twoWords);
    await act(async () => {
      vi.advanceTimersByTime(300);
    });
    expect(mockedCross).toHaveBeenCalledTimes(2);
    // 新请求先回：显示词库B
    await act(async () => {});
    expect(screen.getByText(/词库B/)).not.toBeNull();
    // 旧请求后回：必须被丢弃，仍显示词库B，不出现词库A
    await act(async () => {
      resolveFirst({ ok: true, data: [{ word: "apple", deckId: 3, deckName: "词库A" }] });
    });
    expect(screen.getByText(/词库B/)).not.toBeNull();
    expect(screen.queryByText(/词库A/)).toBeNull();
  });
});

describe("Modal 无障碍名称（Issue #171 FE-6）", () => {
  afterEach(() => {
    cleanup();
  });

  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("dialog 有 aria-labelledby，指向标题为“导入单词”的节点", () => {
    renderDialog();
    const dialog = screen.getByRole("dialog");
    const labelledBy = dialog.getAttribute("aria-labelledby");
    expect(labelledBy).not.toBeNull();
    expect(document.getElementById(labelledBy!)?.textContent).toBe("导入单词");
  });
});
