-- oa:additive-reviewed
-- oa:verify Existing artifacts read copied_from_id = NULL and keep their prior descriptions and links.
ALTER TABLE artifacts ADD COLUMN copied_from_id TEXT;
