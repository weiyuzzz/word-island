import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { inArray, sql } from "drizzle-orm";
import { db, pool } from "@/db";
import { articleDeliveries, articles } from "@/db/schema";
import { ensureSeeded } from "../player";
import { LOAD_CANDIDATES_LIMIT, LOAD_CANDIDATES_RECENT_LIMIT, loadCandidates } from "../reading";

/**
 * 候选池防饿死（Issue #156）：loadCandidates 改为“最新 100 + 随机 100”，
 * 总行数仍 ≤ 200。池子 ≤ 200 时两半区合起来就是全池，与旧行为一致；
 * 池子 > 200 时最新 100 篇恒在、旧文章每次调用都有机会被抽中。
 *
 * 种子按插入顺序拿 id（truncate 后 restart identity）：先插的 id 小 = 旧文章。
 */
async function resetArticles() {
  await ensureSeeded();
  await db.execute(sql`truncate table ${articleDeliveries}, ${articles} restart identity cascade`);
}

async function seedArticles(count: number, source: "manual" | "guardian" | "bbc", startIndex = 0) {
  const rows = Array.from({ length: count }, (_, i) => ({
    source,
    title: `Seed Article ${startIndex + i}`,
    author: "test",
    url: null,
    paragraphs: ["First paragraph of the story, with enough words to read."],
    wordCount: 100,
    topic: "general",
    level: 3,
    vocabIndex: {},
  }));
  await db.insert(articles).values(rows);
}

describe("loadCandidates 防饿死（Issue #156）", () => {
  afterAll(async () => {
    await db.execute(sql`truncate table ${articleDeliveries}, ${articles} restart identity cascade`);
    await pool.end();
  }, 30000);

  describe("池子 ≤ 200：返回全池，与旧行为一致", () => {
    beforeAll(async () => {
      await resetArticles();
      await seedArticles(50, "manual");
    }, 30000);

    it("50 篇全返回，不多不少", async () => {
      const rows = await loadCandidates([], false);
      expect(rows).toHaveLength(50);
      expect(new Set(rows.map((r) => r.id)).size).toBe(50);
      expect(rows.map((r) => r.id).sort((a, b) => a - b)).toEqual(
        Array.from({ length: 50 }, (_, i) => i + 1),
      );
    });
  });

  describe("池子 250 篇：最新 100 恒在，旧文章可被抽中", () => {
    beforeAll(async () => {
      await resetArticles();
      await seedArticles(250, "manual");
    }, 30000);

    it("每次都返回 200 行、无重复，且最新 100 篇（id 151–250）每次都在", async () => {
      const newest = new Set(Array.from({ length: 100 }, (_, i) => 151 + i));
      for (let i = 0; i < 5; i++) {
        const rows = await loadCandidates([], false);
        expect(rows).toHaveLength(200);
        const ids = rows.map((r) => r.id);
        expect(new Set(ids).size).toBe(200);
        for (const id of newest) expect(ids).toContain(id);
      }
    });

    it("30 次调用的并集包含旧文章（旧代码只取最新 200 篇，id 1–50 永不可达）", async () => {
      const seen = new Set<number>();
      for (let i = 0; i < 30; i++) {
        for (const r of await loadCandidates([], false)) seen.add(r.id);
      }
      // 最老 50 篇：单篇 30 次都不被抽中的概率 (1/3)^30 ≈ 5e-15，期望 50 篇全出现；
      // 断言 ≥10 篇是极保守的下限，正常应为 50 篇。
      const oldestSeen = [...seen].filter((id) => id <= 50);
      expect(oldestSeen.length).toBeGreaterThanOrEqual(10);
    });

    it("excludeIds 在两个半区都生效", async () => {
      const excluded = [...Array.from({ length: 10 }, (_, i) => 241 + i), ...[1, 2, 3, 4, 5]];
      for (let i = 0; i < 5; i++) {
        const rows = await loadCandidates(excluded, false);
        expect(rows).toHaveLength(200);
        for (const id of excluded) expect(rows.map((r) => r.id)).not.toContain(id);
      }
    });
  });

  describe("onlyNews=true：只在新闻源里取最新 + 随机", () => {
    beforeAll(async () => {
      await resetArticles();
      await seedArticles(150, "manual");
      await seedArticles(100, "guardian", 150);
    }, 30000);

    it("新闻池 ≤ 200 时返回全部 100 篇 guardian，不含 manual", async () => {
      const rows = await loadCandidates([], true);
      expect(rows).toHaveLength(100);
      expect(rows.every((r) => r.source === "guardian")).toBe(true);
      expect(rows.map((r) => r.id).sort((a, b) => a - b)).toEqual(
        Array.from({ length: 100 }, (_, i) => 151 + i),
      );
    });
  });

  describe("onlyNews=true 且新闻池 > 200：最新新闻恒在", () => {
    beforeAll(async () => {
      await resetArticles();
      await seedArticles(250, "guardian");
    }, 30000);

    it("每次都返回 200 行，且最新 100 篇 guardian 每次都在", async () => {
      const newest = new Set(Array.from({ length: 100 }, (_, i) => 151 + i));
      for (let i = 0; i < 5; i++) {
        const rows = await loadCandidates([], true);
        expect(rows).toHaveLength(200);
        expect(rows.every((r) => r.source === "guardian")).toBe(true);
        const ids = rows.map((r) => r.id);
        for (const id of newest) expect(ids).toContain(id);
      }
    });
  });

  describe("过期文章不进候选集（评审 S1）：过期文章分处最新半区与余池", () => {
    beforeAll(async () => {
      await resetArticles();
      await seedArticles(250, "manual");
      // id 250 在最新半区范围内，id 10 在余池范围内；两者都过期
      await db
        .update(articles)
        .set({ expiresAt: new Date(Date.now() - 1000) })
        .where(inArray(articles.id, [10, 250]));
    }, 30000);

    it("5 次调用里过期文章一次都不出现，且仍返回 200 行", async () => {
      for (let i = 0; i < 5; i++) {
        const rows = await loadCandidates([], false);
        expect(rows).toHaveLength(200);
        const ids = rows.map((r) => r.id);
        expect(ids).not.toContain(10);
        expect(ids).not.toContain(250);
      }
    });
  });

  describe("常量锁定", () => {
    it("LOAD_CANDIDATES_LIMIT 为 200，最新半区为 100", () => {
      expect(LOAD_CANDIDATES_LIMIT).toBe(200);
      expect(LOAD_CANDIDATES_RECENT_LIMIT).toBe(100);
      expect(LOAD_CANDIDATES_RECENT_LIMIT).toBeLessThan(LOAD_CANDIDATES_LIMIT);
    });
  });
});
