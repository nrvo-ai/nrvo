ALTER TABLE `install_states` ADD `kind` text DEFAULT 'install' NOT NULL;--> statement-breakpoint
ALTER TABLE `install_states` ADD `account_login` text;