import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { and, eq, sql } from "drizzle-orm";
import { db, pool } from "@/db";
import { articleDeliveries, articles } from "@/db/schema";
import { dateKey } from "@/lib/utils";
import { createUserAccount } from "../auth";
import { ensureSeeded, resetSeededFlagForTest } from "../player";
import { replaceDelivery, saveProgress, type DeliveryView } from "../reading";
import { __setUserForTest } from "../test-session";

/**
 * #27（P2）：replaceDelivery 并发替换可能丢槽位 —— 回归保障。
 *
 * 核查结论：现状已无并发丢槽位。articleDeliveries 表自阅读功能首提交
 * （f6d8991）起就有唯一索引 article_deliveries_user_slot_date_idx
 * （userId, slot, deliverDate），且 insertDelivery 用 onConflictDoUpdate
 * 以同一三元组为冲突目标做 upsert：两路并发替换时，后一条 insert 冲突后
 * 原地更新第一条，不会产生两行；delete 按旧行 id 删除，不会误删新行。
 * 唯一残留窗口是“删旧行成功、但生成新文章失败”（如文章池耗尽），此时槽位
 * 为空，下次打开 getReadingToday 会重新生成自愈（Issue 内 C-9 已说明）。
 * 因此本文件只加回归测试，不改生产代码。
 */

async function resetDb() {
  // 测试库可能还没有表（首次运行），先建表再清空
  await ensureSeeded();
  await db.execute(
    sql`truncate table review_logs, word_progress, study_sessions, daily_stats, task_claims, achievements, buildings, words, decks, players, sessions, users, article_deliveries, article_highlights, article_notes, articles restart identity cascade`,
  );
  resetSeededFlagForTest();
  __setUserForTest(null);
}

async function seedArticles(count: number): Promise<number[]> {
  const topics = ["science", "health", "culture", "technology"];
  const rows = Array.from({ length: count }, (_, i) => ({
    source: "conversation",
    title: `ReplaceDelivery 测试文章 ${i + 1}`,
    author: "Tester",
    url: `https://example.com/replace-delivery-test-${i + 1}`,
    topic: topics[i % topics.length],
    paragraphs: [`Test article ${i + 1} paragraph one.`, `Test article ${i + 1} paragraph two.`],
    wordCount: 120,
    level: 3,
    vocabIndex: {},
  }));
  const inserted = await db.insert(articles).values(rows).returning({ id: articles.id });
  return inserted.map((r) => r.id);
}

async function todayBroadRows(uid: number) {
  return db
    .select()
    .from(articleDeliveries)
    .where(and(eq(articleDeliveries.userId, uid), eq(articleDeliveries.slot, "broad"), eq(articleDeliveries.deliverDate, dateKey())));
}

async function clearBroadSlot(uid: number) {
  await db
    .delete(articleDeliveries)
    .where(and(eq(articleDeliveries.userId, uid), eq(articleDeliveries.slot, "broad"), eq(articleDeliveries.deliverDate, dateKey())));
}

describe("replaceDelivery 并发替换回归（#27）", () => {
  let testerId = 0;

  beforeAll(async () => {
    await resetDb();
    await ensureSeeded();
    const user = await createUserAccount("tester27", "test123456");
    testerId = user.id;
    __setUserForTest(user.id);
    // 6 篇候选：串行组消耗 2 篇、并发组初建 1 篇后仍剩 ≥1 篇可换
    await seedArticles(6);
  });

  afterAll(async () => {
    await resetDb();
    await pool.end();
  });

  it("串行替换：旧行删除、新行生成、进度归零", async () => {
    await clearBroadSlot(testerId);

    const first = await replaceDelivery("broad");
    expect(first.article.id).toBeGreaterThan(0);
    expect(first.status).toBe("unread");

    // 先读出进度，再换篇：旧行应被丢弃而非带进度复用
    await saveProgress(first.id, 3, 30);
    const [before] = await db.select().from(articleDeliveries).where(eq(articleDeliveries.id, first.id));
    expect(before.progressParagraph).toBe(3);
    expect(before.readSeconds).toBe(30);

    const second = await replaceDelivery("broad");
    expect(second.article.id).toBeGreaterThan(0);
    expect(second.article.id).not.toBe(first.article.id);
    expect(second.status).toBe("unread");
    expect(second.readSeconds).toBe(0);
    expect(second.progressParagraph).toBe(0);

    const rows = await todayBroadRows(testerId);
    expect(rows).toHaveLength(1);
    expect(rows[0].id).toBe(second.id);
    expect(rows[0].articleId).toBe(second.article.id);
    expect(rows[0].readSeconds).toBe(0);
    expect(rows[0].progressParagraph).toBe(0);
    expect(rows[0].status).toBe("unread");
    // 旧行已被删除
    expect(await db.select().from(articleDeliveries).where(eq(articleDeliveries.id, first.id))).toHaveLength(0);
  });

  it("并发替换：两次调用都成功、当日该槽位只有一行", async () => {
    await clearBroadSlot(testerId);
    const initial = await replaceDelivery("broad");
    await saveProgress(initial.id, 2, 30);

    const results = await Promise.allSettled([replaceDelivery("broad"), replaceDelivery("broad")]);
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(2);
    const views = results
      .filter((r): r is PromiseFulfilledResult<DeliveryView> => r.status === "fulfilled")
      .map((r) => r.value);
    for (const v of views) {
      expect(v.article.id).toBeGreaterThan(0);
      expect(v.article.title.length).toBeGreaterThan(0);
      expect(v.status).toBe("unread");
      expect(v.readSeconds).toBe(0);
      expect(v.progressParagraph).toBe(0);
    }

    // 唯一索引 + upsert 兜底：不会出现两行，也不会丢槽位
    const rows = await todayBroadRows(testerId);
    expect(rows).toHaveLength(1);
    expect(views.map((v) => v.article.id)).toContain(rows[0].articleId);
    expect(rows[0].readSeconds).toBe(0);
    expect(rows[0].progressParagraph).toBe(0);
    expect(rows[0].status).toBe("unread");
    // 行内文章真实存在
    const [art] = await db.select().from(articles).where(eq(articles.id, rows[0].articleId));
    expect(art).toBeDefined();
    expect(art.id).toBe(rows[0].articleId);
    // 被换掉的旧行已被删除
    expect(await db.select().from(articleDeliveries).where(eq(articleDeliveries.id, initial.id))).toHaveLength(0);
  });
});
