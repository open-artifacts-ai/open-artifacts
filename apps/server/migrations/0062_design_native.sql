-- oa:non-additive
-- oa:verify Compare archive flags, rowids, FTS joins, ACL and dependent rows before and after; check foreign_key_check and integrity_check.
-- Drop foreign-key children first, then restore parents first with original rowids.
-- The FTS table stays in place and continues to join to the same artifact rowids.
CREATE TABLE "_oa0062_artifacts" AS SELECT rowid AS "_original_rowid", "id", "owner_id", "title", "description", "format", "visibility", "current_version", "capabilities", "allow_anonymous_writes", "has_thumbnail", "last_agent_name", "last_agent_version", "created_at", "updated_at", "deleted_at", "purge_attempts", "purge_after", "thumbnail_version", "space_id", "data_writers", "comments", "comment_access", "doc", "archived" FROM "artifacts";--> statement-breakpoint
CREATE TABLE "_oa0062_versions" AS SELECT rowid AS "_original_rowid", "artifact_id", "version", "entry", "manifest", "language", "message", "agent_name", "agent_version", "created_by", "created_at", "text_indexed", "format", "agent_via", "index_failed", "thumb_failed", "agent_identity", "doc_save" FROM "versions";--> statement-breakpoint
CREATE TABLE "_oa0062_shares" AS SELECT rowid AS "_original_rowid", "artifact_id", "email", "role", "created_by", "created_at", "can_comment", "share_id" FROM "shares";--> statement-breakpoint
CREATE TABLE "_oa0062_follows" AS SELECT rowid AS "_original_rowid", "user_id", "artifact_id", "namespace", "agent_name", "created_at", "last_notice_at" FROM "follows";--> statement-breakpoint
CREATE TABLE "_oa0062_artifact_asks" AS SELECT rowid AS "_original_rowid", "artifact_id", "thread_id", "comment_id", "addressee", "open", "answered", "question", "asker", "asked_at", "confirm", "held" FROM "artifact_asks";--> statement-breakpoint
CREATE TABLE "_oa0062_version_contributors" AS SELECT rowid AS "_original_rowid", "artifact_id", "version", "kind", "key", "user_id", "agent_name", "agent_version", "agent_via" FROM "version_contributors";--> statement-breakpoint
CREATE TABLE "_oa0062_inbox_items" AS SELECT rowid AS "_original_rowid", "id", "user_id", "kind", "level", "key", "artifact_id", "thread_id", "comment_id", "actor", "excerpt", "agent_name", "created_at", "read_at" FROM "inbox_items";--> statement-breakpoint
CREATE TABLE "_oa0062_agent_listens" AS SELECT rowid AS "_original_rowid", "id", "owner_id", "member_id", "scope", "artifact_id", "space_id", "until", "created_via", "created_at", "removed_at" FROM "agent_listens";--> statement-breakpoint
CREATE TABLE "_oa0062_held_requests" AS SELECT rowid AS "_original_rowid", "id", "receiver_id", "sender_id", "artifact_id", "created_at", "last_at", "quiet_until" FROM "held_requests";--> statement-breakpoint
CREATE TABLE "_oa0062_listed_deliveries" AS SELECT rowid AS "_original_rowid", "id", "receiver_id", "sender_id", "artifact_id", "comment_id", "agent_key", "created_at" FROM "listed_deliveries";--> statement-breakpoint
CREATE TABLE "_oa0062_held_request_items" AS SELECT rowid AS "_original_rowid", "id", "request_id", "thread_id", "comment_id", "agent_key", "way", "state", "created_at", "expires_at" FROM "held_request_items";--> statement-breakpoint
CREATE TABLE "_oa0062_legacy_viewer_comments" AS SELECT rowid AS "_original_rowid", "id", "artifact_id", "email", "can_comment" FROM "legacy_viewer_comments";--> statement-breakpoint
DROP TABLE "legacy_viewer_comments";--> statement-breakpoint
DROP TABLE "held_request_items";--> statement-breakpoint
DROP TABLE "listed_deliveries";--> statement-breakpoint
DROP TABLE "held_requests";--> statement-breakpoint
DROP TABLE "agent_listens";--> statement-breakpoint
DROP TABLE "inbox_items";--> statement-breakpoint
DROP TABLE "version_contributors";--> statement-breakpoint
DROP TABLE "artifact_asks";--> statement-breakpoint
DROP TABLE "follows";--> statement-breakpoint
DROP TABLE "shares";--> statement-breakpoint
DROP TABLE "versions";--> statement-breakpoint
DROP TABLE "artifacts";--> statement-breakpoint
CREATE TABLE `artifacts` (
	`id` text PRIMARY KEY NOT NULL,
	`owner_id` text NOT NULL,
	`title` text NOT NULL,
	`description` text,
	`format` text NOT NULL,
	`visibility` text DEFAULT 'private' NOT NULL,
	`current_version` integer DEFAULT 0 NOT NULL,
	`capabilities` text DEFAULT '{"db":false,"viewer":false,"storage":false}' NOT NULL,
	`allow_anonymous_writes` integer DEFAULT 0 NOT NULL,
	`has_thumbnail` integer DEFAULT 0 NOT NULL,
	`last_agent_name` text,
	`last_agent_version` text,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	`deleted_at` integer, `purge_attempts` integer DEFAULT 0 NOT NULL, `purge_after` integer, `thumbnail_version` integer, `space_id` text REFERENCES spaces(id), `data_writers` text DEFAULT 'viewers' NOT NULL CONSTRAINT "artifacts_data_writers_check" CHECK("data_writers" in ('viewers', 'editors')), `comments` integer DEFAULT 1 NOT NULL CONSTRAINT "artifacts_comments_check" CHECK("comments" in (0, 1)), `comment_access` text DEFAULT 'everyone' NOT NULL, `doc` integer DEFAULT 0 NOT NULL CONSTRAINT "artifacts_doc_check" CHECK("doc" in (0, 1)), archived INTEGER NOT NULL DEFAULT 0,
	FOREIGN KEY (`owner_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE no action,
	CONSTRAINT "artifacts_allow_anon_check" CHECK("artifacts"."allow_anonymous_writes" in (0, 1)),
	CONSTRAINT "artifacts_thumbnail_check" CHECK("artifacts"."has_thumbnail" in (0, 1)),
	CONSTRAINT "artifacts_capabilities_json_check" CHECK(json_valid("artifacts"."capabilities")),
	CONSTRAINT "artifacts_format_check" CHECK("format" in ('html', 'markdown', 'code', 'pdf', 'image', 'design')),
	CONSTRAINT "artifacts_visibility_check" CHECK("visibility" in ('private', 'team', 'public'))
);--> statement-breakpoint
INSERT INTO "artifacts" (rowid, "id", "owner_id", "title", "description", "format", "visibility", "current_version", "capabilities", "allow_anonymous_writes", "has_thumbnail", "last_agent_name", "last_agent_version", "created_at", "updated_at", "deleted_at", "purge_attempts", "purge_after", "thumbnail_version", "space_id", "data_writers", "comments", "comment_access", "doc", "archived")
SELECT "_original_rowid", "id", "owner_id", "title", "description", "format", "visibility", "current_version", "capabilities", "allow_anonymous_writes", "has_thumbnail", "last_agent_name", "last_agent_version", "created_at", "updated_at", "deleted_at", "purge_attempts", "purge_after", "thumbnail_version", "space_id", "data_writers", "comments", "comment_access", "doc", "archived" FROM "_oa0062_artifacts" ORDER BY "_original_rowid";--> statement-breakpoint
DROP TABLE "_oa0062_artifacts";--> statement-breakpoint
CREATE TABLE `versions` (
	`artifact_id` text NOT NULL,
	`version` integer NOT NULL,
	`entry` text NOT NULL,
	`manifest` text DEFAULT '[]' NOT NULL,
	`language` text,
	`message` text,
	`agent_name` text,
	`agent_version` text,
	`created_by` text NOT NULL,
	`created_at` integer NOT NULL,
	`text_indexed` integer DEFAULT 0 NOT NULL, `format` text CONSTRAINT "versions_format_check" CHECK("format" in ('html', 'markdown', 'code', 'pdf', 'image', 'design')), `agent_via` text, `index_failed` integer DEFAULT 0 NOT NULL, `thumb_failed` integer DEFAULT 0 NOT NULL, `agent_identity` text, `doc_save` text,
	PRIMARY KEY(`artifact_id`, `version`),
	FOREIGN KEY (`artifact_id`) REFERENCES `artifacts`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`created_by`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE no action,
	CONSTRAINT "versions_manifest_json_check" CHECK(json_valid("versions"."manifest"))
);--> statement-breakpoint
INSERT INTO "versions" (rowid, "artifact_id", "version", "entry", "manifest", "language", "message", "agent_name", "agent_version", "created_by", "created_at", "text_indexed", "format", "agent_via", "index_failed", "thumb_failed", "agent_identity", "doc_save")
SELECT "_original_rowid", "artifact_id", "version", "entry", "manifest", "language", "message", "agent_name", "agent_version", "created_by", "created_at", "text_indexed", "format", "agent_via", "index_failed", "thumb_failed", "agent_identity", "doc_save" FROM "_oa0062_versions" ORDER BY "_original_rowid";--> statement-breakpoint
DROP TABLE "_oa0062_versions";--> statement-breakpoint
CREATE TABLE `shares` (
	`artifact_id` text NOT NULL,
	`email` text NOT NULL COLLATE NOCASE,
	`role` text NOT NULL,
	`created_by` text NOT NULL,
	`created_at` integer NOT NULL, `can_comment` integer DEFAULT 0 NOT NULL, share_id TEXT,
	PRIMARY KEY(`artifact_id`, `email`),
	FOREIGN KEY (`artifact_id`) REFERENCES `artifacts`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`created_by`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE no action,
	CONSTRAINT "shares_role_check" CHECK("role" in ('viewer', 'editor'))
);--> statement-breakpoint
INSERT INTO "shares" (rowid, "artifact_id", "email", "role", "created_by", "created_at", "can_comment", "share_id")
SELECT "_original_rowid", "artifact_id", "email", "role", "created_by", "created_at", "can_comment", "share_id" FROM "_oa0062_shares" ORDER BY "_original_rowid";--> statement-breakpoint
DROP TABLE "_oa0062_shares";--> statement-breakpoint
CREATE TABLE `follows` (
	`user_id` text NOT NULL,
	`artifact_id` text NOT NULL,
	`namespace` text NOT NULL,
	`agent_name` text NOT NULL,
	`created_at` integer NOT NULL,
	`last_notice_at` integer,
	PRIMARY KEY(`user_id`, `artifact_id`, `namespace`, `agent_name`),
	FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`artifact_id`) REFERENCES `artifacts`(`id`) ON UPDATE no action ON DELETE cascade
);--> statement-breakpoint
INSERT INTO "follows" (rowid, "user_id", "artifact_id", "namespace", "agent_name", "created_at", "last_notice_at")
SELECT "_original_rowid", "user_id", "artifact_id", "namespace", "agent_name", "created_at", "last_notice_at" FROM "_oa0062_follows" ORDER BY "_original_rowid";--> statement-breakpoint
DROP TABLE "_oa0062_follows";--> statement-breakpoint
CREATE TABLE `artifact_asks` (
	`artifact_id` text NOT NULL,
	`thread_id` text NOT NULL,
	`comment_id` text NOT NULL,
	`addressee` text NOT NULL,
	`open` integer NOT NULL,
	`answered` integer DEFAULT 0 NOT NULL, `question` text, `asker` text, `asked_at` text, `confirm` integer, `held` integer DEFAULT 0 NOT NULL,
	PRIMARY KEY(`artifact_id`, `comment_id`, `addressee`),
	FOREIGN KEY (`artifact_id`) REFERENCES `artifacts`(`id`) ON UPDATE no action ON DELETE cascade
);--> statement-breakpoint
INSERT INTO "artifact_asks" (rowid, "artifact_id", "thread_id", "comment_id", "addressee", "open", "answered", "question", "asker", "asked_at", "confirm", "held")
SELECT "_original_rowid", "artifact_id", "thread_id", "comment_id", "addressee", "open", "answered", "question", "asker", "asked_at", "confirm", "held" FROM "_oa0062_artifact_asks" ORDER BY "_original_rowid";--> statement-breakpoint
DROP TABLE "_oa0062_artifact_asks";--> statement-breakpoint
CREATE TABLE `version_contributors` (
	`artifact_id` text NOT NULL,
	`version` integer NOT NULL,
	`kind` text NOT NULL,
	`key` text NOT NULL,
	`user_id` text,
	`agent_name` text,
	`agent_version` text,
	`agent_via` text,
	PRIMARY KEY(`artifact_id`, `version`, `kind`, `key`),
	FOREIGN KEY (`artifact_id`) REFERENCES `artifacts`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE set null,
	CONSTRAINT "version_contributors_kind_check" CHECK("kind" in ('person', 'agent'))
);--> statement-breakpoint
INSERT INTO "version_contributors" (rowid, "artifact_id", "version", "kind", "key", "user_id", "agent_name", "agent_version", "agent_via")
SELECT "_original_rowid", "artifact_id", "version", "kind", "key", "user_id", "agent_name", "agent_version", "agent_via" FROM "_oa0062_version_contributors" ORDER BY "_original_rowid";--> statement-breakpoint
DROP TABLE "_oa0062_version_contributors";--> statement-breakpoint
CREATE TABLE `inbox_items` (
	`id` text PRIMARY KEY NOT NULL,
	`user_id` text NOT NULL,
	`kind` text NOT NULL,
	`level` text NOT NULL,
	`key` text NOT NULL,
	`artifact_id` text NOT NULL,
	`thread_id` text,
	`comment_id` text,
	`actor` text NOT NULL,
	`excerpt` text NOT NULL,
	`agent_name` text,
	`created_at` integer NOT NULL,
	`read_at` integer,
	FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`artifact_id`) REFERENCES `artifacts`(`id`) ON UPDATE no action ON DELETE cascade,
	CONSTRAINT "inbox_items_kind" CHECK("kind" in ('mention', 'reply', 'comment', 'share', 'decision')),
	CONSTRAINT "inbox_items_level" CHECK("level" in ('needs_you', 'update'))
);--> statement-breakpoint
INSERT INTO "inbox_items" (rowid, "id", "user_id", "kind", "level", "key", "artifact_id", "thread_id", "comment_id", "actor", "excerpt", "agent_name", "created_at", "read_at")
SELECT "_original_rowid", "id", "user_id", "kind", "level", "key", "artifact_id", "thread_id", "comment_id", "actor", "excerpt", "agent_name", "created_at", "read_at" FROM "_oa0062_inbox_items" ORDER BY "_original_rowid";--> statement-breakpoint
DROP TABLE "_oa0062_inbox_items";--> statement-breakpoint
CREATE TABLE `agent_listens` (
	`id` text PRIMARY KEY NOT NULL,
	`owner_id` text NOT NULL,
	`member_id` text NOT NULL,
	`scope` text NOT NULL,
	`artifact_id` text,
	`space_id` text,
	`until` integer NOT NULL,
	`created_via` text NOT NULL,
	`created_at` integer NOT NULL,
	`removed_at` integer,
	FOREIGN KEY (`owner_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`member_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`artifact_id`) REFERENCES `artifacts`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`space_id`) REFERENCES `spaces`(`id`) ON UPDATE no action ON DELETE cascade,
	CONSTRAINT "agent_listens_scope" CHECK("scope" in ('page', 'space', 'all'))
);--> statement-breakpoint
INSERT INTO "agent_listens" (rowid, "id", "owner_id", "member_id", "scope", "artifact_id", "space_id", "until", "created_via", "created_at", "removed_at")
SELECT "_original_rowid", "id", "owner_id", "member_id", "scope", "artifact_id", "space_id", "until", "created_via", "created_at", "removed_at" FROM "_oa0062_agent_listens" ORDER BY "_original_rowid";--> statement-breakpoint
DROP TABLE "_oa0062_agent_listens";--> statement-breakpoint
CREATE TABLE `held_requests` (
	`id` text PRIMARY KEY NOT NULL,
	`receiver_id` text NOT NULL,
	`sender_id` text NOT NULL,
	`artifact_id` text NOT NULL,
	`created_at` integer NOT NULL,
	`last_at` integer NOT NULL,
	`quiet_until` integer,
	FOREIGN KEY (`receiver_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`sender_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`artifact_id`) REFERENCES `artifacts`(`id`) ON UPDATE no action ON DELETE cascade
);--> statement-breakpoint
INSERT INTO "held_requests" (rowid, "id", "receiver_id", "sender_id", "artifact_id", "created_at", "last_at", "quiet_until")
SELECT "_original_rowid", "id", "receiver_id", "sender_id", "artifact_id", "created_at", "last_at", "quiet_until" FROM "_oa0062_held_requests" ORDER BY "_original_rowid";--> statement-breakpoint
DROP TABLE "_oa0062_held_requests";--> statement-breakpoint
CREATE TABLE `listed_deliveries` (
	`id` text PRIMARY KEY NOT NULL,
	`receiver_id` text NOT NULL,
	`sender_id` text NOT NULL,
	`artifact_id` text NOT NULL,
	`comment_id` text NOT NULL,
	`agent_key` text NOT NULL,
	`created_at` integer NOT NULL,
	FOREIGN KEY (`receiver_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`sender_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`artifact_id`) REFERENCES `artifacts`(`id`) ON UPDATE no action ON DELETE cascade
);--> statement-breakpoint
INSERT INTO "listed_deliveries" (rowid, "id", "receiver_id", "sender_id", "artifact_id", "comment_id", "agent_key", "created_at")
SELECT "_original_rowid", "id", "receiver_id", "sender_id", "artifact_id", "comment_id", "agent_key", "created_at" FROM "_oa0062_listed_deliveries" ORDER BY "_original_rowid";--> statement-breakpoint
DROP TABLE "_oa0062_listed_deliveries";--> statement-breakpoint
CREATE TABLE `held_request_items` (
	`id` text PRIMARY KEY NOT NULL,
	`request_id` text NOT NULL,
	`thread_id` text NOT NULL,
	`comment_id` text NOT NULL,
	`agent_key` text NOT NULL,
	`way` text NOT NULL,
	`state` text DEFAULT 'held' NOT NULL,
	`created_at` integer NOT NULL,
	`expires_at` integer NOT NULL,
	FOREIGN KEY (`request_id`) REFERENCES `held_requests`(`id`) ON UPDATE no action ON DELETE cascade,
	CONSTRAINT "held_items_way" CHECK("way" in ('mention', 'reply', 'ask', 'page')),
	CONSTRAINT "held_items_state" CHECK("state" in ('held', 'allowed', 'lapsed', 'withdrawn'))
);--> statement-breakpoint
INSERT INTO "held_request_items" (rowid, "id", "request_id", "thread_id", "comment_id", "agent_key", "way", "state", "created_at", "expires_at")
SELECT "_original_rowid", "id", "request_id", "thread_id", "comment_id", "agent_key", "way", "state", "created_at", "expires_at" FROM "_oa0062_held_request_items" ORDER BY "_original_rowid";--> statement-breakpoint
DROP TABLE "_oa0062_held_request_items";--> statement-breakpoint
CREATE TABLE legacy_viewer_comments (
  id INTEGER PRIMARY KEY,
  artifact_id TEXT NOT NULL,
  email TEXT NOT NULL COLLATE NOCASE,
  can_comment INTEGER NOT NULL,
  FOREIGN KEY (artifact_id, email) REFERENCES shares (artifact_id, email) ON DELETE CASCADE
);--> statement-breakpoint
INSERT INTO "legacy_viewer_comments" (rowid, "id", "artifact_id", "email", "can_comment")
SELECT "_original_rowid", "id", "artifact_id", "email", "can_comment" FROM "_oa0062_legacy_viewer_comments" ORDER BY "_original_rowid";--> statement-breakpoint
DROP TABLE "_oa0062_legacy_viewer_comments";--> statement-breakpoint
CREATE INDEX `artifacts_deleted_idx` ON `artifacts` (`deleted_at`) WHERE "artifacts"."deleted_at" is not null;--> statement-breakpoint
CREATE INDEX `artifacts_owner_deleted_idx` ON `artifacts` (`owner_id`,`deleted_at`) WHERE "artifacts"."deleted_at" is not null;--> statement-breakpoint
CREATE INDEX `artifacts_owner_updated_live_idx` ON `artifacts` (`owner_id`,`updated_at`) WHERE "artifacts"."deleted_at" is null;--> statement-breakpoint
CREATE INDEX `artifacts_space_live_idx` ON `artifacts` (`space_id`) WHERE "artifacts"."deleted_at" is null;--> statement-breakpoint
CREATE INDEX `artifacts_visibility_updated_live_idx` ON `artifacts` (`visibility`,`updated_at`) WHERE "artifacts"."deleted_at" is null;--> statement-breakpoint
CREATE TRIGGER `artifacts_space_default`
AFTER INSERT ON `artifacts`
WHEN new.`space_id` IS NULL
BEGIN
	UPDATE `artifacts` SET `space_id` = new.`owner_id` WHERE `id` = new.`id`;
END;--> statement-breakpoint
CREATE TRIGGER `artifacts_space_not_null`
BEFORE UPDATE OF `space_id` ON `artifacts`
WHEN new.`space_id` IS NULL
BEGIN
	SELECT RAISE(ABORT, 'space_id cannot be null');
END;--> statement-breakpoint
CREATE INDEX `shares_email_idx` ON `shares` (`email`);--> statement-breakpoint
CREATE INDEX `artifacts_space_deleted_idx` ON `artifacts` (`space_id`,`deleted_at`) WHERE "artifacts"."deleted_at" is not null;--> statement-breakpoint
CREATE INDEX `follows_artifact_idx` ON `follows` (`artifact_id`);--> statement-breakpoint
CREATE INDEX `follows_address_idx` ON `follows` (`user_id`,`namespace`,`agent_name`);--> statement-breakpoint
CREATE INDEX `artifact_asks_thread_idx` ON `artifact_asks` (`artifact_id`,`thread_id`);--> statement-breakpoint
CREATE INDEX `artifact_asks_open_idx` ON `artifact_asks` (`addressee`,`artifact_id`) WHERE "artifact_asks"."open" = 1;--> statement-breakpoint
CREATE INDEX `version_contributors_user_idx` ON `version_contributors` (`user_id`);--> statement-breakpoint
CREATE UNIQUE INDEX `inbox_items_key_idx` ON `inbox_items` (`user_id`,`key`);--> statement-breakpoint
CREATE INDEX `inbox_items_read_idx` ON `inbox_items` (`user_id`,`read_at`);--> statement-breakpoint
CREATE INDEX `inbox_items_created_idx` ON `inbox_items` (`user_id`,`created_at`);--> statement-breakpoint
CREATE INDEX `agent_listens_owner_idx` ON `agent_listens` (`owner_id`,`member_id`);--> statement-breakpoint
CREATE UNIQUE INDEX `held_items_comment_idx` ON `held_request_items` (`comment_id`,`agent_key`);--> statement-breakpoint
CREATE INDEX `held_items_request_idx` ON `held_request_items` (`request_id`,`state`);--> statement-breakpoint
CREATE INDEX `held_items_expiry_idx` ON `held_request_items` (`state`,`expires_at`);--> statement-breakpoint
CREATE UNIQUE INDEX `held_requests_pair_idx` ON `held_requests` (`receiver_id`,`sender_id`,`artifact_id`);--> statement-breakpoint
CREATE INDEX `held_requests_receiver_idx` ON `held_requests` (`receiver_id`,`last_at`);--> statement-breakpoint
CREATE UNIQUE INDEX `listed_deliveries_comment_idx` ON `listed_deliveries` (`comment_id`,`agent_key`);--> statement-breakpoint
CREATE INDEX `listed_deliveries_receiver_idx` ON `listed_deliveries` (`receiver_id`,`created_at`);--> statement-breakpoint
CREATE INDEX legacy_viewer_by_share ON legacy_viewer_comments (artifact_id, email, id);--> statement-breakpoint
CREATE TRIGGER legacy_viewer_insert AFTER INSERT ON shares
WHEN NEW.role = 'viewer' AND NEW.can_comment = 0 BEGIN
  INSERT INTO legacy_viewer_comments (artifact_id, email, can_comment)
  SELECT NEW.artifact_id, NEW.email, 1
  WHERE EXISTS (SELECT 1 FROM users WHERE email = NEW.email AND role IN ('owner', 'admin', 'member'));
END;--> statement-breakpoint
CREATE TRIGGER legacy_viewer_change AFTER UPDATE OF role, can_comment ON shares
WHEN NEW.role = 'viewer' AND NEW.can_comment = 0 BEGIN
  INSERT INTO legacy_viewer_comments (artifact_id, email, can_comment)
  VALUES (NEW.artifact_id, NEW.email, EXISTS (
    SELECT 1 FROM users WHERE email = NEW.email AND role IN ('owner', 'admin', 'member')
  ));
END;--> statement-breakpoint
CREATE TABLE `design_requests` (
	`artifact_id` text NOT NULL,
	`actor` text NOT NULL,
	`request_id` text NOT NULL,
	`version` integer NOT NULL,
	`fingerprint` text NOT NULL,
	`inverse` text NOT NULL,
	PRIMARY KEY(`artifact_id`, `actor`, `request_id`),
	FOREIGN KEY (`artifact_id`) REFERENCES `artifacts`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `design_requests_version` ON `design_requests` (`artifact_id`,`version`);
