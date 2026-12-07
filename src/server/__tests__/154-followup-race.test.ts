import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { eq, sql } from "drizzle-orm";
import { db, pool } from "@/db";
import { studySessions, wordProgress, words } from "@/db/schema";
import { createUserAccount } from "../auth";
import { exportProgress, importProgress } from "../backup";
import { ensureSeeded, resetSeededFlagForTest } from "../player";
import { __setUserForTest } from "../test-session";
import { setFamiliarity, submitAnswer } from "../study";
import type { ProgressBackup, QuestionRecord } from "@/lib/types";

/**
 * #154 后续：setFamiliarity / backup.ts 恢复写入的残留竞态。
 * - setFamiliarity 的无行插入是全库唯一没有 onConflict 的 wordProgress 插入，
 *   且不锁单词行（#154 只给 submitAnswer/resolveEvent 补了单词行锁）——
 *   并发下第二路插入撞 wordId 唯一键报 23505。
 * - backup.ts importProgress 第 4 步盲写 upsert，不读行、不锁行——与并发的
 *   submitAnswer/setFamiliarity 交错时可能产生非串行化结果（答题方按空 prev
 *   计算后覆盖刚恢复的快照行）或撞上 setFamiliarity 的裸插入。
 */
async function resetDb() {
  await ensureSeeded();
  await db.execute(
    sql`truncate table review_logs, word_progress, study_sessions, daily_stats, task_claims, achievements, buildings, words, decks, players, explorations, exploration_events, player_quests, inventory, purchases, region_progress, article_deliveries, article_highlights, article_notes, island_raids, articles, word_audio, sessions, users restart identity cascade`,
  );
  resetSeededFlagForTest();
  __setUserForTest(null);
}

async function progressOf(wordId: number) {
  const [p] = await db.select().from(wordProgress).where(eq(wordProgress.wordId, wordId));
  return p ?? null;
}

/** 找一个还没有进度行的词（全新未学） */
async function freshWord() {
  const rows = await db
    .select({ id: words.id, word: words.word, wordKey: words.wordKey, meaning: words.meaning })
    .from(words)
    .leftJoin(wordProgress, eq(wordProgress.wordId, words.id))
    .where(sql`${wordProgress.id} is null`)
    .orderBy(words.id)
    .limit(1);
  if (!rows[0]) throw new Error("没有可用的全新单词");
  return rows[0];
}

/** 一次取 n 个还没有进度行的词（逐个 freshWord 会在插行前重复取到同一词） */
async function freshWords(n: number) {
  const rows = await db
    .select({ id: words.id, word: words.word, wordKey: words.wordKey, meaning: words.meaning })
    .from(words)
    .leftJoin(wordProgress, eq(wordProgress.wordId, words.id))
    .where(sql`${wordProgress.id} is null`)
    .orderBy(words.id)
    .limit(n);
  if (rows.length < n) throw new Error(`全新单词不足：要 ${n} 只有 ${rows.length}`);
  return rows;
}

/** 导出后解析备份对象（exportProgress 返回 { filename, content, mime }） */
async function exportBackup(): Promise<ProgressBackup> {
  const { content } = await exportProgress();
  return JSON.parse(content) as ProgressBackup;
}
async function insertEn2zhSession(userId: number, wordId: number, meaning: string) {
  const question: QuestionRecord = {
    wordId,
    mode: "en2zh",
    options: [meaning, "___not-this___"],
    correct: meaning,
    prompt: null,
    isNew: true,
    answered: false,
    wasCorrect: null,
  };
  const [session] = await db
    .insert(studySessions)
    .values({ userId, deckId: null, deckName: "全部词库", kind: "mixed", questions: [question], total: 1 })
    .returning({ id: studySessions.id });
  return { sessionId: session.id, question };
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe("#154 后续：setFamiliarity / 备份恢复的残留竞态", () => {
  let testerId = 0;

  beforeEach(async () => {
    await resetDb();
    await ensureSeeded();
    const user = await createUserAccount("followup154", "test123456");
    testerId = user.id;
    __setUserForTest(user.id);
    // 预热连接池：冷池时新建连接耗时 > setFamiliarity 这类短事务本身，并发事务
    // 会被建连接串行化、掩盖竞态（实测：不预热时 6 路裸插入 6/6 通过，预热后
    // 3–5 路报 23505）。先并行跑 10 条查询把池打满，再测并发。
    await Promise.all(Array.from({ length: 10 }, () => db.execute(sql`select 1`)));
  });

  afterAll(async () => {
    await resetDb();
    await pool.end();
  });

  it("T1：同一词 6 路并发 setFamiliarity（熟悉），无进度行时都不报错、只留一行 known=true", async () => {
    const w = await freshWord();
    expect(await progressOf(w.id)).toBeNull();
    const results = await Promise.allSettled(Array.from({ length: 6 }, () => setFamiliarity(w.id, "familiar")));
    const rejected = results.filter((r) => r.status === "rejected") as PromiseRejectedResult[];
    expect(rejected).toEqual([]);
    const rows = await db.select().from(wordProgress).where(eq(wordProgress.wordId, w.id));
    expect(rows).toHaveLength(1);
    expect(rows[0].known).toBe(true);
  }, 20000);

  it("T2：submitAnswer 与 setFamiliarity 并发（无进度行），5 轮都不报错、known 保留", async () => {
    for (let round = 0; round < 5; round++) {
      const w = await freshWord();
      const { sessionId, question } = await insertEn2zhSession(testerId, w.id, w.meaning);
      const results = await Promise.allSettled([
        submitAnswer({ sessionId, index: 0, answer: question.correct, responseMs: 1500, usedHint: false }),
        setFamiliarity(w.id, "familiar"),
      ]);
      const rejected = results.filter((r) => r.status === "rejected") as PromiseRejectedResult[];
      expect(rejected).toEqual([]);
      const after = await progressOf(w.id);
      expect(after).not.toBeNull();
      expect(after!.known).toBe(true);
      // 两个合法的串行结果（取决于谁先拿到单词行锁）：
      // - 先答题：submitAnswer 插行 correctCount=1，随后标熟悉置 known=true；
      // - 先标熟悉：行已是 known=true，submitAnswer 按 #98/#152 口径把已知词作答
      //   当作纯练习（practiceOnly），不更新 SRS、不计 correctCount。
      // 两种都是串行等价的正确结果——断言 correctCount ∈ {0,1} 而非恒为 1。
      expect([0, 1]).toContain(after!.correctCount);
    }
  }, 30000);

  it("T3：备份恢复与 setFamiliarity 并发（无进度行），3 轮都不报错、只留一行", async () => {
    for (let round = 0; round < 3; round++) {
      // 每轮先清进度行（复用同一批词：全库种子词共 130 个，61×3 轮不够用）。
      // 25 个词的进度行：目标词在 wordProgress 数组首位（恢复先写它），其余 24 行
      // 拖长第 4 步循环，放大与 setFamiliarity 的交错窗口
      await db.delete(wordProgress);
      const picked = await freshWords(25);
      const target = picked[0];
      const others = picked.slice(1);
      const allIds = picked.map((p) => p.id);
      for (const wordId of allIds) {
        await db.insert(wordProgress).values({
          userId: testerId,
          wordId,
          status: "learning",
          proficiency: 10,
          streak: 1,
          correctCount: wordId === target.id ? 5 : 1,
          wrongCount: 0,
          known: false,
        });
      }
      const backup = await exportBackup();
      // 目标词必须在恢复数组首位；其余行顺序不限（wp 与 backup.wordProgress 同一数组引用）
      expect(backup.wordProgress).toBeDefined();
      const wp = backup.wordProgress ?? [];
      wp.sort((a, b) => (a.wordKey === target.wordKey ? -1 : b.wordKey === target.wordKey ? 1 : 0));
      expect(wp[0]?.wordKey).toBe(target.wordKey);
      await db.delete(wordProgress).where(eq(wordProgress.wordId, target.id));
      for (const o of others) await db.delete(wordProgress).where(eq(wordProgress.wordId, o.id));

      const importP = importProgress(backup);
      await sleep(150); // 让恢复先进入第 4 步循环（目标词已写入、事务未提交）
      const famP = setFamiliarity(target.id, "familiar");
      const results = await Promise.allSettled([importP, famP]);
      const rejected = results.filter((r) => r.status === "rejected") as PromiseRejectedResult[];
      expect(rejected).toEqual([]);
      const rows = await db.select().from(wordProgress).where(eq(wordProgress.wordId, target.id));
      expect(rows).toHaveLength(1);
    }
  }, 60000);

  it("T4：备份恢复写进度行时会锁单词行——外部持有单词行锁时恢复必须阻塞", async () => {
    const target = await freshWord();
    await db.insert(wordProgress).values({
      userId: testerId,
      wordId: target.id,
      status: "learning",
      proficiency: 10,
      streak: 1,
      correctCount: 5,
      wrongCount: 0,
      known: false,
    });
    const backup = await exportBackup();
    expect(backup.wordProgress).toBeDefined();
    const wp = backup.wordProgress ?? [];
    wp.sort((a, b) => (a.wordKey === target.wordKey ? -1 : b.wordKey === target.wordKey ? 1 : 0));
    expect(wp[0]?.wordKey).toBe(target.wordKey);

    // 外部事务持有目标单词行 FOR UPDATE：修复后恢复到第 4 步时必须阻塞于此锁
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      await client.query("SELECT id FROM words WHERE id = $1 FOR UPDATE", [target.id]);
      let done = false;
      const importP = importProgress(backup).then(
        (s) => {
          done = true;
          return s;
        },
        (e) => {
          done = true;
          throw e;
        },
      );
      await sleep(1500);
      expect(done).toBe(false);
      await client.query("COMMIT");
      const summary = await importP;
      expect(summary.wordProgress).toBeGreaterThanOrEqual(1);
      const after = await progressOf(target.id);
      expect(after?.correctCount).toBe(5);
    } finally {
      client.release();
    }
  }, 20000);
});
