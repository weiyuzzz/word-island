import { describe, expect, it } from "vitest";
import { hasMeaning, joinMeaning, normalizeEcdictPos, normalizePosTag, parseMeaning } from "../parse-meaning";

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

/** Issue #118：词卡复用同一解析——覆盖词卡场景下的行为。 */
describe("parseMeaning 词卡场景（Issue #118）", () => {
  it("company 原案：字面 \\n 切成 3 行，词性为 n./vt./vi.", () => {
    expect(parseMeaning("n. 公司, 友伴, 交往, 逢队, 朋友, 一群\\nvt. 陪伴\\nvi. 交往")).toEqual([
      { pos: "n.", meaning: "公司, 友伴, 交往, 逢队, 朋友, 一群" },
      { pos: "vt.", meaning: "陪伴" },
      { pos: "vi.", meaning: "交往" },
    ]);
  });

  it("真换行（含 CRLF）与字面 \\n 混合切段", () => {
    expect(parseMeaning("n. 公司\r\nvt. 陪伴\nvi. 交往")).toEqual([
      { pos: "n.", meaning: "公司" },
      { pos: "vt.", meaning: "陪伴" },
      { pos: "vi.", meaning: "交往" },
    ]);
  });

  it("无词性标记的段降级为 pos null、整段保留", () => {
    expect(parseMeaning("公司，朋友\\n陪伴")).toEqual([
      { pos: null, meaning: "公司，朋友" },
      { pos: null, meaning: "陪伴" },
    ]);
  });

  it("e.g. / U.S. 不被误识别为词性，整段保留", () => {
    expect(parseMeaning("e.g. a company, such as Apple")).toEqual([
      { pos: null, meaning: "e.g. a company, such as Apple" },
    ]);
    expect(parseMeaning("U.S. company based in California")).toEqual([
      { pos: null, meaning: "U.S. company based in California" },
    ]);
  });

  it("空释义返回 []", () => {
    expect(parseMeaning("")).toEqual([]);
    expect(parseMeaning("   ")).toEqual([]);
  });

  it("& 连接的组合词性与新增白名单词性（#118 补）", () => {
    expect(parseMeaning("adj.&adv. 快速地")).toEqual([{ pos: "adj.&adv.", meaning: "快速地" }]);
    expect(parseMeaning("n./vt./vi. 参与")).toEqual([{ pos: "n./vt./vi.", meaning: "参与" }]);
    expect(parseMeaning("pp. 过去分词\npres. 现在分词\npast. 过去式")).toEqual([
      { pos: "pp.", meaning: "过去分词" },
      { pos: "pres.", meaning: "现在分词" },
      { pos: "past.", meaning: "过去式" },
    ]);
    expect(parseMeaning("modal. 应该\nphr. 短语\ninf. 不定式\nad. 副词")).toEqual([
      { pos: "modal.", meaning: "应该" },
      { pos: "phr.", meaning: "短语" },
      { pos: "inf.", meaning: "不定式" },
      { pos: "ad.", meaning: "副词" },
    ]);
  });

  it("评审补漏白名单（#118 建议 1）：int/suf/suff/pref/comb", () => {
    expect(parseMeaning("int. 嗯\\nsuf. 后缀\\nsuff. 后缀\\npref. 前缀\\ncomb. 组合")).toEqual([
      { pos: "int.", meaning: "嗯" },
      { pos: "suf.", meaning: "后缀" },
      { pos: "suff.", meaning: "后缀" },
      { pos: "pref.", meaning: "前缀" },
      { pos: "comb.", meaning: "组合" },
    ]);
  });

  it("只有词性、无正文的段：按共享规则保留词性、meaning 为空（不丢内容）", () => {
    expect(parseMeaning("n.\\nvt. 陪伴")).toEqual([
      { pos: "n.", meaning: "" },
      { pos: "vt.", meaning: "陪伴" },
    ]);
  });
});

/** Issue #143：ECDICT pos 百分比格式归一化（纯函数，不碰数据库） */
describe("normalizeEcdictPos（Issue #143）", () => {
  it("取占比最高的词性，转成带点号的展示形式", () => {
    expect(normalizeEcdictPos("n:46/v:54")).toBe("v.");
    expect(normalizeEcdictPos("v:70/n:30")).toBe("v.");
    expect(normalizeEcdictPos("adj:80/n:20")).toBe("adj.");
    expect(normalizeEcdictPos("n:100")).toBe("n.");
    expect(normalizeEcdictPos("vt:10/vi:90")).toBe("vi.");
  });

  it("并列取第一个；小数占比也认", () => {
    expect(normalizeEcdictPos("n:50/v:50")).toBe("n.");
    expect(normalizeEcdictPos("n:46.5/v:53.5")).toBe("v.");
  });

  it("非百分比格式原样返回", () => {
    expect(normalizeEcdictPos("n.")).toBe("n.");
    expect(normalizeEcdictPos("n")).toBe("n");
    expect(normalizeEcdictPos("")).toBe("");
    expect(normalizeEcdictPos("noun")).toBe("noun");
  });

  it("胜出词性不在白名单时原样返回，不丢内容", () => {
    expect(normalizeEcdictPos("xyz:60/n:40")).toBe("xyz:60/n:40");
    expect(normalizeEcdictPos("xyz:100")).toBe("xyz:100");
  });

  it("格式残缺原样返回", () => {
    expect(normalizeEcdictPos("n:abc/v:54")).toBe("n:abc/v:54");
    expect(normalizeEcdictPos("n:46/")).toBe("n:46/");
    expect(normalizeEcdictPos("n:46/v")).toBe("n:46/v");
    expect(normalizeEcdictPos("n:46/v:54/")).toBe("n:46/v:54/");
  });

  it("大写词性归一化为小写展示形式", () => {
    expect(normalizeEcdictPos("N:60/V:40")).toBe("n.");
  });

  it("只校验胜出词性：非白名单词性占比低时仍归一化（评审补漏）", () => {
    expect(normalizeEcdictPos("xyz:10/n:90")).toBe("n.");
  });

  it("含空格 / 百分号的变体原样返回（评审补漏）", () => {
    expect(normalizeEcdictPos("n:46 /v:54")).toBe("n:46 /v:54");
    expect(normalizeEcdictPos("n:46%/v:54%")).toBe("n:46%/v:54%");
  });
});

/** Issue #168 D-9：确认导入时词性没写点号（如 v），存库后下次解析会丢进正文 */
describe("normalizePosTag / joinMeaning 词性归一化（Issue #168 D-9）", () => {
  it("有字母无点号时自动补 .", () => {
    expect(normalizePosTag("v")).toBe("v.");
    expect(normalizePosTag("n")).toBe("n.");
    expect(normalizePosTag("adj")).toBe("adj.");
    expect(normalizePosTag("n/v")).toBe("n/v.");
    expect(normalizePosTag("n./v")).toBe("n./v.");
    expect(normalizePosTag("adj.&adv")).toBe("adj.&adv.");
  });

  it("已有结尾点号、为空或含其他字符时原样返回", () => {
    expect(normalizePosTag("v.")).toBe("v.");
    expect(normalizePosTag("n./v.")).toBe("n./v.");
    expect(normalizePosTag("")).toBe("");
    expect(normalizePosTag("  ")).toBe("");
    expect(normalizePosTag("v 学习")).toBe("v 学习");
    expect(normalizePosTag("123")).toBe("123");
  });

  it("joinMeaning 拼回时归一化：无点号词性存库前补点，下次解析能识别", () => {
    // 复核页把词性改成 v 就点确认的原案：存库释义曾是 "v 学习；研究\nv. 学习；研究"，
    // 下次解析首段无法识别词性，v 会作为正文显示
    expect(
      joinMeaning([
        { pos: "v", meaning: "学习；研究" },
        { pos: "v.", meaning: "学习；研究" },
      ]),
    ).toBe("v. 学习；研究\\nv. 学习；研究");
    // 归一化后的存储串重解析：两段词性都识别，不丢进正文
    expect(parseMeaning(joinMeaning([{ pos: "v", meaning: "学习；研究" }]))).toEqual([
      { pos: "v.", meaning: "学习；研究" },
    ]);
    // 无词性段与空词性不受影响
    expect(joinMeaning([{ pos: null, meaning: "自学；钻研" }])).toBe("自学；钻研");
    expect(joinMeaning([{ pos: "", meaning: "自学；钻研" }])).toBe("自学；钻研");
  });
});
