import { defineConfig } from "vitest/config";
import path from "node:path";
import dotenv from "dotenv";

dotenv.config();

/**
 * 脱敏数据库连接串（Issue #30）：错误信息只保留协议、主机与库名，
 * 用户名、密码与查询参数一律不输出，避免凭证随报错外泄。
 * 解析失败时返回固定占位符，不回显原串。
 */
export function redactDatabaseUrl(url: string): string {
  try {
    const parsed = new URL(url);
    return `${parsed.protocol}//${parsed.host}${parsed.pathname}`;
  } catch {
    return "<unparseable database URL>";
  }
}

// 测试必须连接独立的测试库，避免清空开发/生产数据。
// 默认把 DATABASE_URL 的库名替换为 <db>_test，也可用 TEST_DATABASE_URL 显式指定。
const databaseUrl = process.env.TEST_DATABASE_URL ?? (() => {
  const url = process.env.DATABASE_URL;
  if (!url) {
    throw new Error("DATABASE_URL is not set. Copy .env.example to .env and configure your database connection.");
  }
  if (/\/[a-z_][a-z0-9_]*(\?|$)/i.test(url)) {
    return url.replace(/\/([a-z0-9_]+)(\?|$)/i, (_m, db: string, q: string) => `/${db}_test${q}`);
  }
  throw new Error(`Cannot derive a test database name from DATABASE_URL: ${redactDatabaseUrl(url)}`);
})();

if (/_test(\?|$)/.test(databaseUrl) === false) {
  throw new Error(`Refusing to run tests against a non-test database: ${redactDatabaseUrl(databaseUrl)}`);
}

export default defineConfig({
  resolve: {
    alias: {
      "@": path.resolve(import.meta.dirname, "src"),
    },
  },
  test: {
    include: ["src/**/*.test.{ts,tsx}"],
    environment: "node",
    fileParallelism: false,
    testTimeout: 30000,
    env: {
      DATABASE_URL: databaseUrl,
    },
  },
});
