import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { AdminLogin } from "@/components/auth/admin-login";
import { AdminPanel } from "@/components/auth/admin-panel";
import { listUsersForAdmin } from "@/server/auth";
import { listSystemBooksForAdmin } from "@/server/books";
import { articlePoolStats } from "@/server/reading-source";
import { getSessionUser, isAdminGateVerified } from "@/server/session";

export const dynamic = "force-dynamic";
export const metadata: Metadata = { title: "后台管理" };

export default async function AdminPage() {
  const user = await getSessionUser();
  if (!(await isAdminGateVerified())) {
    // 已登录管理员但二次验证过期：只让本人输密码重新验证，不必重新登录；
    // 未登录 / 非管理员：走完整管理员登录（用户名 + 密码）
    const isAdmin = !!user && user.role === "admin";
    return (
      <AdminLogin
        mode={isAdmin ? "reverify" : "login"}
        hint={
          !isAdmin && user && user.role !== "admin"
            ? "当前账号不是管理员，请使用管理员账号登录"
            : undefined
        }
      />
    );
  }
  if (!user || user.role !== "admin") notFound();
  const [users, pool, systemBooks] = await Promise.all([listUsersForAdmin(), articlePoolStats(), listSystemBooksForAdmin()]);
  return <AdminPanel currentUserId={user.id} initialUsers={users} pool={pool} systemBooks={systemBooks} />;
}
