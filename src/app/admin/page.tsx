import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { AdminLogin } from "@/components/auth/admin-login";
import { AdminPanel } from "@/components/auth/admin-panel";
import { listUsersForAdmin } from "@/server/auth";
import { articlePoolStats } from "@/server/reading-source";
import { getSessionUser, isAdminGateVerified } from "@/server/session";

export const dynamic = "force-dynamic";
export const metadata: Metadata = { title: "后台管理" };

export default async function AdminPage() {
  const user = await getSessionUser();
  if (!(await isAdminGateVerified())) {
    return <AdminLogin hint={user && user.role !== "admin" ? "当前账号不是管理员，请使用管理员账号登录" : undefined} />;
  }
  if (!user || user.role !== "admin") notFound();
  const [users, pool] = await Promise.all([listUsersForAdmin(), articlePoolStats()]);
  return <AdminPanel currentUserId={user.id} initialUsers={users} pool={pool} />;
}
