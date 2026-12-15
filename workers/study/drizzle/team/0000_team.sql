CREATE TABLE `wiki_approvals` (
	`id` text PRIMARY KEY NOT NULL,
	`page_id` text NOT NULL,
	`revision` integer NOT NULL,
	`approved_by` text,
	`note` text DEFAULT '' NOT NULL,
	`created_at` integer NOT NULL
);
--> statement-breakpoint
CREATE INDEX `wiki_approvals_page` ON `wiki_approvals` (`page_id`,`created_at`);--> statement-breakpoint
CREATE TABLE `wiki_citations` (
	`from_page_id` text NOT NULL,
	`ord` integer NOT NULL,
	`session_id` text NOT NULL,
	`start_sec` real NOT NULL,
	`end_sec` real,
	`label` text NOT NULL,
	PRIMARY KEY(`from_page_id`, `ord`)
);
--> statement-breakpoint
CREATE INDEX `wiki_citations_session` ON `wiki_citations` (`session_id`);--> statement-breakpoint
CREATE TABLE `wiki_claims` (
	`page_id` text NOT NULL,
	`anchor` text NOT NULL,
	`ord` integer NOT NULL,
	`text` text NOT NULL,
	`hash` text NOT NULL,
	`status` text NOT NULL,
	`applies` text DEFAULT '' NOT NULL,
	`checked` text DEFAULT '' NOT NULL,
	`tags` text DEFAULT '[]' NOT NULL,
	`doc_ids` text DEFAULT '[]' NOT NULL,
	`source_cites` integer DEFAULT 0 NOT NULL,
	`changed_at` integer NOT NULL,
	PRIMARY KEY(`page_id`, `anchor`)
);
--> statement-breakpoint
CREATE TABLE `wiki_doc_citations` (
	`from_page_id` text NOT NULL,
	`ord` integer NOT NULL,
	`doc_id` text NOT NULL,
	`selector` text NOT NULL,
	`label` text NOT NULL,
	`snapshot_id` text,
	`section_path` text,
	PRIMARY KEY(`from_page_id`, `ord`)
);
--> statement-breakpoint
CREATE INDEX `wiki_doc_citations_doc` ON `wiki_doc_citations` (`doc_id`);--> statement-breakpoint
CREATE TABLE `wiki_gate_results` (
	`id` text PRIMARY KEY NOT NULL,
	`page_id` text NOT NULL,
	`gate` text NOT NULL,
	`result` text NOT NULL,
	`revision` integer NOT NULL,
	`run_id` text NOT NULL,
	`details` text DEFAULT '' NOT NULL,
	`created_by` text,
	`via` text NOT NULL,
	`created_at` integer NOT NULL
);
--> statement-breakpoint
CREATE INDEX `wiki_gate_results_page` ON `wiki_gate_results` (`page_id`,`gate`,`created_at`);--> statement-breakpoint
CREATE TABLE `wiki_index_links` (
	`from_page_id` text NOT NULL,
	`target_norm` text NOT NULL,
	PRIMARY KEY(`from_page_id`, `target_norm`)
);
--> statement-breakpoint
CREATE INDEX `wiki_index_links_target` ON `wiki_index_links` (`target_norm`);--> statement-breakpoint
CREATE TABLE `wiki_index_pages` (
	`id` text PRIMARY KEY NOT NULL,
	`space_id` text NOT NULL,
	`kind` text NOT NULL,
	`title` text NOT NULL,
	`title_norm` text NOT NULL,
	`aliases` text NOT NULL,
	`session_id` text,
	`revision` integer NOT NULL,
	`updated_at` integer NOT NULL,
	`updated_by` text
);
--> statement-breakpoint
CREATE INDEX `wiki_index_pages_space` ON `wiki_index_pages` (`space_id`);--> statement-breakpoint
CREATE TABLE `wiki_links` (
	`from_page_id` text NOT NULL,
	`target_norm` text NOT NULL,
	`target` text NOT NULL,
	`ord` integer NOT NULL,
	PRIMARY KEY(`from_page_id`, `target_norm`)
);
--> statement-breakpoint
CREATE INDEX `wiki_links_target` ON `wiki_links` (`target_norm`);--> statement-breakpoint
CREATE TABLE `wiki_pages` (
	`id` text PRIMARY KEY NOT NULL,
	`show_id` text,
	`team_id` text,
	`kind` text NOT NULL,
	`title` text NOT NULL,
	`title_norm` text NOT NULL,
	`body_md` text DEFAULT '' NOT NULL,
	`aliases` text DEFAULT '[]' NOT NULL,
	`session_id` text,
	`revision` integer DEFAULT 1 NOT NULL,
	`created_by` text,
	`updated_by` text,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	`deleted_at` integer
);
--> statement-breakpoint
CREATE UNIQUE INDEX `wiki_pages_title` ON `wiki_pages` (`show_id`,`title_norm`) WHERE deleted_at is null;--> statement-breakpoint
CREATE UNIQUE INDEX `wiki_pages_team_title` ON `wiki_pages` (`team_id`,`title_norm`) WHERE deleted_at is null and team_id is not null;--> statement-breakpoint
CREATE INDEX `wiki_pages_show` ON `wiki_pages` (`show_id`);--> statement-breakpoint
CREATE INDEX `wiki_pages_session` ON `wiki_pages` (`session_id`);--> statement-breakpoint
CREATE UNIQUE INDEX `wiki_pages_one_hub` ON `wiki_pages` (`show_id`) WHERE kind = 'hub' and deleted_at is null;--> statement-breakpoint
CREATE TABLE `wiki_revisions` (
	`page_id` text NOT NULL,
	`revision` integer NOT NULL,
	`title` text NOT NULL,
	`kind` text NOT NULL,
	`body_md` text NOT NULL,
	`aliases` text NOT NULL,
	`author_id` text,
	`via` text NOT NULL,
	`at` integer NOT NULL,
	PRIMARY KEY(`page_id`, `revision`)
);
--> statement-breakpoint
CREATE TABLE `wiki_uploads` (
	`id` text PRIMARY KEY NOT NULL,
	`object_key` text NOT NULL,
	`expires_at` integer NOT NULL,
	`created_at` integer NOT NULL
);
--> statement-breakpoint
CREATE INDEX `wiki_uploads_expires` ON `wiki_uploads` (`expires_at`);--> statement-breakpoint
CREATE TABLE `wiki_users` (
	`id` text PRIMARY KEY NOT NULL,
	`name` text NOT NULL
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