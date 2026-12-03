-- #3624 slice 1A: a page's chat with its agent, kept on the server with the page.
-- Additive only: a new table and nullable columns; no row is rewritten.

CREATE TABLE `chat_messages` (
	`id` text PRIMARY KEY NOT NULL,
	`artifact_id` text NOT NULL,
	`seq` integer NOT NULL,
	-- "user": someone signed in and typed it. "agent": the page's agent.
	-- "page": the page's own code sent it (never counts as a person's words).
	`author_kind` text NOT NULL CHECK (`author_kind` in ('user', 'agent', 'page')),
	-- The user id, or the agent's bus identity id; null for a page.
	`author_ref` text,
	`author_name` text NOT NULL,
	`text` text NOT NULL,
	-- An agent's reply may carry data for the page's code (JSON, null otherwise).
	`data` text,
	`in_reply_to` text,
	-- An agent handled a page message without words (it answered by updating the page).
	`done` integer NOT NULL DEFAULT 0,
	-- Text the page suggested that the person sent without editing.
	`suggested_by_page` integer NOT NULL DEFAULT 0,
	`created_at` integer NOT NULL,
	FOREIGN KEY (`artifact_id`) REFERENCES `artifacts`(`id`) ON UPDATE no action ON DELETE cascade
);
CREATE UNIQUE INDEX `chat_messages_page_seq_idx` ON `chat_messages` (`artifact_id`, `seq`);
CREATE INDEX `chat_messages_page_at_idx` ON `chat_messages` (`artifact_id`, `created_at`);

-- Who answers: null follows the page's comments setting; 1 on, 0 off.
ALTER TABLE artifacts ADD COLUMN chat integer;
-- The agent behind the page: its bus identity id, or a role's id ("role:<id>").
ALTER TABLE artifacts ADD COLUMN chat_agent text;
