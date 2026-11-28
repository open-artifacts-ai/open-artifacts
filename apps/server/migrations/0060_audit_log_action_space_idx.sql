CREATE INDEX IF NOT EXISTS audit_events_action_at_idx ON audit_events(action, at);
CREATE INDEX IF NOT EXISTS audit_events_space_at_idx ON audit_events(space_id, at) WHERE space_id IS NOT NULL;
