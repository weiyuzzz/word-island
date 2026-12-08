import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { and, eq, sql } from "drizzle-orm";
import { db, pool } from "@/db";
import { articleDeliveries, articleDeliveryReplacements, articles } from "@/db/schema";
import { dateKey, shiftDateKey } from "@/lib/utils";
import { createUserAccount } from "../auth";
import { ensureSeeded, resetSeededFlagForTest } from "../player";
import { listPastRecommended, replaceDelivery } from "../reading";
import { __setUserForTest } from "../test-session";

/**
 * Issue #129：书屿首页新版 UI —— 往期推荐文章区的数据层。
 * - 「换一篇」不再直接丢弃旧投递：旧行先归档进 article_delivery_replacements，再删行、生成新投递；
 * - listPastRecommended 合并往期投递（deliverDate < today）与归档的被替换投递，按日期倒序，同一文章只留最新一条；
 * - 并发换一篇时同一文章只归档一次（归档表唯一索引 + onConflictDoNothing）。
 *
 * 本文件只在测试库（<库名>_test）上跑；beforeAll 会先把库里相关表清空。
 */
async function resetDb() {
  await ensureSeeded();
  await db.execute(
    sql`truncate table review_logs, word_progress, study_sessions, daily_stats, task_claims, achievements, buildings, words, decks, players, sessions, users, article_deliveries, article_delivery_replacements, article_highlights, article_notes, articles restart identity cascade`,
  );
  resetSeededFlagForTest();
  __setUserForTest(null);
}

async function seedArticles(count: number, tag = "shared"): Promise<number[]> {
  const topics = ["science", "health", "culture", "technology"];
  const rows = Array.from({ length: count }, (_, i) => ({
    source: "conversation",
    title: `PastRecommended 测试文章 ${tag}-${i + 1}`,
    author: "Tester",
    url: `https://example.com/past-recommended-test-${tag}-${i + 1}`,
    topic: topics[i % topics.length],
    paragraphs: [`Test article ${tag}-${i + 1} paragraph one.`, `Test article ${tag}-${i + 1} paragraph two.`],
    wordCount: 120,
    level: 3,
    vocabIndex: {},
  }));
  const inserted = await db.insert(articles).values(rows).returning({ id: articles.id });
  return inserted.map((r) => r.id);
}

async function insertDelivery(uid: number, articleId: number, slot: string, deliverDate: string, status = "unread") {
  const [row] = await db
    .insert(articleDeliveries)
    .values({ userId: uid, articleId, slot, deliverDate, reason: "test", status })
    .returning();
  return row;
}

describe("往期推荐文章（Issue #129）", () => {
  let testerId = 0;

  beforeAll(async () => {
    await resetDb();
    await ensureSeeded();
    const user = await createUserAccount("tester129", "test123456");
    testerId = user.id;
    __setUserForTest(user.id);
    await seedArticles(6);
  });

  afterAll(async () => {
    await resetDb();
    await pool.end();
  });

  it("换一篇后旧文章进归档表、新投递生成、旧投递行删除", async () => {
    const articleIds = (await db.select({ id: articles.id }).from(articles).orderBy(articles.id).limit(6)).map((r) => r.id);
    const first = await replaceDelivery("broad");
    expect(first.article.id).toBeGreaterThan(0);
    expect(first.status).toBe("unread");

    const second = await replaceDelivery("broad");
    expect(second.article.id).toBeGreaterThan(0);
    expect(second.article.id).not.toBe(first.article.id);

    // 旧投递行已删除（与 #27 回归一致）
    expect(await db.select().from(articleDeliveries).where(eq(articleDeliveries.id, first.id))).toHaveLength(0);
    // 但旧文章进了归档表，没有丢
    const archived = await db
      .select()
      .from(articleDeliveryReplacements)
      .where(and(eq(articleDeliveryReplacements.userId, testerId), eq(articleDeliveryReplacements.articleId, first.article.id)));
    expect(archived).toHaveLength(1);
    expect(archived[0].slot).toBe("broad");
    expect(archived[0].deliverDate).toBe(dateKey());
    expect(articleIds).toContain(first.article.id);
  });

  it("listPastRecommended 合并往期投递与归档的被替换文章，同一文章只留最新一条", async () => {
    // 本用例用独立种子文章：test 1 的 replaceDelivery 会随机归档共享池里的一篇，
    // 若 a/b 取共享池的文章，归档后去重会把 origin 翻成 replaced 导致断言 flaky（评审 M2）。
    const [a, b, c] = await seedArticles(3, "merge");
    const yesterday = shiftDateKey(dateKey(), -1);
    const twoDaysAgo = shiftDateKey(dateKey(), -2);
    const threeDaysAgo = shiftDateKey(dateKey(), -3);

    // 往期投递：a（昨天）、b（前天）
    await insertDelivery(testerId, a, "deep", yesterday, "finished");
    await insertDelivery(testerId, b, "broad", twoDaysAgo, "unread");
    // c 三天前也投递过，但今天又被换掉：往期推荐里 c 只应出现一次（以被替换的那条为准）
    await insertDelivery(testerId, c, "news", threeDaysAgo, "unread");
    await db.delete(articleDeliveries).where(and(eq(articleDeliveries.userId, testerId), eq(articleDeliveries.slot, "news"), eq(articleDeliveries.deliverDate, dateKey())));
    await insertDelivery(testerId, c, "news", dateKey(), "unread");
    const replaced = await replaceDelivery("news");
    expect(replaced.article.id).not.toBe(c);

    const past = await listPastRecommended();
    const byArticle = new Map(past.map((p) => [p.article.id, p]));
    // 往期投递在列
    expect(byArticle.get(a)?.origin).toBe("delivered");
    expect(byArticle.get(a)?.deliverDate).toBe(yesterday);
    expect(byArticle.get(b)?.origin).toBe("delivered");
    expect(byArticle.get(b)?.deliverDate).toBe(twoDaysAgo);
    // 被换掉的 c 在列，且只有一条（最新的被替换记录），不是往期投递那条
    const cRows = past.filter((p) => p.article.id === c);
    expect(cRows).toHaveLength(1);
    expect(cRows[0].origin).toBe("replaced");
    expect(cRows[0].deliverDate).toBe(dateKey());
    // 按日期倒序：被替换的今天在最前
    expect(past[0].article.id).toBe(c);
  });

  it("并发换一篇：同一文章只归档一次", async () => {
    await db
      .delete(articleDeliveries)
      .where(and(eq(articleDeliveries.userId, testerId), eq(articleDeliveries.slot, "broad"), eq(articleDeliveries.deliverDate, dateKey())));
    const initial = await replaceDelivery("broad");

    await Promise.allSettled([replaceDelivery("broad"), replaceDelivery("broad")]);

    // 不变式：同一 (user, article, slot, deliverDate) 没有重复归档行（唯一索引 + onConflictDoNothing）。
    // 不直接断言“新增恰好 1 行”：第二路若启动得晚，归档的是第一路新生成的文章，新增行数可能为 2，但仍无重复。
    const dupes = await db.execute(
      sql`select article_id, slot, deliver_date, count(*) as c from article_delivery_replacements where user_id = ${testerId} group by article_id, slot, deliver_date having count(*) > 1`,
    );
    expect(dupes.rowCount).toBe(0);
    // 被换掉的初始文章恰好归档一次
    const initialArchived = await db
      .select()
      .from(articleDeliveryReplacements)
      .where(and(eq(articleDeliveryReplacements.userId, testerId), eq(articleDeliveryReplacements.articleId, initial.article.id)));
    expect(initialArchived).toHaveLength(1);
    const rows = await db
      .select()
      .from(articleDeliveries)
      .where(and(eq(articleDeliveries.userId, testerId), eq(articleDeliveries.slot, "broad"), eq(articleDeliveries.deliverDate, dateKey())));
    expect(rows).toHaveLength(1);
  });
});
