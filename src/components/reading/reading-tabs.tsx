"use client";

import Link from "next/link";
import { cn } from "@/lib/utils";

export type ReadingTab = "articles" | "bookshelf";

/**
 * 书屿 · 视图切换（Issue #205）：阅读文章 / 书架分段按键。
 * tab 由 URL 参数驱动（/reading 与 /reading?tab=bookshelf），点按即切换。
 */
export function ReadingTabs({ tab }: { tab: ReadingTab }) {
  const tabs: { key: ReadingTab; label: string; href: string }[] = [
    { key: "articles", label: "阅读文章", href: "/reading" },
    { key: "bookshelf", label: "书架", href: "/reading?tab=bookshelf" },
  ];
  return (
    <div className="inline-flex rounded-2xl bg-white p-1 shadow-soft">
      {tabs.map((t) => (
        <Link
          key={t.key}
          href={t.href}
          className={cn("rounded-xl px-4 py-2 text-sm font-medium transition", tab === t.key ? "bg-ocean-500 text-white" : "text-slate-500 hover:bg-slate-100")}
        >
          {t.label}
        </Link>
      ))}
    </div>
  );
}
