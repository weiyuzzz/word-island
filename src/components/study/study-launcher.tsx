"use client";

import { useState, useTransition } from "react";
import Link from "next/link";
import { BookOpen, Brain, Check, Ear, Play, Shuffle, Sparkles, Target } from "lucide-react";
import type { ClientSession, DeckSummary, SessionKind } from "@/lib/types";
import { SESSION_SIZES } from "@/lib/game/economy";
import { MODE_META } from "@/lib/game/srs";
import { cn } from "@/lib/utils";
import { clearStudyResume, initialStudyProgress, isResumable, saveStudyResume, useStudyResumeSnapshot, type StudyProgress } from "@/lib/study-resume";
import { startSessionAction } from "@/server/actions";
import { Button, Card, Pill, useToast } from "../ui";
import { QuizSession } from "./quiz-session";

interface Props {
  decks: DeckSummary[];
  initialDeckId: number | null;
  initialKind: SessionKind;
  totals: { due: number; fresh: number; wrong: number; weakEligible: number };
}

/** 第一步「学什么」：学习范围 */
type Scope = "mixed" | "review" | "new" | "wrong" | "weak";
/** 第二步「怎么练」：题型 */
type Format = "mixed" | "dictation";

const SCOPES: { key: Scope; title: string; desc: string; icon: typeof Shuffle }[] = [
  { key: "mixed", title: "混合练习", desc: "待复习 + 新词，智能搭配（推荐）", icon: Shuffle },
  { key: "review", title: "只复习", desc: "巩固到期的单词", icon: Brain },
  { key: "new", title: "只学新词", desc: "认识新的单词", icon: Sparkles },
  { key: "wrong", title: "错题复习", desc: "随机抽高频错词，不计统计", icon: Target },
  { key: "weak", title: "薄弱词复习", desc: "统计页 Top 12，按顺序复习", icon: BookOpen },
];

const FORMATS: { key: Format; title: string; desc: string; icon: typeof Shuffle }[] = [
  { key: "mixed", title: "混合题型", desc: "按掌握程度自动搭配（推荐）", icon: Shuffle },
  { key: "dictation", title: "全部听写", desc: "听发音，逐字母拼出单词", icon: Ear },
];

/** 范围 × 题型 → SessionKind（与服务端 study.ts 的选词 / 强制题型分支一一对应） */
function kindFrom(scope: Scope, format: Format): SessionKind {
  if (scope === "wrong") return format === "dictation" ? "wrong_dictation" : "wrong";
  if (scope === "review") return format === "dictation" ? "review_dictation" : "review";
  if (scope === "new") return format === "dictation" ? "new_dictation" : "new";
  if (scope === "weak") return format === "dictation" ? "weak_dictation" : "weak";
  return format === "dictation" ? "dictation" : "mixed";
}

/** 入口 kind（含 ?kind= 传入的旧值已在 page.tsx 归一化）拆回范围 + 题型 */
function scopeFormatFrom(kind: SessionKind): { scope: Scope; format: Format } {
  switch (kind) {
    case "review":
      return { scope: "review", format: "mixed" };
    case "review_dictation":
      return { scope: "review", format: "dictation" };
    case "new":
      return { scope: "new", format: "mixed" };
    case "new_dictation":
      return { scope: "new", format: "dictation" };
    case "wrong":
      return { scope: "wrong", format: "mixed" };
    case "wrong_dictation":
      return { scope: "wrong", format: "dictation" };
    case "weak":
      return { scope: "weak", format: "mixed" };
    case "weak_dictation":
      return { scope: "weak", format: "dictation" };
    case "dictation":
      return { scope: "mixed", format: "dictation" };
    default:
      return { scope: "mixed", format: "mixed" };
  }
}

export function StudyLauncher({ decks, initialDeckId, initialKind, totals }: Props) {
  const toast = useToast();
  const [deckId, setDeckId] = useState<number | null>(initialDeckId);
  // 两步选：先定范围（学什么），再定题型（怎么练）；kind 由两者组合推导
  const [scope, setScope] = useState<Scope>(() => scopeFormatFrom(initialKind).scope);
  const [format, setFormat] = useState<Format>(() => scopeFormatFrom(initialKind).format);
  const kind = kindFrom(scope, format);
  const [size, setSize] = useState<number>(10);
  const [customSize, setCustomSize] = useState<string>("");
  const [sessionState, setSessionState] = useState<ClientSession | null>(null);
  const [progressState, setProgressState] = useState<StudyProgress | null>(null);
  const [pending, startTransition] = useTransition();

  // 订阅式读取断点快照：SSR 与首帧均为 null，客户端挂载后自动拿到真实值（无 hydration 冲突）
  const resumeSnapshot = useStudyResumeSnapshot();
  const resumable = isResumable(resumeSnapshot) ? resumeSnapshot : null;

  // 当前会话：优先本次新开的；否则用断点恢复的
  const session = sessionState ?? resumable?.session ?? null;
  // 传给 QuizSession 的初始进度：优先本次上报的；否则用断点快照的
  const progress: StudyProgress = progressState ?? resumable?.progress ?? initialStudyProgress();

  // 答题进行中持续写入快照，供切页后恢复；进入结算阶段则清除（学习已完成）
  const handleProgress = (next: StudyProgress) => {
    setProgressState(next);
    if (!session) return;
    if (next.phase === "summary") clearStudyResume();
    else saveStudyResume({ session, progress: next, savedAt: Date.now() });
  };

  const currentDeck = decks.find((d) => d.id === deckId) ?? null;
  const due = currentDeck ? currentDeck.due : totals.due;
  const fresh = currentDeck ? currentDeck.total - currentDeck.learned : totals.fresh;
  const wrongCount = currentDeck ? currentDeck.wrong : totals.wrong;
  // 薄弱词是全词库 Top 12（服务端建 weak 会话时忽略 deckId），计数始终取全库 totals
  const weakEligible = totals.weakEligible;
  const totalWords = decks.reduce((n, d) => n + d.total, 0);

  const start = () => {
    startTransition(async () => {
      const res = await startSessionAction({ deckId, kind, size });
      if (!res.ok) return toast({ kind: "error", title: res.error });
      clearStudyResume();
      setProgressState(initialStudyProgress());
      setSessionState(res.data);
      window.scrollTo({ top: 0 });
    });
  };

  if (session) {
    const exitStudy = () => {
      clearStudyResume();
      setSessionState(null);
      setProgressState(null);
    };
    return (
      <QuizSession
        key={session.id}
        session={session}
        initialProgress={progress}
        onProgress={handleProgress}
        onExit={exitStudy}
        onRestart={() => {
          clearStudyResume();
          setSessionState(null);
          setProgressState(null);
          start();
        }}
      />
    );
  }

  if (totalWords === 0) {
    return (
      <Card className="p-10 text-center">
        <BookOpen className="mx-auto h-10 w-10 text-ocean-400" />
        <h2 className="mt-3 text-lg font-semibold">词库里还没有单词</h2>
        <p className="mt-1 text-sm text-slate-500">先去词库导入一些单词，再回来学习吧。</p>
        <Link href="/vocab" className="mt-4 inline-flex h-11 items-center rounded-2xl bg-ocean-500 px-5 text-sm font-medium text-white">
          前往词库
        </Link>
      </Card>
    );
  }

  return (
    <div className="mx-auto max-w-5xl space-y-5">
      <div>
        <h1 className="text-xl font-bold tracking-tight md:text-2xl">开始学习</h1>
        <p className="mt-1 text-sm text-slate-500">
          当前 <span className="font-semibold text-coral-500">{totals.due}</span> 个单词待复习 · <span className="font-semibold text-ocean-600">{totals.fresh}</span> 个新词可学
        </p>
      </div>

      <div className="grid gap-5 lg:grid-cols-2">
        <section>
          <div className="mb-2 text-sm font-semibold text-slate-600">第一步 · 学什么</div>
          <div className="grid grid-cols-1 gap-2">
            {SCOPES.map((s) => {
              const active = scope === s.key;
              const disabled = (s.key === "review" && due === 0) || (s.key === "new" && fresh === 0) || (s.key === "wrong" && wrongCount === 0) || (s.key === "weak" && weakEligible === 0);
              return (
                <button key={s.key} type="button" disabled={disabled} aria-pressed={active} onClick={() => setScope(s.key)} className={cn("rounded-2xl border-2 p-4 text-left transition disabled:opacity-50", active ? (s.key === "wrong" ? "border-coral-400 bg-coral-50" : "border-ocean-500 bg-ocean-50") : "border-slate-200 bg-white hover:border-ocean-200")}>
                  <div className="flex items-center justify-between">
                    <s.icon className={cn("h-5 w-5", active ? (s.key === "wrong" ? "text-coral-500" : "text-ocean-600") : "text-slate-400")} />
                    <span className="flex items-center gap-2">
                      {s.key === "mixed" ? (
                        <span className="flex gap-1">
                          <Pill tone={active ? "ocean" : "slate"}>{due} 复习</Pill>
                          <Pill tone={active ? "ocean" : "slate"}>{fresh} 新词</Pill>
                        </span>
                      ) : s.key === "review" ? (
                        <Pill tone={active ? "ocean" : "slate"}>{due}</Pill>
                      ) : s.key === "new" ? (
                        <Pill tone={active ? "ocean" : "slate"}>{fresh}</Pill>
                      ) : s.key === "weak" ? (
                        <Pill tone={active ? "ocean" : "slate"}>{weakEligible} 个 · 计入统计</Pill>
                      ) : (
                        <Pill tone="coral">{wrongCount} 错题 · 不计统计</Pill>
                      )}
                      <span aria-hidden="true" className={cn("grid h-5 w-5 shrink-0 place-items-center rounded-full text-white transition-opacity", s.key === "wrong" ? "bg-coral-500" : "bg-ocean-500", active ? "opacity-100" : "opacity-0")}>
                        <Check className="h-3 w-3" />
                      </span>
                    </span>
                  </div>
                  <div className="mt-2 text-sm font-semibold">{s.title}</div>
                  <div className="text-xs text-slate-500">{s.desc}</div>
                </button>
              );
            })}
          </div>
        </section>

        <section>
          <div className="mb-2 text-sm font-semibold text-slate-600">第二步 · 怎么练</div>
          <div className="grid grid-cols-1 gap-2">
            {FORMATS.map((f) => {
              const active = format === f.key;
              return (
                <button key={f.key} type="button" aria-pressed={active} onClick={() => setFormat(f.key)} className={cn("relative rounded-2xl border-2 p-4 text-left transition", active ? "border-ocean-500 bg-ocean-50" : "border-slate-200 bg-white hover:border-ocean-200")}>
                  <div className="flex items-center gap-2">
                    <f.icon className={cn("h-5 w-5", active ? "text-ocean-600" : "text-slate-400")} />
                    <span className="text-sm font-semibold">{f.title}</span>
                    {f.key === "mixed" && <Pill tone="ocean">推荐</Pill>}
                  </div>
                  <div className="mt-1.5 text-xs text-slate-500">{f.desc}</div>
                  {active && (
                    <span className="absolute right-3 top-3 grid h-5 w-5 place-items-center rounded-full bg-ocean-500 text-white">
                      <Check className="h-3 w-3" />
                    </span>
                  )}
                </button>
              );
            })}
          </div>
          {scope === "wrong" && (
            <p className="mt-2 inline-flex items-center rounded-2xl bg-coral-50 px-3 py-2 text-xs text-coral-500">错题练习的结果不计入统计，也不会改变复习计划</p>
          )}
        </section>
      </div>

      {/* Issue #170：薄弱词复习固定为全词库 Top 12，服务端忽略 deckId/size——
          选 weak 时不展示词库选择，避免承诺一个不会生效的选择 */}
      {scope !== "weak" && (
        <section>
          <div className="mb-2 text-sm font-semibold text-slate-600">选择词库</div>
          <div className="flex flex-wrap gap-2">
            <button type="button" aria-pressed={deckId === null} onClick={() => setDeckId(null)} className={cn("rounded-2xl border px-3.5 py-2 text-sm font-medium transition", deckId === null ? "border-ocean-500 bg-ocean-500 text-white" : "border-slate-200 bg-white hover:border-ocean-300")}>
              全部词库
            </button>
            {decks
              .filter((d) => d.total > 0)
              .map((d) => {
                const active = deckId === d.id;
                return (
                  <button key={d.id} type="button" aria-pressed={active} onClick={() => setDeckId(d.id)} className={cn("inline-flex items-center gap-2 rounded-2xl border px-3.5 py-2 text-sm font-medium transition", active ? "border-ocean-500 bg-ocean-500 text-white" : "border-slate-200 bg-white hover:border-ocean-300")}>
                    {d.name}
                    <span className={cn("text-xs", active ? "text-white/80" : "text-slate-400")}>
                      {d.learned}/{d.total}
                    </span>
                    {d.due > 0 && <span className={cn("rounded-full px-1.5 text-[10px] font-bold", active ? "bg-white/20" : "bg-coral-100 text-coral-600")}>{d.due}</span>}
                  </button>
                );
              })}
          </div>
        </section>
      )}

      <section className="flex flex-wrap items-center gap-4">
        {scope === "weak" ? (
          <p className="inline-flex items-center rounded-2xl bg-ocean-50 px-3 py-2 text-xs text-ocean-600">
            薄弱词复习：全词库 Top 12，本次 {weakEligible} 个，不按词库 / 题数选择
          </p>
        ) : (
          <div>
            <div className="mb-2 text-sm font-semibold text-slate-600">每组题数</div>
            <div className="inline-flex flex-wrap items-center gap-1 rounded-2xl bg-white p-1 shadow-soft">
              {SESSION_SIZES.map((s) => (
                <button key={s} type="button" aria-pressed={size === s} onClick={() => { setSize(s); setCustomSize(""); }} className={cn("h-9 rounded-xl px-4 text-sm font-medium transition", size === s ? "bg-ocean-500 text-white" : "text-slate-500 hover:bg-slate-100")}>
                  {s}
                </button>
              ))}
              <input
                value={customSize}
                onChange={(e) => {
                  const v = e.target.value.replace(/\D/g, "").slice(0, 3);
                  setCustomSize(v);
                  const n = Number(v);
                  if (n >= 5 && n <= 200) setSize(n);
                }}
                placeholder="自定义"
                inputMode="numeric"
                className={cn(
                  "h-9 w-20 rounded-xl border px-2 text-center text-sm font-medium outline-none transition",
                  customSize && size === Number(customSize) ? "border-ocean-500 bg-ocean-50 text-ocean-600" : "border-slate-200",
                )}
              />
            </div>
            {customSize && (Number(customSize) < 5 || Number(customSize) > 200) && (
              <p className="mt-1.5 text-xs text-coral-500">自定义题数需在 5-200 之间</p>
            )}
          </div>
        )}
        <div className="ml-auto">
          {/* Issue #170：weak 选中的深链（?kind=weak）可能让 0 薄弱词时仍落在 weak
              上——开始按钮同样禁用，不再只靠服务端友好报错 toast；总数只在加载时
              取一次，跨标签页漂移仍以服务端 toast 兜底 */}
          <Button size="lg" icon={<Play className="h-5 w-5" />} loading={pending} disabled={scope === "weak" && weakEligible === 0} onClick={start} className="w-full sm:w-auto">
            开始学习
          </Button>
        </div>
      </section>

      <Card className="p-5">
        <div className="text-sm font-semibold">题型说明</div>
        <div className="mt-3 grid gap-2 sm:grid-cols-2">
          {(Object.keys(MODE_META) as (keyof typeof MODE_META)[]).map((m) => (
            <div key={m} className="flex items-start gap-3 rounded-2xl bg-slate-50 p-3">
              <Pill tone="ocean" className="mt-0.5 shrink-0">
                {MODE_META[m].short}
              </Pill>
              <div>
                <div className="text-sm font-medium">{MODE_META[m].label}</div>
                <div className="text-xs text-slate-500">{MODE_META[m].description}</div>
              </div>
            </div>
          ))}
        </div>
        <p className="mt-3 text-xs leading-relaxed text-slate-400">题型会根据每个单词的掌握程度自动安排：新词先从英译中开始，越熟悉越偏向中译英、语境与拼写。答对得金币与经验，连续答对 5 题有额外奖励；答题太慢或使用提示会降低收益。</p>
      </Card>
    </div>
  );
}
