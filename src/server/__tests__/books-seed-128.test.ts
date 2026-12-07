import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { sql } from "drizzle-orm";
import { eq } from "drizzle-orm";
import { db, pool } from "@/db";
import { books, chapters, sessions } from "@/db/schema";
import { createUserAccount } from "../auth";
import { ensureSeeded, resetSeededFlagForTest } from "../player";
import { __setSessionTokenForTest, __setUserForTest } from "../test-session";
import { createBook, insertSystemBook, listBooks, listSystemBooksForAdmin, setBookRecommended } from "../books";

/**
 * Issue #128：系统书写入（幂等）/ 管理员推书 / 推荐开关与置顶排序。
 * 跑在独立测试库上；每次用例前清空并重建种子用户（books.test.ts 同款）。
 */

async function resetDb() {
  await ensureSeeded();
  await db.execute(
    sql`truncate table review_logs, word_progress, study_sessions, daily_stats, task_claims, achievements, buildings, words, decks, players, explorations, exploration_events, player_quests, inventory, purchases, region_progress, article_deliveries, article_highlights, article_notes, island_raids, articles, word_audio, dictionary_entries, word_examples, sessions, users, book_notes, book_highlights, book_progress, chapters, books restart identity cascade`,
  );
  resetSeededFlagForTest();
  __setUserForTest(null);
  __setSessionTokenForTest(null);
}

/** 直接在服务端建会话行（绕过 cookies()，测试环境没有请求上下文）；admin-gate.test.ts 同款 */
async function insertSession(userId: number, token: string) {
  await db.insert(sessions).values({
    token,
    userId,
    expiresAt: new Date(Date.now() + 30 * 24 * 3600 * 1000),
  });
}

function twoChapterTxt(): string {
  const para = (s: string) => `${s} `.repeat(12).trim();
  return ["Chapter 1", "", para("First chapter."), "", para("Still first chapter."), "", "Chapter 2", "", para("Second chapter."), "", para("Still second chapter.")].join("\n");
}

describe("系统书与管理员推书（Issue #128）", () => {
  let adminId = 0;
  let userId = 0;
  const adminToken = "c".repeat(64);
  const userToken = "d".repeat(64);

  /** 切身份：userId 注入供 currentUserId 用，会话 token 供 requireAdmin 用 */
  function asUser(id: number, token: string) {
    __setUserForTest(id);
    __setSessionTokenForTest(token);
  }

  beforeEach(async () => {
    await resetDb();
    await ensureSeeded();
    const admin = await createUserAccount("seedadmin", "admin123456");
    adminId = admin.id;
    expect(admin.role).toBe("admin");
    const user = await createUserAccount("seedreader", "user123456");
    userId = user.id;
    await insertSession(adminId, adminToken);
    await insertSession(userId, userToken);
    asUser(userId, userToken);
  });

  afterAll(async () => {
    await resetDb();
    await pool.end();
  });

  it("系统书写入后普通用户可见、可读，归属为系统", async () => {
    asUser(adminId, adminToken);
    const { bookId, chapterCount, skipped } = await insertSystemBook({ title: "Seed Book", author: "Tester", format: "txt", content: twoChapterTxt() });
    expect(skipped).toBe(false);
    expect(chapterCount).toBe(2);
    const [row] = await db.select().from(books).where(eq(books.id, bookId));
    expect(row.userId).toBeNull();
    expect(row.source).toBe("system");
    expect(row.recommended).toBe(false);
    asUser(userId, userToken);
    const listed = await listBooks();
    expect(listed).toHaveLength(1);
    expect(listed[0].title).toBe("Seed Book");
    expect(listed[0].ownedByMe).toBe(false);
    expect(listed[0].recommended).toBe(false);
    const chapterRows = await db.select().from(chapters).where(eq(chapters.bookId, bookId));
    expect(chapterRows).toHaveLength(2);
  });

  it("普通用户调 insertSystemBook 应拒绝（须管理员）", async () => {
    await expect(insertSystemBook({ title: "Seed Book", format: "txt", content: twoChapterTxt() })).rejects.toThrow("需要管理员权限");
  });

  it("幂等：同名系统书重跑不重复写", async () => {
    asUser(adminId, adminToken);
    const first = await insertSystemBook({ title: "Seed Book", format: "txt", content: twoChapterTxt() });
    const second = await insertSystemBook({ title: "Seed Book", format: "txt", content: twoChapterTxt() });
    expect(second.skipped).toBe(true);
    expect(second.bookId).toBe(first.bookId);
    asUser(userId, userToken);
    const listed = await listBooks();
    expect(listed).toHaveLength(1);
  });

  it("并发：两人同时推同名系统书只写一本（唯一索引兜底）", async () => {
    asUser(adminId, adminToken);
    const [a, b] = await Promise.all([
      insertSystemBook({ title: "Race Book", format: "txt", content: twoChapterTxt() }),
      insertSystemBook({ title: "Race Book", format: "txt", content: twoChapterTxt() }),
    ]);
    expect(a.bookId).toBe(b.bookId);
    expect([a.skipped, b.skipped].sort()).toEqual([false, true]);
    const rows = await db.select().from(books).where(eq(books.title, "Race Book"));
    expect(rows).toHaveLength(1);
    const chapterRows = await db.select().from(chapters).where(eq(chapters.bookId, a.bookId));
    expect(chapterRows).toHaveLength(2);
  });

  it("推荐的系统书在书架里置顶", async () => {
    asUser(adminId, adminToken);
    await insertSystemBook({ title: "Plain Book", format: "txt", content: twoChapterTxt() });
    await insertSystemBook({ title: "Star Book", format: "txt", content: twoChapterTxt(), recommended: true });
    asUser(userId, userToken);
    const listed = await listBooks();
    expect(listed.map((b) => b.title)).toEqual(["Star Book", "Plain Book"]);
    expect(listed[0].recommended).toBe(true);
  });

  it("管理员可标/取消推荐；普通用户与私有书不可标", async () => {
    asUser(adminId, adminToken);
    const { bookId } = await insertSystemBook({ title: "Seed Book", format: "txt", content: twoChapterTxt() });
    // 普通用户标推荐应拒绝
    asUser(userId, userToken);
    await expect(setBookRecommended(bookId, true)).rejects.toThrow();
    // 管理员标推荐
    asUser(adminId, adminToken);
    await setBookRecommended(bookId, true);
    asUser(userId, userToken);
    expect((await listBooks())[0].recommended).toBe(true);
    // 管理员取消推荐
    asUser(adminId, adminToken);
    await setBookRecommended(bookId, false);
    asUser(userId, userToken);
    expect((await listBooks())[0].recommended).toBe(false);
    // 私有书不可标
    const mine = await createBook({ title: "My Book", format: "txt", content: twoChapterTxt() });
    asUser(adminId, adminToken);
    await expect(setBookRecommended(mine.bookId, true)).rejects.toThrow("书籍不存在");
  });

  it("后台系统书列表只含系统书，普通用户不可读", async () => {
    asUser(adminId, adminToken);
    await insertSystemBook({ title: "Seed Book", format: "txt", content: twoChapterTxt(), recommended: true });
    asUser(userId, userToken);
    await createBook({ title: "My Book", format: "txt", content: twoChapterTxt() });
    // 普通用户读后台列表应拒绝
    await expect(listSystemBooksForAdmin()).rejects.toThrow();
    asUser(adminId, adminToken);
    const rows = await listSystemBooksForAdmin();
    expect(rows).toHaveLength(1);
    expect(rows[0].title).toBe("Seed Book");
    expect(rows[0].recommended).toBe(true);
  });
});
