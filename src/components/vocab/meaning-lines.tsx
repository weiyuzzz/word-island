import { parseMeaning } from "@/lib/vocab/parse-meaning";

/**
 * 释义按词性分行展示（Issue #160）。
 *
 * 存储格式是字面 `\n`（反斜杠 + n）连接多词性段（见 parse-meaning.ts），
 * 直接插值进 JSX 会原样显示 `\n` 杂字。复用 #112 的共享解析 parseMeaning，
 * 多段按词性分行、单段原样、纯文本（无词性标记）不动。
 *
 * 各段用 `<span>` + `<br/>` 分隔：在 `<h2>/<p>/<span>/<div>` 里都合法，
 * 所以题干、提示、详情卡都能用同一个组件。只改展示层，不改释义原串
 * （`q.meaning` 还参与 `buildQuestion` 的选项去重比较，见 Issue #160）。
 */
export function MeaningLines({
  meaning,
  className,
  posClassName,
}: {
  meaning: string | null | undefined;
  className?: string;
  posClassName?: string;
}) {
  const segments = parseMeaning(meaning ?? "");
  if (segments.length === 0) return null;
  return (
    <span className={className}>
      {segments.map((seg, i) => (
        <span key={i}>
          {i > 0 && <br />}
          {seg.pos && <span className={posClassName ?? "mr-1 text-xs italic text-slate-400"}>{seg.pos}</span>}
          {seg.meaning}
        </span>
      ))}
    </span>
  );
}

/**
 * 释义单行扁平化（Issue #160）：各段以 `；` 连接，词性保留，如
 * "n. 学习；研究；v. 学习；研究"。供真正单行截断处（统计行、词卡、chips、
 * 反馈摘要、词碑）与无障碍 label 等纯字符串场景用。
 * 单段时与原串一致（拆开再拼回），不凭空加词性、不丢内容。
 */
export function formatMeaningInline(meaning: string | null | undefined): string {
  if (!meaning) return "";
  return parseMeaning(meaning)
    // 与 joinMeaning 同款处理：词性-only 段（如 "n."）不留尾随空格
    .map((seg) => (seg.pos ? (seg.meaning ? `${seg.pos} ${seg.meaning}` : seg.pos) : seg.meaning))
    .join("；");
}
