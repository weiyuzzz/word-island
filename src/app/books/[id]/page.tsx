import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";
import { BookOpen, ChevronRight } from "lucide-react";
import { Pill } from "@/components/ui";
import { getBook } from "@/server/books";

export const dynamic = "force-dynamic";
export const metadata: Metadata = { title: "书架 · 章节" };

export default async function BookPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const bookId = Number(id);
  if (!Number.isInteger(bookId) || bookId <= 0) notFound();
  const got = await getBook(bookId);
  if (!got) notFound();
  const { book, chapters } = got;
  // 已读完点“重读全书”应回第 0 章，而非停在最后一章
  const resumeChapter =
    book.progress?.status === "finished" ? 0 : book.progress ? Math.min(book.progress.chapterIndex, book.totalChapters - 1) : 0;
  return (
    <div className="mx-auto max-w-3xl">
      <Link href="/reading?tab=bookshelf" className="text-sm text-slate-500 transition hover:text-ocean-600">
        ← 书架
      </Link>
      <h1 className="mt-3 text-2xl font-bold">{book.title}</h1>
      <div className="mt-2 flex flex-wrap items-center gap-2 text-xs text-slate-500">
        {book.author && <span>{book.author}</span>}
        <Pill tone="slate">{book.totalChapters} 章</Pill>
        <Pill tone="slate">{book.wordCount} 词</Pill>
        {book.progress?.status === "finished" && <Pill tone="leaf">已读完</Pill>}
      </div>
      <div className="mt-4">
        <Link
          href={`/books/${book.id}/chapters/${resumeChapter}`}
          className="inline-flex items-center gap-1 rounded-2xl bg-ocean-500 px-4 py-2.5 text-sm font-medium text-white transition hover:bg-ocean-600"
        >
          <BookOpen className="h-4 w-4" />
          {book.progress ? (book.progress.status === "finished" ? "重读全书" : `继续读 · 第 ${resumeChapter + 1} 章`) : "开始读"}
        </Link>
      </div>
      <ul className="mt-6 space-y-2">
        {chapters.map((c) => (
          <li key={c.index}>
            <Link
              href={`/books/${book.id}/chapters/${c.index}`}
              className="flex items-center justify-between gap-3 rounded-2xl border border-slate-100 bg-white px-4 py-3 text-sm transition hover:border-ocean-200 hover:bg-ocean-50/40"
            >
              <span className="min-w-0">
                <span className="mr-2 text-xs text-slate-400">第 {c.index + 1} 章</span>
                <span className="font-medium">{c.title}</span>
              </span>
              <span className="flex shrink-0 items-center gap-2 text-xs text-slate-400">
                {c.wordCount} 词
                {book.progress && book.progress.chapterIndex === c.index && book.progress.status !== "finished" && <Pill tone="ocean">读到这里</Pill>}
                <ChevronRight className="h-4 w-4" />
              </span>
            </Link>
          </li>
        ))}
      </ul>
    </div>
  );
}
