CREATE TABLE IF NOT EXISTS "site_domains" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"site_id" uuid NOT NULL,
	"hostname" varchar(253) NOT NULL,
	"role" varchar(12) DEFAULT 'alias' NOT NULL,
	"dns_state" varchar(12) DEFAULT 'pending' NOT NULL,
	"dns_detail" jsonb,
	"cert_state" varchar(12) DEFAULT 'pending' NOT NULL,
	"cert_expires_at" timestamp,
	"routed" boolean DEFAULT false NOT NULL,
	"dns_ok_at" timestamp,
	"last_checked_at" timestamp,
	"last_error" text,
	"next_check_at" timestamp,
	"check_attempts" integer DEFAULT 0 NOT NULL,
	"cf_zone_id" varchar(64),
	"cf_record_id" varchar(64),
	"cf_created" boolean DEFAULT false NOT NULL,
	"cf_proxied" boolean DEFAULT false NOT NULL,
	"created_by" uuid,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "site_domains_hostname_unique" UNIQUE("hostname")
);
--> statement-breakpoint
DO $$ BEGIN
 ALTER TABLE "site_domains" ADD CONSTRAINT "site_domains_site_id_sites_id_fk" FOREIGN KEY ("site_id") REFERENCES "public"."sites"("id") ON DELETE cascade ON UPDATE no action;
EXCEPTION
 WHEN duplicate_object THEN null;
END $$;
--> statement-breakpoint
DO $$ BEGIN
 ALTER TABLE "site_domains" ADD CONSTRAINT "site_domains_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;
EXCEPTION
 WHEN duplicate_object THEN null;
END $$;
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "site_domains_site_idx" ON "site_domains" ("site_id");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "site_domains_next_check_idx" ON "site_domains" ("next_check_at");