import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import { eq, sql } from "drizzle-orm";
import { db, pool } from "@/db";
import { articleDeliveries, articles, decks, inventory, wordProgress, words } from "@/db/schema";
import { dateKey } from "@/lib/utils";
import { POST as readingProgressPost } from "@/app/api/reading-progress/route";
import { createUserAccount } from "../auth";
import { ensureSeeded, resetSeededFlagForTest } from "../player";
import { __setUserForTest } from "../test-session";
import { fetchBbc, importManualArticle } from "../reading-source";
import { getStats } from "../dashboard";
import { ensureTodayRaid } from "../island-raid";
import { getIsland } from "../island";
import { checkRegionUnlocked, startExploration } from "../exploration";
import { getGarden } from "../garden";
import * as buildingsMod from "@/lib/game/buildings";

/**
 * Issue #169（P3 打包 B）服务端验收：B-5、B-12、C-7、C-8、C-9、C-10、C-11。
 * B-11 的服务端部分（/api/reading-progress beacon 路由）在下方单独 describe；
 * B-11 的客户端部分（计时器停止 + 卸载 beacon）在
 * src/components/reading/__tests__/reader-view-flush.test.tsx 里锁定。
 * 跳过：B-6/B-7/B-8/B-9/B-10（禁改 reading.ts）、C-6（等 #165 裁决）。
 * 本文件只在测试库（TEST_DATABASE_URL 指定的 *_test 库）上跑。
 */

// C-9：对 "@/db" 的 db.select 做计数代理，锁“startExploration 不再跑全量 getMapState”。
// 只包一层计数，底层仍是真实测试库；只计直接调用方在 exploration.ts 里的 select——
// getPlayer（player.ts）、getQuestViews（quests.ts）等跨模块查询不计入。
const COUNT_KEY = "__packB169SelectCount";
function resetSelectCount() {
  (globalThis as Record<string, unknown>)[COUNT_KEY] = 0;
}
function selectCount(): number {
  return ((globalThis as Record<string, unknown>)[COUNT_KEY] as number) ?? 0;
}

// C-8：一次性 DB 故障注入开关。置位后，下一次 db.insert 直接抛错，模拟
// 真实 DB 异常穿过真实的 ensureTodayRaid（try 块内的 islandRaids 插入）
// ——不再 mock island-raid，改走真实函数；若 catch 被改回静默吞掉，
// 下面的用例会失败。每个用例只置位一次，抛错即消费；afterEach 里清掉残留。
const DB_FAIL_KEY = "__packB169DbFailOnce";
function failNextDbInsertOnce() {
  (globalThis as Record<string, unknown>)[DB_FAIL_KEY] = true;
}

vi.mock("@/db", async (importOriginal) => {
  const mod = await importOriginal<typeof import("@/db")>();
  const proxy = new Proxy(mod.db, {
    get(target, prop, receiver) {
      if (prop === "select") {
        return (...args: unknown[]) => {
          // Error 栈第 1 帧（[2] 行）即 db.select 的直接调用方
          const caller = (new Error().stack ?? "").split("\n")[2] ?? "";
          if (caller.includes("/exploration.ts:")) {
            const g = globalThis as Record<string, unknown>;
            g["__packB169SelectCount"] = (((g["__packB169SelectCount"] as number) ?? 0) + 1);
          }
          return (target.select as (...a: unknown[]) => unknown)(...args);
        };
      }
      if (prop === "insert") {
        return (...args: unknown[]) => {
          // C-8：见上 DB_FAIL_KEY。ensureSeeded 已跑过（beforeAll 里 makeUser
          // 时完成，之后是缓存的 promise，不再写库），所以置位后第一次
          // db.insert 就是 ensureTodayRaid try 块内的 islandRaids 插入。
          const g = globalThis as Record<string, unknown>;
          if (g[DB_FAIL_KEY]) {
            g[DB_FAIL_KEY] = false;
            throw new Error("db boom");
          }
          return (target.insert as (...a: unknown[]) => unknown).apply(target, args);
        };
      }
      return Reflect.get(target, prop, receiver);
    },
  });
  return { ...mod, db: proxy };
});

async function resetDb() {
  await ensureSeeded();
  await db.execute(
    sql`truncate table review_logs, word_progress, study_sessions, daily_stats, task_claims, achievements, buildings, words, decks, players, explorations, exploration_events, player_quests, inventory, purchases, region_progress, article_deliveries, article_highlights, article_notes, island_raids, articles, word_audio, dictionary_entries, sessions, users restart identity cascade`,
  );
  resetSeededFlagForTest();
  __setUserForTest(null);
}

async function makeUser() {
  await ensureSeeded();
  const user = await createUserAccount("tester", "test123456");
  __setUserForTest(user.id);
  return user;
}

/** 造 n 个词 + 进度行（默认 learning/correctCount=1），返回词行 */
async function seedWords(
  userId: number,
  n: number,
  opts?: { wordPrefix?: string; progress?: (i: number) => Record<string, unknown> },
) {
  const prefix = opts?.wordPrefix ?? "packb";
  const [deck] = await db
    .insert(decks)
    .values({ userId, slug: `packb-${prefix}`, name: "Pack B", kind: "custom" })
    .returning();
  const wordRows = [];
  for (let i = 0; i < n; i++) {
    wordRows.push({ userId, deckId: deck.id, word: `${prefix}${String(i).padStart(3, "0")}`, wordKey: `${prefix}-${i}`, meaning: `含义${i}` });
  }
  const inserted = await db.insert(words).values(wordRows).returning();
  const progressRows = inserted.map((w, i) => ({
    userId,
    wordId: w.id,
    status: "learning",
    proficiency: 60,
    streak: 1,
    correctCount: 1,
    wrongCount: 0,
    ...(opts?.progress?.(i) ?? {}),
  }));
  await db.insert(wordProgress).values(progressRows);
  return inserted;
}

afterEach(() => {
  vi.unstubAllGlobals();
  // C-8：清掉未消费的一次性 DB 故障注入，避免漏到下一个用例。
  (globalThis as Record<string, unknown>)[DB_FAIL_KEY] = false;
});

afterAll(async () => {
  await resetDb();
  await pool.end();
});

describe("B-5 手动导入重复 URL 去重（reading-source.ts）", () => {
  beforeAll(async () => {
    await resetDb();
  });

  it("同一 URL 导入两次：第二次返回既有行 id + existed，不抛唯一键错误，不产生重复行", async () => {
    const text = "word ".repeat(200);
    const first = await importManualArticle({ title: "B5 第一篇", url: "https://example.com/b5-dup", text });
    const second = await importManualArticle({ title: "B5 第二篇（同链接）", url: "https://example.com/b5-dup", text });
    expect(second.id).toBe(first.id);
    expect(second.existed).toBe(true);
    const rows = await db.select().from(articles).where(eq(articles.url, "https://example.com/b5-dup"));
    expect(rows).toHaveLength(1);
  });

  it("无 URL 的导入不去重：两次导入产生两个独立行", async () => {
    const text = "word ".repeat(200);
    const a = await importManualArticle({ title: "B5 无链接 A", text });
    const b = await importManualArticle({ title: "B5 无链接 B", text });
    expect(b.id).not.toBe(a.id);
    expect(b.existed).toBeUndefined();
  });
});

describe("B-12 BBC 订阅走 https（reading-source.ts）", () => {
  it("fetchBbc 只请求 https 的 BBC 订阅地址", async () => {
    const urls: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) => {
        urls.push(String(url));
        return new Response("<rss></rss>", { status: 200 });
      }),
    );
    const out = await fetchBbc();
    expect(out).toEqual([]);
    expect(urls).toHaveLength(2);
    for (const u of urls) {
      expect(u.startsWith("https://")).toBe(true);
      expect(u).not.toContain("http://feeds.bbci.co.uk");
    }
  });
});

describe("C-7 统计页熟悉词不再静默截断 100（dashboard.ts）", () => {
  beforeAll(async () => {
    await resetDb();
    const user = await makeUser();
    await seedWords(user.id, 105, { wordPrefix: "knownword-", progress: () => ({ known: true }) });
  });

  it("105 个熟悉词全部返回，含排序最后一位（旧 LIMIT 100 会丢掉它）", async () => {
    const stats = await getStats();
    expect(stats.knownWords).toHaveLength(105);
    expect(stats.knownWords.some((w) => w.word === "knownword-104")).toBe(true);
  });
});

describe("C-8 ensureTodayRaid 区分预期失败与 DB 异常（island-raid.ts / island.ts）", () => {
  let userId = 0;

  beforeAll(async () => {
    await resetDb();
    const user = await makeUser();
    userId = user.id;
  });

  /** 新账号自带内置词库（seedUserGames），真空词库需先删掉用户的全部词 */
  async function emptyWordBank() {
    await db.delete(words).where(eq(words.userId, userId));
  }

  it("词库为空是预期失败：返回 null，不抛错", async () => {
    await emptyWordBank();
    await expect(ensureTodayRaid(userId)).resolves.toBeNull();
  });

  it("非预期失败（DB 异常）不再吞掉：ensureTodayRaid 重新抛出", async () => {
    // 真词库就绪（上一个用例删空了词库），让 buildWaves 走通、走到 try 块内
    // 的 islandRaids 插入；failNextDbInsertOnce 让那次插入抛真实 DB 异常。
    // 这里调的是真实 ensureTodayRaid（不再 mock island-raid）——
    // 若 catch 被改回静默吞掉返回 null，本用例会失败。
    await seedWords(userId, 10, { wordPrefix: "c8dbfail-" });
    failNextDbInsertOnce();
    await expect(ensureTodayRaid(userId)).rejects.toThrow("db boom");
  });

  it("getIsland：怪物潮生成异常时返回 raidError，不让整页崩掉", async () => {
    // 上一用例的插入已抛错、当日怪物潮未生成；词库仍在（c8dbfail-），
    // 再次注入一次 DB 异常，走真实 getIsland → ensureTodayRaid → raidError。
    failNextDbInsertOnce();
    const island = await getIsland();
    expect(island.raid).toBeNull();
    expect(island.raidError).toBe(true);
  });

  it("getIsland：词库为空时 raid 为 null 且 raidError 为 false（不是错误态）", async () => {
    await emptyWordBank();
    const island = await getIsland();
    expect(island.raid).toBeNull();
    expect(island.raidError).toBe(false);
  });
});

describe("C-9 startExploration 轻量解锁检查（exploration.ts）", () => {
  let userId = 0;

  beforeAll(async () => {
    await resetDb();
    const user = await makeUser();
    userId = user.id;
    await db.execute(sql`update players set coins = 5000, xp = 0`);
    // 10 个已学词（status 非 new），供 forest 解锁的 learned 条件验证
    await seedWords(user.id, 10, { wordPrefix: "forestword-", progress: () => ({ status: "learning" }) });
  });

  it("checkRegionUnlocked：beach 无条件解锁；forest 等级不足时报 Lv.2 文案", async () => {
    expect(await checkRegionUnlocked("beach", userId)).toEqual({ unlocked: true, unlockText: "" });
    const forest = await checkRegionUnlocked("forest", userId);
    expect(forest.unlocked).toBe(false);
    expect(forest.unlockText).toContain("Lv.2");
  });

  it("checkRegionUnlocked：harbor 缺帆船道具时报道具文案；给道具后解锁", async () => {
    const before = await checkRegionUnlocked("harbor", userId);
    expect(before.unlocked).toBe(false);
    expect(before.unlockText).toContain("需要道具");
    await db.insert(inventory).values({ userId, itemKey: "sailboat", qty: 1 });
    expect(await checkRegionUnlocked("harbor", userId)).toEqual({ unlocked: true, unlockText: "" });
  });

  it("checkRegionUnlocked：等级达标后 forest 解锁（10 个已学词已就绪）", async () => {
    await db.execute(sql`update players set xp = 100`); // Lv.2 门槛
    try {
      expect(await checkRegionUnlocked("forest", userId)).toEqual({ unlocked: true, unlockText: "" });
    } finally {
      await db.execute(sql`update players set xp = 0`);
    }
  });

  it("startExploration 锁区仍按解锁文案拒绝（行为与旧 getMapState 路径一致）", async () => {
    await expect(startExploration("forest", false)).rejects.toThrow("Lv.2");
  });

  it("startExploration（beach）不再跑全量 getMapState：exploration.ts 直接 select ≤ 4 次", async () => {
    resetSelectCount();
    const run = await startExploration("beach", false);
    expect(run.regionKey).toBe("beach");
    // 旧路径：getMapState 直接 select 约 6 次（effects/已学/背包/区域进度/进行中远征/词表）
    // + 事务后取远征约 3 次 ≈ 9 次；新路径：beach 无解锁条件（0 次）+ 事务后取远征 3 次。
    expect(selectCount()).toBeLessThanOrEqual(4);
  });
});

describe("C-10 死代码 refundFor 已删除（buildings.ts / island.ts）", () => {
  it("buildings 模块不再导出 refundFor", () => {
    expect((buildingsMod as Record<string, unknown>).refundFor).toBeUndefined();
  });
});

describe("C-11 花园列表分页（garden.ts）", () => {
  beforeAll(async () => {
    await resetDb();
    const user = await makeUser();
    // 130 个已种下的词：前 30 个 bloom（mastered + 高熟练度），其余 sapling
    await seedWords(user.id, 130, {
      wordPrefix: "c11word",
      progress: (i) => (i < 30 ? { status: "mastered", proficiency: 96, streak: 6 } : { status: "learning", proficiency: 60, streak: 1 }),
    });
    // 5 个从未答对的词，不应进花园
    await seedWords(user.id, 5, { wordPrefix: "c11unplanted", progress: () => ({ correctCount: 0, proficiency: 0, streak: 0 }) });
  });

  it("默认只返回第一页（60 个），但 counts/total 仍按全量 130 计算，hasMore 为真", async () => {
    const g = await getGarden("all");
    expect(g.plants).toHaveLength(60);
    expect(g.total).toBe(130);
    expect(g.filteredTotal).toBe(130);
    expect(g.hasMore).toBe(true);
    expect(g.counts.bloom).toBe(30);
    expect(Object.values(g.counts).reduce((a, b) => a + b, 0)).toBe(130);
  });

  it("offset 分页能取完剩余页，最后一页 hasMore 为假", async () => {
    const p2 = await getGarden("all", { offset: 60 });
    expect(p2.plants).toHaveLength(60);
    expect(p2.hasMore).toBe(true);
    expect(p2.total).toBe(130);
    const p3 = await getGarden("all", { offset: 120 });
    expect(p3.plants).toHaveLength(10);
    expect(p3.hasMore).toBe(false);
    // 三页互不重叠，合起来是全部 130 个
    const p1 = await getGarden("all");
    const ids = new Set([...p1.plants, ...p2.plants, ...p3.plants].map((p) => p.id));
    expect(ids.size).toBe(130);
  });

  it("按阶段懒加载：bloom 只返回该阶段的 30 个，filteredTotal 与 counts.bloom 一致", async () => {
    const g = await getGarden("bloom");
    expect(g.plants).toHaveLength(30);
    expect(g.plants.every((p) => p.stage === "bloom")).toBe(true);
    expect(g.filteredTotal).toBe(30);
    expect(g.hasMore).toBe(false);
    // counts/total 仍是全量，不受阶段过滤影响
    expect(g.total).toBe(130);
    expect(g.counts.bloom).toBe(30);
  });

  it("搜索走服务端：q 只返回匹配的词，filteredTotal 为匹配数", async () => {
    const g = await getGarden("all", { q: "c11word01" });
    expect(g.filteredTotal).toBe(10);
    expect(g.plants).toHaveLength(10);
    expect(g.plants.every((p) => p.word.includes("c11word01"))).toBe(true);
    expect(g.hasMore).toBe(false);
    expect(g.total).toBe(130);
  });
});

describe("B-11 beacon 路由 /api/reading-progress", () => {
  let userId = 0;
  let deliveryId = 0;

  beforeAll(async () => {
    await resetDb();
    const user = await makeUser();
    userId = user.id;
    const [article] = await db
      .insert(articles)
      .values({ title: "B11 文章", paragraphs: ["Hello world."], wordCount: 2, vocabIndex: {} })
      .returning();
    const [delivery] = await db
      .insert(articleDeliveries)
      .values({ userId, articleId: article.id, slot: "deep", deliverDate: dateKey(), status: "reading", readSeconds: 0 })
      .returning();
    deliveryId = delivery.id;
  });

  function beaconReq(body: unknown, origin?: string) {
    return new NextRequest("http://localhost/api/reading-progress", {
      method: "POST",
      headers: { "content-type": "application/json", ...(origin ? { origin } : {}) },
      body: JSON.stringify(body),
    });
  }

  it("article beacon：45 秒分片 30+15 入库，readSeconds 累计 45，不丢秒", async () => {
    const res = await readingProgressPost(beaconReq({ kind: "article", deliveryId, paragraphIndex: 1, addSeconds: 45 }));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true });
    const [row] = await db.select().from(articleDeliveries).where(eq(articleDeliveries.id, deliveryId));
    expect(row.readSeconds).toBe(45);
    expect(row.progressParagraph).toBe(1);
  });

  it("未登录返回 401；非法 body 返回 400；跨站 Origin 返回 403", async () => {
    __setUserForTest(null);
    expect((await readingProgressPost(beaconReq({ kind: "article", deliveryId, paragraphIndex: 0, addSeconds: 10 })))).toHaveProperty("status", 401);
    __setUserForTest(userId);
    expect((await readingProgressPost(beaconReq({ kind: "article", deliveryId, paragraphIndex: 0, addSeconds: 99999 })))).toHaveProperty("status", 400);
    expect(
      (await readingProgressPost(beaconReq({ kind: "article", deliveryId, paragraphIndex: 0, addSeconds: 10 }, "https://evil.example.com"))),
    ).toHaveProperty("status", 403);
  });
});
