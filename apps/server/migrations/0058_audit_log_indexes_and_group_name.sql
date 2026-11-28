ALTER TABLE directory_groups ADD COLUMN name TEXT;
CREATE INDEX IF NOT EXISTS audit_events_actor_at_idx ON audit_events(actor_id, at) WHERE actor_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS audit_events_action_at_idx ON audit_events(action, at);
CREATE INDEX IF NOT EXISTS audit_events_target_at_idx ON audit_events(target_type, target_id, at);
CREATE INDEX IF NOT EXISTS audit_events_cred_at_idx ON audit_events(actor_cred_kind, at) WHERE actor_cred_kind IN ('oauth_grant', 'pat');
CREATE INDEX IF NOT EXISTS audit_events_space_at_idx ON audit_events(space_id, at) WHERE space_id IS NOT NULL;
