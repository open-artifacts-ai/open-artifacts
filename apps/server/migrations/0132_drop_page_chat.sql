-- oa:non-additive
-- oa:verify On empty and populated upgrades, compare artifact rows, indexes and FTS matches, check foreign keys and confirm only the retired Page Chat tables disappear (#4651).
DROP TABLE IF EXISTS chat_pictures;
--> statement-breakpoint
DROP TABLE IF EXISTS chat_messages;
