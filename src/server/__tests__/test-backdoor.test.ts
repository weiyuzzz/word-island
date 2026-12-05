import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { sql } from "drizzle-orm";
import { db, pool } from "@/db";
import { createUserAccount } from "../auth";
import { ensureSeeded, resetSeededFlagForTest } from "../player";
import { currentUserId } from "../session";
import { __setUserForTest } from "../test-session";

const SRC_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const HOOK_IDENTIFIERS = ["__setUserForTest", "__setSessionTokenForTest", "__setAdminVerifiedUntilForTest"];

async function resetDb() {
  await ensureSeeded();
  await db.execute(
    sql`truncate table review_logs, word_progress, study_sessions, daily_stats, task_claims, achievements, buildings, words, decks, players, sessions, users restart identity cascade`,
  );
  resetSeededFlagForTest();
  __setUserForTest(null);
}

function walkTsFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir)) {
    if (entry === "node_modules") continue;
    const full = path.join(dir, entry);
    const st = statSync(full);
    if (st.isDirectory()) out.push(...walkTsFiles(full));
    else if (/\.tsx?$/.test(entry)) out.push(full);
  }
  return out;
}

describe("Issue #30：测试后门只存在于测试模块", () => {
  beforeEach(async () => {
    await resetDb();
  });

  afterAll(async () => {
    await resetDb();
    await pool.end();
  });

  it("测试注入仍可用：__setUserForTest 固定当前用户，清空后恢复未登录", async () => {
    const user = await createUserAccount("tester30", "test123456");
    __setUserForTest(user.id);
    await expect(currentUserId()).resolves.toBe(user.id);
    __setUserForTest(null);
    await expect(currentUserId()).rejects.toThrow("未登录");
  });

  it("生产源码不含测试后门标识：除测试文件与 test-session.ts 外无任何引用", () => {
    const offenders: string[] = [];
    for (const file of walkTsFiles(SRC_ROOT)) {
      const rel = path.relative(SRC_ROOT, file);
      if (rel.includes("__tests__")) continue;
      if (rel === path.join("server", "test-session.ts")) continue;
      const content = readFileSync(file, "utf8");
      for (const id of HOOK_IDENTIFIERS) {
        if (content.includes(id)) offenders.push(`${rel}: ${id}`);
      }
    }
    expect(offenders).toEqual([]);
  });

  it("生产源码不导入测试模块：除测试文件外无任何文件 import test-session", () => {
    const importPattern = /(?:from\s+["'][^"']*test-session["']|import\s*\(\s*["'][^"']*test-session["']\s*\))/;
    const offenders: string[] = [];
    for (const file of walkTsFiles(SRC_ROOT)) {
      const rel = path.relative(SRC_ROOT, file);
      if (rel.includes("__tests__")) continue;
      if (rel === path.join("server", "test-session.ts")) continue;
      if (importPattern.test(readFileSync(file, "utf8"))) offenders.push(rel);
    }
    expect(offenders).toEqual([]);
  });
});
