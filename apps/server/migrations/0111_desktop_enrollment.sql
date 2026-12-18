-- #4847. An editable token label is not evidence of Desktop consent.
ALTER TABLE tokens ADD COLUMN desktop_client TEXT;
-- Keep the association indexed even after a machine has been revoked.
-- It is evidence for an older Desktop session that needs a replacement.
CREATE INDEX IF NOT EXISTS bus_machines_desktop_idx ON bus_machines(desktop_token_id)
  WHERE desktop_token_id IS NOT NULL;

-- Opt-in, per-connection proof. No prompts, comment bodies or tool arguments.
ALTER TABLE desktop_connections ADD COLUMN proof_started INTEGER;
ALTER TABLE desktop_connections ADD COLUMN proof_artifact TEXT;
ALTER TABLE desktop_connections ADD COLUMN proof_session TEXT;
ALTER TABLE desktop_connections ADD COLUMN proof_delivered INTEGER;
