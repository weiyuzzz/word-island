import { db } from "@/db";
import { explorations, islandRaids, legacyGameSettlements } from "@/db/schema";
import { and, desc, eq } from "drizzle-orm";
import { currentUserId } from "./session";

/** Enable only after the archive rehearsal and earned-reward settlement. */
export function legacyGameArchived(): boolean {
  return process.env.WORD_ISLAND_GAME_ARCHIVE === "true";
}

export function assertLegacyGameWritable(): void {
  if (legacyGameArchived()) {
    throw new Error("旧版玩法已归档，历史记录仍可查看");
  }
}
const PAGE_SIZE = 15;

export async function getLegacyGameHistory(kind: "exploration" | "raid", page: number) {
  const userId = await currentUserId();
  const limit = PAGE_SIZE + 1;
  const offset = (page - 1) * PAGE_SIZE;

  if (kind === "raid") {
    const raids = await db.select({
      id: islandRaids.id,
      day: islandRaids.day,
      status: islandRaids.status,
      wavesResolved: islandRaids.wavesResolved,
      wavesTotal: islandRaids.wavesTotal,
      coinsEarned: islandRaids.coinsEarned,
      settledCoins: legacyGameSettlements.coins,
    }).from(islandRaids).leftJoin(legacyGameSettlements, and(
      eq(legacyGameSettlements.userId, islandRaids.userId),
      eq(legacyGameSettlements.source, "raid"),
      eq(legacyGameSettlements.legacyId, islandRaids.id),
    )).where(eq(islandRaids.userId, userId))
      .orderBy(desc(islandRaids.day), desc(islandRaids.id)).limit(limit).offset(offset);
    return { kind, rows: raids.slice(0, PAGE_SIZE), hasNext: raids.length > PAGE_SIZE };
  }

  const runs = await db.select({
    id: explorations.id,
    regionKey: explorations.regionKey,
    status: explorations.status,
    startedAt: explorations.startedAt,
    answered: explorations.answered,
    correct: explorations.correct,
    totalEvents: explorations.totalEvents,
    resolvedEvents: explorations.resolvedEvents,
    coinsEarned: explorations.coinsEarned,
    itemsFound: explorations.itemsFound,
    report: explorations.report,
    settledCoins: legacyGameSettlements.coins,
    refundedTea: legacyGameSettlements.refundedTea,
  }).from(explorations).leftJoin(legacyGameSettlements, and(
    eq(legacyGameSettlements.userId, explorations.userId),
    eq(legacyGameSettlements.source, "exploration"),
    eq(legacyGameSettlements.legacyId, explorations.id),
  )).where(eq(explorations.userId, userId))
    .orderBy(desc(explorations.startedAt), desc(explorations.id)).limit(limit).offset(offset);
  return { kind, rows: runs.slice(0, PAGE_SIZE), hasNext: runs.length > PAGE_SIZE };
}
