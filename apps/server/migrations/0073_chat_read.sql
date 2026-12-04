-- #3822: what became of the chat notice, when it was delivered, and when the page's agent
-- read the message. All three stay null on agent and page rows and on messages posted before this change.
ALTER TABLE `chat_messages` ADD `notice_outcome` text;
--> statement-breakpoint
ALTER TABLE `chat_messages` ADD `read_at` integer;

--> statement-breakpoint
ALTER TABLE `chat_messages` ADD `delivered_at` integer;
