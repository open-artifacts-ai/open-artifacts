-- oa:additive-reviewed
-- oa:verify Adds one new private table chrome_extension_prefs for per-user Chrome extension offer dismissal (#6011). The table starts empty and stays unused until the capture.chrome_extension flag is on. No existing row or table changes.
CREATE TABLE IF NOT EXISTS chrome_extension_prefs (
  user_id TEXT PRIMARY KEY NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  offer_dismissed_at INTEGER,
  updated_at INTEGER NOT NULL
) WITHOUT ROWID;
