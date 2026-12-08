"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useRef, useState } from "react";
import { BookOpen, CheckCircle2, ChevronRight, Library, Plus, Trash2 } from "lucide-react";
import { Button, Pill, useToast } from "@/components/ui";
import { cn } from "@/lib/utils";
import { createBookAction, deleteBookAction, importUserArticleFileAction, importUserArticleTextAction, importUserArticleUrlAction } from "@/server/actions";
import type { BookBrief } from "@/server/books";
import type { PastRecommendedItem } from "@/server/reading";
import type { UserArticleBrief } from "@/server/user-articles";

/**
 * 书架（Issue #126）：独立通道，与每日文章名额分开。
 * 列表展示自己的书 + 系统书；粘贴 TXT 或上传 .txt/.epub 创建；断点续读。
 */

function progressPct(b: BookBrief): number {
  const p = b.progress;
  if (!p) return 0;
  if (p.status === "finished") return 100;
  if (b.totalChapters <= 0) return 0;
  return Math.min(99, Math.round((p.chapterIndex / b.totalChapters) * 100));
}

function arrayBufferToBase64(buf: ArrayBuffer): string {
  const bytes = new Uint8Array(buf);
  let bin = "";
  const CHUNK = 0x8000;
  for (let i = 0; i < bytes.length; i += CHUNK) {
    bin += String.fromCharCode(...bytes.subarray(i, i + CHUNK));
  }
  return btoa(bin);
}

export function BookshelfView({ initial, imported, pastRecommended }: { initial: BookBrief[]; imported: UserArticleBrief[]; pastRecommended: PastRecommendedItem[] }) {
  const router = useRouter();
  const toast = useToast();
  const [showForm, setShowForm] = useState(false);
  const [title, setTitle] = useState("");
  const [author, setAuthor] = useState("");
  const [format, setFormat] = useState<"txt" | "epub">("txt");
  const [text, setText] = useState("");
  const [epubBase64, setEpubBase64] = useState("");
  const [fileName, setFileName] = useState("");
  const [creating, setCreating] = useState(false);
  const [confirmDeleteId, setConfirmDeleteId] = useState<number | null>(null);
  const fileRef = useRef<HTMLInputElement>(null);

  // ---------- 用户导入文章（Issue #125） ----------
  const [showImport, setShowImport] = useState(false);
  const [importMode, setImportMode] = useState<"text" | "url" | "file">("text");
  const [importTitle, setImportTitle] = useState("");
  const [importText, setImportText] = useState("");
  const [importUrl, setImportUrl] = useState("");
  const [importFileName, setImportFileName] = useState("");
  const [importFileText, setImportFileText] = useState("");
  const [importing, setImporting] = useState(false);
  const importFileRef = useRef<HTMLInputElement>(null);

  const onImportFile = async (file: File | undefined) => {
    if (!file) return;
    setImportFileName(file.name);
    setImportFileText(await file.text());
    if (!importTitle.trim()) setImportTitle(file.name.replace(/\.(txt|md)$/i, ""));
  };

  const doImport = async () => {
    setImporting(true);
    try {
      if (importMode === "text") {
        if (!importTitle.trim()) {
          toast({ kind: "error", title: "请先填标题" });
          return;
        }
        if (!importText.trim()) {
          toast({ kind: "error", title: "请先粘贴文章内容" });
          return;
        }
        const res = await importUserArticleTextAction({ title: importTitle.trim(), text: importText });
        if (!res.ok) {
          toast({ kind: "error", title: "导入失败", description: res.error });
          return;
        }
        toast({ kind: "success", title: "已导入，可在下方打开阅读" });
      } else if (importMode === "url") {
        if (!importUrl.trim()) {
          toast({ kind: "error", title: "请先粘贴文章链接" });
          return;
        }
        const res = await importUserArticleUrlAction(importUrl.trim());
        if (!res.ok) {
          toast({ kind: "error", title: "导入失败", description: res.error });
          return;
        }
        toast({ kind: "success", title: "已从链接导入，可在下方打开阅读" });
      } else {
        if (!importFileName) {
          toast({ kind: "error", title: "请先选择一个 .txt / .md 文件" });
          return;
        }
        const res = await importUserArticleFileAction({ filename: importFileName, title: importTitle.trim() || undefined, text: importFileText });
        if (!res.ok) {
          toast({ kind: "error", title: "导入失败", description: res.error });
          return;
        }
        toast({ kind: "success", title: "已从文件导入，可在下方打开阅读" });
      }
      setImportTitle("");
      setImportText("");
      setImportUrl("");
      setImportFileName("");
      setImportFileText("");
      setShowImport(false);
      router.refresh();
    } finally {
      setImporting(false);
    }
  };

  const onFile = async (file: File | undefined) => {
    if (!file) return;
    setFileName(file.name);
    if (file.name.toLowerCase().endsWith(".epub")) {
      setFormat("epub");
      setEpubBase64(arrayBufferToBase64(await file.arrayBuffer()));
      setText("");
    } else {
      setFormat("txt");
      setText(await file.text());
      setEpubBase64("");
    }
    if (!title.trim()) setTitle(file.name.replace(/\.(txt|epub)$/i, ""));
  };

  const create = async () => {
    if (!title.trim()) {
      toast({ kind: "error", title: "请先填书名" });
      return;
    }
    const content = format === "epub" ? epubBase64 : text;
    if (!content.trim()) {
      toast({ kind: "error", title: format === "epub" ? "请先选择一个 .epub 文件" : "请先粘贴或上传 TXT 文本" });
      return;
    }
    setCreating(true);
    const res = await createBookAction({ title: title.trim(), author: author.trim() || undefined, format, content });
    setCreating(false);
    if (!res.ok) {
      toast({ kind: "error", title: "创建失败", description: res.error });
      return;
    }
    toast({ kind: "success", title: `已上架，共 ${res.data.chapterCount} 章` });
    setShowForm(false);
    setTitle("");
    setAuthor("");
    setText("");
    setEpubBase64("");
    setFileName("");
    router.refresh();
  };

  const remove = async (id: number) => {
    const res = await deleteBookAction(id);
    setConfirmDeleteId(null);
    if (!res.ok) {
      toast({ kind: "error", title: "删除失败", description: res.error });
      return;
    }
    toast({ kind: "success", title: "已下架" });
    router.refresh();
  };

  return (
    <div className="mx-auto max-w-3xl">
      <div className="mb-6 flex items-end justify-between gap-3">
        <div>
          <h1 className="text-2xl font-bold">书架</h1>
          <p className="mt-1 text-sm text-slate-500">整本书慢慢读，断点续读；不占每日文章名额。</p>
        </div>
        <Button icon={<Plus className="h-4 w-4" />} onClick={() => setShowForm((v) => !v)}>
          {showForm ? "收起" : "导入我的书"}
        </Button>
      </div>

      {showForm && (
        <div className="mb-6 space-y-3 rounded-2xl border border-slate-100 bg-white p-4 shadow-soft">
          <input
            value={title}
            onChange={(e) => setTitle(e.target.value)}
            placeholder="书名（必填）"
            className="w-full rounded-2xl border border-slate-200 px-3.5 py-2.5 text-sm outline-none transition focus:border-ocean-400"
          />
          <input
            value={author}
            onChange={(e) => setAuthor(e.target.value)}
            placeholder="作者（可选）"
            className="w-full rounded-2xl border border-slate-200 px-3.5 py-2.5 text-sm outline-none transition focus:border-ocean-400"
          />
          <div className="flex items-center gap-2">
            <input ref={fileRef} type="file" accept=".txt,.epub" className="hidden" onChange={(e) => void onFile(e.target.files?.[0])} />
            <Button size="sm" variant="secondary" onClick={() => fileRef.current?.click()}>
              选择 .txt / .epub 文件
            </Button>
            {fileName && <span className="truncate text-xs text-slate-500">{fileName}</span>}
          </div>
          {format === "txt" && (
            <textarea
              value={text}
              onChange={(e) => setText(e.target.value)}
              placeholder="或直接粘贴 TXT 全文（有“第 X 章”标题按标题切章，无标题按长度切章）"
              rows={8}
              className="w-full resize-y rounded-2xl border border-slate-200 px-3.5 py-3 text-sm outline-none transition focus:border-ocean-400"
            />
          )}
          {format === "epub" && <p className="text-xs text-slate-500">EPUB 按原书 spine 章节结构切章，标题与顺序保持不变。</p>}
          <Button className="w-full" loading={creating} onClick={() => void create()}>
            上架
          </Button>
        </div>
      )}

      {initial.length === 0 ? (
        <div className="rounded-2xl border border-dashed border-slate-200 bg-white/60 px-4 py-12 text-center">
          <Library className="mx-auto h-8 w-8 text-slate-300" />
          <p className="mt-3 text-sm text-slate-500">书架还是空的，上架第一本英文书开始读吧。</p>
        </div>
      ) : (
        <ul className="space-y-3">
          {initial.map((b) => {
            const pct = progressPct(b);
            // 已读完点“重读”应回第 0 章，而非停在最后一章
            const resumeChapter = b.progress?.status === "finished" ? 0 : b.progress ? Math.min(b.progress.chapterIndex, b.totalChapters - 1) : 0;
            return (
              <li key={b.id} className="rounded-2xl border border-slate-100 bg-white p-4 shadow-soft">
                <div className="flex items-start gap-3">
                  <span className="grid h-11 w-11 shrink-0 place-items-center rounded-2xl bg-ocean-50 text-ocean-600">
                    <BookOpen className="h-5 w-5" />
                  </span>
                  <div className="min-w-0 flex-1">
                    <Link href={`/books/${b.id}`} className="block truncate font-semibold hover:text-ocean-600">
                      {b.title}
                    </Link>
                    <div className="mt-1 flex flex-wrap items-center gap-2 text-xs text-slate-500">
                      {b.author && <span>{b.author}</span>}
                      <Pill tone="slate">{b.totalChapters} 章</Pill>
                      <Pill tone="slate">{b.wordCount} 词</Pill>
                      {!b.ownedByMe && <Pill tone="ocean">系统书</Pill>}
                      {b.recommended && <Pill tone="sun">推荐</Pill>}
                      {b.progress?.status === "finished" && <Pill tone="leaf">已读完</Pill>}
                      {b.progress && b.progress.status !== "finished" && <span>读到第 {b.progress.chapterIndex + 1} 章</span>}
                    </div>
                    <div className="mt-2 h-1.5 w-full overflow-hidden rounded-full bg-slate-100">
                      <div className={cn("h-full rounded-full", pct >= 100 ? "bg-leaf-500" : "bg-ocean-500")} style={{ width: `${pct}%` }} />
                    </div>
                  </div>
                  <div className="flex shrink-0 flex-col items-end gap-2">
                    <Link href={`/books/${b.id}/chapters/${resumeChapter}`}>
                      <Button size="sm" icon={<ChevronRight className="h-4 w-4" />}>
                        {b.progress ? (b.progress.status === "finished" ? "重读" : "继续读") : "开始读"}
                      </Button>
                    </Link>
                    {b.ownedByMe && (
                      <button
                        onClick={() => (confirmDeleteId === b.id ? void remove(b.id) : setConfirmDeleteId(b.id))}
                        className="inline-flex items-center gap-1 rounded-xl px-2 py-1 text-xs text-slate-400 transition hover:bg-coral-50 hover:text-coral-600"
                      >
                        <Trash2 className="h-3.5 w-3.5" />
                        {confirmDeleteId === b.id ? "确认下架？" : "下架"}
                      </button>
                    )}
                  </div>
                </div>
              </li>
            );
          })}
        </ul>
      )}

      {/* ---------- 用户导入文章（Issue #125）：仅本人可见，不进入公共库 ---------- */}
      <div className="mb-6 mt-10 flex items-end justify-between gap-3">
        <div>
          <h2 className="text-xl font-bold">用户导入文章</h2>
          <p className="mt-1 text-sm text-slate-500">粘贴文本、贴链接抓取或上传 TXT / MD；单篇 ≤ 20000 字符，一次导入一篇，仅本人可见。</p>
        </div>
        <Button icon={<Plus className="h-4 w-4" />} onClick={() => setShowImport((v) => !v)}>
          {showImport ? "收起" : "导入文章"}
        </Button>
      </div>

      {showImport && (
        <div className="mb-6 space-y-3 rounded-2xl border border-slate-100 bg-white p-4 shadow-soft">
          <div className="flex gap-2">
            {(
              [
                ["text", "粘贴文本"],
                ["url", "贴链接"],
                ["file", "上传文件"],
              ] as const
            ).map(([mode, label]) => (
              <button
                key={mode}
                onClick={() => setImportMode(mode)}
                className={cn(
                  "rounded-xl px-3 py-1.5 text-sm transition",
                  importMode === mode ? "bg-ocean-500 text-white" : "bg-slate-100 text-slate-600 hover:bg-slate-200",
                )}
              >
                {label}
              </button>
            ))}
          </div>
          {importMode !== "url" && (
            <input
              value={importTitle}
              onChange={(e) => setImportTitle(e.target.value)}
              placeholder={importMode === "file" ? "标题（可选，默认用文件名）" : "标题（必填）"}
              className="w-full rounded-2xl border border-slate-200 px-3.5 py-2.5 text-sm outline-none transition focus:border-ocean-400"
            />
          )}
          {importMode === "text" && (
            <textarea
              value={importText}
              onChange={(e) => setImportText(e.target.value)}
              placeholder="粘贴文章正文（段落之间空一行，单篇 ≤ 20000 字符）"
              rows={8}
              className="w-full resize-y rounded-2xl border border-slate-200 px-3.5 py-3 text-sm outline-none transition focus:border-ocean-400"
            />
          )}
          {importMode === "url" && (
            <input
              value={importUrl}
              onChange={(e) => setImportUrl(e.target.value)}
              placeholder="粘贴文章链接（https://…，仅抓取公开网页正文）"
              className="w-full rounded-2xl border border-slate-200 px-3.5 py-2.5 text-sm outline-none transition focus:border-ocean-400"
            />
          )}
          {importMode === "file" && (
            <div className="flex items-center gap-2">
              <input
                ref={importFileRef}
                type="file"
                accept=".txt,.md"
                className="hidden"
                onChange={(e) => void onImportFile(e.target.files?.[0])}
              />
              <Button size="sm" variant="secondary" onClick={() => importFileRef.current?.click()}>
                选择 .txt / .md 文件
              </Button>
              {importFileName && <span className="truncate text-xs text-slate-500">{importFileName}</span>}
            </div>
          )}
          <Button className="w-full" loading={importing} onClick={() => void doImport()}>
            导入
          </Button>
        </div>
      )}

      {imported.length === 0 ? (
        <div className="rounded-2xl border border-dashed border-slate-200 bg-white/60 px-4 py-8 text-center">
          <p className="text-sm text-slate-500">还没有导入的文章，从上方导入自己想读的内容吧。</p>
        </div>
      ) : (
        <ul className="space-y-3">
          {imported.map((a) => (
            <li key={a.id} className="rounded-2xl border border-slate-100 bg-white p-4 shadow-soft">
              <div className="flex items-start gap-3">
                <span className="grid h-11 w-11 shrink-0 place-items-center rounded-2xl bg-ocean-50 text-ocean-600">
                  <BookOpen className="h-5 w-5" />
                </span>
                <div className="min-w-0 flex-1">
                  <Link href={`/reading/${a.id}`} className="block truncate font-semibold hover:text-ocean-600">
                    {a.title}
                  </Link>
                  <div className="mt-1 flex flex-wrap items-center gap-2 text-xs text-slate-500">
                    {a.author && <span>{a.author}</span>}
                    <Pill tone="slate">{a.wordCount} 词</Pill>
                    <Pill tone="slate">难度 {a.level}</Pill>
                    {a.progress?.status === "finished" ? (
                      <Pill tone="leaf">已读完</Pill>
                    ) : a.progress && a.progress.progressParagraph > 0 ? (
                      <span>读到第 {a.progress.progressParagraph + 1} 段</span>
                    ) : (
                      <span>未读</span>
                    )}
                  </div>
                </div>
                <Link href={`/reading/${a.id}`} className="shrink-0">
                  <Button size="sm" icon={<ChevronRight className="h-4 w-4" />}>
                    {a.progress ? "继续读" : "开始读"}
                  </Button>
                </Link>
              </div>
            </li>
          ))}
        </ul>
      )}

      {/* ---------- 往期推荐文章（Issue #129）：往期投递 + 被「换一篇」换掉的文章，不删除 ---------- */}
      <div className="mb-6 mt-10 flex items-end justify-between gap-3">
        <div>
          <h2 className="text-xl font-bold">往期推荐文章</h2>
          <p className="mt-1 text-sm text-slate-500">以前推荐过的文章都在这里，换掉的也不会删。</p>
        </div>
      </div>

      {pastRecommended.length === 0 ? (
        <div className="rounded-2xl border border-dashed border-slate-200 bg-white/60 px-4 py-8 text-center">
          <p className="text-sm text-slate-500">还没有往期推荐文章，明天推荐更新后这里会出现旧文章。</p>
        </div>
      ) : (
        <ul className="space-y-3">
          {pastRecommended.map((h) => (
            <li key={`${h.origin}-${h.id}`} className="rounded-2xl border border-slate-100 bg-white p-4 shadow-soft">
              <Link href={`/reading/${h.article.id}`} className="flex items-center gap-3 transition hover:bg-slate-50">
                {h.status === "finished" ? <CheckCircle2 className="h-4 w-4 shrink-0 text-leaf-500" /> : <div className="h-4 w-4 shrink-0 rounded-full border-2 border-slate-200" />}
                <div className="min-w-0 flex-1">
                  <div className="truncate text-sm font-medium">{h.article.title}</div>
                  <div className="mt-0.5 flex flex-wrap items-center gap-2 text-xs text-slate-400">
                    <span>{h.deliverDate}</span>
                    <span>·</span>
                    <span>{h.slot === "deep" ? "精读" : h.slot === "broad" ? "泛读" : "热读"}</span>
                    <span>·</span>
                    <span>{h.article.wordCount} 词</span>
                  </div>
                </div>
                {h.origin === "replaced" ? <Pill tone="slate">已替换</Pill> : h.status === "reading" ? <Pill tone="sun">在读</Pill> : null}
              </Link>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
