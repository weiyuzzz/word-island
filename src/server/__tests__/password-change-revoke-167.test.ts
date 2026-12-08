import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { eq, sql } from "drizzle-orm";
import { db, pool } from "@/db";
import { sessions, users } from "@/db/schema";
import { adminResetPassword, changePassword, createUserAccount } from "../auth";
import { ensureSeeded, resetSeededFlagForTest } from "../player";
import { currentUserId, getSessionUser, hashPassword } from "../session";
import {
  __setAdminVerifiedUntilForTest,
  __setSessionTokenForTest,
  __setUserForTest,
} from "../test-session";
import { createDeck } from "../vocab";

/**
 * Issue #167 验收：自改密吊销其它会话。
 * changePassword 成功后删除除当前会话外的全部会话（保留当前会话，避免把
 * 本人踢下线）；旧会话调 Server Action 应失败；管理员重置仍删全部会话；
 * 无当前会话 token 时不误删。
 */
async function resetDb() {
  await ensureSeeded();
  await db.execute(sql`truncate table review_logs, word_progress, study_sessions, daily_stats, task_claims, achievements, buildings, words, decks, players, explorations, exploration_events, player_quests, inventory, purchases, region_progress, article_deliveries, article_highlights, article_notes, island_raids, articles, word_audio, sessions, users restart identity cascade`);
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

async function sessionTokens(userId: number): Promise<string[]> {
  const rows = await db.select({ token: sessions.token }).from(sessions).where(eq(sessions.userId, userId));
  return rows.map((r) => r.token);
}

describe("自改密吊销其它会话（Issue #167，真实数据库）", () => {
  const ADMIN_TOKEN = "a".repeat(64);
  const CURRENT_TOKEN = "c".repeat(64);
  const OTHER_TOKEN = "d".repeat(64);
  const PASSWORD = "old-password-1";
  let adminId = 0;
  let userId = 0;

  beforeAll(async () => {
    await resetDb();
    const admin = await createUserAccount("admin167", "admin-password-1");
    adminId = admin.id;
    expect(admin.role).toBe("admin");
    const user = await createUserAccount("revokeuser", PASSWORD);
    userId = user.id;
  });

  // 每用例只恢复被上个用例改过的状态（密码、会话行、注入），不重建账号：
  // 全量 resetDb + seedUserGames 每次约 8 秒，beforeEach 默认 hook 超时只有
  // 10 秒，机器并行跑其它协调员的套件时很容易超时并留下半截状态。
  beforeEach(async () => {
    await db
      .update(users)
      .set({ passwordHash: hashPassword(PASSWORD), mustChangePassword: false })
      .where(eq(users.id, userId));
    await db.delete(sessions).where(eq(sessions.userId, userId));
    await insertSession(userId, CURRENT_TOKEN);
    await insertSession(userId, OTHER_TOKEN);
    await db.delete(sessions).where(eq(sessions.userId, adminId));
    await insertSession(adminId, ADMIN_TOKEN);
    __setUserForTest(userId);
    __setSessionTokenForTest(CURRENT_TOKEN);
  });

  afterEach(async () => {
    __setUserForTest(null);
    __setSessionTokenForTest(null);
  });

  afterAll(async () => {
    await resetDb();
    await pool.end();
  });

  it("改密后其它会话行被删、当前会话行保留", async () => {
    await changePassword(PASSWORD, "new-password-1");
    expect(await sessionTokens(userId)).toEqual([CURRENT_TOKEN]);
    // 他人会话不受影响
    expect(await sessionTokens(adminId)).toEqual([ADMIN_TOKEN]);
  });

  it("旧会话取不到用户、调 Server Action 失败", async () => {
    await changePassword(PASSWORD, "new-password-1");
    // 只留会话 token 注入、清掉用户注入，让校验真正走会话行
    __setUserForTest(null);
    __setSessionTokenForTest(OTHER_TOKEN);
    expect(await getSessionUser()).toBeNull();
    await expect(currentUserId()).rejects.toThrow("未登录，请先登录");
    // 换回当前会话则正常，确认只吊销了旧会话
    __setSessionTokenForTest(CURRENT_TOKEN);
    expect(await getSessionUser())?.toMatchObject({ id: userId });
  });

  it("当前会话改密后继续可用", async () => {
    await changePassword(PASSWORD, "new-password-1");
    // 只留会话 token 注入、清掉用户注入，让校验真正走会话行
    __setUserForTest(null);
    expect(await getSessionUser())?.toMatchObject({ id: userId, username: "revokeuser" });
    expect(await currentUserId()).toBe(userId);
    const deck = await createDeck("我的词库", "");
    expect(deck.name).toBe("我的词库");
  });

  it("管理员重置仍删该用户全部会话（含当前会话）", async () => {
    __setUserForTest(adminId);
    __setSessionTokenForTest(ADMIN_TOKEN);
    await __setAdminVerifiedUntilForTest(ADMIN_TOKEN, new Date(Date.now() + 30 * 60 * 1000));
    await adminResetPassword(userId, "reset-password-1");
    expect(await sessionTokens(userId)).toEqual([]);
  });

  it("无当前会话 token 时不误删任何会话", async () => {
    __setSessionTokenForTest(null);
    await changePassword(PASSWORD, "new-password-1");
    expect((await sessionTokens(userId)).sort()).toEqual([CURRENT_TOKEN, OTHER_TOKEN].sort());
  });

  it("改密失败不吊销任何会话", async () => {
    await expect(changePassword("wrong-current-1", "new-password-1")).rejects.toThrow("当前密码不正确");
    await expect(changePassword(PASSWORD, PASSWORD)).rejects.toThrow("新密码不能与当前密码相同");
    expect((await sessionTokens(userId)).sort()).toEqual([CURRENT_TOKEN, OTHER_TOKEN].sort());
  });

  it("当前会话行已不存在时不误删其它会话", async () => {
    // 模拟校验通过后、吊销执行前当前会话行被另一处删掉：注入一个库里没有
    // 的 token，revoke 应直接返回，两个真实会话行都保留
    __setSessionTokenForTest("e".repeat(64));
    await changePassword(PASSWORD, "new-password-1");
    expect((await sessionTokens(userId)).sort()).toEqual([CURRENT_TOKEN, OTHER_TOKEN].sort());
    __setSessionTokenForTest(CURRENT_TOKEN);
    expect(await getSessionUser())?.toMatchObject({ id: userId });
  });
});
