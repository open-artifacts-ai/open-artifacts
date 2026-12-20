-- #5431: OA Instance Config MCP additive tables.
-- connector_handoffs stores only SHA-256 token hashes and non-secret metadata
-- so custom MCP bearer tokens/headers are entered strictly by the human in browser UI.
-- assistant_prefs stores per-user @Assistant model and instruction preferences.
CREATE TABLE connector_handoffs (
  token_hash TEXT PRIMARY KEY NOT NULL,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  server_url TEXT NOT NULL,
  auth_type TEXT NOT NULL CHECK (auth_type IN ('bearer', 'none')),
  write_policy TEXT NOT NULL CHECK (write_policy IN ('read_only', 'ask_to_write', 'allow_writes')),
  attach_to_assistants_json TEXT NOT NULL CHECK (json_valid(attach_to_assistants_json)),
  state TEXT NOT NULL DEFAULT 'pending' CHECK (state IN ('pending', 'completed', 'expired', 'cancelled')),
  expires_at INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  completed_at INTEGER
);
--> statement-breakpoint
CREATE INDEX connector_handoffs_user_state ON connector_handoffs(user_id, state, expires_at);
--> statement-breakpoint
CREATE INDEX connector_handoffs_expiry ON connector_handoffs(expires_at) WHERE state = 'pending';
--> statement-breakpoint
CREATE TABLE assistant_prefs (
  user_id TEXT PRIMARY KEY NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  model TEXT,
  custom_instructions TEXT NOT NULL DEFAULT '',
  updated_at INTEGER NOT NULL
);
