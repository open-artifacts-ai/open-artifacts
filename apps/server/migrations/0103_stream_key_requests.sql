-- #3998 Slice 3b: `oa-bus keys create --scope stream` asks, a person approves in a
-- browser. Additive: one new table. A bus machine token may only create a row
-- here (a pending request); the key is minted only when a signed-in person
-- approves it, and is held sealed (AES-GCM under a key derived from the
-- instance secret) until the CLI claims it, then deleted. poll_hash is the
-- sha256 of the CLI's polling secret; the secret itself is never stored.
CREATE TABLE `stream_key_requests` (
  `id` text PRIMARY KEY NOT NULL,
  `user_id` text NOT NULL REFERENCES `users`(`id`) ON DELETE CASCADE,
  `machine_id` text NOT NULL,
  `stream_name` text NOT NULL,
  `label` text NOT NULL,
  `user_code` text NOT NULL,
  `poll_hash` text NOT NULL,
  `outcome` text NOT NULL DEFAULT 'pending' CHECK (`outcome` in ('pending', 'approved', 'denied', 'failed')),
  `created_at` integer NOT NULL,
  `expires_at` integer NOT NULL,
  `last_poll_at` integer,
  `decided_at` integer,
  `key_id` text,
  `sealed_key` text,
  `claimed_at` integer
);
--> statement-breakpoint
CREATE UNIQUE INDEX `stream_key_requests_poll_hash_unique` ON `stream_key_requests` (`poll_hash`);
--> statement-breakpoint
CREATE UNIQUE INDEX `stream_key_requests_user_code_unique` ON `stream_key_requests` (`user_code`);
--> statement-breakpoint
CREATE INDEX `stream_key_requests_user_idx` ON `stream_key_requests` (`user_id`, `expires_at`);
