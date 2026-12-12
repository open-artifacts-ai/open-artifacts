-- Apple Push (APNs) devices (#4453 Slice 2). Additive: a new table and two
-- indexes; no existing table changes. One row per iPhone a member signed the
-- iOS app in on. A device token belongs to one member at a time (registering it
-- for another member moves it, like a Web Push endpoint). installation_id lets a
-- reinstall replace its old row. Inert while mobile.apns_push is off.
CREATE TABLE apns_devices (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  device_token TEXT NOT NULL,
  environment TEXT NOT NULL,
  bundle_id TEXT NOT NULL,
  label TEXT,
  installation_id TEXT,
  created_at INTEGER NOT NULL,
  last_sent_at INTEGER,
  last_provider_status INTEGER,
  last_provider_reason TEXT
);
--> statement-breakpoint
CREATE UNIQUE INDEX apns_devices_token_unique ON apns_devices (device_token);
--> statement-breakpoint
CREATE INDEX apns_devices_user_idx ON apns_devices (user_id);
