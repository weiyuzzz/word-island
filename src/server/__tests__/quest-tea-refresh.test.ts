import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { eq, sql } from "drizzle-orm";
import { db, pool } from "@/db";
import { playerQuests } from "@/db/schema";
import { createUserAccount } from "../auth";
import { ensureSeeded, resetSeededFlagForTest } from "../player";
import { __setUserForTest } from "../test-session";
import { getMapState } from "../exploration";
import { claimQuest } from "../quests";

async function resetDb() {
  await ensureSeeded();
  await db.execute(sql`truncate table review_logs, word_progress, study_sessions, daily_stats, task_claims, achievements, buildings, words, decks, players, explorations, exploration_events, player_quests, inventory, purchases, region_progress, sessions, users restart identity cascade`);
  resetSeededFlagForTest();
  __setUserForTest(null);
}

describe("领取任务后能量茶立即更新 (#17)", () => {
  let userId = 0;

  beforeAll(async () => {
    await resetDb();
    await ensureSeeded();
    const user = await createUserAccount("teatester", "test123456");
    userId = user.id;
    __setUserForTest(user.id);
  });

  afterAll(async () => {
    await resetDb();
    await pool.end();
  });

  it("claimQuest 返回 ownedItems，且 getMapState 返回真实数量（不是 0）", async () => {
    // q_spell_net：完成 2 次拼写挑战，奖励能量茶 ×1
    await db.insert(playerQuests).values({ userId, questKey: "q_spell_net", npcKey: "fisherman", target: 2, progress: 2 });
    const before = await getMapState();
    expect(before.ownedItems.some((i) => i.key === "energy_tea")).toBe(false);

    const res = await claimQuest("q_spell_net");
    expect(res.item).toBe("energy_tea");
    expect(res.ownedItems).toContainEqual({ key: "energy_tea", qty: 1 });

    // 退出远征时前端靠 getMapStateAction 刷新：数量必须是真实值
    const after = await getMapState();
    expect(after.ownedItems).toContainEqual({ key: "energy_tea", qty: 1 });
  });

  it("领取无道具奖励的任务后，ownedItems 保持不变", async () => {
    // q_catch_words：答对 3 道题，无道具奖励。注意前一个测试里
    // claimQuest 已通过 unlockQuestsForNpc 顺带解锁了同 NPC 的该任务
    // （progress 为 0），所以这里用 update 把进度补到可领取。
    await db
      .update(playerQuests)
      .set({ progress: 3 })
      .where(eq(playerQuests.questKey, "q_catch_words"));
    const res = await claimQuest("q_catch_words");
    expect(res.item).toBeNull();
    expect(res.ownedItems).toContainEqual({ key: "energy_tea", qty: 1 });
  });
});
