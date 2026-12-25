-- oa:additive-reviewed
-- oa:verify Three new nullable columns on tokens for fine-grained scoped PATs (#5782): scopes (JSON array of granted scopes, NULL = legacy full/read token), bus_recipient (optional pinned recipient for bus:send), and expires_at (optional unix ms expiry timestamp). No existing rows change.

ALTER TABLE `tokens` ADD `scopes` text;
--> statement-breakpoint
ALTER TABLE `tokens` ADD `bus_recipient` text;
--> statement-breakpoint
ALTER TABLE `tokens` ADD `expires_at` integer;
