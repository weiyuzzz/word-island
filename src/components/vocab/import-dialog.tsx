"use client";

import { useCallback, useEffect, useMemo, useRef, useState, useTransition } from "react";
import { AlertTriangle, ArrowLeft, ArrowRight, CheckCircle2, FileUp, Upload } from "lucide-react";
import type { DeckSummary, ImportResult, MatchedWord, PasteMatchResult } from "@/lib/types";
import { CSV_TEMPLATE, detectFormat, parseImport, type ImportFormat, type WordInput } from "@/lib/vocab/parse";
import { joinMeaning, parseMeaning, type MeaningSegment } from "@/lib/vocab/parse-meaning";
import { PASTE_MAX_WORDS } from "@/lib/vocab/paste";
import { cn } from "@/lib/utils";
import { checkCrossDeckDuplicatesAction, importWordsAction, matchPastedWordsAction } from "@/server/actions";
import { Button, Modal, useToast } from "../ui";

interface Props {
  open: boolean;
  onClose: () => void;
  decks: DeckSummary[];
  defaultDeckId: number | null;
  onDone: (result: ImportResult) => void;
  /** 只加一个词时回到词库页的手动添加表单 */
  onManualAdd?: () => void;
}

const SOURCE_LABEL: Record<MatchedWord["source"], string> = {
  builtin: "内置词表",
  ecdict: "ECDICT",
};

interface PendingRow {
  word: string;
  meaning: string;
  example: string;
}

/**
 * 已匹配行：释义以 `MeaningSegment[]` 直接存在 state 里（Issue #112 must-fix）。
 * 逐行改词性/意思只改这份 state，`joinMeaning` 只在确认导入时调用一次。
 * 绝不能每按键拼回 `meaning` 字符串再 `parseMeaning` 重解析——中间态
 * （如词性只敲了 `v` 还没敲 `.`、某段意思被清空）无法原样重解析，
 * 词性框会消失、空段整行会丢失。`meaning` 字段只保留服务端原始值
 * （类型兼容），渲染与确认导入一律以 `segments` 为准，不读它。
 */
interface MatchedRow extends MatchedWord {
  segments: MeaningSegment[];
}

/** 解析结果转可编辑行：空释义补一个空段保底，复核页总有一行可编辑。 */
function toEditableSegments(meaning: string): MeaningSegment[] {
  const segments = parseMeaning(meaning);
  return segments.length > 0 ? segments : [{ pos: null, meaning: "" }];
}

/** 一行是否含至少一段非空中文意思（复核页“可导入”判断：只剩词性标记不算）。 */
function rowHasMeaning(row: MatchedRow): boolean {
  return row.segments.some((s) => s.meaning.trim() !== "");
}

const inputCls = "h-9 w-full rounded-xl border border-slate-200 px-2.5 text-sm outline-none focus:border-ocean-400";

/** 词性小框：内容包裹（size 按字数定宽）、不换行、不被挤压（Issue #112）；min-w 兜底，词性被清空重打时框不塌掉。不含 w-full。 */
const posInputCls = "h-9 min-w-10 shrink-0 whitespace-nowrap rounded-xl border border-slate-200 bg-slate-50 px-2 text-center text-sm outline-none focus:border-ocean-400";

export function ImportDialog({ open, onClose, decks, defaultDeckId, onDone, onManualAdd }: Props) {
  const toast = useToast();
  const customDecks = decks.filter((d) => d.kind === "custom");
  const [target, setTarget] = useState<string>(defaultDeckId && customDecks.some((d) => d.id === defaultDeckId) ? String(defaultDeckId) : "new");
  const [newName, setNewName] = useState("");
  const [text, setText] = useState("");
  const [format, setFormat] = useState<ImportFormat>("csv");
  const [fileName, setFileName] = useState<string | null>(null);
  const [result, setResult] = useState<ImportResult | null>(null);
  const [pending, startTransition] = useTransition();
  const fileRef = useRef<HTMLInputElement>(null);

  // ---- 批量粘贴自动匹配（Issue #97） ----
  const [step, setStep] = useState<"input" | "review">("input");
  const [pasteText, setPasteText] = useState("");
  const [match, setMatch] = useState<PasteMatchResult | null>(null);
  const [matchedRows, setMatchedRows] = useState<MatchedRow[]>([]);
  const [pendingRows, setPendingRows] = useState<PendingRow[]>([]);
  const pasteLines = useMemo(() => pasteText.split(/\r\n|\r|\n/).filter((l) => l.trim() !== "").length, [pasteText]);

  const preview = useMemo(() => (text.trim() ? parseImport(text, format) : null), [text, format]);
  const previewWords = useMemo(() => preview?.items.map((it) => it.word) ?? [], [preview]);
  const excludeDeckId = target === "new" ? null : Number(target);
  const [crossDup, setCrossDup] = useState<{ count: number; names: string[] } | null>(null);

  // 导入前预览：当前文本里的单词是否已在其他词库出现（排除导入目标词库）
  const checkCross = useCallback(async () => {
    if (previewWords.length === 0) {
      setCrossDup(null);
      return;
    }
    const res = await checkCrossDeckDuplicatesAction(previewWords, excludeDeckId);
    if (!res.ok) return;
    const names = [...new Set(res.data.map((d) => d.deckName))];
    setCrossDup({ count: res.data.length, names });
  }, [previewWords, excludeDeckId]);

  useEffect(() => {
    // 外部数据（跨词库查重）依赖变化时重新拉取；checkCross 内先同步清空避免展示过期结果
    // eslint-disable-next-line react-hooks/set-state-in-effect
    void checkCross();
  }, [checkCross]);

  const onFile = async (file: File | undefined) => {
    if (!file) return;
    if (file.size > 5 * 1024 * 1024) return toast({ kind: "error", title: "文件过大（限制 5MB）" });
    const content = await file.text();
    setFileName(file.name);
    setFormat(detectFormat(content, file.name));
    setText(content);
    setResult(null);
  };

  const submit = () => {
    if (!preview || preview.items.length === 0) return toast({ kind: "error", title: "没有可导入的有效单词" });
    const deckId = target === "new" ? null : Number(target);
    if (!deckId && !newName.trim()) return toast({ kind: "error", title: "请输入新词库名称" });
    startTransition(async () => {
      const res = await importWordsAction({ deckId, newDeckName: target === "new" ? newName.trim() : null, text, format });
      if (!res.ok) return toast({ kind: "error", title: res.error });
      setResult(res.data);
      onDone(res.data);
      const desc = [res.data.duplicates ? `跳过 ${res.data.duplicates} 个已存在的单词` : "", res.data.crossDeckDuplicates ? `${res.data.crossDeckDuplicates} 个在其他词库中也存在` : ""]
        .filter(Boolean)
        .join("；");
      toast({ kind: "success", title: `成功导入 ${res.data.imported} 个单词`, description: desc || undefined });
    });
  };

  /** 粘贴流程「下一步」：后端校验 + 自动匹配，只预览不写库 */
  const goMatch = () => {
    const deckId = target === "new" ? null : Number(target);
    if (!deckId && !newName.trim()) return toast({ kind: "error", title: "请输入新词库名称" });
    if (!pasteText.trim()) return toast({ kind: "error", title: "请先粘贴单词，每行一个" });
    startTransition(async () => {
      const res = await matchPastedWordsAction({ deckId, text: pasteText });
      if (!res.ok) return toast({ kind: "error", title: res.error });
      const m = res.data;
      if (m.matched.length === 0 && m.unmatched.length === 0) {
        return toast({ kind: "error", title: "没有可匹配的有效单词", description: m.errors[0] ? `第 ${m.errors[0].line} 行：${m.errors[0].reason}` : undefined });
      }
      setMatch(m);
      setMatchedRows(m.matched.map((r) => ({ ...r, segments: toEditableSegments(r.meaning) })));
      setPendingRows(m.unmatched.map((word) => ({ word, meaning: "", example: "" })));
      setStep("review");
    });
  };

  /** 复核页「确认导入」：已匹配 + 已补齐的词拼成 JSON，走 importWords 老写入逻辑。
   * 已匹配行：state 里的各段释义按字面 `\n` 拼回存储格式（`joinMeaning`
   * 只在这里调用一次）；行级 pos 取首段词性，首段无词性（或被清空）时
   * 保留来源 pos（Issue #112）。音标不显示、只随导入写入。 */
  const confirmMatched = () => {
    const readyMatched: WordInput[] = matchedRows
      .filter(rowHasMeaning)
      .map(({ word, phonetic, pos, segments, example, translation, difficulty }) => ({
        word,
        phonetic,
        pos: segments[0]?.pos?.trim() ? segments[0].pos : pos,
        meaning: joinMeaning(segments),
        example,
        translation,
        difficulty,
      }));
    const readyPending: WordInput[] = pendingRows
      .filter((r) => r.meaning.trim())
      .map((r) => ({ word: r.word, phonetic: "", pos: "", meaning: r.meaning.trim(), example: r.example.trim(), translation: "", difficulty: 2 }));
    const items = [...readyMatched, ...readyPending];
    if (items.length === 0) return toast({ kind: "error", title: "没有可导入的单词", description: "已匹配的词都有释义；待补充的词请先填写中文意思" });
    const deckId = target === "new" ? null : Number(target);
    if (!deckId && !newName.trim()) return toast({ kind: "error", title: "请输入新词库名称" });
    startTransition(async () => {
      const res = await importWordsAction({ deckId, newDeckName: target === "new" ? newName.trim() : null, text: JSON.stringify(items), format: "json" });
      if (!res.ok) return toast({ kind: "error", title: res.error });
      setResult(res.data);
      onDone(res.data);
      const skipped = matchedRows.length + pendingRows.length - items.length;
      const desc = [
        res.data.duplicates ? `跳过 ${res.data.duplicates} 个已存在的单词` : "",
        skipped > 0 ? `${skipped} 个待补充的词未填释义，未导入` : "",
        res.data.crossDeckDuplicates ? `${res.data.crossDeckDuplicates} 个在其他词库中也存在` : "",
      ]
        .filter(Boolean)
        .join("；");
      toast({ kind: "success", title: `成功导入 ${res.data.imported} 个单词`, description: desc || undefined });
    });
  };

  /** 逐行改释义：只改 state 里的 `segments`（Issue #112 must-fix）。
   * 不拼回 `meaning` 再重解析：中间态词性（如 `v`，还没敲 `.`）与
   * 被清空的意思段都原样保留在 state 里，框与行都不会消失。
   * `joinMeaning` 只在确认导入时调用一次（见 confirmMatched）。 */
  const updateMatchedSegment = (rowIndex: number, segIndex: number, patch: { pos?: string; meaning?: string }) => {
    setMatchedRows((rows) =>
      rows.map((row, j) => {
        if (j !== rowIndex) return row;
        const next = row.segments.map((seg, k) => (k === segIndex ? { ...seg, ...patch } : seg));
        return { ...row, segments: next };
      }),
    );
  };

  const readyCount = matchedRows.filter(rowHasMeaning).length + pendingRows.filter((r) => r.meaning.trim()).length;

  const reset = () => {
    setText("");
    setFileName(null);
    setResult(null);
    setNewName("");
    setPasteText("");
    setMatch(null);
    setMatchedRows([]);
    setPendingRows([]);
    setStep("input");
  };

  return (
    <Modal
      open={open}
      onClose={() => {
        reset();
        onClose();
      }}
      title="导入单词"
      size="lg"
      footer={
        result ? (
          <div className="flex justify-end gap-2">
            <Button variant="secondary" onClick={reset}>
              继续导入
            </Button>
            <Button
              onClick={() => {
                reset();
                onClose();
              }}
            >
              完成
            </Button>
          </div>
        ) : step === "review" ? (
          <div className="flex items-center justify-between gap-2">
            <Button variant="secondary" icon={<ArrowLeft className="h-4 w-4" />} onClick={() => setStep("input")} disabled={pending}>
              返回修改
            </Button>
            <span className="text-xs text-slate-400">将导入 {readyCount} 个（已匹配 + 已补齐）</span>
            <Button icon={<Upload className="h-4 w-4" />} loading={pending} disabled={readyCount === 0} onClick={confirmMatched}>
              确认导入
            </Button>
          </div>
        ) : (
          <div className="flex items-center justify-between gap-2">
            <span className="text-xs text-slate-400">{preview ? `识别到 ${preview.items.length} 个有效单词` : "支持 CSV / JSON"}</span>
            <Button icon={<Upload className="h-4 w-4" />} loading={pending} disabled={!preview || preview.items.length === 0} onClick={submit}>
              导入
            </Button>
          </div>
        )
      }
    >
      {result ? (
        <div className="space-y-3 py-2">
          <div className="flex items-center gap-3 rounded-2xl bg-leaf-50 p-4">
            <CheckCircle2 className="h-8 w-8 text-leaf-500" />
            <div>
              <div className="font-semibold text-leaf-700">导入完成 → {result.deckName}</div>
              <div className="text-sm text-slate-600">
                新增 {result.imported} 个 · 已存在跳过 {result.duplicates} 个 · 文件内重复 {result.duplicatesInFile} 个 · 错误 {result.errors.length} 条
              </div>
              {result.crossDeckDuplicates > 0 && (
                <div className="mt-1 flex items-start gap-1.5 text-sm text-sun-600">
                  <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" />
                  <span>其中 {result.crossDeckDuplicates} 个单词在其他词库中也存在（已导入，未跳过）。</span>
                </div>
              )}
            </div>
          </div>
          {result.errors.length > 0 && (
            <div className="rounded-2xl border border-sun-100 bg-sun-100/40 p-3 text-sm">
              <div className="mb-1 flex items-center gap-1.5 font-semibold text-sun-600">
                <AlertTriangle className="h-4 w-4" /> 以下数据未导入
              </div>
              <ul className="max-h-40 space-y-0.5 overflow-y-auto text-slate-600">
                {result.errors.map((e, i) => (
                  <li key={i}>
                    第 {e.line} 行：{e.reason}
                  </li>
                ))}
              </ul>
            </div>
          )}
          <p className="text-xs text-slate-400">已存在的单词会保留原有学习记录，不会被覆盖。</p>
        </div>
      ) : step === "review" && match ? (
        <div className="space-y-4 py-1">
          <div className="flex flex-wrap items-center gap-x-3 gap-y-1 rounded-2xl bg-slate-50 px-3 py-2.5 text-sm">
            <span className="font-semibold text-leaf-600">已匹配 {match.matched.length}</span>
            <span className="font-semibold text-sun-600">待补充 {match.unmatched.length}</span>
            {match.duplicates.length > 0 && <span className="text-slate-500">已在词库跳过 {match.duplicates.length}</span>}
            {match.crossDeckDuplicates.length > 0 && (
              <span className="text-slate-500">
                已在其他词库跳过 {match.crossDeckDuplicates.length}
                {(() => {
                  const names = [...new Set(match.crossDeckDuplicates.map((d) => d.deckName))];
                  return names.length > 0 ? `（${names.slice(0, 3).join("、")}${names.length > 3 ? " 等" : ""}）` : "";
                })()}
              </span>
            )}
            {match.duplicatesInBatch > 0 && <span className="text-slate-500">批量内重复 {match.duplicatesInBatch}</span>}
            {match.truncated > 0 && <span className="text-coral-500">超过 {PASTE_MAX_WORDS} 上限，已截掉 {match.truncated} 个</span>}
            {match.errors.length > 0 && <span className="text-coral-500">格式错误 {match.errors.length} 行</span>}
          </div>
          {match.errors.length > 0 && (
            <ul className="max-h-24 space-y-0.5 overflow-y-auto rounded-2xl border border-coral-100 bg-coral-50/50 p-3 text-xs text-coral-600">
              {match.errors.slice(0, 20).map((e, i) => (
                <li key={i}>
                  第 {e.line} 行：{e.reason}
                </li>
              ))}
              {match.errors.length > 20 && <li>… 共 {match.errors.length} 行</li>}
            </ul>
          )}
          <div className="grid gap-4 lg:grid-cols-2">
            <div>
              <div className="mb-2 text-sm font-semibold">已匹配（{match.matched.length}）<span className="ml-1 font-normal text-slate-400">字段已填好，可逐条改</span></div>
              {matchedRows.length === 0 ? (
                <p className="rounded-2xl border border-dashed border-slate-200 p-4 text-sm text-slate-400">没有匹配到的词。</p>
              ) : (
                <div className="max-h-[46vh] space-y-2.5 overflow-y-auto pr-1">
                  {matchedRows.map((r, i) => {
                    // 释义按词性分行（Issue #112）：每段一行，词性小框 + 中文意思输入框；
                    // 无词性段只有意思输入框。直接读 state 里的 `segments`，
                    // 不从 `meaning` 字符串重解析（中间态会丢框/丢行）。音标不显示。
                    const rows = r.segments;
                    return (
                      <div key={`${r.word}-${i}`} className="space-y-1.5 rounded-2xl border border-slate-100 p-3">
                        <div className="flex items-center gap-2">
                          <span className="font-bold">{r.word}</span>
                          <span className="rounded-lg bg-leaf-50 px-1.5 py-0.5 text-[11px] font-medium text-leaf-600">{SOURCE_LABEL[r.source]}</span>
                        </div>
                        {rows.map((seg, si) => (
                          <div key={si} className="flex items-center gap-1.5">
                            {seg.pos !== null && (
                              <input
                                value={seg.pos}
                                size={Math.max(seg.pos.length, 1)}
                                aria-label="词性"
                                placeholder="词性"
                                onChange={(e) => updateMatchedSegment(i, si, { pos: e.target.value })}
                                className={posInputCls}
                              />
                            )}
                            <input
                              value={seg.meaning}
                              aria-label={`中文释义第 ${si + 1} 行`}
                              placeholder="中文释义"
                              onChange={(e) => updateMatchedSegment(i, si, { meaning: e.target.value })}
                              className={inputCls}
                            />
                          </div>
                        ))}
                        <input value={r.example} onChange={(e) => setMatchedRows((rows) => rows.map((row, j) => (j === i ? { ...row, example: e.target.value } : row)))} placeholder="英文例句（可选）" className={inputCls} />
                      </div>
                    );
                  })}
                </div>
              )}
            </div>
            <div>
              <div className="mb-2 text-sm font-semibold">待补充（{match.unmatched.length}）<span className="ml-1 font-normal text-slate-400">未匹配到中文释义，请补中文意思和例句</span></div>
              {pendingRows.length === 0 ? (
                <p className="rounded-2xl border border-dashed border-slate-200 p-4 text-sm text-slate-400">全部匹配，无需补充。</p>
              ) : (
                <div className="max-h-[46vh] space-y-2.5 overflow-y-auto pr-1">
                  {pendingRows.map((r, i) => (
                    <div key={`${r.word}-${i}`} className="space-y-1.5 rounded-2xl border border-sun-100 bg-sun-100/30 p-3">
                      <div className="flex items-center gap-2">
                        <span className="font-bold">{r.word}</span>
                        <span className="rounded-lg bg-sun-100 px-1.5 py-0.5 text-[11px] font-medium text-sun-600">待补充</span>
                      </div>
                      <input value={r.meaning} onChange={(e) => setPendingRows((rows) => rows.map((row, j) => (j === i ? { ...row, meaning: e.target.value } : row)))} placeholder="中文意思 *" className={inputCls} />
                      <input value={r.example} onChange={(e) => setPendingRows((rows) => rows.map((row, j) => (j === i ? { ...row, example: e.target.value } : row)))} placeholder="英文例句（可选）" className={inputCls} />
                    </div>
                  ))}
                </div>
              )}
            </div>
          </div>
          <p className="text-xs text-slate-400">只导入已匹配 + 已补齐（填了中文意思）的词；待补充里没填意思的词本次不导入，可重新粘贴再导。</p>
        </div>
      ) : (
        <div className="space-y-4 py-1">
          <div>
            <label className="mb-1.5 block text-sm font-medium">导入到</label>
            <div className="flex flex-col gap-2 sm:flex-row">
              <select value={target} onChange={(e) => setTarget(e.target.value)} className="h-11 flex-1 rounded-2xl border border-slate-200 bg-white px-3 text-sm">
                <option value="new">＋ 新建词库</option>
                {customDecks.map((d) => (
                  <option key={d.id} value={d.id}>
                    {d.name}（{d.total} 词）
                  </option>
                ))}
              </select>
              {target === "new" && <input value={newName} onChange={(e) => setNewName(e.target.value)} placeholder="新词库名称，如：我的生词本" className="h-11 flex-1 rounded-2xl border border-slate-200 px-3 text-sm outline-none focus:border-ocean-400" />}
            </div>
          </div>

          <div>
            <div className="mb-1.5 flex items-center justify-between">
              <label className="text-sm font-medium">文件或文本</label>
              <div className="inline-flex rounded-xl bg-slate-100 p-0.5 text-xs">
                {(["csv", "json"] as ImportFormat[]).map((f) => (
                  <button key={f} type="button" onClick={() => setFormat(f)} className={cn("rounded-lg px-2.5 py-1 font-medium uppercase", format === f ? "bg-white shadow-sm" : "text-slate-500")}>
                    {f}
                  </button>
                ))}
              </div>
            </div>
            <input ref={fileRef} type="file" accept=".csv,.json,text/csv,application/json" className="hidden" onChange={(e) => onFile(e.target.files?.[0])} />
            <button
              type="button"
              onClick={() => fileRef.current?.click()}
              onDragOver={(e) => e.preventDefault()}
              onDrop={(e) => {
                e.preventDefault();
                onFile(e.dataTransfer.files?.[0]);
              }}
              className="flex w-full items-center justify-center gap-2 rounded-2xl border-2 border-dashed border-slate-200 bg-slate-50 px-4 py-5 text-sm text-slate-500 transition hover:border-ocean-300 hover:bg-ocean-50"
            >
              <FileUp className="h-5 w-5" />
              {fileName ? `已选择：${fileName}` : "点击选择或拖入 .csv / .json 文件"}
            </button>
            <textarea
              value={text}
              onChange={(e) => {
                setText(e.target.value);
                setFileName(null);
              }}
              rows={6}
              placeholder={format === "csv" ? CSV_TEMPLATE : '[{"word":"serendipity","phonetic":"/ˌserənˈdɪpəti/","pos":"n.","meaning":"意外发现美好事物的运气","example":"...","translation":"...","difficulty":4}]'}
              className="mt-2 w-full rounded-2xl border border-slate-200 p-3 font-mono text-xs outline-none focus:border-ocean-400"
            />
            <div className="mt-1 flex items-center justify-between text-xs text-slate-400">
              <span>CSV 字段：word, phonetic, pos, meaning, example, translation, difficulty（word 与 meaning 必填）</span>
              <button type="button" className="font-semibold text-ocean-600" onClick={() => { setFormat("csv"); setText(CSV_TEMPLATE); }}>
                填入示例
              </button>
            </div>
          </div>

          {preview && (
            <div className="rounded-2xl border border-slate-100 bg-white p-3 text-sm">
              <div className="flex flex-wrap items-center gap-3">
                <span className="font-semibold text-leaf-600">有效 {preview.items.length}</span>
                <span className="text-slate-500">文件内重复 {preview.duplicatesInFile}</span>
                <span className={cn(preview.issues.length ? "text-coral-500" : "text-slate-500")}>错误 {preview.issues.length}</span>
              </div>
              {crossDup && crossDup.count > 0 && (
                <div className="mt-2 flex items-start gap-1.5 rounded-xl bg-sun-100/50 px-2.5 py-2 text-xs text-sun-600">
                  <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                  <span>
                    {crossDup.count} 个单词已在其他词库中存在（{crossDup.names.slice(0, 3).join("、")}
                    {crossDup.names.length > 3 ? " 等" : ""}），导入时仍会新增，不会覆盖原词库记录。
                  </span>
                </div>
              )}
              {preview.items.length > 0 && (
                <div className="mt-2 flex flex-wrap gap-1.5">
                  {preview.items.slice(0, 12).map((it) => (
                    <span key={it.word} className="rounded-lg bg-slate-100 px-2 py-0.5 text-xs">
                      {it.word} <span className="text-slate-400">{it.meaning.slice(0, 10)}</span>
                    </span>
                  ))}
                  {preview.items.length > 12 && <span className="text-xs text-slate-400">… 共 {preview.items.length} 个</span>}
                </div>
              )}
              {preview.issues.length > 0 && (
                <ul className="mt-2 max-h-28 space-y-0.5 overflow-y-auto text-xs text-coral-600">
                  {preview.issues.slice(0, 20).map((e, i) => (
                    <li key={i}>
                      第 {e.line} 行：{e.reason}
                    </li>
                  ))}
                </ul>
              )}
            </div>
          )}

          <div className="border-t border-slate-100 pt-4">
            <div className="mb-1.5 flex items-center justify-between">
              <label className="text-sm font-medium">或粘贴单词批量导入</label>
              <span className={cn("text-xs", pasteLines > PASTE_MAX_WORDS ? "font-semibold text-coral-500" : "text-slate-400")}>
                {pasteLines > 0 ? `已输入 ${pasteLines} 行` : `每行一词，单次导入上限 ${PASTE_MAX_WORDS} 词`}
              </span>
            </div>
            <textarea
              value={pasteText}
              onChange={(e) => setPasteText(e.target.value)}
              rows={8}
              placeholder={"每行一个单词，粘贴后点「下一步」自动匹配释义：\nserendipity\nresilient\nflibbertigibbet"}
              className="w-full rounded-2xl border border-slate-200 p-3 font-mono text-xs outline-none focus:border-ocean-400"
            />
            <div className="mt-2 flex items-center justify-between gap-2">
              <span className="text-xs text-slate-400">只支持英文字母、连字符与撇号；超 {PASTE_MAX_WORDS} 词自动截断并提示；已匹配的词性、音标、中文释义、例句会自动填好。</span>
              <Button variant="secondary" icon={<ArrowRight className="h-4 w-4" />} className="shrink-0 whitespace-nowrap" loading={pending} disabled={!pasteText.trim()} onClick={goMatch}>
                下一步
              </Button>
            </div>
          </div>

          {onManualAdd && (
            <div className="text-center">
              <button type="button" className="text-xs font-medium text-ocean-600 hover:underline" onClick={onManualAdd}>
                只加一个词？手动添加
              </button>
            </div>
          )}
        </div>
      )}
    </Modal>
  );
}
