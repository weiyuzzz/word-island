import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { and, eq, sql } from "drizzle-orm";
import { db, pool } from "@/db";
import { articles, dailyStats, studySessions } from "@/db/schema";
import { createUserAccount } from "../auth";
import { claimLoginReward } from "../dashboard";
import { ensureTodayRaid, getRaidDetail, resolveRaidWave } from "../island-raid";
import { ensureSeeded, getPlayer, getTodayStats, resetSeededFlagForTest } from "../player";
import { finishArticle, getReadingToday, saveHighlight, saveNote, saveProgress } from "../reading";
import { __setUserForTest } from "../test-session";
import { createSession, finishSession, submitAnswer } from "../study";
import { claimTask } from "../tasks";
import { dateKey } from "@/lib/utils";

/**
 * Issue #1 验收：全新空库上，迁移是唯一建表来源。
 * 本文件只在测试库（<库名>_test）上跑；beforeAll 会先清空测试数据，
 * 但不删表——表本身必须由 ensureSeeded() → drizzle 迁移建出来。
 * 答题 → 结算 → 登录奖励 → 任务领取的完整链路、书屿三槽 + 阅读完成奖励、
 * 保卫战，都在同一个全新迁移出的空库上验证。
 */
async function resetDb() {
  // 测试库可能还没有表（首次运行），先跑迁移建表再清空
  await ensureSeeded();
  await db.execute(sql`truncate table app_tokens, inbox_words, review_logs, word_progress, study_sessions, daily_stats, task_claims, achievements, buildings, words, decks, players, explorations, exploration_events, player_quests, inventory, purchases, region_progress, article_deliveries, article_highlights, article_notes, island_raids, articles, word_audio, dictionary_entries, word_examples, sessions, users, book_notes, book_highlights, book_progress, chapters, books restart identity cascade`);
  resetSeededFlagForTest();
  __setUserForTest(null);
}

const EXPECTED_TABLES = [
  "achievements",
  "app_tokens",
  "article_deliveries",
  "article_delivery_replacements",
  "article_highlights",
  "article_notes",
  "articles",
  "book_highlights",
  "book_notes",
  "book_progress",
  "books",
  "buildings",
  "chapters",
  "daily_stats",
  "decks",
  "dictionary_entries",
  "exploration_events",
  "explorations",
  "inbox_words",
  "inventory",
  "island_raids",
  "legacy_game_settlements",
  "player_quests",
  "players",
  "purchases",
  "region_progress",
  "review_logs",
  "sessions",
  "study_sessions",
  "task_claims",
  "users",
  "word_audio",
  "word_examples",
  "word_progress",
  "words",
];

async function seedArticles() {
  // Issue #111：种子须保证 news 槽饿不死。4 篇时 deep 取走唯一的
  // guardian、broad 再取走唯一的 conversation，news 主路径与降级路径同时断粮，
  // 失败率 1/12。guardian + bbc 共 2 篇新闻源后 deep 最多取走 1 篇，
  // news 主路径恒有候选，三槽断言确定性通过。
  // 注意：deep“均匀随机”的前提是全部种子 vocabIndex 全空、恒走 fallback；
  // 若日后给种子加 vocabIndex，deep 会按学习词打分选篇，均匀性不再成立。
  const rows = [
    { source: "manual", title: "The Quiet Cafe", topic: "general", level: 3, vocabIndex: {} },
    { source: "manual", title: "How Bridges Stand", topic: "science", level: 3, vocabIndex: {} },
    { source: "conversation", title: "Tea Houses of Chengdu", topic: "culture", level: 3, vocabIndex: {} },
    { source: "guardian", title: "City Gardens Grow", topic: "news", level: 3, vocabIndex: {} },
    { source: "bbc", title: "River Markets Reopen", topic: "news", level: 3, vocabIndex: {} },
  ];
  for (const r of rows) {
    await db.insert(articles).values({
      ...r,
      author: "test",
      url: null,
      paragraphs: ["First paragraph of the story, with enough words to read.", "Second paragraph continues the story here."],
      wordCount: 100,
    });
  }
}

describe("全新空库迁移验收（Issue #1）", () => {
  let testerId = 0;
  // Issue #111：冷库/全量负载下 resetDb（迁移 + truncate）可能超过
  // vitest 默认的 10s hook 超时；测试本身超时是 30s（vitest.config.mts），
  // hook 也提到 30s 对齐。
  beforeAll(async () => {
    await resetDb();
    await ensureSeeded();
    const user = await createUserAccount("freshdb", "test123456");
    testerId = user.id;
    __setUserForTest(user.id);
  }, 30000);

  afterAll(async () => {
    await resetDb();
    await pool.end();
  }, 30000);

  it("迁移建出全部预期表，daily_stats 含 articles_read / reading_seconds，且迁移可重复执行", async () => {
    const tables = await db.execute<{ table_name: string }>(
      sql`select table_name from information_schema.tables where table_schema = 'public' and table_type = 'BASE TABLE'`,
    );
    expect(tables.rows.map((r) => r.table_name).sort()).toEqual([...EXPECTED_TABLES].sort());

    const cols = await db.execute<{ column_name: string }>(
      sql`select column_name from information_schema.columns where table_schema = 'public' and table_name = 'daily_stats'`,
    );
    const names = cols.rows.map((r) => r.column_name);
    expect(names).toContain("articles_read");
    expect(names).toContain("reading_seconds");

    // 0000 基线 + 0001 收敛两条迁移都已应用
    const applied = await db.execute<{ hash: string }>(sql`select hash from drizzle.__drizzle_migrations`);
    expect(applied.rows.length).toBeGreaterThanOrEqual(2);

    // ensureSeeded 重复调用是空操作，不报错
    await ensureSeeded();
    await ensureSeeded();
    expect((await getPlayer()).coins).toBe(120);
  });

  it("空库首次答题 → 结算 → 登录奖励 → 任务领取全程不报错", async () => {
    // 首次答题：旧版 daily_stats 缺 articles_read / reading_seconds 时，
    // bumpDaily 在这里就会因为列不存在而失败
    const session = await createSession({ deckId: null, kind: "mixed", size: 10 });
    expect(session.questions).toHaveLength(10);
    const [row] = await db.select().from(studySessions).where(eq(studySessions.id, session.id));
    for (let i = 0; i < 10; i++) {
      const res = await submitAnswer({ sessionId: session.id, index: i, answer: row.questions[i].correct, responseMs: 1200, usedHint: false });
      expect(res.correct).toBe(true);
    }
    const summary = await finishSession(session.id);
    expect(summary.completed).toBe(true);
    expect(summary.correct).toBe(10);
    expect(summary.newAchievements.map((a) => a.key)).toContain("first_voyage");

    const stats = await getTodayStats(db, testerId, dateKey());
    expect(stats.total).toBe(10);
    expect(stats.newLearned).toBe(10);

    // 登录奖励：当天第一次领成功，第二次拒绝
    const before = await getPlayer();
    const reward = await claimLoginReward();
    expect(reward.player.coins).toBe(before.coins + reward.reward.coins);
    await expect(claimLoginReward()).rejects.toThrow("已经领取");

    // 任务领取：学完 10 个新词后 new10 可领，重复领取拒绝
    const claim = await claimTask("new10");
    expect(claim.player.coins).toBeGreaterThan(before.coins);
    await expect(claimTask("new10")).rejects.toThrow();
  });

  it("书屿三槽投递、划词高亮、笔记与阅读完成奖励均可正常使用", async () => {
    await seedArticles();
    const today = await getReadingToday();
    expect(today.today).toHaveLength(3);
    const filled = today.today.filter((d) => d.status !== "empty");
    expect(filled).toHaveLength(3);
    expect(new Set(today.today.map((d) => d.slot))).toEqual(new Set(["deep", "broad", "news"]));

    const deep = today.today.find((d) => d.slot === "deep")!;
    expect(deep.article.id).toBeGreaterThan(0);

    // 划词高亮与笔记写进 article_highlights / article_notes
    const hl = await saveHighlight({ articleId: deep.article.id, paragraphIndex: 0, startOffset: 0, endOffset: 5, color: "sun" });
    expect(hl.id).toBeGreaterThan(0);
    const note = await saveNote({
      articleId: deep.article.id,
      paragraphIndex: 0,
      startOffset: 0,
      endOffset: 5,
      quote: "First",
      noteType: "phrase",
      content: "测试笔记",
      tags: ["test"],
    });
    expect(note.id).toBeGreaterThan(0);

    // 阅读完成奖励：先累计阅读时长（每 10 秒前端调一次，这里直接调两次）
    await saveProgress(deep.id, 1, 30);
    await saveProgress(deep.id, 1, 30);
    const coinsBefore = (await getPlayer()).coins;
    const result = await finishArticle(deep.id);
    expect(result.coins).toBe(150);
    expect(result.xp).toBe(50);
    expect((await getPlayer()).coins).toBe(coinsBefore + 150);
    const stats = await getTodayStats(db, testerId, dateKey());
    expect(stats.articlesRead).toBe(1);
    expect(stats.readingSeconds).toBeGreaterThanOrEqual(30);
    await expect(finishArticle(deep.id)).rejects.toThrow("已经完成");
  });

  it("保卫战：当日怪物潮生成、逐波答题、胜利结算均可正常使用", async () => {
    const raid = await ensureTodayRaid(testerId);
    expect(raid).not.toBeNull();
    expect(raid!.wavesTotal).toBe(6);
    expect(raid!.status).toBe("active");

    const detail = await getRaidDetail(raid!.id);
    expect(detail.waves).toHaveLength(6);

    let settled: { won: boolean; coins: number; xp: number } | null = null;
    for (let i = 0; i < detail.waves.length; i++) {
      const res = await resolveRaidWave(raid!.id, i, detail.waves[i].correctIndex);
      expect(res.hit).toBe(true);
      if (res.settled) settled = res.settled;
    }
    expect(settled).toEqual({ won: true, coins: 6 * 15 + 60, xp: 40 });
    const after = await getRaidDetail(raid!.id);
    expect(after.status).toBe("won");
    const [daily] = await db.select().from(dailyStats).where(and(eq(dailyStats.userId, testerId), eq(dailyStats.date, dateKey())));
    expect(daily.coinsEarned).toBeGreaterThan(0);
  });
});
