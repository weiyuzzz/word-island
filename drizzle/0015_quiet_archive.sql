CREATE TABLE "article_delivery_replacements" (
	"id" serial PRIMARY KEY NOT NULL,
	"user_id" integer,
	"article_id" integer NOT NULL,
	"slot" text NOT NULL,
	"deliver_date" text NOT NULL,
	"reason" text DEFAULT '' NOT NULL,
	"replaced_at" timestamp with time zone DEFAULT now() NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "article_delivery_replacements" ADD CONSTRAINT "article_delivery_replacements_article_id_articles_id_fk" FOREIGN KEY ("article_id") REFERENCES "public"."articles"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "article_delivery_replacements_user_date_idx" ON "article_delivery_replacements" USING btree ("user_id","deliver_date");--> statement-breakpoint
CREATE UNIQUE INDEX "article_delivery_replacements_user_article_slot_date_idx" ON "article_delivery_replacements" USING btree ("user_id","article_id","slot","deliver_date");