-- oa:additive-reviewed
-- oa:verify On populated and empty fixtures, compare existing user_words rows before and after: only three NULL columns are added. Only a fixture with decision rows gains the user_words_ask_state_backfill marker. After the backfill pass, every decision, own_words_answer and signoff_vote row has a non-NULL ask_state, and Inbox > Decisions reads make no Durable Object calls.
-- #4549: the ask's live state on each decision row, so Inbox > Decisions
-- (list, preset counts, group=page, search and facets) reads it from D1
-- instead of fanning out to every decision's Durable Object. NULL means the
-- row predates this projection; readers hydrate those, bounded, until the
-- backfill marker below re-projects every page through the existing
-- user_words backfill.
ALTER TABLE user_words ADD COLUMN ask_state TEXT;
--> statement-breakpoint
ALTER TABLE user_words ADD COLUMN ask_was TEXT;
--> statement-breakpoint
ALTER TABLE user_words ADD COLUMN ask_final TEXT;
--> statement-breakpoint
INSERT INTO settings(key, value)
SELECT 'user_words_ask_state_backfill', ''
WHERE EXISTS (SELECT 1 FROM user_words WHERE kind IN ('decision', 'own_words_answer', 'signoff_vote'));
