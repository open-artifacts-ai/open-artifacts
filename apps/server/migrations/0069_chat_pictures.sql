CREATE TABLE `chat_pictures` (
	`id` text PRIMARY KEY NOT NULL,
	`artifact_id` text NOT NULL REFERENCES artifacts(id) ON DELETE CASCADE,
	`user_id` text NOT NULL,
	`type` text NOT NULL,
	`r2_key` text NOT NULL,
	`bytes` integer NOT NULL,
	`w` integer DEFAULT 0 NOT NULL,
	`h` integer DEFAULT 0 NOT NULL,
	`expected_sha256` text,
	`alt` text,
	`message_id` text,
	`position` integer,
	`created_at` integer NOT NULL,
	`received_at` integer
);
--> statement-breakpoint
CREATE INDEX `chat_pictures_artifact_idx` ON `chat_pictures` (`artifact_id`,`message_id`);
--> statement-breakpoint
CREATE INDEX `chat_pictures_user_idx` ON `chat_pictures` (`user_id`,`created_at`);
