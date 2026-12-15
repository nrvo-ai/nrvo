-- Custom SQL migration file: the hold queue is gone; close what it still held.
UPDATE `messages` SET `state` = 'dismissed' WHERE `state` = 'held';--> statement-breakpoint
UPDATE `cards` SET `lane` = 'closed', `held` = 0, `updated_at` = CAST(unixepoch('subsec') * 1000 AS INTEGER) WHERE `held` = 1 AND `lane` NOT IN ('merged', 'closed');--> statement-breakpoint
UPDATE `cards` SET `held` = 0 WHERE `held` = 1;
