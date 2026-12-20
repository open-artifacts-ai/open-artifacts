-- oa:additive-reviewed
-- oa:verify Rebuilds ai_credit_accounts keeping every column and row intact while widening ai_credit_accounts_pack_check to allow Offer v2 packs (10, 24) alongside legacy values (5, 20) and updating defaults to pack 10 and $24 monthly purchase cap (#5413). Existing 5/20 rows and >=5000000 caps remain valid.
CREATE TABLE ai_credit_accounts_new (
	scope_id TEXT PRIMARY KEY NOT NULL,
	prepaid_balance_micro_usd INTEGER NOT NULL DEFAULT 0,
	auto_reload_enabled INTEGER NOT NULL DEFAULT 0,
	auto_reload_threshold_micro_usd INTEGER NOT NULL DEFAULT 1000000,
	auto_reload_pack_usd INTEGER NOT NULL DEFAULT 10,
	auto_reload_monthly_cap_micro_usd INTEGER NOT NULL DEFAULT 24000000,
	auto_reload_month TEXT,
	auto_reload_month_spent_micro_usd INTEGER NOT NULL DEFAULT 0,
	updated_at INTEGER NOT NULL,
	CONSTRAINT ai_credit_accounts_prepaid_check CHECK (prepaid_balance_micro_usd >= 0),
	CONSTRAINT ai_credit_accounts_enabled_check CHECK (auto_reload_enabled IN (0, 1)),
	CONSTRAINT ai_credit_accounts_threshold_check CHECK (auto_reload_threshold_micro_usd >= 0),
	CONSTRAINT ai_credit_accounts_pack_check CHECK (auto_reload_pack_usd IN (5, 10, 20, 24)),
	CONSTRAINT ai_credit_accounts_cap_check CHECK (auto_reload_monthly_cap_micro_usd >= 5000000),
	CONSTRAINT ai_credit_accounts_month_spent_check CHECK (auto_reload_month_spent_micro_usd >= 0)
);
--> statement-breakpoint
INSERT INTO ai_credit_accounts_new (
	scope_id,
	prepaid_balance_micro_usd,
	auto_reload_enabled,
	auto_reload_threshold_micro_usd,
	auto_reload_pack_usd,
	auto_reload_monthly_cap_micro_usd,
	auto_reload_month,
	auto_reload_month_spent_micro_usd,
	updated_at
)
SELECT
	scope_id,
	prepaid_balance_micro_usd,
	auto_reload_enabled,
	auto_reload_threshold_micro_usd,
	auto_reload_pack_usd,
	auto_reload_monthly_cap_micro_usd,
	auto_reload_month,
	auto_reload_month_spent_micro_usd,
	updated_at
FROM ai_credit_accounts;
--> statement-breakpoint
DROP TABLE ai_credit_accounts;
--> statement-breakpoint
ALTER TABLE ai_credit_accounts_new RENAME TO ai_credit_accounts;
