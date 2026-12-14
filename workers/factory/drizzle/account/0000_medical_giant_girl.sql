CREATE TABLE `install_states` (
	`state` text PRIMARY KEY NOT NULL,
	`team_id` text NOT NULL,
	`user_id` text NOT NULL,
	`expires_at` integer NOT NULL,
	`created_at` integer NOT NULL
);
--> statement-breakpoint
CREATE TABLE `installations` (
	`id` text PRIMARY KEY NOT NULL,
	`team_id` text,
	`account_login` text NOT NULL,
	`account_type` text NOT NULL,
	`claimed_by` text,
	`suspended` integer DEFAULT false NOT NULL,
	`created_at` integer NOT NULL
);
--> statement-breakpoint
CREATE INDEX `installations_team` ON `installations` (`team_id`);--> statement-breakpoint
CREATE TABLE `personal_teams` (
	`user_id` text PRIMARY KEY NOT NULL,
	`team_id` text NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX `personal_teams_team` ON `personal_teams` (`team_id`);--> statement-breakpoint
CREATE TABLE `webhook_deliveries` (
	`id` text PRIMARY KEY NOT NULL,
	`received_at` integer NOT NULL,
	`created_at` integer NOT NULL
);
