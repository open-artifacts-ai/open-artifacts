-- oa:additive-reviewed
-- oa:verify Adds nullable per-member assistant personalization columns (handle, handle_lower, avatar_kind, avatar_key, avatar_type, avatar_animal, avatar_color, avatar_version) and a case-insensitive unique index on handle_lower to assistant_prefs (#6108). Existing rows keep NULL/default values and behave identically as @Assistant.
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
