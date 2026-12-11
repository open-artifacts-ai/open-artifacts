-- oa:additive-reviewed
-- oa:verify On a populated fixture: outbox empty after migrate; a real change of users.email/role/status/restricted_*/last_seen_at (NULL->set) or an INSERT/DELETE on users appends the old and new email; a no-op UPDATE appends nothing; no existing table changes.
-- Membership index outbox (open-artifacts-cloud#849 Slice 3). Append-only: the
-- triggers queue the address a users change touched, and the hosted drain
-- (services/member-index.ts) resolves each against the live row before sending.
CREATE TABLE member_index_outbox (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  email TEXT NOT NULL COLLATE NOCASE
);
--> statement-breakpoint
CREATE INDEX member_index_outbox_email ON member_index_outbox (email, id);
--> statement-breakpoint
CREATE TRIGGER member_index_ins AFTER INSERT ON users BEGIN
  INSERT INTO member_index_outbox(email) VALUES (new.email);
END;
--> statement-breakpoint
CREATE TRIGGER member_index_upd AFTER UPDATE OF email, role, status, restricted_manual, restricted_sync, last_seen_at ON users
WHEN old.email IS NOT new.email OR old.role IS NOT new.role OR old.status IS NOT new.status
  OR old.restricted_manual IS NOT new.restricted_manual OR old.restricted_sync IS NOT new.restricted_sync
  OR (old.last_seen_at IS NULL AND new.last_seen_at IS NOT NULL)
BEGIN
  INSERT INTO member_index_outbox(email) VALUES (old.email);
  INSERT INTO member_index_outbox(email) VALUES (new.email);
END;
--> statement-breakpoint
CREATE TRIGGER member_index_del AFTER DELETE ON users BEGIN
  INSERT INTO member_index_outbox(email) VALUES (old.email);
END;
