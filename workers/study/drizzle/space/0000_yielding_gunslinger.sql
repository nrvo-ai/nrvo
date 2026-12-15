CREATE TABLE `jobs` (
	`id` text PRIMARY KEY NOT NULL,
	`kind` text NOT NULL,
	`recording_id` text,
	`document_id` text,
	`status` text NOT NULL,
	`progress` text,
	`error` text,
	`release` text,
	`attempts` integer DEFAULT 0 NOT NULL,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL
);
--> statement-breakpoint
CREATE INDEX `jobs_created` ON `jobs` (`created_at`);--> statement-breakpoint
CREATE TABLE `spaces` (
	`id` text PRIMARY KEY NOT NULL,
	`team_id` text NOT NULL,
	`name` text NOT NULL,
	`kind` text DEFAULT 'topic' NOT NULL,
	`code` text NOT NULL,
	`description` text DEFAULT '' NOT NULL,
	`topic_map` text DEFAULT '[]' NOT NULL,
	`proposed_sources` text DEFAULT '[]' NOT NULL,
	`export_plugin_name` text,
	`export_license` text,
	`export_author` text,
	`export_repo` text,
	`export_installation_id` text,
	`created_by` text,
	`created_at` integer NOT NULL
);
--> statement-breakpoint
CREATE TABLE `changes` (
	`id` text PRIMARY KEY NOT NULL,
	`at` integer NOT NULL,
	`seq` integer NOT NULL,
	`actor_id` text,
	`via` text NOT NULL,
	`client_name` text,
	`token_id` text,
	`op` text NOT NULL,
	`entity` text NOT NULL,
	`entity_id` text NOT NULL,
	`kind` text NOT NULL,
	`summary` text NOT NULL,
	`session_id` text,
	`show_id` text,
	`team_id` text,
	`before` text,
	`after` text,
	`reverted_at` integer,
	`revert_of` text,
	`group_id` text,
	CONSTRAINT "changes_scope" CHECK(show_id is not null or team_id is not null)
);
--> statement-breakpoint
CREATE INDEX `changes_at` ON `changes` (`at`,`seq`);--> statement-breakpoint
CREATE INDEX `changes_session` ON `changes` (`session_id`,`at`,`seq`);--> statement-breakpoint
CREATE INDEX `changes_show` ON `changes` (`show_id`,`at`,`seq`);--> statement-breakpoint
CREATE INDEX `changes_team` ON `changes` (`team_id`,`at`,`seq`);--> statement-breakpoint
CREATE INDEX `changes_entity` ON `changes` (`entity`,`entity_id`,`at`,`seq`);--> statement-breakpoint
CREATE INDEX `changes_entity_id` ON `changes` (`entity_id`,`at`,`seq`);--> statement-breakpoint
CREATE INDEX `changes_group` ON `changes` (`group_id`);--> statement-breakpoint
CREATE TABLE `outbox` (
	`id` text PRIMARY KEY NOT NULL,
	`kind` text NOT NULL,
	`payload` text NOT NULL,
	`attempts` integer DEFAULT 0 NOT NULL,
	`next_at` integer NOT NULL,
	`created_at` integer NOT NULL
);
--> statement-breakpoint
CREATE INDEX `outbox_next_at` ON `outbox` (`next_at`);