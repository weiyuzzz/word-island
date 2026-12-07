/**
 * Issue #205：旧路由 /bookshelf 在中间件层重定向到书屿的书架切换页（HTTP 307）。
 * 页面级 redirect() 不够：根 loading.tsx 让外壳先以 200 流出，页面级跳转只会
 * 变成客户端跳转；中间件在渲染前拦截才能返回真正的 307。
 */
import { describe, expect, it } from "vitest";
import type { NextRequest } from "next/server";
import { middleware } from "../middleware";

function makeReq(path: string, cookie?: string): NextRequest {
  const raw = `http://localhost:3105${path}`;
  return {
    nextUrl: {
      pathname: new URL(raw).pathname,
      clone: () => new URL(raw),
    },
    cookies: {
      get: (name: string) => (name === "wi_session" && cookie ? { value: cookie } : undefined),
    },
    headers: new Headers(),
  } as unknown as NextRequest;
}

describe("Issue #205：/bookshelf 中间件重定向", () => {
  it("已登录：307 到 /reading?tab=bookshelf", () => {
    const res = middleware(makeReq("/bookshelf", "sometoken"));
    expect(res.status).toBe(307);
    expect(res.headers.get("location")).toContain("/reading?tab=bookshelf");
  });

  it("未登录：同样先跳书屿书架页（登录后目标丢失，既有行为，#205 不改）", () => {
    const res = middleware(makeReq("/bookshelf"));
    expect(res.status).toBe(307);
    expect(res.headers.get("location")).toContain("/reading?tab=bookshelf");
  });

  it("其他路径不受影响（无 cookie 时仍跳登录）", () => {
    const res = middleware(makeReq("/reading"));
    expect(res.status).toBe(307);
    expect(res.headers.get("location")).toContain("/login");
  });
});
