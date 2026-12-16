-- oa:non-additive
-- oa:verify On a populated DB, compare row counts and read_at before and after.
-- Previously read rows have done_at = read_at. Unread and new rows stay open.
-- The schema change is additive. The UPDATE requires the review marker above.
ALTER TABLE inbox_items ADD COLUMN done_at INTEGER;

-- Until now, reading an update also dismissed it. Keep that history archived.
UPDATE inbox_items SET done_at = read_at WHERE read_at IS NOT NULL AND done_at IS NULL;
CREATE INDEX inbox_items_done_idx ON inbox_items (user_id, done_at);
