// @vitest-environment jsdom
/**
 * Issue #160（P2）：释义字面 `\n` 在学习页题干仍原样显示。
 * 多词性词（如 study：n./v.）的 zh2en 题干与答错详情卡应按词性分行，
 * 不再出现字面 `\n` 杂字；单段释义与原有交互不变。
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { QuizSession } from "../quiz-session";
import { ToastProvider } from "../../ui";
import { initialStudyProgress, type StudyProgress } from "@/lib/study-resume";
import type { AnswerResult, ClientSession } from "@/lib/types";
import { answerAction } from "@/server/actions";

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

const MULTI_MEANING = "n. 学习；研究\\nv. 学习；研究";

const session: ClientSession = {
  id: 7,
  kind: "mixed",
  deckName: "测试词库",
  total: 1,
  questions: [
    {
      index: 0,
      wordId: 1,
      mode: "zh2en",
      isNew: false,
      word: "study",
      meaning: MULTI_MEANING,
      pos: "v.",
      options: ["study", "apple", "banana", "orange"],
      proficiency: 0,
    },
  ],
};

function renderSession(progress?: StudyProgress, sess: ClientSession = session) {
  return render(
    <ToastProvider>
      <QuizSession
        session={sess}
        initialProgress={progress ?? initialStudyProgress()}
        onExit={() => {}}
        onRestart={() => {}}
      />
    </ToastProvider>,
  );
}

/** M1：en2zh 模式选项本身就是释义串（questions.ts / study.ts），须扁平化展示。 */
const en2zhSession: ClientSession = {
  id: 8,
  kind: "mixed",
  deckName: "测试词库",
  total: 1,
  questions: [
    {
      index: 0,
      wordId: 1,
      mode: "en2zh",
      isNew: false,
      word: "study",
      meaning: MULTI_MEANING,
      pos: "v.",
      options: [MULTI_MEANING, "n. 苹果", "n. 香蕉", "n. 橙子"],
      proficiency: 0,
    },
  ],
};

describe("QuizSession 释义分行（Issue #160）", () => {
  it("zh2en 题干多词性释义分行显示，无 \\n 杂字", () => {
    const { container } = renderSession();
    // 题干是 h2：两段释义各一行，以 <br/> 分隔
    const stem = container.querySelector("h2");
    expect(stem).not.toBeNull();
    expect(stem!.textContent).toContain("n.");
    expect(stem!.textContent).toContain("v.");
    expect(stem!.textContent).toContain("学习；研究");
    expect(stem!.textContent).not.toContain("\\n");
    expect(stem!.querySelectorAll("br")).toHaveLength(1);
    // 选项仍正常渲染，读题不受影响
    expect(screen.getByText("study")).toBeTruthy();
  });

  it("答错详情卡释义分行显示", () => {
    const wrongResult: AnswerResult = {
      correct: false,
      correctAnswer: "study",
      word: {
        id: 1,
        deckId: 1,
        word: "study",
        phonetic: "/ˈstʌdi/",
        pos: "v.",
        meaning: MULTI_MEANING,
        example: "I study English.",
        translation: "我学英语。",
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
    const progress: StudyProgress = {
      ...initialStudyProgress(),
      phase: "feedback",
      chosen: "apple",
      result: wrongResult,
      assessedIndex: 0,
      earned: { coins: 0, xp: 5, correct: 0, answered: 1 },
    };
    const { container } = renderSession(progress);
    expect(container.textContent).not.toContain("\\n");
    expect(container.textContent).toContain("n.");
    expect(container.textContent).toContain("v.");
    // 详情卡释义段有 <br/> 分隔
    expect(container.querySelectorAll("br").length).toBeGreaterThan(0);
    expect(answerAction).not.toHaveBeenCalled();
  });
});

describe("QuizSession en2zh 选项释义（Issue #160 M1）", () => {
  it("en2zh 选项按钮释义扁平化显示，无 \\n 杂字", () => {
    const { container } = renderSession(undefined, en2zhSession);
    // 4 个选项都渲染；多词性选项以 ； 连接、词性保留
    expect(screen.getByText("n. 学习；研究；v. 学习；研究")).toBeTruthy();
    expect(screen.getByText("n. 苹果")).toBeTruthy();
    expect(screen.getByText("n. 香蕉")).toBeTruthy();
    expect(screen.getByText("n. 橙子")).toBeTruthy();
    expect(container.textContent).not.toContain("\\n");
  });

  it("点击多词性选项提交的是原串，展示才格式化", async () => {
    const correctResult: AnswerResult = {
      correct: true,
      correctAnswer: MULTI_MEANING,
      word: {
        id: 1,
        deckId: 1,
        word: "study",
        phonetic: "/ˈstʌdi/",
        pos: "v.",
        meaning: MULTI_MEANING,
        example: "I study English.",
        translation: "我学英语。",
        difficulty: 1,
      },
      reward: { coins: 10, xp: 5, streakBonus: 0 },
      quality: 1,
      sessionStreak: 1,
      player: { coins: 10, xp: 10, level: 1, levelXp: 10, levelNeed: 100, streak: 1, dailyGoal: 10 },
      leveledUp: false,
      statusBefore: "new",
      statusAfter: "learning",
      proficiency: 10,
      nextReviewAt: null,
      alreadyAnswered: false,
    };
    vi.mocked(answerAction).mockResolvedValue({ ok: true, data: correctResult });
    const { container } = renderSession(undefined, en2zhSession);
    fireEvent.click(screen.getByText("n. 学习；研究；v. 学习；研究"));
    await waitFor(() => expect(answerAction).toHaveBeenCalled());
    // 提交用原串（含字面 \\n）比对，展示层不改数据
    expect(vi.mocked(answerAction).mock.calls[0][0].answer).toBe(MULTI_MEANING);
    expect(container.textContent).not.toContain("\\n");
  });
});
