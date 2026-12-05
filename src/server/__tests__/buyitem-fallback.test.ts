import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { eq, sql } from "drizzle-orm";
import { db, pool } from "@/db";
import { inventory, players } from "@/db/schema";
import { createUserAccount } from "../auth";
import { ensureSeeded, resetSeededFlagForTest } from "../player";
import { __setUserForTest } from "../test-session";
import { buyItem, getShopState } from "../quests";

// MF-1（#28 评审 must-fix）兜底路径测试：buyItem 事务提交后，getShopState()
// 重读因瞬时 DB 故障失败时，buyItem 不得抛错，必须用事务内快照兜底返回成功。
//
// 模拟方式：getShopState() 内部调 currentUserId() 取当前用户，而 buyItem 开头
// 也调一次 currentUserId()，一次 buyItem 内恰好两次。把 ../session 的
// currentUserId 换成计数 mock，让第 2 次调用抛错，即精确模拟“事务已提交、
// 重读失败”。同模块内的 getShopState 无法直接 mock，但它走 ./session 跨模块
// 导入，因此 mock ../session 可以拦截到。
const readFailControl = vi.hoisted(() => ({ failAtCall: 0, callCount: 0 }));

vi.mock("../session", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../session")>();
  return {
    ...actual,
    currentUserId: async (...args: Parameters<typeof actual.currentUserId>) => {
      readFailControl.callCount += 1;
      if (readFailControl.failAtCall > 0 && readFailControl.callCount === readFailControl.failAtCall) {
        throw new Error("模拟重读失败：DB 瞬时故障");
      }
      return actual.currentUserId(...args);
    },
  };
});

async function resetDb() {
  await ensureSeeded();
  await db.execute(sql`truncate table review_logs, word_progress, study_sessions, daily_stats, task_claims, achievements, buildings, words, decks, players, explorations, exploration_events, player_quests, inventory, purchases, region_progress, sessions, users restart identity cascade`);
  resetSeededFlagForTest();
  __setUserForTest(null);
}

describe("buyItem 提交后重读失败兜底（#28 MF-1）", () => {
  beforeEach(async () => {
    await resetDb();
    await ensureSeeded();
    const user = await createUserAccount("tester", "test123456");
    __setUserForTest(user.id);
    await db.execute(sql`update players set coins = 5000, xp = 1200`);
    readFailControl.failAtCall = 0;
    readFailControl.callCount = 0;
  });

  afterAll(async () => {
    await resetDb();
    await pool.end();
  });

  it("重读失败时仍返回成功，coins/qty/owned 与库内已提交状态一致", async () => {
    // 先正常买 1 个能量茶，qty=1
    const first = await buyItem("energy_tea");
    expect(first.qty).toBe(1);
    expect(first.owned.some((o) => o.key === "energy_tea" && o.qty === 1)).toBe(true);

    // 武装 mock：下一次 buyItem 内的第 2 次 currentUserId 调用（即 getShopState
    // 重读时）抛错，模拟提交后瞬时 DB 故障
    readFailControl.callCount = 0;
    readFailControl.failAtCall = 2;
    const bought = await buyItem("energy_tea");

    // 兜底返回成功，不抛错；qty/owned/item 均为事务内快照的正确值
    expect(bought.qty).toBe(2);
    expect(bought.coins).toBe(5000 - 80 * 2);
    expect(bought.item.key).toBe("energy_tea");
    expect(bought.item.owned).toBe(2);
    expect(bought.owned.some((o) => o.key === "energy_tea" && o.qty === 2)).toBe(true);

    // 库内状态：只扣了一次费（第二次购买），没有重复扣费
    const [tea] = await db.select().from(inventory).where(eq(inventory.itemKey, "energy_tea"));
    expect(tea.qty).toBe(2);
    const [player] = await db.select().from(players);
    expect(player.coins).toBe(5000 - 80 * 2);

    // 故障是瞬时的：解除 mock 后重读正常，且与兜底返回一致
    readFailControl.failAtCall = 0;
    const shop = await getShopState();
    expect(shop.coins).toBe(5000 - 80 * 2);
    expect(shop.owned.some((o) => o.key === "energy_tea" && o.qty === 2)).toBe(true);
    expect(shop.items.find((i) => i.key === "energy_tea")?.owned).toBe(2);
  });

  it("唯一物品重读失败时兜底返回 owned=1，重试不再重复扣费", async () => {
    readFailControl.callCount = 0;
    readFailControl.failAtCall = 2;
    const bought = await buyItem("sailboat");
    expect(bought.qty).toBe(1);
    expect(bought.item.owned).toBe(1);
    expect(bought.owned.some((o) => o.key === "sailboat" && o.qty === 1)).toBe(true);
    expect(bought.coins).toBe(5000 - 600);

    // 用户重试唯一物品时应报“已经拥有”，而不是再次扣费或成功
    readFailControl.failAtCall = 0;
    await expect(buyItem("sailboat")).rejects.toThrow("已经拥有");
    const [player] = await db.select().from(players);
    expect(player.coins).toBe(5000 - 600);
  });
});
