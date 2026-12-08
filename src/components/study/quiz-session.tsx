"use client";

import Link from "next/link";
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore, useTransition } from "react";
import { ArrowRight, Check, Flame, Lightbulb, RotateCcw, Sparkles, TreePalm, Trophy, X, Zap, House, CalendarCheck } from "lucide-react";
import type { AnswerResult, ClientQuestion, ClientSession, SessionSummary } from "@/lib/types";
import { MODE_META, STATUS_META } from "@/lib/game/srs";
import { cn, findWordInSentence, formatRelativeTime } from "@/lib/utils";
import { initialStudyProgress, type StudyProgress } from "@/lib/study-resume";
import { answerAction, finishSessionAction, getTodayShareCardDataAction, selfAssessAction, setFamiliarityAction } from "@/server/actions";
import { ShareCheckinCardButton } from "../share-checkin-card-button";
import type { ShareCardData } from "@/lib/share-card";
import { Button, Card, CoinIcon, FamiliarityTag, Pill, ProgressBar, Ring, STATUS_TONE, SpeakButton, speak, useImmersive, useToast } from "../ui";
import { ConfirmDialog, useConfirm } from "../confirm-dialog";
import { MeaningLines, formatMeaningInline } from "../vocab/meaning-lines";

interface Props {
  session: ClientSession;
  /** 断点恢复的进度；不传则从第一题开始 */
  initialProgress?: StudyProgress;
  /** 进度变化时上报，供外层写入 sessionStorage */
  onProgress?: (progress: StudyProgress) => void;
  onExit: () => void;
  onRestart: () => void;
}

// ---------- 主观反馈（熟悉/一般/遗忘） ----------

const ASSESS_PREF_KEY = "word-island:self-assess-off";

function getAssessPref(): boolean {
  try {
    return localStorage.getItem(ASSESS_PREF_KEY) === "1";
  } catch {
    return false;
  }
}

function subscribeAssessPref(onChange: () => void): () => void {
  window.addEventListener("wi-assess-pref", onChange);
  return () => window.removeEventListener("wi-assess-pref", onChange);
}

function setAssessPref(off: boolean) {
  try {
    localStorage.setItem(ASSESS_PREF_KEY, off ? "1" : "0");
  } catch {}
  window.dispatchEvent(new Event("wi-assess-pref"));
}

const ASSESS_OPTIONS: { grade: "familiar" | "ok" | "forgotten"; label: string; cls: string }[] = [
  { grade: "familiar", label: "熟悉", cls: "border-leaf-300 text-leaf-700 hover:bg-leaf-50" },
  { grade: "ok", label: "一般", cls: "border-slate-200 text-slate-600 hover:bg-slate-50" },
  { grade: "forgotten", label: "遗忘", cls: "border-coral-300 text-coral-600 hover:bg-coral-50" },
];

// ---------- 熟悉程度选择（Issue #98）：与上面的主观反馈不是一回事 ----------
// 自评 familiar 是“答题后加分”（熟练度 +15、间隔上移一档，词仍在复习队列）；
// 这里的“熟悉”是硬退出：known=true，词永久退出全部复习队列，可在统计页恢复。
// “一般 / 陌生”都是明确留在队列（两者对复习计划的影响相同：继续按计划复习）。
// 样式复用自评行，但文案点明“熟悉 = 不再复习”，避免两种“熟悉”混淆。

const FAM_PREF_KEY = "word-island:familiarity-off";

function getFamPref(): boolean {
  try {
    return localStorage.getItem(FAM_PREF_KEY) === "1";
  } catch {
    return false;
  }
}

function subscribeFamPref(onChange: () => void): () => void {
  window.addEventListener("wi-familiarity-pref", onChange);
  return () => window.removeEventListener("wi-familiarity-pref", onChange);
}

function setFamPref(off: boolean) {
  try {
    localStorage.setItem(FAM_PREF_KEY, off ? "1" : "0");
  } catch {}
  window.dispatchEvent(new Event("wi-familiarity-pref"));
}

const FAMILIARITY_OPTIONS: { familiarity: "familiar" | "ok" | "stranger"; label: string; cls: string }[] = [
  { familiarity: "familiar", label: "熟悉", cls: "border-leaf-300 text-leaf-700 hover:bg-leaf-50" },
  { familiarity: "ok", label: "一般", cls: "border-slate-200 text-slate-600 hover:bg-slate-50" },
  { familiarity: "stranger", label: "陌生", cls: "border-coral-300 text-coral-600 hover:bg-coral-50" },
];

/** 答题后的熟悉程度选择：熟悉 = 不再复习（可在统计页恢复）；一般 / 陌生 = 继续按计划复习 */
function FamiliarityRow({ wordId, onDone }: { wordId: number; onDone: () => void }) {
  const toast = useToast();
  const [pending, startTransition] = useTransition();
  const send = (familiarity: "familiar" | "ok" | "stranger", label: string) => {
    startTransition(async () => {
      const res = await setFamiliarityAction({ wordId, familiarity });
      if (!res.ok) return toast({ kind: "error", title: res.error });
      if (familiarity === "familiar") {
        toast({ kind: "success", title: "已标记「熟悉」", description: "这个词不再安排复习，可在统计页恢复" });
      } else {
        toast({ kind: "success", title: `已标记「${label}」`, description: "继续按计划复习" });
      }
      onDone();
    });
  };
  return (
    <div className="flex flex-wrap items-center justify-between gap-2 rounded-2xl bg-slate-50 px-3.5 py-2.5">
      <span className="text-xs text-slate-500">熟悉程度？<span className="hidden sm:inline">（熟悉 = 不再复习，可在统计页恢复）</span></span>
      <span className="flex items-center gap-1.5">
        {FAMILIARITY_OPTIONS.map((o) => (
          <button
            key={o.familiarity}
            type="button"
            disabled={pending}
            onClick={() => send(o.familiarity, o.label)}
            className={cn("rounded-full border-2 px-3 py-1 text-xs font-semibold transition disabled:opacity-50", o.cls)}
          >
            {o.label}
          </button>
        ))}
        <button
          type="button"
          onClick={() => {
            setFamPref(true);
            toast({ kind: "info", title: "已关闭熟悉程度选择", description: "答题后将不再询问熟悉程度" });
            onDone();
          }}
          className="ml-1 rounded-full px-2 py-1 text-xs text-slate-400 transition hover:bg-slate-100 hover:text-slate-600"
        >
          不再提示
        </button>
      </span>
    </div>
  );
}

/** 答题后的主观反馈行：影响后续复习计划；不评价则保持原计划 */
function SelfAssessRow({ wordId, onDone, onNext }: { wordId: number; onDone: () => void; onNext?: () => void }) {
  const toast = useToast();
  const [pending, startTransition] = useTransition();
  const send = (grade: "familiar" | "ok" | "forgotten", label: string) => {
    startTransition(async () => {
      const res = await selfAssessAction({ wordId, grade });
      if (res.ok && grade !== "ok") {
        toast({ kind: "success", title: `已标记「${label}」`, description: res.data ? `下次复习 ${formatRelativeTime(res.data.nextReviewAt)}` : undefined });
      }
      onDone();
      onNext?.();
    });
  };
  return (
    <div className="flex flex-wrap items-center justify-between gap-2 rounded-2xl bg-slate-50 px-3.5 py-2.5">
      <span className="text-xs text-slate-500">这个单词你觉得？<span className="hidden sm:inline">（影响下次复习时间，可跳过）</span></span>
      <span className="flex items-center gap-1.5">
        {ASSESS_OPTIONS.map((o) => (
          <button
            key={o.grade}
            type="button"
            disabled={pending}
            onClick={() => send(o.grade, o.label)}
            className={cn("rounded-full border-2 px-3 py-1 text-xs font-semibold transition disabled:opacity-50", o.cls)}
          >
            {o.label}
          </button>
        ))}
        <button
          type="button"
          onClick={() => {
            setAssessPref(true);
            toast({ kind: "info", title: "已关闭主观反馈", description: "答题后将按原计划自动推进；可在学习页重新开启" });
            onDone();
            onNext?.();
          }}
          className="ml-1 rounded-full px-2 py-1 text-xs text-slate-400 transition hover:bg-slate-100 hover:text-slate-600"
        >
          不再提示
        </button>
      </span>
    </div>
  );
}

function HighlightedExample({ word, example }: { word: string; example: string }) {
  const hit = findWordInSentence(word, example);
  if (!hit) return <>{example}</>;
  return (
    <>
      {example.slice(0, hit.start)}
      <mark className="rounded bg-sun-100 px-0.5 font-semibold text-ink">{hit.matched}</mark>
      {example.slice(hit.end)}
    </>
  );
}

function Prompt({ q }: { q: ClientQuestion }) {
  if (q.mode === "dictation") {
    return (
      <div className="text-center">
        <p className="text-sm font-medium text-slate-500">听发音，拼出这个单词</p>
        <p className="mt-1 text-xs text-slate-400">听不清可以点击喇叭重听</p>
      </div>
    );
  }
  if (q.mode === "en2zh") {
    return (
      <div className="text-center">
        <div className="flex flex-wrap items-center justify-center gap-3">
          <h2 className="min-w-0 break-words text-4xl font-bold tracking-tight md:text-5xl">{q.word}</h2>
          <SpeakButton text={q.word ?? ""} />
        </div>
        <div className="mt-2 flex items-center justify-center gap-2 text-sm text-slate-500">
          {q.phonetic && <span className="font-mono">{q.phonetic}</span>}
          {q.pos && <Pill tone="slate">{q.pos}</Pill>}
        </div>
        <p className="mt-5 text-sm text-slate-400">选择正确的中文释义</p>
      </div>
    );
  }
  if (q.mode === "zh2en") {
    return (
      <div className="text-center">
        <h2 className="text-3xl font-bold tracking-tight md:text-4xl"><MeaningLines meaning={q.meaning} /></h2>
        {q.pos && (
          <div className="mt-2">
            <Pill tone="slate">{q.pos}</Pill>
          </div>
        )}
        <p className="mt-5 text-sm text-slate-400">选择对应的英文单词</p>
      </div>
    );
  }
  if (q.mode === "context") {
    const parts = (q.prompt ?? "").split("______");
    return (
      <div className="text-center">
        <p className="text-xl leading-relaxed md:text-2xl">
          {parts[0]}
          <span className="mx-1 inline-block min-w-[90px] border-b-2 border-dashed border-ocean-400 align-baseline text-ocean-500">&nbsp;</span>
          {parts[1]}
        </p>
        <p className="mt-4 text-sm text-slate-500">
          提示：<MeaningLines meaning={q.meaning} /> {q.pos && <span className="text-slate-400">({q.pos})</span>}
        </p>
        <p className="mt-2 text-sm text-slate-400">根据上下文选择正确的单词</p>
      </div>
    );
  }
  return (
    <div className="text-center">
      <h2 className="text-3xl font-bold tracking-tight md:text-4xl"><MeaningLines meaning={q.meaning} /></h2>
      {q.pos && (
        <div className="mt-2">
          <Pill tone="slate">{q.pos}</Pill>
        </div>
      )}
      {q.prompt && <p className="mx-auto mt-4 max-w-xl text-base leading-relaxed text-slate-600">{q.prompt}</p>}
      <p className="mt-4 text-sm text-slate-400">请拼写出这个英文单词</p>
    </div>
  );
}

/**
 * 纯拼写（听写）视图，循环流程：
 * 1) blind  盲拼：只听发音，界面只有一条输入线
 * 2) checked 判错：连续字母逐位标色（对=绿 / 错=红），展示释义与发音
 * 3) shadow 跟拼：显示单词阴影，输入部分变亮，跟着模仿
 * 4) 回到 blind…… 直到拼对，展示完整单词详情
 */
function DictationView({ target, typed, onType, attempt, stage, locked, pending, meaning, phonetic, onRetry, onCheck }: {
  target: string;
  typed: string;
  onType: (v: string) => void;
  attempt: number;
  stage: "blind" | "shadow" | "checked" | "correct";
  locked: boolean;
  pending: boolean;
  meaning?: string;
  phonetic?: string;
  onRetry: () => void;
  onCheck: () => void;
}) {
  const inputRef = useRef<HTMLInputElement>(null);
  const [wrongPing, setWrongPing] = useState(0);

  useEffect(() => {
    if (stage === "blind" || stage === "shadow") {
      const t = setTimeout(() => inputRef.current?.focus(), 60);
      return () => clearTimeout(t);
    }
  }, [stage, attempt]);

  // 跟拼阶段：只接受正确的字母，输错不前进（退格可用）
  const handleType = (next: string) => {
    if (stage !== "shadow") {
      onType(next);
      return;
    }
    if (next.length < typed.length) {
      onType(next);
      return;
    }
    let accepted = typed;
    let rejected = false;
    for (let i = typed.length; i < next.length; i += 1) {
      const expected = target[accepted.length];
      if (expected != null && next[i].toLowerCase() === expected.toLowerCase()) {
        accepted += expected;
      } else {
        rejected = true;
        break;
      }
    }
    onType(accepted);
    if (rejected) setWrongPing((n) => n + 1);
  };

  const maxLen = Math.max(target.length, typed.length);
  // Issue #171 FE-4：逐字母行窄屏换行不断行外溢（长词 14 字母+ 在 360px 屏约 400px+）；
  // flex-wrap 让字母换到第二行而非横向溢出，居中对齐保持不变。
  const wordRowClass = "flex flex-wrap items-baseline justify-center gap-0 pb-2 font-mono text-3xl leading-none tracking-[0.25em] sm:text-4xl";

  return (
    <div className="mt-6">
      {stage === "blind" && (
        <div className="mx-auto max-w-md">
          <input
            ref={inputRef}
            value={typed}
            onChange={(e) => onType(e.target.value)}
            disabled={locked}
            autoComplete="off"
            autoCorrect="off"
            autoCapitalize="off"
            spellCheck={false}
            aria-label={`默写听到的单词（第 ${attempt} 遍）`}
            className="h-12 w-full border-b-2 border-slate-300 bg-transparent text-center font-mono text-2xl tracking-[0.35em] outline-none transition focus:border-ocean-400 disabled:opacity-60"
          />
        </div>
      )}

      {stage === "shadow" && (
        <div className="relative mx-auto max-w-2xl">
          <div aria-hidden className={cn(wordRowClass, "border-b-2 border-slate-200")}>
            {target.split("").map((c, i) => (
              <span key={i} className={cn(i < typed.length ? "text-ocean-600" : "text-slate-300", i === typed.length && "border-b-2 border-ocean-400")}>{c}</span>
            ))}
          </div>
          <input
            ref={inputRef}
            value={typed}
            onChange={(e) => handleType(e.target.value)}
            disabled={locked}
            autoComplete="off"
            autoCorrect="off"
            autoCapitalize="off"
            spellCheck={false}
            aria-label="跟着阴影输入单词"
            className="absolute inset-0 h-full w-full cursor-text bg-transparent text-center font-mono text-3xl tracking-[0.25em] text-transparent caret-transparent outline-none sm:text-4xl"
          />
        </div>
      )}
      {stage === "shadow" && wrongPing > 0 && (
        <p key={wrongPing} className="mt-2 animate-shake text-center text-xs font-medium text-coral-500">
          字母不对，看阴影再试
        </p>
      )}

      {stage === "checked" && (
        <div>
          <div aria-hidden className={cn(wordRowClass, "border-b-2 border-coral-400")}>
            {Array.from({ length: maxLen }).map((_, i) => {
              const ch = i < typed.length ? typed[i] : target[i];
              const ok = typed[i] != null && target[i] != null && typed[i].toLowerCase() === target[i].toLowerCase();
              return (
                <span key={i} className={ok ? "text-leaf-600" : "text-coral-500"}>{ch}</span>
              );
            })}
          </div>
          <div className="mx-auto mt-4 max-w-md rounded-2xl border border-dashed border-slate-300 p-4 text-center">
            {phonetic && <div className="font-mono text-sm text-slate-400">{phonetic}</div>}
            <div className="mt-1 inline-flex items-center gap-2">
              <span className="text-base font-medium"><MeaningLines meaning={meaning} /></span>
              <SpeakButton text={target} size="sm" />
            </div>
          </div>
          <p className="mt-3 text-center text-xs text-slate-400">红色是拼错或漏掉的字母 · 按下面的按钮或 Enter 跟着阴影再拼一遍</p>
        </div>
      )}

      {stage === "correct" && (
        <div aria-hidden className={cn(wordRowClass, "border-b-2 border-leaf-400 text-leaf-600")}>
          {target.split("").map((c, i) => (
            <span key={i}>{c}</span>
          ))}
        </div>
      )}

      {(stage === "blind" || stage === "shadow") && (
        <div className="mt-5 flex items-center justify-center gap-2">
          <SpeakButton text={target} />
          <Button size="sm" onClick={onCheck} loading={pending} disabled={locked || !typed.trim()}>
            检查<span className="ml-1 hidden text-xs font-normal opacity-70 sm:inline">（Enter）</span>
          </Button>
          <span className="text-xs text-slate-400">
            第 {attempt} 遍 · {stage === "shadow" ? "跟着阴影拼" : "直接默写"}
          </span>
        </div>
      )}
      {stage === "checked" && (
        <div className="mt-4 flex justify-center">
          <Button size="sm" onClick={onRetry} icon={<ArrowRight className="h-4 w-4" />}>
            模仿拼写<span className="ml-1 hidden text-xs font-normal opacity-70 sm:inline">（Enter）</span>
          </Button>
        </div>
      )}
    </div>
  );
}

export function QuizSession({ session, initialProgress, onProgress, onExit, onRestart }: Props) {
  const toast = useToast();
  const confirm = useConfirm();
  useImmersive(true);
  const restored = initialProgress ?? initialStudyProgress();
  const [index, setIndex] = useState(restored.index);
  const [phase, setPhase] = useState<"answering" | "feedback" | "summary">(restored.phase);
  const [chosen, setChosen] = useState<string | null>(restored.chosen);
  const [typed, setTyped] = useState(restored.typed);
  const [usedHint, setUsedHint] = useState(restored.usedHint);
  const [result, setResult] = useState<AnswerResult | null>(restored.result);
  const [summary, setSummary] = useState<SessionSummary | null>(restored.summary);
  /** 打卡分享卡（Issue #139）：结算后从服务端取今日统计（与统计页同源） */
  const [shareCardData, setShareCardData] = useState<ShareCardData | null>(null);
  const [earned, setEarned] = useState(restored.earned);
  const [sessionStreak, setSessionStreak] = useState(restored.sessionStreak);
  const [pending, startTransition] = useTransition();
  // 纯拼写（听写）多轮尝试：第 1 遍盲拼 → 判错 → 第 2 遍阴影跟拼 → 第 3 遍再盲拼……直到拼对
  const [dictTyped, setDictTyped] = useState(restored.dictTyped);
  const [dictAttempt, setDictAttempt] = useState(restored.dictAttempt);
  const [dictLocalWrong, setDictLocalWrong] = useState(restored.dictLocalWrong);
  const [dictIndex, setDictIndex] = useState(restored.dictIndex);
  /** 主观反馈：本题已评过（每题只评一次） */
  const [assessedIndex, setAssessedIndex] = useState<number | null>(restored.assessedIndex);
  /** 熟悉程度（Issue #98）：本题已标过（每题只标一次） */
  const [familiarityIndex, setFamiliarityIndex] = useState<number | null>(restored.familiarityIndex ?? null);
  const startRef = useRef<number>(0);
  const inputRef = useRef<HTMLInputElement>(null);
  /** 「不再提示」偏好（localStorage 持久化） */
  const assessOff = useSyncExternalStore(subscribeAssessPref, getAssessPref, () => false);
  /** 熟悉程度「不再提示」偏好（Issue #98，与自评偏好独立） */
  const famOff = useSyncExternalStore(subscribeFamPref, getFamPref, () => false);

  // 答题进度上报：任一关键状态变化即通知外层写入 sessionStorage，实现切页后断点恢复。
  // 用 ref 保存回调，避免内联函数变化导致 effect 频繁重跑。
  const onProgressRef = useRef(onProgress);
  useEffect(() => {
    onProgressRef.current = onProgress;
  });
  useEffect(() => {
    onProgressRef.current?.({
      index,
      phase,
      chosen,
      typed,
      usedHint,
      result,
      summary,
      earned,
      sessionStreak,
      dictTyped,
      dictAttempt,
      dictLocalWrong,
      dictIndex,
      assessedIndex,
      familiarityIndex,
    });
  }, [index, phase, chosen, typed, usedHint, result, summary, earned, sessionStreak, dictTyped, dictAttempt, dictLocalWrong, dictIndex, assessedIndex, familiarityIndex]);

  const q = session.questions[index];
  const total = session.total;
  // 错题复习：纯练习模式，结果不计入统计（服务端也不更新 SRS / 发奖）
  const practiceOnly = session.kind === "wrong" || session.kind === "wrong_dictation";

  // 换题时重置听写尝试状态（渲染期调整，避免 effect 里 setState）
  if (dictIndex !== index) {
    setDictIndex(index);
    setDictTyped("");
    setDictAttempt(1);
    setDictLocalWrong(false);
  }

  useEffect(() => {
    startRef.current = Date.now();
    if (q?.mode === "spelling") setTimeout(() => inputRef.current?.focus(), 50);
    // 每道题出现时自动朗读一遍目标单词（含中译英/拼写/语境等题干不显示英文的题型）。
    // 稍作延迟等待切题动画与音频初始化；换题时才触发，重试同一题不会重复念。
    if (q?.speakWord) {
      const t = setTimeout(() => speak(q.speakWord ?? ""), 250);
      return () => clearTimeout(t);
    }
  }, [index, q?.mode, q?.speakWord]);

  const submit = useCallback(
    (answer: string) => {
      if (phase !== "answering" || pending || !q) return;
      const responseMs = Date.now() - startRef.current;
      setChosen(answer);
      startTransition(async () => {
        const res = await answerAction({ sessionId: session.id, index: q.index, answer, responseMs, usedHint });
        if (!res.ok) {
          setChosen(null);
          return toast({ kind: "error", title: res.error });
        }
        const r = res.data;
        setResult(r);
        setPhase("feedback");
        setSessionStreak(r.sessionStreak);
        if (!r.alreadyAnswered) {
          setEarned((e) => ({ coins: e.coins + r.reward.coins + r.reward.streakBonus, xp: e.xp + r.reward.xp, correct: e.correct + (r.correct ? 1 : 0), answered: e.answered + 1 }));
        }
        if (r.correct || r.retryCorrect) speak(r.word.word);
        if (r.leveledUp) toast({ kind: "success", title: `升级啦！现在是 Lv.${r.player.level}`, description: "去岛屿看看有什么新建筑解锁了" });
      });
    },
    [phase, pending, q, session.id, usedHint, toast],
  );

  /**
   * 结算锁：finishSessionAction 在一次会话里只发一次。
   * 「查看成绩」/Enter（经 next）与退出确认框（onConfirm: finish）都能触发结算，
   * 且结算请求在途时 phase 仍停在 feedback，没有这把锁就会在 1-2 秒窗口内重复结算 (#15)。
   * 结算失败时释放，允许用户重试；成功后 phase 切到 summary，锁无需再释放。
   */
  const finishLockRef = useRef(false);
  const nextLockRef = useRef(false);
  const finish = useCallback(() => {
    if (finishLockRef.current) return;
    finishLockRef.current = true;
    startTransition(async () => {
      const res = await finishSessionAction(session.id);
      if (!res.ok) {
        finishLockRef.current = false;
        nextLockRef.current = false;
        return toast({ kind: "error", title: res.error });
      }
      setSummary(res.data);
      setPhase("summary");
    });
  }, [session.id, toast]);

  const next = useCallback(() => {
    if (phase !== "feedback" || nextLockRef.current) return;
    nextLockRef.current = true;
    // 最后一题：结算路径不设 100ms 解锁，nextLock 与 finishLock 一直保持到
    // finishSession 返回；失败时 finish 里释放两把锁，允许重试 (#15)。
    if (index + 1 >= total) return finish();
    // 进入下一题时显式复位答题态（原先只在 effect 里清空答案，phase 一直停在 feedback）
    setChosen(null);
    setTyped("");
    setUsedHint(false);
    setResult(null);
    setPhase("answering");
    setIndex((i) => i + 1);
    setTimeout(() => {
      nextLockRef.current = false;
    }, 100);
  }, [phase, index, total, finish]);

  // 答对（或重复作答）后短暂展示反馈即自动进入下一题，不再手动点「继续」；
  // 纯拼写（听写）例外：拼完后显示完整单词详情，按键或点「继续」再进入下一题；
  // 其他模式答错也保留完整反馈供复习；
  // 主观反馈开启且本题未评价时暂停自动前进，等用户选择（或点「不再提示」）；
  // 熟悉程度（Issue #98）同理：未选完也暂停，“一般”即跳过；
  // 错题练习不计统计，也就不应修改复习计划，隐藏主观反馈
  // 重复提交时 correct 是首次作答的存储值；听写重试拼对另由 retryCorrect 标明。
  // 展示层把两者合并为“本次作答是否拼对”，避免重试拼对后没有正确反馈。
  const displayCorrect = result != null && (result.correct || result.retryCorrect === true);
  const showAssess = !assessOff && !practiceOnly && result != null && !result.alreadyAnswered && assessedIndex !== index && phase === "feedback";
  // 熟悉程度（Issue #98）：与自评行并列出现；答对自动前进时同样等用户选完（点“一般”
  // 即跳过——留在队列不改计划），答错 / 听写反馈本就停住等用户点“继续”，时间充裕
  const showFamiliarity = !famOff && !practiceOnly && result != null && !result.alreadyAnswered && familiarityIndex !== index && phase === "feedback";
  useEffect(() => {
    if (phase !== "feedback" || !result || q?.mode === "dictation") return;
    if (!result.correct && !result.alreadyAnswered) return;
    if (showAssess || showFamiliarity) return;
    const t = setTimeout(next, 1100);
    return () => clearTimeout(t);
  }, [phase, result, next, q?.mode, showAssess, showFamiliarity]);

  // 纯拼写：提交当前输入。第 1 遍交给服务端判定并记入 SRS；之后的尝试先在
  // 本地比对，只有拼对才提交（服务端判重不重复发奖，但会按实际作答返回 correct）
  const checkDictation = useCallback(() => {
    if (phase !== "answering" || pending || !q || q.mode !== "dictation" || dictLocalWrong) return;
    const answer = dictTyped.trim();
    if (!answer) return;
    if (dictAttempt === 1) return submit(answer);
    if (answer.toLowerCase() === (q.word ?? "").toLowerCase()) return submit(answer);
    setDictLocalWrong(true);
  }, [phase, pending, q, dictTyped, dictAttempt, dictLocalWrong, submit]);

  // 纯拼写：判错后留在当前单词，进入下一遍（盲拼/阴影跟拼交替）
  const retryDictation = useCallback(() => {
    setDictLocalWrong(false);
    setDictTyped("");
    setDictAttempt((a) => a + 1);
    setResult(null);
    setChosen(null);
    setUsedHint(false);
    setPhase("answering");
    startRef.current = Date.now();
  }, []);

  const exit = () => {
    if (earned.answered === 0) return onExit();
    confirm.confirm({
      title: "提前结束学习？",
      description: "已答题目的奖励会保留，但不会获得完成奖励。",
      confirmLabel: "结束",
      variant: "primary",
      onConfirm: finish,
    });
  };

  // keyboard shortcuts
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (phase === "feedback" && (e.key === "Enter" || e.key === " ")) {
        e.preventDefault();
        // 纯拼写判错后 Enter 是「再来一遍」，拼对后才是下一题
        if (q?.mode === "dictation" && result && !displayCorrect) retryDictation();
        else next();
        return;
      }
      if (phase === "answering" && q?.mode === "dictation" && e.key === "Enter") {
        e.preventDefault();
        if (dictLocalWrong) retryDictation();
        else checkDictation();
        return;
      }
      if (phase === "answering" && q?.options && /^[1-4]$/.test(e.key)) {
        const opt = q.options[Number(e.key) - 1];
        if (opt) submit(opt);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [phase, q, next, submit, result, displayCorrect, dictLocalWrong, checkDictation, retryDictation]);

  const hintText = useMemo(() => {
    if (!q || q.mode !== "spelling" || !usedHint) return null;
    return `${q.firstLetter ?? ""}${"_ ".repeat(Math.max(0, (q.length ?? 1) - 1))}`.trim();
  }, [q, usedHint]);

  // 打卡分享卡（Issue #139）：进入结算页时取一次今日统计（与统计页同源，
  // 不是本节课的数字）；失败时静默——分享按钮不出现，不阻塞结算页。
  // 断点恢复直接进结算页时同样触发（phase 初始即 summary）。
  const shareCardLoadedRef = useRef(false);
  useEffect(() => {
    if (phase !== "summary" || !summary || shareCardLoadedRef.current) return;
    shareCardLoadedRef.current = true;
    (async () => {
      try {
        const res = await getTodayShareCardDataAction();
        if (res?.ok) setShareCardData(res.data);
      } catch {
        // 分享数据取不到时不打扰用户，只是不显示分享按钮
      }
    })();
  }, [phase, summary]);

  // ---------- Summary ----------
  if (phase === "summary" && summary) {
    const pct = Math.round(summary.accuracy * 100);
    return (
      <div className="mx-auto max-w-2xl space-y-4 animate-fade-up">
        <Card className="overflow-hidden">
          <div className="bg-gradient-to-br from-ocean-500 to-leaf-400 p-6 text-center text-white">
            <div className="mx-auto inline-flex">
              <Ring value={summary.correct} max={Math.max(1, summary.answered)} size={120} stroke={11} color="#fff">
                <div className="leading-none">
                  <div className="text-3xl font-bold">{pct}%</div>
                  <div className="mt-1 text-[11px] text-white/80">正确率</div>
                </div>
              </Ring>
            </div>
            <h2 className="mt-4 text-2xl font-bold">{summary.completed ? (pct === 100 ? "完美！全部答对 🎉" : pct >= 80 ? "太棒了，继续保持！" : "完成啦，再接再厉！") : "本组学习已结束"}</h2>
            <p className="mt-1 text-sm text-white/80">
              {session.deckName} · 答对 {summary.correct}/{summary.answered} 题
            </p>
          </div>
          <div className="grid grid-cols-2 divide-x divide-slate-100 border-b border-slate-100">
            <div className="p-4 text-center">
              <div className="inline-flex items-center gap-1.5 text-2xl font-bold">
                <CoinIcon className="h-6 w-6" /> +{summary.coinsEarned}
              </div>
              <div className="text-xs text-slate-400">获得金币</div>
            </div>
            <div className="p-4 text-center">
              <div className="inline-flex items-center gap-1.5 text-2xl font-bold">
                <Zap className="h-6 w-6 text-ocean-500" /> +{summary.xpEarned}
              </div>
              <div className="text-xs text-slate-400">获得经验</div>
            </div>
          </div>
          <div className="space-y-3 p-5">
            {practiceOnly && (
              <div className="rounded-2xl bg-coral-50 p-3 text-sm text-coral-600">
                本次为错题练习：答题结果不计入统计，也没有改变单词的熟练度与复习计划。
              </div>
            )}
            {summary.bonusReasons.length > 0 && (
              <div className="rounded-2xl bg-sun-100/60 p-3 text-sm">
                <div className="mb-1 flex items-center gap-1.5 font-semibold text-sun-600">
                  <Sparkles className="h-4 w-4" /> 完成奖励
                </div>
                <ul className="space-y-0.5 text-slate-600">
                  {summary.bonusReasons.map((r) => (
                    <li key={r}>· {r}</li>
                  ))}
                </ul>
              </div>
            )}
            {summary.leveledUp && (
              <div className="flex items-center gap-3 rounded-2xl bg-ocean-50 p-3 text-sm animate-pop">
                <span className="grid h-10 w-10 place-items-center rounded-full bg-ocean-500 text-base font-bold text-white">{summary.player.level}</span>
                <div>
                  <div className="font-semibold text-ocean-700">升级到 Lv.{summary.player.level}！</div>
                  <div className="text-xs text-ocean-600/80">去岛屿看看解锁了哪些新建筑</div>
                </div>
              </div>
            )}
            {summary.newAchievements.map((a) => (
              <div key={a.key} className="flex items-center gap-3 rounded-2xl bg-sun-100 p-3 text-sm animate-pop">
                <span className="grid h-10 w-10 place-items-center rounded-full bg-sun-400 text-white">
                  <Trophy className="h-5 w-5" />
                </span>
                <div>
                  <div className="font-semibold">解锁成就「{a.title}」</div>
                  <div className="text-xs text-slate-500">
                    {a.description} · +{a.reward.coins} 金币 +{a.reward.xp} XP
                  </div>
                </div>
              </div>
            ))}
            {summary.claimableTasks.length > 0 && (
              <Link href="/" className="flex items-center gap-3 rounded-2xl border border-leaf-200 bg-leaf-50 p-3 text-sm transition hover:bg-leaf-100">
                <CalendarCheck className="h-5 w-5 text-leaf-600" />
                <div className="flex-1">
                  <div className="font-semibold text-leaf-700">{summary.claimableTasks.length} 个每日任务可以领取奖励</div>
                  <div className="text-xs text-leaf-600/80">{summary.claimableTasks.map((t) => t.title).join("、")}</div>
                </div>
                <ArrowRight className="h-4 w-4 text-leaf-600" />
              </Link>
            )}
            {summary.wrongWords.length > 0 && (
              <div>
                <div className="mb-2 text-sm font-semibold text-slate-600">需要加强的单词（10 分钟后会再次出现）</div>
                <div className="flex flex-wrap gap-2">
                  {summary.wrongWords.map((w) => (
                    <span key={w.id} className="inline-flex items-center gap-1.5 rounded-xl bg-coral-100/70 px-3 py-1.5 text-sm">
                      <span className="font-semibold">{w.word}</span>
                      <span className="text-slate-500">{formatMeaningInline(w.meaning)}</span>
                      <SpeakButton text={w.word} size="sm" className="h-6 w-6 bg-white" />
                    </span>
                  ))}
                </div>
              </div>
            )}
          </div>
        </Card>
        <div className="grid gap-2 sm:grid-cols-3">
          <Button size="lg" icon={<RotateCcw className="h-5 w-5" />} onClick={onRestart}>
            再来一组
          </Button>
          <Link href="/island" className="inline-flex min-h-[52px] items-center justify-center gap-2 rounded-2xl bg-leaf-500 px-6 text-base font-medium text-white transition hover:bg-leaf-600">
            <TreePalm className="h-5 w-5" /> 去建设岛屿
          </Link>
          <Link href="/" className="inline-flex min-h-[52px] items-center justify-center gap-2 rounded-2xl border border-slate-200 bg-white px-6 text-base font-medium transition hover:bg-slate-50">
            <House className="h-5 w-5" /> 返回首页
          </Link>
        </div>
        {shareCardData && (
          <div className="flex justify-center">
            <ShareCheckinCardButton data={shareCardData} size="md" />
          </div>
        )}
      </div>
    );
  }

  if (!q) return null;
  const modeMeta = MODE_META[q.mode];
  const correctAnswer = result?.correctAnswer;
  const dictWrong = q.mode === "dictation" && phase === "feedback" && Boolean(result) && !result!.correct;
  const dictStage: "blind" | "shadow" | "checked" | "correct" = q.mode === "dictation"
    ? phase === "feedback"
      ? dictWrong ? "checked" : "correct"
      : dictLocalWrong ? "checked" : dictAttempt % 2 === 0 ? "shadow" : "blind"
    : "blind";

  return (
    <div className="mx-auto max-w-2xl">
      {/* Top bar */}
      <div className="flex items-center gap-3">
        <button onClick={exit} aria-label="退出" className="grid h-10 w-10 shrink-0 place-items-center rounded-full bg-white text-slate-500 shadow-soft hover:bg-slate-50">
          <X className="h-5 w-5" />
        </button>
        <div className="flex-1">
          <ProgressBar value={Math.min(total, index + 1)} max={total} height="h-3" barClassName="bg-leaf-500" />
        </div>
        <div className="flex shrink-0 items-center gap-2 text-sm">
          <span className={cn("inline-flex items-center gap-1 rounded-full px-2.5 py-1 font-semibold", sessionStreak >= 3 ? "bg-coral-100 text-coral-600" : "bg-white text-slate-500 shadow-soft")}>
            <Flame className="h-4 w-4" /> {sessionStreak}
          </span>
          <span className="inline-flex items-center gap-1 rounded-full bg-white px-2.5 py-1 font-semibold shadow-soft">
            <CoinIcon className="h-4 w-4" /> {earned.coins}
          </span>
        </div>
      </div>

      <div className="mt-3 flex items-center justify-between text-xs text-slate-400">
        <span>
          {index + 1} / {total} · {session.deckName}
        </span>
        <span className="inline-flex items-center gap-1.5">
          {q.isNew && <Pill tone="sun">新词</Pill>}
          {practiceOnly && <Pill tone="coral">错题练习 · 不计统计</Pill>}
          <FamiliarityTag proficiency={q.proficiency ?? 0} showValue />
          <Pill tone="ocean">{modeMeta.label}</Pill>
        </span>
      </div>

      {/* Question */}
      <Card key={index} className="mt-3 p-6 md:p-8 animate-fade-up">
        <Prompt q={q} />

        {q.mode === "dictation" ? (
          <DictationView
            key={dictAttempt}
            target={q.word ?? ""}
            typed={dictTyped}
            onType={setDictTyped}
            attempt={dictAttempt}
            stage={dictStage}
            locked={phase !== "answering" || pending}
            pending={pending}
            meaning={q.meaning}
            phonetic={q.phonetic}
            onRetry={retryDictation}
            onCheck={checkDictation}
          />
        ) : q.options ? (
          <div className="mt-6 grid gap-2.5 sm:grid-cols-2">
            {q.options.map((opt, i) => {
              const isChosen = chosen === opt;
              const isCorrect = phase === "feedback" && correctAnswer === opt;
              const isWrong = phase === "feedback" && isChosen && !result?.correct;
              return (
                <button
                  key={opt}
                  type="button"
                  disabled={phase !== "answering" || pending}
                  onClick={() => submit(opt)}
                  className={cn(
                    "flex min-h-[58px] items-center gap-3 rounded-2xl border-2 px-4 py-3 text-left text-base font-medium transition-all",
                    phase === "answering" && "border-slate-200 bg-white hover:border-ocean-300 hover:bg-ocean-50 active:scale-[0.99]",
                    isCorrect && "border-leaf-500 bg-leaf-50 text-leaf-700",
                    isWrong && "border-coral-500 bg-coral-100/60 text-coral-600 animate-shake",
                    phase === "feedback" && !isCorrect && !isWrong && "border-slate-100 bg-slate-50 text-slate-400",
                    pending && isChosen && "border-ocean-400",
                  )}
                >
                  <span className={cn("grid h-7 w-7 shrink-0 place-items-center rounded-lg text-xs font-bold", isCorrect ? "bg-leaf-500 text-white" : isWrong ? "bg-coral-500 text-white" : "bg-slate-100 text-slate-500")}>{isCorrect ? <Check className="h-4 w-4" /> : isWrong ? <X className="h-4 w-4" /> : i + 1}</span>
                  <span className="flex-1">{q.mode === "en2zh" || q.mode === "listen" ? formatMeaningInline(opt) : opt}</span>
                </button>
              );
            })}
          </div>
        ) : (
          <form
            className="mt-6"
            onSubmit={(e) => {
              e.preventDefault();
              if (typed.trim()) submit(typed);
            }}
          >
            <div className="relative">
              <input
                ref={inputRef}
                value={typed}
                onChange={(e) => setTyped(e.target.value)}
                disabled={phase !== "answering" || pending}
                autoComplete="off"
                autoCorrect="off"
                autoCapitalize="off"
                spellCheck={false}
                placeholder={hintText ?? "输入英文单词"}
                className={cn(
                  "h-14 w-full rounded-2xl border-2 bg-white px-4 text-center text-xl font-semibold tracking-wide outline-none transition placeholder:font-mono placeholder:text-slate-300",
                  phase === "answering" && "border-slate-200 focus:border-ocean-400",
                  phase === "feedback" && result?.correct && "border-leaf-500 bg-leaf-50 text-leaf-700",
                  phase === "feedback" && !result?.correct && "border-coral-500 bg-coral-100/60 text-coral-600 animate-shake",
                )}
              />
            </div>
            {phase === "answering" && (
              <div className="mt-3 flex items-center justify-between gap-2">
                <button type="button" onClick={() => setUsedHint(true)} disabled={usedHint} className="inline-flex items-center gap-1.5 rounded-xl px-3 py-2 text-sm text-slate-500 hover:bg-slate-100 disabled:opacity-50">
                  <Lightbulb className="h-4 w-4" /> {usedHint ? `提示：${q.length} 个字母` : "看一下首字母（奖励减少）"}
                </button>
                <Button type="submit" loading={pending} disabled={!typed.trim()}>
                  确认
                </Button>
              </div>
            )}
          </form>
        )}
      </Card>

      {/* Feedback：其他模式答对只显示一行简要反馈并自动进入下一题；纯拼写答对显示完整详情卡，
          纯拼写的判错界面由 DictationView 呈现（留在当前单词循环练习） */}
      {phase === "feedback" && result && (result.correct || result.alreadyAnswered) && q.mode !== "dictation" && (
        <div className="mt-3 animate-fade-up">
          <Card className={cn("flex flex-wrap items-center justify-between gap-x-3 gap-y-1 border-2 px-5 py-3", result.correct ? "border-leaf-200 bg-leaf-50/60" : "border-slate-100")}>
            <span className="inline-flex items-center gap-2 text-sm font-semibold text-leaf-700">
              {result.correct ? <Check className="h-5 w-5" /> : <X className="h-5 w-5" />}
              {result.alreadyAnswered ? "这道题已经作答过" : result.quality === 1 ? "答对了（稍有犹豫）" : "回答正确！"}
            </span>
            <span className="flex min-w-0 items-center gap-2 text-sm">
              <span className="truncate font-semibold">{result.word.word}</span>
              <FamiliarityTag proficiency={result.proficiency} />
              <span className="hidden truncate text-slate-500 sm:inline">{formatMeaningInline(result.word.meaning)}</span>
              {!result.alreadyAnswered && (
                <>
                  {result.reward.coins + result.reward.streakBonus > 0 && (
                    <span className="inline-flex items-center gap-1 rounded-full bg-white px-2 py-0.5">
                      <CoinIcon className="h-3.5 w-3.5" /> +{result.reward.coins + result.reward.streakBonus}
                    </span>
                  )}
                  <span className="inline-flex items-center gap-1 rounded-full bg-white px-2 py-0.5">
                    <Zap className="h-3.5 w-3.5" /> +{result.reward.xp}
                  </span>
                  {result.reward.streakBonus > 0 && <span className="rounded-full bg-sun-400 px-2 py-0.5 text-xs text-ink">连击！</span>}
                </>
              )}
            </span>
          </Card>
          {showAssess || showFamiliarity ? (
            <div className="mt-2 space-y-2">
              {showAssess && <SelfAssessRow wordId={result.word.id} onDone={() => setAssessedIndex(index)} onNext={next} />}
              {showFamiliarity && <FamiliarityRow wordId={result.word.id} onDone={() => setFamiliarityIndex(index)} />}
            </div>
          ) : (
            <p className="mt-2 text-center text-xs text-slate-400">正在进入下一题…</p>
          )}
        </div>
      )}
      {phase === "feedback" && result && ((!result.correct && !result.alreadyAnswered && q.mode !== "dictation") || (q.mode === "dictation" && displayCorrect)) && (
        <div className="mt-3 animate-fade-up">
          <Card className={cn("overflow-hidden border-2", displayCorrect ? "border-leaf-200" : "border-coral-100")}>
            <div className={cn("flex items-center justify-between px-5 py-3 text-sm font-semibold", displayCorrect ? "bg-leaf-50 text-leaf-700" : "bg-coral-100/60 text-coral-600")}>
              <span className="inline-flex items-center gap-2">
                {displayCorrect ? <Check className="h-5 w-5" /> : <X className="h-5 w-5" />}
                {displayCorrect ? (result.quality === 1 ? "答对了（稍有犹豫）" : "回答正确！") : "这道题已经作答过"}
              </span>
              {!result.alreadyAnswered && (
                <span className="inline-flex items-center gap-2">
                  {result.reward.coins + result.reward.streakBonus > 0 && (
                    <span className="inline-flex items-center gap-1 rounded-full bg-white/80 px-2 py-0.5">
                      <CoinIcon className="h-3.5 w-3.5" /> +{result.reward.coins + result.reward.streakBonus}
                    </span>
                  )}
                  <span className="inline-flex items-center gap-1 rounded-full bg-white/80 px-2 py-0.5">
                    <Zap className="h-3.5 w-3.5" /> +{result.reward.xp}
                  </span>
                  {result.reward.streakBonus > 0 && <span className="rounded-full bg-sun-400 px-2 py-0.5 text-ink">连击奖励！</span>}
                </span>
              )}
            </div>
            <div className="p-5">
              <div className="flex items-start justify-between gap-3">
                <div>
                  <div className="flex items-center gap-2">
                    <span className="text-2xl font-bold">{result.word.word}</span>
                    <SpeakButton text={result.word.word} size="sm" />
                  </div>
                  <div className="mt-1 flex flex-wrap items-center gap-2 text-sm text-slate-500">
                    {result.word.phonetic && <span className="font-mono">{result.word.phonetic}</span>}
                    {result.word.pos && <Pill tone="slate">{result.word.pos}</Pill>}
                  </div>
                </div>
                <div className="text-right text-xs">
                  <div className="flex items-center justify-end gap-1">
                    <Pill tone={STATUS_TONE[result.statusBefore]}>{STATUS_META[result.statusBefore].label}</Pill>
                    {result.statusAfter !== result.statusBefore && (
                      <>
                        <ArrowRight className="h-3 w-3 text-slate-400" />
                        <Pill tone={STATUS_TONE[result.statusAfter]}>{STATUS_META[result.statusAfter].label}</Pill>
                      </>
                    )}
                  </div>
                  <div className="mt-1 flex items-center justify-end gap-1.5">
                    <FamiliarityTag proficiency={result.proficiency} />
                    <span className="text-slate-400">下次复习 {formatRelativeTime(result.nextReviewAt)}</span>
                  </div>
                </div>
              </div>
              <p className="mt-3 text-base font-medium"><MeaningLines meaning={result.word.meaning} /></p>
              {result.word.example && (
                <div className="mt-3 rounded-2xl bg-slate-50 p-3 text-sm leading-relaxed">
                  <p className="text-slate-700">
                    <HighlightedExample word={result.word.word} example={result.word.example} />
                  </p>
                  {result.word.translation && <p className="mt-1 text-slate-500">{result.word.translation}</p>}
                </div>
              )}
            </div>
          </Card>
          {showAssess && (
            <div className="mt-3">
              <SelfAssessRow wordId={result.word.id} onDone={() => setAssessedIndex(index)} />
            </div>
          )}
          {showFamiliarity && (
            <div className="mt-3">
              <FamiliarityRow wordId={result.word.id} onDone={() => setFamiliarityIndex(index)} />
            </div>
          )}
          <Button size="lg" className="mt-3 w-full" loading={pending} onClick={next} icon={index + 1 >= total ? <Trophy className="h-5 w-5" /> : <ArrowRight className="h-5 w-5" />}>
            {index + 1 >= total ? "查看成绩" : "继续"}
            <span className="ml-1 hidden text-xs font-normal opacity-70 sm:inline">（Enter）</span>
          </Button>
        </div>
      )}
      <ConfirmDialog state={confirm.state} onClose={confirm.close} />
    </div>
  );
}
