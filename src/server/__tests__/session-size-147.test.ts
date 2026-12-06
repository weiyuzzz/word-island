import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { sql } from "drizzle-orm";
import { db, pool } from "@/db";
import { studySessions } from "@/db/schema";
import { eq } from "drizzle-orm";
import { createUserAccount } from "../auth";
import { ensureSeeded, resetSeededFlagForTest } from "../player";
import { __setUserForTest } from "../test-session";
import { createSession } from "../study";
import { answerAction, finishSessionAction } from "../actions";
import { importWords } from "../vocab";

async function resetDb() {
  await ensureSeeded();
  await db.execute(sql`truncate table review_logs, word_progress, study_sessions, daily_stats, task_claims, achievements, buildings, words, decks, players, sessions, users restart identity cascade`);
  resetSeededFlagForTest();
  __setUserForTest(null);
}

describe("Issue #147：150 题会话可完整答完并正常结算", () => {
  beforeEach(async () => {
    await resetDb();
    await ensureSeeded();
    const user = await createUserAccount("tester", "test123456");
    __setUserForTest(user.id);
  });

  afterAll(async () => {
    await resetDb();
    await pool.end();
  });

  it("size=150 的会话：第 100/101/150 题经 answerAction 正常作答，结算 completed=true 且有完成奖励", async () => {
    // 内置词库只有 130 词，补 40 个额外词，保证能凑满 150 题
    const extra = Array.from({ length: 40 }, (_, i) => ({
      word: `extra${String(i).padStart(3, "0")}`,
      meaning: `额外词${String(i).padStart(3, "0")}`,
      pos: "n.",
    }));
    const imported = await importWords({ deckId: null, newDeckName: "补题词库", text: JSON.stringify(extra), format: "json" });
    expect(imported.imported).toBe(40);

    const session = await createSession({ deckId: null, kind: "mixed", size: 150 });
    expect(session.total).toBe(150);
    expect(session.questions).toHaveLength(150);

    const [stored] = await db.select().from(studySessions).where(eq(studySessions.id, session.id));
    expect(stored.questions).toHaveLength(150);

    // 经真实入口 answerAction（走 schemas.answer zod 校验）逐题作答；
    // 旧上限 max(99) 下 index=100 起返回 ok=false（参数校验失败）
    for (let i = 0; i < 150; i++) {
      const res = await answerAction({ sessionId: session.id, index: i, answer: stored.questions[i].correct, responseMs: 1000, usedHint: false });
      expect(res.ok).toBe(true);
      if (!res.ok) throw new Error(`第 ${i + 1} 题 answerAction 失败：${res.error}`);
      expect(res.data.correct).toBe(true);
      expect(res.data.alreadyAnswered).toBe(false);
      if (i === 99 || i === 100 || i === 149) {
        // 边界题：旧上限 99 的分界点（index 99 最后一道可答题，100 第一道被拒题）与末题
        expect(res.ok).toBe(true);
      }
    }

    const summary = await finishSessionAction(session.id);
    expect(summary.ok).toBe(true);
    if (!summary.ok) throw new Error(`结算失败：${summary.error}`);
    expect(summary.data.total).toBe(150);
    expect(summary.data.answered).toBe(150);
    expect(summary.data.correct).toBe(150);
    expect(summary.data.completed).toBe(true);
    // 完成奖励：基础 +10，正确率 100%（≥80%）+8，全部答对 +10，共 28
    expect(summary.data.bonusCoins).toBe(28);
    expect(summary.data.bonusXp).toBe(33);
  });
});
