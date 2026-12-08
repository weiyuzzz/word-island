import { db } from "@/db";
import { wordProgress, words } from "@/db/schema";
import { and, desc, eq, gte } from "drizzle-orm";
import type { GardenPlant, GardenStage } from "@/lib/game/model";
import { STAGE_META, stageOf } from "@/lib/game/garden-meta";
import { ensureSeeded } from "./player";
import { currentUserId } from "./session";

export { STAGE_META, stageOf };

export interface GardenPageOptions {
  limit?: number;
  offset?: number;
  q?: string;
}

/** #169 C-11：列表每页条数。counts/total 仍按全量计算（见 getGarden）。 */
export const GARDEN_PAGE_SIZE = 60;

export async function getGarden(filter: GardenStage | "all" = "all", opts: GardenPageOptions = {}) {
  await ensureSeeded();
  const uid = await currentUserId();
  // 不再用 LIMIT 截断：花园展示全部已种下的词，counts/total 按全量计算。
  // 阶段过滤只在 JS 层按 stageOf 做（见下方 plants.filter），SQL 层不做阶段过滤。
  const rows = await db
    .select({ w: words, p: wordProgress })
    .from(wordProgress)
    .innerJoin(words, eq(words.id, wordProgress.wordId))
    .where(and(eq(wordProgress.userId, uid), gte(wordProgress.correctCount, 1)))
    .orderBy(desc(wordProgress.proficiency), desc(wordProgress.correctCount));

  const plants: GardenPlant[] = rows.map(({ w, p }) => ({
    id: w.id,
    word: w.word,
    meaning: w.meaning,
    phonetic: w.phonetic,
    pos: w.pos,
    example: w.example,
    translation: w.translation,
    stage: stageOf(p),
    proficiency: p.proficiency,
    streak: p.streak,
    correctCount: p.correctCount,
    wrongCount: p.wrongCount,
    status: p.status as GardenPlant["status"],
    nextReviewAt: p.nextReviewAt?.toISOString() ?? null,
    lastReviewedAt: p.lastReviewedAt?.toISOString() ?? null,
  }));

  const counts: Record<GardenStage, number> = { seed: 0, sprout: 0, sapling: 0, tree: 0, bloom: 0 };
  for (const p of plants) counts[p.stage] += 1;

  // #169 C-11：服务端仍全量计算 counts/total，但列表只返回一页——词库上千后
  // 每次打开不再全量拉取 + 全量渲染；切阶段标签或搜索时按需取对应页。
  // q 与旧客户端搜索同口径：单词按小写包含、释义按原文包含。
  const q = opts.q?.trim();
  const qLower = q?.toLowerCase();
  const filtered =
    filter === "all" && !q
      ? plants
      : plants.filter((p) => (filter === "all" || p.stage === filter) && (!q || p.word.toLowerCase().includes(qLower!) || p.meaning.includes(q)));
  const limit = Math.min(Math.max(opts.limit ?? GARDEN_PAGE_SIZE, 1), 200);
  const offset = Math.max(opts.offset ?? 0, 0);
  const page = filtered.slice(offset, offset + limit);

  return {
    plants: page,
    counts,
    total: plants.length,
    filteredTotal: filtered.length,
    hasMore: offset + page.length < filtered.length,
  };
}
