import type { Metadata, Viewport } from "next";
import type { ReactNode } from "react";
import { headers } from "next/headers";
import { redirect } from "next/navigation";
import { AppShell } from "@/components/app-shell";
import { getSessionUser } from "@/server/session";
import "./globals.css";

export const metadata: Metadata = {
  title: {
    default: "Word Island · 单词岛屿",
    template: "%s · Word Island",
  },
  description: "在建设岛屿的过程中自然地记住英语单词：学习、复习、获得金币、建造你的小岛。",
  applicationName: "Word Island",
  manifest: "/manifest.webmanifest",
  appleWebApp: { capable: true, title: "Word Island", statusBarStyle: "default" },
  icons: { icon: "/icon.svg", apple: "/icon.svg" },
};

export const viewport: Viewport = {
  themeColor: "#2b8ad6",
  width: "device-width",
  initialScale: 1,
  viewportFit: "cover",
};

export default async function RootLayout({ children }: { children: ReactNode }) {
  const user = await getSessionUser();
  // Issue #22：带“须改密”标志的用户，整站只放行改密页，其它页面服务端
  // 直接钉到 /change-password（路径由 middleware 经 x-pathname 透传；读不到
  // 路径时不拦截，改密拦截仍由 currentUserId() 在服务端兜底）。
  const pathname = (await headers()).get("x-pathname");
  if (user?.mustChangePassword && pathname !== null && pathname !== "/change-password") {
    redirect("/change-password");
  }
  return (
    <html lang="zh-CN">
      <body className="antialiased">
        <AppShell user={user ? { username: user.username, role: user.role, mustChangePassword: user.mustChangePassword } : null}>{children}</AppShell>
      </body>
    </html>
  );
}
