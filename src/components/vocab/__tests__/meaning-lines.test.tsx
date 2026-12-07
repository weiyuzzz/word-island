// @vitest-environment jsdom
/**
 * Issue #160（P2）：释义字面 `\n` 在 #118/#112 范围外仍原样渲染。
 * 共享组件 MeaningLines（复用 parseMeaning）+ formatMeaningInline：
 * 字面 `\n` 与真换行都按词性分段；单段原样；纯文本不动；空串不渲染。
 */
import { describe, expect, it } from "vitest";
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach } from "vitest";
import { MeaningLines, formatMeaningInline } from "../meaning-lines";

afterEach(() => cleanup());

const MULTI = "n. 学习；研究\\nv. 学习；研究";
const MULTI_REAL_NL = "n. 学习；研究\nv. 学习；研究";

describe("MeaningLines", () => {
  it("字面 \\n 多词性释义分行显示，无杂字", () => {
    const { container } = render(<MeaningLines meaning={MULTI} />);
    expect(container.textContent).not.toContain("\\n");
    expect(container.textContent).toContain("n.");
    expect(container.textContent).toContain("学习；研究");
    expect(container.textContent).toContain("v.");
    // 两段之间有 <br/> 分隔
    expect(container.querySelectorAll("br")).toHaveLength(1);
  });

  it("真换行也分行", () => {
    const { container } = render(<MeaningLines meaning={MULTI_REAL_NL} />);
    expect(container.textContent).not.toContain("\\n");
    expect(container.querySelectorAll("br")).toHaveLength(1);
  });

  it("单段原样一段，不加换行", () => {
    const { container } = render(<MeaningLines meaning="n. 苹果" />);
    // 词性进小框 span（间距由 mr-1 样式给，文本节点之间无空格），中文原样
    expect(screen.getByText("n.")).toBeTruthy();
    expect(container.textContent).toContain("苹果");
    expect(container.querySelectorAll("br")).toHaveLength(0);
  });

  it("无词性标记的纯文本不动", () => {
    const { container } = render(<MeaningLines meaning="苹果" />);
    expect(container.textContent).toBe("苹果");
  });

  it("空串不渲染", () => {
    const { container } = render(<MeaningLines meaning="" />);
    expect(container.textContent).toBe("");
    expect(container.innerHTML).toBe("");
  });

  it("词性小框与中文分开渲染", () => {
    render(<MeaningLines meaning={MULTI} />);
    // 每段的词性以小框 span 呈现
    expect(screen.getByText("n.")).toBeTruthy();
    expect(screen.getByText("v.")).toBeTruthy();
  });
});

describe("formatMeaningInline", () => {
  it("多段以 ； 连接，词性保留，无杂字", () => {
    expect(formatMeaningInline(MULTI)).toBe("n. 学习；研究；v. 学习；研究");
  });

  it("单段与原串一致", () => {
    expect(formatMeaningInline("n. 苹果")).toBe("n. 苹果");
    expect(formatMeaningInline("苹果")).toBe("苹果");
  });

  it("词性-only 段不留尾随空格（M3）", () => {
    expect(formatMeaningInline("n.")).toBe("n.");
    expect(formatMeaningInline("n.\\nv. 学习")).toBe("n.；v. 学习");
  });

  it("空串返回空串", () => {
    expect(formatMeaningInline("")).toBe("");
    expect(formatMeaningInline(null)).toBe("");
    expect(formatMeaningInline(undefined)).toBe("");
  });
});
