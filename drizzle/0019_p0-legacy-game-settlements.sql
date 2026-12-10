CREATE TABLE "legacy_game_settlements" (
	"source" text NOT NULL,
	"legacy_id" integer NOT NULL,
	"user_id" integer NOT NULL,
	"coins" integer NOT NULL,
	"refunded_tea" boolean NOT NULL,
	"settled_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "legacy_game_settlements_source_legacy_id_pk" PRIMARY KEY("source","legacy_id")
);
--> statement-breakpoint
ALTER TABLE "legacy_game_settlements" ADD CONSTRAINT "legacy_game_settlements_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "legacy_game_settlements_user_idx" ON "legacy_game_settlements" USING btree ("user_id");