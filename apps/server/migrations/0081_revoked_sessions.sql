CREATE TABLE revoked_sessions (
  sid TEXT PRIMARY KEY NOT NULL,
  expires_at INTEGER NOT NULL
);
--> statement-breakpoint
CREATE INDEX revoked_sessions_expiry ON revoked_sessions (expires_at);
