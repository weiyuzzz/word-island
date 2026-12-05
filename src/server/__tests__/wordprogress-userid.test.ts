import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { eq, sql } from "drizzle-orm";
import { db, pool } from "@/db";
import { explorationEvents, studySessions, wordProgress, words } from "@/db/schema";
import { createUserAccount } from "../auth";
import { ensureSeeded, resetSeededFlagForTest } from "../player";
import { __setUserForTest } from "../test-session";
import { createSession, submitAnswer } from "../study";
import { resolveEvent, startExploration } from "../exploration";
import type { EventPayload } from "@/lib/game/model";

async function resetDb() {
  await ensureSeeded();
  await db.execute(
    sql`truncate table review_logs, word_progress, study_sessions, daily_stats, task_claims, achievements, buildings, words, decks, players, explorations, exploration_events, player_quests, inventory, purchases, region_progress, article_deliveries, article_highlights, article_notes, island_raids, articles, word_audio, sessions, users restart identity cascade`,
  );
  resetSeededFlagForTest();
  __setUserForTest(null);
}

describe("wordProgress 查询按用户过滤（#26）", () => {
  beforeAll(async () => {
    await resetDb();
    await ensureSeeded();
  });

  afterAll(async () => {
    await resetDb();
    await pool.end();
  });

  it("学习会话：伪造会话引用他人单词时拒绝作答，不碰他人的进度行", async () => {
    const userB = await createUserAccount("wp_b1", "test123456");
    const userA = await createUserAccount("wp_a1", "test123456");

    // B 的真实会话：题目全部引用 B 自己的单词
    __setUserForTest(userB.id);
    const bSession = await createSession({ deckId: null, kind: "mixed", size: 5 });
    const [bStored] = await db.select().from(studySessions).where(eq(studySessions.id, bSession.id));
    expect(bStored.questions.length).toBe(5);
    const targetWordId = bStored.questions[0].wordId;

    // 伪造一个属于 A 的会话，但题目照抄 B 的会话（wordId 属于 B）
    const [forged] = await db
      .insert(studySessions)
      .values({ userId: userA.id, deckId: null, deckName: "全部词库", kind: "mixed", questions: bStored.questions, total: bStored.questions.length })
      .returning({ id: studySessions.id });

    __setUserForTest(userA.id);
    await expect(
      submitAnswer({ sessionId: forged.id, index: 0, answer: bStored.questions[0].correct, responseMs: 1000, usedHint: false }),
    ).rejects.toThrow("单词已被删除");

    // B 的进度行不受影响：该词没有任何 wordProgress 行（修复前会在此插入一条 userId=A 的行）
    const rows = await db.select().from(wordProgress).where(eq(wordProgress.wordId, targetWordId));
    expect(rows).toHaveLength(0);
  });

  it("探索事件：篡改事件 payload 引用他人单词时拒绝结算，不碰他人的进度行", async () => {
    const userB = await createUserAccount("wp_b2", "test123456");
    const userA = await createUserAccount("wp_a2", "test123456");
    const [wordB] = await db.select().from(words).where(eq(words.userId, userB.id)).limit(1);
    expect(wordB).toBeTruthy();

    __setUserForTest(userA.id);
    const run = await startExploration("beach", false);
    const [event] = await db.select().from(explorationEvents).where(eq(explorationEvents.explorationId, run.id)).limit(1);
    expect(event).toBeTruthy();

    // 篡改事件 payload：把第 0 题的 wordId 换成 B 的单词
    const payload = event.payload as EventPayload;
    expect(payload.questions.length).toBeGreaterThan(0);
    payload.questions[0].wordId = wordB.id;
    await db.update(explorationEvents).set({ payload }).where(eq(explorationEvents.id, event.id));

    await expect(
      resolveEvent({ eventKey: event.eventKey, questionIndex: 0, answer: payload.questions[0].correct, responseMs: 500 }),
    ).rejects.toThrow("单词已被删除");

    const rows = await db.select().from(wordProgress).where(eq(wordProgress.wordId, wordB.id));
    expect(rows).toHaveLength(0);
  });
});
