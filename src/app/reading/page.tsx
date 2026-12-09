import type { Metadata } from "next";
import { BookshelfView } from "@/components/reading/bookshelf-view";
import { ReadingTabs, type ReadingTab } from "@/components/reading/reading-tabs";
import { ReadingTodayView } from "@/components/reading/reading-today";
import { listBooks } from "@/server/books";
import { getReadingToday, listPastRecommended, READING_REWARD } from "@/server/reading";
import { listUserArticles } from "@/server/user-articles";

export const dynamic = "force-dynamic";

/**
 * 书屿 · 双视图（Issue #205）：书架不再是一级导航，收进书屿页内用
 * 顶部分段按键切换。tab 由 URL 参数驱动（?tab=bookshelf），默认阅读文章，
 * 深链、刷新、返回都正常；/bookshelf 重定向到书架切换页。
 */
function activeTab(params: Record<string, string | string[] | undefined>): ReadingTab {
  return params.tab === "bookshelf" ? "bookshelf" : "articles";
}

export async function generateMetadata({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }): Promise<Metadata> {
  const params = await searchParams;
  return activeTab(params) === "bookshelf" ? { title: "书屿 · 书架" } : { title: "书屿 · 每日阅读" };
}

async function ArticlesTab() {
  const initial = await getReadingToday();
  return <ReadingTodayView initial={initial} rewardCoins={READING_REWARD.coins} />;
}

async function BookshelfTab() {
  const [initial, imported, pastRecommended] = await Promise.all([listBooks(), listUserArticles(), listPastRecommended()]);
  return <BookshelfView initial={initial} imported={imported} pastRecommended={pastRecommended} />;
}

export default async function ReadingPage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const params = await searchParams;
  const tab = activeTab(params);
  return (
    <div className="space-y-5">
      <ReadingTabs tab={tab} />
      {tab === "bookshelf" ? <BookshelfTab /> : <ArticlesTab />}
    </div>
  );
}
