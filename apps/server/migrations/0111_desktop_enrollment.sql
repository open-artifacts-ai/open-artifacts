-- #4847. An editable token label is not evidence of Desktop consent.
ALTER TABLE tokens ADD COLUMN desktop_client TEXT;
-- Keep existing sign-ins working. Before this column the PKCE exchange
-- issued token.create without a session credential. Personal tokens were
-- always issued by a session. Use the original audit, never the current label.
UPDATE tokens SET desktop_client = 'desktop'
WHERE revoked_at IS NULL AND scope = 'full' AND (
  id IN (SELECT desktop_token_id FROM bus_machines WHERE desktop_token_id IS NOT NULL)
  OR EXISTS (
    SELECT 1 FROM audit_events a WHERE a.target_type = 'token' AND a.target_id = tokens.id
      AND a.actor_kind = 'user' AND a.actor_id = tokens.user_id AND a.actor_cred_kind IS NULL
      AND a.action = 'token.create' AND json_valid(a.detail)
      AND json_extract(a.detail, '$.label') = 'Open Artifacts Desktop'
  )
);
CREATE INDEX IF NOT EXISTS bus_machines_desktop_idx ON bus_machines(desktop_token_id)
  WHERE desktop_token_id IS NOT NULL AND revoked_at IS NULL;

-- Opt-in, per-connection proof. No prompts, comment bodies or tool arguments.
ALTER TABLE desktop_connections ADD COLUMN proof_started INTEGER;
ALTER TABLE desktop_connections ADD COLUMN proof_artifact TEXT;
ALTER TABLE desktop_connections ADD COLUMN proof_session TEXT;
ALTER TABLE desktop_connections ADD COLUMN proof_delivered INTEGER;
