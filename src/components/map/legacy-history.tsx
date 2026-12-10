import Link from "next/link";
import { getItemDef } from "@/data/items";
import { getRegion } from "@/data/world";
import { dateKey } from "@/lib/utils";
import { getLegacyGameHistory, legacyGameArchived } from "@/server/legacy-game";

const linkStyle = "inline-flex min-h-11 items-center rounded-lg px-3 text-sm font-medium text-ocean-700 hover:bg-ocean-50 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ocean-700";
const expeditionStatus: Record<string, string> = { finished: "已完成", retreated: "已返航", active: "未完成" };
const raidStatus: Record<string, string> = { won: "已守住", lost: "已失守", active: "未完成" };

export async function LegacyHistory({ kind, page }: { kind: "exploration" | "raid"; page: number }) {
  const history = await getLegacyGameHistory(kind, page);
  return (
    <section className="mx-auto max-w-3xl space-y-5" aria-labelledby="history-title">
      <header className="space-y-2">
        <h1 id="history-title" className="text-xl font-bold tracking-tight md:text-2xl">探索与守岛记录</h1>
        {legacyGameArchived() && <p className="text-sm text-slate-600">旧版答题玩法已归档。</p>}
      </header>
      <nav aria-label="记录类型" className="flex flex-wrap gap-1 border-b border-slate-200 pb-2">
        <Link href="/map?history=exploration" aria-current={kind === "exploration" ? "page" : undefined} className={`${linkStyle}${kind === "exploration" ? " bg-ocean-50" : ""}`}>探索记录</Link>
        <Link href="/map?history=raid" aria-current={kind === "raid" ? "page" : undefined} className={`${linkStyle}${kind === "raid" ? " bg-ocean-50" : ""}`}>守岛记录</Link>
        {!legacyGameArchived() && <Link href="/map" className={linkStyle}>返回地图</Link>}
      </nav>

      {history.rows.length === 0 && <p className="py-4 text-sm text-slate-600">这一页没有记录。</p>}
      {history.kind === "exploration" && (
        <ul className="divide-y divide-slate-200">
          {history.rows.map((run) => (
            <li key={run.id} className="py-3">
              <details>
                <summary className="min-h-11 cursor-pointer rounded-lg px-2 py-2 leading-7 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ocean-700">
                  <span className="font-semibold">{getRegion(run.regionKey)?.name ?? run.regionKey}</span>
                  <span className="ml-2 text-sm text-slate-600"><time dateTime={run.startedAt.toISOString()}>{dateKey(run.startedAt)}</time> · {expeditionStatus[run.status] ?? run.status}</span>
                </summary>
                <div className="space-y-2 px-2 py-2 text-sm text-slate-700">
                  <p>事件 {run.resolvedEvents}/{run.totalEvents} · 答对 {run.correct}/{run.answered} · 记录金币 {run.coinsEarned}</p>
                  {Boolean(run.settledCoins) && <p>归档结算 +{run.settledCoins} 金币</p>}
                  {run.refundedTea && <p>归档退回能量茶 1 份</p>}
                  {run.itemsFound.length > 0 && <p className="break-words">获得物品 {run.itemsFound.map((item) => getItemDef(item)?.name ?? item).join("、")}</p>}
                  {run.report.length > 0 && (
                    <ul aria-label="答题记录" className="divide-y divide-slate-100">
                      {run.report.map((word, index) => (
                        <li key={`${word.id}-${index}`} className="break-words py-2">
                          <span lang="en" className="font-medium">{word.word}</span> · {word.meaning} · {word.correct ? "正确" : "错误"}
                        </li>
                      ))}
                    </ul>
                  )}
                </div>
              </details>
            </li>
          ))}
        </ul>
      )}
      {history.kind === "raid" && (
        <ul className="divide-y divide-slate-200">
          {history.rows.map((raid) => (
            <li key={raid.id} className="space-y-1 break-words px-2 py-3">
              <p className="font-semibold"><time dateTime={raid.day}>{raid.day}</time> · {raidStatus[raid.status] ?? raid.status}</p>
              <p className="text-sm text-slate-700">波次 {raid.wavesResolved}/{raid.wavesTotal} · 记录金币 {raid.coinsEarned}</p>
              {Boolean(raid.settledCoins) && <p className="text-sm text-slate-700">归档结算 +{raid.settledCoins} 金币</p>}
            </li>
          ))}
        </ul>
      )}
      {(page > 1 || history.hasNext) && (
        <nav aria-label="记录分页" className="flex flex-wrap gap-2">
          {page > 1 && <Link className={linkStyle} href={`/map?history=${kind}&page=${page - 1}`}>上一页</Link>}
          {history.hasNext && <Link className={linkStyle} href={`/map?history=${kind}&page=${page + 1}`}>下一页</Link>}
        </nav>
      )}
    </section>
  );
}
