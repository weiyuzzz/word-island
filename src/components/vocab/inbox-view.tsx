"use client";

import { useCallback, useEffect, useState, useTransition } from "react";
import { CheckSquare, Inbox, Plus, Square, Upload } from "lucide-react";
import type { DeckSummary, ImportResult } from "@/lib/types";
import { cn, formatRelativeTime, normalizeWord } from "@/lib/utils";
import { addInboxWordsAction, ignoreInboxWordsAction, listInboxAction, markInboxImportedAction, updateInboxWordAction } from "@/server/actions";
import { Button, Card, EmptyState, Pill, useToast } from "../ui";
import { ImportDialog } from "./import-dialog";

interface InboxRow {
  id: number;
  word: string;
  source: string;
  capturedAt: string;
  createdAt: string;
}

const LAST_DECK_KEY = "wi-last-deck-id";

interface Props {
  decks: DeckSummary[];
  /** 当前词库 id（上次用的 deck 读不到时回退到它） */
  defaultDeckId: number | null;
  /** AI 是否已配置（ImportDialog 例句生成入口用，Issue #137） */
  aiEnabled: boolean;
  onImported: (result: ImportResult) => void;
  onCountChange: (count: number) => void;
}

/**
 * 采集箱（Issue #115）：词库页右侧视图，与词库列表共用 VocabManager。
 * 列表按加入时间升序；手动添加追加到末尾；行内可直接编辑单词；
 * 勾选后批量导入（走现有 ImportDialog 匹配复核流程）或忽略。
 */
export function InboxView({ decks, defaultDeckId, aiEnabled, onImported, onCountChange }: Props) {
  const toast = useToast();
  const [items, setItems] = useState<InboxRow[]>([]);
  const [selected, setSelected] = useState<Set<number>>(new Set());
  const [addText, setAddText] = useState("");
  const [editingId, setEditingId] = useState<number | null>(null);
  const [editText, setEditText] = useState("");
  const [pending, startTransition] = useTransition();
  const [importOpen, setImportOpen] = useState(false);
  const [importNonce, setImportNonce] = useState(0);

  const customDecks = decks.filter((d) => d.kind === "custom");
  const [targetDeck, setTargetDeck] = useState<string>(() => {
    try {
      const last = localStorage.getItem(LAST_DECK_KEY);
      if (last && customDecks.some((d) => d.id === Number(last))) return last;
    } catch {
      // localStorage 不可用时回退到默认词库
    }
    if (defaultDeckId && customDecks.some((d) => d.id === defaultDeckId)) return String(defaultDeckId);
    return customDecks[0] ? String(customDecks[0].id) : "new";
  });

  const refresh = useCallback(async () => {
    const res = await listInboxAction();
    if (!res.ok) {
      toast({ kind: "error", title: res.error });
      return;
    }
    setItems(res.data.items);
    onCountChange(res.data.pendingCount);
  }, [toast, onCountChange]);

  useEffect(() => {
    // 挂载时拉取采集箱列表（外部数据，与 VocabManager 的 load 同款写法）
    // eslint-disable-next-line react-hooks/set-state-in-effect
    void refresh();
  }, [refresh]);

  const toggle = (id: number) => {
    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const toggleAll = () => {
    setSelected((prev) => (prev.size === items.length && items.length > 0 ? new Set() : new Set(items.map((i) => i.id))));
  };

  const addWord = () => {
    const word = addText.trim();
    if (!word || pending) return;
    startTransition(async () => {
      const res = await addInboxWordsAction([word]);
      if (!res.ok) return toast({ kind: "error", title: res.error });
      setAddText("");
      await refresh();
      toast({ kind: "success", title: `已添加「${word}」到采集箱` });
    });
  };

  const saveEdit = (row: InboxRow) => {
    const word = editText.trim();
    setEditingId(null);
    if (!word || word === row.word) return;
    startTransition(async () => {
      const res = await updateInboxWordAction(row.id, word);
      if (!res.ok) {
        toast({ kind: "error", title: res.error });
        await refresh();
        return;
      }
      await refresh();
    });
  };

  const ignoreSelected = () => {
    if (selected.size === 0 || pending) return;
    const ids = [...selected];
    startTransition(async () => {
      const res = await ignoreInboxWordsAction(ids);
      if (!res.ok) return toast({ kind: "error", title: res.error });
      setSelected(new Set());
      await refresh();
      toast({ kind: "info", title: `已忽略 ${res.data.count} 个单词` });
    });
  };

  const selectedWords = items.filter((i) => selected.has(i.id)).map((i) => i.word);

  const handleImportDone = (result: ImportResult) => {
    // M1：只把“实际导入或已在词库”的选中行置为 imported——没填释义被
    // 跳过的待补充词不在 importedWords ∪ alreadyInVocabWords 里，留在
    // pending 等下次处理；文件导入路径走同一个 onDone，同样受益。
    // 已在目标词库（duplicates）或已在其他词库（crossDeckDuplicates）
    // 的词也标记 imported：词已在词库中，采集箱这行的使命已完成。
    // 旧结果缺新字段时按空集处理：宁可少标记，不可误删 pending 词。
    const doneKeys = new Set([...(result.importedWords ?? []), ...(result.alreadyInVocabWords ?? [])]);
    const ids = items.filter((i) => selected.has(i.id) && doneKeys.has(normalizeWord(i.word))).map((i) => i.id);
    // 导入成功后把选中的行置为 imported，从采集箱消失；再走父级的 onImported
    // （写上次用的 deck、刷新词库列表）。
    void (async () => {
      if (ids.length > 0) {
        const res = await markInboxImportedAction(ids);
        if (!res.ok) return toast({ kind: "error", title: res.error });
      }
      setSelected(new Set());
      await refresh();
      // N2（re-review）：全部被跳过时不说“已导入 0 个”，避免误导。
      if (ids.length === 0) {
        toast({ kind: "info", title: "未导入任何词", description: "待补充词仍在采集箱，填好释义后再导入" });
      } else {
        toast({ kind: "success", title: `已导入 ${result.imported} 个单词`, description: "采集箱中对应的词已标记为已导入" });
      }
      onImported(result);
    })();
  };

  return (
    <div className="min-w-0 space-y-3">
      <Card className="p-4">
        <div className="flex items-center gap-2">
          <Inbox className="h-5 w-5 text-ocean-600" />
          <h2 className="text-lg font-bold">采集箱</h2>
          {items.length > 0 && <Pill tone="ocean">{items.length} 待处理</Pill>}
        </div>
        <p className="mt-1 text-sm text-slate-500">Collect 划词采集、书屿划词与网页手动添加的词先到这里，勾选后批量导入词库；导入时才做释义匹配与去重。</p>
        <div className="mt-3 flex gap-2">
          <input
            value={addText}
            onChange={(e) => setAddText(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter") addWord();
            }}
            placeholder="输入单词回车添加到采集箱，如 serendipity"
            className="h-11 flex-1 rounded-2xl border border-slate-200 px-3 text-sm outline-none focus:border-ocean-400"
          />
          <Button icon={<Plus className="h-4 w-4" />} loading={pending} disabled={!addText.trim()} onClick={addWord}>
            添加
          </Button>
        </div>
      </Card>

      {items.length === 0 ? (
        <EmptyState icon={<Inbox className="h-7 w-7" />} title="采集箱是空的" description="用 Collect 划词采集，或在书屿阅读时点词卡「收进采集箱」，或在上方直接输入单词添加。" />
      ) : (
        <>
          <Card className="p-2">
            <div className="flex items-center gap-2 border-b border-slate-100 px-2 pb-2 pt-1">
              <button type="button" onClick={toggleAll} className="flex items-center gap-1.5 text-xs font-medium text-slate-500 hover:text-slate-700" aria-label={selected.size === items.length ? "取消全选" : "全选"}>
                {selected.size === items.length ? <CheckSquare className="h-4 w-4 text-ocean-600" /> : <Square className="h-4 w-4" />}
                {selected.size > 0 ? `已选 ${selected.size} 个` : "全选"}
              </button>
              <span className="ml-auto text-xs text-slate-400">按加入时间排序，先加的在前</span>
            </div>
            <ul className="divide-y divide-slate-100">
              {items.map((row) => (
                <li key={row.id} className="flex items-center gap-2 px-2 py-2.5">
                  <button type="button" onClick={() => toggle(row.id)} className="shrink-0 text-slate-400 hover:text-ocean-600" aria-label={`选择 ${row.word}`}>
                    {selected.has(row.id) ? <CheckSquare className="h-4 w-4 text-ocean-600" /> : <Square className="h-4 w-4" />}
                  </button>
                  {editingId === row.id ? (
                    <input
                      autoFocus
                      value={editText}
                      onChange={(e) => setEditText(e.target.value)}
                      onKeyDown={(e) => {
                        if (e.key === "Enter") saveEdit(row);
                        if (e.key === "Escape") setEditingId(null);
                      }}
                      onBlur={() => saveEdit(row)}
                      className="h-8 min-w-0 flex-1 rounded-xl border border-ocean-300 px-2 text-sm font-semibold outline-none"
                      aria-label="编辑单词"
                    />
                  ) : (
                    <button type="button" onClick={() => { setEditingId(row.id); setEditText(row.word); }} className="min-w-0 flex-1 truncate text-left text-sm font-semibold hover:text-ocean-600" title="点击编辑">
                      {row.word}
                    </button>
                  )}
                  <span className="shrink-0 text-xs text-slate-400">
                    {formatRelativeTime(row.capturedAt)}
                    {row.source ? ` · ${row.source}` : ""}
                  </span>
                </li>
              ))}
            </ul>
          </Card>

          <div className={cn("sticky bottom-20 flex flex-wrap items-center gap-2 rounded-2xl border border-slate-100 bg-white/95 p-3 shadow-lift backdrop-blur md:bottom-4", selected.size === 0 && "opacity-60")}>
            <label className="text-xs font-medium text-slate-500" htmlFor="inbox-deck">
              导入到
            </label>
            <select
              id="inbox-deck"
              value={targetDeck}
              onChange={(e) => setTargetDeck(e.target.value)}
              className="h-10 min-w-0 flex-1 rounded-xl border border-slate-200 bg-white px-2.5 text-sm"
            >
              {customDecks.map((d) => (
                <option key={d.id} value={d.id}>
                  {d.name}（{d.total} 词）
                </option>
              ))}
              <option value="new">＋ 新建词库</option>
            </select>
            <Button
              icon={<Upload className="h-4 w-4" />}
              loading={pending}
              disabled={selected.size === 0}
              onClick={() => {
                setImportNonce((n) => n + 1);
                setImportOpen(true);
              }}
            >
              导入选中（{selected.size}）
            </Button>
            <Button variant="secondary" disabled={selected.size === 0 || pending} onClick={ignoreSelected}>
              忽略选中
            </Button>
          </div>
        </>
      )}

      <ImportDialog
        key={`inbox-${importNonce}`}
        open={importOpen}
        onClose={() => setImportOpen(false)}
        decks={decks}
        defaultDeckId={targetDeck === "new" ? null : Number(targetDeck)}
        aiEnabled={aiEnabled}
        initialPasteText={selectedWords.join("\n")}
        onDone={handleImportDone}
      />
    </div>
  );
}
