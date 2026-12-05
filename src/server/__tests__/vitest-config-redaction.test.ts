import { spawnSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const CONFIG_PATH = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../../../vitest.config.mts",
);
const SECRET = "SECRET_PW_30_XYZ";

/**
 * 以给定环境变量直接执行 vitest.config.mts（node 类型剥离可直接跑 .mts），
 * 返回合并输出与退出码。dotenv 不覆盖已传入的环境变量，因此可精确触发
 * 配置里的两条错误路径。
 */
function runConfig(envOverrides: Record<string, string | undefined>) {
  const env = { ...process.env };
  for (const [key, value] of Object.entries(envOverrides)) {
    if (value === undefined) delete env[key];
    else env[key] = value;
  }
  const res = spawnSync(process.execPath, [CONFIG_PATH], { encoding: "utf8", env, timeout: 60000 });
  return { status: res.status, output: `${res.stdout ?? ""}\n${res.stderr ?? ""}` };
}

describe("Issue #30：vitest 配置错误信息脱敏", () => {
  it("无法推导测试库名时：报错只保留协议/主机，不含用户名与密码", () => {
    const { status, output } = runConfig({
      TEST_DATABASE_URL: undefined,
      DATABASE_URL: `postgresql://alice:${SECRET}@localhost:5432`,
    });
    expect(status).not.toBe(0);
    expect(output).toContain(
      "Cannot derive a test database name from DATABASE_URL: postgresql://localhost:5432",
    );
    expect(output).not.toContain(SECRET);
    expect(output).not.toContain("alice");
  });

  it("拒绝非测试库时：报错只保留协议/主机/库名，不含用户名、密码与查询参数", () => {
    const { status, output } = runConfig({
      TEST_DATABASE_URL: `postgresql://alice:${SECRET}@localhost:5432/app_db?sslmode=require`,
    });
    expect(status).not.toBe(0);
    expect(output).toContain(
      "Refusing to run tests against a non-test database: postgresql://localhost:5432/app_db",
    );
    expect(output).not.toContain(SECRET);
    expect(output).not.toContain("alice");
    expect(output).not.toContain("sslmode");
  });

  it("连接串无法解析时：报错用固定占位符，不回显原串", () => {
    const { status, output } = runConfig({
      TEST_DATABASE_URL: undefined,
      DATABASE_URL: ":::not-a-url:::",
    });
    expect(status).not.toBe(0);
    expect(output).toContain("Cannot derive a test database name from DATABASE_URL: <unparseable database URL>");
    expect(output).not.toContain("not-a-url");
  });
});
