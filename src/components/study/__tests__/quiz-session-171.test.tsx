// @vitest-environment jsdom
/**
 * Issue #171 FE-4：长词在窄屏溢出（学习页题干与听写字母行无换行保护）。
 * - 英译中题干 h2 加 break-words + min-w-0，父 flex 允许换行；
 * - 听写逐字母行（wordRowClass）加 flex-wrap，窄屏换行不断行外溢。
 * 注：仅 class 级锁定 + 代码推理，未在 360px 真机验证。
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen } from "@testing-library/react";
import type { ReactNode } from "react";
import { QuizSession } from "../quiz-session";
import { ToastProvider } from "../../ui";
import { initialStudyProgress } from "@/lib/study-resume";
import type { AnswerResult, ClientSession } from "@/lib/types";

vi.mock("@/server/actions", () => ({
  answerAction: vi.fn(),
  finishSessionAction: vi.fn(),
  selfAssessAction: vi.fn(),
}));

vi.mock("next/link", () => ({
  default: ({ href, children }: { href: string; children: ReactNode }) => (
    <a href={href}>{children}</a>
  ),
}));

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

/** 内置最长词 discrimination（14 字母）；ECDICT 自导词可达 28 字母。 */
const LONG_WORD = "discrimination";

const en2zhSession: ClientSession = {
  id: 9,
  kind: "mixed",
  deckName: "测试词库",
  total: 1,
  questions: [
    {
      index: 0,
      wordId: 1,
      mode: "en2zh",
      isNew: false,
      word: LONG_WORD,
      meaning: "歧视；辨别",
      pos: "n.",
      options: ["歧视；辨别", "苹果", "香蕉", "橙子"],
      proficiency: 0,
    },
  ],
};

const wrongResult: AnswerResult = {
  correct: false,
  correctAnswer: LONG_WORD,
  word: {
    id: 1,
    deckId: 1,
    word: LONG_WORD,
    phonetic: "/dɪˌskrɪmɪˈneɪʃn/",
    pos: "n.",
    meaning: "歧视；辨别",
    example: "",
    translation: "",
    difficulty: 3,
  },
  reward: { coins: 0, xp: 5, streakBonus: 0 },
  quality: 0,
  sessionStreak: 0,
  player: { coins: 0, xp: 5, level: 1, levelXp: 5, levelNeed: 100, streak: 0, dailyGoal: 10 },
  leveledUp: false,
  statusBefore: "new",
  statusAfter: "learning",
  proficiency: 10,
  nextReviewAt: null,
  alreadyAnswered: false,
};

const dictationSession: ClientSession = {
  id: 10,
  kind: "mixed",
  deckName: "测试词库",
  total: 1,
  questions: [
    {
      index: 0,
      wordId: 1,
      mode: "dictation",
      isNew: false,
      word: LONG_WORD,
      meaning: "歧视；辨别",
      pos: "n.",
      proficiency: 0,
    },
  ],
};

describe("QuizSession 长词窄屏换行保护（Issue #171 FE-4）", () => {
  it("英译中题干 h2 含 break-words + min-w-0，父行允许换行", () => {
    render(
      <ToastProvider>
        <QuizSession session={en2zhSession} initialProgress={initialStudyProgress()} onExit={() => {}} onRestart={() => {}} />
      </ToastProvider>,
    );
    const h2 = screen.getByRole("heading", { level: 2, name: LONG_WORD });
    expect(h2.className).toContain("break-words");
    expect(h2.className).toContain("min-w-0");
    expect(h2.parentElement!.className).toContain("flex-wrap");
  });

  it("听写判错字母行含 flex-wrap，14 字母窄屏换行不溢出", () => {
    // 断点恢复直接进 feedback（已答错）：DictationView 渲染 checked 字母行。
    const progress = {
      ...initialStudyProgress(),
      phase: "feedback" as const,
      chosen: "discriminatio",
      typed: "discriminatio",
      dictTyped: "discriminatio",
      dictAttempt: 1,
      result: wrongResult,
      assessedIndex: 0,
      familiarityIndex: 0,
      earned: { coins: 0, xp: 5, correct: 0, answered: 1 },
    };
    const { container } = render(
      <ToastProvider>
        <QuizSession session={dictationSession} initialProgress={progress} onExit={() => {}} onRestart={() => {}} />
      </ToastProvider>,
    );
    // checked 行：wordRowClass + border-coral-400（判错红底线）
    const row = container.querySelector("div.border-coral-400");
    expect(row).not.toBeNull();
    expect(row!.className).toContain("flex-wrap");
    // 14 个字母逐位标色仍在
    expect(container.textContent).toContain(LONG_WORD);
  });
});
