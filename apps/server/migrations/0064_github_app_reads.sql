-- oa:additive-reviewed
-- oa:verify GitHub App metadata config and cached read tables exist cleanly; zero secrets stored.
-- #2619 Step 2: self-hosted GitHub App metadata (never private keys or tokens) and ETag-cached shared GitHub reads.
CREATE TABLE `github_app_config` (
	`id` text PRIMARY KEY NOT NULL,
	`app_id` text NOT NULL,
	`app_slug` text NOT NULL,
	`permissions_ok` integer DEFAULT 0 NOT NULL,
	`permissions_error` text,
	`permissions_checked_at` integer,
	`connected_by` text,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	FOREIGN KEY (`connected_by`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE set null
);

CREATE TABLE `github_read_cache` (
	`cache_key` text PRIMARY KEY NOT NULL,
	`repo` text NOT NULL,
	`kind` text NOT NULL,
	`etag` text,
	`payload_json` text NOT NULL,
	`fetched_at` integer NOT NULL,
	`expires_at` integer NOT NULL,
	FOREIGN KEY (`repo`) REFERENCES `github_repos`(`repo`) ON UPDATE no action ON DELETE cascade
);
CREATE INDEX `github_read_cache_repo_idx` ON `github_read_cache` (`repo`);
CREATE INDEX `github_read_cache_expires_idx` ON `github_read_cache` (`expires_at`);

-- Per-connection repo-read opt-in (#2619 Step 2): default OFF until a member enables it.
alter table tokens add column github_reads integer not null default 0;
alter table agent_grants add column github_reads integer not null default 0;
