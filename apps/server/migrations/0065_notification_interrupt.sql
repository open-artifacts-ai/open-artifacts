-- oa:non-additive
-- oa:verify Existing notification_prefs rows keep their choice: a row with needs_you_browser = 0 reads back as interrupt = 'none'; every other row, and every new row, reads back as 'mentions'. No other table is touched.
-- #3024 step 3: what interrupts an account ('mentions', 'everything', 'none') and a pause until a time.
ALTER TABLE notification_prefs ADD COLUMN interrupt text NOT NULL DEFAULT 'mentions'
  CHECK (interrupt IN ('mentions', 'everything', 'none'));
--> statement-breakpoint
-- The one write to existing rows: a browser that was switched off under the old
-- single switch stays off. It writes one column on rows that already said so.
UPDATE notification_prefs SET interrupt = 'none' WHERE needs_you_browser = 0;
--> statement-breakpoint
ALTER TABLE notification_prefs ADD COLUMN paused_until integer;
