-- #3769. A protected owner keeps their Google subject, but a reassigned
-- mailbox no longer proves their identity. This outlives audit retention.
ALTER TABLE users ADD COLUMN email_recycled INTEGER NOT NULL DEFAULT 0;
--> statement-breakpoint
-- Recovery rechecks the other active owners on each request.
CREATE INDEX users_active_owners_idx ON users(id)
  WHERE role = 'owner' AND status = 'active';
