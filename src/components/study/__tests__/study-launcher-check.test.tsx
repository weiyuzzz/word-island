// @vitest-environment jsdom
/**
 * Issue #202（P3）：学习页第一步 scope 卡片选中时，右上角蓝色 ✓ 徽标
 * （absolute right-3 top-3）盖住数量 Pill 文字（“1096 新词”的“词”字）。
 * 修复后 ✓ 放进 header flex 行末尾（Pill 之后），未选中时以 opacity-0
 * 占位、选中才显示，行内元素位置不跳动。
 * 补充（Zephyr 2026-12-08 02:28）：第一步与第二步桌面端左右两栏并排
 * （`grid gap-5 lg:grid-cols-2`），窄屏堆叠；每栏卡片单列（`grid-cols-1`）；
 * 页面放宽 max-w-3xl → max-w-5xl，保证 Pill 与 ✓ 不拥挤。
 * 补充 2（Zephyr 2026-12-08 02:29）：开始按钮只显示“开始学习”，去掉
 * 60%/40% 估算逻辑（breakdown）与“题数组合为估算，实际以开局为准”提示。
 *
 * 五种 scope 各选一次：数量文字完整、无遮挡（徽标在行内、不 absolute、
 * 位于 Pill 之后）、切换时不跳动（徽标始终在 DOM 里，只改透明度）。
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import type { ReactNode } from "react";
import { StudyLauncher } from "../study-launcher";
import { ToastProvider } from "../../ui";
import type { DeckSummary } from "@/lib/types";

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

function renderLauncher() {
  return render(
    <ToastProvider>
      <StudyLauncher decks={DECKS} initialDeckId={null} initialKind="mixed" totals={{ due: 713, fresh: 1096, wrong: 249, weakEligible: 3 }} />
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

/** 卡片里的 ✓ 徽标：含 svg 的 rounded-full span（Pill 只有文字，没有 svg） */
function checkBadge(card: HTMLElement): HTMLSpanElement {
  const spans = Array.from(card.querySelectorAll("span.rounded-full"));
  const badges = spans.filter((s) => s.querySelector("svg"));
  expect(badges).toHaveLength(1);
  return badges[0] as HTMLSpanElement;
}

/** 徽标应在 header 行内、Pill 之后：徽标的父级是右侧组，其父级是 justify-between 的 header 行 */
function expectBadgeInHeaderRowAfterPills(card: HTMLElement, pillText: string) {
  const badge = checkBadge(card);
  expect(badge.className).not.toMatch(/\babsolute\b/);
  const rightGroup = badge.parentElement;
  expect(rightGroup).not.toBeNull();
  expect(rightGroup!.textContent).toContain(pillText);
  const headerRow = rightGroup!.parentElement;
  expect(headerRow).not.toBeNull();
  expect(headerRow!.className).toContain("justify-between");
  // 徽标在右侧组末尾：它是该组的最后一个子元素
  expect(rightGroup!.lastElementChild).toBe(badge);
}

describe("Issue #202 scope 卡片 ✓ 徽标不盖数量文字", () => {
  it("五种 scope 各选一次：数量完整、徽标在行内 Pill 之后、切换不跳动", () => {
    renderLauncher();
    const cases: { title: string; pills: string[] }[] = [
      { title: "混合练习", pills: ["713 复习", "1096 新词"] },
      { title: "只复习", pills: ["713"] },
      { title: "只学新词", pills: ["1096"] },
      { title: "错题复习", pills: ["249 错题 · 不计统计"] },
      { title: "薄弱词复习", pills: ["3 个 · 计入统计"] },
    ];

    // 初始选中混合练习：它的徽标可见，其余四张以 opacity-0 占位
    const mixed = scopeCard("混合练习");
    expect(checkBadge(mixed).className).toContain("opacity-100");

    for (const { title, pills } of cases) {
      const card = scopeCard(title);
      fireEvent.click(card);
      // 数量 Pill 文本完整呈现
      for (const pill of pills) {
        expect(within(card).getByText(pill)).toBeTruthy();
      }
      // 徽标在行内、Pill 之后、不 absolute
      expectBadgeInHeaderRowAfterPills(card, pills[pills.length - 1]);
      // 当前选中的徽标可见
      expect(checkBadge(card).className).toContain("opacity-100");
      // 其余未选中卡片的徽标仍在 DOM 里占位（opacity-0），行内元素不跳动
      for (const other of cases.filter((c) => c.title !== title)) {
        const otherCard = scopeCard(other.title);
        const otherBadge = checkBadge(otherCard);
        expect(otherBadge.className).toContain("opacity-0");
        expect(otherBadge.className).not.toMatch(/\babsolute\b/);
      }
    }
  });

  it("五张卡片各有一个徽标，没有 absolute 定位的徽标残留", () => {
    renderLauncher();
    for (const title of ["混合练习", "只复习", "只学新词", "错题复习", "薄弱词复习"]) {
      const badge = checkBadge(scopeCard(title));
      expect(badge.className).not.toMatch(/\babsolute\b/);
      expect(badge.className).toContain("rounded-full");
    }
  });

  it("补充 2：开始按钮只显示“开始学习”，无估算后缀与提示", () => {
    renderLauncher();
    const startButton = screen.getByRole("button", { name: "开始学习" });
    expect(startButton.textContent).toBe("开始学习");
    // 估算提示一并去掉
    expect(screen.queryByText(/题数组合为估算/)).toBeNull();
    // 切换 scope/format 后按钮文案仍只有“开始学习”
    fireEvent.click(scopeCard("只复习"));
    expect(screen.getByRole("button", { name: "开始学习" }).textContent).toBe("开始学习");
    expect(screen.queryByText(/题数组合为估算/)).toBeNull();
  });
});

describe("Issue #202 补充：两步左右并排、卡片单列", () => {
  it("桌面端两步在 lg:grid-cols-2 容器内并排，栏内卡片单列；页面放宽到 max-w-5xl", () => {
    const { container } = renderLauncher();
    // 外层容器放宽，保证 Pill 与 ✓ 不拥挤
    expect((container.firstChild as HTMLElement).className).toContain("max-w-5xl");
    // 两步共用一个两栏容器：lg 及以上两栏，窄屏堆叠
    const step1 = screen.getByText("第一步 · 学什么").closest("section")!;
    const step2 = screen.getByText("第二步 · 怎么练").closest("section")!;
    expect(step1.parentElement).toBe(step2.parentElement);
    const wrapper = step1.parentElement!;
    expect(wrapper.className).toContain("lg:grid-cols-2");
    // 每栏内的卡片单列，不再 sm:grid-cols-2
    for (const section of [step1, step2]) {
      const grid = section.querySelector(":scope > div.grid")!;
      expect(grid.className).toContain("grid-cols-1");
      expect(grid.className).not.toContain("sm:grid-cols-2");
    }
  });
});

describe("StudyLauncher 两步卡片 aria-pressed（Issue #171 FE-6）", () => {
  it("范围/题型卡片：当前选中项 aria-pressed=true，其余 false；切换后跟随", () => {
    renderLauncher();
    // 初始 kind=mixed：范围“混合练习”与题型“混合题型”选中
    const mixedScope = screen.getByRole("button", { name: /混合练习/ });
    const reviewScope = screen.getByRole("button", { name: /只复习/ });
    expect(mixedScope.getAttribute("aria-pressed")).toBe("true");
    expect(reviewScope.getAttribute("aria-pressed")).toBe("false");
    fireEvent.click(reviewScope);
    expect(reviewScope.getAttribute("aria-pressed")).toBe("true");
    expect(mixedScope.getAttribute("aria-pressed")).toBe("false");

    const mixedFormat = screen.getByRole("button", { name: /混合题型/ });
    const dictationFormat = screen.getByRole("button", { name: /全部听写/ });
    expect(mixedFormat.getAttribute("aria-pressed")).toBe("true");
    expect(dictationFormat.getAttribute("aria-pressed")).toBe("false");
    fireEvent.click(dictationFormat);
    expect(dictationFormat.getAttribute("aria-pressed")).toBe("true");
    expect(mixedFormat.getAttribute("aria-pressed")).toBe("false");
  });

  it("词库与题数选择：当前选中项 aria-pressed=true，其余 false；切换后跟随（非 weak 范围才展示这两组）", () => {
    renderLauncher();
    // 默认 scope=mixed（非 weak）：词库选择与题数选择均展示
    const allDecks = screen.getByRole("button", { name: "全部词库" });
    const testDeck = screen.getByRole("button", { name: /测试词库/ });
    expect(allDecks.getAttribute("aria-pressed")).toBe("true");
    expect(testDeck.getAttribute("aria-pressed")).toBe("false");
    fireEvent.click(testDeck);
    expect(testDeck.getAttribute("aria-pressed")).toBe("true");
    expect(allDecks.getAttribute("aria-pressed")).toBe("false");

    const size10 = screen.getByRole("button", { name: "10" });
    const size30 = screen.getByRole("button", { name: "30" });
    expect(size10.getAttribute("aria-pressed")).toBe("true");
    expect(size30.getAttribute("aria-pressed")).toBe("false");
    fireEvent.click(size30);
    expect(size30.getAttribute("aria-pressed")).toBe("true");
    expect(size10.getAttribute("aria-pressed")).toBe("false");
  });
});
