import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { eq, sql } from "drizzle-orm";
import { db, pool } from "@/db";
import { appTokens } from "@/db/schema";
import { createUserAccount } from "../auth";
import { ensureSeeded } from "../player";
import { __setUserForTest } from "../test-session";
import { addWord, createDeck, importWords, matchPastedWords } from "../vocab";
import {
  DEVICE_LIMIT_MESSAGE,
  addInboxWords,
  addToInbox,
  captureInboxWords,
  ignoreInboxWords,
  issueAppToken,
  listAppDevices,
  listInbox,
  markInboxImported,
  revokeAppDevice,
  revokeOwnAppToken,
  updateInboxWord,
  verifyAppToken,
} from "../inbox";
import { checkInboxRateLimit, RateLimitError, resetRateLimitsForTest } from "../rate-limit";
import { POST as postAppToken, DELETE as deleteAppToken } from "@/app/api/auth/app-token/route";
import { POST as postInboxWords } from "@/app/api/inbox/words/route";
import type { NextRequest } from "next/server";

/**
 * Issue #115 验收：应用令牌与采集箱。
 * 测试库 app_db_115_test；resetDb 截断相关表（含新增的 app_tokens / inbox_words）。
 */
async function resetDb() {
  await ensureSeeded();
  await db.execute(
    sql`truncate table app_tokens, inbox_words, review_logs, word_progress, study_sessions, daily_stats, task_claims, achievements, buildings, words, decks, players, explorations, exploration_events, player_quests, inventory, purchases, region_progress, article_deliveries, article_highlights, article_notes, island_raids, articles, word_audio, dictionary_entries, sessions, users restart identity cascade`,
  );
  resetRateLimitsForTest();
  __setUserForTest(null);
}

function jsonRequest(url: string, init: RequestInit): NextRequest {
  return new Request(url, init) as unknown as NextRequest;
}

describe("应用令牌与采集箱（Issue #115）", () => {
  let testerId = 0;

  beforeAll(async () => {
    await resetDb();
    const user = await createUserAccount("inboxtester", "test123456");
    testerId = user.id;
    __setUserForTest(user.id);
  });

  beforeEach(async () => {
    // 每条用例清掉令牌与采集箱行，用户保留；限流计数也清零
    await db.execute(sql`truncate table app_tokens, inbox_words restart identity cascade`);
    resetRateLimitsForTest();
    __setUserForTest(testerId);
  });

  afterAll(async () => {
    await resetDb();
    await pool.end();
  });

  it("签发令牌可验真：返回 userId，lastUsedAt 被刷新，原始 token 只存哈希", async () => {
    const { token, expiresAt } = await issueAppToken("inboxtester", "test123456", "MacBook", "macOS");
    expect(token).toMatch(/^[0-9a-f]{64}$/);
    expect(new Date(expiresAt).getTime()).toBeGreaterThan(Date.now());
    expect(await verifyAppToken(token)).toBe(testerId);
    const [row] = await db.select().from(appTokens);
    expect(row.tokenHash).not.toBe(token);
    expect(row.tokenHash).toHaveLength(64);
    expect(row.lastUsedAt).not.toBeNull();
  });

  it("凭证错时签发失败，文案与登录一致且不泄露用户是否存在", async () => {
    await expect(issueAppToken("inboxtester", "wrong-password", "MacBook", "macOS")).rejects.toThrow("用户名或密码错误");
    await expect(issueAppToken("no-such-user", "whatever123", "MacBook", "macOS")).rejects.toThrow("用户名或密码错误");
  });

  it("无 token / 过期 token / 已撤销 token 调采集写入均拒绝", async () => {
    const { token } = await issueAppToken("inboxtester", "test123456", "MacBook", "macOS");
    // 无 token（空串验不过）
    expect(await verifyAppToken("")).toBeNull();
    await expect(captureInboxWords("0".repeat(64), ["hello"])).rejects.toThrow("应用令牌无效");
    // 过期 token：直接把过期时间改到过去
    const [row] = await db.select().from(appTokens);
    await db.update(appTokens).set({ expiresAt: new Date(Date.now() - 1000) }).where(eq(appTokens.id, row.id));
    expect(await verifyAppToken(token)).toBeNull();
    await expect(captureInboxWords(token, ["hello"])).rejects.toThrow("应用令牌无效");
    // 撤销后旧 token 失效
    const fresh = await issueAppToken("inboxtester", "test123456", "Windows PC", "Windows");
    expect(await verifyAppToken(fresh.token)).toBe(testerId);
    expect(await revokeOwnAppToken(fresh.token)).toBe(true);
    expect(await verifyAppToken(fresh.token)).toBeNull();
    await expect(captureInboxWords(fresh.token, ["hello"])).rejects.toThrow("应用令牌无效");
  });

  it("第 6 台设备登录报错、文案写清 5 台上限；撤销一台后能再登", async () => {
    const tokens: string[] = [];
    for (let i = 1; i <= 5; i++) {
      const t = await issueAppToken("inboxtester", "test123456", `设备${i}`, "macOS");
      tokens.push(t.token);
    }
    await expect(issueAppToken("inboxtester", "test123456", "设备6", "macOS")).rejects.toThrow(DEVICE_LIMIT_MESSAGE);
    // 撤销一台后可继续登录
    const devices = await listAppDevices();
    expect(devices).toHaveLength(5);
    await revokeAppDevice(devices[0].id);
    const t6 = await issueAppToken("inboxtester", "test123456", "设备6", "macOS");
    expect(await verifyAppToken(t6.token)).toBe(testerId);
    expect(await verifyAppToken(tokens[0])).toBe(testerId);
    const after = await listAppDevices();
    expect(after).toHaveLength(5);
  });

  it("撤销设备只影响那一台：其他设备的 token 仍有效", async () => {
    const a = await issueAppToken("inboxtester", "test123456", "设备A", "macOS");
    const b = await issueAppToken("inboxtester", "test123456", "设备B", "Windows");
    const devices = await listAppDevices();
    const deviceA = devices.find((d) => d.deviceName === "设备A")!;
    await revokeAppDevice(deviceA.id);
    expect(await verifyAppToken(a.token)).toBeNull();
    expect(await verifyAppToken(b.token)).toBe(testerId);
  });

  it("importWords 返回 M1 字段：实际写入的 key 进 importedWords，已在词库的 key 进 alreadyInVocabWords", async () => {
    // 用本文件其他用例没用过的词，避免残留词库污染后一个去重用例
    // （beforeEach 只清采集箱表，不清 decks/words）
    const deckA = await createDeck("词库A");
    await addWord(deckA.id, { word: "petrichor", phonetic: "", pos: "", meaning: "雨后泥土的清香", example: "", translation: "", difficulty: 2 });
    const deckB = await createDeck("词库B");
    const csv = `word,phonetic,pos,meaning,example,translation,difficulty\npetrichor,,n.,雨后泥土的清香,,,2\ndefenestration,,n.,把…抛出窗外,,,2`;
    // petrichor 已在 A（跨词库，仍写入 B）、defenestration 全新：两个都实际写入
    const first = await importWords({ deckId: deckB.id, newDeckName: null, text: csv, format: "csv" });
    expect(first.imported).toBe(2);
    expect(first.crossDeckDuplicates).toBe(1);
    expect(first.importedWords).toEqual(["petrichor", "defenestration"]);
    expect(first.alreadyInVocabWords).toEqual(["petrichor"]);
    // 再导一次：都在 B 里了，一个没写入，全进 alreadyInVocabWords
    const second = await importWords({ deckId: deckB.id, newDeckName: null, text: csv, format: "csv" });
    expect(second.imported).toBe(0);
    expect(second.duplicates).toBe(2);
    expect(second.importedWords).toEqual([]);
    expect([...second.alreadyInVocabWords].sort()).toEqual(["defenestration", "petrichor"]);
  });

  it("S1：采集箱存归一化小写——\"Hello!\" 入库为 hello，与粘贴流口径一致", async () => {
    const { token } = await issueAppToken("inboxtester", "test123456", "MacBook", "macOS");
    const res = await captureInboxWords(token, ["Hello!"]);
    expect(res.accepted).toEqual(["hello"]);
    const { items } = await listInbox();
    expect(items.map((i) => i.word)).toEqual(["hello"]);
    const { id } = await addToInbox("Resilient");
    const after = await listInbox();
    expect(after.items.find((i) => i.id === id)?.word).toBe("resilient");
  });

  it("S7：POST /api/inbox/words 路由层限流：第 61 次返回 429（带 Retry-After）", async () => {
    const { token } = await issueAppToken("inboxtester", "test123456", "MacBook", "macOS");
    const call = () =>
      postInboxWords(
        jsonRequest("http://localhost/api/inbox/words", {
          method: "POST",
          headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
          body: JSON.stringify({ words: ["serendipity"] }),
        }),
      );
    for (let i = 0; i < 60; i++) {
      expect((await call()).status).toBe(200);
    }
    const limited = await call();
    expect(limited.status).toBe(429);
    expect(limited.headers.get("Retry-After")).not.toBeNull();
    expect(((await limited.json()) as { error: string }).error).toContain("采集请求过于频繁");
  });

  it("采集写入：非法词拒绝（多词短语、数字、中文），合法词通过", async () => {
    const { token } = await issueAppToken("inboxtester", "test123456", "MacBook", "macOS");
    await expect(captureInboxWords(token, ["hello world"])).rejects.toThrow("格式无效");
    await expect(captureInboxWords(token, ["abc123"])).rejects.toThrow("格式无效");
    await expect(captureInboxWords(token, ["你好"])).rejects.toThrow("格式无效");
    const res = await captureInboxWords(token, ["don't", "well-known", "café"]);
    expect(res.accepted).toEqual(["don't", "well-known", "café"]);
    const { items } = await listInbox();
    expect(items.map((i) => i.word)).toEqual(["don't", "well-known", "café"]);
  });

  it("同一词采两次得两行（采集时不去重）", async () => {
    const { token } = await issueAppToken("inboxtester", "test123456", "MacBook", "macOS");
    await captureInboxWords(token, ["serendipity"]);
    await captureInboxWords(token, ["serendipity"]);
    const { items, pendingCount } = await listInbox();
    expect(pendingCount).toBe(2);
    expect(items.map((i) => i.word)).toEqual(["serendipity", "serendipity"]);
  });

  it("采集箱列表升序、编辑、忽略、导入后标记 imported", async () => {
    await addInboxWords(["banana", "apple"]);
    let list = await listInbox();
    expect(list.items.map((i) => i.word)).toEqual(["banana", "apple"]);
    expect(list.pendingCount).toBe(2);
    // 编辑：apple → apples
    const apple = list.items.find((i) => i.word === "apple")!;
    await updateInboxWord(apple.id, "apples");
    list = await listInbox();
    expect(list.items.map((i) => i.word)).toEqual(["banana", "apples"]);
    // 非法编辑被拒绝且原值保留
    await expect(updateInboxWord(apple.id, "bad word")).rejects.toThrow("格式无效");
    list = await listInbox();
    expect(list.items.find((i) => i.id === apple.id)?.word).toBe("apples");
    // 忽略 banana
    const banana = list.items.find((i) => i.word === "banana")!;
    expect(await ignoreInboxWords([banana.id])).toEqual({ count: 1 });
    list = await listInbox();
    expect(list.items.map((i) => i.word)).toEqual(["apples"]);
    // 导入后标记
    expect(await markInboxImported([apple.id])).toEqual({ count: 1 });
    list = await listInbox();
    expect(list.items).toEqual([]);
    expect(list.pendingCount).toBe(0);
  });

  it("书屿划词收进采集箱：只传词，source 为“书屿划词”", async () => {
    const { id } = await addToInbox("resilient");
    const { items } = await listInbox();
    expect(items).toHaveLength(1);
    expect(items[0].id).toBe(id);
    expect(items[0].word).toBe("resilient");
    expect(items[0].source).toBe("书屿划词");
  });

  it("导入时去重对全部当前有效词库生效：已在某 deck 的词进 crossDeckDuplicates", async () => {
    const deck = await createDeck("我的生词本");
    await addWord(deck.id, { word: "quixotic", phonetic: "", pos: "", meaning: "不切实际的", example: "", translation: "", difficulty: 2 });
    const result = await matchPastedWords(null, "quixotic\nzyzzyva");
    expect(result.crossDeckDuplicates.map((d) => d.word)).toContain("quixotic");
    expect(result.crossDeckDuplicates.find((d) => d.word === "quixotic")?.deckName).toBe("我的生词本");
    expect(result.unmatched).toContain("zyzzyva");
    expect(result.matched.map((m) => m.word)).not.toContain("quixotic");
  });

  it("采集限流：每用户 60 次/分钟，第 61 次抛 429，reset 后恢复", async () => {
    for (let i = 0; i < 60; i++) checkInboxRateLimit(testerId);
    expect(() => checkInboxRateLimit(testerId)).toThrow(RateLimitError);
    resetRateLimitsForTest();
    expect(() => checkInboxRateLimit(testerId)).not.toThrow();
  });

  it("POST /api/inbox/words 路由：无 token 401、非法词 400、超 100 词 400、正常 200", async () => {
    const { token } = await issueAppToken("inboxtester", "test123456", "MacBook", "macOS");
    // 无 token
    let res = await postInboxWords(jsonRequest("http://localhost/api/inbox/words", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ words: ["hello"] }) }));
    expect(res.status).toBe(401);
    // 假 token
    res = await postInboxWords(jsonRequest("http://localhost/api/inbox/words", { method: "POST", headers: { authorization: "Bearer 0".repeat(64), "content-type": "application/json" }, body: JSON.stringify({ words: ["hello"] }) }));
    expect(res.status).toBe(401);
    // 非法词
    res = await postInboxWords(jsonRequest("http://localhost/api/inbox/words", { method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: JSON.stringify({ words: ["hello world"] }) }));
    expect(res.status).toBe(400);
    const badBody = (await res.json()) as { invalidWords: string[] };
    expect(badBody.invalidWords).toEqual(["hello world"]);
    // 超 100 词
    res = await postInboxWords(jsonRequest("http://localhost/api/inbox/words", { method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: JSON.stringify({ words: Array.from({ length: 101 }, (_, i) => `word${String.fromCharCode(97 + (i % 26))}`) }) }));
    expect(res.status).toBe(400);
    // 正常
    res = await postInboxWords(jsonRequest("http://localhost/api/inbox/words", { method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: JSON.stringify({ words: ["serendipity", "resilient"], device: "MacBook" }) }));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ accepted: ["serendipity", "resilient"] });
    const { items } = await listInbox();
    expect(items.map((i) => i.word)).toEqual(["serendipity", "resilient"]);
    expect(items[0].source).toBe("MacBook");
  });

  it("POST /api/auth/app-token 路由：凭证错 401、正确 200；DELETE 撤销后旧 token 失效", async () => {
    let res = await postAppToken(jsonRequest("http://localhost/api/auth/app-token", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ username: "inboxtester", password: "wrong-password", deviceName: "MacBook" }) }));
    expect(res.status).toBe(401);
    res = await postAppToken(jsonRequest("http://localhost/api/auth/app-token", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ username: "inboxtester", password: "test123456", deviceName: "MacBook", deviceOs: "macOS" }) }));
    expect(res.status).toBe(200);
    const body = (await res.json()) as { token: string; expiresAt: string };
    expect(body.token).toMatch(/^[0-9a-f]{64}$/);
    expect(await verifyAppToken(body.token)).toBe(testerId);
    // DELETE 撤销
    const del = await deleteAppToken(jsonRequest("http://localhost/api/auth/app-token", { method: "DELETE", headers: { authorization: `Bearer ${body.token}` } }));
    expect(del.status).toBe(200);
    expect(await del.json()).toEqual({ ok: true });
    expect(await verifyAppToken(body.token)).toBeNull();
    // 无 token 的 DELETE 401
    const del2 = await deleteAppToken(jsonRequest("http://localhost/api/auth/app-token", { method: "DELETE" }));
    expect(del2.status).toBe(401);
  });

  it("POST /api/auth/app-token 路由：第 6 台 403", async () => {
    for (let i = 1; i <= 5; i++) {
      await issueAppToken("inboxtester", "test123456", `设备${i}`, "macOS");
    }
    const res = await postAppToken(jsonRequest("http://localhost/api/auth/app-token", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ username: "inboxtester", password: "test123456", deviceName: "设备6" }) }));
    expect(res.status).toBe(403);
    expect(((await res.json()) as { error: string }).error).toContain("已绑定 5 台设备");
  });
});
