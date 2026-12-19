-- oa:additive-reviewed
-- oa:verify Purely additive tables and indexes for hosted AI credit balances, non-rollover monthly allowance grants, in-flight turn reservations, and immutable usage/top-up ledger rows (#5212). On populated and empty fixtures, every existing table and row remains unchanged and all new tables enforce non-negative micro-USD balances and idempotent ledger keys.
CREATE TABLE ai_credit_accounts (
	scope_id TEXT PRIMARY KEY NOT NULL,
	prepaid_balance_micro_usd INTEGER NOT NULL DEFAULT 0,
	auto_reload_enabled INTEGER NOT NULL DEFAULT 0,
	auto_reload_threshold_micro_usd INTEGER NOT NULL DEFAULT 1000000,
	auto_reload_pack_usd INTEGER NOT NULL DEFAULT 5,
	auto_reload_monthly_cap_micro_usd INTEGER NOT NULL DEFAULT 20000000,
	auto_reload_month TEXT,
	auto_reload_month_spent_micro_usd INTEGER NOT NULL DEFAULT 0,
	updated_at INTEGER NOT NULL,
	CONSTRAINT ai_credit_accounts_prepaid_check CHECK (prepaid_balance_micro_usd >= 0),
	CONSTRAINT ai_credit_accounts_enabled_check CHECK (auto_reload_enabled IN (0, 1)),
	CONSTRAINT ai_credit_accounts_threshold_check CHECK (auto_reload_threshold_micro_usd >= 0),
	CONSTRAINT ai_credit_accounts_pack_check CHECK (auto_reload_pack_usd IN (5, 20)),
	CONSTRAINT ai_credit_accounts_cap_check CHECK (auto_reload_monthly_cap_micro_usd >= 5000000),
	CONSTRAINT ai_credit_accounts_month_spent_check CHECK (auto_reload_month_spent_micro_usd >= 0)
);
--> statement-breakpoint
CREATE TABLE ai_credit_allowances (
	scope_id TEXT NOT NULL,
	period_key TEXT NOT NULL,
	plan_tier TEXT NOT NULL,
	seat_count INTEGER NOT NULL DEFAULT 1,
	granted_micro_usd INTEGER NOT NULL,
	used_micro_usd INTEGER NOT NULL DEFAULT 0,
	created_at INTEGER NOT NULL,
	updated_at INTEGER NOT NULL,
	PRIMARY KEY (scope_id, period_key),
	CONSTRAINT ai_credit_allowances_tier_check CHECK (plan_tier IN ('free', 'solo', 'trial', 'team', 'business')),
	CONSTRAINT ai_credit_allowances_seats_check CHECK (seat_count >= 1),
	CONSTRAINT ai_credit_allowances_granted_check CHECK (granted_micro_usd >= 0),
	CONSTRAINT ai_credit_allowances_used_check CHECK (used_micro_usd >= 0)
);
--> statement-breakpoint
CREATE TABLE ai_credit_reservations (
	id TEXT PRIMARY KEY NOT NULL,
	scope_id TEXT NOT NULL,
	user_id TEXT NOT NULL,
	period_key TEXT NOT NULL,
	model TEXT NOT NULL,
	reserved_micro_usd INTEGER NOT NULL,
	state TEXT NOT NULL DEFAULT 'active',
	created_at INTEGER NOT NULL,
	expires_at INTEGER NOT NULL,
	settled_at INTEGER,
	CONSTRAINT ai_credit_reservations_reserved_check CHECK (reserved_micro_usd > 0),
	CONSTRAINT ai_credit_reservations_state_check CHECK (state IN ('active', 'settled', 'released', 'expired'))
);
--> statement-breakpoint
CREATE INDEX idx_ai_credit_reservations_scope_active ON ai_credit_reservations (scope_id, state, expires_at);
--> statement-breakpoint
CREATE INDEX idx_ai_credit_reservations_user_created ON ai_credit_reservations (user_id, created_at);
--> statement-breakpoint
CREATE INDEX idx_ai_credit_reservations_scope_created ON ai_credit_reservations (scope_id, created_at);
--> statement-breakpoint
CREATE TABLE ai_credit_ledger (
	id TEXT PRIMARY KEY NOT NULL,
	scope_id TEXT NOT NULL,
	user_id TEXT,
	kind TEXT NOT NULL,
	period_key TEXT NOT NULL,
	model TEXT,
	tariff_version TEXT,
	input_tokens INTEGER,
	cached_input_tokens INTEGER,
	output_tokens INTEGER,
	amount_micro_usd INTEGER NOT NULL,
	included_delta_micro_usd INTEGER NOT NULL DEFAULT 0,
	prepaid_delta_micro_usd INTEGER NOT NULL DEFAULT 0,
	reservation_id TEXT,
	idempotency_key TEXT,
	metadata_json TEXT NOT NULL DEFAULT '{}',
	created_at INTEGER NOT NULL,
	CONSTRAINT ai_credit_ledger_kind_check CHECK (kind IN ('turn_usage', 'prepaid_topup', 'auto_reload', 'allowance_grant', 'adjustment')),
	CONSTRAINT ai_credit_ledger_metadata_json_check CHECK (json_valid(metadata_json))
);
--> statement-breakpoint
CREATE UNIQUE INDEX ai_credit_ledger_idempotency_unique ON ai_credit_ledger (idempotency_key) WHERE idempotency_key IS NOT NULL;
--> statement-breakpoint
CREATE INDEX idx_ai_credit_ledger_scope_created ON ai_credit_ledger (scope_id, created_at DESC, id DESC);
--> statement-breakpoint
CREATE INDEX idx_ai_credit_ledger_user_created ON ai_credit_ledger (user_id, created_at DESC) WHERE user_id IS NOT NULL;
