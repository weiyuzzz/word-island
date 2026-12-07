import { afterEach, describe, expect, it, vi } from "vitest";
import { GET } from "./route";
import { COLLECT_RELEASES_API } from "@/lib/collect-download";

const RELEASE_JSON = {
  tag_name: "wi-v0.1.0",
  assets: [
    { name: "Word.Collector_0.1.0_aarch64.dmg", browser_download_url: "https://example.com/a.dmg" },
    { name: "Word.Collector_0.1.0_x64-setup.exe", browser_download_url: "https://example.com/b.exe" },
    { name: "Word.Collector_0.1.0_x64_en-US.msi", browser_download_url: "https://example.com/c.msi" },
  ],
};

/** 按 URL 分流的 fetch 桩：元数据走 Release JSON，附件走假文件流 */
function stubFetch(impl: {
  release?: () => Response | Promise<Response>;
  asset?: (url: string) => Response | Promise<Response>;
}) {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string) => {
      if (url === COLLECT_RELEASES_API) {
        return impl.release ? await impl.release() : Response.json(RELEASE_JSON);
      }
      if (impl.asset) return await impl.asset(url);
      return new Response("fake-bytes", { headers: { "content-length": "10" } });
    }),
  );
}

function req(os: string | null) {
  const url = os === null
    ? "http://localhost/api/download/collect"
    : `http://localhost/api/download/collect?os=${os}`;
  // GET 只用 req.nextUrl.searchParams
  return { nextUrl: new URL(url) } as unknown as Parameters<typeof GET>[0];
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("GET /api/download/collect", () => {
  it("os=mac 直接回传 .dmg 文件流（attachment，不跳转）", async () => {
    stubFetch({});
    const res = await GET(req("mac"));
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("application/x-apple-diskimage");
    expect(res.headers.get("content-disposition")).toContain(
      'filename="Word.Collector_0.1.0_aarch64.dmg"',
    );
    expect(res.headers.get("content-length")).toBe("10");
    expect(await res.text()).toBe("fake-bytes");
  });

  it("os=windows 直接回传 .exe 文件流", async () => {
    stubFetch({});
    const res = await GET(req("windows"));
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("application/x-msdownload");
    expect(res.headers.get("content-disposition")).toContain(
      'filename="Word.Collector_0.1.0_x64-setup.exe"',
    );
    expect(await res.text()).toBe("fake-bytes");
  });

  it("os 缺失或非法 → 400 明确报错", async () => {
    stubFetch({});
    for (const bad of [null, "linux", "msi"]) {
      const res = await GET(req(bad));
      expect(res.status).toBe(400);
      expect(((await res.json()) as { error: string }).error).toContain("os");
    }
  });

  it("GitHub API 失败（403 限流）→ 502 限流文案", async () => {
    stubFetch({ release: () => new Response("rate limited", { status: 403 }) });
    const res = await GET(req("mac"));
    expect(res.status).toBe(502);
    expect(((await res.json()) as { error: string }).error).toContain("限流");
  });

  it("GitHub API 返回非法 JSON → 502 明确报错", async () => {
    stubFetch({
      release: () =>
        new Response("not json", {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
    });
    const res = await GET(req("mac"));
    expect(res.status).toBe(502);
  });

  it("Release JSON 为 null → 502 而不是抛错", async () => {
    stubFetch({ release: () => Response.json(null) });
    const res = await GET(req("mac"));
    expect(res.status).toBe(502);
  });

  it("assets 非数组 → 404（不抛错）", async () => {
    stubFetch({
      release: () => Response.json({ tag_name: "wi-v0.1.0", assets: "nope" }),
    });
    const res = await GET(req("windows"));
    expect(res.status).toBe(404);
  });

  it("GitHub API 断网 → 502 明确报错", async () => {
    stubFetch({
      release: () => {
        throw new Error("network down");
      },
    });
    const res = await GET(req("mac"));
    expect(res.status).toBe(502);
  });

  it("Release 里没有对应附件 → 404 明确报错", async () => {
    stubFetch({
      release: () =>
        Response.json({
          tag_name: "wi-v0.1.0",
          assets: [{ name: "only.msi", browser_download_url: "https://example.com/m" }],
        }),
    });
    const res = await GET(req("mac"));
    expect(res.status).toBe(404);
    const body = (await res.json()) as { error: string; releasesUrl?: string };
    expect(body.error).toContain("macOS");
    expect(body.releasesUrl).toContain("github.com/weiyuzzz/word-collector/releases");
  });

  it("附件下载失败 → 502 明确报错", async () => {
    stubFetch({ asset: () => new Response("not found", { status: 404 }) });
    const res = await GET(req("windows"));
    expect(res.status).toBe(502);
  });
});
