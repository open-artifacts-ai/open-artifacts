-- Grants the MCP gateway holds for this install's members (open-artifacts-cloud#849
-- Slice 3). Additive: a new table and an index. One row per gateway grant id,
-- bound to the user it first called as; revoked_at ends it (revokeAllGrants).
CREATE TABLE gateway_grants (
  grant_id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  first_seen_at INTEGER NOT NULL,
  last_seen_at INTEGER NOT NULL,
  revoked_at INTEGER
);
--> statement-breakpoint
CREATE INDEX gateway_grants_user ON gateway_grants (user_id, revoked_at);
