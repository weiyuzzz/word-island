import { lookup } from "node:dns/promises";
import { isIP } from "node:net";
import { db } from "@/db";
import { articleDeliveries, articles } from "@/db/schema";
import { buildVocabIndex, estimateLevel } from "@/lib/reading/text";
import { and, desc, eq } from "drizzle-orm";
import { getArticleView, type ArticleView } from "./reading";
import { decodeEntities, htmlToParagraphs, stripTags } from "./reading-source";
import { currentUserId } from "./session";

/**
 * 书屿 · 用户自导入文章（Issue #125）
 *
 * 设计（受并行协调约束：不得改 src/server/reading.ts）：
 * - 导入文章就是 articles 表的一行（source='user-import'），因此现有阅读器
 *   （getArticleView / saveHighlight / saveNote / saveProgress / lookupWord）
 *   无需任何改动即可渲染它：高亮、笔记、进度都以 (userId, articleId) 为键。
 * - 隔离靠三处不碰 reading.ts 的手段：
 *   1. 归属列 articles.owner_id（迁移 0012）：仅本人可列出 / 可读；
 *   2. expiresAt 置为过去：loadCandidates 已有“过期不再推送”的过滤，
 *      用户导入文章因此永不进入公共每日推送池；
 *   3. url 保持 NULL：articles_url_idx 是唯一索引，多人导入同一链接
 *      不能共用 url；原文链接另存 source_url（无唯一约束）。
 * - 阅读进度复用 articleDeliveries：每篇导入文章建一行 slot='imported'、
 *   deliverDate=`imported-<articleId>` 的投递。deliverDate 嵌文章 id 是
 *   为了绕开 (userId, slot, deliverDate) 唯一索引（同一天可导入多篇）；
 *   该值按字符串比较恒大于 YYYY-MM-DD，因此不会混进 getReadingToday 的
 *   历史列表，也不会与 deep/broad/news 三槽冲突。
 * - 读完奖励与公共文章一致（与 #126 书架的先例相同）：finishArticle
 *   按词数设阅读时长下限，导入文章走同一条路。
 */

export const USER_ARTICLE_SOURCE = "user-import";
/** 单篇导入上限（Issue #125 验收）：20000 字符 */
export const MAX_USER_ARTICLE_CHARS = 20000;
/** 导入文章在 articleDeliveries 里的槽位（非每日三槽） */
export const USER_ARTICLE_SLOT = "imported";
/** 链接抓取：正文 HTML 上限 2MB，超时 15s */
export const MAX_FETCH_HTML_BYTES = 2_000_000;
export const FETCH_TIMEOUT_MS = 15000;

const LINK_UA = "WordIsland/1.0 (user article import; personal reading practice)";

export interface UserArticleBrief {
  id: number;
  title: string;
  author: string;
  sourceUrl: string | null;
  wordCount: number;
  level: number;
  createdAt: string;
  progress: { status: string; progressParagraph: number; readSeconds: number } | null;
}

/** 与 reading-source.importManualArticle 同口径：按空行分段、空白折叠 */
export function splitToParagraphs(text: string): string[] {
  return text
    .split(/\n\s*\n/)
    .map((s) => s.replace(/\s+/g, " ").trim())
    .filter((s) => s.length > 0);
}

function assertCharLimit(charCount: number): void {
  if (charCount > MAX_USER_ARTICLE_CHARS) {
    throw new Error(`单篇导入上限为 ${MAX_USER_ARTICLE_CHARS} 字符，当前为 ${charCount} 字符`);
  }
}

function cleanTitle(title: string | undefined, fallback: string): string {
  const t = (title ?? "").trim();
  if (t) return t.slice(0, 300);
  const f = fallback.trim();
  if (!f) throw new Error("请填写标题");
  return f.slice(0, 300);
}

/** 插入文章行 + 进度投递行（同一事务，原子）。 */
async function createUserArticle(input: {
  title: string;
  author?: string;
  sourceUrl?: string;
  paragraphs: string[];
  charCount: number;
}): Promise<{ id: number; deliveryId: number }> {
  const uid = await currentUserId();
  if (input.paragraphs.length === 0) throw new Error("正文为空，请粘贴文章内容（段落之间用空行分隔）");
  assertCharLimit(input.charCount);
  assertCharLimit(input.paragraphs.join("\n\n").length);
  const wordCount = input.paragraphs.join(" ").split(/\s+/).filter(Boolean).length;
  return db.transaction(async (tx) => {
    const [article] = await tx
      .insert(articles)
      .values({
        source: USER_ARTICLE_SOURCE,
        title: input.title.slice(0, 300),
        author: input.author?.trim().slice(0, 200) ?? "",
        url: null,
        ownerId: uid,
        sourceUrl: input.sourceUrl?.slice(0, 500) ?? null,
        topic: "general",
        paragraphs: input.paragraphs,
        wordCount,
        level: estimateLevel(input.paragraphs),
        vocabIndex: buildVocabIndex(input.paragraphs),
        // 永不进入公共推送池：loadCandidates 只取未过期文章（见 reading.ts）
        expiresAt: new Date(0),
      })
      .returning({ id: articles.id });
    const [delivery] = await tx
      .insert(articleDeliveries)
      .values({
        userId: uid,
        articleId: article.id,
        slot: USER_ARTICLE_SLOT,
        deliverDate: `imported-${article.id}`,
        reason: "用户导入",
      })
      .returning({ id: articleDeliveries.id });
    return { id: article.id, deliveryId: delivery.id };
  });
}

// ---------- 粘贴文本 ----------

export async function importUserArticleFromText(input: { title: string; text: string }): Promise<{ id: number; deliveryId: number }> {
  const title = cleanTitle(input.title, "");
  const text = (input.text ?? "").trim();
  assertCharLimit(text.length);
  const paragraphs = splitToParagraphs(text);
  if (paragraphs.length === 0) throw new Error("正文为空，请粘贴文章内容（段落之间用空行分隔）");
  return createUserArticle({ title, paragraphs, charCount: text.length });
}

// ---------- 文件上传（TXT / MD：客户端读成文本后传上来） ----------

export async function importUserArticleFromFile(input: {
  filename: string;
  title?: string;
  text: string;
}): Promise<{ id: number; deliveryId: number }> {
  const name = (input.filename ?? "").trim();
  if (!/\.(txt|md)$/i.test(name)) throw new Error("仅支持 TXT / MD 文件上传");
  const title = cleanTitle(input.title, name.replace(/\.(txt|md)$/i, ""));
  const text = (input.text ?? "").trim();
  assertCharLimit(text.length);
  const paragraphs = splitToParagraphs(text);
  if (paragraphs.length === 0) throw new Error("正文为空，请上传包含文章内容的文件");
  return createUserArticle({ title, paragraphs, charCount: text.length });
}

// ---------- 链接抓取 ----------

/**
 * SSRF 防护（本仓库此前没有内网地址校验 helper，出站抓取只在
 * reading-source.httpGet 里对固定上游做过 plain fetch）：
 * - 仅 http(s)，拒绝带账号信息的 URL；
 * - 字面量 IP（v4 / v6 / v4-mapped v6）直接判内网 / 回环 / 链路本地；
 * - 域名先 DNS 解析，任一解析地址为内网 / 回环即拒绝（DNS 解析失败也拒绝）。
 * - 重定向不走 fetch 默认跟随：fetchHtmlBounded 用 redirect:"manual" 手动跟随，
 *   每一跳都重新跑 assertPublicHttpUrl，302 到内网地址直接拒绝（SSRF），最多 5 跳。
 * 仍有 TOCTOU 窗口（解析后重绑定）：个人项目可接受，见注释；不要用它抓取内网服务。
 */
export function isPrivateIp(ip: string): boolean {
  const version = isIP(ip);
  if (version === 4) {
    const [a, b] = ip.split(".").map(Number);
    return a === 0 || a === 10 || a === 127 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 169 && b === 254);
  }
  if (version === 6) {
    const lower = ip.toLowerCase();
    if (lower.startsWith("::ffff:")) return isPrivateIp(lower.slice("::ffff:".length));
    if (lower === "::1" || lower === "::") return true;
    const first = parseInt(lower.split(":")[0] || "0", 16);
    if (Number.isNaN(first)) return false;
    return (first >= 0xfe80 && first <= 0xfebf) || (first >= 0xfc00 && first <= 0xfdff); // 链路本地 / 唯一本地
  }
  return false;
}

export async function assertPublicHttpUrl(raw: string): Promise<URL> {
  let url: URL;
  try {
    url = new URL((raw ?? "").trim());
  } catch {
    throw new Error("链接格式不正确");
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") throw new Error("仅支持 http(s) 链接");
  if (url.username || url.password) throw new Error("链接不能携带账号信息");
  const host = url.hostname;
  if (!host || host === "localhost" || host.endsWith(".localhost")) throw new Error("不允许抓取本地 / 内网地址");
  // URL.hostname 保留 IPv6 字面量的方括号（"[::1]"），isIP 认不出会返回 0，
  // 不去括号下面这支字面量 IP 分支就是死代码——先去括号再判。
  const hostForIp = host.startsWith("[") && host.endsWith("]") ? host.slice(1, -1) : host;
  if (isIP(hostForIp) !== 0) {
    if (isPrivateIp(hostForIp)) throw new Error("不允许抓取本地 / 内网地址");
    return url;
  }
  let resolved: { address: string }[];
  try {
    resolved = await lookup(host, { all: true });
  } catch {
    throw new Error("链接域名无法解析");
  }
  if (resolved.length === 0 || resolved.some((r) => isPrivateIp(r.address))) {
    throw new Error("不允许抓取解析到本地 / 内网地址的链接");
  }
  return url;
}

/** 链接重定向最多跟随次数（每次跳转都重新校验目标地址，见 fetchHtmlBounded） */
export const MAX_FETCH_REDIRECTS = 5;

/**
 * 有界抓取：超时 + content-length 预检 + 流式上限，超限即取消不断流下载。
 * 重定向不用 fetch 默认跟随（undici 最多跟 20 跳且不重校验目标）：
 * 用 redirect:"manual" 手动跟随，每一跳都把 Location 解析成绝对 URL 再跑一次
 * assertPublicHttpUrl，302 到内网 / 回环地址直接拒绝（SSRF）；超 5 跳拒绝。
 */
async function fetchHtmlBounded(
  url: URL,
  fetchImpl: typeof fetch,
): Promise<{ html: string; contentType: string; finalUrl: URL }> {
  let current = url;
  for (let hop = 0; hop <= MAX_FETCH_REDIRECTS; hop++) {
    let res: Response;
    try {
      res = await fetchImpl(current.toString(), {
        headers: { "User-Agent": LINK_UA, Accept: "text/html,application/xhtml+xml,text/plain;q=0.9,*/*;q=0.8" },
        signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
        cache: "no-store",
        redirect: "manual",
      });
    } catch {
      throw new Error("链接抓取失败，请检查链接是否可访问");
    }
    if (res.status >= 300 && res.status < 400) {
      const location = res.headers.get("location");
      if (!location) throw new Error(`链接抓取失败（状态码 ${res.status}）`);
      if (hop === MAX_FETCH_REDIRECTS) throw new Error("链接重定向次数过多，无法导入");
      let next: URL;
      try {
        next = new URL(location, current);
      } catch {
        throw new Error("链接重定向地址无效");
      }
      // 每一跳都重新校验：禁止重定向到内网 / 回环地址（SSRF）
      current = await assertPublicHttpUrl(next.toString());
      continue;
    }
    if (!res.ok) throw new Error(`链接抓取失败（状态码 ${res.status}）`);
    const contentType = res.headers.get("content-type") ?? "";
    if (!/text\/html|application\/xhtml\+xml|text\/plain/.test(contentType)) {
      throw new Error("链接内容不是网页文本，无法导入");
    }
    const declared = Number(res.headers.get("content-length"));
    if (Number.isFinite(declared) && declared > MAX_FETCH_HTML_BYTES) throw new Error("链接内容过大，无法导入");
    const reader = res.body?.getReader();
    if (!reader) {
      const text = await res.text();
      if (text.length > MAX_FETCH_HTML_BYTES) throw new Error("链接内容过大，无法导入");
      return { html: text, contentType, finalUrl: current };
    }
    const chunks: Uint8Array[] = [];
    let total = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value) {
        total += value.byteLength;
        if (total > MAX_FETCH_HTML_BYTES) {
          await reader.cancel().catch(() => undefined);
          throw new Error("链接内容过大，无法导入");
        }
        chunks.push(value);
      }
    }
    return { html: Buffer.concat(chunks).toString("utf-8"), contentType, finalUrl: current };
  }
  throw new Error("链接重定向次数过多，无法导入");
}

function extractFromHtml(html: string): { title: string; paragraphs: string[] } {
  const titleM = html.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
  const title = titleM ? stripTags(titleM[1]).trim() : "";
  return { title, paragraphs: htmlToParagraphs(html) };
}

export async function importUserArticleFromUrl(
  rawUrl: string,
  opts?: { fetchImpl?: typeof fetch },
): Promise<{ id: number; deliveryId: number }> {
  const url = await assertPublicHttpUrl(rawUrl);
  const { html, contentType, finalUrl } = await fetchHtmlBounded(url, opts?.fetchImpl ?? fetch);
  let title = "";
  let paragraphs: string[];
  if (/text\/plain/.test(contentType) && !/html/.test(contentType)) {
    paragraphs = splitToParagraphs(decodeEntities(html));
  } else {
    const extracted = extractFromHtml(html);
    title = extracted.title;
    paragraphs = extracted.paragraphs;
  }
  const text = paragraphs.join("\n\n");
  if (paragraphs.length === 0 || text.trim().length === 0) throw new Error("未能从该链接提取到正文");
  if (text.length > MAX_USER_ARTICLE_CHARS) {
    throw new Error(`单篇导入上限为 ${MAX_USER_ARTICLE_CHARS} 字符，当前提取到 ${text.length} 字符`);
  }
  return createUserArticle({ title: cleanTitle(title, finalUrl.hostname), sourceUrl: finalUrl.toString(), paragraphs, charCount: text.length });
}

// ---------- 列表 / 可见性 ----------

/** 仅本人的导入文章（按导入倒序），附阅读进度；他人 / 公共库查不到 */
export async function listUserArticles(): Promise<UserArticleBrief[]> {
  const uid = await currentUserId();
  const rows = await db
    .select({ a: articles, d: articleDeliveries })
    .from(articles)
    .leftJoin(
      articleDeliveries,
      and(eq(articleDeliveries.articleId, articles.id), eq(articleDeliveries.userId, uid)),
    )
    .where(and(eq(articles.ownerId, uid), eq(articles.source, USER_ARTICLE_SOURCE)))
    .orderBy(desc(articles.id));
  return rows.map(({ a, d }) => ({
    id: a.id,
    title: a.title,
    author: a.author,
    sourceUrl: a.sourceUrl,
    wordCount: a.wordCount,
    level: a.level,
    createdAt: a.createdAt.toISOString(),
    progress: d
      ? { status: d.status, progressParagraph: d.progressParagraph, readSeconds: d.readSeconds }
      : null,
  }));
}

/**
 * 阅读页守卫（src/app/reading/[id]/page.tsx 用）：公共文章人人可读；
 * 用户导入文章仅本人可读，不存在 / 他人文章一律 false（不透露归属，
 * 与 books.ts getVisibleBook 同口径）。
 */
export async function canCurrentUserReadArticle(articleId: number): Promise<boolean> {
  const uid = await currentUserId();
  const [row] = await db
    .select({ ownerId: articles.ownerId, source: articles.source })
    .from(articles)
    .where(eq(articles.id, articleId));
  if (!row) return false;
  if (row.source !== USER_ARTICLE_SOURCE) return true;
  return row.ownerId === uid;
}

/** 带归属校验的阅读器入口：不可见时抛“文章不存在”，可见时走同一 getArticleView */
export async function getUserArticleView(articleId: number): Promise<ArticleView> {
  if (!(await canCurrentUserReadArticle(articleId))) throw new Error("文章不存在");
  const view = await getArticleView(articleId);
  if (!view) throw new Error("文章不存在");
  return view;
}
