CREATE TABLE "factory"."cards" (
	"id" text PRIMARY KEY NOT NULL,
	"team_id" text NOT NULL,
	"repo_id" text NOT NULL,
	"title" text NOT NULL,
	"body" text DEFAULT '' NOT NULL,
	"source" text NOT NULL,
	"source_number" integer,
	"issue_number" integer,
	"lane" text DEFAULT 'requested' NOT NULL,
	"prev_lane" text,
	"blocked_reason" text,
	"orchestrator_id" text,
	"lead_id" text,
	"created_by" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "factory"."installations" (
	"id" text PRIMARY KEY NOT NULL,
	"team_id" text,
	"account_login" text NOT NULL,
	"account_type" text NOT NULL,
	"claimed_by" text,
	"suspended" boolean DEFAULT false NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "factory"."issue_links" (
	"lead_id" text NOT NULL,
	"repo_id" text NOT NULL,
	"issue_number" integer NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "issue_links_lead_id_repo_id_issue_number_pk" PRIMARY KEY("lead_id","repo_id","issue_number")
);
--> statement-breakpoint
CREATE TABLE "factory"."leads" (
	"id" text PRIMARY KEY NOT NULL,
	"team_id" text NOT NULL,
	"card_id" text NOT NULL,
	"feature" text NOT NULL,
	"label" text NOT NULL,
	"branch" text NOT NULL,
	"pr_number" integer,
	"adopted" boolean DEFAULT false NOT NULL,
	"key_hash" text NOT NULL,
	"host" text NOT NULL,
	"tmux_session" text NOT NULL,
	"state" text DEFAULT 'active' NOT NULL,
	"last_seen_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "factory"."messages" (
	"id" text PRIMARY KEY NOT NULL,
	"team_id" text NOT NULL,
	"target" text NOT NULL,
	"lead_id" text,
	"card_id" text,
	"kind" text NOT NULL,
	"state" text NOT NULL,
	"repo_full_name" text NOT NULL,
	"number" integer NOT NULL,
	"github_id" text,
	"url" text NOT NULL,
	"author_login" text NOT NULL,
	"author_association" text NOT NULL,
	"body" text DEFAULT '' NOT NULL,
	"reply_url" text,
	"delivered_at" timestamp with time zone,
	"answered_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "factory"."orchestrators" (
	"id" text PRIMARY KEY NOT NULL,
	"team_id" text NOT NULL,
	"user_id" text,
	"key_hash" text NOT NULL,
	"host" text NOT NULL,
	"last_seen_at" timestamp with time zone,
	"retired_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "factory"."pulls" (
	"repo_id" text NOT NULL,
	"number" integer NOT NULL,
	"state" text NOT NULL,
	"draft" boolean DEFAULT false NOT NULL,
	"merged" boolean DEFAULT false NOT NULL,
	"mergeable" boolean,
	"head_sha" text NOT NULL,
	"labels" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"ci_conclusion" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "pulls_repo_id_number_pk" PRIMARY KEY("repo_id","number")
);
--> statement-breakpoint
CREATE TABLE "factory"."repos" (
	"id" text PRIMARY KEY NOT NULL,
	"installation_id" text NOT NULL,
	"full_name" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "factory"."webhook_deliveries" (
	"id" text PRIMARY KEY NOT NULL,
	"received_at" timestamp with time zone DEFAULT now() NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "factory"."cards" ADD CONSTRAINT "cards_team_id_teams_id_fk" FOREIGN KEY ("team_id") REFERENCES "kernel"."teams"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "factory"."cards" ADD CONSTRAINT "cards_repo_id_repos_id_fk" FOREIGN KEY ("repo_id") REFERENCES "factory"."repos"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "factory"."cards" ADD CONSTRAINT "cards_orchestrator_id_orchestrators_id_fk" FOREIGN KEY ("orchestrator_id") REFERENCES "factory"."orchestrators"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "factory"."cards" ADD CONSTRAINT "cards_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "kernel"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "factory"."installations" ADD CONSTRAINT "installations_team_id_teams_id_fk" FOREIGN KEY ("team_id") REFERENCES "kernel"."teams"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "factory"."installations" ADD CONSTRAINT "installations_claimed_by_users_id_fk" FOREIGN KEY ("claimed_by") REFERENCES "kernel"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "factory"."issue_links" ADD CONSTRAINT "issue_links_lead_id_leads_id_fk" FOREIGN KEY ("lead_id") REFERENCES "factory"."leads"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "factory"."issue_links" ADD CONSTRAINT "issue_links_repo_id_repos_id_fk" FOREIGN KEY ("repo_id") REFERENCES "factory"."repos"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "factory"."leads" ADD CONSTRAINT "leads_team_id_teams_id_fk" FOREIGN KEY ("team_id") REFERENCES "kernel"."teams"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "factory"."leads" ADD CONSTRAINT "leads_card_id_cards_id_fk" FOREIGN KEY ("card_id") REFERENCES "factory"."cards"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "factory"."messages" ADD CONSTRAINT "messages_team_id_teams_id_fk" FOREIGN KEY ("team_id") REFERENCES "kernel"."teams"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "factory"."messages" ADD CONSTRAINT "messages_lead_id_leads_id_fk" FOREIGN KEY ("lead_id") REFERENCES "factory"."leads"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "factory"."messages" ADD CONSTRAINT "messages_card_id_cards_id_fk" FOREIGN KEY ("card_id") REFERENCES "factory"."cards"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "factory"."orchestrators" ADD CONSTRAINT "orchestrators_team_id_teams_id_fk" FOREIGN KEY ("team_id") REFERENCES "kernel"."teams"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "factory"."orchestrators" ADD CONSTRAINT "orchestrators_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "kernel"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "factory"."pulls" ADD CONSTRAINT "pulls_repo_id_repos_id_fk" FOREIGN KEY ("repo_id") REFERENCES "factory"."repos"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "factory"."repos" ADD CONSTRAINT "repos_installation_id_installations_id_fk" FOREIGN KEY ("installation_id") REFERENCES "factory"."installations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "cards_team_lane" ON "factory"."cards" USING btree ("team_id","lane");--> statement-breakpoint
CREATE INDEX "cards_repo" ON "factory"."cards" USING btree ("repo_id");--> statement-breakpoint
CREATE INDEX "installations_team" ON "factory"."installations" USING btree ("team_id");--> statement-breakpoint
CREATE INDEX "leads_card" ON "factory"."leads" USING btree ("card_id");--> statement-breakpoint
CREATE INDEX "leads_team_state" ON "factory"."leads" USING btree ("team_id","state");--> statement-breakpoint
CREATE INDEX "messages_team_state" ON "factory"."messages" USING btree ("team_id","state");--> statement-breakpoint
CREATE INDEX "messages_lead_state" ON "factory"."messages" USING btree ("lead_id","state");--> statement-breakpoint
CREATE UNIQUE INDEX "messages_kind_github_id" ON "factory"."messages" USING btree ("kind","github_id") WHERE github_id is not null;--> statement-breakpoint
CREATE INDEX "orchestrators_team" ON "factory"."orchestrators" USING btree ("team_id");--> statement-breakpoint
CREATE UNIQUE INDEX "orchestrators_key" ON "factory"."orchestrators" USING btree ("key_hash");--> statement-breakpoint
CREATE UNIQUE INDEX "repos_full_name" ON "factory"."repos" USING btree ("full_name");--> statement-breakpoint
CREATE INDEX "repos_installation" ON "factory"."repos" USING btree ("installation_id");