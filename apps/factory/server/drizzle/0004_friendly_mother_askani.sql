CREATE TABLE "factory"."install_states" (
	"state" text PRIMARY KEY NOT NULL,
	"team_id" text NOT NULL,
	"user_id" text NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "factory"."install_states" ADD CONSTRAINT "install_states_team_id_teams_id_fk" FOREIGN KEY ("team_id") REFERENCES "kernel"."teams"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "factory"."install_states" ADD CONSTRAINT "install_states_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "kernel"."users"("id") ON DELETE cascade ON UPDATE no action;