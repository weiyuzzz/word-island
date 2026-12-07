"use client";

import { useState } from "react";
import { Share2 } from "lucide-react";
import { shareCheckinCard } from "@/lib/share-card-image";
import type { ShareCardData } from "@/lib/share-card";
import { Button, useToast } from "./ui";

/**
 * 打卡分享卡入口按钮（Issue #139）。
 * 传入已从统计页同一份 StatsData 算出的 ShareCardData；
 * 移动端走 Web Share API 分享 PNG，桌面端下载 PNG。
 * 用户取消分享时静默处理，不弹 toast。
 */
export function ShareCheckinCardButton({
  data,
  size = "sm",
  variant = "secondary",
  className,
}: {
  data: ShareCardData;
  size?: "sm" | "md" | "lg";
  variant?: "primary" | "secondary" | "ghost" | "danger" | "soft" | "sun";
  className?: string;
}) {
  const toast = useToast();
  const [pending, setPending] = useState(false);

  const onClick = async () => {
    if (pending) return;
    setPending(true);
    try {
      const result = await shareCheckinCard(data);
      if (result === "shared") toast({ kind: "success", title: "已分享今日打卡" });
      else if (result === "downloaded") toast({ kind: "success", title: "打卡图片已下载" });
      // "cancelled": 用户主动取消分享，静默处理
    } catch {
      toast({ kind: "error", title: "生成分享图失败，请重试" });
    } finally {
      setPending(false);
    }
  };

  return (
    <Button size={size} variant={variant} className={className} disabled={pending} onClick={onClick} icon={<Share2 className="h-4 w-4" />}>
      分享今日打卡
    </Button>
  );
}
