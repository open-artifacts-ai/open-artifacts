-- oa:additive-reviewed
-- oa:verify Fills only notification_prefs.interrupt where it is null, with the value every release since 0065 already reads for that row, so the previous release behaves the same. No schema change; no other column or row changes.
-- #3687 step 1: give every row a level, so no code needs the old browser switch.
-- Rows from before 0065 keep their choice: off is 'none', else 'mentions'.
-- needs_you_browser stays until a later release drops it.
UPDATE notification_prefs
SET interrupt = CASE WHEN needs_you_browser = 0 THEN 'none' ELSE 'mentions' END
WHERE interrupt IS NULL;
