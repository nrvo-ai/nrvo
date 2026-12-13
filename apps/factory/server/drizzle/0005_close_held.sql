-- Custom SQL migration file: the hold queue is gone; close what it still held.
UPDATE factory.messages SET state = 'dismissed' WHERE state = 'held';--> statement-breakpoint
UPDATE factory.cards SET lane = 'closed', held = false, updated_at = now() WHERE held AND lane NOT IN ('merged', 'closed');--> statement-breakpoint
UPDATE factory.cards SET held = false WHERE held;
