// @vitest-environment jsdom
/**
 * Issue #171 FE-6：花园阶段筛选按钮补 aria-pressed。
 * 平面模式渲染（localStorage 预置 flat，避免挂载 Garden3D）。
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import type { ReactNode } from "react";
import { GardenView, type GardenData } from "../garden-view";
import { ToastProvider } from "../../ui";
import { getGardenAction } from "@/server/game-actions";

vi.mock("@/server/game-actions", () => ({
  getGardenAction: vi.fn(),
}));

vi.mock("next/link", () => ({
  default: ({ href, children }: { href: string; children: ReactNode }) => (
    <a href={href}>{children}</a>
  ),
}));

const mockedGarden = vi.mocked(getGardenAction);

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
  window.localStorage.clear();
});

const initial: GardenData = {
  plants: [
    {
      id: 1,
      word: "study",
      meaning: "学习",
      phonetic: "",
      pos: "v.",
      example: "",
      translation: "",
      stage: "seed",
      proficiency: 10,
      streak: 1,
      correctCount: 1,
      wrongCount: 0,
      status: "learning",
      nextReviewAt: null,
      lastReviewedAt: null,
    },
  ],
  counts: { seed: 1, sprout: 0, sapling: 0, tree: 0, bloom: 0 },
  total: 1,
  filteredTotal: 1,
  hasMore: false,
};

describe("GardenView 阶段筛选 aria-pressed（Issue #171 FE-6）", () => {
  it("当前选中阶段 aria-pressed=true，其余 false；切换后跟随", async () => {
    window.localStorage.setItem("word-island:garden-mode", "flat");
    mockedGarden.mockResolvedValue({ ok: true, data: { ...initial, plants: [], filteredTotal: 0 } } as never);
    render(
      <ToastProvider>
        <GardenView initial={initial} />
      </ToastProvider>,
    );
    // 初始 filter=all：阶段筛选“全部1”选中（名称含计数；植物卡片按钮也含阶段词，用全名区分）
    const all = screen.getByRole("button", { name: "全部1" });
    const seed = screen.getByRole("button", { name: "种子1" });
    expect(all.getAttribute("aria-pressed")).toBe("true");
    expect(seed.getAttribute("aria-pressed")).toBe("false");
    await act(async () => {
      fireEvent.click(seed);
    });
    expect(seed.getAttribute("aria-pressed")).toBe("true");
    expect(all.getAttribute("aria-pressed")).toBe("false");
    expect(mockedGarden).toHaveBeenCalledWith("seed", expect.objectContaining({ limit: 60, offset: 0 }));
  });
});
