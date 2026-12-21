-- oa:additive-reviewed
-- oa:verify On empty and populated installs, existing holds retain NULL member limits. No assignments exist and account, allowance and ledger totals are unchanged. Only billed usage for the same scope, member and month counts toward included spend.
ALTER TABLE ai_credit_reservations ADD COLUMN member_limit_micro_usd INTEGER CHECK (member_limit_micro_usd >= 0);
--> statement-breakpoint
ALTER TABLE ai_credit_reservations ADD COLUMN held_prepaid_micro_usd INTEGER CHECK (
  (member_limit_micro_usd IS NULL AND held_prepaid_micro_usd IS NULL) OR
  (member_limit_micro_usd IS NOT NULL AND held_prepaid_micro_usd IS NOT NULL
    AND held_prepaid_micro_usd BETWEEN 0 AND reserved_micro_usd)
);
--> statement-breakpoint
CREATE TABLE ai_credit_allocations (
  scope_id TEXT NOT NULL REFERENCES ai_credit_accounts(scope_id) ON DELETE CASCADE,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  remaining_micro_usd INTEGER NOT NULL CHECK (remaining_micro_usd >= 0),
  revision TEXT NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (scope_id, user_id)
);
--> statement-breakpoint
CREATE INDEX idx_ai_credit_ledger_member_period ON ai_credit_ledger (scope_id, user_id, period_key, kind);
