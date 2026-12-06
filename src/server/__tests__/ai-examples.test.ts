import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { sql } from "drizzle-orm";
import { db, pool } from "@/db";
import { sessions, wordExamples } from "@/db/schema";
import { createUserAccount } from "../auth";
import { ensureSeeded, resetSeededFlagForTest } from "../player";
import { aiDailyQuota, resetRateLimitsForTest } from "../rate-limit";
import {
  EXAMPLES_QUOTA_EXCEEDED_MESSAGE,
  EXAMPLES_UNAVAILABLE_MESSAGE,
  generateExamples,
  getCachedExamples,
  pregenerateBuiltinExamples,
} from "../examples";
import { addWord, createDeck, getWords, importWords } from "../vocab";
import { lookupWord } from "../reading";
import { __setAdminVerifiedUntilForTest, __setSessionTokenForTest, __setUserForTest } from "../test-session";

/**
 * Issue #137 验收：AI 例句生成 + 全局缓存。
 * AI 调用一律用注入的 mock（callAi 参数），不碰真实 AI 服务；
 * mock 计数即调用次数，可直接验证“第二次读缓存零调用”。
 */
async function resetDb() {
  await ensureSeeded();
  await db.execute(
    sql`truncate table word_examples, word_progress, words, decks, sessions, players, users restart identity cascade`,
  );
  resetSeededFlagForTest();
  __setUserForTest(null);
  __setSessionTokenForTest(null);
}

/** 直接在服务端建会话行（绕过 cookies()，测试环境没有请求上下文） */
async function insertSession(userId: number, token: string) {
  await db.insert(sessions).values({
    token,
    userId,
    expiresAt: new Date(Date.now() + 30 * 24 * 3600 * 1000),
  });
}

/** mock AI：按请求词表原样回两句（日常 + 学术），每句都含该词本身 */
function cannedCallAi(calls: { count: number }) {
  return async (_system: string, user: string) => {
    calls.count++;
    const req = JSON.parse(user) as { words: { word: string; meaning: string }[] };
    return JSON.stringify({
      examples: req.words.map((w) => ({
        word: w.word,
        daily: { en: `I use ${w.word} every day.`, zh: `我每天都用${w.word}。` },
        academic: { en: `Researchers examine ${w.word} in depth.`, zh: `研究者深入研究${w.word}。` },
      })),
    });
  };
}

describe("AI 例句生成（Issue #137）", () => {
  let adminId = 0;
  let userId = 0;
  const adminToken = "c".repeat(64);
  const userToken = "d".repeat(64);

  /** 切到某用户（用户注入 + 会话 token 注入都要设，否则 getSessionUser 读不到角色） */
  function asUser(id: number, token: string) {
    __setUserForTest(id);
    __setSessionTokenForTest(token);
  }

  beforeAll(async () => {
    await resetDb();
    await ensureSeeded();
    const admin = await createUserAccount("exadmin", "admin123456");
    adminId = admin.id;
    expect(admin.role).toBe("admin");
    const user = await createUserAccount("exuser", "user123456");
    userId = user.id;
    await insertSession(adminId, adminToken);
    await insertSession(userId, userToken);
  });

  beforeEach(async () => {
    await db.execute(sql`truncate table word_examples restart identity cascade`);
    resetRateLimitsForTest();
    asUser(userId, userToken);
  });

  afterEach(async () => {
    await __setAdminVerifiedUntilForTest(adminToken, null);
    await __setAdminVerifiedUntilForTest(userToken, null);
    __setSessionTokenForTest(null);
  });

  afterAll(async () => {
    await resetDb();
    await pool.end();
  });

  it("生成一次后第二次直接读缓存，不再调 AI", async () => {
    const calls = { count: 0 };
    const first = await generateExamples([{ word: "abandon", meaning: "放弃；抛弃" }], { callAi: cannedCallAi(calls) });
    expect(calls.count).toBe(1);
    expect(first.failed).toEqual([]);
    expect(first.results).toHaveLength(1);
    expect(first.results[0].fromCache).toBe(false);
    expect(first.results[0].examples).toHaveLength(2);
    expect(first.results[0].examples.map((e) => e.register)).toEqual(["daily", "academic"]);

    const second = await generateExamples([{ word: "abandon", meaning: "放弃；抛弃" }], { callAi: cannedCallAi(calls) });
    expect(calls.count).toBe(1);
    expect(second.results[0].fromCache).toBe(true);
    expect(second.results[0].examples).toEqual(first.results[0].examples);

    const rows = await db.select().from(wordExamples);
    expect(rows).toHaveLength(1);
    expect(rows[0].wordKey).toBe("abandon");
    expect(rows[0].userId).toBeNull();
  });

  it("25 词分两个 chunk 调用（20+5），全部成功", async () => {
    const calls = { count: 0 };
    const items = Array.from({ length: 25 }, (_, i) => ({ word: `tword${i}`, meaning: `测试词 ${i}` }));
    const res = await generateExamples(items, { callAi: cannedCallAi(calls) });
    expect(calls.count).toBe(2);
    expect(res.results).toHaveLength(25);
    expect(res.failed).toEqual([]);
    expect((await db.select().from(wordExamples)).length).toBe(25);
  });

  it("校验失败重试一次：首次返回坏 JSON，第二次正常", async () => {
    const calls = { count: 0 };
    let n = 0;
    const flaky = async (system: string, user: string) => {
      n++;
      if (n === 1) return "not json at all";
      return cannedCallAi(calls)(system, user);
    };
    const res = await generateExamples([{ word: "resilient", meaning: "有适应力的" }], { callAi: flaky });
    expect(n).toBe(2);
    expect(res.results).toHaveLength(1);
    expect(res.failed).toEqual([]);
  });

  it("校验两次失败后记失败，不阻塞其他词", async () => {
    const calls = { count: 0 };
    const mixed = async (_system: string, user: string) => {
      calls.count++;
      const req = JSON.parse(user) as { words: { word: string; meaning: string }[] };
      return JSON.stringify({
        examples: req.words.map((w) =>
          w.word === "badword"
            ? { word: "badword", daily: { en: "Something else entirely.", zh: "完全无关。" }, academic: { en: "Nothing here.", zh: "没有。" } }
            : { word: w.word, daily: { en: `I use ${w.word} every day.`, zh: `我每天都用${w.word}。` }, academic: { en: `Researchers examine ${w.word} in depth.`, zh: `研究者深入研究${w.word}。` } },
        ),
      });
    };
    const res = await generateExamples(
      [
        { word: "goodword", meaning: "好词" },
        { word: "badword", meaning: "坏词" },
      ],
      { callAi: mixed },
    );
    expect(calls.count).toBe(2); // 首调 + 只重试 badword 一次
    expect(res.results.map((r) => r.word)).toEqual(["goodword"]);
    expect(res.failed).toEqual([{ word: "badword", reason: EXAMPLES_UNAVAILABLE_MESSAGE }]);
  });

  it("上游调用抛错：整批失败，不重试，不消耗配额", async () => {
    const calls = { count: 0 };
    const throwing = async () => {
      calls.count++;
      throw new Error("boom");
    };
    const before = aiDailyQuota.count(`user:${userId}`);
    const res = await generateExamples([{ word: "anyword", meaning: "任意词" }], { callAi: throwing });
    expect(calls.count).toBe(1);
    expect(res.results).toEqual([]);
    expect(res.failed).toEqual([{ word: "anyword", reason: EXAMPLES_UNAVAILABLE_MESSAGE }]);
    expect(aiDailyQuota.count(`user:${userId}`)).toBe(before);
  });

  it("配额：50 次用完后返回配额失败且不调 AI", async () => {
    const calls = { count: 0 };
    for (let i = 0; i < 49; i++) aiDailyQuota.tryConsume(`user:${userId}`);
    const ok = await generateExamples([{ word: "quotaone", meaning: "配额一" }], { callAi: cannedCallAi(calls) });
    expect(ok.results).toHaveLength(1); // 第 50 次成功
    expect(calls.count).toBe(1);
    const over = await generateExamples([{ word: "quotatwo", meaning: "配额二" }], { callAi: cannedCallAi(calls) });
    expect(over.results).toEqual([]);
    expect(over.failed).toEqual([{ word: "quotatwo", reason: EXAMPLES_QUOTA_EXCEEDED_MESSAGE }]);
    expect(calls.count).toBe(1); // 没再调 AI
  });

  it("管理员不限配额：占满 50 次后仍能生成", async () => {
    asUser(adminId, adminToken);
    const calls = { count: 0 };
    for (let i = 0; i < 50; i++) aiDailyQuota.tryConsume(`user:${adminId}`);
    const res = await generateExamples([{ word: "adminword", meaning: "管理员词" }], { callAi: cannedCallAi(calls) });
    expect(res.results).toHaveLength(1);
    expect(res.failed).toEqual([]);
    expect(calls.count).toBe(1);
  });

  it("getWords 返回 cachedExamples；lookupWord 返回缓存例句与用户例句", async () => {
    const calls = { count: 0 };
    // 内置词 abandon（注册时已播种进用户词库）：先生成缓存
    await generateExamples([{ word: "abandon", meaning: "放弃；抛弃" }], { callAi: cannedCallAi(calls) });
    const hit = await lookupWord("abandon");
    expect(hit?.examples).toHaveLength(2);
    expect(hit?.userExample?.en).toContain("abandon the car");

    // 用户自加的词：带自改例句，lookupWord 返回 userExample，缓存为空
    const deck = await createDeck("例句测试词库");
    await addWord(deck.id, { word: "quixotic", phonetic: "", pos: "adj.", meaning: "不切实际的", example: "It was a quixotic quest.", translation: "那是一场不切实际的追求。", difficulty: 3 });
    const mine = await lookupWord("quixotic");
    expect(mine?.userExample).toEqual({ en: "It was a quixotic quest.", zh: "那是一场不切实际的追求。" });
    expect(mine?.examples).toEqual([]);

    // getWords：词条自带 cachedExamples
    const list = await getWords({ deckId: deck.id });
    const row = list.items.find((w) => w.word === "quixotic");
    expect(row?.cachedExamples).toEqual([]);
    const all = await getWords({ deckId: null, limit: 60 });
    const abandonRow = all.items.find((w) => w.word === "abandon");
    expect(abandonRow?.cachedExamples).toHaveLength(2);
    const cached = await getCachedExamples("abandon");
    expect(cached).toHaveLength(2);
  });

  it("导入一次写入含例句（原子写入验收）", async () => {
    const deck = await createDeck("导入例句词库");
    const res = await importWords({
      deckId: deck.id,
      newDeckName: null,
      text: JSON.stringify([{ word: "serendipity", phonetic: "", pos: "n.", meaning: "意外发现美好事物的运气", example: "Finding this café was pure serendipity.", translation: "发现这家咖啡馆纯属意外之喜。", difficulty: 2 }]),
      format: "json",
    });
    expect(res.imported).toBe(1);
    const list = await getWords({ deckId: deck.id });
    expect(list.items[0].example).toBe("Finding this café was pure serendipity.");
    expect(list.items[0].translation).toBe("发现这家咖啡馆纯属意外之喜。");
  });

  it("预生成：非管理员拒绝；管理员（二次验证后）生成内置词", async () => {
    const calls = { count: 0 };
    // 普通用户：requireAdminGate 在 requireAdmin 一步就拒绝
    await expect(pregenerateBuiltinExamples(2, { callAi: cannedCallAi(calls) })).rejects.toThrow("需要管理员权限");
    expect(calls.count).toBe(0);

    // 管理员但未二次验证：拒绝
    asUser(adminId, adminToken);
    await expect(pregenerateBuiltinExamples(2, { callAi: cannedCallAi(calls) })).rejects.toThrow("需要二次验证");
    expect(calls.count).toBe(0);

    // 二次验证通过：生成 2 个内置词
    await __setAdminVerifiedUntilForTest(adminToken, new Date(Date.now() + 30 * 60 * 1000));
    const res = await pregenerateBuiltinExamples(2, { callAi: cannedCallAi(calls) });
    expect(res.generated).toBe(2);
    expect(calls.count).toBe(1);
    // 再调一次：处理下一批未缓存词，前一批计入 alreadyCached，不重复生成
    const again = await pregenerateBuiltinExamples(2, { callAi: cannedCallAi(calls) });
    expect(again.generated).toBe(2);
    expect(again.alreadyCached).toBe(2);
    expect(calls.count).toBe(2);
  });

  it("M1 回归：子串含词不算命中——art 不应命中 heart/part，且不写缓存", async () => {
    const calls = { count: 0 };
    const substringMock = async () => {
      calls.count++;
      return JSON.stringify({
        examples: [
          { word: "art", daily: { en: "My heart beats fast.", zh: "我的心跳很快。" }, academic: { en: "This part is hard to understand.", zh: "这部分很难理解。" } },
        ],
      });
    };
    const res = await generateExamples([{ word: "art", meaning: "艺术" }], { callAi: substringMock });
    expect(calls.count).toBe(2); // 首调 + 仅一次重试，仍判失败
    expect(res.results).toEqual([]);
    expect(res.failed).toEqual([{ word: "art", reason: EXAMPLES_UNAVAILABLE_MESSAGE }]);
    expect(await db.select().from(wordExamples)).toHaveLength(0);

    // 对照：独立单词 art 能通过
    const realMock = async () => {
      calls.count++;
      return JSON.stringify({
        examples: [
          { word: "art", daily: { en: "I love this art.", zh: "我喜欢这件艺术品。" }, academic: { en: "We study art history.", zh: "我们学习艺术史。" } },
        ],
      });
    };
    const ok = await generateExamples([{ word: "art", meaning: "艺术" }], { callAi: realMock });
    expect(ok.results).toHaveLength(1);
    expect(ok.failed).toEqual([]);
    expect((await db.select().from(wordExamples)).length).toBe(1);
  });

  it("M2 回归：AI 把 studies 回显为 study 时仍算成功，不重试、不报失败", async () => {
    const calls = { count: 0 };
    const lemmaEchoMock = async (_system: string, _user: string) => {
      calls.count++;
      return JSON.stringify({
        examples: [
          { word: "study", daily: { en: "I study every day.", zh: "我每天学习。" }, academic: { en: "Researchers study the topic in depth.", zh: "研究者深入研究这个主题。" } },
        ],
      });
    };
    const res = await generateExamples([{ word: "studies", meaning: "学习；研究" }], { callAi: lemmaEchoMock });
    expect(calls.count).toBe(1); // 无重试
    expect(res.results).toHaveLength(1);
    expect(res.results[0].word).toBe("studies"); // 返回请求词原文
    expect(res.failed).toEqual([]);
    const rows = await db.select().from(wordExamples);
    expect(rows).toHaveLength(1);
    expect(rows[0].wordKey).toBe("studies"); // 缓存按请求词写键
    expect(await getCachedExamples("studies")).toHaveLength(2);
  });

  it("M1/M2 双向：请求 study、句中 studies 也算命中", async () => {
    const calls = { count: 0 };
    const mock = async () => {
      calls.count++;
      return JSON.stringify({
        examples: [
          { word: "study", daily: { en: "She studies hard every day.", zh: "她每天刻苦学习。" }, academic: { en: "She studies the data carefully.", zh: "她仔细研究这些数据。" } },
        ],
      });
    };
    const res = await generateExamples([{ word: "study", meaning: "学习；研究" }], { callAi: mock });
    expect(calls.count).toBe(1);
    expect(res.results).toHaveLength(1);
    expect(res.failed).toEqual([]);
  });
});
