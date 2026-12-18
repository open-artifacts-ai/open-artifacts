-- #4270: tie a bus_machines row to the personal token of the desktop sign-in
-- that enrolled it (POST /auth/desktop/token with bus_machine_label), so
-- revoking that token (the app's sign-out) revokes the machine with it.
-- Additive: one nullable column. Null (every machine approved through
-- /bus/approve, before and after this migration) keeps today's behavior.
ALTER TABLE bus_machines ADD COLUMN desktop_token_id TEXT;
