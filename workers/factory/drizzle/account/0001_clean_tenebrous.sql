CREATE TABLE `claim_waiters` (
	`installation_id` text NOT NULL,
	`instance_id` text NOT NULL,
	`created_at` integer NOT NULL,
	PRIMARY KEY(`installation_id`, `instance_id`)
);
--> statement-breakpoint
CREATE TABLE `webhook_payload_chunks` (
	`delivery_id` text NOT NULL,
	`seq` integer NOT NULL,
	`data` text NOT NULL,
	PRIMARY KEY(`delivery_id`, `seq`)
);
--> statement-breakpoint
ALTER TABLE `webhook_deliveries` ADD `event` text DEFAULT '' NOT NULL;--> statement-breakpoint
ALTER TABLE `webhook_deliveries` ADD `installation_id` text;