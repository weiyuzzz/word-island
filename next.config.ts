import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  // Issue #126：Server Actions 默认 body 上限 1MB，EPUB 导入（zod 允许 14M 字符 ≈ 10MB
  // 原文件 base64）会被框架先于 zod 拦掉；15mb 覆盖 zod 上限 + JSON 开销。
  experimental: { cpus: 1, serverActions: { bodySizeLimit: "15mb" } }, // limit build workers on memory-constrained Pi
  async headers() {
    return [
      {
        source: "/(.*)",
        headers: [
          // HSTS 保留 preload：仅声明，未提交 hstspreload.org 前无效；
          // 提交是不可逆承诺，暂不提交。
          { key: "Strict-Transport-Security", value: "max-age=63072000; includeSubDomains; preload" },
          { key: "X-Frame-Options", value: "DENY" },
          { key: "X-Content-Type-Options", value: "nosniff" },
          { key: "Referrer-Policy", value: "strict-origin-when-cross-origin" },
          { key: "X-DNS-Prefetch-Control", value: "on" },
          {
            key: "Permissions-Policy",
            value: "camera=(), microphone=(), geolocation=(), browsing-topics=()",
          },
          {
            key: "Content-Security-Policy",
            // Issue #29：script-src 已去掉 'unsafe-eval'。
            // 'unsafe-inline' 仍保留：Next.js 运行时注入内联脚本（如 hydration
            // 与路由脚本），不用 nonce 机制就无法去掉；style-src 的
            // 'unsafe-inline' 同理（Tailwind/Next 内联样式）。改用 nonce
            // 是后续优化，不在本 Issue 范围内。
            value: [
              "default-src 'self'",
              "script-src 'self' 'unsafe-inline'",
              "style-src 'self' 'unsafe-inline'",
              "img-src 'self' data: blob:",
              "font-src 'self' data:",
              "connect-src 'self'",
              "frame-ancestors 'none'",
              "base-uri 'self'",
              "form-action 'self'",
              "object-src 'none'",
            ].join("; "),
          },
        ],
      },
    ];
  },
};

export default nextConfig;
