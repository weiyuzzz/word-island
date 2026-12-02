"use client";

import { useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import { LogIn, ShieldCheck } from "lucide-react";
import { adminLoginAction, confirmAdminPasswordAction } from "@/server/actions";

/**
 * 后台入口（Issue #10 真正二次验证）：
 * - login：未登录 / 非管理员，用管理员用户名 + 密码登录，登录成功即完成
 *   二次验证（服务端会话标志，有效期 ADMIN_GATE_MINUTES 分钟）。
 * - reverify：已登录管理员的二次验证已过期，只需本人再输一次密码确认，
 *   不创建新会话、不重新登录。
 */
export function AdminLogin({ hint, mode = "login" }: { hint?: string; mode?: "login" | "reverify" }) {
  const router = useRouter();
  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");
  const [error, setError] = useState<string | null>(hint ?? null);
  const [pending, startTransition] = useTransition();

  const submit = () => {
    setError(null);
    startTransition(async () => {
      const res =
        mode === "reverify"
          ? await confirmAdminPasswordAction({ password })
          : await adminLoginAction({ username, password });
      if (!res.ok) {
        setError(res.error);
        return;
      }
      router.refresh();
    });
  };

  return (
    <div className="grid min-h-[70vh] place-items-center px-4">
      <div className="w-full max-w-sm">
        <div className="mb-6 flex flex-col items-center text-center">
          <span className="grid h-14 w-14 place-items-center rounded-3xl bg-ocean-50 text-ocean-600">
            <ShieldCheck className="h-7 w-7" />
          </span>
          <h1 className="mt-4 text-xl font-bold tracking-tight">后台管理</h1>
          <p className="mt-1 text-sm text-slate-500">
            {mode === "reverify" ? "二次验证已过期，请再次输入密码后继续" : "请输入管理员账号密码后继续"}
          </p>
        </div>

        <form
          className="space-y-3 rounded-3xl border border-slate-100 bg-white p-6 shadow-lift"
          onSubmit={(e) => {
            e.preventDefault();
            submit();
          }}
        >
          {mode === "login" && (
            <label className="block">
              <span className="mb-1.5 block text-sm font-medium">管理员用户名</span>
              <input
                value={username}
                onChange={(e) => setUsername(e.target.value)}
                autoComplete="username"
                placeholder="输入管理员用户名"
                className="h-11 w-full rounded-2xl border border-slate-200 px-3 text-sm outline-none focus:border-ocean-400"
              />
            </label>
          )}
          <label className="block">
            <span className="mb-1.5 block text-sm font-medium">密码</span>
            <input
              type="password"
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              autoComplete="current-password"
              placeholder="输入密码"
              className="h-11 w-full rounded-2xl border border-slate-200 px-3 text-sm outline-none focus:border-ocean-400"
            />
          </label>

          {error && <p className="rounded-xl bg-coral-50 px-3 py-2 text-sm text-coral-600">{error}</p>}

          <button
            type="submit"
            disabled={pending || !password || (mode === "login" && !username.trim())}
            className="flex h-11 w-full items-center justify-center gap-2 rounded-2xl bg-ocean-500 text-sm font-medium text-white transition hover:bg-ocean-600 disabled:cursor-not-allowed disabled:opacity-50"
          >
            <LogIn className="h-4 w-4" />
            {pending ? "请稍候…" : "验证并进入"}
          </button>
        </form>
        <p className="mt-4 text-center text-xs text-slate-400">
          二次验证有效期 30 分钟，退出登录后立即失效
          {/* 与服务端 ADMIN_GATE_MINUTES（src/server/session.ts）保持一致 */}
        </p>
      </div>
    </div>
  );
}
