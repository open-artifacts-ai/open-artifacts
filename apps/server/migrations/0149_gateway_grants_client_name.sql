-- oa:additive-reviewed
-- oa:verify Adds nullable client_name column to gateway_grants for MCP gateway client attribution (open-artifacts-cloud#869). Existing rows stay NULL and fall back to "MCP gateway".
ALTER TABLE gateway_grants ADD COLUMN client_name TEXT;
