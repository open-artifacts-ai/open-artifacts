-- #4730. A system:<id> effect already has a nullable ask_artifact_id.
-- Its answer is reserved in D1 instead of the artifact's Durable Object.
-- Both fields stay NULL on page cards, including in-flight confirmations.
ALTER TABLE ask_effects ADD COLUMN claim_token TEXT;
--> statement-breakpoint
ALTER TABLE ask_effects ADD COLUMN claim_until INTEGER;
