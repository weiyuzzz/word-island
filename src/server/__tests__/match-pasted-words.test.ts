import { afterAll, beforeAll, describe, expect, it } from "vitest";
import path from "node:path";
import { and, eq, sql } from "drizzle-orm";
import { db, pool } from "@/db";
import { decks, dictionaryEntries } from "@/db/schema";
import { importEcdictCsv } from "../../../scripts/import-ecdict";
import { createUserAccount } from "../auth";
import { addWord, createDeck, deleteDeck, matchPastedWords, restoreBuiltinDeck } from "../vocab";
import { __setUserForTest } from "../test-session";
import { ensureSeeded } from "../player";

const FIXTURE = path.resolve(import.meta.dirname, "fixtures/ecdict-sample.csv");

/**
 * Issue #112 验收：粘贴去重扩大到用户全部本地词库。
 * 命中目标词库 → duplicates；命中其他词库 → crossDeckDuplicates（附词库名）；
 * 命中用户词库的词不再进“已匹配”。
 */
async function resetDb() {
  await ensureSeeded();
  await db.execute(
    sql`truncate table dictionary_entries, word_progress, words, decks, sessions, players, users restart identity cascade`,
  );
  __setUserForTest(null);
}

describe("粘贴去重扩大到全部本地词库（Issue #112）", () => {
  let testerId = 0;
  let targetDeckId = 0;
  let otherDeckId = 0;

  beforeAll(async () => {
    await resetDb();
    const user = await createUserAccount("crossdecktester", "test123456");
    testerId = user.id;
    __setUserForTest(user.id);
    // ECDICT 小样本入库（幂等）
    await importEcdictCsv(pool, FIXTURE);
    // Issue #158 用例：百分比格式 pos 的 ECDICT 行（夹具里没有这种格式，单插一条）
    await db.insert(dictionaryEntries).values([
      { word: "florp", wordKey: "florp", phonetic: "", definition: "", translation: "一种虚构的东西", pos: "n:46/v:54" },
    ]);
    const target = await createDeck("批量导入目标", "");
    targetDeckId = target.id;
    const other = await createDeck("其他词库", "");
    otherDeckId = other.id;
    // 目标词库里先放一个词：目标去重用
    await addWord(targetDeckId, { word: "targetonly", phonetic: "", pos: "", meaning: "仅在目标词库", example: "", translation: "", difficulty: 2 });
    // 其他词库里放两个自定义词：跨词库去重用（study 供词元命中）
    await addWord(otherDeckId, { word: "myword", phonetic: "/maɪwɜːd/", pos: "n.", meaning: "我的释义", example: "My example.", translation: "我的例句翻译。", difficulty: 2 });
    await addWord(otherDeckId, { word: "study", phonetic: "", pos: "", meaning: "学习；研究", example: "", translation: "", difficulty: 2 });
  });

  afterAll(async () => {
    await resetDb();
    await pool.end();
  });

  it("目标词库命中进 duplicates，不参与匹配", async () => {
    const r = await matchPastedWords(targetDeckId, "targetonly\nserendipity");
    expect(r.duplicates).toEqual(["targetonly"]);
    expect(r.crossDeckDuplicates).toEqual([]);
    expect(r.matched.map((m) => m.word)).toEqual(["serendipity"]);
    expect(r.unmatched).toEqual([]);
  });

  it("其他词库命中进 crossDeckDuplicates，附词库名；不进已匹配", async () => {
    const r = await matchPastedWords(targetDeckId, "myword");
    expect(r.duplicates).toEqual([]);
    expect(r.matched).toEqual([]);
    expect(r.unmatched).toEqual([]);
    expect(r.crossDeckDuplicates).toHaveLength(1);
    expect(r.crossDeckDuplicates[0]).toEqual({ word: "myword", deckId: otherDeckId, deckName: "其他词库" });
  });

  it("词元命中其他词库也跳过：studies 按 study 命中", async () => {
    const r = await matchPastedWords(targetDeckId, "studies");
    expect(r.matched).toEqual([]);
    expect(r.unmatched).toEqual([]);
    expect(r.crossDeckDuplicates.map((d) => d.word)).toEqual(["studies"]);
    expect(r.crossDeckDuplicates[0]!.deckId).toBe(otherDeckId);
  });

  it("去 e 词元命中：lives 按 live 命中，不再当新词导入（Issue #168 D-11）", async () => {
    await addWord(otherDeckId, { word: "live", phonetic: "", pos: "v.", meaning: "生活；居住", example: "", translation: "", difficulty: 2 });
    const r = await matchPastedWords(targetDeckId, "lives");
    expect(r.matched).toEqual([]);
    expect(r.unmatched).toEqual([]);
    expect(r.crossDeckDuplicates.map((d) => d.word)).toEqual(["lives"]);
    expect(r.crossDeckDuplicates[0]).toEqual({ word: "lives", deckId: otherDeckId, deckName: "其他词库" });
  });

  it("内置词库在去重范围内：播种的 accommodate 命中 IELTS 高频核心词", async () => {
    const r = await matchPastedWords(targetDeckId, "accommodate");
    expect(r.matched).toEqual([]);
    expect(r.crossDeckDuplicates).toHaveLength(1);
    expect(r.crossDeckDuplicates[0]!.word).toBe("accommodate");
    expect(r.crossDeckDuplicates[0]!.deckName).toBe("IELTS 高频核心词");
  });

  it("删掉的内置词库不参与去重，恢复后重新参与去重", async () => {
    // 删 + 恢复合在一个测试里：恢复不依赖另一个 it 的执行顺序，
    // 按名过滤/乱序运行时也不会把词库留在已删状态。
    const [builtinDeck] = await db
      .select({ id: decks.id })
      .from(decks)
      .where(and(eq(decks.userId, testerId), eq(decks.slug, "ielts-core")));
    expect(builtinDeck).toBeTruthy();
    await deleteDeck(builtinDeck!.id);

    // 删后：accommodate 与 abandon 走内置匹配（内置优先于 ECDICT）
    const rDeleted = await matchPastedWords(targetDeckId, "accommodate\nabandon");
    expect(rDeleted.duplicates).toEqual([]);
    expect(rDeleted.crossDeckDuplicates).toEqual([]);
    expect(rDeleted.matched.map((m) => m.word).sort()).toEqual(["abandon", "accommodate"]);
    expect(rDeleted.matched.find((m) => m.word === "accommodate")!.source).toBe("builtin");
    expect(rDeleted.matched.find((m) => m.word === "abandon")!.source).toBe("builtin");

    // 恢复后：accommodate 再次进跨词库跳过
    const res = await restoreBuiltinDeck("ielts-core");
    expect(res.wordCount).toBeGreaterThan(0);
    const rRestored = await matchPastedWords(targetDeckId, "accommodate\nabandon");
    expect(rRestored.matched).toEqual([]);
    expect(rRestored.crossDeckDuplicates.map((d) => d.word).sort()).toEqual(["abandon", "accommodate"]);
    for (const d of rRestored.crossDeckDuplicates) expect(d.deckName).toBe("IELTS 高频核心词");
  });

  it("deckId 为 null（新建词库）时同样去重，全部算其他词库", async () => {
    const r = await matchPastedWords(null, "myword\ntargetonly\nserendipity");
    expect(r.duplicates).toEqual([]);
    expect(r.crossDeckDuplicates.map((d) => d.word).sort()).toEqual(["myword", "targetonly"]);
    expect(r.crossDeckDuplicates.find((d) => d.word === "myword")!.deckName).toBe("其他词库");
    expect(r.crossDeckDuplicates.find((d) => d.word === "targetonly")!.deckName).toBe("批量导入目标");
    expect(r.matched.map((m) => m.word)).toEqual(["serendipity"]);
  });

  it("无命中时正常匹配：ECDICT 命中、ECDICT 无中文释义进待补充、未知词进待补充", async () => {
    const r = await matchPastedWords(targetDeckId, "serendipity\nnotrans\nzzzqqqx");
    expect(r.duplicates).toEqual([]);
    expect(r.crossDeckDuplicates).toEqual([]);
    expect(r.matched).toHaveLength(1);
    expect(r.matched[0]!.word).toBe("serendipity");
    expect(r.matched[0]!.source).toBe("ecdict");
    expect(r.unmatched).toEqual(["notrans", "zzzqqqx"]);
  });

  it("ECDICT 百分比 pos 归一化后才进已匹配（Issue #158）", async () => {
    const r = await matchPastedWords(targetDeckId, "florp\nserendipity");
    expect(r.duplicates).toEqual([]);
    expect(r.crossDeckDuplicates).toEqual([]);
    expect(r.matched.map((m) => m.word)).toEqual(["florp", "serendipity"]);
    // n:46/v:54 → 最高占比 v.
    const florp = r.matched.find((m) => m.word === "florp")!;
    expect(florp.source).toBe("ecdict");
    expect(florp.pos).toBe("v.");
    // 非百分比格式原样透传
    const serendipity = r.matched.find((m) => m.word === "serendipity")!;
    expect(serendipity.source).toBe("ecdict");
    expect(serendipity.pos).toBe("n");
  });
});
