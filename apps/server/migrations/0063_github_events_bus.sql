-- oa:additive-reviewed
-- oa:verify New GitHub event/follow tables exist cleanly; existing artifact/follows/bus rows untouched.
-- #2619 Step 1: connected GitHub repositories, private access allowlists, agent PR/release follows, verified head SHAs, webhook delivery dedup, and fixed-field event log.
CREATE TABLE `github_repos` (
	`repo` text PRIMARY KEY NOT NULL,
	`visibility` text NOT NULL,
	`installation_id` integer,
	`insider_logins` text DEFAULT '[]' NOT NULL,
	`added_by` text,
	`suspended_at` integer,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	FOREIGN KEY (`added_by`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE set null,
	CONSTRAINT "github_repos_visibility_check" CHECK("visibility" in ('public', 'private'))
);
CREATE INDEX `github_repos_installation_idx` ON `github_repos` (`installation_id`);

CREATE TABLE `github_repo_access` (
	`repo` text NOT NULL,
	`user_id` text NOT NULL,
	`granted_by` text,
	`created_at` integer NOT NULL,
	PRIMARY KEY(`repo`, `user_id`),
	FOREIGN KEY (`repo`) REFERENCES `github_repos`(`repo`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE cascade
);
CREATE INDEX `github_repo_access_user_idx` ON `github_repo_access` (`user_id`);

CREATE TABLE `github_follows` (
	`user_id` text NOT NULL,
	`repo` text NOT NULL,
	`target_kind` text NOT NULL,
	`pr_number` integer NOT NULL,
	`target_id` text NOT NULL,
	`namespace` text NOT NULL,
	`agent_name` text NOT NULL,
	`created_at` integer NOT NULL,
	`last_notice_at` integer,
	PRIMARY KEY(`user_id`, `repo`, `target_kind`, `pr_number`, `namespace`, `agent_name`),
	FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`repo`) REFERENCES `github_repos`(`repo`) ON UPDATE no action ON DELETE cascade,
	CONSTRAINT "github_follows_kind_check" CHECK("target_kind" in ('pr', 'releases'))
);
CREATE INDEX `github_follows_target_idx` ON `github_follows` (`repo`,`target_kind`,`pr_number`);
CREATE INDEX `github_follows_address_idx` ON `github_follows` (`user_id`,`namespace`,`agent_name`);
CREATE INDEX `github_follows_tid_idx` ON `github_follows` (`user_id`,`target_id`);

CREATE TABLE `github_prs` (
	`repo` text NOT NULL,
	`pr_number` integer NOT NULL,
	`head_sha` text NOT NULL,
	`is_same_repo` integer DEFAULT 0 NOT NULL,
	`closed` integer DEFAULT 0 NOT NULL,
	`updated_at` integer NOT NULL,
	PRIMARY KEY(`repo`, `pr_number`),
	FOREIGN KEY (`repo`) REFERENCES `github_repos`(`repo`) ON UPDATE no action ON DELETE cascade
);
CREATE INDEX `github_prs_sha_idx` ON `github_prs` (`repo`,`head_sha`);

CREATE TABLE `github_branch_heads` (
	`repo` text NOT NULL,
	`ref_hash` text NOT NULL,
	`head_sha` text NOT NULL,
	`updated_at` integer NOT NULL,
	PRIMARY KEY(`repo`, `ref_hash`),
	FOREIGN KEY (`repo`) REFERENCES `github_repos`(`repo`) ON UPDATE no action ON DELETE cascade
);
CREATE INDEX `github_branch_heads_sha_idx` ON `github_branch_heads` (`repo`,`head_sha`);

CREATE TABLE `github_deliveries` (
	`delivery_id` text PRIMARY KEY NOT NULL,
	`body_sha256` text NOT NULL,
	`received_at` integer NOT NULL
);
CREATE UNIQUE INDEX `github_deliveries_body_idx` ON `github_deliveries` (`body_sha256`);
CREATE INDEX `github_deliveries_received_idx` ON `github_deliveries` (`received_at`);

CREATE TABLE `github_events` (
	`id` text PRIMARY KEY NOT NULL,
	`delivery_id` text NOT NULL,
	`repo` text NOT NULL,
	`kind` text NOT NULL,
	`pr_number` integer DEFAULT 0 NOT NULL,
	`commit_sha` text,
	`result` text,
	`insider` integer NOT NULL,
	`pushed` integer DEFAULT 0 NOT NULL,
	`received_at` integer NOT NULL,
	FOREIGN KEY (`repo`) REFERENCES `github_repos`(`repo`) ON UPDATE no action ON DELETE cascade,
	CONSTRAINT "github_events_kind_check" CHECK("kind" in ('pr_opened', 'pr_commits', 'pr_review', 'checks_finished', 'pr_merged', 'pr_closed', 'pr_dequeued', 'release_published'))
);
CREATE INDEX `github_events_repo_idx` ON `github_events` (`repo`,`received_at`);
