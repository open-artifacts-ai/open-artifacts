-- oa:non-additive
-- oa:verify On empty and populated upgrades, compare artifact rows, indexes and FTS matches, check foreign keys and confirm only the retired Page Chat tables and columns disappear (#4651).
DROP TABLE IF EXISTS chat_pictures;
--> statement-breakpoint
DROP TABLE IF EXISTS chat_messages;
--> statement-breakpoint
ALTER TABLE artifacts DROP COLUMN chat;
--> statement-breakpoint
ALTER TABLE artifacts DROP COLUMN chat_agent;
--> statement-breakpoint
ALTER TABLE artifacts DROP COLUMN chat_agent_name;
