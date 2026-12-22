-- oa:additive-reviewed
-- oa:verify Two new private tables for memory proposals (#5643). Both start empty. No existing table, row or setting changes.
CREATE TABLE memory_proposal_batches (
  id TEXT PRIMARY KEY NOT NULL,
  owner_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','resolved')),
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  resolved_at INTEGER
);
--> statement-breakpoint
CREATE INDEX memory_proposal_batches_owner ON memory_proposal_batches(owner_id);
--> statement-breakpoint
-- One open batch per member: a second scan joins it, never a second card.
CREATE UNIQUE INDEX memory_proposal_batches_open ON memory_proposal_batches(owner_id) WHERE status = 'pending';
--> statement-breakpoint
-- A decided row keeps its title and outcome; its summary, body and provenance are emptied.
CREATE TABLE memory_proposals (
  id TEXT PRIMARY KEY NOT NULL,
  batch_id TEXT NOT NULL REFERENCES memory_proposal_batches(id) ON DELETE CASCADE,
  owner_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  source TEXT NOT NULL CHECK (source IN ('agent','distill')),
  title TEXT NOT NULL,
  summary TEXT NOT NULL,
  body TEXT NOT NULL,
  scope TEXT NOT NULL CHECK (scope IN ('global','project')),
  project_key TEXT,
  cadence TEXT NOT NULL CHECK (cadence IN ('alwaysOn','onDemand')),
  provenance_json TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(provenance_json)),
  redaction_count INTEGER NOT NULL DEFAULT 0 CHECK (redaction_count >= 0),
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','approved','dismissed')),
  approved_artifact_id TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  resolved_at INTEGER,
  CHECK ((scope = 'project') = (project_key IS NOT NULL)),
  CHECK ((status = 'approved') = (approved_artifact_id IS NOT NULL))
);
--> statement-breakpoint
CREATE INDEX memory_proposals_owner ON memory_proposals(owner_id, status);
--> statement-breakpoint
CREATE INDEX memory_proposals_batch ON memory_proposals(batch_id);
