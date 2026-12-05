import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { and, eq, inArray } from "drizzle-orm";
import { db, pool } from "@/db";
import {
  buildings,
  dailyStats,
  decks,
  explorationEvents,
  explorations,
  players,
  reviewLogs,
  studySessions,
  users,
  wordProgress,
  words,
} from "@/db/schema";
import { createUserAccount } from "../auth";
import { ensureSeeded } from "../player";
import { __setUserForTest } from "../test-session";
import { createSession, submitAnswer } from "../study";
import { resolveEvent } from "../exploration";
import { buildChallenge } from "@/lib/game/questions";
import type { EventPayload } from "@/lib/game/model";

const DAY_MS = 24 * 60 * 60_000;
const RUNS = 30;

/** 只清理本次测试创建的用户及其数据，不动共享测试库里的其他数据 */
async function cleanupUser(uid: number) {
  await db.delete(studySessions).where(eq(studySessions.userId, uid));
  await db.delete(reviewLogs).where(eq(reviewLogs.userId, uid));
  await db.delete(dailyStats).where(eq(dailyStats.userId, uid));
  await db.delete(words).where(eq(words.userId, uid)); // 级联清掉 wordProgress
  await db.delete(decks).where(eq(decks.userId, uid));
  await db.delete(players).where(eq(players.userId, uid));
  await db.delete(buildings).where(eq(buildings.userId, uid));
  await db.delete(users).where(eq(users.id, uid));
}

async function readProgress(wordId: number) {
  const [row] = await db.select().from(wordProgress).where(eq(wordProgress.wordId, wordId));
  if (!row) throw new Error(`wordProgress 缺失：wordId=${wordId}`);
  return row;
}

async function setDue(wordId: number) {
  await db.update(wordProgress).set({ nextReviewAt: new Date(Date.now() - 60_000) }).where(eq(wordProgress.wordId, wordId));
}

describe("权重与攻克模型集成（Issue #60，真实数据库）", () => {
  afterAll(async () => {
    await pool.end();
  });

  describe("复习抽样按权重加权、攻克未到期不抽", () => {
    const tag = `w60s${Date.now().toString(36)}`;
    let uid = 0;
    let highId = 0;
    let conqueredDueId = 0;
    let conqueredNotDueId = 0;
    const lowIds: number[] = [];

    beforeAll(async () => {
      await ensureSeeded();
      const user = await createUserAccount(tag, "test123456");
      uid = user.id;
      __setUserForTest(uid);

      const [deck] = await db
        .insert(decks)
        .values({ userId: uid, slug: "w60samp", name: "权重抽样", kind: "custom" })
        .returning();
      const past = new Date(Date.now() - 60_000);
      const mkWord = async (word: string, patch: Partial<typeof wordProgress.$inferInsert>) => {
        const [w] = await db
          .insert(words)
          .values({ userId: uid, deckId: deck.id, word, wordKey: word, meaning: `释义-${word}` })
          .returning();
        await db.insert(wordProgress).values({
          userId: uid,
          wordId: w.id,
          status: "learning",
          wrongCount: 1,
          weight: 0.1,
          spellStreak: 0,
          reviewStreak: 0,
          conquered: false,
          intervalMinutes: 1440,
          nextReviewAt: past,
          ...patch,
        });
        return w.id;
      };

      // 高频词：w=3.0；20 个低频词：w=0.1；另加已攻克词各一（到期 / 未到期）
      highId = await mkWord("w60high", { weight: 3, wrongCount: 5 });
      for (let i = 0; i < 20; i++) {
        lowIds.push(await mkWord(`w60low${i}`, { weight: 0.1, wrongCount: 1 }));
      }
      conqueredDueId = await mkWord("w60conqdue", { weight: 3, wrongCount: 3, conquered: true, nextReviewAt: past });
      conqueredNotDueId = await mkWord("w60conqnotdue", {
        weight: 3,
        wrongCount: 3,
        conquered: true,
        nextReviewAt: new Date(Date.now() + 21 * DAY_MS),
      });
    });

    afterAll(async () => {
      __setUserForTest(null);
      await cleanupUser(uid);
    });

    it("高频词显著更可能被抽中；攻克未到期词一次也不被抽中；攻克到期词可被抽中", async () => {
      const counts = new Map<number, number>();
      for (let r = 0; r < RUNS; r++) {
        const session = await createSession({ deckId: null, kind: "wrong", size: 10 });
        expect(session.questions).toHaveLength(10);
        for (const q of session.questions) {
          counts.set(q.wordId, (counts.get(q.wordId) ?? 0) + 1);
        }
      }
      const high = counts.get(highId) ?? 0;
      // w=3.0 对 w=0.1：单次被抽中概率约 98%，30 次里至少 24 次（留足统计裕量）
      expect(high).toBeGreaterThanOrEqual(24);
      // 已攻克且未到复查期：一次也不应被抽中（确定性排除）
      expect(counts.get(conqueredNotDueId) ?? 0).toBe(0);
      // 已攻克但已到期：回到抽样池，30 次里至少被抽中 1 次
      expect(counts.get(conqueredDueId) ?? 0).toBeGreaterThanOrEqual(1);
      // 低频词单个被抽中次数应明显低于高频词
      for (const lowId of lowIds) {
        expect(counts.get(lowId) ?? 0).toBeLessThan(high);
      }
    });
  });

  describe("作答推进权重：出错 ×1.5、阶梯、衰减、攻克与撤销", () => {
    const tag = `w60c${Date.now().toString(36)}`;
    let uid = 0;
    let wid = 0;

    beforeAll(async () => {
      await ensureSeeded();
      const user = await createUserAccount(tag, "test123456");
      uid = user.id;
      __setUserForTest(uid);
    });

    afterAll(async () => {
      __setUserForTest(null);
      await cleanupUser(uid);
    });

    it("完整链路：首次出错 → 再错 ×1.5 → 5 次拼对攻克 → 复查 ×2 → 答错撤销", async () => {
      // 第 1 次出错（mixed 新词，en2zh 答错）：w=1.0，间隔 1 天
      const mixed = await createSession({ deckId: null, kind: "mixed", size: 10 });
      const [storedMixed] = await db.select().from(studySessions).where(eq(studySessions.id, mixed.id));
      wid = storedMixed.questions[0].wordId;
      const wrongOpt = storedMixed.questions[0].options.find((o) => o !== storedMixed.questions[0].correct)!;
      const r1 = await submitAnswer({ sessionId: mixed.id, index: 0, answer: wrongOpt, responseMs: 1500, usedHint: false });
      expect(r1.correct).toBe(false);
      let p = await readProgress(wid);
      expect(p.wrongCount).toBe(1);
      expect(p.weight).toBe(1);
      expect(p.spellStreak).toBe(0);
      expect(p.reviewStreak).toBe(0);
      expect(p.conquered).toBe(false);
      expect(p.intervalMinutes).toBe(1440);
      expect(Math.abs(p.nextReviewAt!.getTime() - (Date.now() + DAY_MS))).toBeLessThan(120_000);

      // 第 2 次出错（mixed_dictation 听写答错）：w=1.5，wrongCount=2，间隔仍 1 天
      await setDue(wid);
      const d0 = await createSession({ deckId: null, kind: "mixed_dictation", size: 10 });
      const [storedD0] = await db.select().from(studySessions).where(eq(studySessions.id, d0.id));
      const idx0 = storedD0.questions.findIndex((q) => q.wordId === wid);
      expect(idx0).toBeGreaterThanOrEqual(0);
      expect(storedD0.questions[idx0].mode).toBe("dictation");
      const r2 = await submitAnswer({ sessionId: d0.id, index: idx0, answer: "zzz-nope", responseMs: 1500, usedHint: false });
      expect(r2.correct).toBe(false);
      p = await readProgress(wid);
      expect(p.wrongCount).toBe(2);
      expect(p.weight).toBeCloseTo(1.5, 10);
      expect(p.intervalMinutes).toBe(1440);

      // 5 次连续拼对：第 1 次 k=1 间隔 3 天；第 2 次 k=2 间隔 7 天；第 3 次 k=3 间隔 14 天；
      // 第 4 次 s=4 触发衰减 w=1.2，k=4 间隔 30 天；第 5 次 k=5 且 s≥3 攻克，w=0.1，21 天后复查
      const expected = [
        { s: 1, k: 1, days: 3, weight: 1.5 },
        { s: 2, k: 2, days: 7, weight: 1.5 },
        { s: 3, k: 3, days: 14, weight: 1.5 },
        { s: 4, k: 4, days: 30, weight: 1.2 },
        { s: 5, k: 5, days: 21, weight: 0.1 },
      ];
      for (let step = 0; step < 5; step++) {
        await setDue(wid);
        const d = await createSession({ deckId: null, kind: "mixed_dictation", size: 10 });
        const [stored] = await db.select().from(studySessions).where(eq(studySessions.id, d.id));
        const idx = stored.questions.findIndex((q) => q.wordId === wid);
        expect(idx).toBeGreaterThanOrEqual(0);
        const res = await submitAnswer({ sessionId: d.id, index: idx, answer: stored.questions[idx].correct, responseMs: 1500, usedHint: false });
        expect(res.correct).toBe(true);
        p = await readProgress(wid);
        expect(p.spellStreak).toBe(expected[step].s);
        expect(p.reviewStreak).toBe(expected[step].k);
        expect(p.intervalMinutes).toBe(expected[step].days * 1440);
        expect(p.weight).toBeCloseTo(expected[step].weight, 10);
        expect(Math.abs(p.nextReviewAt!.getTime() - (Date.now() + expected[step].days * DAY_MS))).toBeLessThan(120_000);
      }
      expect(p.conquered).toBe(true);

      // 攻克后复查答对：间隔 ×2（21→42 天），w 保持下限 0.1，仍为攻克
      await setDue(wid);
      const d6 = await createSession({ deckId: null, kind: "mixed_dictation", size: 10 });
      const [stored6] = await db.select().from(studySessions).where(eq(studySessions.id, d6.id));
      const idx6 = stored6.questions.findIndex((q) => q.wordId === wid);
      const r6 = await submitAnswer({ sessionId: d6.id, index: idx6, answer: stored6.questions[idx6].correct, responseMs: 1500, usedHint: false });
      expect(r6.correct).toBe(true);
      p = await readProgress(wid);
      expect(p.conquered).toBe(true);
      expect(p.intervalMinutes).toBe(42 * 1440);
      expect(p.weight).toBe(0.1);

      // 攻克后复查答错：w=0.5，间隔回 1 天，攻克撤销，s、k 清零
      await setDue(wid);
      const d7 = await createSession({ deckId: null, kind: "mixed_dictation", size: 10 });
      const [stored7] = await db.select().from(studySessions).where(eq(studySessions.id, d7.id));
      const idx7 = stored7.questions.findIndex((q) => q.wordId === wid);
      const r7 = await submitAnswer({ sessionId: d7.id, index: idx7, answer: "zzz-nope", responseMs: 1500, usedHint: false });
      expect(r7.correct).toBe(false);
      p = await readProgress(wid);
      expect(p.weight).toBe(0.5);
      expect(p.conquered).toBe(false);
      expect(p.spellStreak).toBe(0);
      expect(p.reviewStreak).toBe(0);
      expect(p.wrongCount).toBe(3);
      expect(p.intervalMinutes).toBe(1440);
    });

    it("错题复习（wrong）仍是纯练习：不推进权重模型", async () => {
      // 自建状态，不依赖上一个用例：新建词 + 权重状态（w=0.5、wrongCount=3、未攻克），
      // 单跑或乱序执行时本用例也能独立成立
      const suffix = Date.now().toString(36);
      const [deck] = await db
        .insert(decks)
        .values({ userId: uid, slug: `w60p-${suffix}`, name: "纯练习自建", kind: "custom" })
        .returning();
      const [w] = await db
        .insert(words)
        .values({ userId: uid, deckId: deck.id, word: `w60practice-${suffix}`, wordKey: `w60practice-${suffix}`, meaning: "释义-纯练习" })
        .returning();
      await db.insert(wordProgress).values({
        userId: uid,
        wordId: w.id,
        status: "learning",
        wrongCount: 3,
        weight: 0.5,
        spellStreak: 2,
        reviewStreak: 4,
        conquered: false,
        intervalMinutes: 30 * 1440,
        nextReviewAt: new Date(Date.now() - 60_000),
      });
      const before = await readProgress(w.id);
      expect(before.weight).toBe(0.5);
      const wrongSession = await createSession({ deckId: null, kind: "wrong", size: 5 });
      const [stored] = await db.select().from(studySessions).where(eq(studySessions.id, wrongSession.id));
      const idx = stored.questions.findIndex((q) => q.wordId === w.id);
      expect(idx).toBeGreaterThanOrEqual(0);
      const res = await submitAnswer({ sessionId: wrongSession.id, index: idx, answer: "zzz-nope", responseMs: 1000, usedHint: false });
      expect(res.correct).toBe(false);
      const after = await readProgress(w.id);
      expect(after.weight).toBe(before.weight);
      expect(after.wrongCount).toBe(before.wrongCount);
      expect(after.spellStreak).toBe(before.spellStreak);
      expect(after.reviewStreak).toBe(before.reviewStreak);
      expect(after.nextReviewAt?.getTime()).toBe(before.nextReviewAt?.getTime());
    });
  });

  describe("探索作答推进权重（Issue #60 MF-1，真实数据库）", () => {
    const tag = `w60e${Date.now().toString(36)}`;
    let uid = 0;
    let wid = 0;

    /** 直插一场探索事件（绕开 startExploration 的随机抽词），返回事件 key 与题目 */
    async function makeEvent() {
      // #24：每用户同时最多一场 active 远征（部分唯一索引）。上一个用例的
      // 远征答完后仍是 active，先清掉再插新的；事件随远征级联删除。
      await db.delete(explorations).where(and(eq(explorations.userId, uid), eq(explorations.status, "active")));
      const [run] = await db
        .insert(explorations)
        .values({ userId: uid, regionKey: "beach", totalEvents: 1 })
        .returning();
      const poolWords = await db.select().from(words).where(eq(words.userId, uid));
      const target = poolWords.find((w) => w.id === wid)!;
      const q = buildChallenge("en2zh", target, poolWords, "learning");
      const payload: EventPayload = {
        title: "测试事件",
        description: "权重模型测试",
        questions: [q],
        coinsReward: 10,
        xpReward: 5,
        itemReward: null,
      };
      const [row] = await db
        .insert(explorationEvents)
        .values({
          explorationId: run.id,
          eventKey: `w60expl-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
          kind: "treasure",
          position: 0,
          payload,
        })
        .returning();
      return { eventKey: row.eventKey, q };
    }

    async function setWeightState(patch: Partial<typeof wordProgress.$inferInsert>) {
      await db.update(wordProgress).set(patch).where(eq(wordProgress.wordId, wid));
    }

    beforeAll(async () => {
      await ensureSeeded();
      const user = await createUserAccount(tag, "test123456");
      uid = user.id;
      __setUserForTest(uid);

      const [deck] = await db
        .insert(decks)
        .values({ userId: uid, slug: "w60expl", name: "探索权重", kind: "custom" })
        .returning();
      const mkWord = async (word: string) => {
        const [w] = await db
          .insert(words)
          .values({ userId: uid, deckId: deck.id, word, wordKey: word, meaning: `释义-${word}` })
          .returning();
        return w.id;
      };
      wid = await mkWord(`w60expl-target-${tag}`);
      // 3 个陪衬词：仅用于 en2zh 选项干扰项
      await mkWord(`w60expl-f1-${tag}`);
      await mkWord(`w60expl-f2-${tag}`);
      await mkWord(`w60expl-f3-${tag}`);
      // 目标词预设状态：k=4、s=3、w=1.5、wrongCount=2、未攻克、间隔 30 天
      await db.insert(wordProgress).values({
        userId: uid,
        wordId: wid,
        status: "learning",
        wrongCount: 2,
        weight: 1.5,
        spellStreak: 3,
        reviewStreak: 4,
        conquered: false,
        intervalMinutes: 30 * 1440,
        nextReviewAt: new Date(Date.now() - 60_000),
      });
    });

    afterAll(async () => {
      __setUserForTest(null);
      const runs = await db.select({ id: explorations.id }).from(explorations).where(eq(explorations.userId, uid));
      if (runs.length > 0) {
        await db.delete(explorationEvents).where(inArray(explorationEvents.explorationId, runs.map((r) => r.id)));
        await db.delete(explorations).where(eq(explorations.userId, uid));
      }
      await cleanupUser(uid);
    });

    it("探索中答错：weight×1.5、s/k 清零、间隔回 1 天", async () => {
      const { eventKey, q } = await makeEvent();
      const res = await resolveEvent({ eventKey, questionIndex: 0, answer: "zzz-nope", responseMs: 1500 });
      expect(res.correct).toBe(false);
      expect(q.correct).not.toBe("zzz-nope");
      const p = await readProgress(wid);
      expect(p.wrongCount).toBe(3);
      expect(p.weight).toBeCloseTo(2.25, 10);
      expect(p.spellStreak).toBe(0);
      expect(p.reviewStreak).toBe(0);
      expect(p.conquered).toBe(false);
      expect(p.intervalMinutes).toBe(1440);
      expect(Math.abs(p.nextReviewAt!.getTime() - (Date.now() + DAY_MS))).toBeLessThan(120_000);
      // 返回给客户端的下次复习时间与库里一致（攻克阶梯间隔，而非基础 SRS 间隔）
      expect(Math.abs(new Date(res.nextReviewAt!).getTime() - (Date.now() + DAY_MS))).toBeLessThan(120_000);
    });

    it("探索中答对：k/s 按模型推进，k=5 且 s≥3 即攻克", async () => {
      // 自建状态，不依赖上一个用例：k=4、s=3、w=1.5、wrongCount=2
      await setWeightState({
        weight: 1.5,
        spellStreak: 3,
        reviewStreak: 4,
        conquered: false,
        wrongCount: 2,
        intervalMinutes: 30 * 1440,
        nextReviewAt: new Date(Date.now() - 60_000),
      });
      const { eventKey, q } = await makeEvent();
      const res = await resolveEvent({ eventKey, questionIndex: 0, answer: q.correct, responseMs: 1500 });
      expect(res.correct).toBe(true);
      const p = await readProgress(wid);
      // en2zh 答对：k 4→5、s 保持 3（非拼写不推进 s），满足攻克条件
      expect(p.reviewStreak).toBe(5);
      expect(p.spellStreak).toBe(3);
      expect(p.conquered).toBe(true);
      expect(p.weight).toBeCloseTo(0.15, 10);
      expect(p.intervalMinutes).toBe(21 * 1440);
      expect(Math.abs(p.nextReviewAt!.getTime() - (Date.now() + 21 * DAY_MS))).toBeLessThan(120_000);
      expect(Math.abs(new Date(res.nextReviewAt!).getTime() - (Date.now() + 21 * DAY_MS))).toBeLessThan(120_000);
    });
  });
});
