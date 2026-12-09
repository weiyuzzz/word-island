import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { eq, sql } from "drizzle-orm";
import { db, pool } from "@/db";
import { articleDeliveries, articles, wordProgress, words } from "@/db/schema";
import { createUserAccount } from "../auth";
import { ensureSeeded, resetSeededFlagForTest } from "../player";
import { getReadingToday } from "../reading";
import { __setUserForTest } from "../test-session";
import { dateKey } from "@/lib/utils";

/**
 * Issue #174 N1（#46 §3）：generateDeep 的 words ⨝ word_progress 查询缺
 * wordProgress.user_id 谓词。修复前：A 的单词挂着 B 的进度行（status=learning）
 * 时，A 的精读会把该词当成 A 正在学的词命中（跨用户进度泄露）；修复后：
 * 只有 user_id = 请求用户自己的进度行才参与打分。
 *
 * wordProgress.wordId 是 unique（每词全局仅一行进度），userId 是独立列，
 * 因此一张“别人的进度行挂在我的词上”的脏行在旧查询里畅通无阻——
 * 旧查询只校验 words.userId = uid 与 status ∈ (learning, review)。
 */
async function resetDb() {
  await ensureSeeded();
  await db.execute(
    sql`truncate table app_tokens, inbox_words, review_logs, word_progress, study_sessions, daily_stats, task_claims, achievements, buildings, words, decks, players, explorations, exploration_events, player_quests, inventory, purchases, region_progress, article_deliveries, article_highlights, article_notes, island_raids, articles, word_audio, dictionary_entries, word_examples, sessions, users, book_notes, book_highlights, book_progress, chapters, books restart identity cascade`,
  );
  resetSeededFlagForTest();
  __setUserForTest(null);
}

describe("generateDeep 按用户过滤 wordProgress（Issue #174 N1）", () => {
  let userAId = 0;
  let userBId = 0;
  let wordAId = 0;
  let wordAKey = "";

  beforeAll(async () => {
    await resetDb();
    await ensureSeeded();
    const userA = await createUserAccount("gd_a174", "test123456");
    const userB = await createUserAccount("gd_b174", "test123456");
    userAId = userA.id;
    userBId = userB.id;

    // A 的一个内置词（注册时按用户播种）；先清掉全部进度行，保证唯一变量是下面这行
    const [wordA] = await db.select().from(words).where(eq(words.userId, userAId)).limit(1);
    expect(wordA).toBeTruthy();
    wordAId = wordA.id;
    wordAKey = wordA.wordKey;
    await db.delete(wordProgress);

    // 脏行：B 的进度行挂在 A 的词上，status=learning
    await db.insert(wordProgress).values({
      userId: userBId,
      wordId: wordAId,
      status: "learning",
      firstLearnedAt: new Date(),
    });

    // 文章池：X 的 vocabIndex 含 A 的词，Y / guardian / bbc 均不含
    const seed = async (source: "manual" | "guardian" | "bbc", title: string, vocabIndex: Record<string, number>) => {
      await db.insert(articles).values({
        source,
        title,
        author: "test",
        url: null,
        paragraphs: ["First paragraph of the story, with enough words to read."],
        wordCount: 100,
        topic: "general",
        level: 3,
        vocabIndex,
      });
    };
    await seed("manual", "Deep Match Article", { [wordAKey]: 1 });
    await seed("manual", "Plain Article", {});
    await seed("guardian", "City Gardens Grow", {});
    await seed("bbc", "River Markets Reopen", {});
  }, 30000);

  afterAll(async () => {
    await resetDb();
    await pool.end();
  }, 30000);

  it("他人的进度行挂在我的词上时，精读不得把它当成我在学的词", async () => {
    __setUserForTest(userAId);
    const today = await getReadingToday();
    const deep = today.today.find((v) => v.slot === "deep");
    expect(deep).toBeTruthy();
    expect(deep!.status).not.toBe("empty");
    // 修复前：命中 B 的 learning 行，reason 为“命中你正在学的 1 个词”；
    // 修复后：A 没有任何自己的 learning/review 词，走无命中兜底。
    expect(deep!.reason).toBe("文章池暂无高重合度文章，先读一篇难度适中的");
    // 不断言具体是哪篇：兜底从 level 2–4 池随机挑，X 也在池中；reason 是确定性信号。
  });

  it("自己的进度行仍正常命中（正向对照）", async () => {
    // 把 B 的脏行换成 A 自己的进度行，并清掉今天 A 的全部投递以便重新生成。
    // 注意：必须清全部三槽——loadCandidates 会排除 14 天内投递过的所有文章，
    // 只清 deep 槽的话，X 可能因 broad 槽已投递而被排除在候选池外。
    await db.delete(wordProgress).where(eq(wordProgress.wordId, wordAId));
    await db.insert(wordProgress).values({
      userId: userAId,
      wordId: wordAId,
      status: "learning",
      firstLearnedAt: new Date(),
    });
    await db
      .delete(articleDeliveries)
      .where(
        sql`${articleDeliveries.userId} = ${userAId} and ${articleDeliveries.deliverDate} = ${dateKey()}`,
      );

    __setUserForTest(userAId);
    const today = await getReadingToday();
    const deep = today.today.find((v) => v.slot === "deep");
    expect(deep).toBeTruthy();
    expect(deep!.reason).toBe("命中你正在学的 1 个词");
    expect(deep!.article.title).toBe("Deep Match Article");
  });
});
