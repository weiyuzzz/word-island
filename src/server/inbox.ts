import { createHash, randomBytes } from "node:crypto";
import { db } from "@/db";
import { appTokens, inboxWords } from "@/db/schema";
import { and, asc, eq, gt, inArray, isNull, sql } from "drizzle-orm";
import { normalizeWord } from "@/lib/utils";
import { isValidWordFormat, PASTE_MAX_WORD_LENGTH } from "@/lib/vocab/paste";
import { verifyUserCredentials } from "./auth";
import { ensureSeeded } from "./player";
import { checkInboxRateLimit } from "./rate-limit";
import { currentUserId } from "./session";

/**
 * Word Collector 联动（Issue #115）：应用令牌与采集箱的服务端逻辑。
 *
 * - 令牌：Collect 登录时签发，服务端只存 sha256 hex；有效期 90 天；
 *   每账号最多 5 台活跃设备，第 6 台登录拒绝。
 * - 采集箱：采集时不去重（同一词两次就是两行），去重只在导入词库时做。
 */

export const MAX_APP_DEVICES = 5;
export const APP_TOKEN_TTL_DAYS = 90;
export const INBOX_MAX_WORDS_PER_REQUEST = 100;
export const DEVICE_LIMIT_MESSAGE = "已绑定 5 台设备，请先在一台设备上退出登录或在网页端撤销一台设备后再登录";

function hashAppToken(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

/** 从 Authorization 头取 Bearer token；缺失或格式不对返回 null */
export function bearerTokenFromHeader(auth: string | null): string | null {
  if (!auth || !auth.toLowerCase().startsWith("bearer ")) return null;
  const token = auth.slice("bearer ".length).trim();
  return token || null;
}

/** 活跃令牌判定：未撤销且未过期 */
function activeTokenCondition() {
  return and(isNull(appTokens.revokedAt), gt(appTokens.expiresAt, new Date()));
}

/**
 * 签发应用令牌：先验账号密码（复用登录同一套限流与文案），再在事务内用
 * 咨询锁串行化“数活跃令牌 → 插入”临界区（仿照 #20 首注册锁写法），
 * 避免并发登录冲破 5 台上限。返回原始 token（只交付一次）与过期时间。
 */
export async function issueAppToken(
  username: string,
  password: string,
  deviceName: string,
  deviceOs: string,
  ip?: string,
): Promise<{ token: string; expiresAt: string }> {
  // S5：全新库上 Collect 登录可能是首个请求，先建表再验账号（仿照 loginUser）
  await ensureSeeded();
  const user = await verifyUserCredentials(username, password, { ip });
  const token = randomBytes(32).toString("hex");
  const expiresAt = new Date(Date.now() + APP_TOKEN_TTL_DAYS * 24 * 3600 * 1000);
  await db.transaction(async (tx) => {
    // 咨询锁 key 20261206 = Issue #115 立项日期 2026-12-06；锁随事务释放，
    // 只阻塞并发签发令牌，不影响登录等其它操作。
    await tx.execute(sql`select pg_advisory_xact_lock(20261206)`);
    const [{ count }] = await tx
      .select({ count: sql<number>`count(*)::int` })
      .from(appTokens)
      .where(and(eq(appTokens.userId, user.id), activeTokenCondition()));
    if (count >= MAX_APP_DEVICES) throw new Error(DEVICE_LIMIT_MESSAGE);
    await tx.insert(appTokens).values({
      userId: user.id,
      tokenHash: hashAppToken(token),
      deviceName,
      deviceOs,
      expiresAt,
    });
  });
  return { token, expiresAt: expiresAt.toISOString() };
}

/**
 * 校验应用令牌（供 /api/inbox/* 路由用）：已撤销或过期返回 null；
 * 命中时刷新 lastUsedAt，返回所属用户 id。
 */
export async function verifyAppToken(token: string): Promise<number | null> {
  const [row] = await db
    .select({ id: appTokens.id, userId: appTokens.userId })
    .from(appTokens)
    .where(and(eq(appTokens.tokenHash, hashAppToken(token)), activeTokenCondition()))
    .limit(1);
  if (!row) return null;
  await db.update(appTokens).set({ lastUsedAt: new Date() }).where(eq(appTokens.id, row.id));
  return row.userId;
}

export interface AppDevice {
  id: number;
  deviceName: string;
  deviceOs: string;
  createdAt: string;
  lastUsedAt: string | null;
  expiresAt: string;
}

/** 当前用户已授权的设备列表（未撤销的在前，按绑定时间倒序） */
export async function listAppDevices(): Promise<AppDevice[]> {
  const uid = await currentUserId();
  const rows = await db
    .select()
    .from(appTokens)
    .where(and(eq(appTokens.userId, uid), isNull(appTokens.revokedAt)))
    .orderBy(sql`${appTokens.createdAt} desc`);
  return rows.map((r) => ({
    id: r.id,
    deviceName: r.deviceName,
    deviceOs: r.deviceOs,
    createdAt: r.createdAt.toISOString(),
    lastUsedAt: r.lastUsedAt?.toISOString() ?? null,
    expiresAt: r.expiresAt.toISOString(),
  }));
}

/** 撤销自己的一台设备（网页端设备页用）；不存在或已撤销时抛错 */
export async function revokeAppDevice(id: number): Promise<void> {
  const uid = await currentUserId();
  const [row] = await db
    .update(appTokens)
    .set({ revokedAt: new Date() })
    .where(and(eq(appTokens.id, id), eq(appTokens.userId, uid), isNull(appTokens.revokedAt)))
    .returning({ id: appTokens.id });
  if (!row) throw new Error("设备不存在或已撤销");
}

/** Collect 退出登录用：撤销 Bearer 令牌对应的那一台；无效令牌返回 false */
export async function revokeOwnAppToken(token: string): Promise<boolean> {
  const [row] = await db
    .update(appTokens)
    .set({ revokedAt: new Date() })
    .where(and(eq(appTokens.tokenHash, hashAppToken(token)), isNull(appTokens.revokedAt)))
    .returning({ id: appTokens.id });
  return Boolean(row);
}

// ---------- 采集箱 ----------

export interface InboxItem {
  id: number;
  word: string;
  source: string;
  capturedAt: string;
  createdAt: string;
}

/** 逐词校验：归一化后只允许英文字母（含拉丁扩展）、连字符、撇号，长度 1–64；返回非法词原形列表 */
export function findInvalidWords(words: string[]): string[] {
  const invalid: string[] = [];
  for (const raw of words) {
    const key = normalizeWord(raw);
    if (!key || key.length > PASTE_MAX_WORD_LENGTH || !isValidWordFormat(key)) invalid.push(raw.trim());
  }
  return invalid;
}

function assertWordsValid(words: string[]): void {
  const invalid = findInvalidWords(words);
  if (invalid.length > 0) {
    throw new Error(`以下单词格式无效，仅支持英文字母、连字符与撇号，每行一个单词：${invalid.slice(0, 10).join("、")}${invalid.length > 10 ? " 等" : ""}`);
  }
}

/** 采集箱列表：当前用户待处理的行，按加入时间升序、id 升序（先加在前） */
export async function listInbox(): Promise<{ items: InboxItem[]; pendingCount: number }> {
  const uid = await currentUserId();
  const rows = await db
    .select()
    .from(inboxWords)
    .where(and(eq(inboxWords.userId, uid), eq(inboxWords.status, "pending")))
    .orderBy(asc(inboxWords.createdAt), asc(inboxWords.id));
  const items = rows.map((r) => ({
    id: r.id,
    word: r.word,
    source: r.source,
    capturedAt: r.capturedAt.toISOString(),
    createdAt: r.createdAt.toISOString(),
  }));
  return { items, pendingCount: items.length };
}

/**
 * 写入采集箱（内部共用）：不做批量内去重，重复词原样保留两行；
 * word 与 wordKey 都存归一化小写，与粘贴流口径一致（S1：
 * 原形 "hello!" 校验能过却带 "!" 入库，现统一存 normalizeWord 后）。
 */
export async function insertInboxWords(userId: number, words: string[], source: string): Promise<string[]> {
  assertWordsValid(words);
  const values = words.map((raw) => {
    const word = normalizeWord(raw);
    return { userId, word, wordKey: word, source };
  });
  await db.insert(inboxWords).values(values);
  return values.map((v) => v.word);
}

/**
 * API 路由入口（POST /api/inbox/words）：验 token → 限流 → 校验 → 写入。
 * 调用方（路由）据此返回 401/429/400；本函数只抛业务错误。
 */
export async function captureInboxWords(
  token: string,
  words: string[],
  device?: string,
): Promise<{ userId: number; accepted: string[] }> {
  const userId = await verifyAppToken(token);
  if (userId == null) throw new Error("应用令牌无效或已过期，请重新登录");
  checkInboxRateLimit(userId);
  const [deviceRow] = await db
    .select({ deviceName: appTokens.deviceName })
    .from(appTokens)
    .where(eq(appTokens.tokenHash, hashAppToken(token)))
    .limit(1);
  const source = device?.trim() || deviceRow?.deviceName || "";
  const accepted = await insertInboxWords(userId, words, source);
  return { userId, accepted };
}

/** 网页手动添加：当前用户，source 固定“网页” */
export async function addInboxWords(words: string[], source = "网页"): Promise<string[]> {
  const uid = await currentUserId();
  return insertInboxWords(uid, words, source);
}

/** 书屿划词收进采集箱（#118 遗留，#115 评论 7446319055）：只传词，source 固定“书屿划词” */
export async function addToInbox(word: string): Promise<{ id: number }> {
  const uid = await currentUserId();
  assertWordsValid([word]);
  const clean = normalizeWord(word);
  const [row] = await db
    .insert(inboxWords)
    .values({ userId: uid, word: clean, wordKey: normalizeWord(clean), source: "书屿划词" })
    .returning({ id: inboxWords.id });
  return { id: row.id };
}

/** 行内编辑：只改自己的 pending 行，新词同样校验 */
export async function updateInboxWord(id: number, word: string): Promise<void> {
  const uid = await currentUserId();
  assertWordsValid([word]);
  // 与 S1 的写入口径一致：存归一化小写词（行内编辑 "Hello!" 也存成 hello），
  // 不只 trim；wordKey 同样归一化。
  const clean = normalizeWord(word);
  const [row] = await db
    .update(inboxWords)
    .set({ word: clean, wordKey: normalizeWord(clean) })
    .where(and(eq(inboxWords.id, id), eq(inboxWords.userId, uid), eq(inboxWords.status, "pending")))
    .returning({ id: inboxWords.id });
  if (!row) throw new Error("单词不存在或已处理");
}

/** 忽略选中：置 status=ignored，不记黑名单；只动自己的 pending 行 */
export async function ignoreInboxWords(ids: number[]): Promise<{ count: number }> {
  const uid = await currentUserId();
  if (ids.length === 0) return { count: 0 };
  const rows = await db
    .update(inboxWords)
    .set({ status: "ignored" })
    .where(and(eq(inboxWords.userId, uid), eq(inboxWords.status, "pending"), inArray(inboxWords.id, ids)))
    .returning({ id: inboxWords.id });
  return { count: rows.length };
}

/** 导入成功后标记：置 status=imported；只动自己的 pending 行 */
export async function markInboxImported(ids: number[]): Promise<{ count: number }> {
  const uid = await currentUserId();
  if (ids.length === 0) return { count: 0 };
  const rows = await db
    .update(inboxWords)
    .set({ status: "imported" })
    .where(and(eq(inboxWords.userId, uid), eq(inboxWords.status, "pending"), inArray(inboxWords.id, ids)))
    .returning({ id: inboxWords.id });
  return { count: rows.length };
}
