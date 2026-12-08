"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ArrowLeft, CheckCircle2, Eraser, Highlighter, NotebookPen, Plus, Sparkles, Volume2, X } from "lucide-react";
import { Button, FamiliarityTag, Modal, Pill, SpeakButton, speak, useToast } from "@/components/ui";
import { ConfirmDialog, useConfirm } from "../confirm-dialog";
import { ExampleSentences } from "@/components/vocab/example-sentences";
import { cn, normalizeWord } from "@/lib/utils";
import { parseMeaning } from "@/lib/vocab/parse-meaning";
import { NOTE_TYPE_LABEL, baseWord, looksLikeLongSentence, tokenizeParagraph, type NoteType } from "@/lib/reading/text";
import { addToInboxAction, analyzeSentenceAIAction, bookNoteFamiliarityAction, deleteBookNoteAction, deleteNoteAction, finishArticleAction, finishBookAction, lookupWordAction, noteFamiliarityAction, removeBookHighlightAction, removeHighlightAction, saveBookHighlightAction, saveBookNoteAction, saveBookProgressAction, saveHighlightAction, saveNoteAction, saveReadingProgressAction } from "@/server/actions";
import type { ArticleView, FinishResult, LookupResult } from "@/server/reading";
import type { BookChapterView } from "@/server/books";

/**
 * 书屿 · 阅读器
 * 逐词渲染 / 点词查卡 / 划词高亮 / 划词记笔记 / 长难句 AI 解析 / 阅读进度与完成奖励
 *
 * 书籍模式（Issue #126）：传 book 时渲染书籍章节，initial 仍是 ArticleView 形态
 * （见 books.ts getBookChapterView）。划词查卡 / 拾词 / AI 解析与文章共用同一
 * 套能力；进度 / 完成 / 高亮 / 笔记按 book 分支到书籍专用的 action 与表，
 * 文章路径的行为保持不变。
 */

type Hl = ArticleView["highlights"][number];
type NoteItem = ArticleView["notes"][number];

const HL_BG: Record<string, string> = { sun: "bg-sun-100", leaf: "bg-leaf-100", ocean: "bg-ocean-100" };
const HL_DOT: Record<string, string> = { sun: "bg-sun-400", leaf: "bg-leaf-400", ocean: "bg-ocean-400" };

const SOURCE_NAME: Record<string, string> = { conversation: "The Conversation", guardian: "The Guardian", bbc: "BBC News", manual: "手动导入" };

// 阅读进度同步：服务端单次最多接受 30 秒（zod saveProgress 与 SQL saveProgress 双重钳制），
// 因此 backlog 超过 30 秒时必须分片发送，不能单次发大值，也不能丢弃超出的部分（#19）。
const FLUSH_CHUNK_SECONDS = 30;
const FLUSH_RETRY_DELAY_MS = 3000;

export function ReaderView({ initial, aiEnabled, book }: { initial: ArticleView; aiEnabled: boolean; book?: BookChapterView["book"] }) {
  const router = useRouter();
  const toast = useToast();
  const confirm = useConfirm();
  const { article } = initial;

  const [highlights, setHighlights] = useState<Hl[]>(initial.highlights);
  const [notes, setNotes] = useState<NoteItem[]>(initial.notes);
  const [status, setStatus] = useState(initial.deliveryStatus);
  const [reward, setReward] = useState<FinishResult | null>(null);
  const [showFinishCard, setShowFinishCard] = useState(false);
  const [readMinutes, setReadMinutes] = useState(0);

  // 选区 / 词卡 / 笔记编辑器
  const [selection, setSelection] = useState<{ p: number; start: number; end: number; text: string; x: number; y: number } | null>(null);
  const [wordPopover, setWordPopover] = useState<{ word: string; x: number; y: number; loading: boolean; data: LookupResult | null } | null>(null);
  const [noteEditor, setNoteEditor] = useState<{ p: number; start: number; end: number; quote: string; noteType: NoteType; content: string; tags: string; ai: string; aiLoading: boolean; saving: boolean } | null>(null);
  const [noteViewer, setNoteViewer] = useState<NoteItem | null>(null);

  // 进度
  const [currentParagraph, setCurrentParagraph] = useState(initial.progressParagraph);
  const currentRef = useRef(initial.progressParagraph);
  const paragraphRefs = useRef<(HTMLParagraphElement | null)[]>([]);
  const secondsRef = useRef(0);
  const unsentRef = useRef(0);
  const flushingRef = useRef(false);
  // #169 B-11：1 秒计时器的 id，finish() 成功后清掉（读完后不再计时）
  const tickRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const [syncFailed, setSyncFailed] = useState(false);
  const finishedRef = useRef(initial.deliveryStatus === "finished");
  const [busy, setBusy] = useState(false);
  // 是否真正滚到底附近（Issue #214）：末段由 Observer 判定（段落进入视口上 45% 即算当前），
  // 100% 会提前出现；按钮必须等末行真正滚到悬浮条上方才可用，见下方的滚动监听。
  const [nearBottom, setNearBottom] = useState(false);

  const paragraphs = article.paragraphs;
  const tokens = useMemo(() => paragraphs.map((p) => tokenizeParagraph(p)), [paragraphs]);
  const known = initial.known;

  // 词卡释义按词性分行（#118）：复用 #112 的共享解析 parseMeaning，
  // ECDICT 释义含字面 `\n`，直接渲染会原样显示。
  const meaningLines = wordPopover?.data ? parseMeaning(wordPopover.data.meaning) : [];
  // Issue #168 D-8：多行分支首行用 data.pos 兜底——先取到局部变量里，
  // map 回调里 TS 无法收窄 wordPopover.data（闭包内可能为 null）
  const popoverPos = wordPopover?.data?.pos ?? null;

  const setCurrent = useCallback((i: number) => {
    if (i > currentRef.current) {
      currentRef.current = i;
      setCurrentParagraph(i);
    }
  }, []);

  // 滚动进度：视口上 1/3 区域所在段落视为当前进度（只前进，重读不回退）
  useEffect(() => {
    const obs = new IntersectionObserver(
      (entries) => {
        for (const e of entries) {
          if (e.isIntersecting) setCurrent(Number((e.target as HTMLElement).dataset.pi));
        }
      },
      { rootMargin: "0px 0px -55% 0px", threshold: 0 },
    );
    paragraphRefs.current.forEach((el) => el && obs.observe(el));
    return () => obs.disconnect();
  }, [setCurrent, paragraphs.length]);

  // 阅读计时：页面可见时每秒 +1；滚动触底视为读到最后一段
  // #169 B-11：finish() 成功后清掉本计时器（tickRef），读完后不再累计秒数。
  useEffect(() => {
    const t = setInterval(() => {
      if (document.visibilityState === "visible") {
        secondsRef.current += 1;
        unsentRef.current += 1;
      }
      if (typeof window !== "undefined" && window.scrollY + window.innerHeight >= document.documentElement.scrollHeight - 120) {
        setCurrent(paragraphs.length - 1);
      }
    }, 1000);
    tickRef.current = t;
    return () => {
      clearInterval(t);
      tickRef.current = null;
    };
  }, [setCurrent, paragraphs.length]);

  // 真正滚到底附近才算读完（Issue #214 主修复）：末段由 Observer 提前判定（段落进入视口
  // 上 45% 即算当前），100% 与按钮若只看段落会在末行还盖在悬浮条下时就提前可用，用户
  // 会在那里停住滚轮。改为再要求距文档底足够近，才放行读完领奖/下一章按钮。
  // 阈值推导（距文档底 d px 时，末行底边距视口底 = 留空+main内边距−d；该距离须小于
  // 悬浮条区，末行才露出）：桌面 (144+40)−82=102，手机 (192+112)−130=174；取 64px，
  // 翻转时末行在条上方约 38px（桌面，约 1.2 行）/ 110px（手机），且能吸收刘海屏 safe-area；内容很短、无
  // 滚动时挂载即满足，按钮直接可用。
  useEffect(() => {
    const onScroll = () => {
      if (typeof window === "undefined") return;
      setNearBottom(window.scrollY + window.innerHeight >= document.documentElement.scrollHeight - 64);
    };
    onScroll();
    window.addEventListener("scroll", onScroll, { passive: true });
    // 旋转屏幕/地址栏伸缩会改变 innerHeight，同一 handler 复用于 resize，避免状态晚一拍
    window.addEventListener("resize", onScroll);
    return () => {
      window.removeEventListener("scroll", onScroll);
      window.removeEventListener("resize", onScroll);
    };
  }, []);

  // 周期性保存进度（15s 一次）
  // 分片发送 unsent 的全部秒数（每片 ≤30 秒，先认领再发送：发送前扣减，
  // 失败时归还，见 flush 内注释）；某片失败时延迟 3 秒重试一次，
  // 两次都失败则保留剩余秒数（留待下次 flush）并显示轻量同步失败提示。
  // 定时器与重试用 flushingRef 防重入；卸载时传 { allowRetry: false }，尽力发一次，不等重试.
  useEffect(() => {
    if (!initial.deliveryId && !book) return;
    const deliveryId = initial.deliveryId;

    const sendChunk = async (add: number): Promise<boolean> => {
      try {
        const res = book
          ? await saveBookProgressAction({ bookId: book.bookId, chapterIndex: book.chapterIndex, paragraphIndex: currentRef.current, addSeconds: add })
          : await saveReadingProgressAction({ deliveryId: deliveryId!, paragraphIndex: currentRef.current, addSeconds: add });
        return res.ok;
      } catch {
        // saveReadingProgressAction / saveBookProgressAction 正常返回 { ok: false }；此处兜底传输层抛错。
        return false;
      }
    };

    const flush = async (opts?: { allowRetry?: boolean }) => {
      if (finishedRef.current || flushingRef.current || unsentRef.current <= 0) return;
      flushingRef.current = true;
      try {
        while (unsentRef.current > 0) {
          const add = Math.min(FLUSH_CHUNK_SECONDS, unsentRef.current);
          // #169 B-11（复审 must-fix）：先认领再发送——发送前就把这片
          // 从 unsent 扣掉，两次都失败时再还回去。在途 flush（await 未
          // 返回）与 pagehide 的 flushBeacon 不再同时看到同一批秒数：
          // beacon 只能看到未被认领的剩余秒数，服务端 saveProgress 只做
          // 累加，也就不会把同一批秒数算两次。旧逻辑是成功后才扣减，
          // beacon 会把在途那片重发一次。
          unsentRef.current -= add;
          let ok = await sendChunk(add);
          if (!ok && opts?.allowRetry !== false) {
            await new Promise((resolve) => setTimeout(resolve, FLUSH_RETRY_DELAY_MS));
            ok = await sendChunk(add);
          }
          if (!ok) {
            // 两次都失败：把认领的秒数还回去，留待下次 flush / 卸载 beacon 再发。
            unsentRef.current += add;
            setSyncFailed(true);
            return;
          }
        }
        setSyncFailed(false);
      } finally {
        flushingRef.current = false;
      }
    };

    // #169 B-11：卸载上报改走 navigator.sendBeacon（/api/reading-progress），
    // 硬关闭时普通 fetch 可能被丢弃（最多丢约 15 秒），beacon 由浏览器保证送出。
    // pagehide（切走/关标签）与 effect 清理（组件卸载）共用同一函数：先跑到的那
    // 个发 beacon 并乐观清零 unsent，后跑到的因 unsent 为 0 直接跳过，不重复发。
    // 与在途 flush 不重复：flush 发送前已先认领（从 unsent 扣掉）那片秒数，
    // beacon 只能看到未被认领的剩余秒数；flush 两次失败时认领的秒数会还回去。
    // Beacon 不可用或入队失败时回退普通 flush 尽力发一次。
    const flushBeacon = () => {
      if (finishedRef.current || unsentRef.current <= 0) return;
      const payload = book
        ? { kind: "book", bookId: book.bookId, chapterIndex: book.chapterIndex, paragraphIndex: currentRef.current, addSeconds: unsentRef.current }
        : { kind: "article", deliveryId: deliveryId!, paragraphIndex: currentRef.current, addSeconds: unsentRef.current };
      const sent =
        typeof navigator !== "undefined" &&
        typeof navigator.sendBeacon === "function" &&
        navigator.sendBeacon("/api/reading-progress", new Blob([JSON.stringify(payload)], { type: "application/json" }));
      if (sent) unsentRef.current = 0;
      else void flush({ allowRetry: false });
    };

    const t = setInterval(() => void flush(), 15000);
    const onHide = () => void flush();
    document.addEventListener("visibilitychange", onHide);
    window.addEventListener("pagehide", flushBeacon);
    return () => {
      clearInterval(t);
      document.removeEventListener("visibilitychange", onHide);
      window.removeEventListener("pagehide", flushBeacon);
      flushBeacon();
    };
  }, [initial.deliveryId, book]);

  // ---------- 选区 ----------

  const captureSelection = useCallback(() => {
    const sel = window.getSelection();
    if (!sel || sel.isCollapsed || sel.rangeCount === 0) {
      setSelection(null);
      return;
    }
    const range = sel.getRangeAt(0);
    // 选区必须完整落在同一段落里（段落用 data-pi 标记）
    const findParagraph = (node: Node | null): HTMLElement | null => {
      let cur: Node | null = node;
      while (cur && !(cur instanceof HTMLElement && cur.dataset.pi !== undefined)) cur = cur.parentNode;
      return cur as HTMLElement | null;
    };
    const pEl = findParagraph(range.startContainer);
    const endPEl = findParagraph(range.endContainer);
    if (!pEl || pEl !== endPEl) {
      setSelection(null);
      return;
    }
    const p = Number(pEl.dataset.pi);
    // 用「段落起点 → 边界」的 Range 长度折算字符偏移，兼容文本节点与元素节点边界
    const measure = (container: Node, offset: number) => {
      const r = document.createRange();
      r.setStart(pEl, 0);
      try {
        r.setEnd(container, offset);
      } catch {
        return -1;
      }
      return r.toString().length;
    };
    const a = measure(range.startContainer, range.startOffset);
    const b = measure(range.endContainer, range.endOffset);
    if (a < 0 || b < 0) {
      setSelection(null);
      return;
    }
    const start = Math.min(a, b);
    const end = Math.max(a, b);
    const text = paragraphs[p]?.slice(start, end);
    if (!text || !text.trim()) {
      setSelection(null);
      return;
    }
    const rect = range.getBoundingClientRect();
    setSelection({ p, start, end, text, x: rect.left + rect.width / 2, y: rect.top });
  }, [paragraphs]);

  const clearSel = () => {
    setSelection(null);
    window.getSelection()?.removeAllRanges();
  };

  // ---------- 高亮 ----------

  const applyHighlight = async (color: "sun" | "leaf" | "ocean") => {
    if (!selection) return;
    const { p, start, end } = selection;
    clearSel();
    const res = book
      ? await saveBookHighlightAction({ bookId: book.bookId, chapterIndex: book.chapterIndex, paragraphIndex: p, startOffset: start, endOffset: end, color })
      : await saveHighlightAction({ articleId: article.id, paragraphIndex: p, startOffset: start, endOffset: end, color });
    if (!res.ok) {
      toast({ kind: "error", title: "高亮失败", description: res.error });
      return;
    }
    setHighlights((prev) => [
      ...prev.filter((h) => !(h.paragraphIndex === p && h.startOffset === start && h.endOffset === end)),
      { id: res.data.id, paragraphIndex: p, startOffset: start, endOffset: end, text: paragraphs[p].slice(start, end), color },
    ]);
  };

  const existingHighlight = useMemo(
    () =>
      selection
        ? highlights.find((h) => h.paragraphIndex === selection.p && h.startOffset === selection.start && h.endOffset === selection.end)
        : undefined,
    [selection, highlights],
  );

  const eraseHighlight = async () => {
    if (!existingHighlight) return;
    const id = existingHighlight.id;
    clearSel();
    const res = book ? await removeBookHighlightAction(id) : await removeHighlightAction(id);
    if (!res.ok) {
      toast({ kind: "error", title: "取消高亮失败", description: res.error });
      return;
    }
    setHighlights((prev) => prev.filter((h) => h.id !== id));
  };

  // ---------- 词卡 ----------

  const openWord = async (word: string, x: number, y: number) => {
    // 词卡出现时先念一遍（用点击到的词形；查词结果返回后如为标准词形再补念一次）
    speak(word);
    setWordPopover({ word, x, y, loading: true, data: null });
    const res = await lookupWordAction(word);
    if (res.ok && res.data && normalizeWord(res.data.word) !== normalizeWord(word)) speak(res.data.word);
    setWordPopover((cur) => (cur && cur.word === word ? { ...cur, loading: false, data: res.ok ? res.data : null } : cur));
  };

  const addWord = async (popover: NonNullable<typeof wordPopover>) => {
    // Issue #115（#118 遗留）：划词只收进采集箱，不再直接进拾词词库；
    // 只传词，释义/音标/词性/例句在导入采集箱时才匹配。addToReadingVocab
    // 函数本身留着（拾词 deck 仍有历史数据），不要删。
    const word = popover.data?.word || popover.word;
    if (!word) return;
    setWordPopover({ ...popover, loading: true });
    const res = await addToInboxAction({ word });
    if (res.ok) {
      toast({ kind: "success", title: `已收进采集箱`, description: "去采集箱审核后进词库" });
      setWordPopover(null);
    } else {
      setWordPopover({ ...popover, loading: false });
      toast({ kind: "error", title: "加词失败", description: res.error });
    }
  };

  // ---------- 笔记 ----------

  const openNoteEditor = (defaultType?: NoteType) => {
    if (!selection) return;
    const quote = selection.text;
    const noteType = defaultType ?? (looksLikeLongSentence(quote) ? "long_sentence" : quote.trim().split(/\s+/).length > 1 ? "phrase" : "expression");
    setNoteEditor({ p: selection.p, start: selection.start, end: selection.end, quote, noteType, content: "", tags: "", ai: "", aiLoading: false, saving: false });
    clearSel();
  };

  const saveNote = async () => {
    if (!noteEditor) return;
    setNoteEditor({ ...noteEditor, saving: true });
    const res = book
      ? await saveBookNoteAction({
          bookId: book.bookId,
          chapterIndex: book.chapterIndex,
          paragraphIndex: noteEditor.p,
          startOffset: noteEditor.start,
          endOffset: noteEditor.end,
          quote: noteEditor.quote,
          noteType: noteEditor.noteType,
          content: noteEditor.content,
          tags: noteEditor.tags.split(/[,，\s]+/).map((t) => t.trim()).filter(Boolean),
          aiAnalysis: noteEditor.ai || null,
        })
      : await saveNoteAction({
          articleId: article.id,
          paragraphIndex: noteEditor.p,
          startOffset: noteEditor.start,
          endOffset: noteEditor.end,
          quote: noteEditor.quote,
          noteType: noteEditor.noteType,
          content: noteEditor.content,
          tags: noteEditor.tags.split(/[,，\s]+/).map((t) => t.trim()).filter(Boolean),
          aiAnalysis: noteEditor.ai || null,
        });
    if (!res.ok) {
      setNoteEditor((cur) => (cur ? { ...cur, saving: false } : cur));
      toast({ kind: "error", title: "保存失败", description: res.error });
      return;
    }
    setNotes((prev) => [
      ...prev,
      { id: res.data.id, paragraphIndex: noteEditor.p, startOffset: noteEditor.start, endOffset: noteEditor.end, quote: noteEditor.quote, noteType: noteEditor.noteType, content: noteEditor.content, tags: [], familiarity: "unmarked", aiAnalysis: noteEditor.ai || null },
    ]);
    setNoteEditor(null);
    toast({ kind: "success", title: "已记入拾贝笔记" });
  };

  const runAI = async () => {
    if (!noteEditor) return;
    setNoteEditor({ ...noteEditor, aiLoading: true });
    const res = await analyzeSentenceAIAction(noteEditor.quote);
    setNoteEditor((cur) => (cur ? { ...cur, aiLoading: false, ai: res.ok ? res.data : `解析失败：${res.error}` } : cur));
  };

  /** Issue #171 FE-5：笔记查看弹窗里的删除先确认，再调服务端删除 */
  const removeNote = (id: number) => {
    confirm.confirm({
      title: "删除这条笔记？",
      description: "删除后无法恢复。",
      confirmLabel: "删除",
      variant: "danger",
      onConfirm: () => void doRemoveNote(id),
    });
  };

  const doRemoveNote = async (id: number) => {
    const res = book ? await deleteBookNoteAction(id) : await deleteNoteAction(id);
    if (res.ok) {
      setNotes((prev) => prev.filter((n) => n.id !== id));
      setNoteViewer(null);
    } else {
      toast({ kind: "error", title: "删除失败", description: res.error });
    }
  };

  // ---------- 完成 ----------

  // 末段当前（Observer 判定，会提前）且真正滚到底附近（滚动监听）才算读完；只看段落
  // 会在末行还盖在悬浮条下时就放行按钮（Issue #214）。进度保存与百分比不受此门控。
  const atEnd = currentParagraph >= paragraphs.length - 1 && nearBottom;
  const isLastChapter = !book || book.chapterIndex >= book.totalChapters - 1;
  const finish = async () => {
    if (!initial.deliveryId && !book) return;
    setBusy(true);
    const res = book ? await finishBookAction(book.bookId) : await finishArticleAction(initial.deliveryId!);
    setBusy(false);
    if (!res.ok) {
      toast({ kind: "error", title: "还不能完成", description: res.error });
      return;
    }
    finishedRef.current = true;
    // #169 B-11：读完后 1 秒计时器停止，不再累计秒数
    if (tickRef.current !== null) {
      clearInterval(tickRef.current);
      tickRef.current = null;
    }
    setStatus("finished");
    setReward(res.data);
    setReadMinutes(Math.max(1, Math.round(secondsRef.current / 60)));
    setShowFinishCard(true);
    router.refresh();
  };

  // ---------- 渲染段落 ----------

  const renderParagraph = (p: number) => {
    const text = paragraphs[p];
    const toks = tokens[p];
    const hls = highlights.filter((h) => h.paragraphIndex === p);
    const nts = notes.filter((n) => n.paragraphIndex === p && n.endOffset > n.startOffset);
    // 边界点集合：token 边界 + 高亮/笔记边界
    const bounds = new Set<number>([0, text.length]);
    for (const t of toks) {
      bounds.add(t.start);
      bounds.add(t.end);
    }
    for (const h of hls) {
      bounds.add(Math.max(0, Math.min(text.length, h.startOffset)));
      bounds.add(Math.max(0, Math.min(text.length, h.endOffset)));
    }
    for (const n of nts) {
      bounds.add(Math.max(0, Math.min(text.length, n.startOffset)));
      bounds.add(Math.max(0, Math.min(text.length, n.endOffset)));
    }
    const points = [...bounds].sort((a, b) => a - b);
    const nodes: React.ReactNode[] = [];
    for (let i = 0; i < points.length - 1; i++) {
      const a = points[i];
      const b = points[i + 1];
      if (b <= a) continue;
      const seg = text.slice(a, b);
      const tok = toks.find((t) => t.start <= a && b <= t.end);
      const hl = hls.find((h) => h.startOffset <= a && b <= h.endOffset);
      const note = nts.find((n) => n.startOffset <= a && b <= n.endOffset);
      const cls = cn(
        hl && HL_BG[hl.color],
        note && "underline decoration-coral-400 decoration-dotted decoration-2 underline-offset-4 cursor-pointer",
        tok && "cursor-pointer rounded-sm transition-colors hover:bg-slate-200/60",
        tok && !hl && knownStatusOf(known, tok.word) === "learning" && "bg-sun-50",
        tok && !hl && knownStatusOf(known, tok.word) === "review" && "bg-sun-50",
        tok && !hl && knownStatusOf(known, tok.word) === "mastered" && "bg-leaf-50",
      );
      nodes.push(
        <span
          key={a}
          data-p={p}
          data-s={tok ? tok.start : undefined}
          data-e={tok ? tok.end : undefined}
          className={cls || undefined}
          onClick={tok ? (e) => { setSelection(null); void openWord(tok.word, e.clientX, e.clientY); } : note ? () => setNoteViewer(note!) : undefined}
        >
          {seg}
        </span>,
      );
    }
    return nodes;
  };

  const pct = Math.round(((currentParagraph + 1) / paragraphs.length) * 100);

  return (
    <div className="mx-auto max-w-[65ch] lg:max-w-[75ch]" onMouseUp={captureSelection} onTouchEnd={captureSelection}>
      {/* 头部 */}
      <div className="mb-6">
        <Link href={book ? "/reading?tab=bookshelf" : "/reading"} className="inline-flex items-center gap-1 text-sm text-slate-500 transition hover:text-ocean-600">
          <ArrowLeft className="h-4 w-4" /> {book ? "书架" : "书屿"}
        </Link>
        <h1 className="mt-3 text-[32px] font-bold leading-[1.2] tracking-[-0.01em]">{article.title}</h1>
        <div className="mt-2 flex flex-wrap items-center gap-2 text-xs text-slate-500">
          <Pill tone="ocean">{book ? "书籍" : (SOURCE_NAME[article.source] ?? article.source)}</Pill>
          <Pill tone="slate">{article.topic}</Pill>
          <span>{article.wordCount} 词 · 约 {Math.max(1, Math.round(article.wordCount / 220))} 分钟</span>
          {status === "finished" && <Pill tone="leaf"><CheckCircle2 className="h-3 w-3" /> 已读完</Pill>}
          {syncFailed && <span className="text-coral-600">阅读进度同步失败，将在下次保存时重试</span>}
          {article.url && (
            <a href={article.url} target="_blank" rel="noreferrer" className="text-ocean-600 hover:underline">
              原文 ↗
            </a>
          )}
        </div>
        <div className="mt-3 flex flex-wrap items-center gap-x-4 gap-y-1 rounded-2xl bg-slate-50 px-3 py-2 text-[11px] text-slate-400">
          <span className="inline-flex items-center gap-1"><span className="h-2.5 w-2.5 rounded-sm bg-sun-50 ring-1 ring-sun-200" />学习中/复习中</span>
          <span className="inline-flex items-center gap-1"><span className="h-2.5 w-2.5 rounded-sm bg-leaf-50 ring-1 ring-leaf-200" />已掌握</span>
          <span className="inline-flex items-center gap-1"><span className="h-0.5 w-3 bg-coral-400" />我的笔记</span>
          <span>点词查卡 · 划词高亮/记笔记</span>
        </div>
      </div>

      {/* 正文 */}
      <article className="space-y-[27px] text-[18px] leading-[1.7] text-ink">
        {paragraphs.map((_, i) => (
          <p
            key={i}
            id={`p${i}`}
            data-pi={i}
            ref={(el) => {
              paragraphRefs.current[i] = el;
            }}
            className="min-h-[1.2em]"
          >
            {renderParagraph(i)}
          </p>
        ))}
      </article>
      {/*
        文末留空（Issue #214 纵深防御，非主修复）：让末行在滚到底时能停在悬浮条上方。
        主修复是 atEnd 的 nearBottom 门控——100% 由 Observer 提前触发，只加留空时用户
        仍会在 100% 处停住。留空尺寸：悬浮条 pill 高约 58px（按钮 h-9=36 + py-2.5=20 +
        边框），占用的视口底部区桌面 24+58=82px、手机 72+58=130px（手机 bottom-72px 是
        避开底部导航）；滚到底时末行距视口底 = 留空 + AppShell main 内边距（pb-28=112px，
        md:pb-10=40px），余量桌面 144+40−82=+102px、手机 192+112−130=+174px。
        文章与书籍共用此留空与悬浮条，改动覆盖两种阅读。
      */}
      <div data-testid="reader-bottom-spacer" className="h-48 md:h-36" />

      {/* 底部进度条 */}
      <div className="fixed inset-x-0 bottom-[72px] z-30 flex justify-center px-4 md:bottom-6">
        <div className="flex w-full max-w-md items-center gap-3 rounded-2xl border border-slate-100 bg-white/95 px-4 py-2.5 shadow-lift backdrop-blur">
          <div className="h-2 flex-1 overflow-hidden rounded-full bg-slate-100">
            <div className="h-full rounded-full bg-ocean-500 transition-all duration-500" style={{ width: `${pct}%` }} />
          </div>
          <span className="text-xs tabular-nums text-slate-400">{pct}%</span>
          {book && status !== "finished" ? (
            isLastChapter ? (
              <Button size="sm" disabled={!atEnd || busy} onClick={finish} title={!atEnd ? "读到最后一页才能完成" : undefined}>
                {busy ? "结算中…" : "读完领奖"}
              </Button>
            ) : (
              <Link href={`/books/${book.bookId}/chapters/${book.chapterIndex + 1}`}>
                <Button size="sm" disabled={!atEnd} title={!atEnd ? "读到最后一页才能去下一章" : undefined}>
                  下一章
                </Button>
              </Link>
            )
          ) : initial.deliveryId && status !== "finished" ? (
            <Button size="sm" disabled={!atEnd || busy} onClick={finish} title={!atEnd ? "读到最后一页才能完成" : undefined}>
              {busy ? "结算中…" : "读完领奖"}
            </Button>
          ) : null}
        </div>
      </div>

      {/* 划词工具条 */}
      {selection && (
        <>
          <div className="fixed inset-0 z-40" onClick={clearSel} />
          <div
            className="fixed z-50 flex -translate-x-1/2 -translate-y-full items-center gap-1 rounded-2xl border border-slate-100 bg-white px-2 py-1.5 shadow-lift"
            style={{ left: Math.min(Math.max(selection.x, 130), (typeof window !== "undefined" ? window.innerWidth : 400) - 130), top: selection.y - 8 }}
          >
            {existingHighlight ? (
              <button onClick={eraseHighlight} className="flex h-8 items-center gap-1 rounded-xl px-2.5 text-xs font-medium text-slate-600 hover:bg-slate-100" title="取消高亮">
                <Eraser className="h-4 w-4" /> 取消
              </button>
            ) : (
              (["sun", "leaf", "ocean"] as const).map((c) => (
                <button
                  key={c}
                  onClick={() => void applyHighlight(c)}
                  aria-label={`${c} 高亮`}
                  className={cn("h-6 w-6 rounded-full ring-2 ring-white transition hover:scale-110", HL_DOT[c])}
                />
              ))
            )}
            <span className="mx-0.5 h-5 w-px bg-slate-100" />
            <button onClick={() => openNoteEditor()} className="flex h-8 items-center gap-1 rounded-xl px-2.5 text-xs font-medium text-slate-600 hover:bg-slate-100">
              <NotebookPen className="h-4 w-4" /> 笔记
            </button>
          </div>
        </>
      )}

      {/* 词卡弹层 */}
      {wordPopover && (
        <>
          <div className="fixed inset-0 z-40" onClick={() => setWordPopover(null)} />
          <div
            className="fixed z-50 w-72 -translate-x-1/2 -translate-y-full rounded-2xl border border-slate-100 bg-white p-4 shadow-lift"
            style={{ left: Math.min(Math.max(wordPopover.x, 150), (typeof window !== "undefined" ? window.innerWidth : 400) - 150), top: wordPopover.y - 10 }}
          >
            <div className="flex items-start justify-between gap-2">
              <div className="min-w-0">
                <div className="flex items-center gap-2">
                  <span className="text-lg font-bold leading-tight">{wordPopover.word}</span>
                  {wordPopover.data?.inVocab && <FamiliarityTag proficiency={wordPopover.data.proficiency ?? 0} />}
                </div>
                {wordPopover.data?.phonetic && <div className="mt-0.5 text-xs text-slate-400">{wordPopover.data.phonetic}</div>}
              </div>
              <SpeakButton text={wordPopover.word} size="sm" />
            </div>
            <div className="mt-2 min-h-[40px] text-sm leading-relaxed">
              {wordPopover.loading ? (
                <span className="text-slate-400">查词中…</span>
              ) : wordPopover.data ? (
                <>
                  {meaningLines.length === 0 ? (
                    <>
                      （无释义）
                      {wordPopover.data.meaningLang === "en" && <span className="ml-1 text-[10px] text-slate-400">英英</span>}
                    </>
                  ) : meaningLines.length === 1 ? (
                    <>
                      {(meaningLines[0].pos ?? wordPopover.data.pos) && (
                        <span className="mr-1 text-xs italic text-slate-400">{meaningLines[0].pos ?? wordPopover.data.pos}</span>
                      )}
                      {meaningLines[0].meaning}
                      {wordPopover.data.meaningLang === "en" && <span className="ml-1 text-[10px] text-slate-400">英英</span>}
                    </>
                  ) : (
                    <>
                      {meaningLines.map((line, i) => {
                        // Issue #168 D-8：多行分支首行也用 data.pos 兜底——多行释义且各段
                        // 均无词性时（如手填“公司\n朋友”，data.pos="n."），首行显示词性，
                        // 与单行分支一致；其余行无词性时不重复兜底
                        const pos = line.pos ?? (i === 0 ? popoverPos : null);
                        return (
                          <div key={i}>
                            {pos && <span className="mr-1 text-xs italic text-slate-400">{pos}</span>}
                            {line.meaning}
                          </div>
                        );
                      })}
                      {wordPopover.data.meaningLang === "en" && <span className="ml-1 text-[10px] text-slate-400">英英</span>}
                    </>
                  )}
                </>
              ) : (
                <span className="text-slate-400">词典里没查到，可以在下方手动录入</span>
              )}
            </div>
            {/* 例句（Issue #137）：用户自改例句 + AI 例句缓存，共用展示组件 */}
            {wordPopover.data && (
              <div className="mt-2 space-y-2">
                {wordPopover.data.userExample && (
                  <div className="rounded-2xl bg-slate-50 p-3 text-sm leading-relaxed">
                    <span className="mb-1 inline-block rounded-lg bg-leaf-50 px-1.5 py-0.5 text-[11px] font-medium text-leaf-600">我的例句</span>
                    <p className="text-slate-700">{wordPopover.data.userExample.en}</p>
                    {wordPopover.data.userExample.zh && <p className="mt-0.5 text-slate-500">{wordPopover.data.userExample.zh}</p>}
                  </div>
                )}
                <ExampleSentences examples={wordPopover.data.examples ?? []} />
              </div>
            )}
            <div className="mt-3 flex items-center justify-between">
              {wordPopover.data?.inVocab ? (
                <Pill tone="leaf">已在词库 · {wordPopover.data.status === "mastered" ? "已掌握" : wordPopover.data.status === "new" ? "未学" : "学习中"}</Pill>
              ) : (
                <Button size="sm" variant="soft" icon={<Plus className="h-4 w-4" />} loading={wordPopover.loading && !wordPopover.data} onClick={() => void addWord(wordPopover)} disabled={!wordPopover.data}>
                  收进采集箱
                </Button>
              )}
              <button onClick={() => setWordPopover(null)} className="grid h-8 w-8 place-items-center rounded-full text-slate-400 hover:bg-slate-100">
                <X className="h-4 w-4" />
              </button>
            </div>
          </div>
        </>
      )}

      {/* 笔记编辑器 */}
      <Modal open={!!noteEditor} onClose={() => setNoteEditor(null)} title="记入拾贝笔记">
        {noteEditor && (
          <div className="space-y-4">
            <blockquote className="rounded-2xl bg-slate-50 px-3.5 py-3 text-sm leading-relaxed text-slate-600">{noteEditor.quote}</blockquote>
            <div className="flex flex-wrap gap-1.5">
              {(Object.keys(NOTE_TYPE_LABEL) as NoteType[]).map((t) => (
                <button
                  key={t}
                  onClick={() => setNoteEditor({ ...noteEditor, noteType: t })}
                  className={cn(
                    "rounded-full px-3 py-1.5 text-xs font-medium transition",
                    noteEditor.noteType === t ? "bg-ocean-500 text-white" : "bg-slate-100 text-slate-600 hover:bg-slate-200",
                  )}
                >
                  {NOTE_TYPE_LABEL[t]}
                </button>
              ))}
            </div>
            <textarea
              value={noteEditor.content}
              onChange={(e) => setNoteEditor({ ...noteEditor, content: e.target.value })}
              placeholder="我的理解 / 翻译 / 疑问…（可不填）"
              rows={3}
              className="w-full resize-none rounded-2xl border border-slate-200 px-3.5 py-3 text-sm outline-none transition focus:border-ocean-400"
            />
            <input
              value={noteEditor.tags}
              onChange={(e) => setNoteEditor({ ...noteEditor, tags: e.target.value })}
              placeholder="标签，逗号分隔（如：写作可用, 学术）"
              className="w-full rounded-2xl border border-slate-200 px-3.5 py-2.5 text-sm outline-none transition focus:border-ocean-400"
            />
            {aiEnabled && (noteEditor.noteType === "long_sentence" || noteEditor.noteType === "grammar") && (
              <div>
                {noteEditor.ai ? (
                  <div className="whitespace-pre-wrap rounded-2xl bg-ocean-50/60 px-3.5 py-3 text-sm leading-relaxed text-ink">{noteEditor.ai}</div>
                ) : (
                  <Button size="sm" variant="soft" icon={<Sparkles className="h-4 w-4" />} loading={noteEditor.aiLoading} onClick={() => void runAI()}>
                    AI 拆解长难句
                  </Button>
                )}
              </div>
            )}
            <Button className="w-full" loading={noteEditor.saving} onClick={() => void saveNote()}>
              保存笔记
            </Button>
          </div>
        )}
      </Modal>

      {/* 笔记查看 */}
      <Modal open={!!noteViewer} onClose={() => setNoteViewer(null)} title={noteViewer ? `${NOTE_TYPE_LABEL[noteViewer.noteType]}笔记` : ""}>
        {noteViewer && (
          <div className="space-y-3">
            <blockquote className="rounded-2xl bg-slate-50 px-3.5 py-3 text-sm leading-relaxed text-slate-600">{noteViewer.quote}</blockquote>
            {noteViewer.content && <p className="text-sm leading-relaxed">{noteViewer.content}</p>}
            {noteViewer.aiAnalysis && <div className="whitespace-pre-wrap rounded-2xl bg-ocean-50/60 px-3.5 py-3 text-sm leading-relaxed">{noteViewer.aiAnalysis}</div>}
            {noteViewer.tags.length > 0 && (
              <div className="flex flex-wrap gap-1.5">
                {noteViewer.tags.map((t) => (
                  <Pill key={t} tone="slate">{t}</Pill>
                ))}
              </div>
            )}
            <div className="flex justify-between pt-1">
              <Button size="sm" variant="danger" onClick={() => void removeNote(noteViewer.id)}>
                删除
              </Button>
              <div className="flex gap-1.5">
                {(["familiar", "ok", "forgotten"] as const).map((f) => (
                  <Button
                    key={f}
                    size="sm"
                    variant={noteViewer.familiarity === f ? "primary" : "secondary"}
                    onClick={async () => {
                      const res = book ? await bookNoteFamiliarityAction([noteViewer.id], f) : await noteFamiliarityAction([noteViewer.id], f);
                      if (res.ok) {
                        setNotes((prev) => prev.map((n) => (n.id === noteViewer.id ? { ...n, familiarity: f } : n)));
                        setNoteViewer({ ...noteViewer, familiarity: f });
                      }
                    }}
                  >
                    {f === "familiar" ? "熟悉" : f === "ok" ? "一般" : "遗忘"}
                  </Button>
                ))}
              </div>
            </div>
          </div>
        )}
      </Modal>

      {/* 完成结算卡 */}
      <Modal open={showFinishCard} onClose={() => setShowFinishCard(false)} title="读完了，干得漂亮">
        <div className="space-y-4 text-center">
          <div className="text-5xl">🏝️</div>
          {reward && (
            <p className="text-sm text-slate-600">
              奖励 <span className="font-bold text-sun-600">+{reward.coins} 金币</span> · <span className="font-bold text-ocean-600">+{reward.xp} XP</span>
              {reward.leveledUp && <span className="ml-1 font-bold text-coral-500">升级到 Lv.{reward.level}！</span>}
            </p>
          )}
          <div className="grid grid-cols-3 gap-2 text-sm">
            <div className="rounded-2xl bg-sun-50 py-3">
              <div className="text-lg font-bold text-sun-600">{highlights.length}</div>
              <div className="text-xs text-slate-500">高亮</div>
            </div>
            <div className="rounded-2xl bg-ocean-50 py-3">
              <div className="text-lg font-bold text-ocean-600">{notes.length}</div>
              <div className="text-xs text-slate-500">笔记</div>
            </div>
            <div className="rounded-2xl bg-leaf-50 py-3">
              <div className="text-lg font-bold text-leaf-600">{readMinutes}</div>
              <div className="text-xs text-slate-500">分钟</div>
            </div>
          </div>
          <div className="flex gap-2">
            <Link href="/notes" className="flex-1">
              <Button variant="secondary" className="w-full">看拾贝笔记</Button>
            </Link>
            <Link href={book ? "/reading?tab=bookshelf" : "/reading"} className="flex-1">
              <Button className="w-full">{book ? "回书架" : "回书屿"}</Button>
            </Link>
          </div>
        </div>
      </Modal>
      <ConfirmDialog state={confirm.state} onClose={confirm.close} />
    </div>
  );
}

function knownStatusOf(known: Record<string, string>, word: string): string | undefined {
  const base = baseWord(word);
  return known[base] ?? known[base.replace(/e$/, "")];
}
