import type { Metadata } from "next";
import { redirect } from "next/navigation";
import { ChangePasswordPanel } from "@/components/auth/change-password-panel";
import { getSessionUser } from "@/server/session";

export const dynamic = "force-dynamic";
export const metadata: Metadata = { title: "修改密码" };

/**
 * 改密页（Issue #22）：未登录由 middleware 拦去 /login；已登录即可进，
 * 带 mustChangePassword 标志的用户从其它页面也会被 RootLayout 钉到这里。
 */
export default async function ChangePasswordPage() {
  const user = await getSessionUser();
  if (!user) redirect("/login");
  return <ChangePasswordPanel mustChangePassword={user.mustChangePassword} />;
}
