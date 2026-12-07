import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { eq, sql } from "drizzle-orm";
import { db, pool } from "@/db";
import { islandRaids, players, studySessions, wordProgress, words } from "@/db/schema";
import { createUserAccount } from "../auth";
import { exportProgress, importProgress } from "../backup";
import { ensureSeeded, resetSeededFlagForTest } from "../player";
import { ensureTodayRaid, getRaidDetail, resolveRaidWave } from "../island-raid";
import { __setUserForTest } from "../test-session";
import { setFamiliarity, submitAnswer } from "../study";
import type { ProgressBackup, QuestionRecord } from "@/lib/types";

/**
 * #154 后续：setFamiliarity / backup.ts 恢复写入的残留竞态，及复审的两项必修：
 * - setFamiliarity 的无行插入曾是全库唯一没有 onConflict 的 wordProgress 插入，
 *   且不锁单词行（#154 只给 submitAnswer/resolveEvent 补了单词行锁）——
 *   并发下第二路插入撞 wordId 唯一键报 23505（现已补单词行锁 + onConflict 兜底）。
 * - backup.ts importProgress 第 4 步盲写 upsert，不读行、不锁行——与并发的
 *   submitAnswer/setFamiliarity 交错时可能产生非串行化结果（答题方按空 prev
 *   计算后覆盖刚恢复的快照行）或撞上 setFamiliarity 的裸插入。
 * - 复审必修 1（死锁）：importProgress 曾在第 1 步写玩家行（持玩家行锁到事务
 *   结束）再在第 4 步取单词行锁，与作答/探索的 单词行→玩家行 顺序倒置；
 *   现玩家写移到事务末尾（T6 锁定该顺序）。
 * - 复审必修 2：resolveRaidWave 曾是不锁单词行的 wordProgress 写者；
 *   现按 单词行 → 保卫战行 → 进度行 → 玩家行 加锁（T5 锁定该锁存在）。
 * - 第二轮复审 MF-1：peek 与加锁之间波次单词被改写时，兜底分支曾在已持
 *   保卫战行锁的情况下补锁新单词行，倒置锁顺序构成三事务死锁；现抛可重
 *   试错误、不再补锁（T7 锁定该行为）。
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
    // 守卫测试（guard-only）：sleep(150) 的交错窗口不保证真的撞上——恢复走到
    // 第 4 步前标熟悉往往已完成（修复前它也通过，见运行记录）。它只保证两者
    // 并发不报错；插入竞态的确定性证明是 T1，恢复锁单词行的确定性证明是 T4。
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

  it("T5：保卫战答错写进度行时会锁单词行——外部持有单词行锁时 resolveRaidWave 必须阻塞", async () => {
    const raid = await ensureTodayRaid(testerId);
    expect(raid).not.toBeNull();
    const detail = await getRaidDetail(raid!.id);
    expect(detail.status).toBe("active");
    const wave = detail.waves[0];
    expect(wave).toBeDefined();
    const targetId = wave!.wordId;
    const before = await progressOf(targetId);
    const wrongIndex = (wave!.correctIndex + 1) % wave!.options.length;

    // 外部事务持有目标单词行 FOR SHARE：修复后保卫战在读进度行前必须先锁
    // 单词行 FOR UPDATE（锁顺序 单词行 → 保卫战行 → 进度行 → 玩家行），
    // FOR UPDATE 与 FOR SHARE 冲突，故必须阻塞于此锁。
    // 注意不能用 FOR UPDATE 持有：进度 upsert 的外键检查本身会对单词行取
    // FOR KEY SHARE，也会被 FOR UPDATE 挡住——那样修复前测试也会“通过”
    // （实测：失败前验证时 T5 用 FOR UPDATE 持有在未修复代码上通过了）；
    // 而 FOR KEY SHARE 与 FOR SHARE 不冲突，只有修好的 FOR UPDATE 会被
    // FOR SHARE 挡住，本测试因此能真正区分修复前/后。
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      await client.query("SELECT id FROM words WHERE id = $1 FOR SHARE", [targetId]);
      let done = false;
      const raidP = resolveRaidWave(raid!.id, 0, wrongIndex).then(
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
      const result = await raidP;
      expect(result.hit).toBe(false);
      const after = await progressOf(targetId);
      expect(after).not.toBeNull();
      expect(after!.wrongCount).toBe((before?.wrongCount ?? 0) + 1);
    } finally {
      client.release();
    }
  }, 20000);

  it("T6：恢复写玩家行在事务末尾——外部持有玩家行锁时，恢复必须先走到第 4 步（持单词行锁）再阻塞", async () => {
    // 锁顺序的确定性回归测试（复审必修 1）：若玩家写仍在第 1 步，恢复会在取
    // 任何单词行锁之前就阻塞在玩家行锁上，pg_locks 里看不到它持有单词表的
    // RowShareLock——本测试在修复前失败、修复后通过。真正的双事务死锁交错
    // 无法用确定性测试复现（依赖时序），本测试锁定的是死锁的前提：玩家写发
    // 生在第 4 步之后（恢复已持单词行锁），与作答/探索的 单词行→玩家行
    // 顺序一致。
    // 玩家行预置一个可识别的值（coins=777），恢复后应原样写回，证明移到末尾
    // 的玩家写确实执行了。
    await db.delete(players).where(eq(players.userId, testerId));
    await db.insert(players).values({ userId: testerId, coins: 777 });
    // 恢复第 4 步要有可写的进度行：给一个全新词插一行进度（与 T4 同款搭建；
    // 新注册用户已接管种子词库，故备份里含该词的词库与进度行）。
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
    expect(backup.player?.coins).toBe(777);
    expect(backup.wordProgress?.length).toBeGreaterThan(0);

    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      const { rows: pidRows } = await client.query("SELECT pg_backend_pid() AS pid");
      const selfPid = pidRows[0].pid as number;
      await client.query("SELECT id FROM players WHERE user_id = $1 FOR UPDATE", [testerId]);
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
      // 轮询：等恢复持有单词表的 RowShareLock（第 4 步的 FOR UPDATE 取行锁
      // 时在表级加 RowShareLock；注意第 4 步 upsert 的 FK 检查与第 6 步
      // reviewLogs 的 FK 检查也会在 words 表上加 RowShareLock，所以表锁
      // 本身不是第 4 步独有的——真正锁定阻塞点的是下面 Lock-wait +
      // done === false 的组合：恢复已越过第 4 步、正阻塞在末尾的玩家写上。
      // 第 3 步无新词时只有普通 SELECT，表级只是 AccessShareLock）。注意：
      // 不要查 pg_locks 的 tuple 锁——已授权的 FOR UPDATE 元组锁不进锁管理
      // 器，pg_locks 里查不到（实测验证）。
      let wordsLocked = false;
      for (let i = 0; i < 50; i++) {
        const { rows } = await db.execute(
          sql`select count(*)::int as n from pg_locks where locktype = 'relation' and relation = 'words'::regclass and mode = 'RowShareLock' and granted and pid <> ${selfPid}`,
        );
        if ((rows[0] as { n: number }).n >= 1) {
          wordsLocked = true;
          break;
        }
        await sleep(100);
      }
      expect(wordsLocked).toBe(true);
      expect(done).toBe(false);
      // 恢复确实在等锁（而非单纯跑得慢）：应有一个其他后端处于 Lock 等待。
      const { rows: waitRows } = await db.execute(
        sql`select count(*)::int as n from pg_stat_activity where wait_event_type = 'Lock' and pid <> ${selfPid}`,
      );
      expect((waitRows[0] as { n: number }).n).toBeGreaterThanOrEqual(1);
      await client.query("COMMIT");
      const summary = await importP;
      expect(summary.wordProgress).toBeGreaterThanOrEqual(1);
      const [player] = await db.select().from(players).where(eq(players.userId, testerId));
      expect(player?.coins).toBe(777);
    } finally {
      client.release();
    }
  }, 30000);

  it("T7：保卫战波次单词在 peek 与加锁之间被改写——resolveRaidWave 应抛可重试错误而非补锁", async () => {
    // MF-1 回归测试（第二轮复审）：兜底分支曾在已持保卫战行锁的情况下补锁
    // 新单词行，倒置锁顺序（单词行 → 保卫战行 → 单词行），与持新单词行锁
    // 的恢复事务构成三事务死锁。现改为抛错重试，不再补锁。
    // 确定性窗口（仿 T5）：外部持有旧单词行 FOR UPDATE，resolveRaidWave
    // 在 peek 之后、取单词行锁处阻塞；此时直接改写本场 waves（模拟恢复
    // 第 8 步的改写），再放行——锁后重读必然看到新单词，触发 mismatch。
    const raid = await ensureTodayRaid(testerId);
    expect(raid).not.toBeNull();
    const detail = await getRaidDetail(raid!.id);
    expect(detail.status).toBe("active");
    const wave = detail.waves[0];
    expect(wave).toBeDefined();
    const oldWordId = wave!.wordId;
    const wrongIndex = (wave!.correctIndex + 1) % wave!.options.length;
    const newWord = await freshWord();
    expect(newWord.id).not.toBe(oldWordId);

    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      await client.query("SELECT id FROM words WHERE id = $1 FOR UPDATE", [oldWordId]);
      let done = false;
      let caught: unknown = null;
      const raidP = resolveRaidWave(raid!.id, 0, wrongIndex).then(
        (s) => {
          done = true;
          return s;
        },
        (e) => {
          done = true;
          caught = e;
          throw e;
        },
      );
      raidP.catch(() => {});
      await sleep(1500);
      expect(done).toBe(false);
      // 模拟恢复第 8 步：把本场第 0 波次的单词换成新词并提交。
      const rewritten = detail.waves.map((w, i) => (i === 0 ? { ...w, wordId: newWord.id } : w));
      await db.update(islandRaids).set({ waves: rewritten }).where(eq(islandRaids.id, raid!.id));
      await client.query("COMMIT");
      await expect(raidP).rejects.toThrow("波次数据已变化，请重试");
      expect(caught).toBeInstanceOf(Error);
      // 事务整体回滚：旧词与新词都无进度行写入，本场仍 active、未结算。
      expect(await progressOf(oldWordId)).toBeNull();
      expect(await progressOf(newWord.id)).toBeNull();
      const after = await getRaidDetail(raid!.id);
      expect(after.status).toBe("active");
      expect(after.wavesResolved).toBe(0);
    } finally {
      client.release();
    }
  }, 20000);
});
