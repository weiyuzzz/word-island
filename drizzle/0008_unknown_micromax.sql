CREATE INDEX "explorations_user_idx" ON "explorations" USING btree ("user_id");--> statement-breakpoint
CREATE INDEX "players_user_idx" ON "players" USING btree ("user_id");--> statement-breakpoint
CREATE INDEX "purchases_user_idx" ON "purchases" USING btree ("user_id");--> statement-breakpoint
CREATE INDEX "review_logs_user_idx" ON "review_logs" USING btree ("user_id");--> statement-breakpoint
CREATE INDEX "study_sessions_user_idx" ON "study_sessions" USING btree ("user_id");--> statement-breakpoint
CREATE INDEX "word_progress_user_idx" ON "word_progress" USING btree ("user_id");--> statement-breakpoint
CREATE INDEX "words_user_idx" ON "words" USING btree ("user_id");