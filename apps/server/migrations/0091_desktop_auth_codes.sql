-- #4270: Single-use SHA-256-hashed consent handles and PKCE S256 authorization
-- codes for Open Artifacts Desktop (/auth/desktop/authorize, /auth/desktop/token).
CREATE TABLE desktop_auth_codes (
  token_hash TEXT PRIMARY KEY NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('consent', 'code')),
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  redirect_uri TEXT NOT NULL,
  code_challenge TEXT NOT NULL,
  state TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL
);
--> statement-breakpoint
CREATE INDEX desktop_auth_codes_expires ON desktop_auth_codes (expires_at);
--> statement-breakpoint
CREATE INDEX desktop_auth_codes_user ON desktop_auth_codes (user_id);
