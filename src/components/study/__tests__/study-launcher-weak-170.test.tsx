// @vitest-environment jsdom
/**
 * Issue #170（P3）：学习页 launcher 的 weak 模式忽略题数/词库且永不禁用。
 * - countDue 增加 weakEligible（Top 12 去掉攻克休整词），启动器用它做薄弱词
 *   卡片的真实计数与禁用依据，不再只显示静态“Top 12”。
 * - 选 weak 时隐藏题数选择与词库选择（服务端建 weak 会话时两者都被忽略），
 *   改为一句说明“全词库 Top 12，本次 N 个，不按词库 / 题数选择”。
 * - 无薄弱词时 weak 卡片禁用；?kind=weak 深链落到 0 薄弱词时开始按钮同样禁用，
 *   不再只靠服务端友好报错 toast。
 * - 开始按钮文案仍为“开始学习”（#202 补充 2，Zephyr 2026-12-08 02:29 的决定
 *   晚于 #170 的建议，按钮文案不改；计数放在 weak 卡片 Pill 与说明句里）。
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import type { ReactNode } from "react";
import { StudyLauncher } from "../study-launcher";
import { ToastProvider } from "../../ui";
import type { DeckSummary, SessionKind } from "@/lib/types";

vi.mock("@/server/actions", () => ({
  startSessionAction: vi.fn(),
}));

vi.mock("next/link", () => ({
  default: ({ href, children }: { href: string; children: ReactNode }) => (
    <a href={href}>{children}</a>
  ),
}));

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

const DECKS: DeckSummary[] = [
  {
    id: 1,
    slug: null,
    name: "测试词库",
    description: "",
    kind: "custom",
    color: "",
    total: 1809,
    learned: 713,
    mastered: 0,
    due: 713,
    wrong: 249,
  },
];

function renderLauncher(totals: { due: number; fresh: number; wrong: number; weakEligible: number }, initialKind: SessionKind = "mixed") {
  return render(
    <ToastProvider>
      <StudyLauncher decks={DECKS} initialDeckId={null} initialKind={initialKind} totals={totals} />
    </ToastProvider>,
  );
}

/** scope 卡片按钮：按标题找 */
function scopeCard(title: string): HTMLButtonElement {
  const heading = screen.getByText(title);
  const button = heading.closest("button");
  expect(button).not.toBeNull();
  return button as HTMLButtonElement;
}

function startButton(): HTMLButtonElement {
  return screen.getByRole("button", { name: "开始学习" }) as HTMLButtonElement;
}

describe("Issue #170 weak 卡片计数与禁用", () => {
  it("无薄弱词时 weak 卡片禁用，Pill 显示 0 个", () => {
    renderLauncher({ due: 713, fresh: 1096, wrong: 249, weakEligible: 0 });
    const weak = scopeCard("薄弱词复习");
    expect(weak.disabled).toBe(true);
    expect(within(weak).getByText("0 个 · 计入统计")).toBeTruthy();
    // 其余卡片不受影响
    expect(scopeCard("错题复习").disabled).toBe(false);
    expect(scopeCard("只复习").disabled).toBe(false);
  });

  it("有薄弱词时 weak 卡片可用，Pill 显示真实可复习数", () => {
    renderLauncher({ due: 713, fresh: 1096, wrong: 249, weakEligible: 3 });
    const weak = scopeCard("薄弱词复习");
    expect(weak.disabled).toBe(false);
    expect(within(weak).getByText("3 个 · 计入统计")).toBeTruthy();
  });
});

describe("Issue #170 选 weak 时不再承诺题数/词库选择", () => {
  it("选 weak 后词库选择与题数选择消失，出现全词库 Top 12 说明；开始按钮仍为“开始学习”", () => {
    renderLauncher({ due: 713, fresh: 1096, wrong: 249, weakEligible: 3 });
    fireEvent.click(scopeCard("薄弱词复习"));
    expect(screen.queryByText("选择词库")).toBeNull();
    expect(screen.queryByText("每组题数")).toBeNull();
    expect(screen.getByText("薄弱词复习：全词库 Top 12，本次 3 个，不按词库 / 题数选择")).toBeTruthy();
    expect(startButton().textContent).toBe("开始学习");
    expect(startButton().disabled).toBe(false);
    // 第二步题型选择仍在（weak / weak_dictation 都有效）
    expect(screen.getByText("第二步 · 怎么练")).toBeTruthy();
  });

  it("切回混合练习后词库选择与题数选择恢复，说明句消失", () => {
    renderLauncher({ due: 713, fresh: 1096, wrong: 249, weakEligible: 3 });
    fireEvent.click(scopeCard("薄弱词复习"));
    expect(screen.queryByText("选择词库")).toBeNull();
    fireEvent.click(scopeCard("混合练习"));
    expect(screen.getByText("选择词库")).toBeTruthy();
    expect(screen.getByText("每组题数")).toBeTruthy();
    expect(screen.queryByText(/薄弱词复习：全词库 Top 12/)).toBeNull();
  });

  it("?kind=weak 深链且有薄弱词时，首屏即隐藏词库/题数选择并显示说明", () => {
    renderLauncher({ due: 713, fresh: 1096, wrong: 249, weakEligible: 12 }, "weak");
    expect(screen.queryByText("选择词库")).toBeNull();
    expect(screen.queryByText("每组题数")).toBeNull();
    expect(screen.getByText("薄弱词复习：全词库 Top 12，本次 12 个，不按词库 / 题数选择")).toBeTruthy();
  });

  it("?kind=weak 深链且无薄弱词时，开始按钮禁用（不只靠服务端报错 toast）", () => {
    renderLauncher({ due: 713, fresh: 1096, wrong: 249, weakEligible: 0 }, "weak");
    expect(startButton().disabled).toBe(true);
  });
});
