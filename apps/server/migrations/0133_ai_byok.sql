-- oa:additive-reviewed
-- oa:verify Two new empty tables (#5711). No existing table, row or setting changes.
-- #5711: the workspace's own model key. One row per scope owner. key_ciphertext
-- is AES-256-GCM output bound to the install, scope, provider, endpoint and key
-- version (ai/byok-crypto.ts); the plain key is never stored. revision only
-- goes up, and a removal keeps the row as a tombstone with no key in it, so a
-- late save from another tab can never bring a removed key back.
CREATE TABLE ai_byok_credentials (
  scope_owner TEXT PRIMARY KEY NOT NULL,
  provider TEXT NOT NULL CONSTRAINT ai_byok_credentials_provider_check
    CHECK (provider IN ('anthropic', 'openai', 'openrouter', 'custom')),
  endpoint TEXT NOT NULL,
  model TEXT NOT NULL,
  key_ciphertext TEXT,
  key_version TEXT,
  key_last4 TEXT,
  fallback_to_oa_credits INTEGER NOT NULL DEFAULT 0 CONSTRAINT ai_byok_credentials_fallback_check
    CHECK (fallback_to_oa_credits IN (0, 1)),
  revision INTEGER NOT NULL CONSTRAINT ai_byok_credentials_revision_check
    CHECK (revision >= 1),
  tombstone INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  CONSTRAINT ai_byok_credentials_tombstone_check CHECK (
    (tombstone = 0 AND key_ciphertext IS NOT NULL AND key_version IS NOT NULL)
    OR (tombstone = 1 AND key_ciphertext IS NULL AND key_version IS NULL
      AND key_last4 IS NULL AND fallback_to_oa_credits = 0)
  )
);
--> statement-breakpoint
-- #5711: turns admitted with no Open Artifacts credits held. They count toward
-- the same concurrency and per-minute caps as ai_credit_reservations, whose
-- rows must hold credits.
CREATE TABLE ai_turn_admissions (
  id TEXT PRIMARY KEY NOT NULL,
  scope_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  ended_at INTEGER
);
--> statement-breakpoint
CREATE INDEX idx_ai_turn_admissions_scope_created ON ai_turn_admissions (scope_id, created_at);
