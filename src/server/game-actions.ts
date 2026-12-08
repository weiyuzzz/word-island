"use server";

import type { ActionResult } from "@/lib/types";
import { getGarden } from "./garden";
import { finishExploration, getMapState, resolveEvent, startExploration } from "./exploration";
import { buyItem, claimQuest, getShopState } from "./quests";
import { gameSchemas, sanitizeError } from "./validate";

async function run<T>(fn: () => Promise<T>): Promise<ActionResult<T>> {
  try {
    return { ok: true, data: await fn() };
  } catch (e) {
    // Issue #173 N13：日志只打印脱敏后的错误文案，不原样打印错误对象
    //（原始错误可能含上游响应体 / 路径 / 凭证片段）；返回给客户端的同样是脱敏文案。
    console.error("[action]", sanitizeError(e));
    return { ok: false, error: sanitizeError(e) };
  }
}

// ---------- 探索 / 战斗 ----------
export async function getMapStateAction() {
  return run(() => getMapState());
}

export async function startExplorationAction(regionKey: string, useTea: boolean) {
  const parsed = gameSchemas.startExploration.safeParse({ regionKey, useTea });
  if (!parsed.success) return { ok: false, error: sanitizeError(parsed.error) } as ActionResult<never>;
  return run(() => startExploration(parsed.data.regionKey, parsed.data.useTea));
}

export async function resolveEventAction(input: { eventKey: string; questionIndex: number; answer: string; responseMs: number }) {
  const parsed = gameSchemas.resolveEvent.safeParse(input);
  if (!parsed.success) return { ok: false, error: sanitizeError(parsed.error) } as ActionResult<never>;
  return run(() => resolveEvent(parsed.data));
}

export async function finishExplorationAction(explorationId: number) {
  const parsed = gameSchemas.finishExploration.safeParse(explorationId);
  if (!parsed.success) return { ok: false, error: sanitizeError(parsed.error) } as ActionResult<never>;
  return run(() => finishExploration(parsed.data));
}

// ---------- 任务 / 商店 ----------
export async function claimQuestAction(questKey: string) {
  const parsed = gameSchemas.claimQuest.safeParse(questKey);
  if (!parsed.success) return { ok: false, error: sanitizeError(parsed.error) } as ActionResult<never>;
  return run(() => claimQuest(parsed.data));
}

export async function getShopStateAction() {
  return run(() => getShopState());
}

export async function buyItemAction(itemKey: string) {
  const parsed = gameSchemas.buyItem.safeParse(itemKey);
  if (!parsed.success) return { ok: false, error: sanitizeError(parsed.error) } as ActionResult<never>;
  return run(() => buyItem(parsed.data));
}

// ---------- 词汇花园 ----------
export async function getGardenAction(filter?: string, opts?: { limit?: number; offset?: number; q?: string }) {
  const parsedFilter = gameSchemas.getGarden.safeParse(filter ?? "all");
  if (!parsedFilter.success) return { ok: false, error: sanitizeError(parsedFilter.error) } as ActionResult<never>;
  const parsedOpts = gameSchemas.getGardenPage.safeParse(opts ?? {});
  if (!parsedOpts.success) return { ok: false, error: sanitizeError(parsedOpts.error) } as ActionResult<never>;
  return run(() => getGarden(parsedFilter.data, parsedOpts.data));
}
