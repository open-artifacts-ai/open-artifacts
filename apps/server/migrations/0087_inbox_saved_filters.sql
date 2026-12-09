-- #4145 Slice 2: Per-user saved inbox filter queries (gated behind inbox.search_v2).
CREATE TABLE IF NOT EXISTS `inbox_saved_filters` (
	`id` text PRIMARY KEY NOT NULL,
	`user_id` text NOT NULL,
	`name` text NOT NULL,
	`query` text NOT NULL,
	`position` integer DEFAULT 0 NOT NULL,
	`created_at` text NOT NULL,
	`updated_at` text NOT NULL,
	FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `inbox_saved_filters_user_pos_idx` ON `inbox_saved_filters` (`user_id`, `position`, `created_at`);
