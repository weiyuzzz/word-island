/**
 * Issue #170 review nit 3：锁定 page.tsx 的空池回落本身。
 * ?kind=weak 且 weakEligible 为 0 时 initialKind 应回落为 "mixed"，
 * ?kind=weak_dictation 同理回落为 "dictation"；有薄弱词时不回落。
 * 直接调用 async Server Component，检查返回元素传给 StudyLauncher 的
 * initialKind prop，不渲染（不依赖 jsdom）；countDue / listDecks 用
 * vi.mock 替掉，不碰数据库。
 */
import { describe, expect, it, vi } from "vitest";
import type { ReactNode } from "react";
import StudyPage from "../page";
import { countDue } from "@/server/study";
import { listDecks } from "@/server/vocab";

vi.mock("@/server/study", () => ({
  countDue: vi.fn(),
}));

vi.mock("@/server/vocab", () => ({
  listDecks: vi.fn(),
}));

vi.mock("@/server/actions", () => ({
  startSessionAction: vi.fn(),
}));

vi.mock("next/link", () => ({
  default: ({ href, children }: { href: string; children: ReactNode }) => (
    <a href={href}>{children}</a>
  ),
}));

const mockedCountDue = vi.mocked(countDue);
const mockedListDecks = vi.mocked(listDecks);

function totals(overrides: Partial<{ due: number; fresh: number; wrong: number; weakEligible: number }> = {}) {
  return { due: 5, fresh: 5, wrong: 5, weakEligible: 3, ...overrides };
}

async function initialKindFor(kind: string, t: ReturnType<typeof totals>) {
  mockedListDecks.mockResolvedValue([]);
  mockedCountDue.mockResolvedValue(t);
  const el = await StudyPage({ searchParams: Promise.resolve({ kind }) });
  return (el.props as { initialKind: string }).initialKind;
}

describe("study page 空池回落（Issue #170：weak）", () => {
  it("?kind=weak + 0 薄弱词 → initialKind 回落为 mixed", async () => {
    expect(await initialKindFor("weak", totals({ weakEligible: 0 }))).toBe("mixed");
  });

  it("?kind=weak_dictation + 0 薄弱词 → initialKind 回落为 dictation", async () => {
    expect(await initialKindFor("weak_dictation", totals({ weakEligible: 0 }))).toBe("dictation");
  });

  it("?kind=weak + 有薄弱词 → 不回落，仍为 weak", async () => {
    expect(await initialKindFor("weak", totals({ weakEligible: 3 }))).toBe("weak");
  });

  it("对照：?kind=review + 0 到期词 → 回落为 mixed（既有回落不受影响）", async () => {
    expect(await initialKindFor("review", totals({ due: 0 }))).toBe("mixed");
  });
});
