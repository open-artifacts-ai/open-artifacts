-- #4579: tie an apns_devices row to the personal token the iOS app registered
-- it with. Additive: one nullable column. Null (pre-migration rows, and rows a
-- browser session registered) keeps today's behavior; a non-null id counts only
-- while that token exists and is not revoked (checked at read time).
ALTER TABLE apns_devices ADD COLUMN token_id TEXT;
