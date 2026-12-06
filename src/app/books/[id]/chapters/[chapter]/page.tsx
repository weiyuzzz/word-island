import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { ReaderView } from "@/components/reading/reader-view";
import { aiEnabled } from "@/server/ai";
import { getBookChapterView } from "@/server/books";

export const dynamic = "force-dynamic";
export const metadata: Metadata = { title: "书架 · 阅读" };

export default async function BookChapterPage({ params }: { params: Promise<{ id: string; chapter: string }> }) {
  const { id, chapter } = await params;
  const bookId = Number(id);
  const chapterIndex = Number(chapter);
  if (!Number.isInteger(bookId) || bookId <= 0 || !Number.isInteger(chapterIndex) || chapterIndex < 0) notFound();
  const view = await getBookChapterView(bookId, chapterIndex);
  if (!view) notFound();
  return <ReaderView initial={view} aiEnabled={aiEnabled()} book={view.book} />;
}
