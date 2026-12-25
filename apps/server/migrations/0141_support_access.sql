-- oa:additive-reviewed
-- oa:verify Additive table support_access_grants for hosted customer-consented read-only support access and short-lived impersonation (open-artifacts-cloud#1132). No existing tables or rows change.

CREATE TABLE `support_access_grants` (
	`id` text PRIMARY KEY NOT NULL,
	`user_id` text NOT NULL REFERENCES `users`(`id`) ON DELETE CASCADE,
	`status` text NOT NULL DEFAULT 'active',
	`created_at` integer NOT NULL,
	`expires_at` integer NOT NULL,
	`revoked_at` integer,
	`redeemed_at` integer,
	`impersonation_sid` text,
	`impersonation_expires_at` integer,
	`impersonation_ended_at` integer,
	`handoff_jti_hash` text,
	`handoff_expires_at` integer,
	`handoff_consumed_at` integer,
	`operator_id` text,
	`reason` text,
	CONSTRAINT `support_access_grants_status_check` CHECK(`status` in ('active', 'live', 'ended', 'revoked'))
);
--> statement-breakpoint
CREATE INDEX `support_access_grants_user_idx` ON `support_access_grants` (`user_id`, `created_at`);
--> statement-breakpoint
CREATE UNIQUE INDEX `support_access_grants_sid_idx` ON `support_access_grants` (`impersonation_sid`) WHERE `impersonation_sid` is not null;
--> statement-breakpoint
CREATE INDEX `support_access_grants_expiry_idx` ON `support_access_grants` (`expires_at`);
