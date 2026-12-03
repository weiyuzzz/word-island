"use client";

import { useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import { KeyRound, ShieldCheck } from "lucide-react";
import { changePasswordAction } from "@/server/actions";

/**
 * 改密页（Issue #22）：管理员创建的账号首次登录后强制到这里，改密成功后
 * 标志清除、回到首页；普通用户也可主动改密。改密要验当前密码，新密码
 * 至少 8 位且与当前密码不同（服务端同样校验）。
 */
export function ChangePasswordPanel({ mustChangePassword }: { mustChangePassword: boolean }) {
  const router = useRouter();
  const [currentPassword, setCurrentPassword] = useState("");
  const [newPassword, setNewPassword] = useState("");
  const [newPassword2, setNewPassword2] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [pending, startTransition] = useTransition();

  const submit = () => {
    setError(null);
    if (newPassword !== newPassword2) {
      setError("两次输入的新密码不一致");
      return;
    }
    if (newPassword.length < 8) {
      setError("新密码至少 8 位");
      return;
    }
    if (newPassword === currentPassword) {
      setError("新密码不能与当前密码相同");
      return;
    }
    startTransition(async () => {
      const res = await changePasswordAction({ currentPassword, newPassword });
      if (!res.ok) {
        setError(res.error);
        return;
      }
      router.replace("/");
      router.refresh();
    });
  };

  return (
    <div className="grid min-h-dvh place-items-center bg-gradient-to-br from-ocean-50 via-sand-50 to-leaf-50 px-4">
      <div className="w-full max-w-sm">
        <div className="mb-6 flex flex-col items-center text-center">
          <span className="grid h-16 w-16 place-items-center rounded-3xl bg-gradient-to-br from-ocean-400 to-leaf-400 text-white shadow-lift">
            <KeyRound className="h-9 w-9" />
          </span>
          <h1 className="mt-4 text-2xl font-bold tracking-tight">修改密码</h1>
          <p className="mt-1 text-sm text-slate-500">{mustChangePassword ? "你的账号由管理员创建，请先设置自己的密码，再开始使用" : "设置一个只有你自己知道的新密码"}</p>
        </div>

        <div className="rounded-3xl border border-slate-100 bg-white p-6 shadow-lift">
          <form
            className="space-y-3"
            onSubmit={(e) => {
              e.preventDefault();
              submit();
            }}
          >
            <label className="block">
              <span className="mb-1.5 block text-sm font-medium">当前密码</span>
              <input
                type="password"
                value={currentPassword}
                onChange={(e) => setCurrentPassword(e.target.value)}
                autoComplete="current-password"
                placeholder="输入当前密码"
                className="h-11 w-full rounded-2xl border border-slate-200 px-3 text-sm outline-none focus:border-ocean-400"
              />
            </label>
            <label className="block">
              <span className="mb-1.5 block text-sm font-medium">新密码</span>
              <input
                type="password"
                value={newPassword}
                onChange={(e) => setNewPassword(e.target.value)}
                autoComplete="new-password"
                placeholder="至少 8 位"
                className="h-11 w-full rounded-2xl border border-slate-200 px-3 text-sm outline-none focus:border-ocean-400"
              />
            </label>
            <label className="block">
              <span className="mb-1.5 block text-sm font-medium">确认新密码</span>
              <input
                type="password"
                value={newPassword2}
                onChange={(e) => setNewPassword2(e.target.value)}
                autoComplete="new-password"
                placeholder="再输入一遍新密码"
                className="h-11 w-full rounded-2xl border border-slate-200 px-3 text-sm outline-none focus:border-ocean-400"
              />
            </label>

            {error && <p className="rounded-xl bg-coral-50 px-3 py-2 text-sm text-coral-600">{error}</p>}

            <button
              type="submit"
              disabled={pending || !currentPassword || !newPassword || !newPassword2}
              className="flex h-11 w-full items-center justify-center gap-2 rounded-2xl bg-ocean-500 text-sm font-medium text-white transition hover:bg-ocean-600 disabled:cursor-not-allowed disabled:opacity-50"
            >
              {pending ? "请稍候…" : "修改密码"}
            </button>
          </form>

          {mustChangePassword && (
            <p className="mt-4 flex items-start gap-1.5 rounded-xl bg-ocean-50 px-3 py-2 text-xs leading-relaxed text-ocean-700">
              <ShieldCheck className="mt-0.5 h-3.5 w-3.5 shrink-0" />
              修改密码前无法使用学习、词库等功能；改完即可正常使用。
            </p>
          )}
        </div>
      </div>
    </div>
  );
}
