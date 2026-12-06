-- 0004 Issue #159：建唯一索引前先清理存量重复行，再建索引。
-- 本文件被改过：0004 已在多数库上应用过，改它对已应用的库是 no-op——
-- 迁移器（drizzle-orm migrator；`npx drizzle-kit migrate` 同走此实现）
-- 只按 journal 的 when 跳过已应用的迁移，从不比对已应用文件的内容 hash；
-- 未升到 0004 的旧库升级时会跑改后的文件，正好用上清理逻辑。
-- 清理语义（只动会撞唯一索引的行）：
--   explorations：每 user_id（非 NULL）只保留一条 status='active' 的行，
--     保留 id 最大的（最新发起的），删其余 active 行；finished/retreated
--     行不动；user_id 为 NULL 的遗留行不动（NULL 在唯一索引里互不冲突）。
--     被删远征的事件行随外键 ON DELETE CASCADE 一并清理。
--   island_raids：每 (user_id 非 NULL, day) 只保留 id 最大的那条。
-- 无重复行的库上清理语句删 0 行；DROP INDEX 补 IF EXISTS。
DELETE FROM "explorations" WHERE "id" IN (
  SELECT "id" FROM (
    SELECT "id", ROW_NUMBER() OVER (PARTITION BY "user_id" ORDER BY "id" DESC) AS "rn"
    FROM "explorations" WHERE "status" = 'active' AND "user_id" IS NOT NULL
  ) AS "dupes" WHERE "rn" > 1
);--> statement-breakpoint
DELETE FROM "island_raids" WHERE "id" IN (
  SELECT "id" FROM (
    SELECT "id", ROW_NUMBER() OVER (PARTITION BY "user_id", "day" ORDER BY "id" DESC) AS "rn"
    FROM "island_raids" WHERE "user_id" IS NOT NULL
  ) AS "dupes" WHERE "rn" > 1
);--> statement-breakpoint
DROP INDEX IF EXISTS "island_raids_user_day_idx";--> statement-breakpoint
CREATE UNIQUE INDEX "explorations_user_active_idx" ON "explorations" USING btree ("user_id") WHERE "explorations"."status" = 'active';--> statement-breakpoint
CREATE UNIQUE INDEX "island_raids_user_day_idx" ON "island_raids" USING btree ("user_id","day");
