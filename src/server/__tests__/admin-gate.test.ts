import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { sql } from "drizzle-orm";
import { db, pool } from "@/db";
import { sessions } from "@/db/schema";
import { createUserAccount, listUsersForAdmin } from "../auth";
import { ensureSeeded, resetSeededFlagForTest } from "../player";
import {
  confirmAdminPassword,
  isAdminGateVerified,
  isSessionAdminGateVerified,
  markSessionAdminVerified,
  requireAdminGate,
} from "../session";
import {
  __setAdminVerifiedUntilForTest,
  __setSessionTokenForTest,
  __setUserForTest,
} from "../test-session";

/**
 * Issue #10 验收：管理员 Gate 改为真正的二次验证。
 * 验证状态只存在服务端会话行（sessions.admin_verified_until），客户端
 * cookie 里只有随机会话 token，因此伪造 wi_admin_gate cookie 无法绕过。
 * 页面层（/admin）本身需要 Next 请求上下文，无法在 vitest 里渲染，
 * 这里测它依赖的全部服务端判定：isAdminGateVerified / requireAdminGate /
 * confirmAdminPassword / 管理操作（listUsersForAdmin）。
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

describe("管理员二次验证（Issue #10，服务端标志）", () => {
  let adminId = 0;
  let userId = 0;
  const adminToken = "a".repeat(64);
  const userToken = "b".repeat(64);
  const ADMIN_PASSWORD = "admin123456";

  beforeAll(async () => {
    await resetDb();
    await ensureSeeded();
    const admin = await createUserAccount("gateadmin", ADMIN_PASSWORD);
    adminId = admin.id;
    expect(admin.role).toBe("admin");
    const user = await createUserAccount("gateuser", "user123456");
    userId = user.id;
    await insertSession(adminId, adminToken);
    await insertSession(userId, userToken);
  });

  afterEach(async () => {
    // 每个用例互不干扰：清掉验证标志与测试注入的会话 token
    await __setAdminVerifiedUntilForTest(adminToken, null);
    await __setAdminVerifiedUntilForTest(userToken, null);
    __setSessionTokenForTest(null);
  });

  afterAll(async () => {
    await resetDb();
    await pool.end();
  });

  it("未登录：gate 不通过，管理操作拒绝", async () => {
    __setSessionTokenForTest(null);
    expect(await isAdminGateVerified()).toBe(false);
    await expect(requireAdminGate()).rejects.toThrow("需要管理员权限");
    await expect(listUsersForAdmin()).rejects.toThrow("需要管理员权限");
  });

  it("非管理员：gate 不通过，管理操作拒绝", async () => {
    __setSessionTokenForTest(userToken);
    expect(await isAdminGateVerified()).toBe(false);
    expect(await isSessionAdminGateVerified(userToken)).toBe(false);
    await expect(requireAdminGate()).rejects.toThrow("需要管理员权限");
    await expect(listUsersForAdmin()).rejects.toThrow("需要管理员权限");
  });

  it("伪造 gate 无法绕过：只拿会话 token、不经服务端验证，gate 仍不通过", async () => {
    // 攻击者模型：拿到 admin 会话 token，并自行把 wi_admin_gate cookie 设为
    // 同一值（旧版 gate 的通过条件）。新版验证只读服务端会话行的标志，
    // 根本不读 wi_admin_gate cookie，所以该伪造不产生任何效果。
    __setSessionTokenForTest(adminToken);
    expect(await isSessionAdminGateVerified(adminToken)).toBe(false);
    expect(await isAdminGateVerified()).toBe(false);
    await expect(requireAdminGate()).rejects.toThrow("需要二次验证");
  });

  it("非管理员会话无法被打上验证标志", async () => {
    await expect(markSessionAdminVerified(userToken)).rejects.toThrow("需要管理员权限");
    await expect(markSessionAdminVerified("nonexistent-token")).rejects.toThrow("需要管理员权限");
  });

  it("密码二次确认通过：有效期内可进入，管理操作放行", async () => {
    __setSessionTokenForTest(adminToken);
    const admin = await confirmAdminPassword(ADMIN_PASSWORD);
    expect(admin.id).toBe(adminId);
    expect(await isAdminGateVerified()).toBe(true);
    expect(await isSessionAdminGateVerified(adminToken)).toBe(true);
    const gate = await requireAdminGate();
    expect(gate.id).toBe(adminId);
    const users = await listUsersForAdmin();
    expect(users.map((u) => u.username).sort()).toEqual(["gateadmin", "gateuser"]);
  });

  it("密码错误：二次确认失败，gate 仍不通过", async () => {
    __setSessionTokenForTest(adminToken);
    await expect(confirmAdminPassword("wrong-password")).rejects.toThrow("密码不正确");
    expect(await isAdminGateVerified()).toBe(false);
  });

  it("非管理员密码二次确认失败：即使密码正确也不是管理员", async () => {
    __setSessionTokenForTest(userToken);
    await expect(confirmAdminPassword("user123456")).rejects.toThrow("需要管理员权限");
    expect(await isAdminGateVerified()).toBe(false);
  });

  it("验证标志过期后需重新验证，管理操作随之拒绝", async () => {
    __setSessionTokenForTest(adminToken);
    await markSessionAdminVerified(adminToken);
    expect(await isAdminGateVerified()).toBe(true);
    // 把服务端标志改写为过去的时间，模拟 30 分钟有效期耗尽
    await __setAdminVerifiedUntilForTest(adminToken, new Date(Date.now() - 1000));
    expect(await isAdminGateVerified()).toBe(false);
    expect(await isSessionAdminGateVerified(adminToken)).toBe(false);
    await expect(requireAdminGate()).rejects.toThrow("需要二次验证");
    await expect(listUsersForAdmin()).rejects.toThrow("需要二次验证");
    // 重新输入正确密码后再次放行
    await confirmAdminPassword(ADMIN_PASSWORD);
    expect(await isAdminGateVerified()).toBe(true);
  });
});
