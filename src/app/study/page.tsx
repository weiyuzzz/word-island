import type { Metadata } from "next";
import { StudyLauncher } from "@/components/study/study-launcher";
import type { SessionKind } from "@/lib/types";
import { countDue } from "@/server/study";
import { listDecks } from "@/server/vocab";

export const dynamic = "force-dynamic";
export const metadata: Metadata = { title: "开始学习" };

export default async function StudyPage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const params = await searchParams;
  const deckParam = typeof params.deck === "string" ? Number(params.deck) : NaN;
  const kindParam = typeof params.kind === "string" ? params.kind : "mixed";
  // 入口兼容：旧值按「混合 + 全部听写」处理；其余未知值回落到混合练习
  const normalizedKindParam = kindParam === "mixed_dictation" ? "dictation" : kindParam;
  const kind: SessionKind = ["mixed", "review", "new", "dictation", "review_dictation", "new_dictation", "wrong", "wrong_dictation", "weak", "weak_dictation"].includes(normalizedKindParam)
    ? (normalizedKindParam as SessionKind)
    : "mixed";

  const [decks, totals] = await Promise.all([listDecks(), countDue(null)]);
  const initialDeckId = Number.isFinite(deckParam) && decks.some((d) => d.id === deckParam) ? deckParam : null;
  // 空池回落：听写变体回落到「混合 + 全部听写」，保留用户选的题型；
  // 普通变体回落到混合练习
  const initialKind: SessionKind =
    (kind === "review_dictation" && totals.due === 0) || (kind === "new_dictation" && totals.fresh === 0) || (kind === "weak_dictation" && totals.weakEligible === 0)
      ? "dictation"
      : (kind === "review" && totals.due === 0) ||
          (kind === "new" && totals.fresh === 0) ||
          ((kind === "wrong" || kind === "wrong_dictation") && totals.wrong === 0) ||
          (kind === "weak" && totals.weakEligible === 0)
        ? "mixed"
        : kind;

  return <StudyLauncher decks={decks} initialDeckId={initialDeckId} initialKind={initialKind} totals={totals} />;
}
