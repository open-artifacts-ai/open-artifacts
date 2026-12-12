-- #3998 Slice 2: write-only stream keys, additive. A stream key lives in its own
-- table, never in `tokens`: code that does not know this table (an old isolate
-- during a deploy, or a rolled-back release) looks the secret up in `tokens`,
-- finds nothing and refuses it. It is bound to one stream, and to the owner's
-- session_epoch at mint: a suspension, role change, identity reset or erase
-- bumps the epoch and the key stops working for good (never revived by an
-- unsuspend).
CREATE TABLE `stream_keys` (
  `id` text PRIMARY KEY NOT NULL,
  `user_id` text NOT NULL REFERENCES `users`(`id`) ON DELETE CASCADE,
  `label` text NOT NULL,
  `token_hash` text NOT NULL,
  `stream_name` text NOT NULL,
  `epoch` integer NOT NULL,
  `created_at` integer NOT NULL,
  `last_used_at` integer,
  `revoked_at` integer
);
--> statement-breakpoint
CREATE UNIQUE INDEX `stream_keys_token_hash_unique` ON `stream_keys` (`token_hash`);
--> statement-breakpoint
CREATE INDEX `stream_keys_user_idx` ON `stream_keys` (`user_id`);
