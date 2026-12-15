CREATE TABLE `runs` (
	`id` text PRIMARY KEY NOT NULL,
	`scope` text NOT NULL,
	`snapshot_seq` integer NOT NULL,
	`service_run_id` text,
	`status` text DEFAULT 'queued' NOT NULL,
	`error` text,
	`requested_by` text NOT NULL,
	`created_at` integer NOT NULL
);
--> statement-breakpoint
CREATE INDEX `runs_created` ON `runs` (`created_at`);