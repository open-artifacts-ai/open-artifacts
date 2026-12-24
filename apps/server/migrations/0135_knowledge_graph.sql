-- oa:additive-reviewed
-- oa:verify Four new empty tables and indexes for Knowledge Graph Slice 1 (#5718): artifact_links, entities, artifact_entities, and kg_auto_extract_rules. All start empty and stay empty until the knowledge.graph flag is on. No existing row changes.

CREATE TABLE IF NOT EXISTS artifact_links (
  id TEXT PRIMARY KEY NOT NULL,
  source_artifact_id TEXT NOT NULL REFERENCES artifacts(id) ON DELETE CASCADE,
  source_comment_id TEXT,
  source_thread_id TEXT,
  target_artifact_id TEXT NOT NULL REFERENCES artifacts(id) ON DELETE CASCADE,
  target_thread_id TEXT,
  target_comment_id TEXT,
  link_kind TEXT NOT NULL CHECK (link_kind IN ('artifact_ref', 'comment_ref', 'supersedes_decision')),
  created_by TEXT REFERENCES users(id) ON DELETE SET NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  CHECK (
    source_artifact_id <> target_artifact_id
    OR (
      link_kind = 'supersedes_decision'
      AND source_comment_id IS NOT NULL
      AND target_comment_id IS NOT NULL
      AND source_comment_id <> target_comment_id
    )
  )
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS artifact_links_unique ON artifact_links(
  source_artifact_id,
  coalesce(source_comment_id, ''),
  target_artifact_id,
  link_kind,
  coalesce(target_comment_id, '')
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS idx_artifact_links_target ON artifact_links(target_artifact_id, updated_at DESC, source_artifact_id);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS idx_artifact_links_source ON artifact_links(source_artifact_id, link_kind);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS idx_artifact_links_source_comment ON artifact_links(source_artifact_id, source_comment_id) WHERE source_comment_id IS NOT NULL;
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS entities (
  id TEXT PRIMARY KEY NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('person', 'company', 'project')),
  canonical_key TEXT NOT NULL UNIQUE,
  display_name TEXT NOT NULL,
  aliases_json TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(aliases_json)),
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS idx_entities_kind_name ON entities(kind, display_name);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS artifact_entities (
  artifact_id TEXT NOT NULL REFERENCES artifacts(id) ON DELETE CASCADE,
  entity_id TEXT NOT NULL REFERENCES entities(id) ON DELETE CASCADE,
  source TEXT NOT NULL CHECK (source IN ('auto_member', 'auto_commenter', 'auto_domain', 'auto_folder', 'auto_project', 'explicit', 'capture_ai')),
  status TEXT NOT NULL DEFAULT 'confirmed' CHECK (status IN ('confirmed', 'suggested', 'dismissed')),
  confidence REAL NOT NULL DEFAULT 1.0 CHECK (confidence >= 0.0 AND confidence <= 1.0),
  evidence TEXT,
  created_by TEXT REFERENCES users(id) ON DELETE SET NULL,
  reviewed_by TEXT REFERENCES users(id) ON DELETE SET NULL,
  reviewed_at INTEGER,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (artifact_id, entity_id)
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS idx_artifact_entities_entity ON artifact_entities(entity_id, status, updated_at DESC);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS idx_artifact_entities_artifact_status ON artifact_entities(artifact_id, status);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS kg_auto_extract_rules (
  id TEXT PRIMARY KEY NOT NULL,
  scope_kind TEXT NOT NULL CHECK (scope_kind IN ('folder', 'channel')),
  scope_id TEXT NOT NULL,
  enabled INTEGER NOT NULL DEFAULT 0 CHECK (enabled IN (0, 1)),
  updated_by TEXT REFERENCES users(id) ON DELETE SET NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  UNIQUE (scope_kind, scope_id)
);
