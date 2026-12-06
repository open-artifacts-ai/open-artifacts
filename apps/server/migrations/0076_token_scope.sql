-- #3997 Slice 1: scoped read-only API keys (PATs), additive.
-- Existing tokens keep 'full'; new read-only tokens store 'read'.
-- Inline CHECK avoids a table rebuild in SQLite/D1.
ALTER TABLE `tokens` ADD `scope` text DEFAULT 'full' NOT NULL CONSTRAINT "tokens_scope_check" CHECK("scope" in ('full', 'read'));
