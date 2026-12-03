DROP INDEX "island_raids_user_day_idx";--> statement-breakpoint
CREATE UNIQUE INDEX "explorations_user_active_idx" ON "explorations" USING btree ("user_id") WHERE "explorations"."status" = 'active';--> statement-breakpoint
CREATE UNIQUE INDEX "island_raids_user_day_idx" ON "island_raids" USING btree ("user_id","day");