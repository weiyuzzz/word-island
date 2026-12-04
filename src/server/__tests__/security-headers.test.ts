import { describe, expect, it } from "vitest";
import nextConfig from "../../../next.config";

// Issue #29：部署加固——CSP 不含 unsafe-eval，HSTS 已启用。

describe("security headers (next.config.ts)", () => {
  it("CSP 不含 unsafe-eval，HSTS 已启用", async () => {
    const routes = await nextConfig.headers!();
    expect(routes.length).toBeGreaterThan(0);
    const headers = routes[0].headers;
    const byKey = new Map(headers.map((h) => [h.key, h.value]));

    const csp = byKey.get("Content-Security-Policy") ?? "";
    expect(csp).not.toContain("unsafe-eval");
    expect(csp).toContain("script-src 'self'");

    const hsts = byKey.get("Strict-Transport-Security") ?? "";
    expect(hsts).toContain("max-age=63072000");
    expect(hsts).toContain("includeSubDomains");
    expect(hsts).toContain("preload");
  });
});
