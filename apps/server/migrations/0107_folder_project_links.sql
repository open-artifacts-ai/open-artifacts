-- #4591 Slice 1: link a folder to an agent project (a verified bus namespace) so
-- new pages from that project file automatically. Additive: one new table.
-- Many namespaces may link to one folder (N:1); each namespace has at most one
-- folder per user (the unique index). Behind the `folders.project_links` flag.
CREATE TABLE `folder_project_links` (
  `user_id` text NOT NULL REFERENCES `users`(`id`) ON DELETE CASCADE,
  `namespace` text NOT NULL,
  `folder_id` text NOT NULL REFERENCES `folders`(`id`) ON DELETE CASCADE,
  `created_at` integer NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX `folder_project_links_user_namespace_unique` ON `folder_project_links` (`user_id`, `namespace`);
--> statement-breakpoint
CREATE INDEX `folder_project_links_folder_idx` ON `folder_project_links` (`folder_id`);
