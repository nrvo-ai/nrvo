CREATE TABLE `cards` (
	`id` text PRIMARY KEY NOT NULL,
	`team_id` text NOT NULL,
	`repo_id` text NOT NULL,
	`title` text NOT NULL,
	`body` text DEFAULT '' NOT NULL,
	`source` text NOT NULL,
	`source_number` integer,
	`issue_number` integer,
	`lane` text DEFAULT 'requested' NOT NULL,
	`held` integer DEFAULT false NOT NULL,
	`prev_lane` text,
	`blocked_reason` text,
	`orchestrator_id` text,
	`lead_id` text,
	`created_by` text,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	FOREIGN KEY (`repo_id`) REFERENCES `repos`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`orchestrator_id`) REFERENCES `orchestrators`(`id`) ON UPDATE no action ON DELETE set null
);
--> statement-breakpoint
CREATE INDEX `cards_team_lane` ON `cards` (`team_id`,`lane`);--> statement-breakpoint
CREATE INDEX `cards_repo` ON `cards` (`repo_id`);--> statement-breakpoint
CREATE TABLE `issue_links` (
	`lead_id` text NOT NULL,
	`repo_id` text NOT NULL,
	`issue_number` integer NOT NULL,
	`created_at` integer NOT NULL,
	PRIMARY KEY(`lead_id`, `repo_id`, `issue_number`),
	FOREIGN KEY (`lead_id`) REFERENCES `leads`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`repo_id`) REFERENCES `repos`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE TABLE `leads` (
	`id` text PRIMARY KEY NOT NULL,
	`team_id` text NOT NULL,
	`user_id` text NOT NULL,
	`card_id` text NOT NULL,
	`feature` text NOT NULL,
	`label` text NOT NULL,
	`branch` text NOT NULL,
	`pr_number` integer,
	`adopted` integer DEFAULT false NOT NULL,
	`key_hash` text NOT NULL,
	`host` text NOT NULL,
	`tmux_session` text NOT NULL,
	`state` text DEFAULT 'active' NOT NULL,
	`last_seen_at` integer,
	`created_at` integer NOT NULL,
	FOREIGN KEY (`card_id`) REFERENCES `cards`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `leads_card` ON `leads` (`card_id`);--> statement-breakpoint
CREATE INDEX `leads_team_state` ON `leads` (`team_id`,`state`);--> statement-breakpoint
CREATE TABLE `messages` (
	`id` text PRIMARY KEY NOT NULL,
	`team_id` text NOT NULL,
	`target` text NOT NULL,
	`lead_id` text,
	`card_id` text,
	`kind` text NOT NULL,
	`state` text NOT NULL,
	`repo_full_name` text NOT NULL,
	`number` integer NOT NULL,
	`github_id` text,
	`url` text NOT NULL,
	`author_login` text NOT NULL,
	`author_association` text NOT NULL,
	`body` text DEFAULT '' NOT NULL,
	`reply_url` text,
	`delivered_at` integer,
	`answered_at` integer,
	`created_at` integer NOT NULL,
	FOREIGN KEY (`lead_id`) REFERENCES `leads`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`card_id`) REFERENCES `cards`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `messages_team_state` ON `messages` (`team_id`,`state`);--> statement-breakpoint
CREATE INDEX `messages_lead_state` ON `messages` (`lead_id`,`state`);--> statement-breakpoint
CREATE UNIQUE INDEX `messages_kind_github_id` ON `messages` (`kind`,`github_id`) WHERE github_id is not null;--> statement-breakpoint
CREATE TABLE `orchestrators` (
	`id` text PRIMARY KEY NOT NULL,
	`team_id` text NOT NULL,
	`user_id` text,
	`key_hash` text NOT NULL,
	`host` text NOT NULL,
	`last_seen_at` integer,
	`retired_at` integer,
	`created_at` integer NOT NULL
);
--> statement-breakpoint
CREATE INDEX `orchestrators_team` ON `orchestrators` (`team_id`);--> statement-breakpoint
CREATE UNIQUE INDEX `orchestrators_key` ON `orchestrators` (`key_hash`);--> statement-breakpoint
CREATE TABLE `pulls` (
	`repo_id` text NOT NULL,
	`number` integer NOT NULL,
	`state` text NOT NULL,
	`draft` integer DEFAULT false NOT NULL,
	`merged` integer DEFAULT false NOT NULL,
	`mergeable` integer,
	`head_sha` text NOT NULL,
	`labels` text DEFAULT '[]' NOT NULL,
	`ci_conclusion` text,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	PRIMARY KEY(`repo_id`, `number`),
	FOREIGN KEY (`repo_id`) REFERENCES `repos`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE TABLE `repos` (
	`id` text PRIMARY KEY NOT NULL,
	`github_id` text NOT NULL,
	`installation_id` text NOT NULL,
	`full_name` text NOT NULL,
	`created_at` integer NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX `repos_github_id` ON `repos` (`github_id`);--> statement-breakpoint
CREATE UNIQUE INDEX `repos_full_name` ON `repos` (`full_name`);--> statement-breakpoint
CREATE INDEX `repos_installation` ON `repos` (`installation_id`);