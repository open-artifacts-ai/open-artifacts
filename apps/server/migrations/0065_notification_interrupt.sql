-- oa:additive-reviewed
-- oa:verify Existing notification_prefs rows keep their browser choice: a row that had needs_you_browser = 0 reads back as interrupt = 'none', every other row and every new row as 'mentions'. No other table is touched.
-- #3024 step 3: what interrupts an account ('mentions', 'everything', 'none') and a pause until a time.
ALTER TABLE notification_prefs ADD COLUMN interrupt text NOT NULL DEFAULT 'mentions'
  CHECK (interrupt IN ('mentions', 'everything', 'none'));
--> statement-breakpoint
-- A browser that was switched off under the old single switch stays off.
UPDATE notification_prefs SET interrupt = 'none' WHERE needs_you_browser = 0;
--> statement-breakpoint
ALTER TABLE notification_prefs ADD COLUMN paused_until integer;
