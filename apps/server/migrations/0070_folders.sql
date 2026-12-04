-- #1499: folders and share rows, schema only (slice 1, stage A).
-- Access contract: share-row.md (PR #3815). Tables, indexes and ADD columns
-- only: no trigger, no backfill, no write to an existing row. Every page keeps
-- folder_id NULL and stays at the top of its space, so nobody gains or loses
-- access. The code that reads these tables lands in later stages.
--
-- share_rows.grantee_id is BINARY (no NOCASE): writers bind the canonical value
-- and compare with plain =. The CHECK keeps email rows canonical. Group and
-- remote ids keep their case. The CHECKs list every kind the contract defines,
-- built or not, so a later slice adds code, not a table rebuild.
CREATE TABLE folders (
  id TEXT PRIMARY KEY NOT NULL,
  space_id TEXT NOT NULL REFERENCES spaces(id),
  parent_id TEXT REFERENCES folders(id),
  name TEXT NOT NULL,
  kind TEXT NOT NULL DEFAULT 'normal' CHECK (kind IN ('normal', 'sealed')),
  depth INTEGER NOT NULL CHECK (depth BETWEEN 1 AND 20),
  created_by TEXT NOT NULL REFERENCES users(id),
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  deleted_at INTEGER,
  -- The folder whose trashing took this one.
  deleted_via TEXT
);
--> statement-breakpoint
-- Sibling names are unique among live folders, ASCII case-insensitive.
-- coalesce: NULLs are distinct in a unique index, so top folders need it.
CREATE UNIQUE INDEX folders_sibling_name_live ON folders (space_id, coalesce(parent_id, ''), name COLLATE NOCASE) WHERE deleted_at IS NULL;
--> statement-breakpoint
-- One top-level sealed folder (the Memory root, #1218) per owner's space.
CREATE UNIQUE INDEX folders_sealed_root ON folders (space_id) WHERE kind = 'sealed' AND parent_id IS NULL AND deleted_at IS NULL;
--> statement-breakpoint
CREATE INDEX folders_parent_live ON folders (parent_id) WHERE parent_id IS NOT NULL AND deleted_at IS NULL;
--> statement-breakpoint
CREATE INDEX folders_space_deleted ON folders (space_id, deleted_at) WHERE deleted_at IS NOT NULL;
--> statement-breakpoint
CREATE INDEX folders_deleted_via ON folders (deleted_via) WHERE deleted_via IS NOT NULL;
--> statement-breakpoint
-- Closure table: one row per folder and each ancestor or itself (distance 0).
CREATE TABLE folder_paths (
  folder_id TEXT NOT NULL,
  ancestor_id TEXT NOT NULL,
  distance INTEGER NOT NULL,
  PRIMARY KEY (folder_id, ancestor_id)
) WITHOUT ROWID;
--> statement-breakpoint
CREATE INDEX folder_paths_ancestor ON folder_paths (ancestor_id, folder_id);
--> statement-breakpoint
CREATE TABLE share_rows (
  id TEXT PRIMARY KEY NOT NULL,
  resource_kind TEXT NOT NULL CHECK (resource_kind IN ('artifact', 'folder')),
  -- No FK: purge deletes rows in code.
  resource_id TEXT NOT NULL,
  grantee_kind TEXT NOT NULL CHECK (grantee_kind IN ('email', 'group', 'remote')),
  grantee_id TEXT NOT NULL COLLATE BINARY,
  role TEXT NOT NULL CHECK (role IN ('viewer', 'commenter', 'editor')),
  created_by TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  CHECK (grantee_kind <> 'email' OR grantee_id = lower(trim(grantee_id)))
);
--> statement-breakpoint
CREATE UNIQUE INDEX share_rows_key ON share_rows (resource_kind, resource_id, grantee_kind, grantee_id);
--> statement-breakpoint
CREATE INDEX share_rows_grantee ON share_rows (grantee_kind, grantee_id, resource_kind, resource_id);
--> statement-breakpoint
ALTER TABLE artifacts ADD folder_id TEXT REFERENCES folders(id);
--> statement-breakpoint
ALTER TABLE artifacts ADD deleted_via TEXT;
--> statement-breakpoint
CREATE INDEX artifacts_folder_live ON artifacts (folder_id) WHERE folder_id IS NOT NULL AND deleted_at IS NULL;
--> statement-breakpoint
CREATE INDEX artifacts_deleted_via ON artifacts (deleted_via) WHERE deleted_via IS NOT NULL;

--> statement-breakpoint
-- Who and what to close after a write that shrinks access, written in that
-- write's own batch before it mutates anything, drained after commit.
CREATE TABLE revoke_outbox (
  id TEXT PRIMARY KEY NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('user', 'artifact')),
  target_id TEXT NOT NULL,
  reason TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0
);
--> statement-breakpoint
CREATE INDEX revoke_outbox_created ON revoke_outbox (created_at);
--> statement-breakpoint
-- One row (id 1), bumped in the same batch by every write that decides who
-- reaches pages without a row of their own (all_members_role, Every-space
-- groups, caps). A widening write's confirm token binds it. No row is
-- inserted here: writers upsert it, and a missing row reads as 0.
CREATE TABLE access_revision (
  id INTEGER PRIMARY KEY NOT NULL CHECK (id = 1),
  rev INTEGER NOT NULL DEFAULT 0
);
