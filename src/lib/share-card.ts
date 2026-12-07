/**
 * 打卡分享卡（Issue #139）：纯数据逻辑 + SVG 卡片生成。
 *
 * 纯模块，不依赖 DOM / canvas，可在 node 环境下单测。
 * 卡片数字与统计页同源：直接取 StatsData 里今天（series 最后一项）
 * 的 newLearned / reviewed 和 player.streak，因此与统计页一致。
 */
import type { StatsData } from "./types";
import { dateKey } from "./utils";

/** 分享卡上的全部数据（已是展示用的最终数字）。 */
export interface ShareCardData {
  /** YYYY-MM-DD */
  date: string;
  /** 展示用日期，如 2026年12月7日 */
  dateLabel: string;
  /** 今日新学单词数 */
  newLearned: number;
  /** 今日复习单词数 */
  reviewed: number;
  /** 连续学习天数 */
  streak: number;
}

export const SHARE_CARD_WIDTH = 900;
export const SHARE_CARD_HEIGHT = 1125;
export const APP_NAME = "Word Island";

/** "2026-12-07" -> "2026年12月7日"；解析失败时原样返回。 */
export function formatDateLabel(key: string): string {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(key.trim());
  if (!m) return key;
  return `${Number(m[1])}年${Number(m[2])}月${Number(m[3])}日`;
}

function nonNegative(n: number): number {
  return Number.isFinite(n) ? Math.max(0, Math.floor(n)) : 0;
}

/**
 * 从统计页同一份 StatsData 取今日打卡数据。
 * series 按日期升序，最后一项就是今天（见 src/server/dashboard.ts getStats）。
 * series 为空时（无任何数据）返回全 0，日期取 todayKey 或当天。
 */
export function buildShareCardData(data: StatsData, todayKey?: string): ShareCardData {
  const today = data.series[data.series.length - 1];
  const date = today?.date ?? todayKey ?? dateKey();
  return {
    date,
    dateLabel: formatDateLabel(date),
    newLearned: nonNegative(today?.newLearned ?? 0),
    reviewed: nonNegative(today?.reviewed ?? 0),
    streak: nonNegative(data.player.streak),
  };
}

/**
 * 数字字号：位数越多字号越小，保证 3 位数乃至 4 位数不溢出统计格；
 * 数字本身不截断、不缩写，与统计页数字完全一致。
 */
export function countFontSize(n: number): number {
  const digits = String(nonNegative(n)).length;
  if (digits <= 2) return 76;
  if (digits === 3) return 62;
  return 50;
}

function escapeXml(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

/**
 * 生成分享卡 SVG（900x1125，4:5，适合手机分享）。
 * 纯 SVG 形状手绘小岛（天空、太阳、云、海、沙滩岛、棕榈树），无外部资源、无新依赖。
 */
export function buildShareCardSvg(data: ShareCardData): string {
  const { newLearned, reviewed, streak } = data;
  const stats: { label: string; value: number; color: string }[] = [
    { label: "今日新词", value: newLearned, color: "#2b8ad6" },
    { label: "今日复习", value: reviewed, color: "#55bb6a" },
    { label: "连续学习", value: streak, color: "#e86a5a" },
  ];
  const cards = stats
    .map((s, i) => {
      const x = 60 + i * 280;
      const unit = s.label === "连续学习" ? "天" : "词";
      return `<g>
        <rect x="${x}" y="648" width="260" height="220" rx="28" fill="#ffffff" opacity="0.96"/>
        <text x="${x + 130}" y="742" text-anchor="middle" font-family="sans-serif" font-size="${countFontSize(s.value)}" font-weight="800" fill="${s.color}">${s.value}</text>
        <text x="${x + 130}" y="800" text-anchor="middle" font-family="sans-serif" font-size="30" font-weight="600" fill="#475569">${s.label} · ${unit}</text>
      </g>`;
    })
    .join("\n    ");
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${SHARE_CARD_WIDTH}" height="${SHARE_CARD_HEIGHT}" viewBox="0 0 ${SHARE_CARD_WIDTH} ${SHARE_CARD_HEIGHT}">
  <defs>
    <linearGradient id="sky" x1="0" y1="0" x2="0" y2="1">
      <stop offset="0%" stop-color="#7cc7f2"/>
      <stop offset="62%" stop-color="#cfeeff"/>
      <stop offset="100%" stop-color="#e8f7ff"/>
    </linearGradient>
    <linearGradient id="sea" x1="0" y1="0" x2="0" y2="1">
      <stop offset="0%" stop-color="#4ea8e6"/>
      <stop offset="100%" stop-color="#2b8ad6"/>
    </linearGradient>
  </defs>
  <rect width="900" height="1125" fill="url(#sky)"/>
  <circle cx="742" cy="118" r="62" fill="#ffd95e"/>
  <circle cx="742" cy="118" r="86" fill="#ffd95e" opacity="0.25"/>
  <g fill="#ffffff" opacity="0.9">
    <ellipse cx="180" cy="120" rx="72" ry="24"/>
    <ellipse cx="240" cy="104" rx="52" ry="20"/>
    <ellipse cx="560" cy="70" rx="56" ry="18"/>
  </g>
  <text x="60" y="104" font-family="sans-serif" font-size="42" font-weight="800" fill="#17324f">${escapeXml(APP_NAME)}</text>
  <text x="450" y="240" text-anchor="middle" font-family="sans-serif" font-size="72" font-weight="800" fill="#17324f">今日打卡</text>
  <text x="450" y="296" text-anchor="middle" font-family="sans-serif" font-size="30" fill="#3d5a76">今天也坚持学习了，继续保持！</text>
  <rect y="880" width="900" height="245" fill="url(#sea)"/>
  <path d="M0 880 Q 225 852 450 880 T 900 880 L 900 1125 L 0 1125 Z" fill="#ffffff" opacity="0.18"/>
  <g>
    <ellipse cx="450" cy="560" rx="300" ry="86" fill="#f2d492"/>
    <ellipse cx="450" cy="540" rx="300" ry="80" fill="#f6dd9f"/>
    <ellipse cx="450" cy="528" rx="212" ry="52" fill="#7ec850"/>
    <ellipse cx="450" cy="520" rx="150" ry="34" fill="#8fd45e"/>
    <path d="M450 520 C 442 440 446 380 458 330 L 472 332 C 462 382 460 442 466 518 Z" fill="#8a5a2b"/>
    <g fill="#3da35d">
      <path d="M464 336 C 400 300 340 306 306 344 C 360 344 410 356 464 352 Z"/>
      <path d="M464 336 C 528 300 588 306 622 344 C 568 344 518 356 464 352 Z"/>
      <path d="M464 334 C 430 272 372 252 330 272 C 378 288 420 312 458 348 Z"/>
      <path d="M464 334 C 498 272 556 252 598 272 C 550 288 508 312 470 348 Z"/>
    </g>
    <circle cx="392" cy="500" r="10" fill="#6b4423"/>
    <circle cx="420" cy="512" r="10" fill="#6b4423"/>
  </g>
  ${cards}
  <text x="450" y="956" text-anchor="middle" font-family="sans-serif" font-size="32" font-weight="600" fill="#ffffff">${escapeXml(data.dateLabel)}</text>
  <text x="450" y="1010" text-anchor="middle" font-family="sans-serif" font-size="26" fill="#d6ecff">每天进步一点点 · ${escapeXml(APP_NAME)}</text>
</svg>`;
}
