import type { Metadata } from "next";
import { headers } from "next/headers";
import { Apple, Download, Monitor } from "lucide-react";
import { cn } from "@/lib/utils";
import { COLLECT_RELEASES_API, COLLECT_RELEASES_URL } from "@/lib/collect-download";

export const dynamic = "force-dynamic";
export const metadata: Metadata = { title: "下载 Collect" };

const RELEASES_URL = COLLECT_RELEASES_URL;
const LATEST_API = COLLECT_RELEASES_API;

/** 版本号不硬编：读 GitHub 最新 Release 的 tag_name，失败时显示“最新版”兜底 */
async function latestTag(): Promise<string | null> {
  try {
    const res = await fetch(LATEST_API, { next: { revalidate: 3600 } });
    if (!res.ok) return null;
    const data = (await res.json()) as { tag_name?: string };
    return typeof data.tag_name === "string" && data.tag_name ? data.tag_name : null;
  } catch {
    return null;
  }
}

function recommendedOs(userAgent: string): "mac" | "windows" | null {
  const ua = userAgent.toLowerCase();
  if (ua.includes("mac os") || ua.includes("macintosh")) return "mac";
  if (ua.includes("windows")) return "windows";
  return null;
}

const MAC_STEPS = [
  "下载 .dmg 安装包，双击打开，把 Collect 拖进「应用程序」",
  "首次打开提示“无法验证开发者”时：系统设置 → 隐私与安全性 → 仍要打开",
  "打开 Collect，输入 Word Island 账号密码登录，即自动绑定",
];

const WIN_STEPS = [
  "下载 .exe 安装包，双击运行安装向导",
  "出现 SmartScreen 提示时：点「更多信息」→「仍要运行」",
  "打开 Collect，输入 Word Island 账号密码登录，即自动绑定",
];

/**
 * 下载页（Issue #115）：Mac / Windows 两张卡片，按访问设备自动推荐；
 * 下载按钮走同站 /api/download/collect 代理 GitHub 最新版附件直接下载，
 * 安装包不存在树莓派上；“查看全部版本”仍链 GitHub Releases。
 */
export default async function DownloadPage() {
  const ua = (await headers()).get("user-agent") ?? "";
  const recommended = recommendedOs(ua);
  const tag = await latestTag();
  const version = tag ?? "最新版";

  const cards = [
    {
      key: "mac" as const,
      icon: Apple,
      name: "macOS",
      file: "Collect for Mac（.dmg）",
      steps: MAC_STEPS,
    },
    {
      key: "windows" as const,
      icon: Monitor,
      name: "Windows",
      file: "Collect for Windows（.exe）",
      steps: WIN_STEPS,
    },
  ];

  return (
    <div className="mx-auto max-w-3xl space-y-5">
      <div>
        <h1 className="text-2xl font-bold tracking-tight">下载 Collect</h1>
        <p className="mt-1 text-sm text-slate-500">Word Island 官方采集应用：在任意地方划词采集，单词同步到采集箱，审核后批量导入词库。当前版本：{version}</p>
      </div>

      <div className="grid gap-4 md:grid-cols-2">
        {cards.map((card) => {
          const isRecommended = recommended === card.key;
          return (
            <section
              key={card.key}
              className={cn(
                "rounded-3xl border bg-white p-5",
                isRecommended ? "border-ocean-400 shadow-lift ring-2 ring-ocean-200" : "border-slate-100",
              )}
            >
              <div className="flex items-center justify-between">
                <div className="flex items-center gap-2.5">
                  <span className={cn("grid h-10 w-10 place-items-center rounded-2xl", isRecommended ? "bg-ocean-500 text-white" : "bg-slate-100 text-slate-500")}>
                    <card.icon className="h-5 w-5" />
                  </span>
                  <div>
                    <h2 className="font-bold">{card.name}</h2>
                    <p className="text-xs text-slate-400">{card.file}</p>
                  </div>
                </div>
                {isRecommended && <span className="rounded-full bg-ocean-500 px-2.5 py-1 text-[11px] font-semibold text-white">推荐</span>}
              </div>
              <ol className="mt-4 space-y-2 text-sm leading-relaxed text-slate-600">
                {card.steps.map((step, i) => (
                  <li key={i} className="flex gap-2">
                    <span className="grid h-5 w-5 shrink-0 place-items-center rounded-full bg-ocean-50 text-[11px] font-bold text-ocean-600">{i + 1}</span>
                    <span>{step}</span>
                  </li>
                ))}
              </ol>
              <a
                href={`/api/download/collect?os=${card.key}`}
                className={cn(
                  "mt-5 inline-flex h-11 w-full items-center justify-center gap-2 rounded-2xl text-sm font-semibold transition",
                  isRecommended ? "bg-ocean-500 text-white hover:bg-ocean-600" : "border border-slate-200 bg-white text-ink hover:bg-slate-50",
                )}
              >
                <Download className="h-4 w-4" /> 下载 {card.name} 版
              </a>
            </section>
          );
        })}
      </div>

      <section className="rounded-3xl border border-slate-100 bg-white p-5">
        <h2 className="font-bold">更新日志</h2>
        <p className="mt-1 text-sm leading-relaxed text-slate-500">
          每个版本的更新内容见 GitHub Releases 页。Collect 与 Word Island 账号绑定后同步采集箱；一台设备一个令牌，每账号最多绑定 5 台设备，可在
          <a href="/devices" className="font-medium text-ocean-600 hover:underline">
            已授权设备
          </a>
          里查看与撤销。
        </p>
        <a href={RELEASES_URL} target="_blank" rel="noreferrer" className="mt-3 inline-flex h-10 items-center gap-1.5 rounded-xl bg-slate-100 px-3.5 text-sm font-medium text-slate-700 transition hover:bg-slate-200">
          查看全部版本 <Download className="h-4 w-4" />
        </a>
      </section>
    </div>
  );
}
