-- 0001 存量库收敛迁移：把旧版 ensureSeeded() 手写 DDL 建出的库收敛到
-- src/db/schema.ts 的形状。全部语句都是幂等的（IF NOT EXISTS / IF EXISTS），
-- 在全新空库上是空跑；在存量库上补齐缺失的表结构。
--
-- !!! 迁移前先备份（见 docs/migrations.md） !!!
--   Docker 部署：docker compose exec db pg_dump -U postgres -d app_db > backup.sql
--   或直接备份 pgdata 卷。备份后验证恢复可用，再升级。
--
-- 本迁移只做结构收敛，不碰任何行数据：
--   - 不回填 user_id：首个注册的管理员账号在注册时接管 user_id 为 NULL 的
--     遗留行（src/server/auth.ts createUserAccount），迁移层不替它做归属判断。
--   - 不删 daily_stats.id：旧版建表给 daily_stats 加了 schema 里没有的 id
--     自增主键列，它是无害的多余列，代码从不读写它，保留即可。
--   - 不动 word_audio 的 (word_key, accent) 主键：它与 schema 的同列唯一索引
--     等价，保留主键、再补唯一索引，两者共存无害。
--   - 拼写错误口径（#33/#39 裁决 A：全部模式下拼写错误都计入）是业务规则，
--     由 study.ts / player.ts 的 bumpDaily 调用方保证，不需要数据回填；
--     本迁移不改 review_logs / word_progress / daily_stats 的历史行。
--
-- 注意：0001 没有对应的 schema 变动，因此没有独立的 drizzle-kit 快照；
-- drizzle/meta/0001_snapshot.json 是 0000 快照的复本（schema 模型未变）。
-- 下次改表时照常改 src/db/schema.ts 后跑 `npm run db:generate`。

-- ---------- Issue #1 的核心缺口：daily_stats 缺失的两列 ----------
-- 旧版手写建表没有这两列，而 bumpDaily() 无条件读写它们，全新空库第一次
-- 答题 / 阅读完成 / 保卫战结算都可能因此失败。
ALTER TABLE "daily_stats" ADD COLUMN IF NOT EXISTS "articles_read" integer DEFAULT 0 NOT NULL;
--> statement-breakpoint
ALTER TABLE "daily_stats" ADD COLUMN IF NOT EXISTS "reading_seconds" integer DEFAULT 0 NOT NULL;
--> statement-breakpoint

-- ---------- 用户级表的 user_id 列（旧版 alter 块已补过，这里是兜底） ----------
ALTER TABLE "players" ADD COLUMN IF NOT EXISTS "user_id" integer;
--> statement-breakpoint
ALTER TABLE "decks" ADD COLUMN IF NOT EXISTS "user_id" integer;
--> statement-breakpoint
ALTER TABLE "words" ADD COLUMN IF NOT EXISTS "user_id" integer;
--> statement-breakpoint
ALTER TABLE "word_progress" ADD COLUMN IF NOT EXISTS "user_id" integer;
--> statement-breakpoint
ALTER TABLE "review_logs" ADD COLUMN IF NOT EXISTS "user_id" integer;
--> statement-breakpoint
ALTER TABLE "study_sessions" ADD COLUMN IF NOT EXISTS "user_id" integer;
--> statement-breakpoint
ALTER TABLE "daily_stats" ADD COLUMN IF NOT EXISTS "user_id" integer;
--> statement-breakpoint
ALTER TABLE "buildings" ADD COLUMN IF NOT EXISTS "user_id" integer;
--> statement-breakpoint
ALTER TABLE "task_claims" ADD COLUMN IF NOT EXISTS "user_id" integer;
--> statement-breakpoint
ALTER TABLE "achievements" ADD COLUMN IF NOT EXISTS "user_id" integer;
--> statement-breakpoint
ALTER TABLE "explorations" ADD COLUMN IF NOT EXISTS "user_id" integer;
--> statement-breakpoint
ALTER TABLE "player_quests" ADD COLUMN IF NOT EXISTS "user_id" integer;
--> statement-breakpoint
ALTER TABLE "inventory" ADD COLUMN IF NOT EXISTS "user_id" integer;
--> statement-breakpoint
ALTER TABLE "purchases" ADD COLUMN IF NOT EXISTS "user_id" integer;
--> statement-breakpoint
ALTER TABLE "region_progress" ADD COLUMN IF NOT EXISTS "user_id" integer;
--> statement-breakpoint

-- ---------- 复合唯一索引（onConflictDoUpdate 与“每天只能领一次”依赖它们） ----------
-- 旧版 alter 块已建过大部分，这里补齐从未跑过那段 alter 的库，以及 schema 有
-- 而旧版建表没有的索引（如 word_audio 的唯一索引；旧版用主键实现同等唯一性）。
CREATE UNIQUE INDEX IF NOT EXISTS "daily_stats_user_date_idx" ON "daily_stats" USING btree ("user_id", "date");
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "buildings_user_slot_idx" ON "buildings" USING btree ("user_id", "slot");
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "achievements_user_key_idx" ON "achievements" USING btree ("user_id", "key");
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "task_claims_user_date_key_idx" ON "task_claims" USING btree ("user_id", "date", "task_key");
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "player_quests_user_key_idx" ON "player_quests" USING btree ("user_id", "quest_key");
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "inventory_user_item_idx" ON "inventory" USING btree ("user_id", "item_key");
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "region_progress_user_region_idx" ON "region_progress" USING btree ("user_id", "region_key");
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "decks_user_slug_idx" ON "decks" USING btree ("user_id", "slug");
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "words_deck_word_key_idx" ON "words" USING btree ("deck_id", "word_key");
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "article_deliveries_user_slot_date_idx" ON "article_deliveries" USING btree ("user_id", "slot", "deliver_date");
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "articles_url_idx" ON "articles" USING btree ("url");
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "word_audio_key_accent_idx" ON "word_audio" USING btree ("word_key", "accent");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "word_progress_next_review_idx" ON "word_progress" USING btree ("next_review_at");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "review_logs_created_idx" ON "review_logs" USING btree ("created_at");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "exploration_events_run_idx" ON "exploration_events" USING btree ("exploration_id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "article_highlights_user_article_idx" ON "article_highlights" USING btree ("user_id", "article_id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "article_notes_user_idx" ON "article_notes" USING btree ("user_id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "article_notes_user_key_idx" ON "article_notes" USING btree ("user_id", "note_key");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "island_raids_user_day_idx" ON "island_raids" USING btree ("user_id", "day");
--> statement-breakpoint

-- ---------- 删掉会挡住多账号的旧单列唯一约束 / 索引 ----------
-- 单人版遗留：不带 user_id 的唯一约束会让第二个账号建同名 deck / 占同一个
-- 建筑槽位 / 领同一天的同一个任务时报唯一冲突。复合唯一索引已在上面建好。
ALTER TABLE "decks" DROP CONSTRAINT IF EXISTS "decks_slug_key";
--> statement-breakpoint
ALTER TABLE "decks" DROP CONSTRAINT IF EXISTS "decks_slug_unique";
--> statement-breakpoint
ALTER TABLE "buildings" DROP CONSTRAINT IF EXISTS "buildings_slot_key";
--> statement-breakpoint
ALTER TABLE "buildings" DROP CONSTRAINT IF EXISTS "buildings_slot_unique";
--> statement-breakpoint
ALTER TABLE "inventory" DROP CONSTRAINT IF EXISTS "inventory_item_key_key";
--> statement-breakpoint
ALTER TABLE "inventory" DROP CONSTRAINT IF EXISTS "inventory_item_key_unique";
--> statement-breakpoint
DROP INDEX IF EXISTS "task_claims_date_key_idx";
--> statement-breakpoint
DROP INDEX IF EXISTS "player_quests_key_idx";
--> statement-breakpoint

-- ---------- 删掉与 0000 外键重复的旧自动命名外键 ----------
-- 旧版手写建表用行内 REFERENCES 建外键，Postgres 自动命名为 <表>_<列>_fkey；
-- 0000 已按 drizzle 命名（如 words_deck_id_decks_id_fk）加了语义相同的外键，
-- 这里删掉旧的，避免同一引用上有两道约束。只删约束不删数据，引用完整性
-- 仍由 0000 的外键保证。
ALTER TABLE "words" DROP CONSTRAINT IF EXISTS "words_deck_id_fkey";
--> statement-breakpoint
ALTER TABLE "word_progress" DROP CONSTRAINT IF EXISTS "word_progress_word_id_fkey";
--> statement-breakpoint
ALTER TABLE "review_logs" DROP CONSTRAINT IF EXISTS "review_logs_word_id_fkey";
--> statement-breakpoint
ALTER TABLE "exploration_events" DROP CONSTRAINT IF EXISTS "exploration_events_exploration_id_fkey";
--> statement-breakpoint
ALTER TABLE "sessions" DROP CONSTRAINT IF EXISTS "sessions_user_id_fkey";
