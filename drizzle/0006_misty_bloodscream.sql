CREATE TABLE "dictionary_entries" (
	"id" serial PRIMARY KEY NOT NULL,
	"user_id" integer,
	"word" text NOT NULL,
	"word_key" text NOT NULL,
	"phonetic" text DEFAULT '' NOT NULL,
	"definition" text DEFAULT '' NOT NULL,
	"translation" text DEFAULT '' NOT NULL,
	"pos" text DEFAULT '' NOT NULL,
	"collins" integer,
	"oxford" boolean DEFAULT false NOT NULL,
	"tag" text DEFAULT '' NOT NULL,
	"bnc" integer,
	"frq" integer,
	"exchange" text DEFAULT '' NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX "dictionary_entries_word_key_idx" ON "dictionary_entries" USING btree ("word_key");