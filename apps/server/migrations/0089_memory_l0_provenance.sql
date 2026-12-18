-- #1218: Bitter-Lesson L0/L1/L2 memory metadata (provenance sources, L0 hit/TTL tracking, always-on flag)
-- and server-bound always-on confirmation ask-card proposals (Leo's decision La72ZFBH7y8rU2RR: confirm-card).
-- Additive: new tables and indexes only, no backfill, no write to an existing row.
CREATE TABLE memory_meta (
  artifact_id       TEXT NOT NULL PRIMARY KEY REFERENCES artifacts(id) ON DELETE CASCADE,
  user_id           TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  always_on         INTEGER NOT NULL DEFAULT 0 CHECK (always_on IN (0, 1)),
  always_on_version INTEGER CHECK (always_on_version IS NULL OR always_on_version >= 1),
  always_on_title   TEXT,
  always_on_chars   INTEGER CHECK (always_on_chars IS NULL OR always_on_chars >= 0),
  sources           TEXT,
  last_used_at      INTEGER,
  hit_count         INTEGER NOT NULL DEFAULT 0 CHECK (hit_count >= 0),
  expires_at        INTEGER
) WITHOUT ROWID;
--> statement-breakpoint
CREATE INDEX memory_meta_user ON memory_meta(user_id);
--> statement-breakpoint
CREATE INDEX memory_meta_user_always_on ON memory_meta(user_id, always_on, last_used_at DESC, hit_count DESC);
--> statement-breakpoint
CREATE TABLE memory_always_on_proposals (
  id                 TEXT NOT NULL PRIMARY KEY,
  user_id            TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  artifact_id        TEXT NOT NULL REFERENCES artifacts(id) ON DELETE CASCADE,
  version            INTEGER NOT NULL CHECK (version >= 1),
  title              TEXT NOT NULL,
  proposed_summary   TEXT,
  prior_summary      TEXT,
  ask_artifact_id    TEXT NOT NULL REFERENCES artifacts(id) ON DELETE CASCADE,
  thread_id          TEXT NOT NULL,
  comment_id         TEXT NOT NULL,
  status             TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'confirmed', 'rejected', 'discarded')),
  discarded_artifact INTEGER CHECK (discarded_artifact IS NULL OR discarded_artifact IN (0, 1)),
  reverted_version   INTEGER CHECK (reverted_version IS NULL OR reverted_version >= 1),
  created_at         INTEGER NOT NULL,
  decided_at         INTEGER
) WITHOUT ROWID;
--> statement-breakpoint
CREATE UNIQUE INDEX memory_always_on_proposals_card ON memory_always_on_proposals(ask_artifact_id, thread_id, comment_id);
--> statement-breakpoint
CREATE INDEX memory_always_on_proposals_user ON memory_always_on_proposals(user_id, status);
--> statement-breakpoint
CREATE INDEX memory_always_on_proposals_artifact ON memory_always_on_proposals(artifact_id, status);
