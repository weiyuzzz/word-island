CREATE TABLE "word_examples" (
	"id" serial PRIMARY KEY NOT NULL,
	"user_id" integer,
	"word" text NOT NULL,
	"word_key" text NOT NULL,
	"examples" jsonb NOT NULL,
	"model" text DEFAULT '' NOT NULL,
	"prompt_version" integer DEFAULT 1 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX "word_examples_word_key_idx" ON "word_examples" USING btree ("word_key");