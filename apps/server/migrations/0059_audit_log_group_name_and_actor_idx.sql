ALTER TABLE directory_groups ADD COLUMN name TEXT;
CREATE INDEX IF NOT EXISTS audit_events_actor_at_idx ON audit_events(actor_id, at) WHERE actor_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS audit_events_cred_at_idx ON audit_events(actor_cred_kind, at) WHERE actor_cred_kind IN ('oauth_grant', 'pat');
