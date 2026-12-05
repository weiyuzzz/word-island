import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { eq, sql } from "drizzle-orm";
import { db, pool } from "@/db";
import { sessions, users } from "@/db/schema";
import { adminCreateUser, adminResetPassword, changePassword, createUserAccount, generateRandomPassword, listUsersForAdmin, loginUser, RANDOM_PASSWORD_LENGTH } from "../auth";
import { ensureSeeded, resetSeededFlagForTest } from "../player";
import { confirmAdminPassword } from "../session";
import { __setUserForTest } from "../test-session";
import { adminCreateUserAction, createDeckAction, loginAction } from "../actions";
import { createDeck } from "../vocab";

// loginUser 成功后要写会话 cookie，而 vitest 里没有 Next 请求上下文，
// 用内存 cookie jar 替掉 next/headers（只替上下文，不管业务逻辑）。
const cookieStore = vi.hoisted(() => new Map<string, string>());
vi.mock("next/headers", () => ({
  cookies: vi.fn(async () => ({
    get: (name: string) => {
      const v = cookieStore.get(name);
      return v === undefined ? undefined : { value: v };
    },
    set: (name: string, value: string) => {
      cookieStore.set(name, value);
    },
    delete: (name: string) => {
      cookieStore.delete(name);
    },
  })),
  headers: vi.fn(async () => new Headers({ "x-forwarded-for": "203.0.113.99" })),
}));

async function resetDb() {
  await ensureSeeded();
  await db.execute(
    sql`truncate table review_logs, word_progress, study_sessions, daily_stats, task_claims, achievements, buildings, words, decks, players, sessions, users restart identity cascade`,
  );
  resetSeededFlagForTest();
  __setUserForTest(null);
  cookieStore.clear();
}

/** 每 test 一个全新管理员（首注册即 admin），并通过 #10 二次验证拿到管理门禁 */
async function setupAdmin() {
  const admin = await createUserAccount("admin22", "admin-password-1");
  await loginUser("admin22", "admin-password-1");
  await confirmAdminPassword("admin-password-1");
  return admin;
}

describe("随机初始密码 + 强制首次改密（#22，真实数据库）", () => {
  beforeAll(async () => {
    await resetDb();
  });

  beforeEach(async () => {
    await resetDb();
    await setupAdmin();
  });

  afterAll(async () => {
    await resetDb();
    await pool.end();
  });

  it("generateRandomPassword：14 位、无易混淆字符、两次生成不同", () => {
    const a = generateRandomPassword();
    const b = generateRandomPassword();
    expect(a).toHaveLength(RANDOM_PASSWORD_LENGTH);
    expect(a).toHaveLength(14);
    expect(a).not.toBe(b);
    expect(a).not.toContain("123456");
    // 字符集去掉 0/O、1/l/I，不必转义、方便抄写
    expect(a).not.toMatch(/[0O1lI]/);
    expect(a).toMatch(/^[A-Za-z0-9]+$/);
  });

  it("管理员创建用户：返回随机密码，两次创建的密码不同", async () => {
    const first = await adminCreateUser("newbie1");
    const second = await adminCreateUser("newbie2");
    expect(first.password).toHaveLength(14);
    expect(second.password).toHaveLength(14);
    expect(first.password).not.toBe(second.password);
    expect(first.password).not.toBe("123456");
    const [row] = await db.select().from(users).where(eq(users.username, "newbie1"));
    expect(row.mustChangePassword).toBe(true);
  });

  it("adminCreateUserAction 同样返回随机密码", async () => {
    const res = await adminCreateUserAction({ username: "actionuser" });
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.data.password).toHaveLength(14);
    expect(res.data.username).toBe("actionuser");
  });

  it("123456 登录失败；随机密码可登录但返回须改密标志", async () => {
    const created = await adminCreateUser("newbie3");
    await expect(loginUser("newbie3", "123456")).rejects.toThrow("用户名或密码错误");
    const ok = await loginUser("newbie3", created.password);
    expect(ok.username).toBe("newbie3");
    expect(ok.mustChangePassword).toBe(true);
    // loginAction 同样透传标志，登录页据此跳改密页
    const actionRes = await loginAction({ username: "newbie3", password: created.password });
    expect(actionRes.ok).toBe(true);
    if (actionRes.ok) expect(actionRes.data.mustChangePassword).toBe(true);
  });

  it("未改密前关键操作被拦：服务端函数与 Action 都拒绝", async () => {
    await adminCreateUser("newbie4");
    const [row] = await db.select().from(users).where(eq(users.username, "newbie4"));
    __setUserForTest(row.id);
    await expect(createDeck("我的词库", "")).rejects.toThrow("请先修改初始密码");
    const res = await createDeckAction("我的词库", "");
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.error).toBe("请先修改初始密码");
    __setUserForTest(null);
  });

  it("改密后标志清除：旧随机密码失效、新密码可登录、关键操作放行", async () => {
    const created = await adminCreateUser("newbie5");
    const [row] = await db.select().from(users).where(eq(users.username, "newbie5"));
    __setUserForTest(row.id);
    await changePassword(created.password, "my-new-password-1");
    const [after] = await db.select().from(users).where(eq(users.id, row.id));
    expect(after.mustChangePassword).toBe(false);
    // 改密后关键操作放行
    const deck = await createDeck("我的词库", "");
    expect(deck.name).toBe("我的词库");
    __setUserForTest(null);
    // 旧随机密码失效，新密码可登录且不再须改密
    await expect(loginUser("newbie5", created.password)).rejects.toThrow("用户名或密码错误");
    const ok = await loginUser("newbie5", "my-new-password-1");
    expect(ok.mustChangePassword).toBe(false);
  });

  it("改密校验：当前密码错、新密码与当前相同、新密码 7 位都被拒", async () => {
    const created = await adminCreateUser("newbie6");
    const [row] = await db.select().from(users).where(eq(users.username, "newbie6"));
    __setUserForTest(row.id);
    await expect(changePassword("wrong-current-1", "my-new-password-1")).rejects.toThrow("当前密码不正确");
    await expect(changePassword(created.password, created.password)).rejects.toThrow("新密码不能与当前密码相同");
    await expect(changePassword(created.password, "1234567")).rejects.toThrow("密码至少 8 位");
    // 三次失败后标志仍在，随机密码仍可登录
    const [after] = await db.select().from(users).where(eq(users.id, row.id));
    expect(after.mustChangePassword).toBe(true);
    __setUserForTest(null);
  });

  it("自行注册的账号不置位；迁移默认值 false，不误伤存量用户", async () => {
    const self = await createUserAccount("selfreg22", "self-password-1");
    expect(self.mustChangePassword).toBe(false);
    const [row] = await db.select().from(users).where(eq(users.username, "selfreg22"));
    expect(row.mustChangePassword).toBe(false);
    // 模拟存量行：不写 must_change_password 列插入，迁移默认值应为 false
    await db.execute(sql`insert into users (username, password_hash, role) values ('legacyrow22', 'x', 'user')`);
    const [legacy] = await db.select().from(users).where(eq(users.username, "legacyrow22"));
    expect(legacy.mustChangePassword).toBe(false);
  });

  it("随机密码只交付一次：管理列表不含任何密码信息", async () => {
    const created = await adminCreateUser("newbie7");
    const rows = await listUsersForAdmin();
    const target = rows.find((r) => r.username === "newbie7");
    expect(target).toBeDefined();
    expect(target?.mustChangePassword).toBe(true);
    expect(JSON.stringify(rows)).not.toContain(created.password);
    expect("password" in (target ?? {})).toBe(false);
  });

  it("管理员重置密码后：下次登录强制改密、旧会话失效、改密后恢复正常；重置管理员本人同样置位（M1）", async () => {
    // 普通用户：创建后登录一次，留下一个有效会话
    const created = await adminCreateUser("resetuser1");
    const firstLogin = await loginUser("resetuser1", created.password);
    expect(firstLogin.mustChangePassword).toBe(true);
    const sessionsBefore = await db.select().from(sessions).where(eq(sessions.userId, firstLogin.id));
    expect(sessionsBefore.length).toBeGreaterThanOrEqual(1);
    // 恢复管理员门禁（登录切走了 cookie 会话）：重新登录管理员并二次验证
    await loginUser("admin22", "admin-password-1");
    await confirmAdminPassword("admin-password-1");
    await adminResetPassword(firstLogin.id, "reset-password-1");
    // 旧会话已失效、标志已置位
    const sessionsAfter = await db.select().from(sessions).where(eq(sessions.userId, firstLogin.id));
    expect(sessionsAfter).toHaveLength(0);
    const [flagged] = await db.select().from(users).where(eq(users.id, firstLogin.id));
    expect(flagged.mustChangePassword).toBe(true);
    // 旧随机密码失效；重置后的新密码可登录但仍须改密
    await expect(loginUser("resetuser1", created.password)).rejects.toThrow("用户名或密码错误");
    const relogin = await loginUser("resetuser1", "reset-password-1");
    expect(relogin.mustChangePassword).toBe(true);
    // 改密后恢复正常：标志清除、关键操作放行、重置后的密码失效、新密码可登录且不再须改密
    __setUserForTest(firstLogin.id);
    await changePassword("reset-password-1", "my-reset-new-1");
    const [after] = await db.select().from(users).where(eq(users.id, firstLogin.id));
    expect(after.mustChangePassword).toBe(false);
    const deck = await createDeck("重置后词库", "");
    expect(deck.name).toBe("重置后词库");
    __setUserForTest(null);
    await expect(loginUser("resetuser1", "reset-password-1")).rejects.toThrow("用户名或密码错误");
    const ok = await loginUser("resetuser1", "my-reset-new-1");
    expect(ok.mustChangePassword).toBe(false);

    // 重置目标是管理员本人：同样置位
    await loginUser("admin22", "admin-password-1");
    await confirmAdminPassword("admin-password-1");
    const [adminRow] = await db.select().from(users).where(eq(users.username, "admin22"));
    await adminResetPassword(adminRow.id, "admin-reset-1");
    const [adminAfter] = await db.select().from(users).where(eq(users.id, adminRow.id));
    expect(adminAfter.mustChangePassword).toBe(true);
    const adminLogin = await loginUser("admin22", "admin-reset-1");
    expect(adminLogin.mustChangePassword).toBe(true);
    __setUserForTest(adminRow.id);
    await changePassword("admin-reset-1", "admin-password-1");
    __setUserForTest(null);
    const adminOk = await loginUser("admin22", "admin-password-1");
    expect(adminOk.mustChangePassword).toBe(false);
  });
});
