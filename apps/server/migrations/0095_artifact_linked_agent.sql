-- #4286: explicit linked-agent override on artifacts (additive, all nullable).
-- linked_agent_identity: JSON {identityId, namespace, name, kind} of the
-- explicitly linked agent, or NULL (no override; falls back to the current
-- version's publisher). When set while linked_agent_user_id is NULL, the page
-- was explicitly unlinked (the owner removed the version-published agent).
ALTER TABLE artifacts ADD COLUMN linked_agent_identity TEXT;
--> statement-breakpoint
ALTER TABLE artifacts ADD COLUMN linked_agent_user_id TEXT;
--> statement-breakpoint
ALTER TABLE artifacts ADD COLUMN linked_agent_updated_at INTEGER;
