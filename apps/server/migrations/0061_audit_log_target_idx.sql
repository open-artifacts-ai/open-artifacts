CREATE INDEX IF NOT EXISTS audit_events_target_at_idx ON audit_events(target_type, target_id, at);
