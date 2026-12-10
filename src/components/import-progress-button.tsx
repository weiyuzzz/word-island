"use client";

import { Loader2, Upload } from "lucide-react";
import { useRef, useTransition } from "react";
import { importProgressAction } from "@/server/actions";
import { ConfirmDialog, useConfirm } from "./confirm-dialog";
import { Button, useToast } from "./ui";

/** 导入学习进度备份（Issue #14 must-fix 3）：选文件 → 覆盖确认 → 调 importProgressAction 并展示恢复结果 */
export function ImportProgressButton() {
  const toast = useToast();
  const confirm = useConfirm();
  const fileRef = useRef<HTMLInputElement>(null);
  const [pending, startTransition] = useTransition();

  const onFile = async (file: File | undefined) => {
    if (!file) return;
    let content: string;
    try {
      content = await file.text();
    } catch {
      toast({ kind: "error", title: "无法读取备份文件" });
      return;
    }
    confirm.confirm({
      title: "用备份文件覆盖当前学习进度？",
      description: "导入会用备份文件覆盖玩家档案、词库、SRS 进度、任务进度等数据，未备份的当前进度将丢失。建议先导出一份当前备份。",
      confirmLabel: "确认导入",
      variant: "danger",
      onConfirm: () => {
        startTransition(async () => {
          const res = await importProgressAction(content);
          if (!res.ok) return toast({ kind: "error", title: res.error });
          const s = res.data;
          toast({
            kind: "success",
            title: "备份已恢复",
            description: s.assetRestoreDeferred
              ? `词库 ${s.decks} 个 · 单词 ${s.words} 个 · SRS 进度 ${s.wordProgress} 条。旧金币和物品可由管理员核对后恢复。`
              : `词库 ${s.decks} 个 · 单词 ${s.words} 个 · SRS 进度 ${s.wordProgress} 条 · 任务进度 ${s.playerQuests} 项 · 道具 ${s.inventory} 件 · 建筑 ${s.buildings} 座 · 任务领取 ${s.taskClaims} 条`,
          });
        });
      },
    });
  };

  return (
    <>
      <input
        ref={fileRef}
        type="file"
        accept=".json,application/json"
        className="hidden"
        onChange={(e) => {
          const file = e.target.files?.[0];
          e.target.value = "";
          void onFile(file);
        }}
      />
      <Button size="sm" variant="secondary" disabled={pending} onClick={() => fileRef.current?.click()} icon={pending ? <Loader2 className="h-4 w-4 animate-spin" /> : <Upload className="h-4 w-4" />}>
        导入备份
      </Button>
      <ConfirmDialog state={confirm.state} onClose={confirm.close} />
    </>
  );
}
