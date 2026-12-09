import { db } from "@/db";
import {
  achievements,
  appTokens,
  articleDeliveries,
  articleHighlights,
  articleNotes,
  buildings,
  dailyStats,
  decks,
  explorations,
  inboxWords,
  inventory,
  islandRaids,
  players,
  playerQuests,
  purchases,
  regionProgress,
  reviewLogs,
  sessions,
  studySessions,
  taskClaims,
  users,
  wordProgress,
  words,
} from "@/db/schema";
import { eq, sql } from "drizzle-orm";
import { randomInt, scryptSync, timingSafeEqual } from "node:crypto";
import { BUILTIN_DECKS, rowToWord } from "@/data/vocabulary";
import { INITIAL_CABIN_SLOT } from "@/lib/game/buildings";
import { levelFromXp } from "@/lib/game/economy";
import { normalizeWord } from "@/lib/utils";
import { prefetchAudioInBackground } from "./audio";
import { createSession, currentUserId, hashPassword, requireAdminGate, revokeOtherSessions, runDummyPasswordCheck, verifyPassword } from "./session";
import { checkLoginRateLimit, checkRegisterRateLimit, recordLoginFailure, resetLoginFailures } from "./rate-limit";
import { ensureSeeded } from "./player";

type Tx = Parameters<Parameters<typeof db.transaction>[0]>;

/** 首个注册的账号自动成为管理员，并接管升级前遗留的单人数据 */
const USER_OWNED_TABLES = [
  players,
  decks,
  words,
  wordProgress,
  reviewLogs,
  studySessions,
  dailyStats,
  buildings,
  taskClaims,
  achievements,
  explorations,
  playerQuests,
  inventory,
  purchases,
  regionProgress,
  articleDeliveries,
  articleHighlights,
  articleNotes,
  islandRaids,
  // Issue #115：应用令牌与采集箱词随账号删除一起清理；首注册接管遗留数据也覆盖
  appTokens,
  inboxWords,
] as const;

function validateCredentials(username: string, password: string) {
  const name = username.trim();
  if (!/^[a-zA-Z0-9_\u4e00-\u9fa5]{2,20}$/.test(name)) throw new Error("用户名需为 2-20 位字母、数字、下划线或中文");
  if (password.length < 8) throw new Error("密码至少 8 位");
  if (password.length > 64) throw new Error("密码过长");
  return name;
}

/** 为用户准备独立的玩家档案、初始建筑与内置词库副本（已存在则跳过） */
async function seedUserGames(tx: Parameters<Parameters<typeof db.transaction>[0]>[0], userId: number): Promise<void> {
  const [existing] = await tx.select({ id: players.id }).from(players).where(eq(players.userId, userId)).limit(1);
  if (existing) return;
  await tx.insert(players).values({ userId });
  await tx.insert(buildings).values({ userId, type: "cabin", level: 1, slot: INITIAL_CABIN_SLOT }).onConflictDoNothing();
  for (const deck of BUILTIN_DECKS) {
    const [inserted] = await tx
      .insert(decks)
      .values({ userId, slug: deck.slug, name: deck.name, description: deck.description, kind: "builtin", color: deck.color })
      .returning({ id: decks.id });
    const rows = deck.words.map((r) => {
      const w = rowToWord(r);
      return { userId, ...w, deckId: inserted.id, wordKey: normalizeWord(w.word) };
    });
    await tx.insert(words).values(rows).onConflictDoNothing();
  }
  // 预取内置词库发音（后台执行，不阻塞注册）
  prefetchAudioInBackground(BUILTIN_DECKS.flatMap((d) => d.words.map((w) => rowToWord(w).word)));
}

/**
 * 生成随机初始密码（Issue #22）：14 位，只用不易混淆、不必转义的字符
 * （去掉 0/O、1/l/I），用 crypto.randomInt 逐位取，熵约 81 bit。
 * 只返回给调用方一次，由管理员当面/当次转交给新用户；不写日志、不存明文。
 */
const RANDOM_PASSWORD_ALPHABET = "abcdefghjkmnpqrstuvwxyzABCDEFGHJKMNPQRSTUVWXYZ23456789";
export const RANDOM_PASSWORD_LENGTH = 14;

export function generateRandomPassword(): string {
  let password = "";
  for (let i = 0; i < RANDOM_PASSWORD_LENGTH; i++) {
    password += RANDOM_PASSWORD_ALPHABET[randomInt(RANDOM_PASSWORD_ALPHABET.length)];
  }
  return password;
}

/**
 * 创建账号：第一个注册的用户自动成为管理员，并接管升级前遗留的单人数据；
 * 每个账号注册时获得独立的玩家档案、初始建筑与内置词库副本。
 * opts.mustChangePassword（Issue #22）：仅管理员创建账号时置位，用户首次
 * 登录后必须先改密；自行注册的账号不置位。
 */
export async function createUserAccount(
  username: string,
  password: string,
  opts: { mustChangePassword?: boolean } = {},
): Promise<{ id: number; username: string; role: string; mustChangePassword: boolean }> {
  const name = validateCredentials(username, password);
  await ensureSeeded();
  return db.transaction(async (tx) => {
    // #20 首注册竞态：count 与 insert 虽在同一事务内，但默认读已提交隔离级别下
    // 两个并发事务仍可同时读到 count=0，从而都成为管理员。事务级咨询锁
    // （key 20261203 = Issue #20 立项日期 2026-12-03）把“判定首注册 → 插入
    // 用户 → 接管遗留数据”整个临界区串行化；锁随事务提交/回滚自动释放，
    // 只阻塞并发注册，不影响登录等其它操作。
    await tx.execute(sql`select pg_advisory_xact_lock(20261203)`);
    const [dup] = await tx.select({ id: users.id }).from(users).where(eq(users.username, name));
    if (dup) throw new Error("用户名已被占用");
    const [{ count }] = await tx.select({ count: sql<number>`count(*)::int` }).from(users);
    const role = count === 0 ? "admin" : "user";
    const [user] = await tx
      .insert(users)
      .values({ username: name, passwordHash: hashPassword(password), role, mustChangePassword: opts.mustChangePassword ?? false })
      .returning();

    if (count === 0) {
      // 遗留单人数据挂到首个账号名下（全新部署没有遗留行，这批 update 空跑）
      for (const table of USER_OWNED_TABLES) {
        await tx.update(table).set({ userId: user.id }).where(sql`${table.userId} is null`);
      }
    }

    await seedUserGames(tx, user.id);
    return { id: user.id, username: user.username, role, mustChangePassword: user.mustChangePassword };
  });
}

/**
 * 账号密码校验（Issue #115 从 loginUser 抽出，供应用令牌签发复用）：
 * 限流 → 查用户 → 验密码（不存在的用户跑 dummy scrypt 抹平时序）→
 * 成功清零该用户名的失败计数（Issue #173 N9：不清 IP 维度）。错误文案与 loginUser 完全一致（“用户名或密码错误”，
 * 不泄露用户是否存在）；本函数不建会话，调用方自行决定建会话还是签令牌。
 * 限流细节见 loginUser 上方的 #9 注释。
 */
export async function verifyUserCredentials(
  username: string,
  password: string,
  opts: { ip?: string } = {},
): Promise<{ id: number; username: string; role: string; mustChangePassword: boolean }> {
  const name = username.trim();
  checkLoginRateLimit(name, opts.ip);
  const [user] = await db.select().from(users).where(eq(users.username, name));
  if (!user) {
    // Issue #146：不存在的用户也跑一次 dummy scrypt，与正常校验同等耗时，
    // 避免时序泄露用户名是否存在；错误文案与存在用户一致。
    runDummyPasswordCheck(password);
    recordLoginFailure(name, opts.ip);
    throw new Error("用户名或密码错误");
  }
  if (!verifyPassword(password, user.passwordHash)) {
    recordLoginFailure(name, opts.ip);
    throw new Error("用户名或密码错误");
  }
  resetLoginFailures(name, opts.ip);
  return { id: user.id, username: user.username, role: user.role, mustChangePassword: user.mustChangePassword };
}

/**
 * 登录（#9 限流）：
 * - 先查限流再验密码：同一用户名 15 分钟内连续失败 5 次（或同一 IP 连续
 *   失败 20 次）后直接抛限流错误（429，见 rate-limit.ts 的阈值注释），
 *   不查库、不跑 scrypt；锁定期间的试探不延长锁定。
 * - 失败记一次（含不存在的用户名，错误文案与存在用户一致，不泄露用户
 *   是否存在）；成功后只清该用户名的失败计数（Issue #173 N9：不清 IP 维度，
 *   否则同一 NAT 出口下他人的成功登录会清掉攻击者的 IP 累计），正常登录不受影响。
 * - 内存限流只做单机防护（同 #3 的 AI/TTS 限流）；现有用户密码不受影响。
 * - Issue #22：返回 mustChangePassword，置位的用户登录后须先改密才能正常
 *   使用（登录页据此跳改密页；服务端以 currentUserId() 拦截关键操作）。
 *   会话照常创建——改密接口本身要靠当前会话认出用户。
 */
export async function loginUser(
  username: string,
  password: string,
  opts: { ip?: string } = {},
): Promise<{ id: number; username: string; role: string; mustChangePassword: boolean }> {
  await ensureSeeded();
  const user = await verifyUserCredentials(username, password, opts);
  await createSession(user.id);
  return user;
}

/**
 * 自行注册并登录（#162 限流）：入口先查注册限流——同一出口 IP 一小时内
 * 注册满 10 次后直接抛 429，不建账号、不跑 seedUserGames。每次尝试都计
 * 一次（含用户名重复/格式错误）。无真实 IP（测试等无请求上下文）时不限流。
 * 注意：管理员建号（adminCreateUser）不走这里，不受此限流影响。
 */
export async function registerAndLogin(
  username: string,
  password: string,
  opts: { ip?: string } = {},
): Promise<{ id: number; username: string; role: string; mustChangePassword: boolean }> {
  checkRegisterRateLimit(opts.ip);
  const user = await createUserAccount(username, password);
  await createSession(user.id);
  return user;
}

/**
 * 自行修改密码（Issue #22）：供带 mustChangePassword 标志的用户首次登录后
 * 改密，也供普通用户主动改密。校验当前密码（防会话被盗后直接改密），新密
 * 码至少 8 位且与当前密码不同；成功后清除改密标志。
 * Issue #167：与 adminResetPassword 不同，这里只踢掉其它会话——改密后删除
 * 除当前会话外的全部会话（会话泄露后改密能止血），当前会话继续有效。
 */
export async function changePassword(currentPassword: string, newPassword: string): Promise<void> {
  const userId = await currentUserId({ allowPendingPasswordChange: true });
  if (newPassword.length < 8) throw new Error("密码至少 8 位");
  if (newPassword.length > 64) throw new Error("密码过长");
  const [row] = await db.select({ passwordHash: users.passwordHash }).from(users).where(eq(users.id, userId)).limit(1);
  if (!row || !verifyPassword(currentPassword, row.passwordHash)) throw new Error("当前密码不正确");
  if (currentPassword === newPassword) throw new Error("新密码不能与当前密码相同");
  // Issue #167：密码更新与吊销其它会话包进同一事务——删会话失败时密码也不
  // 改，避免用户看到“改密失败”但密码其实已改、旧密码重试又报“当前密码不正确”。
  await db.transaction(async (tx) => {
    await tx
      .update(users)
      .set({ passwordHash: hashPassword(newPassword), mustChangePassword: false })
      .where(eq(users.id, userId));
    await revokeOtherSessions(userId, tx);
  });
}

// ---------- 后台管理 ----------

export interface AdminUserRow {
  id: number;
  username: string;
  role: string;
  createdAt: string;
  level: number;
  coins: number;
  xp: number;
  totalWords: number;
  learned: number;
  mastered: number;
  mustChangePassword: boolean;
}

export async function listUsersForAdmin(): Promise<AdminUserRow[]> {
  // 管理操作前置门禁（Issue #10）：requireAdmin + 服务端二次验证标志
  await requireAdminGate();
  const rows = await db
    .select({
      id: users.id,
      username: users.username,
      role: users.role,
      createdAt: users.createdAt,
      mustChangePassword: users.mustChangePassword,
      coins: players.coins,
      xp: players.xp,
      totalWords: sql<number>`(select count(*)::int from ${words} where ${words.userId} = ${users.id})`,
      learned: sql<number>`(select count(*)::int from ${wordProgress} where ${wordProgress.userId} = ${users.id} and ${wordProgress.status} <> 'new')`,
      mastered: sql<number>`(select count(*)::int from ${wordProgress} where ${wordProgress.userId} = ${users.id} and ${wordProgress.status} = 'mastered')`,
    })
    .from(users)
    .leftJoin(players, eq(players.userId, users.id))
    .orderBy(users.id);
  return rows.map((r) => ({
    id: r.id,
    username: r.username,
    role: r.role,
    createdAt: r.createdAt.toISOString(),
    level: r.xp != null ? levelFromXp(r.xp).level : 1,
    coins: r.coins ?? 0,
    xp: r.xp ?? 0,
    totalWords: r.totalWords,
    learned: r.learned,
    mastered: r.mastered,
    mustChangePassword: r.mustChangePassword,
  }));
}

/**
 * 管理员创建用户（Issue #22）：不再接受管理员自填的初始密码（此前惯用
 * 123456，人人皆知），改为服务端生成 14 位随机密码，并把用户置为“须改密”。
 * 随机密码只随本次返回值交给管理员展示一次：不写日志、不存明文、不提供
 * 再次查询的接口；管理员须当次把密码转交给新用户，用户首次登录后强制改密。
 * 返回值里的 password 就是唯一一次交付，调用方（Action → 管理界面）负责
 * 只展示一次，展示后不再从任何接口取回。
 */
export async function adminCreateUser(username: string): Promise<{ id: number; username: string; role: string; password: string }> {
  await requireAdminGate();
  const password = generateRandomPassword();
  const user = await createUserAccount(username, password, { mustChangePassword: true });
  if (user.role === "admin") throw new Error("管理员账号已存在，新注册的账号将不是管理员");
  return { id: user.id, username: user.username, role: user.role, password };
}

export async function adminResetPassword(userId: number, newPassword: string): Promise<void> {
  await requireAdminGate();
  if (newPassword.length < 8) throw new Error("密码至少 8 位");
  await db.update(users).set({ passwordHash: hashPassword(newPassword), mustChangePassword: true }).where(eq(users.id, userId));
  // 重置密码后让该用户的所有会话失效；下次登录须先改密（M1，Issue #22）
  await db.delete(sessions).where(eq(sessions.userId, userId));
}

export async function adminDeleteUser(userId: number): Promise<void> {
  const admin = await requireAdminGate();
  if (admin.id === userId) throw new Error("不能删除自己的账号");
  const [target] = await db.select().from(users).where(eq(users.id, userId));
  if (!target) throw new Error("用户不存在");
  if (target.role === "admin") {
    const [{ count }] = await db.select({ count: sql<number>`count(*)::int` }).from(users).where(eq(users.role, "admin"));
    if (count <= 1) throw new Error("至少保留一个管理员账号");
  }
  await db.transaction(async (tx) => {
    for (const table of USER_OWNED_TABLES) {
      await tx.delete(table).where(eq(table.userId, userId));
    }
    await tx.delete(users).where(eq(users.id, userId));
  });
}
