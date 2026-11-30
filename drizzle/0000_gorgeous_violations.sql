-- 0000 基线迁移：由 `npx drizzle-kit generate` 从 src/db/schema.ts 生成（HEAD f29f60c），
-- 覆盖全部 24 张表（含旧版手写建表缺失的 articles、article_deliveries、
-- article_highlights、article_notes、island_raids）与 daily_stats 的
-- articles_read / reading_seconds 两列。drizzle/ 目录是唯一事实源。
--
-- 对生成结果的唯一手工改动是幂等守卫（不改任何表/列/约束定义），目的：
-- 同一份迁移既要在全新空库建表，也要能在旧版 ensureSeeded() 手写 DDL 建出
-- 的存量库上重跑而不报错——升级已部署的树莓派时 `docker compose up` 会直接
-- 跑通，无需手动标记已应用的迁移。改动有两处：
--   1. 建表 / 建索引语句加 IF NOT EXISTS（已存在的表/索引直接跳过）；
--   2. 外键 ADD CONSTRAINT 包进 DO 块，约束名已存在时（duplicate_object）跳过。
-- 存量库缺失的列与冗余旧约束由 0001 收敛迁移处理；不要在这里手改表结构，
-- 改表只改 src/db/schema.ts 后重新生成。
-- 校验：`git diff` 本文件与生成时存档的 /tmp 副本（或重新 generate 后比对）
-- 应只差上述守卫；`npx drizzle-kit generate` 在无 schema 变动时应无新迁移。
CREATE TABLE IF NOT EXISTS "achievements" (
	"id" serial PRIMARY KEY NOT NULL,
	"user_id" integer,
	"key" text NOT NULL,
	"unlocked_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "article_deliveries" (
	"id" serial PRIMARY KEY NOT NULL,
	"user_id" integer,
	"article_id" integer NOT NULL,
	"slot" text NOT NULL,
	"deliver_date" text NOT NULL,
	"reason" text DEFAULT '' NOT NULL,
	"status" text DEFAULT 'unread' NOT NULL,
	"progress_paragraph" integer DEFAULT 0 NOT NULL,
	"read_seconds" integer DEFAULT 0 NOT NULL,
	"finished_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "article_highlights" (
	"id" serial PRIMARY KEY NOT NULL,
	"user_id" integer,
	"article_id" integer NOT NULL,
	"paragraph_index" integer NOT NULL,
	"start_offset" integer NOT NULL,
	"end_offset" integer NOT NULL,
	"text" text NOT NULL,
	"color" text DEFAULT 'sun' NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "article_notes" (
	"id" serial PRIMARY KEY NOT NULL,
	"user_id" integer,
	"article_id" integer NOT NULL,
	"paragraph_index" integer DEFAULT 0 NOT NULL,
	"start_offset" integer DEFAULT 0 NOT NULL,
	"end_offset" integer DEFAULT 0 NOT NULL,
	"quote" text NOT NULL,
	"note_key" text DEFAULT '' NOT NULL,
	"note_type" text DEFAULT 'phrase' NOT NULL,
	"content" text DEFAULT '' NOT NULL,
	"tags" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"familiarity" text DEFAULT 'unmarked' NOT NULL,
	"marked_at" timestamp with time zone,
	"ai_analysis" text,
	"word_id" integer,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "articles" (
	"id" serial PRIMARY KEY NOT NULL,
	"source" text DEFAULT 'manual' NOT NULL,
	"title" text NOT NULL,
	"author" text DEFAULT '' NOT NULL,
	"url" text,
	"topic" text DEFAULT 'general' NOT NULL,
	"paragraphs" jsonb NOT NULL,
	"word_count" integer DEFAULT 0 NOT NULL,
	"level" integer DEFAULT 3 NOT NULL,
	"vocab_index" jsonb NOT NULL,
	"expires_at" timestamp with time zone,
	"published_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "buildings" (
	"id" serial PRIMARY KEY NOT NULL,
	"user_id" integer,
	"type" text NOT NULL,
	"level" integer DEFAULT 1 NOT NULL,
	"slot" integer NOT NULL,
	"built_at" timestamp with time zone DEFAULT now() NOT NULL,
	"upgraded_at" timestamp with time zone
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "daily_stats" (
	"user_id" integer,
	"date" text NOT NULL,
	"new_learned" integer DEFAULT 0 NOT NULL,
	"reviewed" integer DEFAULT 0 NOT NULL,
	"correct" integer DEFAULT 0 NOT NULL,
	"total" integer DEFAULT 0 NOT NULL,
	"coins_earned" integer DEFAULT 0 NOT NULL,
	"xp_earned" integer DEFAULT 0 NOT NULL,
	"sessions_completed" integer DEFAULT 0 NOT NULL,
	"best_streak" integer DEFAULT 0 NOT NULL,
	"articles_read" integer DEFAULT 0 NOT NULL,
	"reading_seconds" integer DEFAULT 0 NOT NULL
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "decks" (
	"id" serial PRIMARY KEY NOT NULL,
	"user_id" integer,
	"slug" text,
	"name" text NOT NULL,
	"description" text DEFAULT '' NOT NULL,
	"kind" text DEFAULT 'custom' NOT NULL,
	"color" text DEFAULT 'ocean' NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "exploration_events" (
	"id" serial PRIMARY KEY NOT NULL,
	"exploration_id" integer NOT NULL,
	"event_key" text NOT NULL,
	"kind" text NOT NULL,
	"position" integer NOT NULL,
	"status" text DEFAULT 'pending' NOT NULL,
	"payload" jsonb NOT NULL,
	"coins_earned" integer DEFAULT 0 NOT NULL,
	"xp_earned" integer DEFAULT 0 NOT NULL,
	"resolved_at" timestamp with time zone
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "explorations" (
	"id" serial PRIMARY KEY NOT NULL,
	"user_id" integer,
	"region_key" text NOT NULL,
	"status" text DEFAULT 'active' NOT NULL,
	"total_events" integer DEFAULT 0 NOT NULL,
	"resolved_events" integer DEFAULT 0 NOT NULL,
	"hearts" integer DEFAULT 3 NOT NULL,
	"max_hearts" integer DEFAULT 3 NOT NULL,
	"answered" integer DEFAULT 0 NOT NULL,
	"correct" integer DEFAULT 0 NOT NULL,
	"current_streak" integer DEFAULT 0 NOT NULL,
	"best_streak" integer DEFAULT 0 NOT NULL,
	"coins_earned" integer DEFAULT 0 NOT NULL,
	"xp_earned" integer DEFAULT 0 NOT NULL,
	"monsters_defeated" integer DEFAULT 0 NOT NULL,
	"chests_found" integer DEFAULT 0 NOT NULL,
	"bonus_coins" integer DEFAULT 0 NOT NULL,
	"bonus_xp" integer DEFAULT 0 NOT NULL,
	"items_found" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"report" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"started_at" timestamp with time zone DEFAULT now() NOT NULL,
	"finished_at" timestamp with time zone
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "inventory" (
	"id" serial PRIMARY KEY NOT NULL,
	"user_id" integer,
	"item_key" text NOT NULL,
	"qty" integer DEFAULT 1 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "island_raids" (
	"id" serial PRIMARY KEY NOT NULL,
	"user_id" integer,
	"day" text NOT NULL,
	"waves" jsonb NOT NULL,
	"status" text DEFAULT 'active' NOT NULL,
	"waves_total" integer DEFAULT 0 NOT NULL,
	"waves_resolved" integer DEFAULT 0 NOT NULL,
	"hearts" integer DEFAULT 3 NOT NULL,
	"max_hearts" integer DEFAULT 3 NOT NULL,
	"coins_earned" integer DEFAULT 0 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"finished_at" timestamp with time zone
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "player_quests" (
	"id" serial PRIMARY KEY NOT NULL,
	"user_id" integer,
	"quest_key" text NOT NULL,
	"npc_key" text NOT NULL,
	"progress" integer DEFAULT 0 NOT NULL,
	"target" integer DEFAULT 1 NOT NULL,
	"claimed_at" timestamp with time zone,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "players" (
	"id" serial PRIMARY KEY NOT NULL,
	"user_id" integer,
	"name" text DEFAULT '岛主' NOT NULL,
	"coins" integer DEFAULT 120 NOT NULL,
	"xp" integer DEFAULT 0 NOT NULL,
	"streak" integer DEFAULT 0 NOT NULL,
	"best_streak" integer DEFAULT 0 NOT NULL,
	"last_study_date" text,
	"daily_goal" integer DEFAULT 30 NOT NULL,
	"last_login_reward_date" text,
	"total_answered" integer DEFAULT 0 NOT NULL,
	"total_correct" integer DEFAULT 0 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "purchases" (
	"id" serial PRIMARY KEY NOT NULL,
	"user_id" integer,
	"item_key" text NOT NULL,
	"name" text NOT NULL,
	"kind" text NOT NULL,
	"price" integer NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "region_progress" (
	"id" serial PRIMARY KEY NOT NULL,
	"user_id" integer,
	"region_key" text NOT NULL,
	"runs" integer DEFAULT 0 NOT NULL,
	"events_resolved" integer DEFAULT 0 NOT NULL,
	"monsters_defeated" integer DEFAULT 0 NOT NULL,
	"chests_found" integer DEFAULT 0 NOT NULL,
	"last_run_at" timestamp with time zone
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "review_logs" (
	"id" serial PRIMARY KEY NOT NULL,
	"user_id" integer,
	"word_id" integer NOT NULL,
	"session_id" integer,
	"mode" text NOT NULL,
	"correct" boolean NOT NULL,
	"quality" integer NOT NULL,
	"response_ms" integer DEFAULT 0 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "sessions" (
	"token" text PRIMARY KEY NOT NULL,
	"user_id" integer NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "study_sessions" (
	"id" serial PRIMARY KEY NOT NULL,
	"user_id" integer,
	"deck_id" integer,
	"deck_name" text DEFAULT '全部词库' NOT NULL,
	"kind" text DEFAULT 'mixed' NOT NULL,
	"questions" jsonb NOT NULL,
	"total" integer NOT NULL,
	"answered" integer DEFAULT 0 NOT NULL,
	"correct" integer DEFAULT 0 NOT NULL,
	"current_streak" integer DEFAULT 0 NOT NULL,
	"best_streak" integer DEFAULT 0 NOT NULL,
	"coins_earned" integer DEFAULT 0 NOT NULL,
	"xp_earned" integer DEFAULT 0 NOT NULL,
	"bonus_coins" integer DEFAULT 0 NOT NULL,
	"bonus_xp" integer DEFAULT 0 NOT NULL,
	"started_at" timestamp with time zone DEFAULT now() NOT NULL,
	"finished_at" timestamp with time zone
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "task_claims" (
	"id" serial PRIMARY KEY NOT NULL,
	"user_id" integer,
	"date" text NOT NULL,
	"task_key" text NOT NULL,
	"claimed_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "users" (
	"id" serial PRIMARY KEY NOT NULL,
	"username" text NOT NULL,
	"password_hash" text NOT NULL,
	"role" text DEFAULT 'user' NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "users_username_unique" UNIQUE("username")
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "word_audio" (
	"word_key" text NOT NULL,
	"accent" text DEFAULT 'us' NOT NULL,
	"audio" "bytea" NOT NULL,
	"content_type" text DEFAULT 'audio/mpeg' NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "word_progress" (
	"id" serial PRIMARY KEY NOT NULL,
	"user_id" integer,
	"word_id" integer NOT NULL,
	"status" text DEFAULT 'new' NOT NULL,
	"proficiency" integer DEFAULT 0 NOT NULL,
	"streak" integer DEFAULT 0 NOT NULL,
	"correct_count" integer DEFAULT 0 NOT NULL,
	"wrong_count" integer DEFAULT 0 NOT NULL,
	"lapses" integer DEFAULT 0 NOT NULL,
	"interval_minutes" integer DEFAULT 0 NOT NULL,
	"last_reviewed_at" timestamp with time zone,
	"next_review_at" timestamp with time zone,
	"first_learned_at" timestamp with time zone,
	"mastered_at" timestamp with time zone,
	CONSTRAINT "word_progress_word_id_unique" UNIQUE("word_id")
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "words" (
	"id" serial PRIMARY KEY NOT NULL,
	"user_id" integer,
	"deck_id" integer NOT NULL,
	"word" text NOT NULL,
	"word_key" text NOT NULL,
	"phonetic" text DEFAULT '' NOT NULL,
	"pos" text DEFAULT '' NOT NULL,
	"meaning" text NOT NULL,
	"example" text DEFAULT '' NOT NULL,
	"translation" text DEFAULT '' NOT NULL,
	"difficulty" integer DEFAULT 2 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
DO $$ BEGIN
  ALTER TABLE "article_deliveries" ADD CONSTRAINT "article_deliveries_article_id_articles_id_fk" FOREIGN KEY ("article_id") REFERENCES "public"."articles"("id") ON DELETE cascade ON UPDATE no action;
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;--> statement-breakpoint
DO $$ BEGIN
  ALTER TABLE "article_highlights" ADD CONSTRAINT "article_highlights_article_id_articles_id_fk" FOREIGN KEY ("article_id") REFERENCES "public"."articles"("id") ON DELETE cascade ON UPDATE no action;
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;--> statement-breakpoint
DO $$ BEGIN
  ALTER TABLE "article_notes" ADD CONSTRAINT "article_notes_article_id_articles_id_fk" FOREIGN KEY ("article_id") REFERENCES "public"."articles"("id") ON DELETE cascade ON UPDATE no action;
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;--> statement-breakpoint
DO $$ BEGIN
  ALTER TABLE "exploration_events" ADD CONSTRAINT "exploration_events_exploration_id_explorations_id_fk" FOREIGN KEY ("exploration_id") REFERENCES "public"."explorations"("id") ON DELETE cascade ON UPDATE no action;
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;--> statement-breakpoint
DO $$ BEGIN
  ALTER TABLE "review_logs" ADD CONSTRAINT "review_logs_word_id_words_id_fk" FOREIGN KEY ("word_id") REFERENCES "public"."words"("id") ON DELETE cascade ON UPDATE no action;
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;--> statement-breakpoint
DO $$ BEGIN
  ALTER TABLE "sessions" ADD CONSTRAINT "sessions_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;--> statement-breakpoint
DO $$ BEGIN
  ALTER TABLE "word_progress" ADD CONSTRAINT "word_progress_word_id_words_id_fk" FOREIGN KEY ("word_id") REFERENCES "public"."words"("id") ON DELETE cascade ON UPDATE no action;
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;--> statement-breakpoint
DO $$ BEGIN
  ALTER TABLE "words" ADD CONSTRAINT "words_deck_id_decks_id_fk" FOREIGN KEY ("deck_id") REFERENCES "public"."decks"("id") ON DELETE cascade ON UPDATE no action;
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "achievements_user_key_idx" ON "achievements" USING btree ("user_id","key");--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "article_deliveries_user_slot_date_idx" ON "article_deliveries" USING btree ("user_id","slot","deliver_date");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "article_highlights_user_article_idx" ON "article_highlights" USING btree ("user_id","article_id");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "article_notes_user_idx" ON "article_notes" USING btree ("user_id");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "article_notes_user_key_idx" ON "article_notes" USING btree ("user_id","note_key");--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "articles_url_idx" ON "articles" USING btree ("url");--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "buildings_user_slot_idx" ON "buildings" USING btree ("user_id","slot");--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "daily_stats_user_date_idx" ON "daily_stats" USING btree ("user_id","date");--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "decks_user_slug_idx" ON "decks" USING btree ("user_id","slug");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "exploration_events_run_idx" ON "exploration_events" USING btree ("exploration_id");--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "inventory_user_item_idx" ON "inventory" USING btree ("user_id","item_key");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "island_raids_user_day_idx" ON "island_raids" USING btree ("user_id","day");--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "player_quests_user_key_idx" ON "player_quests" USING btree ("user_id","quest_key");--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "region_progress_user_region_idx" ON "region_progress" USING btree ("user_id","region_key");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "review_logs_created_idx" ON "review_logs" USING btree ("created_at");--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "task_claims_user_date_key_idx" ON "task_claims" USING btree ("user_id","date","task_key");--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "word_audio_key_accent_idx" ON "word_audio" USING btree ("word_key","accent");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "word_progress_next_review_idx" ON "word_progress" USING btree ("next_review_at");--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "words_deck_word_key_idx" ON "words" USING btree ("deck_id","word_key");