CREATE TABLE `exposures` (
	`id` text PRIMARY KEY NOT NULL,
	`from_id` text NOT NULL,
	`to_id` text NOT NULL,
	`kind` text NOT NULL,
	`effect` text NOT NULL,
	`strength` real NOT NULL,
	`citation_date` text,
	`citations` text DEFAULT '[]' NOT NULL,
	`note` text DEFAULT '' NOT NULL,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL
);
--> statement-breakpoint
CREATE INDEX `exposures_from` ON `exposures` (`from_id`);--> statement-breakpoint
CREATE INDEX `exposures_to` ON `exposures` (`to_id`);--> statement-breakpoint
CREATE TABLE `labels` (
	`id` text PRIMARY KEY NOT NULL,
	`name` text NOT NULL,
	`description` text DEFAULT '' NOT NULL,
	`level` integer NOT NULL,
	`specialist` text NOT NULL,
	`weighting` text DEFAULT 'equal' NOT NULL,
	`evidence` text DEFAULT '[]' NOT NULL,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL
);
--> statement-breakpoint
CREATE TABLE `memberships` (
	`id` text PRIMARY KEY NOT NULL,
	`label_id` text NOT NULL,
	`member_kind` text NOT NULL,
	`member_id` text NOT NULL,
	`since` text,
	`until` text,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX `memberships_member` ON `memberships` (`label_id`,`member_kind`,`member_id`);--> statement-breakpoint
CREATE INDEX `memberships_of` ON `memberships` (`member_kind`,`member_id`);--> statement-breakpoint
CREATE TABLE `notes` (
	`id` text PRIMARY KEY NOT NULL,
	`kind` text NOT NULL,
	`title` text NOT NULL,
	`body` text NOT NULL,
	`refs` text DEFAULT '[]' NOT NULL,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL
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