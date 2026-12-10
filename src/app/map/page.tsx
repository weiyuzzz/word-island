import type { Metadata } from "next";
import { LegacyHistory } from "@/components/map/legacy-history";
import { WorldMap } from "@/components/map/world-map";
import { getMapState } from "@/server/exploration";
import { legacyGameArchived } from "@/server/legacy-game";

export const dynamic = "force-dynamic";
export const metadata: Metadata = { title: "群岛地图" };

export default async function MapPage({ searchParams }: { searchParams: Promise<{ history?: string; page?: string }> }) {
  const { history, page } = await searchParams;
  if (legacyGameArchived() || history === "exploration" || history === "raid") {
    const requestedPage = Number(page);
    const pageNumber = Number.isSafeInteger(requestedPage) && requestedPage > 0 ? Math.min(requestedPage, 100_000) : 1;
    return <LegacyHistory kind={history === "raid" ? "raid" : "exploration"} page={pageNumber} />;
  }
  const state = await getMapState();
  return <WorldMap initial={state} />;
}
