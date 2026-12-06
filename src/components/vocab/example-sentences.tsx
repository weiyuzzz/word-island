import type { WordExample } from "@/lib/types";

const REGISTER_LABEL: Record<WordExample["register"], string> = {
  daily: "日常",
  academic: "学术",
};

/**
 * AI 例句展示（Issue #137）：词卡详情、导入复核页、阅读划词词卡共用。
 * 每句带语域小标签（日常 / 学术）+ 英文 + 中文翻译。
 */
export function ExampleSentences({ examples }: { examples: WordExample[] }) {
  if (examples.length === 0) return null;
  return (
    <div className="space-y-2">
      {examples.map((ex, i) => (
        <div key={i} className="rounded-2xl bg-slate-50 p-3 text-sm leading-relaxed">
          <span className="mb-1 inline-block rounded-lg bg-ocean-50 px-1.5 py-0.5 text-[11px] font-medium text-ocean-600">{REGISTER_LABEL[ex.register]}</span>
          <p className="text-slate-700">{ex.en}</p>
          {ex.zh && <p className="mt-0.5 text-slate-500">{ex.zh}</p>}
        </div>
      ))}
    </div>
  );
}
