import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { Readable } from "node:stream";
import { createReadStream } from "node:fs";
import path from "node:path";
import { and, eq, sql } from "drizzle-orm";
import { db, pool } from "@/db";
import { dictionaryEntries, wordProgress, words } from "@/db/schema";
import { parseEcdictCsv } from "@/lib/ecdict-csv";
import { parseMeaning } from "@/lib/vocab/parse-meaning";
import { importEcdictCsv } from "../../../scripts/import-ecdict";
import { createUserAccount } from "../auth";
import { getStats } from "../dashboard";
import { addToReadingVocab, lookupWord } from "../reading";
import { __setUserForTest } from "../test-session";
import { ensureSeeded } from "../player";

const FIXTURE = path.resolve(import.meta.dirname, "fixtures/ecdict-sample.csv");

/**
 * Issue #96 验收：ECDICT 全局词典匹配库。
 * 只用小样本夹具（9 行），绝不用整库两百多万行跑测试。
 */
async function resetDb() {
  await ensureSeeded();
  await db.execute(
    sql`truncate table dictionary_entries, word_progress, words, decks, sessions, players, users restart identity cascade`,
  );
  __setUserForTest(null);
}

describe("ECDICT 词典表（Issue #96）", () => {
  let testerId = 0;

  beforeAll(async () => {
    await resetDb();
    const user = await createUserAccount("dicttester", "test123456");
    testerId = user.id;
    __setUserForTest(user.id);
  });

  afterAll(async () => {
    await resetDb();
    await pool.end();
  });

  it("流式解析：引号字段里的逗号、换行与 \"\" 转义都能正确还原", async () => {
    const rows = [];
    for await (const row of parseEcdictCsv(createReadStream(FIXTURE, { encoding: "utf-8" }))) {
      rows.push(row);
    }
    // 夹具 9 个数据行：1 行全空被跳过，其余 8 行产出
    expect(rows.map((r) => r.word)).toEqual([
      "serendipity",
      "quixotic, test",
      "multiline",
      "notrans",
      "study",
      "abandon",
      "",
      "serendipity",
    ]);
    const quixotic = rows[1]!;
    expect(quixotic.definition).toBe("romantic, impractical");
    expect(quixotic.translation).toBe("adj. 唐·吉诃德式的；不切实际的");
    const multiline = rows[2]!;
    expect(multiline.definition).toBe('first line "quoted"\nsecond line');
    expect(multiline.translation).toBe("第一行\n第二行");
    // 表头不符时抛错
    const bad = Readable.from(["word,phonetic\n", "a,b\n"]);
    await expect(async () => {
      for await (const _row of parseEcdictCsv(bad)) {
        // 消费完即抛
      }
    }).rejects.toThrow("表头不匹配");
  });

  it("一次性导入：小样本入库字段正确，userId 为空，重复跑幂等", async () => {
    const stats = await importEcdictCsv(pool, FIXTURE);
    expect(stats).toEqual({ read: 8, inserted: 6, skipped: 1, empty: 1 });

    const all = await db.select().from(dictionaryEntries).orderBy(dictionaryEntries.wordKey);
    expect(all.map((r) => r.wordKey)).toEqual(["abandon", "multiline", "notrans", "quixotic, test", "serendipity", "study"]);
    for (const r of all) expect(r.userId).toBeNull();

    const serendipity = all.find((r) => r.wordKey === "serendipity")!;
    expect(serendipity.translation).toBe("n. 意外发现珍奇事物的本领；机缘巧合");
    expect(serendipity.definition).toBe("the occurrence of happy discoveries by chance");
    expect(serendipity.pos).toBe("n");
    expect(serendipity.collins).toBe(3);
    expect(serendipity.oxford).toBe(true);
    expect(serendipity.tag).toBe("cet6");
    expect(serendipity.bnc).toBe(12345);
    expect(serendipity.frq).toBe(6789);
    expect(serendipity.exchange).toBe("");

    const study = all.find((r) => r.wordKey === "study")!;
    expect(study.oxford).toBe(true);
    expect(study.exchange).toBe("0:study");

    const notrans = all.find((r) => r.wordKey === "notrans")!;
    expect(notrans.translation).toBe("");
    expect(notrans.definition).toBe("English only definition");
    expect(notrans.collins).toBeNull();
    expect(notrans.bnc).toBeNull();

    // 重复跑：不新增、不报错
    const again = await importEcdictCsv(pool, FIXTURE);
    expect(again).toEqual({ read: 8, inserted: 0, skipped: 7, empty: 1 });
    const [count] = await db.select({ n: sql<number>`count(*)::int` }).from(dictionaryEntries);
    expect(count?.n).toBe(6);
  });

  it("word_key 上有唯一索引", async () => {
    const res = await db.execute<{ indexname: string; indexdef: string }>(
      sql`select indexname, indexdef from pg_indexes where schemaname = 'public' and tablename = 'dictionary_entries' and indexname = 'dictionary_entries_word_key_idx'`,
    );
    const idx = res.rows[0];
    expect(idx?.indexname).toBe("dictionary_entries_word_key_idx");
    expect(idx?.indexdef).toContain("UNIQUE");
    expect(idx?.indexdef).toContain("word_key");
  });

  it("词典数据不计入学习统计：词库总数与复习计数均不受影响", async () => {
    // 注册时会把内置词表播种进用户词库（约 130 词），所以先取基线再断言差值
    const baseline = await getStats();
    const [wpBefore] = await db
      .select({ n: sql<number>`count(*)::int` })
      .from(wordProgress)
      .where(eq(wordProgress.userId, testerId));
    const [wordsBefore] = await db
      .select({ n: sql<number>`count(*)::int` })
      .from(words)
      .where(eq(words.userId, testerId));

    await addToReadingVocab({ word: "isolation-one", meaning: "隔离词一" });
    await addToReadingVocab({ word: "isolation-two", meaning: "隔离词二" });
    const before = await getStats();
    expect(before.totalWords).toBe(baseline.totalWords + 2);

    // 词典表已有 6 行；再导入一次也不影响统计
    await importEcdictCsv(pool, FIXTURE);
    const after = await getStats();
    expect(after.totalWords).toBe(before.totalWords);
    expect(after.statusCounts).toEqual(before.statusCounts);
    const [wpAfter] = await db
      .select({ n: sql<number>`count(*)::int` })
      .from(wordProgress)
      .where(eq(wordProgress.userId, testerId));
    expect(wpAfter?.n).toBe(wpBefore?.n);
    const [wordsAfter] = await db
      .select({ n: sql<number>`count(*)::int` })
      .from(words)
      .where(eq(words.userId, testerId));
    expect(wordsAfter?.n).toBe((wordsBefore?.n ?? 0) + 2);
    const [dict] = await db.select({ n: sql<number>`count(*)::int` }).from(dictionaryEntries);
    expect(dict?.n).toBe(6);
  });

  it("lookupWord 链路顺序：用户词库 → 内置词表 → ECDICT 表 → 在线词典", async () => {
    // 自给自足：先确保夹具已入库（导入幂等，重复跑无影响）
    await importEcdictCsv(pool, FIXTURE);
    const fetchMock = vi.fn(async (url: string) => {
      if (url.includes("flibbertigibbet")) {
        return {
          ok: true,
          json: async () => [
            { phonetic: "/flɪbərtiˈdʒɪbɪt/", meanings: [{ partOfSpeech: "noun", definitions: [{ definition: "API meaning" }] }] },
          ],
        };
      }
      return { ok: false, json: async () => [] };
    });
    vi.stubGlobal("fetch", fetchMock);
    // 注意：addToReadingVocab 会后台预取发音（有道 dictvoice），也会走全局 fetch；
    // 链路顺序只关心是否调了在线词典 API（dictionaryapi.dev），所以只统计它。
    const apiCalls = () =>
      fetchMock.mock.calls.filter(([url]) => String(url).includes("dictionaryapi.dev"));
    try {
      // ECDICT 命中：返回中文翻译，不调在线 API
      const ecdictHit = await lookupWord("serendipity");
      expect(ecdictHit?.source).toBe("ecdict");
      expect(ecdictHit?.meaning).toBe("n. 意外发现珍奇事物的本领；机缘巧合");
      expect(ecdictHit?.meaningLang).toBe("zh");
      expect(ecdictHit?.inVocab).toBe(false);
      expect(apiCalls()).toHaveLength(0);

      // 词元命中：studies → study
      const lemmaHit = await lookupWord("studies");
      expect(lemmaHit?.source).toBe("ecdict");
      expect(lemmaHit?.word).toBe("study");

      // ECDICT 只有英文释义时用英文释义，仍优先于在线 API
      const enOnly = await lookupWord("notrans");
      expect(enOnly?.source).toBe("ecdict");
      expect(enOnly?.meaningLang).toBe("en");
      expect(enOnly?.meaning).toBe("English only definition");
      expect(apiCalls()).toHaveLength(0);

      // 内置词表优先于 ECDICT：abandon 两边都有，返回内置释义。
      // 注册时会把内置词表播种进用户词库，所以先删掉该用户已播种的 abandon
      // 行（级联删其 word_progress），才能走到 builtin 分支。
      await db
        .delete(words)
        .where(and(eq(words.userId, testerId), eq(words.wordKey, "abandon")));
      const builtinHit = await lookupWord("abandon");
      expect(builtinHit?.source).toBe("builtin");
      expect(builtinHit?.meaning).toBe("放弃；抛弃");
      expect(apiCalls()).toHaveLength(0);

      // 用户词库优先于 ECDICT
      await addToReadingVocab({ word: "serendipity", meaning: "用户词库释义" });
      const vocabHit = await lookupWord("serendipity");
      expect(vocabHit?.source).toBe("vocab");
      expect(vocabHit?.meaning).toBe("用户词库释义");
      expect(vocabHit?.inVocab).toBe(true);
      expect(apiCalls()).toHaveLength(0);

      // 三处都没有：回退在线词典
      const apiHit = await lookupWord("flibbertigibbet");
      expect(apiHit?.source).toBe("api");
      expect(apiHit?.meaning).toBe("API meaning");
      expect(apiHit?.meaningLang).toBe("en");
      expect(apiCalls()).toHaveLength(1);

      // 四处都没有：返回 null
      await expect(lookupWord("zzzqqqx")).resolves.toBeNull();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("迁移 0006 已应用：dictionary_entries 表存在且迁移记录在案", async () => {
    const tables = await db.execute<{ n: number }>(
      sql`select count(*)::int as n from information_schema.tables where table_schema = 'public' and table_name = 'dictionary_entries'`,
    );
    expect(tables.rows[0]?.n).toBe(1);
    const migs = await db.execute<{ n: number }>(
      sql`select count(*)::int as n from drizzle.__drizzle_migrations`,
    );
    // 0000–0006（#96 的 0006 在内）+ #98 新增的 0007（熟悉标志 known）+ #25 新增的 0008（userId 索引）+ #137 新增的 0009（AI 例句缓存表）+ #115 新增的 0010（应用令牌与采集箱）+ #126 新增的 0011（书籍模型 5 张表）+ #125 新增的 0012（用户导入文章 owner_id / source_url）+ #128 新增的 0013（系统书推荐标志）+ #128 新增的 0014（系统书同名唯一索引）+ #173 新增的 0015（sessions userId / expiresAt 索引）+ #174 新增的 0016（word_progress (user_id, next_review_at) 索引）+ #173 新增的 0017（存量弱口令强制轮换）+ #129 新增的 0018（换一篇归档表）；以后新增迁移时同步改这里
    expect(migs.rows[0]?.n).toBe(19);
  });

  it("lookupWord 归一化 ECDICT 百分比 pos（Issue #143）", async () => {
    // 自给自足：先确保夹具已入库（导入幂等，重复跑无影响）
    await importEcdictCsv(pool, FIXTURE);
    await db.insert(dictionaryEntries).values([
      { word: "florp", wordKey: "florp", phonetic: "", definition: "", translation: "一种虚构的东西", pos: "n:46/v:54" },
      { word: "zqxwv", wordKey: "zqxwv", phonetic: "", definition: "English only", translation: "", pos: "v:30/n:70" },
      { word: "badpos", wordKey: "badpos", phonetic: "", definition: "", translation: "怪词性", pos: "xyz:60/n:40" },
      { word: "multpos", wordKey: "multpos", phonetic: "", definition: "", translation: "n. 第一义\\nv. 第二义", pos: "n:46/v:54" },
    ]);

    // 中文翻译分支：百分比 pos 取最高占比
    const zh = await lookupWord("florp");
    expect(zh?.source).toBe("ecdict");
    expect(zh?.pos).toBe("v.");
    expect(zh?.meaning).toBe("一种虚构的东西");

    // 英文释义分支：同样归一化
    const en = await lookupWord("zqxwv");
    expect(en?.source).toBe("ecdict");
    expect(en?.meaningLang).toBe("en");
    expect(en?.pos).toBe("n.");

    // 胜出词性不在白名单：原样透传，不丢内容
    const bad = await lookupWord("badpos");
    expect(bad?.source).toBe("ecdict");
    expect(bad?.pos).toBe("xyz:60/n:40");

    // 多行释义路径不受影响：分行词性仍是段首标记
    const multi = await lookupWord("multpos");
    expect(multi?.source).toBe("ecdict");
    expect(multi?.pos).toBe("v.");
    expect(parseMeaning(multi!.meaning)).toEqual([
      { pos: "n.", meaning: "第一义" },
      { pos: "v.", meaning: "第二义" },
    ]);

    // 用户词库 pos 不动
    await addToReadingVocab({ word: "myword", meaning: "我的词", pos: "n:46/v:54" });
    const vocab = await lookupWord("myword");
    expect(vocab?.source).toBe("vocab");
    expect(vocab?.pos).toBe("n:46/v:54");

    // 内置词库 pos 不动
    await db
      .delete(words)
      .where(and(eq(words.userId, testerId), eq(words.wordKey, "abandon")));
    const builtin = await lookupWord("abandon");
    expect(builtin?.source).toBe("builtin");
    expect(builtin?.pos).toBe("v.");
  });
});
