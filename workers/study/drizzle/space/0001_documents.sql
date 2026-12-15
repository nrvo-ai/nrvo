CREATE TABLE `doc_sections` (
	`id` text PRIMARY KEY NOT NULL,
	`snapshot_id` text NOT NULL,
	`ordinal` integer NOT NULL,
	`path` text NOT NULL,
	`heading` text NOT NULL,
	`level` integer NOT NULL,
	`start` integer NOT NULL,
	`end` integer NOT NULL,
	`page` integer,
	`text` text NOT NULL,
	`heading_path` text,
	`doc_title` text,
	FOREIGN KEY (`snapshot_id`) REFERENCES `doc_snapshots`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `doc_sections_snapshot_ordinal` ON `doc_sections` (`snapshot_id`,`ordinal`);--> statement-breakpoint
CREATE TABLE `doc_snapshot_texts` (
	`snapshot_id` text NOT NULL,
	`part` integer NOT NULL,
	`text` text NOT NULL,
	PRIMARY KEY(`snapshot_id`, `part`),
	FOREIGN KEY (`snapshot_id`) REFERENCES `doc_snapshots`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE TABLE `doc_snapshots` (
	`id` text PRIMARY KEY NOT NULL,
	`document_id` text NOT NULL,
	`fetched_at` integer NOT NULL,
	`final_url` text NOT NULL,
	`content_type` text NOT NULL,
	`content_hash` text NOT NULL,
	`etag` text,
	`last_modified` text,
	`object_key` text,
	`size_bytes` integer NOT NULL,
	`extracted_at` integer,
	`extractor` text,
	`title` text,
	`chars` integer,
	`licence` text,
	`extract_error` text,
	FOREIGN KEY (`document_id`) REFERENCES `documents`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `doc_snapshots_document` ON `doc_snapshots` (`document_id`,`fetched_at`);--> statement-breakpoint
CREATE TABLE `doc_sources` (
	`id` text PRIMARY KEY NOT NULL,
	`space_id` text NOT NULL,
	`team_id` text NOT NULL,
	`kind` text NOT NULL,
	`value` text NOT NULL,
	`trust` text NOT NULL,
	`label` text,
	`notes` text,
	`auto_approve` integer DEFAULT false NOT NULL,
	`poll_interval_min` integer DEFAULT 360 NOT NULL,
	`last_polled_at` integer,
	`etag` text,
	`last_modified` text,
	`poll_error` text,
	`approved_by` text,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX `doc_sources_space_value` ON `doc_sources` (`space_id`,`kind`,`value`);--> statement-breakpoint
CREATE INDEX `doc_sources_poll` ON `doc_sources` (`kind`,`last_polled_at`);--> statement-breakpoint
CREATE TABLE `documents` (
	`id` text PRIMARY KEY NOT NULL,
	`space_id` text NOT NULL,
	`team_id` text NOT NULL,
	`url` text NOT NULL,
	`title` text,
	`authors` text DEFAULT '[]' NOT NULL,
	`published_at` integer,
	`source_id` text,
	`trust` text,
	`status` text DEFAULT 'proposed' NOT NULL,
	`note` text,
	`proposed_by` text,
	`proposed_via` text,
	`decided_by` text,
	`decided_at` integer,
	`triage_note` text,
	`triage_topic` text,
	`triage_verdict` text,
	`triaged_by` text,
	`triaged_at` integer,
	`latest_snapshot_id` text,
	`last_fetched_at` integer,
	`fetch_error` text,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	FOREIGN KEY (`source_id`) REFERENCES `doc_sources`(`id`) ON UPDATE no action ON DELETE set null
);
--> statement-breakpoint
CREATE UNIQUE INDEX `documents_space_url` ON `documents` (`space_id`,`url`);--> statement-breakpoint
CREATE INDEX `documents_space_status` ON `documents` (`space_id`,`status`,`created_at`);--> statement-breakpoint
CREATE TABLE `feed_items` (
	`id` text PRIMARY KEY NOT NULL,
	`source_id` text NOT NULL,
	`url` text NOT NULL,
	`title` text,
	`published_at` integer,
	`seen_at` integer NOT NULL,
	`document_id` text,
	FOREIGN KEY (`source_id`) REFERENCES `doc_sources`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`document_id`) REFERENCES `documents`(`id`) ON UPDATE no action ON DELETE set null
);
--> statement-breakpoint
CREATE UNIQUE INDEX `feed_items_source_url` ON `feed_items` (`source_id`,`url`);--> statement-breakpoint
ALTER TABLE `jobs` ADD `source_id` text;