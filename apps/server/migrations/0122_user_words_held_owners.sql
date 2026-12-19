-- oa:additive-reviewed
-- oa:verify On populated and empty fixtures, existing user_words rows keep every column unchanged and gain a NULL held_owners column. Only a populated fixture with user_words rows gains the user_words_held_owners_backfill marker. After backfill or any DO flush, held_owners mirrors the sorted JSON array of user IDs with state='held' in DO comment_targets (or NULL when none), and memory_search suppresses held comments even when held_request_items is absent.
-- Pilot Gate H-1: mirror authoritative DO held-owner state onto user_words so
-- memory_search enforces #2577 prompt-injection isolation even when D1
-- held_request_items rows are missing (cap exhaustion, 30-day lapse sweep,
-- post-sweep edit re-hold, or transient recordHolds failure).
ALTER TABLE user_words ADD COLUMN held_owners TEXT;
--> statement-breakpoint
INSERT INTO settings(key, value)
SELECT 'user_words_held_owners_backfill', ''
WHERE EXISTS (SELECT 1 FROM user_words);
