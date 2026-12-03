-- oa:non-additive
-- oa:verify before: PRAGMA table_info(notification_prefs) lists updates_browser and phone_push, and PRAGMA table_info(push_subscriptions) lists needs_you and updates. After: none of the four, every other column unchanged, and select count(*) from each table is unchanged.
-- #3024 step 8: drop the four settings columns nothing reads or writes since
-- v0.310.0 (Updates are list-only, a held request is part of Needs you, and a
-- device has no switches of its own). No released version from v0.310.0 on
-- names them, so the previous release runs on this schema and a rollback stays
-- safe. None is in an index, CHECK, foreign key or trigger, so SQLite drops
-- each in place without a table rebuild.
-- notification_prefs.needs_you_browser stays: it is still the fallback read
-- while interrupt is null (a later issue backfills, stops reading, then drops).
-- HOLD: the number is the next free one at merge time; merge needs Leo's pick.
ALTER TABLE `notification_prefs` DROP COLUMN `updates_browser`;
--> statement-breakpoint
ALTER TABLE `notification_prefs` DROP COLUMN `phone_push`;
--> statement-breakpoint
ALTER TABLE `push_subscriptions` DROP COLUMN `needs_you`;
--> statement-breakpoint
ALTER TABLE `push_subscriptions` DROP COLUMN `updates`;
