import { NextResponse, type NextRequest } from "next/server";

// 未登录访问任何页面都跳到 /login；登录后由各页面自行渲染。
// 仅检查 cookie 是否存在，会话有效性在服务端（session.ts）再校验。
// #3：/api/tts 不再公开——发音代理此前完全公开、无会话校验；
// 现在 middleware 先拦一道（cookie 不存在即跳登录），路由内再用
// currentUserId() 查库校验 token 有效性，伪造 wi_session 也过不去。
// Issue #115：Collect 应用没有 wi_session cookie，令牌接口与采集接口必须放行
// 无 cookie 的请求；路由内仍用账号密码 / 应用令牌鉴权，middleware 只放行。
const PUBLIC_PREFIXES = ["/login", "/api/health", "/api/auth/app-token", "/api/inbox"];

export function middleware(req: NextRequest) {
  const { pathname } = req.nextUrl;
  // Issue #22：把当前路径透传给 RootLayout（服务端组件读不到 pathname），
  // 让带“须改密”标志的用户在服务端就被钉到 /change-password。
  const requestHeaders = new Headers(req.headers);
  requestHeaders.set("x-pathname", pathname);
  // Issue #205：书架已收进书屿内，旧路由重定向到书屿的书架切换页。
  // 必须在中间件做：根 loading.tsx 让外壳先以 200 流出，页面级 redirect()
  // 只会变成客户端跳转；中间件在渲染前拦截才能返回真正的 HTTP 307。
  // 放鉴权之前只做旧路由归一化；登录跳回目前不带 next 参数，目标与其它深链一样在登录后丢失（既有行为，#205 不改）。
  if (pathname === "/bookshelf") {
    const url = req.nextUrl.clone();
    url.pathname = "/reading";
    url.search = "?tab=bookshelf";
    return NextResponse.redirect(url);
  }
  if (PUBLIC_PREFIXES.some((p) => pathname === p || pathname.startsWith(`${p}/`))) {
    return NextResponse.next({ request: { headers: requestHeaders } });
  }
  const token = req.cookies.get("wi_session")?.value;
  if (!token) {
    const url = req.nextUrl.clone();
    url.pathname = "/login";
    url.search = "";
    return NextResponse.redirect(url);
  }
  return NextResponse.next({ request: { headers: requestHeaders } });
}

export const config = {
  matcher: ["/((?!_next/static|_next/image|favicon.ico|icon.svg|icon-maskable.svg|manifest.webmanifest|sw.js).*)"],
};
