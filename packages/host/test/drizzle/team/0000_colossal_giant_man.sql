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
CREATE TABLE `notes` (
	`id` text PRIMARY KEY NOT NULL,
	`body` text NOT NULL
);
