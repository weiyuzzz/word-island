import { afterAll, beforeAll, describe, expect, it } from "vitest";
import path from "node:path";
import { and, eq, sql } from "drizzle-orm";
import { db, pool } from "@/db";
import { dictionaryEntries, words } from "@/db/schema";
import { importEcdictCsv } from "../../../scripts/import-ecdict";
import { createUserAccount } from "../auth";
import { addWord, createDeck, importWords, matchPastedWords } from "../vocab";
import { __setUserForTest } from "../test-session";
import { ensureSeeded } from "../player";

const FIXTURE = path.resolve(import.meta.dirname, "fixtures/ecdict-sample.csv");

/**
 * Issue #97 验收：批量粘贴自动匹配 + 确认导入（复用 importWords 写入）。
 * ECDICT 夹具复用 dictionary.test.ts 的小样本（6 行入库）。
 */
async function resetDb() {
  await ensureSeeded();
  await db.execute(
    sql`truncate table dictionary_entries, word_progress, words, decks, sessions, players, users restart identity cascade`,
  );
  __setUserForTest(null);
}

describe("批量粘贴自动匹配（Issue #97）", () => {
  let testerId = 0;
  let targetDeckId = 0;
  let otherDeckId = 0;

  beforeAll(async () => {
    await resetDb();
    const user = await createUserAccount("automatchtester", "test123456");
    testerId = user.id;
    __setUserForTest(user.id);
    // ECDICT 小样本入库（幂等）
    await importEcdictCsv(pool, FIXTURE);
    const target = await createDeck("批量导入目标", "");
    targetDeckId = target.id;
    const other = await createDeck("其他词库", "");
    otherDeckId = other.id;
    // 目标词库里先放一个词：去重用
    await addWord(targetDeckId, { word: "abandon", phonetic: "", pos: "", meaning: "放弃；抛弃", example: "", translation: "", difficulty: 2 });
    // 其他词库里放一个自定义词：用户词库来源用
    await addWord(otherDeckId, { word: "myword", phonetic: "/maɪwɜːd/", pos: "n.", meaning: "我的释义", example: "My example.", translation: "我的例句翻译。", difficulty: 2 });
  });

  afterAll(async () => {
    await resetDb();
    await pool.end();
  });

  it("ECDICT 命中：serendipity 自动填词性、音标、中文释义", async () => {
    const r = await matchPastedWords(targetDeckId, "serendipity");
    expect(r.matched).toHaveLength(1);
    const m = r.matched[0]!;
    expect(m.source).toBe("ecdict");
    expect(m.word).toBe("serendipity");
    expect(m.meaning).toBe("n. 意外发现珍奇事物的本领；机缘巧合");
    expect(m.pos).toBe("n");
    expect(m.phonetic).toBeTruthy();
    // ECDICT 表没有例句字段，example 留空由用户补
    expect(m.example).toBe("");
    expect(r.unmatched).toEqual([]);
    expect(r.duplicates).toEqual([]);
  });

  it("内置词表命中：accommodate 匹配 builtin，带例句与翻译", async () => {
    // 注册时内置词表已播种进用户词库，先删掉该用户的播种行才能走到 builtin 分支
    await db.delete(words).where(and(eq(words.userId, testerId), eq(words.wordKey, "accommodate")));
    const r = await matchPastedWords(targetDeckId, "accommodate");
    expect(r.matched).toHaveLength(1);
    const m = r.matched[0]!;
    expect(m.source).toBe("builtin");
    expect(m.meaning).toBe("容纳；为…提供住宿；适应");
    expect(m.example).toBe("The hotel can accommodate up to 500 guests.");
    expect(m.translation).toBe("这家酒店最多可容纳 500 位客人。");
  });

  it("用户词库不再进已匹配（Issue #112）：其他词库的词进跨词库跳过，附词库名", async () => {
    const r = await matchPastedWords(targetDeckId, "myword");
    expect(r.matched).toEqual([]);
    expect(r.unmatched).toEqual([]);
    expect(r.duplicates).toEqual([]);
    expect(r.crossDeckDuplicates).toHaveLength(1);
    expect(r.crossDeckDuplicates[0]!.word).toBe("myword");
    expect(r.crossDeckDuplicates[0]!.deckId).toBe(otherDeckId);
    expect(r.crossDeckDuplicates[0]!.deckName).toBe("其他词库");
  });

  it("ECDICT 只有英文释义算未匹配：notrans 进待补充", async () => {
    const r = await matchPastedWords(targetDeckId, "notrans");
    expect(r.matched).toEqual([]);
    expect(r.unmatched).toEqual(["notrans"]);
  });

  it("未知词进待补充；词元命中：studies 按 study 匹配 ECDICT", async () => {
    const r = await matchPastedWords(targetDeckId, "zzzqqqx\nstudies");
    expect(r.unmatched).toEqual(["zzzqqqx"]);
    expect(r.matched).toHaveLength(1);
    expect(r.matched[0]!.source).toBe("ecdict");
    expect(r.matched[0]!.word).toBe("study");
  });

  it("目标词库去重：已在库的词进 duplicates，不参与匹配", async () => {
    const r = await matchPastedWords(targetDeckId, "abandon\nserendipity");
    expect(r.duplicates).toEqual(["abandon"]);
    expect(r.matched.map((m) => m.word)).toEqual(["serendipity"]);
    expect(r.unmatched).toEqual([]);
  });

  it("新建词库（deckId 为空）：同样去重，全部命中算其他词库", async () => {
    const r = await matchPastedWords(null, "abandon\nserendipity");
    expect(r.duplicates).toEqual([]);
    // abandon 在用户词库（播种的内置词 + 目标词库预置行）里，全部算其他词库
    expect(r.crossDeckDuplicates.map((d) => d.word)).toEqual(["abandon"]);
    expect(r.crossDeckDuplicates[0]!.deckName).toBeTruthy();
    expect(r.matched.map((m) => m.word)).toEqual(["serendipity"]);
  });

  it("粘贴流程全链路：截断 + 去重 + 非法拒 + 确认导入写库", async () => {
    const suffix = (i: number) =>
      [i % 26, Math.floor(i / 26) % 26, Math.floor(i / 676) % 26].map((c) => String.fromCharCode(97 + c)).join("");
    const lines = Array.from({ length: 501 }, (_, i) => `word${suffix(i)}`).join("\n");
    const r = await matchPastedWords(targetDeckId, `${lines}\nApple\napple\nhello123`);
    expect(r.matched).toEqual([]);
    expect(r.unmatched).toHaveLength(500);
    // 501 个生成词里第 501 个被截（1）+ Apple 被截（1）；apple 是 Apple 的批量内重复，不计入截断
    expect(r.truncated).toBe(2);
    expect(r.duplicatesInBatch).toBe(1);
    expect(r.errors).toHaveLength(1);
    expect(r.errors[0]!.reason).toContain("格式无效");
    expect(r.validCount).toBe(503);

    // 确认导入：取前 2 个待补充词补上中文意思，走 importWords JSON 写入
    const items = r.unmatched.slice(0, 2).map((word) => ({
      word,
      phonetic: "",
      pos: "",
      meaning: "手工补的释义",
      example: "Handmade example.",
      translation: "",
      difficulty: 2,
    }));
    const res = await importWords({ deckId: targetDeckId, newDeckName: null, text: JSON.stringify(items), format: "json" });
    expect(res.imported).toBe(2);
    expect(res.deckId).toBe(targetDeckId);
    const rows = await db.select({ word: words.word }).from(words).where(and(eq(words.deckId, targetDeckId), eq(words.meaning, "手工补的释义")));
    expect(rows.map((x) => x.word).sort()).toEqual(items.map((x) => x.word).sort());
  });

  it("CSV / JSON 老路径仍可用：导入、去重计数、重复导入不新增", async () => {
    const csv = `word,phonetic,pos,meaning,example,translation,difficulty
legacyone,/ˈleɡəsi/,n.,老词一,"Legacy example.",老例句。,2
legacytwo,,adj.,老词二,,,3`;
    const first = await importWords({ deckId: targetDeckId, newDeckName: null, text: csv, format: "csv" });
    expect(first.imported).toBe(2);

    const json = JSON.stringify([{ word: "legacythree", phonetic: "", pos: "", meaning: "老词三", example: "", translation: "", difficulty: 2 }]);
    const second = await importWords({ deckId: targetDeckId, newDeckName: null, text: json, format: "json" });
    expect(second.imported).toBe(1);

    // 重复导入：已在库的跳过，不新增
    const again = await importWords({ deckId: targetDeckId, newDeckName: null, text: csv, format: "csv" });
    expect(again.imported).toBe(0);
    expect(again.duplicates).toBe(2);

    const [count] = await db
      .select({ n: sql<number>`count(*)::int` })
      .from(words)
      .where(and(eq(words.deckId, targetDeckId), eq(words.userId, testerId)));
    // abandon（预置）+ 2 手工补 + legacyone/legacytwo/legacythree
    expect(count?.n).toBe(6);
    const [dict] = await db.select({ n: sql<number>`count(*)::int` }).from(dictionaryEntries);
    expect(dict?.n).toBe(6);
  });
});
