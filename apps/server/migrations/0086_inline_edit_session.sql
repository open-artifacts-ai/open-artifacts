ALTER TABLE `versions` ADD `edit_session_id` text;
--> statement-breakpoint
CREATE TABLE `inline_edit_superseded_keys` (
	`r2_key` text PRIMARY KEY NOT NULL,
	`artifact_id` text NOT NULL,
	`superseded_at` integer NOT NULL,
	FOREIGN KEY (`artifact_id`) REFERENCES `artifacts`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `inline_edit_superseded_keys_at_idx` ON `inline_edit_superseded_keys` (`superseded_at`);
