-- #4005: Legal E-Signing on Open Artifacts (Slice 1).
-- Additive tables for signature requests, invited parties, and append-only audit events.
CREATE TABLE signature_requests (
  id TEXT PRIMARY KEY NOT NULL,
  artifact_id TEXT NOT NULL REFERENCES artifacts(id) ON DELETE CASCADE,
  owner_id TEXT NOT NULL REFERENCES users(id),
  version INTEGER NOT NULL CHECK (version >= 1),
  content_hash TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'completed', 'declined', 'withdrawn', 'superseded')),
  supersedes_id TEXT REFERENCES signature_requests(id) ON DELETE SET NULL,
  title TEXT NOT NULL,
  message TEXT,
  consent_text_version TEXT NOT NULL,
  certificate_json TEXT,
  certificate_sig TEXT,
  certificate_kid TEXT,
  created_at INTEGER NOT NULL,
  completed_at INTEGER,
  updated_at INTEGER NOT NULL
);
--> statement-breakpoint
CREATE INDEX signature_requests_artifact_idx ON signature_requests (artifact_id, created_at DESC);
--> statement-breakpoint
CREATE INDEX signature_requests_artifact_version_idx ON signature_requests (artifact_id, version);
--> statement-breakpoint
CREATE INDEX signature_requests_owner_idx ON signature_requests (owner_id, created_at DESC);
--> statement-breakpoint
CREATE UNIQUE INDEX signature_requests_supersedes_idx ON signature_requests (supersedes_id) WHERE supersedes_id IS NOT NULL;
--> statement-breakpoint
CREATE TABLE signature_parties (
  id TEXT PRIMARY KEY NOT NULL,
  request_id TEXT NOT NULL REFERENCES signature_requests(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  email TEXT NOT NULL CHECK (email = lower(email)),
  role TEXT NOT NULL,
  org TEXT,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'signed', 'declined')),
  signed_at INTEGER,
  signed_user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
  auth_method TEXT,
  typed_legal_name TEXT,
  consent_accepted_at INTEGER,
  consent_ip_hash TEXT,
  user_agent_hash TEXT,
  created_at INTEGER NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX signature_parties_request_email_uniq ON signature_parties (request_id, email);
--> statement-breakpoint
CREATE INDEX signature_parties_email_idx ON signature_parties (email, status);
--> statement-breakpoint
CREATE TABLE signature_events (
  id TEXT PRIMARY KEY NOT NULL,
  request_id TEXT NOT NULL REFERENCES signature_requests(id) ON DELETE CASCADE,
  party_id TEXT REFERENCES signature_parties(id) ON DELETE SET NULL,
  event_type TEXT NOT NULL,
  actor_id TEXT,
  actor_kind TEXT NOT NULL CHECK (actor_kind IN ('user', 'system')),
  metadata_json TEXT,
  created_at INTEGER NOT NULL
);
--> statement-breakpoint
CREATE INDEX signature_events_request_idx ON signature_events (request_id, created_at ASC, id ASC);
