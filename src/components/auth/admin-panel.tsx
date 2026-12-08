"use client";

import { useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import { KeyRound, ShieldCheck, Sparkles, Trash2, UserPlus } from "lucide-react";
import type { AdminUserRow } from "@/server/auth";
import { adminCreateUserAction, adminDeleteUserAction, adminResetPasswordAction, pregenerateBuiltinExamplesAction } from "@/server/actions";
import { Button, Card, useToast } from "../ui";
import { ConfirmDialog, useConfirm } from "../confirm-dialog";
import { ReadingAdminCard } from "../reading/reading-admin";
import { BookAdminCard } from "../reading/book-admin";
import type { SystemBookRow } from "@/server/books";

export function AdminPanel({
  currentUserId,
  initialUsers,
  pool,
  systemBooks,
}: {
  currentUserId: number;
  initialUsers: AdminUserRow[];
  pool: { source: string; count: number }[];
  systemBooks: SystemBookRow[];
}) {
  const router = useRouter();
  const toast = useToast();
  const confirm = useConfirm();
  const [users, setUsers] = useState(initialUsers);
  const [newName, setNewName] = useState("");
  const [pwd, setPwd] = useState<Record<number, string>>({});
  const [pending, startTransition] = useTransition();
  // Issue #22：刚创建账号的随机初始密码，只在这里展示一次——不存库、不写
  // 日志、没有再次查询的接口；管理员须当次复制转交给新用户，关闭后无法找回。
  const [createdPassword, setCreatedPassword] = useState<{ username: string; password: string } | null>(null);
  /** AI 例句预生成（Issue #137）：上一次预生成的结果文案 */
  const [pregenMsg, setPregenMsg] = useState<string | null>(null);

  /** 内置词表例句预生成（Issue #137）：每次最多 200 个未缓存词；调用 AI，走服务端 key */
  const pregenerate = () => {
    confirm.confirm({
      title: "预生成内置词表例句？",
      description: "给内置词表（IELTS 等）里还没有例句缓存的词批量生成例句，每次最多处理 200 个词。会调用 AI（走服务端 key），视词数可能需要几分钟。",
      confirmLabel: "开始生成",
      onConfirm: () => {
        setPregenMsg("正在生成，视词数可能需要几分钟…");
        startTransition(async () => {
          const res = await pregenerateBuiltinExamplesAction(200);
          if (!res.ok) return setPregenMsg(res.error);
          setPregenMsg(
            `生成完成：新增 ${res.data.generated} 个，已有缓存 ${res.data.alreadyCached} 个${res.data.failed.length > 0 ? `，失败 ${res.data.failed.length} 个` : ""}`,
          );
        });
      },
    });
  };

  const reload = () => {
    router.refresh();
  };

  const createUser = () => {
    startTransition(async () => {
      const res = await adminCreateUserAction({ username: newName.trim() });
      if (!res.ok) return toast({ kind: "error", title: res.error });
      setCreatedPassword({ username: newName.trim(), password: res.data.password });
      toast({ kind: "success", title: `已创建账号「${newName.trim()}」` });
      setNewName("");
      reload();
    });
  };

  const resetPassword = (userId: number, username: string) => {
    const password = (pwd[userId] ?? "").trim();
    if (password.length < 8) return toast({ kind: "error", title: "新密码至少 8 位" });
    startTransition(async () => {
      const res = await adminResetPasswordAction(userId, password);
      if (!res.ok) return toast({ kind: "error", title: res.error });
      toast({ kind: "success", title: `「${username}」的密码已重置，其登录会话已失效` });
      setPwd((p) => ({ ...p, [userId]: "" }));
    });
  };

  const deleteUser = (userId: number, username: string) => {
    confirm.confirm({
      title: `删除账号「${username}」？`,
      description: "该用户的词库、学习进度、岛屿与成就等全部数据都会被删除，且无法恢复。",
      confirmLabel: "删除",
      variant: "danger",
      onConfirm: () => {
        startTransition(async () => {
          const res = await adminDeleteUserAction(userId);
          if (!res.ok) return toast({ kind: "error", title: res.error });
          toast({ kind: "success", title: `账号「${username}」已删除` });
          reload();
        });
      },
    });
  };

  return (
    <div className="mx-auto max-w-3xl space-y-5">
      <div>
        <h1 className="flex items-center gap-2 text-xl font-bold tracking-tight md:text-2xl">
          <ShieldCheck className="h-6 w-6 text-ocean-600" /> 后台管理
        </h1>
        <p className="mt-1 text-sm text-slate-500">管理本站账号：创建用户、重置密码、删除用户。每个用户拥有独立的词库与学习进度。</p>
      </div>

      <ReadingAdminCard pool={pool} />

      <BookAdminCard systemBooks={systemBooks} />

      <Card className="p-5">
        <div className="text-sm font-semibold">AI 例句预生成</div>
        <p className="mt-1 text-xs leading-relaxed text-slate-500">给内置词表（IELTS 等）里还没有例句缓存的词批量生成例句，每次最多处理 200 个词；已有缓存的不重复生成。管理员不计入每日 50 次限额。</p>
        <div className="mt-3 flex flex-wrap items-center gap-2">
          <Button icon={<Sparkles className="h-4 w-4" />} loading={pending} onClick={pregenerate}>
            预生成例句
          </Button>
          {pregenMsg && <span className="text-xs text-slate-500">{pregenMsg}</span>}
        </div>
      </Card>

      <Card className="p-5">
        <div className="text-sm font-semibold">新建账号</div>
        <p className="mt-1 text-xs leading-relaxed text-slate-500">初始密码由系统随机生成，创建后只显示一次，请当场复制转交给新用户；新用户首次登录后必须先修改密码才能使用。</p>
        <div className="mt-3 flex flex-col gap-2 sm:flex-row">
          <input
            value={newName}
            onChange={(e) => setNewName(e.target.value)}
            placeholder="用户名（2-20 位字母、数字或中文）"
            className="h-11 flex-1 rounded-2xl border border-slate-200 px-3 text-sm outline-none focus:border-ocean-400"
          />
          <Button icon={<UserPlus className="h-4 w-4" />} loading={pending} disabled={!newName.trim()} onClick={createUser}>
            创建并生成初始密码
          </Button>
        </div>
        {createdPassword && (
          <div className="mt-3 rounded-2xl border border-amber-200 bg-amber-50 p-4">
            <div className="text-sm font-semibold text-amber-800">「{createdPassword.username}」的初始密码（只显示一次）</div>
            <div className="mt-2 flex items-center gap-2">
              <code className="flex-1 select-all rounded-xl bg-white px-3 py-2 font-mono text-base font-bold tracking-wider text-ink">{createdPassword.password}</code>
              <Button
                size="sm"
                variant="secondary"
                onClick={async () => {
                  await navigator.clipboard.writeText(createdPassword.password);
                  toast({ kind: "success", title: "已复制初始密码" });
                }}
              >
                复制
              </Button>
              <Button size="sm" variant="secondary" onClick={() => setCreatedPassword(null)}>
                我已转交，关闭
              </Button>
            </div>
            <p className="mt-2 text-xs leading-relaxed text-amber-700">关闭后无法再次查看；如丢失，只能用下方“重置密码”重设一个新密码（重置后该用户首次登录须先修改密码）。</p>
          </div>
        )}
      </Card>

      <div className="space-y-3">
        {users.map((u) => (
          <Card key={u.id} className="p-4">
            <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
              <div className="min-w-40">
                <div className="flex items-center gap-2 text-sm font-bold">
                  {u.username}
                  {u.role === "admin" && <span className="rounded-full bg-sun-100 px-2 py-0.5 text-[10px] font-semibold text-sun-600">管理员</span>}
                  {u.id === currentUserId && <span className="rounded-full bg-ocean-50 px-2 py-0.5 text-[10px] font-semibold text-ocean-600">当前登录</span>}
                  {u.mustChangePassword && <span className="rounded-full bg-amber-100 px-2 py-0.5 text-[10px] font-semibold text-amber-700">待首次改密</span>}
                </div>
                <div className="mt-0.5 text-xs text-slate-400">注册于 {new Date(u.createdAt).toLocaleDateString("zh-CN")}</div>
              </div>
              <div className="flex flex-1 flex-wrap gap-x-5 gap-y-1 text-xs text-slate-500">
                <span>Lv.{u.level}</span>
                <span>{u.coins} 金币</span>
                <span>{u.totalWords} 词</span>
                <span>已学 {u.learned}</span>
                <span>掌握 {u.mastered}</span>
              </div>
            </div>
            <div className="mt-3 flex flex-col gap-2 border-t border-slate-100 pt-3 sm:flex-row">
              <div className="flex flex-1 items-center gap-2">
                <KeyRound className="h-4 w-4 shrink-0 text-slate-400" />
                <input
                  value={pwd[u.id] ?? ""}
                  onChange={(e) => setPwd((p) => ({ ...p, [u.id]: e.target.value }))}
                  placeholder="输入新密码重置"
                  autoComplete="new-password"
                  className="h-9 flex-1 rounded-xl border border-slate-200 px-3 text-sm outline-none focus:border-ocean-400"
                />
                <Button size="sm" variant="secondary" loading={pending} disabled={!(pwd[u.id] ?? "").trim()} onClick={() => resetPassword(u.id, u.username)}>
                  重置密码
                </Button>
              </div>
              {u.id !== currentUserId && (
                <Button size="sm" variant="danger" loading={pending} icon={<Trash2 className="h-4 w-4" />} onClick={() => deleteUser(u.id, u.username)}>
                  删除
                </Button>
              )}
            </div>
          </Card>
        ))}
      </div>

      <ConfirmDialog state={confirm.state} onClose={confirm.close} />
    </div>
  );
}
