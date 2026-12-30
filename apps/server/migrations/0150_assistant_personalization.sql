-- oa:additive-reviewed
-- oa:verify Adds nullable per-member assistant personalization columns (handle, handle_lower, avatar_kind, avatar_key, avatar_type, avatar_animal, avatar_color, avatar_version) with a case-insensitive unique index on handle_lower to assistant_prefs, plus workspace_bus_roles and workspace_bus_role_sync tables for authoritative bounded workspace bus role uniqueness checks (#6108). Existing rows keep NULL/default values and behave identically as @Assistant.
ALTER TABLE assistant_prefs ADD COLUMN handle TEXT;
--> statement-breakpoint
ALTER TABLE assistant_prefs ADD COLUMN handle_lower TEXT;
--> statement-breakpoint
ALTER TABLE assistant_prefs ADD COLUMN avatar_kind TEXT NOT NULL DEFAULT 'default' CHECK (avatar_kind IN ('default', 'animal', 'upload'));
--> statement-breakpoint
ALTER TABLE assistant_prefs ADD COLUMN avatar_key TEXT;
--> statement-breakpoint
ALTER TABLE assistant_prefs ADD COLUMN avatar_type TEXT;
--> statement-breakpoint
ALTER TABLE assistant_prefs ADD COLUMN avatar_animal TEXT;
--> statement-breakpoint
ALTER TABLE assistant_prefs ADD COLUMN avatar_color INTEGER;
--> statement-breakpoint
ALTER TABLE assistant_prefs ADD COLUMN avatar_version INTEGER NOT NULL DEFAULT 0;
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS assistant_prefs_handle_lower_uniq ON assistant_prefs(handle_lower) WHERE handle_lower IS NOT NULL;
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS workspace_bus_roles (
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  role_id TEXT NOT NULL,
  role_name TEXT NOT NULL,
  role_name_lower TEXT NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (user_id, role_id)
) WITHOUT ROWID;
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS workspace_bus_roles_name_lower_idx ON workspace_bus_roles(role_name_lower);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS workspace_bus_role_sync (
  user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  synced_at INTEGER NOT NULL
) WITHOUT ROWID;
