-- #3024 step 3: what interrupts an account ('mentions', 'everything', 'none') and a pause until a time.
-- Additive on purpose: `interrupt` is nullable and no row is rewritten. A row
-- without one reads as 'none' when its old browser switch was off (needs_you_browser = 0)
-- and as 'mentions' otherwise, decided by the read in services/notification-prefs.ts.
ALTER TABLE notification_prefs ADD COLUMN interrupt text
  CHECK (interrupt IS NULL OR interrupt IN ('mentions', 'everything', 'none'));
--> statement-breakpoint
ALTER TABLE notification_prefs ADD COLUMN paused_until integer;
