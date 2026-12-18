-- #4746. Only the latest setup for each app on this Desktop sign-in.
CREATE TABLE desktop_connections (
  token_id TEXT NOT NULL REFERENCES tokens(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL,
  origin TEXT NOT NULL,
  client TEXT NOT NULL,
  attempt TEXT NOT NULL UNIQUE,
  state TEXT NOT NULL,
  request_id TEXT,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (token_id, client)
);
