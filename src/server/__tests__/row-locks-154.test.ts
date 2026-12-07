import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { and, eq, sql } from "drizzle-orm";
import { db, pool } from "@/db";
import { explorationEvents, explorations, studySessions, wordProgress } from "@/db/schema";
import { createUserAccount } from "../auth";
import { ensureSeeded, resetSeededFlagForTest } from "../player";
import { __setUserForTest } from "../test-session";
import { createSession, submitAnswer } from "../study";
import { resolveEvent, startExploration } from "../exploration";
import type { EventPayload } from "@/lib/game/model";
import type { QuestionRecord } from "@/lib/types";

async function resetDb() {
  // 测试库可能还没有表（首次运行），先建表再清空
  await ensureSeeded();
  await db.execute(sql`truncate table review_logs, word_progress, study_sessions, daily_stats, task_claims, achievements, buildings, words, decks, players, explorations, exploration_events, player_quests, inventory, purchases, region_progress, sessions, users restart identity cascade`);
  resetSeededFlagForTest();
  __setUserForTest(null);
}

async function getProgress(wordId: number) {
  const [row] = await db.select().from(wordProgress).where(eq(wordProgress.wordId, wordId));
  return row ?? null;
}

/** 用同一题再建 n 个学习会话（模拟双标签页同时打开同一词），返回会话 id 列表。 */
async function cloneSessions(userId: number, question: QuestionRecord, n: number): Promise<number[]> {
  const ids: number[] = [];
  for (let i = 0; i < n; i++) {
    const [s] = await db
      .insert(studySessions)
      .values({ userId, deckId: null, deckName: "全部词库", kind: "mixed", questions: [question], total: 1 })
      .returning({ id: studySessions.id });
    ids.push(s.id);
  }
  return ids;
}

describe("行锁：并发作答不丢增量 (#154)", () => {
  let testerId = 0;

  beforeEach(async () => {
    await resetDb();
    await ensureSeeded();
    const user = await createUserAccount("tester", "test123456");
    testerId = user.id;
    __setUserForTest(user.id);
  });

  afterAll(async () => {
    await resetDb();
    await pool.end();
  });

  it("同一词 6 路并发 submitAnswer，已有进度行时 6 次增量都不丢失", async () => {
    const session = await createSession({ deckId: null, kind: "mixed", size: 5 });
    const [stored] = await db.select().from(studySessions).where(eq(studySessions.id, session.id));
    const q0 = stored.questions[0] as QuestionRecord;
    // 已有进度行：correctCount=1，6 次答对后应为 7
    await db.insert(wordProgress).values({
      userId: testerId,
      wordId: q0.wordId,
      status: "learning",
      proficiency: 10,
      streak: 1,
      correctCount: 1,
      wrongCount: 0,
    });
    const extra = await cloneSessions(testerId, q0, 5);
    const ids = [session.id, ...extra];
    const results = await Promise.all(
      ids.map((sessionId) => submitAnswer({ sessionId, index: 0, answer: q0.correct, responseMs: 1500, usedHint: false })),
    );
    expect(results.every((r) => r.correct && !r.alreadyAnswered)).toBe(true);
    const after = await getProgress(q0.wordId);
    expect(after?.correctCount).toBe(7);
  });

  it("同一词 6 路并发 submitAnswer，无进度行时 6 次增量都不丢失（首答插入竞态）", async () => {
    const session = await createSession({ deckId: null, kind: "mixed", size: 5 });
    const [stored] = await db.select().from(studySessions).where(eq(studySessions.id, session.id));
    const q0 = stored.questions[0] as QuestionRecord;
    // 故意不建进度行：6 路都读到“无行”，都走 insert + onConflictDoUpdate
    expect(await getProgress(q0.wordId)).toBeNull();
    const extra = await cloneSessions(testerId, q0, 5);
    const ids = [session.id, ...extra];
    const results = await Promise.all(
      ids.map((sessionId) => submitAnswer({ sessionId, index: 0, answer: q0.correct, responseMs: 1500, usedHint: false })),
    );
    expect(results.every((r) => r.correct && !r.alreadyAnswered)).toBe(true);
    const rows = await db.select().from(wordProgress).where(eq(wordProgress.wordId, q0.wordId));
    expect(rows).toHaveLength(1);
    expect(rows[0].correctCount).toBe(6);
  });

  it("学习会话 + 探索远征同时答同一词，两次增量都不丢失", async () => {
    const run = await startExploration("beach", false);
    const [eventRow] = await db
      .select()
      .from(explorationEvents)
      .where(eq(explorationEvents.explorationId, run.id))
      .orderBy(explorationEvents.id)
      .limit(1);
    const payload = eventRow.payload as EventPayload;
    const q0 = payload.questions[0] as QuestionRecord;
    await db.insert(wordProgress).values({
      userId: testerId,
      wordId: q0.wordId,
      status: "learning",
      proficiency: 10,
      streak: 1,
      correctCount: 1,
      wrongCount: 0,
    });
    const [studySession] = await db
      .insert(studySessions)
      .values({ userId: testerId, deckId: null, deckName: "全部词库", kind: "mixed", questions: [q0], total: 1 })
      .returning({ id: studySessions.id });
    const [a, b] = await Promise.all([
      submitAnswer({ sessionId: studySession.id, index: 0, answer: q0.correct, responseMs: 1500, usedHint: false }),
      resolveEvent({ eventKey: eventRow.eventKey, questionIndex: 0, answer: q0.correct, responseMs: 1200 }),
    ]);
    expect(a.correct).toBe(true);
    expect(b.correct).toBe(true);
    expect(b.alreadyAnswered).toBe(false);
    const after = await getProgress(q0.wordId);
    expect(after?.correctCount).toBe(3);
  });

  it("两场远征同时 resolveEvent 同一词，两次增量都不丢失", async () => {
    const run = await startExploration("beach", false);
    const [eventRow] = await db
      .select()
      .from(explorationEvents)
      .where(eq(explorationEvents.explorationId, run.id))
      .orderBy(explorationEvents.id)
      .limit(1);
    const payload = eventRow.payload as EventPayload;
    const q0 = payload.questions[0] as QuestionRecord;
    await db.insert(wordProgress).values({
      userId: testerId,
      wordId: q0.wordId,
      status: "learning",
      proficiency: 10,
      streak: 1,
      correctCount: 1,
      wrongCount: 0,
    });
    // 第二场远征：status 用 finished 绕开“每用户仅一场 active”部分唯一索引；
    // resolveEvent 不校验远征状态，只按 eventKey 取事件行。
    const [run2] = await db
      .insert(explorations)
      .values({ userId: testerId, regionKey: "beach", status: "finished", totalEvents: 6 })
      .returning({ id: explorations.id });
    const [event2] = await db
      .insert(explorationEvents)
      .values({
        explorationId: run2.id,
        eventKey: "test-154-run2-ev0",
        kind: eventRow.kind,
        position: 0,
        payload: JSON.parse(JSON.stringify(payload)) as EventPayload,
      })
      .returning({ eventKey: explorationEvents.eventKey });
    const [a, b] = await Promise.all([
      resolveEvent({ eventKey: eventRow.eventKey, questionIndex: 0, answer: q0.correct, responseMs: 1200 }),
      resolveEvent({ eventKey: event2.eventKey, questionIndex: 0, answer: q0.correct, responseMs: 1200 }),
    ]);
    expect(a.correct).toBe(true);
    expect(b.correct).toBe(true);
    const after = await getProgress(q0.wordId);
    expect(after?.correctCount).toBe(3);
  });
});
