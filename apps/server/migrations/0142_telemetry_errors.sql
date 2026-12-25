-- oa:additive-reviewed
-- oa:verify Additive table api_error_counts for hosted telemetry error-code counters (open-artifacts-cloud#1132). No existing tables or rows change.

CREATE TABLE IF NOT EXISTS `api_error_counts` (
	`bucket_hour` integer NOT NULL,
	`error_code` text NOT NULL,
	`count` integer NOT NULL DEFAULT 0,
	`last_seen_at` integer NOT NULL,
	PRIMARY KEY(`bucket_hour`, `error_code`),
	CONSTRAINT `api_error_counts_count_check` CHECK(`count` >= 0)
);
