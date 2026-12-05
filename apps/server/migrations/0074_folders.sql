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
-- Every sealed folder's id, for the list filter's "not in (sealed folders)".
CREATE INDEX folders_sealed ON folders (id) WHERE kind = 'sealed';
--> statement-breakpoint
CREATE INDEX folders_parent_live ON folders (parent_id) WHERE parent_id IS NOT NULL AND deleted_at IS NULL;
--> statement-breakpoint
CREATE INDEX folders_space_deleted ON folders (space_id, deleted_at) WHERE deleted_at IS NOT NULL;
--> statement-breakpoint
CREATE INDEX folders_deleted_via ON folders (deleted_via) WHERE deleted_via IS NOT NULL;
--> statement-breakpoint
-- The purge reads trashed folders by age, and a trashed folder's trashed children.
CREATE INDEX folders_trashed_at ON folders (deleted_at) WHERE deleted_at IS NOT NULL;
--> statement-breakpoint
CREATE INDEX folders_parent_trashed ON folders (parent_id) WHERE parent_id IS NOT NULL AND deleted_at IS NOT NULL;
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
CREATE INDEX artifacts_folder_live ON artifacts (folder_id, space_id) WHERE folder_id IS NOT NULL AND deleted_at IS NULL;
--> statement-breakpoint
CREATE INDEX artifacts_deleted_via ON artifacts (deleted_via) WHERE deleted_via IS NOT NULL;
--> statement-breakpoint
-- A folder's trashed pages: the purge and the space-empty check ask "any page left in this folder".
CREATE INDEX artifacts_folder_trashed ON artifacts (folder_id) WHERE folder_id IS NOT NULL AND deleted_at IS NOT NULL;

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
-- The effect a widening write's preview computed (share-row contract,
-- "Previews and confirmation"), stored under its token id. The commit's first
-- statement recomputes the effect and compares it with these rows both ways.
-- principal: a user id, 'email:<canonical address>', 'class:<key>' (people
-- with one full input tuple, listed in confirm_effect_members) or 'anon'.
-- resource_kind 'delivery' keys an agent-request outcome as '<sender>/<page>'.
CREATE TABLE confirm_effects (
  token_id TEXT NOT NULL,
  principal TEXT NOT NULL,
  resource_kind TEXT NOT NULL CHECK (resource_kind IN ('artifact', 'folder', 'account', 'delivery')),
  resource_id TEXT NOT NULL,
  before TEXT NOT NULL,
  after TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (token_id, principal, resource_kind, resource_id)
) WITHOUT ROWID;
--> statement-breakpoint
CREATE INDEX confirm_effects_created ON confirm_effects (created_at);
--> statement-breakpoint
CREATE TABLE confirm_effect_members (
  token_id TEXT NOT NULL,
  class_key TEXT NOT NULL,
  user_id TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (token_id, class_key, user_id)
) WITHOUT ROWID;
--> statement-breakpoint
CREATE INDEX confirm_effect_members_created ON confirm_effect_members (created_at);
--> statement-breakpoint
-- Member erase claims the erase before it purges anything (members.ts
-- eraseMember). Restore, directory revive and a guest's share revive refuse a
-- claimed row, so a person who comes back keeps their Memory; a retry resumes
-- the purge from the claim. Null = no erase under way.
ALTER TABLE users ADD erase_claimed_at INTEGER;
