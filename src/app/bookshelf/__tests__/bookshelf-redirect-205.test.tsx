/**
 * Issue #205：旧路由 /bookshelf 保留作重定向，到书屿的书架切换页。
 * next/navigation 的 redirect() 以抛错实现，digest 里带目标地址。
 */
import { describe, expect, it } from "vitest";
import BookshelfPage from "../page";

describe("Issue #205：/bookshelf 重定向", () => {
  it("redirect 到 /reading?tab=bookshelf", () => {
    let caught: unknown;
    try {
      BookshelfPage();
    } catch (e) {
      caught = e;
    }
    expect(caught).toBeDefined();
    const digest = (caught as { digest?: string } | null)?.digest ?? "";
    expect(digest).toContain("/reading?tab=bookshelf");
  });
});
