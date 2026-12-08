import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { sql } from "drizzle-orm";
import { db, pool } from "@/db";
import { resetMigrationsFlagForTest, runMigrations } from "@/db/migrate";
import { resetSeededFlagForTest } from "../player";

/**
 * Issue #25 验收：全新空库迁移后，7 张表均有 userId 索引。
 * 用本地 Postgres 全新空库验证（Docker 库上验证本机无法做，无 Docker，
 * 见 Issue #25 验收第三项的本地替代记录）。
 */
const EXPECTED_INDEX: Record<string, string> = {
  players: "players_user_idx",
  words: "words_user_idx",
  word_progress: "word_progress_user_idx",
  review_logs: "review_logs_user_idx",
  study_sessions: "study_sessions_user_idx",
  explorations: "explorations_user_idx",
  purchases: "purchases_user_idx",
};

async function emptyDb() {
  await db.execute(sql`drop schema if exists drizzle cascade`);
  await db.execute(sql`drop schema public cascade`);
  await db.execute(sql`create schema public`);
  resetSeededFlagForTest();
  resetMigrationsFlagForTest();
}

describe("userId 索引补齐（Issue #25）", () => {
  beforeAll(async () => {
    await emptyDb();
    await runMigrations();
  });

  afterAll(async () => {
    await pool.end();
  });

  it("全新空库迁移后，7 张表均有 userId 索引", async () => {
    const rows = await db.execute<{ tablename: string; indexname: string }>(
      sql`select tablename, indexname from pg_indexes where schemaname = 'public'`,
    );
    const byTable = new Map<string, string[]>();
    for (const r of rows.rows) {
      byTable.set(r.tablename, [...(byTable.get(r.tablename) ?? []), r.indexname]);
    }
    for (const [t, idx] of Object.entries(EXPECTED_INDEX)) {
      // 精确断言索引名：explorations 在基线已有含 user_id 的唯一索引
      // explorations_user_active_idx，模糊匹配 '%user_id%' 会产生假阳性。
      expect(byTable.get(t) ?? [], `${t} 缺少索引 ${idx}`).toContain(idx);
    }
  });

  it("word_progress 有 (user_id, next_review_at) 复合索引（Issue #174 N2）", async () => {
    const rows = await db.execute<{ indexdef: string }>(
      sql`select indexdef from pg_indexes where schemaname = 'public' and tablename = 'word_progress' and indexname = 'word_progress_user_next_review_idx'`,
    );
    expect(rows.rows.length).toBe(1);
    // 列顺序即查询顺序：先 user_id 过滤，再 next_review_at 范围 + 排序
    expect(rows.rows[0].indexdef).toContain("user_id");
    expect(rows.rows[0].indexdef).toContain("next_review_at");
  });
});
