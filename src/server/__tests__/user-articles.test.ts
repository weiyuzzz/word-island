import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { eq, sql } from "drizzle-orm";
import { db, pool } from "@/db";
import { articleDeliveries, articleHighlights, articleNotes, articles } from "@/db/schema";
import { saveHighlightAction, saveNoteAction } from "../actions";
import { createUserAccount } from "../auth";
import { ensureSeeded, resetSeededFlagForTest } from "../player";
import { getNotesLibrary, loadCandidates, saveHighlight, saveNote, saveProgress } from "../reading";
import { __setUserForTest } from "../test-session";
import {
  MAX_FETCH_REDIRECTS,
  MAX_USER_ARTICLE_CHARS,
  USER_ARTICLE_SOURCE,
  assertPublicHttpUrl,
  canCurrentUserReadArticle,
  getUserArticleView,
  importUserArticleFromFile,
  importUserArticleFromText,
  importUserArticleFromUrl,
  listUserArticles,
} from "../user-articles";

// saveHighlightAction / saveNoteAction 走 ../actions，后者 import next/headers；
// vitest 里没有 Next 请求上下文，用内存 cookie jar 替掉（只替上下文，不管业务逻辑）。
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
  headers: vi.fn(async () => new Headers()),
}));

/**
 * Issue #125：用户自导入文章（粘贴 / 链接 / 文件）。
 * - 三种方式成功 + 超限（单篇 ≤ 20000 字符）；
 * - 仅本人可见（他人列表为空、阅读被拒、阅读页守卫 canCurrentUserReadArticle 为 false）；
 * - 导入文章不进公共推送池（loadCandidates 排除）；
 * - 复用现有阅读器：同一 getArticleView 路径加载、高亮 / 笔记 / 进度可用。
 * - 链接抓取防 SSRF：重定向逐跳重校验（302 到内网拒绝）、IPv6 字面量走 IP 分支；
 * - 跨用户守卫在 actions 层：他人调 saveHighlightAction / saveNoteAction 被拒，
 *   笔记库里不留受害文章痕迹。
 *
 * 本文件只在测试库（<库名>_test）上跑；beforeAll 会先把库里全部表清空。
 */
async function resetDb() {
  await ensureSeeded();
  await db.execute(
    sql`truncate table app_tokens, inbox_words, review_logs, word_progress, study_sessions, daily_stats, task_claims, achievements, buildings, words, decks, players, explorations, exploration_events, player_quests, inventory, purchases, region_progress, article_deliveries, article_highlights, article_notes, island_raids, articles, word_audio, dictionary_entries, word_examples, sessions, users, book_notes, book_highlights, book_progress, chapters, books restart identity cascade`,
  );
  resetSeededFlagForTest();
  __setUserForTest(null);
}

function sampleText(paragraphs = 3): string {
  const para =
    "The quick brown fox jumps over the lazy dog while the river keeps flowing " +
    "through the quiet valley, and the birds sing above the old stone bridge.";
  return Array.from({ length: paragraphs }, (_, i) => `${para} (paragraph ${i + 1})`).join("\n\n");
}

/** 造一个 stub fetch：返回固定 HTML/内容类型/状态码，并计数调用次数。 */
function stubFetch(html: string, contentType = "text/html; charset=utf-8", status = 200) {
  let calls = 0;
  const fn = (async () => {
    calls++;
    return new Response(html, { status, headers: { "content-type": contentType } });
  }) as unknown as typeof fetch;
  return { fetchImpl: fn, calls: () => calls };
}

/** 字面量公网 IP，避免测试里做真实 DNS 解析（stub fetch 不关心真实主机）。 */
const PUBLIC_IP_URL = "http://93.184.216.34/some-article";

/** 按 URL 返回不同响应并记录每次 fetch 的 URL（用于重定向测试）。 */
function stubFetchRoutes(routes: Record<string, { status: number; html?: string; contentType?: string; location?: string }>) {
  const fetched: string[] = [];
  const fn = (async (input: string | URL) => {
    const u = String(input);
    fetched.push(u);
    const route = routes[u];
    if (!route) throw new Error(`unexpected fetch: ${u}`);
    const headers: Record<string, string> = { "content-type": route.contentType ?? "text/html; charset=utf-8" };
    if (route.location) headers.location = route.location;
    return new Response(route.html ?? "", { status: route.status, headers });
  }) as unknown as typeof fetch;
  return { fetchImpl: fn, fetched };
}

describe("Issue #125：用户自导入文章", () => {
  let userA = 0;
  let userB = 0;

  beforeAll(async () => {
    await resetDb();
    userA = (await createUserAccount("importer125a", "test123456")).id;
    userB = (await createUserAccount("importer125b", "test123456")).id;
  }, 30000);

  afterAll(async () => {
    await resetDb();
    await pool.end();
  }, 30000);

  describe("粘贴文本导入", () => {
    it("成功：文章行标记为用户导入、归属本人、带投递行，阅读器可加载", async () => {
      __setUserForTest(userA);
      const text = sampleText(3);
      const { id, deliveryId } = await importUserArticleFromText({ title: "My Pasted Article", text });
      expect(id).toBeGreaterThan(0);
      expect(deliveryId).toBeGreaterThan(0);

      const [row] = await db.select().from(articles).where(eq(articles.id, id));
      expect(row.source).toBe(USER_ARTICLE_SOURCE);
      expect(row.ownerId).toBe(userA);
      expect(row.url).toBeNull();
      expect(row.paragraphs).toHaveLength(3);
      // 永不进入公共推送池：expiresAt 置为过去，复用 loadCandidates 的过期过滤
      expect(row.expiresAt!.getTime()).toBeLessThan(Date.now());

      const [delivery] = await db.select().from(articleDeliveries).where(eq(articleDeliveries.id, deliveryId));
      expect(delivery.userId).toBe(userA);
      expect(delivery.articleId).toBe(id);
      expect(delivery.slot).toBe("imported");
      expect(delivery.deliverDate).toBe(`imported-${id}`);

      // 同一阅读器路径加载：段落 + 投递 id + 初始进度
      const view = await getUserArticleView(id);
      expect(view.article.paragraphs).toHaveLength(3);
      expect(view.deliveryId).toBe(deliveryId);
      expect(view.progressParagraph).toBe(0);

      // 进度 / 高亮 / 笔记都走现有阅读器函数
      await saveProgress(deliveryId, 2, 10);
      const [after] = await db.select().from(articleDeliveries).where(eq(articleDeliveries.id, deliveryId));
      expect(after.progressParagraph).toBe(2);
      expect(after.readSeconds).toBe(10);
      const hl = await saveHighlight({ articleId: id, paragraphIndex: 0, startOffset: 0, endOffset: 5, color: "sun" });
      expect(hl.id).toBeGreaterThan(0);
      const note = await saveNote({
        articleId: id,
        paragraphIndex: 0,
        startOffset: 0,
        endOffset: 11,
        quote: "The quick",
        noteType: "phrase",
        content: "a test note",
        tags: [],
      });
      expect(note.id).toBeGreaterThan(0);
    });

    it("超限：20001 字符拒绝，恰好 20000 字符通过", async () => {
      __setUserForTest(userA);
      await expect(
        importUserArticleFromText({ title: "Too Long", text: "x".repeat(MAX_USER_ARTICLE_CHARS + 1) }),
      ).rejects.toThrow(/20000/);
      const ok = await importUserArticleFromText({ title: "Exactly Limit", text: "y".repeat(MAX_USER_ARTICLE_CHARS) });
      expect(ok.id).toBeGreaterThan(0);
    });

    it("空文本拒绝", async () => {
      __setUserForTest(userA);
      await expect(importUserArticleFromText({ title: "Empty", text: "   \n\n  " })).rejects.toThrow(/正文为空/);
    });
  });

  describe("链接导入", () => {
    it("成功：抓取 HTML 提取标题与段落，原文链接记在 sourceUrl", async () => {
      __setUserForTest(userA);
      const html =
        "<html><head><title>  Stubbed News Title  </title></head><body>" +
        "<p>First stub paragraph with enough words to read and learn from.</p>" +
        "<p>Second stub paragraph continues the story in the same article.</p>" +
        "</body></html>";
      const { id } = await importUserArticleFromUrl(PUBLIC_IP_URL, stubFetch(html));
      const [row] = await db.select().from(articles).where(eq(articles.id, id));
      expect(row.title).toBe("Stubbed News Title");
      expect(row.source).toBe(USER_ARTICLE_SOURCE);
      expect(row.ownerId).toBe(userA);
      expect(row.url).toBeNull();
      expect(row.sourceUrl).toBe(PUBLIC_IP_URL);
      expect(row.paragraphs).toHaveLength(2);
    });

    it("超限：提取出的正文超过 20000 字符拒绝", async () => {
      __setUserForTest(userA);
      const html = `<html><head><title>Long</title></head><body><p>${"z".repeat(MAX_USER_ARTICLE_CHARS + 1)}</p></body></html>`;
      await expect(importUserArticleFromUrl(PUBLIC_IP_URL, stubFetch(html))).rejects.toThrow(/20000/);
    });

    it("抓取失败：404 / 网络异常都有明确提示", async () => {
      __setUserForTest(userA);
      await expect(importUserArticleFromUrl(PUBLIC_IP_URL, stubFetch("not found", "text/html", 404))).rejects.toThrow();
      const failing = (async () => {
        throw new Error("network down");
      }) as unknown as typeof fetch;
      await expect(importUserArticleFromUrl(PUBLIC_IP_URL, { fetchImpl: failing })).rejects.toThrow();
    });

    it("非网页内容拒绝（如 PDF）", async () => {
      __setUserForTest(userA);
      await expect(
        importUserArticleFromUrl(PUBLIC_IP_URL, stubFetch("%PDF-1.4 fake", "application/pdf")),
      ).rejects.toThrow(/不是网页/);
    });

    it("无正文的页面拒绝", async () => {
      __setUserForTest(userA);
      const html = "<html><head><title>Empty</title></head><body><p>  </p></body></html>";
      await expect(importUserArticleFromUrl(PUBLIC_IP_URL, stubFetch(html))).rejects.toThrow(/提取到正文/);
    });

    it("SSRF：内网 / 本地地址直接拒绝，且一次也不发起请求", async () => {
      __setUserForTest(userA);
      for (const bad of [
        "http://127.0.0.1:8080/admin",
        "http://localhost:3000/x",
        "http://10.0.0.5/x",
        "http://192.168.1.1/x",
        "http://172.16.0.9/x",
        "http://[::1]/x",
        "ftp://93.184.216.34/x",
      ]) {
        const stub = stubFetch("<p>should not fetch</p>");
        await expect(importUserArticleFromUrl(bad, stub)).rejects.toThrow();
        expect(stub.calls()).toBe(0);
      }
    });

    it("IPv6 字面量走 IP 分支：[::1] / [fe80::1] 以内网文案拒绝，公网字面量放行", async () => {
      // 拒绝文案必须是 IP 分支的“不允许抓取本地”，而不是 DNS 失败的“无法解析”——
      // 这才证明去括号后的 isIP 分支真正跑到了（此前 URL.hostname 带括号，isIP 恒为 0）。
      await expect(assertPublicHttpUrl("http://[::1]/x")).rejects.toThrow(/不允许抓取本地/);
      await expect(assertPublicHttpUrl("http://[fe80::1]/x")).rejects.toThrow(/不允许抓取本地/);
      const ok = await assertPublicHttpUrl("http://[2606:4700:4700::1111]/x");
      expect(ok.hostname).toBe("[2606:4700:4700::1111]");
    });

    it("SSRF：302 重定向到内网地址被拒，且不向内网发起第二次请求", async () => {
      __setUserForTest(userA);
      for (const target of ["http://127.0.0.1/secret", "http://169.254.169.254/latest/meta-data/"]) {
        const { fetchImpl, fetched } = stubFetchRoutes({
          [PUBLIC_IP_URL]: { status: 302, location: target },
        });
        await expect(importUserArticleFromUrl(PUBLIC_IP_URL, { fetchImpl })).rejects.toThrow(/本地|内网/);
        expect(fetched).toEqual([PUBLIC_IP_URL]);
      }
    });

    it("合法重定向跟随：302 到另一公网地址成功导入，sourceUrl 记最终地址", async () => {
      __setUserForTest(userA);
      const finalUrl = "http://203.0.113.10/real-article";
      const { fetchImpl, fetched } = stubFetchRoutes({
        [PUBLIC_IP_URL]: { status: 302, location: finalUrl },
        [finalUrl]: {
          status: 200,
          html:
            "<html><head><title>Final Title</title></head><body>" +
            "<p>Redirected article body with enough words to read and learn from.</p>" +
            "</body></html>",
        },
      });
      const { id } = await importUserArticleFromUrl(PUBLIC_IP_URL, { fetchImpl });
      const [row] = await db.select().from(articles).where(eq(articles.id, id));
      expect(row.title).toBe("Final Title");
      expect(row.sourceUrl).toBe(finalUrl);
      expect(fetched).toEqual([PUBLIC_IP_URL, finalUrl]);
    });

    it("相对 Location 重定向：按当前 URL 解析后跟随", async () => {
      __setUserForTest(userA);
      const finalUrl = "http://93.184.216.34/real-article";
      const { fetchImpl, fetched } = stubFetchRoutes({
        [PUBLIC_IP_URL]: { status: 302, location: "/real-article" },
        [finalUrl]: {
          status: 200,
          html: "<html><head><title>Relative Redirect</title></head><body><p>Body reached through a relative redirect target.</p></body></html>",
        },
      });
      const { id } = await importUserArticleFromUrl(PUBLIC_IP_URL, { fetchImpl });
      const [row] = await db.select().from(articles).where(eq(articles.id, id));
      expect(row.title).toBe("Relative Redirect");
      expect(row.sourceUrl).toBe(finalUrl);
      expect(fetched).toEqual([PUBLIC_IP_URL, finalUrl]);
    });

    it("重定向超 5 跳拒绝：只发起 6 次请求", async () => {
      __setUserForTest(userA);
      const fetched: string[] = [];
      const looping = (async (input: string | URL) => {
        fetched.push(String(input));
        return new Response("", { status: 302, headers: { location: PUBLIC_IP_URL } });
      }) as unknown as typeof fetch;
      await expect(importUserArticleFromUrl(PUBLIC_IP_URL, { fetchImpl: looping })).rejects.toThrow(/重定向次数过多/);
      expect(fetched).toHaveLength(MAX_FETCH_REDIRECTS + 1);
    });
  });

  describe("文件上传导入", () => {
    it("成功：TXT 以文件名作标题；MD 同样接受", async () => {
      __setUserForTest(userA);
      const txt = await importUserArticleFromFile({ filename: "my-notes.txt", text: sampleText(2) });
      const [txtRow] = await db.select().from(articles).where(eq(articles.id, txt.id));
      expect(txtRow.title).toBe("my-notes");
      expect(txtRow.source).toBe(USER_ARTICLE_SOURCE);
      const md = await importUserArticleFromFile({ filename: "essay.MD", title: "Given Title", text: sampleText(1) });
      const [mdRow] = await db.select().from(articles).where(eq(articles.id, md.id));
      expect(mdRow.title).toBe("Given Title");
      expect(mdRow.paragraphs).toHaveLength(1);
    });

    it("非 TXT/MD 文件拒绝", async () => {
      __setUserForTest(userA);
      await expect(importUserArticleFromFile({ filename: "doc.pdf", text: sampleText(1) })).rejects.toThrow(/TXT \/ MD/);
      await expect(importUserArticleFromFile({ filename: "noext", text: sampleText(1) })).rejects.toThrow(/TXT \/ MD/);
    });

    it("超限拒绝", async () => {
      __setUserForTest(userA);
      await expect(
        importUserArticleFromFile({ filename: "big.txt", text: "w".repeat(MAX_USER_ARTICLE_CHARS + 1) }),
      ).rejects.toThrow(/20000/);
    });
  });

  describe("仅本人可见", () => {
    it("他人列表为空、阅读被拒、阅读页守卫返回 false；本人正常", async () => {
      __setUserForTest(userA);
      const { id } = await importUserArticleFromText({ title: "Private Article", text: sampleText(2) });

      __setUserForTest(userB);
      expect(await listUserArticles()).toEqual([]);
      await expect(getUserArticleView(id)).rejects.toThrow(/不存在/);
      expect(await canCurrentUserReadArticle(id)).toBe(false);

      __setUserForTest(userA);
      expect((await listUserArticles()).some((a) => a.id === id)).toBe(true);
      expect(await canCurrentUserReadArticle(id)).toBe(true);
    });

    it("导入文章不进公共推送池：loadCandidates 排除", async () => {
      __setUserForTest(userA);
      const { id } = await importUserArticleFromText({ title: "Never Pushed", text: sampleText(2) });
      const candidates = await loadCandidates([], false);
      expect(candidates.map((c) => c.id)).not.toContain(id);
      const news = await loadCandidates([], true);
      expect(news.map((c) => c.id)).not.toContain(id);
    });
  });

  describe("跨用户高亮 / 笔记守卫（saveHighlightAction / saveNoteAction）", () => {
    it("B 对 A 的导入文章调高亮 / 笔记均被拒，B 的笔记库里无 A 文章痕迹", async () => {
      __setUserForTest(userA);
      const { id } = await importUserArticleFromText({ title: "Victim Article Title", text: sampleText(2) });

      __setUserForTest(userB);
      const hl = await saveHighlightAction({ articleId: id, paragraphIndex: 0, startOffset: 0, endOffset: 5, color: "sun" });
      expect(hl.ok).toBe(false);
      if (!hl.ok) expect(hl.error).toMatch(/文章不存在/);
      // 评审给出的利用路径：startOffset=0 绕过摘录校验，笔记写成后 B 的笔记库会反查出 A 文章标题
      const note = await saveNoteAction({
        articleId: id,
        paragraphIndex: 0,
        startOffset: 0,
        endOffset: 11,
        quote: "The quick",
        noteType: "phrase",
        content: "stolen note",
        tags: [],
      });
      expect(note.ok).toBe(false);
      if (!note.ok) expect(note.error).toMatch(/文章不存在/);

      // B 的笔记库里没有任何 A 文章的痕迹（标题 / id 均不出现）
      const lib = await getNotesLibrary();
      expect(lib.groups).toEqual([]);
      expect(JSON.stringify(lib)).not.toContain("Victim Article Title");
      // 数据库层面：B 名下没有产生高亮 / 笔记行
      const hlRows = await db.select().from(articleHighlights).where(eq(articleHighlights.userId, userB));
      expect(hlRows).toEqual([]);
      const noteRows = await db.select().from(articleNotes).where(eq(articleNotes.userId, userB));
      expect(noteRows).toEqual([]);
    });

    it("本人调高亮 / 笔记动作正常通过，且笔记库里可见自己的文章标题", async () => {
      __setUserForTest(userA);
      const { id } = await importUserArticleFromText({ title: "Own Article", text: sampleText(2) });
      const hl = await saveHighlightAction({ articleId: id, paragraphIndex: 0, startOffset: 0, endOffset: 5, color: "sun" });
      expect(hl.ok).toBe(true);
      const note = await saveNoteAction({
        articleId: id,
        paragraphIndex: 0,
        startOffset: 0,
        endOffset: 11,
        quote: "The quick",
        noteType: "phrase",
        content: "own note",
        tags: [],
      });
      expect(note.ok).toBe(true);
      const lib = await getNotesLibrary();
      expect(lib.groups.some((g) => g.occurrences.some((o) => o.articleId === id && o.articleTitle === "Own Article"))).toBe(true);
    });
  });
});
