import { randomBytes } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { eq, sql } from "drizzle-orm";
import type { PgTable } from "drizzle-orm/pg-core";
import { db, pool } from "@/db";
import {
  articleDeliveries,
  articleHighlights,
  articleNotes,
  articles,
  explorationEvents,
  explorations,
  islandRaids,
  players,
  sessions,
  users,
  wordAudio,
} from "@/db/schema";
import { adminDeleteUser, createUserAccount } from "../auth";
import { ensureSeeded, resetSeededFlagForTest } from "../player";
import { confirmAdminPassword } from "../session";
import { __setUserForTest } from "../test-session";
import { startExploration } from "../exploration";

// adminDeleteUser 经 requireAdmin 鉴权，后者读 next/headers 的会话 cookie。
// 测试里没有 HTTP 请求上下文，用 mock 的 cookie 指向一条真实写入 sessions 表的
// 管理员会话，覆盖从鉴权到删库的完整路径（而不是绕过 requireAdmin）。
const tokenHolder = vi.hoisted(() => ({ token: "" }));

vi.mock("next/headers", () => ({
  cookies: async () => ({
    get: (name: string) => (name === "wi_session" && tokenHolder.token ? { value: tokenHolder.token } : undefined),
    set: () => undefined,
    delete: () => undefined,
  }),
}));

async function resetDb() {
  // 测试库可能还没有表（首次运行），先建表再清空
  await ensureSeeded();
  await db.execute(sql`truncate table article_deliveries, article_highlights, article_notes, island_raids, articles, word_audio, review_logs, word_progress, study_sessions, daily_stats, task_claims, achievements, buildings, words, decks, players, explorations, exploration_events, player_quests, inventory, purchases, region_progress, sessions, users restart identity cascade`);
  resetSeededFlagForTest();
  __setUserForTest(null);
}

async function count(table: PgTable, userId: number): Promise<number> {
  const res = await db.execute(sql`select count(*)::int as n from ${table} where user_id = ${userId}`);
  return Number((res.rows[0] as { n: number } | undefined)?.n ?? 0);
}

describe("adminDeleteUser 删用户无孤儿行 (#11)", () => {
  let adminId = 0;
  let victimId = 0;

  beforeAll(async () => {
    await resetDb();
    await ensureSeeded();
    // 首个注册用户自动成为管理员
    const admin = await createUserAccount("admin11", "test123456");
    expect(admin.role).toBe("admin");
    adminId = admin.id;
    const victim = await createUserAccount("victim11", "test123456");
    expect(victim.role).toBe("user");
    victimId = victim.id;

    // 给管理员一条真实会话，mock 的 cookie 指向它
    tokenHolder.token = randomBytes(32).toString("hex");
    await db.insert(sessions).values({
      token: tokenHolder.token,
      userId: adminId,
      expiresAt: new Date(Date.now() + 3600_000),
    });
    // #10：管理操作前置 requireAdminGate()，只建会话不够，还要真实二次验证
    // （用管理员本人口令走 confirmAdminPassword，打上服务端验证标志）
    await confirmAdminPassword("test123456");
  });

  afterAll(async () => {
    tokenHolder.token = "";
    await resetDb();
    await pool.end();
  });

  it("删用户后 4 张表无孤儿行；级联表随之清理；全局共享表不受影响", async () => {
    // 全局共享文章（所有用户读同一份），4 张表的行都挂在它下面
    const [article] = await db
      .insert(articles)
      .values({ title: "共享文章", paragraphs: ["hello world"], vocabIndex: {} })
      .returning({ id: articles.id });
    await db.insert(wordAudio).values({ wordKey: "hello", accent: "us", audio: Buffer.from([0, 1, 2]) });

    // 被删用户的 4 张表各产生一行
    await db.insert(articleDeliveries).values({ userId: victimId, articleId: article.id, slot: "deep", deliverDate: "2026-11-30" });
    await db.insert(articleHighlights).values({ userId: victimId, articleId: article.id, paragraphIndex: 0, startOffset: 0, endOffset: 5, text: "hello" });
    await db.insert(articleNotes).values({ userId: victimId, articleId: article.id, quote: "hello world" });
    await db.insert(islandRaids).values({ userId: victimId, day: "2026-11-30", waves: [] });

    // 被删用户自己的会话（应靠 FK 级联随 users 行删除）
    await db.insert(sessions).values({ token: randomBytes(32).toString("hex"), userId: victimId, expiresAt: new Date(Date.now() + 3600_000) });
    // 被删用户的一场探索及事件（explorations 在删除清单内，explorationEvents 靠 FK 级联）
    __setUserForTest(victimId);
    const run = await startExploration("beach", false);
    expect(run.totalEvents).toBeGreaterThan(0);
    __setUserForTest(null);

    expect(await count(articleDeliveries, victimId)).toBe(1);
    expect(await count(articleHighlights, victimId)).toBe(1);
    expect(await count(articleNotes, victimId)).toBe(1);
    expect(await count(islandRaids, victimId)).toBe(1);
    expect(await count(explorations, victimId)).toBe(1);
    const eventsBefore = await db.select({ n: sql<number>`count(*)::int` }).from(explorationEvents);
    expect(eventsBefore[0]?.n).toBeGreaterThan(0);
    expect(await count(sessions, victimId)).toBe(1);

    await adminDeleteUser(victimId);

    const [gone] = await db.select().from(users).where(eq(users.id, victimId));
    expect(gone).toBeUndefined();
    // 4 张表无该 userId 的行
    expect(await count(articleDeliveries, victimId)).toBe(0);
    expect(await count(articleHighlights, victimId)).toBe(0);
    expect(await count(articleNotes, victimId)).toBe(0);
    expect(await count(islandRaids, victimId)).toBe(0);
    // 级联表：explorations 已删，explorationEvents / sessions 靠 FK 级联清理，不重复删除
    expect(await count(explorations, victimId)).toBe(0);
    const eventsAfter = await db.select({ n: sql<number>`count(*)::int` }).from(explorationEvents);
    expect(eventsAfter[0]?.n).toBe(0);
    expect(await count(sessions, victimId)).toBe(0);
    // 全局共享表不受影响
    const [articleAfter] = await db.select().from(articles).where(eq(articles.id, article.id));
    expect(articleAfter).toBeDefined();
    const audioAfter = await db.select().from(wordAudio).where(eq(wordAudio.wordKey, "hello"));
    expect(audioAfter).toHaveLength(1);
    // 管理员本人及其数据不受影响
    const [adminAfter] = await db.select().from(users).where(eq(users.id, adminId));
    expect(adminAfter).toBeDefined();
    expect(await count(players, adminId)).toBe(1);
  });

  it("禁删自己、至少保留 1 个管理员的逻辑保持不变", async () => {
    await expect(adminDeleteUser(adminId)).rejects.toThrow("不能删除自己的账号");
    await expect(adminDeleteUser(999999)).rejects.toThrow("用户不存在");
    // 再造一个管理员：此时有 2 个管理员，删他应成功，恰好剩 1 个管理员。
    // 注：“至少保留 1 个管理员”的分支在单管理员时不可达——唯一管理员删自己时
    // 自删检查先触发；这里断言删除后仍剩 1 个管理员，即该底线得到保持。
    const second = await createUserAccount("second11", "test123456");
    await db.update(users).set({ role: "admin" }).where(eq(users.id, second.id));
    await adminDeleteUser(second.id);
    const [gone] = await db.select().from(users).where(eq(users.id, second.id));
    expect(gone).toBeUndefined();
    const admins = await db.select().from(users).where(eq(users.role, "admin"));
    expect(admins).toHaveLength(1);
    expect(admins[0]?.id).toBe(adminId);
  });
});
