-- oa:non-additive
-- oa:verify Drops retired assistant_watch_events and assistant_watches tables (unreferenced since v0.615.0 / #5622) and deletes historical assistant_watch rows from ask_effects while preserving all other ask_effects kinds, foreign keys, and database integrity (#5625).
DROP TABLE IF EXISTS assistant_watch_events;
--> statement-breakpoint
DROP TABLE IF EXISTS assistant_watches;
--> statement-breakpoint
DELETE FROM ask_effects WHERE kind = 'assistant_watch';
