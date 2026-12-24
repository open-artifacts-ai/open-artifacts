-- oa:additive-reviewed
-- oa:verify Adds one new private table email_capture_addresses for per-user rotatable inbound email capture addresses (#5725). The table starts empty and stays unused until the capture.email flag is on. No existing row or table changes.
CREATE TABLE IF NOT EXISTS email_capture_addresses (
  user_id TEXT PRIMARY KEY NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  local_part_token TEXT NOT NULL UNIQUE,
  enabled INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0, 1)),
  sender_policy TEXT NOT NULL DEFAULT 'own_email_only' CHECK (sender_policy IN ('own_email_only', 'any_verified')),
  created_at INTEGER NOT NULL,
  rotated_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
) WITHOUT ROWID;
