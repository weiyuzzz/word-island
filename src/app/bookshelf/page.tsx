import type { Metadata } from "next";
import { BookshelfView } from "@/components/reading/bookshelf-view";
import { listBooks } from "@/server/books";
import { listUserArticles } from "@/server/user-articles";

export const dynamic = "force-dynamic";
export const metadata: Metadata = { title: "书架 · 整本书慢慢读" };

export default async function BookshelfPage() {
  const [initial, imported] = await Promise.all([listBooks(), listUserArticles()]);
  return <BookshelfView initial={initial} imported={imported} />;
}
