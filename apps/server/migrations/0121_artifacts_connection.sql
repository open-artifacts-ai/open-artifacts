-- oa:additive-reviewed
-- oa:verify On fresh and populated installs, existing grant fields and tokens
-- are unchanged. Existing grants read NULL until a handshake, probe or Memory request.
-- #5090: 0 before an Artifacts handshake (including Memory only), 1 after.
ALTER TABLE agent_grants ADD COLUMN artifacts_connected INTEGER;
--> statement-breakpoint
-- Limit the sign-in and receipt checks to this member's active tokens.
CREATE INDEX tokens_active_user_idx ON tokens(user_id) WHERE revoked_at IS NULL;
