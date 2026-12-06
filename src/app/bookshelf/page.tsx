import type { Metadata } from "next";
import { BookshelfView } from "@/components/reading/bookshelf-view";
import { listBooks } from "@/server/books";

export const dynamic = "force-dynamic";
export const metadata: Metadata = { title: "书架 · 整本书慢慢读" };

export default async function BookshelfPage() {
  const initial = await listBooks();
  return <BookshelfView initial={initial} />;
}
