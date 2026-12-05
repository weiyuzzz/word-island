import { describe, expect, it } from "vitest";
import { hasMeaning, joinMeaning, parseMeaning } from "../parse-meaning";

/** Issue #112：释义解析（纯函数，不碰数据库） */
describe("parseMeaning / joinMeaning（Issue #112）", () => {
  it("字面 \\n 切段：每段段首词性拆出", () => {
    expect(parseMeaning("n. 学习；研究\\nv. 学习；研究")).toEqual([
      { pos: "n.", meaning: "学习；研究" },
      { pos: "v.", meaning: "学习；研究" },
    ]);
  });

  it("真换行切段：与字面 \\n 等价", () => {
    expect(parseMeaning("n. 学习；研究\nv. 学习；研究")).toEqual([
      { pos: "n.", meaning: "学习；研究" },
      { pos: "v.", meaning: "学习；研究" },
    ]);
  });

  it("混合分隔 + 空段丢弃", () => {
    expect(parseMeaning("adj. 唐·吉诃德式的；不切实际的\\n\\n")).toEqual([
      { pos: "adj.", meaning: "唐·吉诃德式的；不切实际的" },
    ]);
    expect(parseMeaning("第一行\n第二行")).toEqual([
      { pos: null, meaning: "第一行" },
      { pos: null, meaning: "第二行" },
    ]);
  });

  it("无词性标记降级：整段作为中文意思保留，不显示词性框", () => {
    expect(parseMeaning("容纳；为…提供住宿；适应")).toEqual([
      { pos: null, meaning: "容纳；为…提供住宿；适应" },
    ]);
    // 段首 "v." 之后还有词性也不拆：只认段首标记
    expect(parseMeaning("学习；研究 v. 学习；研究")).toEqual([
      { pos: null, meaning: "学习；研究 v. 学习；研究" },
    ]);
  });

  it("不可识别的段首字母+点号不认作词性（如 xyz.）", () => {
    expect(parseMeaning("xyz. 某个意思")).toEqual([{ pos: null, meaning: "xyz. 某个意思" }]);
  });

  it("斜杠组合词性（如 n./v.）与词性后无内容都保留", () => {
    expect(parseMeaning("n./v. 学习；研究")).toEqual([{ pos: "n./v.", meaning: "学习；研究" }]);
    expect(parseMeaning("n.")).toEqual([{ pos: "n.", meaning: "" }]);
  });

  it("空串返回 []；hasMeaning 只剩词性标记时为 false", () => {
    expect(parseMeaning("")).toEqual([]);
    expect(parseMeaning("  ")).toEqual([]);
    expect(hasMeaning("")).toBe(false);
    expect(hasMeaning("n.")).toBe(false);
    expect(hasMeaning("n. 学习")).toBe(true);
    expect(hasMeaning("容纳")).toBe(true);
  });

  it("拼回格式：字面 \\n 连接，与原来一致", () => {
    expect(joinMeaning(parseMeaning("n. 学习；研究\\nv. 学习；研究"))).toBe("n. 学习；研究\\nv. 学习；研究");
    // 真换行输入拼回时也统一成字面 \n（存储格式）
    expect(joinMeaning(parseMeaning("第一行\n第二行"))).toBe("第一行\\n第二行");
    // 单段、无词性段原样返回
    expect(joinMeaning(parseMeaning("容纳；为…提供住宿；适应"))).toBe("容纳；为…提供住宿；适应");
    expect(joinMeaning([])).toBe("");
    expect(joinMeaning([{ pos: "n.", meaning: "" }])).toBe("n.");
  });
});
