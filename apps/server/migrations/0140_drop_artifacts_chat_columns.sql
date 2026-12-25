-- oa:non-additive
-- oa:verify On empty, populated and fresh databases, compare artifact rows, rowids, indexes and FTS matches, check foreign keys and integrity, and confirm only the retired chat, chat_agent and chat_agent_name columns disappear from artifacts (#4651, #5679).
ALTER TABLE artifacts DROP COLUMN chat;
--> statement-breakpoint
ALTER TABLE artifacts DROP COLUMN chat_agent;
--> statement-breakpoint
ALTER TABLE artifacts DROP COLUMN chat_agent_name;
