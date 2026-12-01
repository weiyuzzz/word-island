// @vitest-environment jsdom
/**
 * Issue #15（P1）：保卫战结束结算可能触发两次。
 * 最后一题答完后，结算请求在途时 phase 仍停在 feedback，「查看成绩」/Enter/
 * 退出确认框都能再次调到 finish；修复后 finishSessionAction 在一次会话里只发一次，
 * 结算动画/奖励提示只出现一次；结算失败时允许重试。
 */
import { afterEach, describe, expect, it, vi, type Mock } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { QuizSession } from "../quiz-session";
import { ToastProvider } from "../../ui";
import { initialStudyProgress, type StudyProgress } from "@/lib/study-resume";
import type { AnswerResult, ClientSession, SessionSummary } from "@/lib/types";
import { finishSessionAction } from "@/server/actions";

vi.mock("@/server/actions", () => ({
  answerAction: vi.fn(),
  finishSessionAction: vi.fn(),
  selfAssessAction: vi.fn(),
}));

// 结算后 summary 里有 next/link；jsdom 下用普通 <a> 代替，避免 App Router 上下文。
vi.mock("next/link", () => ({
  default: ({ href, children }: { href: string; children: ReactNode }) => (
    <a href={href}>{children}</a>
  ),
}));

const mockedFinish = vi.mocked(finishSessionAction) as Mock;

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

const session: ClientSession = {
  id: 7,
  kind: "mixed",
  deckName: "测试词库",
  total: 1,
  questions: [
    {
      index: 0,
      wordId: 1,
      mode: "en2zh",
      isNew: false,
      word: "apple",
      meaning: "苹果",
      options: ["苹果", "香蕉", "橙子", "葡萄"],
      proficiency: 0,
    },
  ],
};

const wrongResult: AnswerResult = {
  correct: false,
  correctAnswer: "苹果",
  word: {
    id: 1,
    deckId: 1,
    word: "apple",
    phonetic: "/ˈæpl/",
    pos: "n.",
    meaning: "苹果",
    example: "I eat an apple.",
    translation: "我吃了一个苹果。",
    difficulty: 1,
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

const summary: SessionSummary = {
  sessionId: 7,
  total: 1,
  answered: 1,
  correct: 0,
  accuracy: 0,
  coinsEarned: 10,
  xpEarned: 5,
  bonusCoins: 10,
  bonusXp: 0,
  bonusReasons: ["完成学习 +10 金币"],
  completed: true,
  player: { coins: 10, xp: 5, level: 1, levelXp: 5, levelNeed: 100, streak: 0, dailyGoal: 10 },
  leveledUp: false,
  newAchievements: [],
  wrongWords: [{ id: 1, word: "apple", meaning: "苹果" }],
  claimableTasks: [],
};

/** 最后一题已答完（答错），停在 feedback，等点「查看成绩」结算。 */
function feedbackProgress(): StudyProgress {
  return {
    ...initialStudyProgress(),
    phase: "feedback",
    chosen: "香蕉",
    result: wrongResult,
    assessedIndex: 0,
    earned: { coins: 0, xp: 5, correct: 0, answered: 1 },
  };
}

function renderSession() {
  return render(
    <ToastProvider>
      <QuizSession session={session} initialProgress={feedbackProgress()} onExit={() => {}} onRestart={() => {}} />
    </ToastProvider>,
  );
}

async function settle(d: ReturnType<typeof deferred<{ ok: true; data: SessionSummary }>>) {
  await act(async () => {
    d.resolve({ ok: true, data: summary });
  });
  await waitFor(() => expect(screen.getByText("获得金币")).toBeTruthy());
}

describe("QuizSession 结算防重 (#15)", () => {
  it("快速连点「查看成绩」：finishSession 只调用一次，结算只出现一次", async () => {
    const d = deferred<{ ok: true; data: SessionSummary }>();
    mockedFinish.mockReturnValueOnce(d.promise);
    renderSession();

    const btn = screen.getByRole("button", { name: /查看成绩/ });
    fireEvent.click(btn);
    fireEvent.click(btn);
    fireEvent.click(btn);

    expect(mockedFinish).toHaveBeenCalledTimes(1);
    expect(mockedFinish).toHaveBeenCalledWith(7);

    await settle(d);
    expect(screen.getAllByText("获得金币")).toHaveLength(1);
    expect(screen.getAllByText("获得经验")).toHaveLength(1);
    expect(screen.getAllByText("完成啦，再接再厉！")).toHaveLength(1);
    expect(screen.queryByRole("button", { name: /查看成绩/ })).toBeNull();
  });

  it("结算进行中连按 Enter：finishSession 只调用一次", async () => {
    const d = deferred<{ ok: true; data: SessionSummary }>();
    mockedFinish.mockReturnValueOnce(d.promise);
    renderSession();

    fireEvent.keyDown(window, { key: "Enter" });
    fireEvent.keyDown(window, { key: "Enter" });

    expect(mockedFinish).toHaveBeenCalledTimes(1);

    await settle(d);
    expect(screen.getAllByText("获得金币")).toHaveLength(1);
  });

  it("退出确认框结算后，再按 Enter/点「查看成绩」不会二次结算", async () => {
    const d = deferred<{ ok: true; data: SessionSummary }>();
    mockedFinish.mockReturnValueOnce(d.promise);
    renderSession();

    fireEvent.click(screen.getByRole("button", { name: "退出" }));
    fireEvent.click(screen.getByRole("button", { name: "结束" }));
    expect(mockedFinish).toHaveBeenCalledTimes(1);

    // 结算在途：phase 仍是 feedback，另一路入口也不得再次结算。
    fireEvent.keyDown(window, { key: "Enter" });
    fireEvent.click(screen.getByRole("button", { name: /查看成绩/ }));
    expect(mockedFinish).toHaveBeenCalledTimes(1);

    await settle(d);
    expect(screen.getAllByText("获得金币")).toHaveLength(1);
  });

  it("结算失败后释放锁：可以重试，不会卡在 feedback", async () => {
    mockedFinish.mockResolvedValueOnce({ ok: false, error: "结算失败，请重试" });
    renderSession();

    const btn = screen.getByRole("button", { name: /查看成绩/ });
    fireEvent.click(btn);
    await waitFor(() => expect(screen.getByText("结算失败，请重试")).toBeTruthy());
    expect(mockedFinish).toHaveBeenCalledTimes(1);
    // 失败后按钮恢复可用（锁已释放），结算页未出现。
    await waitFor(() => expect((btn as HTMLButtonElement).disabled).toBe(false));
    expect(screen.queryByText("获得金币")).toBeNull();

    const d = deferred<{ ok: true; data: SessionSummary }>();
    mockedFinish.mockReturnValueOnce(d.promise);
    fireEvent.click(screen.getByRole("button", { name: /查看成绩/ }));
    expect(mockedFinish).toHaveBeenCalledTimes(2);

    await settle(d);
    expect(screen.getAllByText("获得金币")).toHaveLength(1);
  });
});
