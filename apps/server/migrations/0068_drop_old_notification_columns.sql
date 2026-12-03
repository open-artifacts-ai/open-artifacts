-- oa:non-additive
-- oa:verify before: PRAGMA table_info(notification_prefs) lists updates_browser and phone_push, and PRAGMA table_info(push_subscriptions) lists needs_you and updates. After: none of the four, every other column unchanged, and select count(*) from each table is unchanged.
-- #3024 step 8: drop four settings columns that no application code in
-- releases v0.310.0 to v0.315.1 reads or writes (Updates are list-only, a held
-- request is part of Needs you, and a device has no switches of its own). Their
-- server code names them only in Drizzle schema declarations, and no query
-- selects either table through Drizzle or with select *. So the previous
-- release's server runs on this schema. Not covered: those releases' test
-- fixtures write updates_browser; their migration seeder supplies the old
-- columns but filters keys by PRAGMA table_info; the 0053 test uses its own
-- historical schema. Restoring a backup taken before the drop is not proven
-- (restore is unsupported). None of the four is in an index, CHECK, foreign
-- key or trigger, so SQLite drops each in place without a table rebuild.
-- notification_prefs.needs_you_browser stays: it is still the fallback read
-- while interrupt is null (#3687 backfills, stops reading, then drops it).
-- Leo picked this drop on 2026-12-03 for exactly these four columns.
ALTER TABLE `notification_prefs` DROP COLUMN `updates_browser`;
--> statement-breakpoint
ALTER TABLE `notification_prefs` DROP COLUMN `phone_push`;
--> statement-breakpoint
ALTER TABLE `push_subscriptions` DROP COLUMN `needs_you`;
--> statement-breakpoint
ALTER TABLE `push_subscriptions` DROP COLUMN `updates`;
