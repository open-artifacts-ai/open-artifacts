-- oa:additive-reviewed
-- oa:verify New per-member GitHub opt-in table. Existing members start without a grant. No existing data or settings change.
CREATE TABLE assistant_github_grants (
  owner TEXT PRIMARY KEY NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  revision TEXT NOT NULL,
  app_id TEXT,
  updated_at INTEGER NOT NULL
);
