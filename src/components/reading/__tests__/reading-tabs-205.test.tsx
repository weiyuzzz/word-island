// @vitest-environment jsdom
/**
 * Issue #205：书屿页顶部分段按键（阅读文章 / 书架）。
 * 两个按键的 href 与激活态：阅读文章 -> /reading，书架 -> /reading?tab=bookshelf；
 * 当前 tab 的按键为蓝色激活态，另一个为默认态。
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen } from "@testing-library/react";
import type { ReactNode } from "react";
import { ReadingTabs } from "../reading-tabs";

afterEach(() => cleanup());

vi.mock("next/link", () => ({
  default: ({ href, children, className }: { href: string; children: ReactNode; className?: string }) => (
    <a href={href} className={className}>
      {children}
    </a>
  ),
}));

describe("Issue #205：书屿视图切换按键", () => {
  it("阅读文章 tab：阅读文章激活、书架指向 ?tab=bookshelf", () => {
    render(<ReadingTabs tab="articles" />);
    const articles = screen.getByRole("link", { name: "阅读文章" });
    const bookshelf = screen.getByRole("link", { name: "书架" });
    expect(articles.getAttribute("href")).toBe("/reading");
    expect(bookshelf.getAttribute("href")).toBe("/reading?tab=bookshelf");
    expect(articles.className).toContain("bg-ocean-500");
    expect(bookshelf.className).not.toContain("bg-ocean-500");
  });

  it("书架 tab：书架激活、阅读文章指向 /reading", () => {
    render(<ReadingTabs tab="bookshelf" />);
    const articles = screen.getByRole("link", { name: "阅读文章" });
    const bookshelf = screen.getByRole("link", { name: "书架" });
    expect(articles.getAttribute("href")).toBe("/reading");
    expect(bookshelf.getAttribute("href")).toBe("/reading?tab=bookshelf");
    expect(bookshelf.className).toContain("bg-ocean-500");
    expect(articles.className).not.toContain("bg-ocean-500");
  });
});
