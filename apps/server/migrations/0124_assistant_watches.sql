-- oa:additive-reviewed
-- oa:verify Adds separate tables for personal watches and event receipts. Existing rows and permissions are untouched. A watch can hold only one reservation at a time and usage cannot exceed its original cap.
CREATE TABLE assistant_watches (
  id TEXT PRIMARY KEY NOT NULL,
  owner TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  operation TEXT NOT NULL,
  destination TEXT NOT NULL,
  thread TEXT NOT NULL,
  request TEXT NOT NULL,
  source TEXT NOT NULL,
  event TEXT NOT NULL CHECK(event IN ('comment','version','pr_opened','pr_merged')),
  created INTEGER NOT NULL,
  expires INTEGER NOT NULL CHECK(expires > created),
  cap INTEGER NOT NULL CHECK(cap > 0),
  used INTEGER NOT NULL DEFAULT 0 CHECK(used >= 0),
  reserved INTEGER NOT NULL DEFAULT 0 CHECK(reserved >= 0 AND used + reserved <= cap),
  running TEXT,
  started INTEGER,
  state TEXT NOT NULL DEFAULT 'watching' CHECK(state IN ('watching','stopped','expired','cap','access','failed','unavailable')),
  UNIQUE(owner,operation),
  CHECK((running IS NULL AND reserved = 0 AND started IS NULL)
    OR (running IS NOT NULL AND reserved > 0 AND started IS NOT NULL))
);
--> statement-breakpoint
CREATE INDEX assistant_watches_source ON assistant_watches(source,event,state,expires);
--> statement-breakpoint
CREATE TABLE assistant_watch_events (
  watch TEXT NOT NULL REFERENCES assistant_watches(id) ON DELETE CASCADE,
  delivery TEXT NOT NULL,
  occurred INTEGER NOT NULL,
  claimed INTEGER,
  PRIMARY KEY(watch,delivery)
);
--> statement-breakpoint
CREATE INDEX assistant_watch_pending ON assistant_watch_events(watch,claimed,occurred,delivery);
--> statement-breakpoint
-- Cover directory updates as well as manual changes, even when restored before the next event.
CREATE TRIGGER assistant_watch_access_lost
AFTER UPDATE OF status, role ON users
WHEN NEW.status != 'active' OR NEW.role = 'guest'
BEGIN
  UPDATE assistant_watches SET state = 'access' WHERE owner = NEW.id AND state = 'watching';
END;
