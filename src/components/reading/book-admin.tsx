"use client";

import { useRef, useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import { BookOpen, Library, Plus, Star, Trash2 } from "lucide-react";
import { Button, Card, Pill, useToast } from "@/components/ui";
import { cn } from "@/lib/utils";
import { createSystemBookAction, deleteBookAction, setBookRecommendedAction } from "@/server/actions";
import type { SystemBookRow } from "@/server/books";

/**
 * 书架 · 系统书管理（Issue #128，仅管理员）：
 * 推书（粘贴 TXT 或上传 .txt/.epub，可标推荐）+ 系统书列表（推荐开关 / 下架）。
 * 推的书 userId 为 NULL，所有用户可见；推荐的书在书架里置顶。
 */

function arrayBufferToBase64(buf: ArrayBuffer): string {
  const bytes = new Uint8Array(buf);
  let bin = "";
  const CHUNK = 0x8000;
  for (let i = 0; i < bytes.length; i += CHUNK) {
    bin += String.fromCharCode(...bytes.subarray(i, i + CHUNK));
  }
  return btoa(bin);
}

export function BookAdminCard({ systemBooks }: { systemBooks: SystemBookRow[] }) {
  const toast = useToast();
  const router = useRouter();
  const [pending, startTransition] = useTransition();
  const [showForm, setShowForm] = useState(false);
  const [title, setTitle] = useState("");
  const [author, setAuthor] = useState("");
  const [format, setFormat] = useState<"txt" | "epub">("txt");
  const [text, setText] = useState("");
  const [epubBase64, setEpubBase64] = useState("");
  const [fileName, setFileName] = useState("");
  const [recommended, setRecommended] = useState(false);
  const [creating, setCreating] = useState(false);
  const [confirmDeleteId, setConfirmDeleteId] = useState<number | null>(null);
  const fileRef = useRef<HTMLInputElement>(null);

  const onFile = async (file: File | undefined) => {
    if (!file) return;
    // accept 只是浏览器提示，可绕过；非 .txt/.epub 在此拦下，别读出乱码再切章
    if (!/\.(txt|epub)$/i.test(file.name)) {
      toast({ kind: "error", title: "只支持 .txt / .epub 文件" });
      return;
    }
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

  const create = () => {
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
    startTransition(async () => {
      const res = await createSystemBookAction({ title: title.trim(), author: author.trim() || undefined, format, content, recommended });
      setCreating(false);
      if (!res.ok) {
        toast({ kind: "error", title: "推书失败", description: res.error });
        return;
      }
      toast({ kind: "success", title: res.data.skipped ? `「${title.trim()}」已在架，本次未重复上架` : `已上架，共 ${res.data.chapterCount} 章` });
      setShowForm(false);
      setTitle("");
      setAuthor("");
      setText("");
      setEpubBase64("");
      setFileName("");
      setRecommended(false);
      router.refresh();
    });
  };

  const toggleRecommended = (b: SystemBookRow) => {
    startTransition(async () => {
      const res = await setBookRecommendedAction({ bookId: b.id, recommended: !b.recommended });
      if (!res.ok) {
        toast({ kind: "error", title: "设置失败", description: res.error });
        return;
      }
      toast({ kind: "success", title: b.recommended ? `已取消「${b.title}」的推荐` : `已把「${b.title}」标为推荐` });
      router.refresh();
    });
  };

  const remove = (id: number, bookTitle: string) => {
    setConfirmDeleteId(null);
    startTransition(async () => {
      const res = await deleteBookAction(id);
      if (!res.ok) {
        toast({ kind: "error", title: "下架失败", description: res.error });
        return;
      }
      toast({ kind: "success", title: `已下架「${bookTitle}」` });
      router.refresh();
    });
  };

  return (
    <Card className="space-y-4 p-5">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <div className="text-sm font-semibold">书架 · 系统书</div>
          <p className="mt-1 text-xs text-slate-500">
            推的书全站可见；标推荐的书在书架里置顶。默认内置 8 本公版书用种子脚本写入，不在这里重复推。
          </p>
        </div>
        <Button size="sm" variant="soft" icon={<Plus className="h-4 w-4" />} disabled={pending} onClick={() => setShowForm((v) => !v)}>
          {showForm ? "收起" : "推书上架"}
        </Button>
      </div>

      {showForm && (
        <div className="space-y-3 rounded-2xl bg-slate-50 p-3.5">
          <input
            value={title}
            onChange={(e) => setTitle(e.target.value)}
            placeholder="书名（必填；与已在架的系统书同名时不重复上架）"
            className="w-full rounded-xl border border-slate-200 bg-white px-3 py-2.5 text-sm outline-none transition focus:border-ocean-400"
          />
          <input
            value={author}
            onChange={(e) => setAuthor(e.target.value)}
            placeholder="作者（可选）"
            className="w-full rounded-xl border border-slate-200 bg-white px-3 py-2.5 text-sm outline-none transition focus:border-ocean-400"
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
              rows={6}
              className="w-full resize-y rounded-xl border border-slate-200 bg-white px-3 py-2 text-sm outline-none transition focus:border-ocean-400"
            />
          )}
          {format === "epub" && <p className="text-xs text-slate-500">EPUB 按原书 spine 章节结构切章，标题与顺序保持不变。</p>}
          <label className="flex cursor-pointer items-center gap-2 text-sm text-slate-600">
            <input type="checkbox" checked={recommended} onChange={(e) => setRecommended(e.target.checked)} className="h-4 w-4 accent-amber-500" />
            标为推荐（书架里置顶）
          </label>
          <Button className="w-full" loading={creating} disabled={!title.trim()} onClick={create}>
            上架
          </Button>
        </div>
      )}

      {systemBooks.length === 0 ? (
        <div className="rounded-2xl border border-dashed border-slate-200 bg-white/60 px-4 py-8 text-center">
          <Library className="mx-auto h-8 w-8 text-slate-300" />
          <p className="mt-3 text-sm text-slate-500">还没有系统书。先在服务器上跑种子脚本写入默认 8 本，或从上方推书上架。</p>
        </div>
      ) : (
        <ul className="space-y-2">
          {systemBooks.map((b) => (
            <li key={b.id} className="flex flex-wrap items-center gap-2 rounded-2xl border border-slate-100 bg-white p-3">
              <span className="grid h-9 w-9 shrink-0 place-items-center rounded-xl bg-ocean-50 text-ocean-600">
                <BookOpen className="h-4 w-4" />
              </span>
              <div className="min-w-0 flex-1">
                <div className="truncate text-sm font-semibold">{b.title}</div>
                <div className="mt-0.5 flex flex-wrap items-center gap-2 text-xs text-slate-500">
                  {b.author && <span>{b.author}</span>}
                  <Pill tone="slate">{b.totalChapters} 章</Pill>
                  <Pill tone="slate">{b.wordCount} 词</Pill>
                  {b.recommended && <Pill tone="sun">推荐</Pill>}
                </div>
              </div>
              <button
                onClick={() => toggleRecommended(b)}
                disabled={pending}
                className={cn(
                  "inline-flex items-center gap-1 rounded-xl px-2.5 py-1.5 text-xs font-medium transition",
                  b.recommended ? "bg-amber-50 text-amber-600 hover:bg-amber-100" : "bg-slate-100 text-slate-500 hover:bg-slate-200",
                )}
              >
                <Star className={cn("h-3.5 w-3.5", b.recommended && "fill-amber-500 text-amber-500")} />
                {b.recommended ? "已推荐" : "标推荐"}
              </button>
              <button
                onClick={() => (confirmDeleteId === b.id ? remove(b.id, b.title) : setConfirmDeleteId(b.id))}
                disabled={pending}
                className="inline-flex items-center gap-1 rounded-xl px-2 py-1.5 text-xs text-slate-400 transition hover:bg-coral-50 hover:text-coral-600"
              >
                <Trash2 className="h-3.5 w-3.5" />
                {confirmDeleteId === b.id ? "确认下架？" : "下架"}
              </button>
            </li>
          ))}
        </ul>
      )}
    </Card>
  );
}
