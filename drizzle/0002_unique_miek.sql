-- 0002 Issue #60：高频错词权重与攻克模型（PD-03/PD-04 已裁决）
-- word_progress 新增 4 列：weight（权重 w）、spell_streak（连续拼对 s）、
-- review_streak（复习连续答对 k）、conquered（是否已攻克）。
-- 结构变更由 drizzle-kit generate 生成；下方回填语句为手工追加的数据迁移。
ALTER TABLE "word_progress" ADD COLUMN "weight" double precision DEFAULT 1 NOT NULL;--> statement-breakpoint
ALTER TABLE "word_progress" ADD COLUMN "spell_streak" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "word_progress" ADD COLUMN "review_streak" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "word_progress" ADD COLUMN "conquered" boolean DEFAULT false NOT NULL;--> statement-breakpoint
-- ---------- 存量错词权重回填 ----------
-- 按模型反推历史权重：每次出错 w×1.5（首次 1.0），即 w = min(3.0, 1.5^(wrong_count-1))；
-- wrong_count=1 → 1.0，=2 → 1.5，=3 → 2.25（高频阈值），≥4 → 3.0（上限）。
-- s / k / conquered 无历史可考，全部从 0 / false 开始（默认值已是如此）；
-- next_review_at 不动，存量词的到期安排保持不变，等下一次作答再按攻克阶梯重排。
-- 全新空库上本语句影响 0 行。
UPDATE "word_progress" SET "weight" = LEAST(3.0, POWER(1.5, "wrong_count" - 1)) WHERE "wrong_count" > 0;
