-- #3808. No tokens or bus_machines row authenticates a send-only key,
-- including on a server that predates this migration. Revoke removes the
-- digest. Rotation replaces it in place without resetting the rate window.
CREATE TABLE bus_send_keys (
  user_id text NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  name text NOT NULL,
  token_hash text NOT NULL,
  epoch integer NOT NULL,
  machine_id text NOT NULL REFERENCES bus_machines(id) ON DELETE CASCADE,
  agent_id text NOT NULL,
  namespace text NOT NULL,
  agent_name text NOT NULL,
  created_at integer NOT NULL,
  window_start integer NOT NULL DEFAULT 0,
  window_count integer NOT NULL DEFAULT 0,
  PRIMARY KEY (user_id, name)
);
--> statement-breakpoint
CREATE UNIQUE INDEX bus_send_keys_token_hash_unique ON bus_send_keys (token_hash);
