CREATE TABLE "book_highlights" (
	"id" serial PRIMARY KEY NOT NULL,
	"user_id" integer,
	"book_id" integer NOT NULL,
	"chapter_index" integer NOT NULL,
	"paragraph_index" integer NOT NULL,
	"start_offset" integer NOT NULL,
	"end_offset" integer NOT NULL,
	"text" text NOT NULL,
	"color" text DEFAULT 'sun' NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "book_notes" (
	"id" serial PRIMARY KEY NOT NULL,
	"user_id" integer,
	"book_id" integer NOT NULL,
	"chapter_index" integer NOT NULL,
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
CREATE TABLE "book_progress" (
	"id" serial PRIMARY KEY NOT NULL,
	"user_id" integer,
	"book_id" integer NOT NULL,
	"chapter_index" integer DEFAULT 0 NOT NULL,
	"paragraph_index" integer DEFAULT 0 NOT NULL,
	"read_seconds" integer DEFAULT 0 NOT NULL,
	"status" text DEFAULT 'reading' NOT NULL,
	"finished_at" timestamp with time zone,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "books" (
	"id" serial PRIMARY KEY NOT NULL,
	"user_id" integer,
	"title" text NOT NULL,
	"author" text DEFAULT '' NOT NULL,
	"source" text DEFAULT 'txt' NOT NULL,
	"total_chapters" integer DEFAULT 0 NOT NULL,
	"word_count" integer DEFAULT 0 NOT NULL,
	"level" integer DEFAULT 3 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "chapters" (
	"id" serial PRIMARY KEY NOT NULL,
	"book_id" integer NOT NULL,
	"chapter_index" integer NOT NULL,
	"title" text NOT NULL,
	"paragraphs" jsonb NOT NULL,
	"word_count" integer DEFAULT 0 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "book_highlights" ADD CONSTRAINT "book_highlights_book_id_books_id_fk" FOREIGN KEY ("book_id") REFERENCES "public"."books"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "book_notes" ADD CONSTRAINT "book_notes_book_id_books_id_fk" FOREIGN KEY ("book_id") REFERENCES "public"."books"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "book_progress" ADD CONSTRAINT "book_progress_book_id_books_id_fk" FOREIGN KEY ("book_id") REFERENCES "public"."books"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "chapters" ADD CONSTRAINT "chapters_book_id_books_id_fk" FOREIGN KEY ("book_id") REFERENCES "public"."books"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "book_highlights_user_book_idx" ON "book_highlights" USING btree ("user_id","book_id");--> statement-breakpoint
CREATE INDEX "book_notes_user_book_idx" ON "book_notes" USING btree ("user_id","book_id");--> statement-breakpoint
CREATE INDEX "book_notes_user_key_idx" ON "book_notes" USING btree ("user_id","note_key");--> statement-breakpoint
CREATE UNIQUE INDEX "book_progress_user_book_idx" ON "book_progress" USING btree ("user_id","book_id");--> statement-breakpoint
CREATE INDEX "books_user_idx" ON "books" USING btree ("user_id");--> statement-breakpoint
CREATE UNIQUE INDEX "chapters_book_index_idx" ON "chapters" USING btree ("book_id","chapter_index");