"use client";

import { useState, useTransition } from "react";
import { MonitorSmartphone, Trash2 } from "lucide-react";
import { formatRelativeTime } from "@/lib/utils";
import { revokeAppDeviceAction } from "@/server/actions";
import type { AppDevice } from "@/server/inbox";
import { Button, Card, EmptyState, useToast } from "@/components/ui";

/** 已授权设备列表（客户端）：撤销后刷新列表；maxDevices 由服务端页传入 */
export function DevicesList({ initialDevices, maxDevices }: { initialDevices: AppDevice[]; maxDevices: number }) {
  const toast = useToast();
  const [devices, setDevices] = useState(initialDevices);
  const [pending, startTransition] = useTransition();
  const [revokingId, setRevokingId] = useState<number | null>(null);

  const revoke = (id: number, name: string) => {
    setRevokingId(id);
    startTransition(async () => {
      const res = await revokeAppDeviceAction(id);
      setRevokingId(null);
      if (!res.ok) return toast({ kind: "error", title: res.error });
      setDevices((prev) => prev.filter((d) => d.id !== id));
      toast({ kind: "info", title: `已撤销设备「${name}」`, description: "该设备上的 Collect 将无法再同步，须重新登录" });
    });
  };

  if (devices.length === 0) {
    return (
      <EmptyState
        icon={<MonitorSmartphone className="h-7 w-7" />}
        title="还没有绑定设备"
        description={`在 Collect 应用里用 Word Island 账号登录即可绑定一台设备；每账号最多绑定 ${maxDevices} 台，第 6 台登录时会提示先撤销一台。`}
      />
    );
  }

  return (
    <Card className="divide-y divide-slate-100 p-2">
      {devices.map((d) => (
        <div key={d.id} className="flex items-center gap-3 px-3 py-3">
          <span className="grid h-10 w-10 shrink-0 place-items-center rounded-2xl bg-ocean-50 text-ocean-600">
            <MonitorSmartphone className="h-5 w-5" />
          </span>
          <div className="min-w-0 flex-1">
            <div className="truncate text-sm font-semibold">{d.deviceName || "未命名设备"}</div>
            <div className="mt-0.5 text-xs text-slate-400">
              {d.deviceOs || "未知系统"} · 上次同步 {d.lastUsedAt ? formatRelativeTime(d.lastUsedAt) : "从未同步"} · 绑定于 {formatRelativeTime(d.createdAt)}
            </div>
          </div>
          <Button
            size="sm"
            variant="ghost"
            icon={<Trash2 className="h-4 w-4 text-coral-500" />}
            loading={pending && revokingId === d.id}
            onClick={() => revoke(d.id, d.deviceName || "未命名设备")}
          >
            撤销
          </Button>
        </div>
      ))}
    </Card>
  );
}
