-- Slides use HTML storage with separate current and per-version identity.
-- No format CHECK rebuild or existing-row rewrite is needed.
ALTER TABLE `artifacts` ADD `slides` integer DEFAULT 0 NOT NULL;
--> statement-breakpoint
ALTER TABLE `versions` ADD `slides` integer DEFAULT 0 NOT NULL;
