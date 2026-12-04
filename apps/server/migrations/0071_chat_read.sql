-- #3822: what became of the chat notice, and when the page's agent read the message.
-- Both stay null on agent and page rows and on messages posted before this change.
ALTER TABLE `chat_messages` ADD `notice_outcome` text;
--> statement-breakpoint
ALTER TABLE `chat_messages` ADD `read_at` integer;
