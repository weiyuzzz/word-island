import type { Metadata } from "next";
import { listAppDevices } from "@/server/inbox";
import { MAX_APP_DEVICES } from "@/server/inbox";
import { DevicesList } from "@/components/devices-list";

export const dynamic = "force-dynamic";
export const metadata: Metadata = { title: "已授权设备" };

/** 已授权设备页（Issue #115）：列出 Collect 绑定的设备，可逐个撤销 */
export default async function DevicesPage() {
  const devices = await listAppDevices();
  return (
    <div className="mx-auto max-w-3xl space-y-5">
      <div>
        <h1 className="text-2xl font-bold tracking-tight">已授权设备</h1>
        <p className="mt-1 text-sm text-slate-500">
          每台登录过 Collect 的设备占一个名额；每账号最多绑定 {MAX_APP_DEVICES} 台设备，第 6 台登录时会提示先撤销一台。撤销后该设备须重新登录才能继续同步采集箱。
        </p>
      </div>
      <DevicesList initialDevices={devices} maxDevices={MAX_APP_DEVICES} />
    </div>
  );
}
