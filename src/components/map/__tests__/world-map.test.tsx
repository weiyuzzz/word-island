// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, createElement, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { REGIONS } from "@/data/world";
import type { ExpeditionView, MapState, QuestView } from "@/lib/game/model";
import { ToastProvider } from "../../ui";

// 远征默认用 classic 模式，避免 canvas 场景在 happy-dom 里初始化。
const MODE_KEY = "word-island:expedition-mode";

vi.mock("next/link", () => ({
  default: ({ href, children, ...props }: { href: string; children: ReactNode }) =>
    createElement("a", { href, ...props }, children),
}));

vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), back: vi.fn() }),
}));

const mocks = vi.hoisted(() => ({
  claimQuestAction: vi.fn(),
  getMapStateAction: vi.fn(),
  startExplorationAction: vi.fn(),
}));

vi.mock("@/server/game-actions", () => mocks);

import { WorldMap } from "../world-map";

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const spellNet: QuestView = {
  key: "q_spell_net",
  npcKey: "fisherman",
  npcName: "渔夫",
  title: "修补渔网",
  description: "完成 2 次拼写挑战并答对",
  metric: "spelling",
  target: 2,
  progress: 2,
  reward: { coins: 55, xp: 30 },
  itemReward: "energy_tea",
  unlocked: true,
  claimed: false,
  claimable: true,
};

function makeInitial(overrides: Partial<MapState> = {}): MapState {
  return {
    regions: REGIONS.map((region) => ({
      region,
      unlocked: region.key === "beach",
      unlockText: region.key === "beach" ? "" : "未解锁",
      runs: 0,
      eventsResolved: 0,
      monstersDefeated: 0,
      chestsFound: 0,
    })),
    player: { coins: 100, xp: 0, level: 1, levelXp: 0, levelNeed: 100, streak: 0, dailyGoal: 10 },
    active: null,
    ownedItems: [],
    learnedCount: 0,
    quests: [spellNet],
    ...overrides,
  };
}

function makeExpedition(): ExpeditionView {
  return {
    id: 1,
    regionKey: "beach",
    regionName: "沙滩",
    hearts: 3,
    maxHearts: 3,
    totalEvents: 6,
    resolvedEvents: 0,
    coinsEarned: 0,
    xpEarned: 0,
    currentStreak: 0,
    bestStreak: 0,
    events: [
      {
        eventKey: "e1",
        kind: "monster",
        order: 0,
        status: "pending",
        title: "巨钳海蟹",
        description: "一只巨钳海蟹挡住了去路",
        monster: { key: "crab_king", name: "巨钳海蟹", hp: 3, maxHp: 3, art: "crab", flavor: "咔嚓", damage: 1 },
        coinsReward: 10,
        xpReward: 5,
        itemReward: null,
        question: { index: 0, wordId: 1, mode: "en2zh", isNew: true, word: "apple", meaning: "苹果", options: ["苹果", "香蕉", "橙子", "葡萄"] },
        questionIndex: 0,
        questionCount: 1,
        answeredCount: 0,
      },
    ],
  };
}

function findButton(container: HTMLElement, text: string): HTMLButtonElement {
  const btn = [...container.querySelectorAll("button")].find((b) => b.textContent?.includes(text));
  if (!btn) throw new Error(`找不到按钮：${text}`);
  return btn as HTMLButtonElement;
}

async function flush() {
  await act(async () => {
    await new Promise((r) => setTimeout(r, 0));
  });
  await act(async () => {
    await new Promise((r) => setTimeout(r, 0));
  });
}

describe("WorldMap 领取任务后能量茶立即更新 (#17)", () => {
  let container: HTMLElement;
  let root: Root;

  beforeEach(() => {
    vi.clearAllMocks();
    window.localStorage.setItem(MODE_KEY, "classic");
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    container.remove();
  });

  async function renderMap(initial: MapState) {
    await act(async () => {
      root.render(createElement(ToastProvider, null, createElement(WorldMap, { initial })));
    });
  }

  it("领取任务后能量茶立即出现，无需刷新；toast 仍提示“获得道具 ×1”", async () => {
    const claimedQuest = { ...spellNet, claimed: true, claimable: false, progress: 2 };
    mocks.claimQuestAction.mockResolvedValue({
      ok: true,
      data: {
        quests: [claimedQuest],
        coins: 55,
        xp: 30,
        item: "energy_tea",
        leveledUp: false,
        ownedItems: [{ key: "energy_tea", qty: 1 }],
      },
    });

    await renderMap(makeInitial());
    expect(container.textContent).not.toContain("使用能量茶");
    expect(mocks.claimQuestAction).not.toHaveBeenCalled();

    await act(async () => {
      findButton(container, "领取").click();
    });
    await flush();

    expect(mocks.claimQuestAction).toHaveBeenCalledWith("q_spell_net");
    // 能量茶数量立即更新：使用能量茶选项出现（无需刷新）
    expect(container.textContent).toContain("使用能量茶");
    // toast 表述不变
    expect(container.textContent).toContain("获得道具 ×1");
    expect(container.textContent).toContain("任务奖励 +55 金币 +30 XP");
  });

  it("远征中领取后退出远征，能量茶数量正确", async () => {
    const afterExit = makeInitial({
      active: null,
      ownedItems: [{ key: "energy_tea", qty: 2 }],
      quests: [{ ...spellNet, claimed: true, claimable: false }],
    });
    mocks.getMapStateAction.mockResolvedValue({ ok: true, data: afterExit });

    await renderMap(makeInitial({ active: makeExpedition() }));
    // 远征进行中：地图不在屏上
    expect(container.textContent).not.toContain("使用能量茶");

    await act(async () => {
      const exit = container.querySelector('button[aria-label="退出探索"]');
      if (!exit) throw new Error("找不到退出探索按钮");
      (exit as HTMLButtonElement).click();
    });
    await flush();

    expect(mocks.getMapStateAction).toHaveBeenCalled();
    // 退出远征后地图重新出现，且能量茶数量已按服务端最新状态更新
    expect(container.textContent).toContain("使用能量茶");
    expect(container.textContent).toContain("已领取");
  });
});
