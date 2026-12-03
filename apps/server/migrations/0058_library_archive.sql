-- oa:additive-reviewed
-- oa:verify Existing artifacts read archived = 0 and keep their prior visibility and links.
ALTER TABLE artifacts ADD COLUMN archived INTEGER NOT NULL DEFAULT 0;
