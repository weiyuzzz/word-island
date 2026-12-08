import { redirect } from "next/navigation";

export const dynamic = "force-dynamic";

/**
 * 书架已收进书屿内（Issue #205）：旧路由保留作重定向，到书屿的书架切换页，
 * 旧链接与书签不断，书架不再是一级导航。
 * 真正的 HTTP 307 由 src/middleware.ts 在渲染前拦截返回；这里的 redirect()
 * 只是兜底——根 loading.tsx 让外壳先以 200 流出，页面级 redirect() 只会
 * 变成客户端跳转。force-dynamic 沿用原页面的导出。
 */
export default function BookshelfPage() {
  redirect("/reading?tab=bookshelf");
}
