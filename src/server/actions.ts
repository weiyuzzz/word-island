"use server";

import { cookies, headers } from "next/headers";
import type { ActionResult, ApkgFieldMapping } from "@/lib/types";
import type { ImportFormat, WordInput } from "@/lib/vocab/parse";
import { claimLoginReward, getStats, updateDailyGoal } from "./dashboard";
import { buildShareCardData } from "@/lib/share-card";
import { buildAt, buyTheme, claimIsleReward, lighthouseCheckIn, moveBuilding, placeFromInventory, removeBuilding, upgradeBuilding, windmillHarvest } from "./island";
import { getRaidDetail, resolveRaidWave } from "./island-raid";
import { createSession, finishSession, restoreKnownWord, selfAssess, setFamiliarity, submitAnswer } from "./study";
import { claimTask } from "./tasks";
import { addWord, createDeck, deleteDeck, deleteWord, exportDeck, exportDeckApkg, findCrossDeckDuplicates, getWords, importWords, listDecks, matchApkgWords, matchPastedWords, restoreBuiltinDeck, shareDeck, updateWord } from "./vocab";
import {
  addInboxWords,
  addToInbox,
  ignoreInboxWords,
  listAppDevices,
  listInbox,
  markInboxImported,
  revokeAppDevice,
  updateInboxWord,
} from "./inbox";
import { exportProgress, importProgress } from "./backup";
import { MAX_BACKUP_JSON_BYTES } from "./backup-constants";
import { generateExamples, pregenerateBuiltinExamples } from "./examples";
import {
  adminCreateUser,
  adminDeleteUser,
  adminResetPassword,
  changePassword,
  listUsersForAdmin,
  loginUser,
  registerAndLogin,
} from "./auth";
import { audioStats, backfillAllAudio } from "./audio";
import { SESSION_COOKIE, confirmAdminPassword, currentUserId, destroySession, markSessionAdminVerified, requireAdminGate } from "./session";
import {
  addToReadingVocab,
  analyzeSentenceAction,
  deleteNote,
  finishArticle,
  lookupWord,
  removeHighlight,
  replaceDelivery,
  saveHighlight,
  saveNote,
  saveProgress,
  setNoteFamiliarity,
} from "./reading";
import {
  createBook,
  deleteBook,
  deleteBookNote,
  finishBook,
  insertSystemBook,
  listSystemBooksForAdmin,
  removeBookHighlight,
  saveBookHighlight,
  saveBookNote,
  saveBookProgress,
  setBookNoteFamiliarity,
  setBookRecommended,
} from "./books";
import { importManualArticle, ingestNews, ingestSource } from "./reading-source";
import { canCurrentUserReadArticle, importUserArticleFromFile, importUserArticleFromText, importUserArticleFromUrl } from "./user-articles";
import { sanitizeError, schemas } from "./validate";
import { clientIpFromHeaders } from "./rate-limit";

async function run<T>(fn: () => Promise<T>): Promise<ActionResult<T>> {
  try {
    return { ok: true, data: await fn() };
  } catch (e) {
    // Issue #173 N13：日志只打印脱敏后的错误文案，不原样打印错误对象
    //（原始错误可能含上游响应体 / 路径 / 凭证片段）；返回给客户端的同样是脱敏文案。
    console.error("[action]", sanitizeError(e));
    return { ok: false, error: sanitizeError(e) };
  }
}

// ---------- 学习 ----------
export async function startSessionAction(input: { deckId: number | null; kind: string; size: number }) {
  const parsed = schemas.startSession.safeParse(input);
  if (!parsed.success) return { ok: false, error: sanitizeError(parsed.error) } as ActionResult<never>;
  return run(() => createSession(parsed.data as Parameters<typeof createSession>[0]));
}

export async function answerAction(input: { sessionId: number; index: number; answer: string; responseMs: number; usedHint: boolean }) {
  const parsed = schemas.answer.safeParse(input);
  if (!parsed.success) return { ok: false, error: sanitizeError(parsed.error) } as ActionResult<never>;
  return run(() => submitAnswer(parsed.data));
}

export async function finishSessionAction(sessionId: number) {
  const parsed = schemas.finishSession.safeParse(sessionId);
  if (!parsed.success) return { ok: false, error: sanitizeError(parsed.error) } as ActionResult<never>;
  return run(() => finishSession(parsed.data));
}

export async function selfAssessAction(input: { wordId: number; grade: "familiar" | "ok" | "forgotten" }) {
  const parsed = schemas.selfAssess.safeParse(input);
  if (!parsed.success) return { ok: false, error: sanitizeError(parsed.error) } as ActionResult<never>;
  return run(() => selfAssess(parsed.data.wordId, parsed.data.grade));
}

/** 熟悉程度选择（Issue #98）：熟悉 = 永久退出复习；一般 / 陌生 = 继续按计划复习 */
export async function setFamiliarityAction(input: { wordId: number; familiarity: "familiar" | "ok" | "stranger" }) {
  const parsed = schemas.setFamiliarity.safeParse(input);
  if (!parsed.success) return { ok: false, error: sanitizeError(parsed.error) } as ActionResult<never>;
  return run(() => setFamiliarity(parsed.data.wordId, parsed.data.familiarity));
}

/** 统计页“恢复复习”（Issue #98）：把熟悉的词放回复习队列 */
export async function restoreKnownWordAction(wordId: number) {
  const parsed = schemas.restoreKnownWord.safeParse(wordId);
  if (!parsed.success) return { ok: false, error: sanitizeError(parsed.error) } as ActionResult<never>;
  return run(() => restoreKnownWord(parsed.data));
}

// ---------- 任务 / 奖励 ----------
export async function claimTaskAction(taskKey: string) {
  const parsed = schemas.claimTask.safeParse(taskKey);
  if (!parsed.success) return { ok: false, error: sanitizeError(parsed.error) } as ActionResult<never>;
  return run(() => claimTask(parsed.data));
}

export async function claimLoginRewardAction() {
  return run(() => claimLoginReward());
}

export async function updateDailyGoalAction(goal: number) {
  const parsed = schemas.updateDailyGoal.safeParse(goal);
  if (!parsed.success) return { ok: false, error: sanitizeError(parsed.error) } as ActionResult<never>;
  return run(() => updateDailyGoal(parsed.data));
}

/** 打卡分享卡（Issue #139）：只读——取统计页同一份 getStats()，算今日打卡数据。 */
export async function getTodayShareCardDataAction() {
  return run(async () => buildShareCardData(await getStats()));
}

// ---------- 岛屿 ----------
export async function buildAction(type: string, slot: number) {
  const parsed = schemas.build.safeParse({ type, slot });
  if (!parsed.success) return { ok: false, error: sanitizeError(parsed.error) } as ActionResult<never>;
  return run(() => buildAt(parsed.data.type, parsed.data.slot));
}

export async function upgradeAction(buildingId: number) {
  const parsed = schemas.upgrade.safeParse(buildingId);
  if (!parsed.success) return { ok: false, error: sanitizeError(parsed.error) } as ActionResult<never>;
  return run(() => upgradeBuilding(parsed.data));
}

export async function removeBuildingAction(buildingId: number) {
  const parsed = schemas.removeBuilding.safeParse(buildingId);
  if (!parsed.success) return { ok: false, error: sanitizeError(parsed.error) } as ActionResult<never>;
  return run(() => removeBuilding(parsed.data));
}

export async function moveBuildingAction(buildingId: number, slot: number) {
  const parsed = schemas.moveBuilding.safeParse({ id: buildingId, slot });
  if (!parsed.success) return { ok: false, error: sanitizeError(parsed.error) } as ActionResult<never>;
  return run(() => moveBuilding(parsed.data.id, parsed.data.slot));
}

export async function placeFromInventoryAction(itemKey: string, slot: number) {
  const parsed = schemas.placeFromInventory.safeParse({ itemKey, slot });
  if (!parsed.success) return { ok: false, error: sanitizeError(parsed.error) } as ActionResult<never>;
  return run(() => placeFromInventory(parsed.data.itemKey, parsed.data.slot));
}

export async function lighthouseCheckInAction() {
  return run(() => lighthouseCheckIn());
}

export async function windmillHarvestAction() {
  return run(() => windmillHarvest());
}

export async function claimIsleRewardAction(slug: string) {
  const parsed = schemas.isleSlug.safeParse(slug);
  if (!parsed.success) return { ok: false, error: sanitizeError(parsed.error) } as ActionResult<never>;
  return run(() => claimIsleReward(parsed.data));
}

export async function buyThemeAction(key: "tropical" | "aurora" | "sunset") {
  const parsed = schemas.themeKey.safeParse(key);
  if (!parsed.success) return { ok: false, error: sanitizeError(parsed.error) } as ActionResult<never>;
  return run(() => buyTheme(parsed.data));
}

export async function getRaidDetailAction(raidId: number) {
  const parsed = schemas.finishArticle.safeParse(raidId);
  if (!parsed.success) return { ok: false, error: sanitizeError(parsed.error) } as ActionResult<never>;
  return run(() => getRaidDetail(parsed.data));
}

export async function resolveRaidWaveAction(input: { raidId: number; waveIndex: number; answerIndex: number }) {
  const parsed = schemas.resolveRaidWave.safeParse(input);
  if (!parsed.success) return { ok: false, error: sanitizeError(parsed.error) } as ActionResult<never>;
  return run(() => resolveRaidWave(parsed.data.raidId, parsed.data.waveIndex, parsed.data.answerIndex));
}

// ---------- 词库 ----------
export async function listDecksAction() {
  return run(() => listDecks());
}

export async function getWordsAction(input: { deckId: number | null; q?: string; status?: string; wrongOnly?: boolean; limit?: number; offset?: number }) {
  const parsed = schemas.getWords.safeParse(input);
  if (!parsed.success) return { ok: false, error: sanitizeError(parsed.error) } as ActionResult<never>;
  return run(() => getWords(parsed.data as Parameters<typeof getWords>[0]));
}

export async function createDeckAction(name: string, description: string) {
  const parsed = schemas.createDeck.safeParse({ name, description });
  if (!parsed.success) return { ok: false, error: sanitizeError(parsed.error) } as ActionResult<never>;
  return run(() => createDeck(parsed.data.name, parsed.data.description));
}

export async function deleteDeckAction(id: number) {
  const parsed = schemas.deleteDeck.safeParse(id);
  if (!parsed.success) return { ok: false, error: sanitizeError(parsed.error) } as ActionResult<never>;
  return run(() => deleteDeck(parsed.data));
}

export async function restoreBuiltinDeckAction(slug: string) {
  const parsed = schemas.restoreBuiltinDeck.safeParse(slug);
  if (!parsed.success) return { ok: false, error: sanitizeError(parsed.error) } as ActionResult<never>;
  return run(() => restoreBuiltinDeck(parsed.data));
}

export async function addWordAction(deckId: number, input: WordInput) {
  const parsed = schemas.addWord.safeParse({ deckId, input });
  if (!parsed.success) return { ok: false, error: sanitizeError(parsed.error) } as ActionResult<never>;
  return run(() => addWord(parsed.data.deckId, parsed.data.input));
}

export async function updateWordAction(id: number, input: WordInput) {
  const parsed = schemas.updateWord.safeParse({ id, input });
  if (!parsed.success) return { ok: false, error: sanitizeError(parsed.error) } as ActionResult<never>;
  return run(() => updateWord(parsed.data.id, parsed.data.input));
}

export async function deleteWordAction(id: number) {
  const parsed = schemas.deleteWord.safeParse(id);
  if (!parsed.success) return { ok: false, error: sanitizeError(parsed.error) } as ActionResult<never>;
  return run(() => deleteWord(parsed.data));
}

export async function checkCrossDeckDuplicatesAction(words: string[], excludeDeckId?: number | null) {
  const parsed = schemas.checkCrossDeckDuplicates.safeParse({ words, excludeDeckId: excludeDeckId ?? null });
  if (!parsed.success) return { ok: false, error: sanitizeError(parsed.error) } as ActionResult<never>;
  return run(() => findCrossDeckDuplicates(parsed.data.words, parsed.data.excludeDeckId));
}

export async function importWordsAction(input: { deckId: number | null; newDeckName: string | null; text: string; format: ImportFormat }) {
  const parsed = schemas.importWords.safeParse(input);
  if (!parsed.success) return { ok: false, error: sanitizeError(parsed.error) } as ActionResult<never>;
  return run(() => importWords(parsed.data as Parameters<typeof importWords>[0]));
}

/** 批量粘贴自动匹配预览（Issue #97）：只做校验与匹配，不写库 */
export async function matchPastedWordsAction(input: { deckId: number | null; text: string }) {
  const parsed = schemas.matchPastedWords.safeParse(input);
  if (!parsed.success) return { ok: false, error: sanitizeError(parsed.error) } as ActionResult<never>;
  return run(() => matchPastedWords(parsed.data.deckId, parsed.data.text));
}

/** Anki .apkg 导入预览（Issue #140）：只做解析与匹配，不写库；映射不明确时返回 needsMapping */
export async function parseApkgAction(input: { deckId: number | null; dataBase64: string; mapping?: ApkgFieldMapping | null }) {
  const parsed = schemas.parseApkg.safeParse(input);
  if (!parsed.success) return { ok: false, error: sanitizeError(parsed.error) } as ActionResult<never>;
  return run(() => matchApkgWords(parsed.data.deckId, parsed.data.dataBase64, parsed.data.mapping ?? null));
}

/**
 * AI 例句生成（Issue #137）：一次请求最多 20 词（一个 AI 调用）。
 * 缓存命中不计配额；超限额时剩余词在 failed 里带配额提示，不抛错；
 * 生成失败的词同样进 failed（「暂时生成不了」），不阻塞学习。
 */
export async function generateExamplesAction(input: { items: { word: string; meaning: string }[] }) {
  const parsed = schemas.generateExamples.safeParse(input);
  if (!parsed.success) return { ok: false, error: sanitizeError(parsed.error) } as ActionResult<never>;
  return run(() => generateExamples(parsed.data.items));
}

/** 内置词表后台预生成（Issue #137）：管理员专用，内置词表缺缓存的词批量生成例句。 */
export async function pregenerateBuiltinExamplesAction(limit?: number) {
  const parsed = schemas.pregenerateBuiltinExamples.safeParse(limit);
  if (!parsed.success) return { ok: false, error: sanitizeError(parsed.error) } as ActionResult<never>;
  return run(() => pregenerateBuiltinExamples(parsed.data ?? 200));
}

export async function exportDeckAction(deckId: number, format: ImportFormat) {
  const parsed = schemas.exportDeck.safeParse({ deckId, format });
  if (!parsed.success) return { ok: false, error: sanitizeError(parsed.error) } as ActionResult<never>;
  return run(() => exportDeck(parsed.data.deckId, parsed.data.format));
}

/** 导出词库为 Anki .apkg（Issue #140）：返回 base64，客户端解码后下载 */
export async function exportDeckApkgAction(deckId: number) {
  const parsed = schemas.shareDeck.safeParse({ deckId });
  if (!parsed.success) return { ok: false, error: sanitizeError(parsed.error) } as ActionResult<never>;
  return run(() => exportDeckApkg(parsed.data.deckId));
}

// ---------- 采集箱 / 应用令牌（Issue #115） ----------

export async function listInboxAction() {
  return run(() => listInbox());
}

export async function addInboxWordsAction(words: string[], source?: string) {
  const parsed = schemas.addInboxWords.safeParse({ words, source });
  if (!parsed.success) return { ok: false, error: sanitizeError(parsed.error) } as ActionResult<never>;
  return run(() => addInboxWords(parsed.data.words, parsed.data.source ?? "网页"));
}

export async function updateInboxWordAction(id: number, word: string) {
  const parsed = schemas.updateInboxWord.safeParse({ id, word });
  if (!parsed.success) return { ok: false, error: sanitizeError(parsed.error) } as ActionResult<never>;
  return run(() => updateInboxWord(parsed.data.id, parsed.data.word));
}

export async function ignoreInboxWordsAction(ids: number[]) {
  const parsed = schemas.inboxIds.safeParse({ ids });
  if (!parsed.success) return { ok: false, error: sanitizeError(parsed.error) } as ActionResult<never>;
  return run(() => ignoreInboxWords(parsed.data.ids));
}

export async function markInboxImportedAction(ids: number[]) {
  const parsed = schemas.inboxIds.safeParse({ ids });
  if (!parsed.success) return { ok: false, error: sanitizeError(parsed.error) } as ActionResult<never>;
  return run(() => markInboxImported(parsed.data.ids));
}

/** 书屿划词收进采集箱（#118 遗留）：只传词，释义在导入时匹配 */
export async function addToInboxAction(input: { word: string }) {
  const parsed = schemas.addToInbox.safeParse(input);
  if (!parsed.success) return { ok: false, error: sanitizeError(parsed.error) } as ActionResult<never>;
  return run(() => addToInbox(parsed.data.word));
}

export async function listAppDevicesAction() {
  return run(() => listAppDevices());
}

export async function revokeAppDeviceAction(id: number) {
  const parsed = schemas.revokeAppDevice.safeParse(id);
  if (!parsed.success) return { ok: false, error: sanitizeError(parsed.error) } as ActionResult<never>;
  return run(() => revokeAppDevice(parsed.data));
}

export async function shareDeckAction(deckId: number) {
  const parsed = schemas.shareDeck.safeParse({ deckId });
  if (!parsed.success) return { ok: false, error: sanitizeError(parsed.error) } as ActionResult<never>;
  return run(() => shareDeck(parsed.data.deckId));
}

export async function exportProgressAction() {
  return run(() => exportProgress());
}

/** 导入学习进度备份（Issue #14）：content 为 exportProgress 导出的 JSON 文本 */
export async function importProgressAction(content: string) {
  return run(() => {
    // Issue #173 N14：JSON 文本大小上限——超大备份直接拒绝，不进 JSON.parse / 入库。
    if (content.length > MAX_BACKUP_JSON_BYTES) {
      throw new Error(`备份文件过大（上限 ${MAX_BACKUP_JSON_BYTES / 1024 / 1024}MB）`);
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(content);
    } catch {
      throw new Error("备份文件不是有效的 JSON");
    }
    return importProgress(parsed as Parameters<typeof importProgress>[0]);
  });
}

// ---------- 账号 ----------

/** 鉴权类 Action 的客户端 IP（#9 登录限流、#162 注册限流用）：无请求上下文（如测试）时返回 undefined，只按其它维度限流。 */
async function authClientIp(): Promise<string | undefined> {
  try {
    return clientIpFromHeaders(await headers());
  } catch {
    return undefined;
  }
}

export async function loginAction(input: { username: string; password: string }) {
  const parsed = schemas.login.safeParse(input);
  if (!parsed.success) return { ok: false, error: sanitizeError(parsed.error) } as ActionResult<never>;
  const ip = await authClientIp();
  return run(() => loginUser(parsed.data.username, parsed.data.password, { ip }));
}

/**
 * 后台专用登录：复用账号密码校验，成功后在服务端把当前会话标记为已通过
 * 二次验证（30 分钟有效，见 src/server/session.ts Issue #10）。
 * 旧版把 gate cookie 设为与会话 token 相同的值，客户端可伪造，已废弃：
 * 验证标志只存在服务端的会话行上，不再写入任何 cookie。
 */
export async function adminLoginAction(input: { username: string; password: string }) {
  const parsed = schemas.login.safeParse(input);
  if (!parsed.success) return { ok: false, error: sanitizeError(parsed.error) } as ActionResult<never>;
  const ip = await authClientIp();
  const res = await run(() => loginUser(parsed.data.username, parsed.data.password, { ip }));
  if (!res.ok) return res;
  if (res.data.role !== "admin") return { ok: false, error: "需要管理员权限" } as ActionResult<never>;
  const marked = await run(async () => {
    const jar = await cookies();
    const token = jar.get(SESSION_COOKIE)?.value;
    if (!token) throw new Error("登录状态异常，请重试");
    await markSessionAdminVerified(token);
  });
  if (!marked.ok) return { ok: false, error: marked.error } as ActionResult<never>;
  return res;
}

/**
 * 已登录管理员的密码二次确认：校验当前管理员本人的密码，通过后刷新
 * 服务端二次验证标志（30 分钟有效）。用于验证过期后重新进入管理区。
 */
export async function confirmAdminPasswordAction(input: { password: string }) {
  const parsed = schemas.confirmAdminPassword.safeParse(input);
  if (!parsed.success) return { ok: false, error: sanitizeError(parsed.error) } as ActionResult<never>;
  return run(() => confirmAdminPassword(parsed.data.password));
}

export async function registerAction(input: { username: string; password: string }) {
  const parsed = schemas.register.safeParse(input);
  if (!parsed.success) return { ok: false, error: sanitizeError(parsed.error) } as ActionResult<never>;
  const ip = await authClientIp();
  return run(() => registerAndLogin(parsed.data.username, parsed.data.password, { ip }));
}

export async function logoutAction() {
  return run(() => destroySession());
}

/**
 * 自行改密（Issue #22）：带“须改密”标志的用户首次登录后走这里；普通用户
 * 也可主动改密。改密成功后标志清除，可正常使用。
 */
export async function changePasswordAction(input: { currentPassword: string; newPassword: string }) {
  const parsed = schemas.changePassword.safeParse(input);
  if (!parsed.success) return { ok: false, error: sanitizeError(parsed.error) } as ActionResult<never>;
  return run(() => changePassword(parsed.data.currentPassword, parsed.data.newPassword));
}

// ---------- 后台管理 ----------

/**
 * 管理员创建用户（Issue #22）：只传用户名，初始密码由服务端随机生成，
 * 随本次返回值交给管理员展示一次（data.password），不写日志、不存明文，
 * 没有再次查询的接口——管理员须当次转交给新用户。
 */
export async function adminCreateUserAction(input: { username: string }) {
  const parsed = schemas.adminCreateUser.safeParse(input);
  if (!parsed.success) return { ok: false, error: sanitizeError(parsed.error) } as ActionResult<never>;
  return run(() => adminCreateUser(parsed.data.username));
}

export async function adminResetPasswordAction(userId: number, password: string) {
  const parsed = schemas.adminResetPassword.safeParse({ userId, password });
  if (!parsed.success) return { ok: false, error: sanitizeError(parsed.error) } as ActionResult<never>;
  return run(() => adminResetPassword(parsed.data.userId, parsed.data.password));
}

export async function adminDeleteUserAction(userId: number) {
  const parsed = schemas.adminDeleteUser.safeParse(userId);
  if (!parsed.success) return { ok: false, error: sanitizeError(parsed.error) } as ActionResult<never>;
  return run(() => adminDeleteUser(parsed.data));
}

export async function listUsersForAdminAction() {
  return run(() => listUsersForAdmin());
}

export async function backfillAudioAction() {
  return run(async () => backfillAllAudio("us", await currentUserId()));
}

export async function audioStatsAction() {
  return run(async () => audioStats("us", await currentUserId()));
}

// ---------- 书屿 ----------

export async function replaceDeliveryAction(slot: "deep" | "broad" | "news") {
  const parsed = schemas.readingSlot.safeParse(slot);
  if (!parsed.success) return { ok: false, error: sanitizeError(parsed.error) } as ActionResult<never>;
  return run(() => replaceDelivery(parsed.data));
}

export async function saveReadingProgressAction(input: { deliveryId: number; paragraphIndex: number; addSeconds: number }) {
  const parsed = schemas.saveProgress.safeParse(input);
  if (!parsed.success) return { ok: false, error: sanitizeError(parsed.error) } as ActionResult<never>;
  return run(() => saveProgress(parsed.data.deliveryId, parsed.data.paragraphIndex, parsed.data.addSeconds));
}

export async function finishArticleAction(deliveryId: number) {
  const parsed = schemas.finishArticle.safeParse(deliveryId);
  if (!parsed.success) return { ok: false, error: sanitizeError(parsed.error) } as ActionResult<never>;
  return run(() => finishArticle(parsed.data));
}

export async function saveHighlightAction(input: {
  articleId: number;
  paragraphIndex: number;
  startOffset: number;
  endOffset: number;
  color: "sun" | "leaf" | "ocean";
}) {
  const parsed = schemas.saveHighlight.safeParse(input);
  if (!parsed.success) return { ok: false, error: sanitizeError(parsed.error) } as ActionResult<never>;
  return run(async () => {
    // Issue #125：reading.ts 的 saveHighlight 只按 articleId 取段落、不验归属；
    // 他人导入文章也在同一张表，必须在这里先验可读，否则 B 能给 A 的文章加高亮。
    // 不存在 / 他人文章一律报“文章不存在”，不透露归属。
    if (!(await canCurrentUserReadArticle(parsed.data.articleId))) throw new Error("文章不存在");
    return saveHighlight(parsed.data);
  });
}

export async function removeHighlightAction(id: number) {
  const parsed = schemas.removeHighlight.safeParse(id);
  if (!parsed.success) return { ok: false, error: sanitizeError(parsed.error) } as ActionResult<never>;
  return run(() => removeHighlight(parsed.data));
}

export async function saveNoteAction(
  input: {
    articleId: number;
    paragraphIndex: number;
    startOffset: number;
    endOffset: number;
    quote: string;
    noteType: "expression" | "phrase" | "grammar" | "long_sentence";
    content: string;
    tags: string[];
    aiAnalysis?: string | null;
  },
) {
  const parsed = schemas.saveNote.safeParse(input);
  if (!parsed.success) return { ok: false, error: sanitizeError(parsed.error) } as ActionResult<never>;
  return run(async () => {
    // Issue #125：与 saveHighlightAction 同理——saveNote 不验归属，且笔记库
    // 按笔记 userId 反查文章标题；不守在这里，B 用 A 的文章 id 写笔记就能
    // 在自己的 /notes 库里看到 A 文章的标题（startOffset=0 可绕过摘录校验）。
    if (!(await canCurrentUserReadArticle(parsed.data.articleId))) throw new Error("文章不存在");
    return saveNote(parsed.data);
  });
}

export async function noteFamiliarityAction(ids: number[], familiarity: string) {
  const parsed = schemas.noteFamiliarity.safeParse({ ids, familiarity });
  if (!parsed.success) return { ok: false, error: sanitizeError(parsed.error) } as ActionResult<never>;
  return run(() => setNoteFamiliarity(parsed.data.ids, parsed.data.familiarity));
}

export async function deleteNoteAction(id: number) {
  const parsed = schemas.deleteNote.safeParse(id);
  if (!parsed.success) return { ok: false, error: sanitizeError(parsed.error) } as ActionResult<never>;
  return run(() => deleteNote(parsed.data));
}

export async function lookupWordAction(word: string) {
  const parsed = schemas.lookupWord.safeParse(word);
  if (!parsed.success) return { ok: false, error: sanitizeError(parsed.error) } as ActionResult<never>;
  return run(() => lookupWord(parsed.data));
}

export async function addReadingWordAction(input: {
  word: string;
  meaning: string;
  phonetic?: string;
  pos?: string;
  example?: string;
  translation?: string;
}) {
  const parsed = schemas.addReadingWord.safeParse(input);
  if (!parsed.success) return { ok: false, error: sanitizeError(parsed.error) } as ActionResult<never>;
  return run(() => addToReadingVocab(parsed.data));
}

export async function analyzeSentenceAIAction(quote: string) {
  const parsed = schemas.analyzeSentence.safeParse(quote);
  if (!parsed.success) return { ok: false, error: sanitizeError(parsed.error) } as ActionResult<never>;
  // #3：会话校验只在内层 analyzeSentenceAction 做一次（伪造 wi_session
  // 也会在 currentUserId 查库时失败）；这里不重复查会话、不重复扣减配额。
  return run(() => analyzeSentenceAction(parsed.data));
}

export async function manualImportArticleAction(input: {
  title: string;
  author?: string;
  url?: string;
  topic?: string;
  text: string;
}) {
  const parsed = schemas.manualImport.safeParse(input);
  if (!parsed.success) return { ok: false, error: sanitizeError(parsed.error) } as ActionResult<never>;
  return run(async () => {
    await requireAdminGate();
    return importManualArticle(parsed.data);
  });
}

export async function ingestArticlesAction(source: "conversation" | "guardian" | "bbc" | "news") {
  const parsed = schemas.ingestSource.safeParse(source);
  if (!parsed.success) return { ok: false, error: sanitizeError(parsed.error) } as ActionResult<never>;
  return run(async () => {
    await requireAdminGate();
    if (parsed.data === "news") return ingestNews();
    return ingestSource(parsed.data);
  });
}

// ---------- 用户导入文章（Issue #125；登录用户可用，无需管理员） ----------

export async function importUserArticleTextAction(input: { title: string; text: string }) {
  const parsed = schemas.importUserArticleText.safeParse(input);
  if (!parsed.success) return { ok: false, error: sanitizeError(parsed.error) } as ActionResult<never>;
  return run(() => importUserArticleFromText(parsed.data));
}

export async function importUserArticleUrlAction(url: string) {
  const parsed = schemas.importUserArticleUrl.safeParse(url);
  if (!parsed.success) return { ok: false, error: sanitizeError(parsed.error) } as ActionResult<never>;
  return run(() => importUserArticleFromUrl(parsed.data));
}

export async function importUserArticleFileAction(input: { filename: string; title?: string; text: string }) {
  const parsed = schemas.importUserArticleFile.safeParse(input);
  if (!parsed.success) return { ok: false, error: sanitizeError(parsed.error) } as ActionResult<never>;
  return run(() => importUserArticleFromFile(parsed.data));
}

// ---------- 书架（Issue #126，独立通道，不占每日文章名额） ----------

export async function createBookAction(input: { title: string; author?: string; format: "txt" | "epub"; content: string }) {
  const parsed = schemas.createBook.safeParse(input);
  if (!parsed.success) return { ok: false, error: sanitizeError(parsed.error) } as ActionResult<never>;
  return run(() => createBook(parsed.data));
}

// ---------- 管理员推书（Issue #128） ----------
export async function createSystemBookAction(input: { title: string; author?: string; format: "txt" | "epub"; content: string; recommended?: boolean }) {
  const parsed = schemas.createSystemBook.safeParse(input);
  if (!parsed.success) return { ok: false, error: sanitizeError(parsed.error) } as ActionResult<never>;
  return run(async () => {
    await requireAdminGate();
    return insertSystemBook(parsed.data);
  });
}

export async function setBookRecommendedAction(input: { bookId: number; recommended: boolean }) {
  const parsed = schemas.setBookRecommended.safeParse(input);
  if (!parsed.success) return { ok: false, error: sanitizeError(parsed.error) } as ActionResult<never>;
  return run(async () => {
    await requireAdminGate();
    return setBookRecommended(parsed.data.bookId, parsed.data.recommended);
  });
}

export async function saveBookProgressAction(input: { bookId: number; chapterIndex: number; paragraphIndex: number; addSeconds: number }) {
  const parsed = schemas.saveBookProgress.safeParse(input);
  if (!parsed.success) return { ok: false, error: sanitizeError(parsed.error) } as ActionResult<never>;
  return run(() => saveBookProgress(parsed.data.bookId, parsed.data.chapterIndex, parsed.data.paragraphIndex, parsed.data.addSeconds));
}

export async function finishBookAction(bookId: number) {
  const parsed = schemas.finishBook.safeParse(bookId);
  if (!parsed.success) return { ok: false, error: sanitizeError(parsed.error) } as ActionResult<never>;
  return run(() => finishBook(parsed.data));
}

export async function deleteBookAction(bookId: number) {
  const parsed = schemas.deleteBook.safeParse(bookId);
  if (!parsed.success) return { ok: false, error: sanitizeError(parsed.error) } as ActionResult<never>;
  return run(() => deleteBook(parsed.data));
}

export async function saveBookHighlightAction(input: {
  bookId: number;
  chapterIndex: number;
  paragraphIndex: number;
  startOffset: number;
  endOffset: number;
  color: "sun" | "leaf" | "ocean";
}) {
  const parsed = schemas.saveBookHighlight.safeParse(input);
  if (!parsed.success) return { ok: false, error: sanitizeError(parsed.error) } as ActionResult<never>;
  return run(() => saveBookHighlight(parsed.data));
}

export async function removeBookHighlightAction(id: number) {
  const parsed = schemas.removeBookHighlight.safeParse(id);
  if (!parsed.success) return { ok: false, error: sanitizeError(parsed.error) } as ActionResult<never>;
  return run(() => removeBookHighlight(parsed.data));
}

export async function saveBookNoteAction(input: {
  bookId: number;
  chapterIndex: number;
  paragraphIndex: number;
  startOffset: number;
  endOffset: number;
  quote: string;
  noteType: "expression" | "phrase" | "grammar" | "long_sentence";
  content: string;
  tags: string[];
  aiAnalysis?: string | null;
}) {
  const parsed = schemas.saveBookNote.safeParse(input);
  if (!parsed.success) return { ok: false, error: sanitizeError(parsed.error) } as ActionResult<never>;
  return run(() => saveBookNote(parsed.data));
}

export async function bookNoteFamiliarityAction(ids: number[], familiarity: string) {
  const parsed = schemas.bookNoteFamiliarity.safeParse({ ids, familiarity });
  if (!parsed.success) return { ok: false, error: sanitizeError(parsed.error) } as ActionResult<never>;
  return run(() => setBookNoteFamiliarity(parsed.data.ids, parsed.data.familiarity));
}

export async function deleteBookNoteAction(id: number) {
  const parsed = schemas.deleteBookNote.safeParse(id);
  if (!parsed.success) return { ok: false, error: sanitizeError(parsed.error) } as ActionResult<never>;
  return run(() => deleteBookNote(parsed.data));
}
