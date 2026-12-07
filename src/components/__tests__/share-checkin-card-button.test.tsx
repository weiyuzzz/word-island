// @vitest-environment jsdom
/**
 * Issue #139 打卡分享卡按钮：点击后按 shareCheckinCard 的结果弹对应 toast；
 * 用户取消分享时不弹任何提示。
 */
import { afterEach, describe, expect, it, vi, type Mock } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { ShareCheckinCardButton } from "../share-checkin-card-button";
import { ToastProvider } from "../ui";
import { shareCheckinCard } from "@/lib/share-card-image";
import type { ShareCardData } from "@/lib/share-card";

vi.mock("@/lib/share-card-image", () => ({
  shareCheckinCard: vi.fn(),
}));

const mockedShare = vi.mocked(shareCheckinCard) as Mock;
const card: ShareCardData = { date: "2026-12-07", dateLabel: "2026年12月7日", newLearned: 12, reviewed: 25, streak: 7 };

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

function renderButton() {
  render(
    <ToastProvider>
      <ShareCheckinCardButton data={card} />
    </ToastProvider>,
  );
}

describe("ShareCheckinCardButton", () => {
  it("渲染「分享今日打卡」按钮", () => {
    renderButton();
    expect(screen.getByRole("button", { name: /分享今日打卡/ })).toBeTruthy();
  });

  it("下载成功后提示「打卡图片已下载」", async () => {
    mockedShare.mockResolvedValue("downloaded");
    renderButton();
    fireEvent.click(screen.getByRole("button", { name: /分享今日打卡/ }));
    await waitFor(() => expect(screen.getByText("打卡图片已下载")).toBeTruthy());
    expect(mockedShare).toHaveBeenCalledWith(card);
  });

  it("分享成功后提示「已分享今日打卡」", async () => {
    mockedShare.mockResolvedValue("shared");
    renderButton();
    fireEvent.click(screen.getByRole("button", { name: /分享今日打卡/ }));
    await waitFor(() => expect(screen.getByText("已分享今日打卡")).toBeTruthy());
  });

  it("用户取消分享时不弹任何提示", async () => {
    mockedShare.mockResolvedValue("cancelled");
    renderButton();
    fireEvent.click(screen.getByRole("button", { name: /分享今日打卡/ }));
    await waitFor(() => expect(mockedShare).toHaveBeenCalledTimes(1));
    await new Promise((r) => setTimeout(r, 50));
    expect(screen.queryByText("已分享今日打卡")).toBeNull();
    expect(screen.queryByText("打卡图片已下载")).toBeNull();
    expect(screen.queryByText("生成分享图失败，请重试")).toBeNull();
  });

  it("生成失败时提示重试", async () => {
    mockedShare.mockRejectedValue(new Error("boom"));
    renderButton();
    fireEvent.click(screen.getByRole("button", { name: /分享今日打卡/ }));
    await waitFor(() => expect(screen.getByText("生成分享图失败，请重试")).toBeTruthy());
  });
});
