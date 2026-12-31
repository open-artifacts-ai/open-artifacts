-- oa:additive-reviewed
-- oa:verify Adds nullable disabled_at column to agent_grants and gateway_grants for reversible AI app ON/OFF toggling (#6135). Existing rows stay NULL (enabled).
ALTER TABLE agent_grants ADD COLUMN disabled_at INTEGER;
--> statement-breakpoint
ALTER TABLE gateway_grants ADD COLUMN disabled_at INTEGER;
