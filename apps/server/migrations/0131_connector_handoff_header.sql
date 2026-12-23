-- oa:additive-reviewed
-- oa:verify One new nullable column on connector_handoffs (#5431). Existing rows keep NULL, which means no header. No other table, row or setting changes.
-- #5431: the header an API key handoff asks for. The name is not a secret; the
-- key is entered in the browser and never stored here.
ALTER TABLE connector_handoffs ADD COLUMN header_name TEXT;
