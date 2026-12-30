-- oa:additive-reviewed
-- oa:verify Adds per-member user_onboarding table for the 5-screen onboarding wizard (#6109), with strict allowlist CHECK constraints matching the canonical role, use_case, and company_size enums. Existing users and tables are untouched.
CREATE TABLE IF NOT EXISTS user_onboarding (
  user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  role TEXT CHECK (role IS NULL OR role IN ('founder_exec', 'product', 'engineering', 'design', 'operations', 'research', 'other')),
  use_case TEXT CHECK (use_case IS NULL OR use_case IN ('personal_notes', 'team_docs', 'product_engineering', 'client_deliverables', 'writing_kb')),
  company_size TEXT CHECK (company_size IS NULL OR company_size IN ('just_me', '2_10', '11_50', '51_200', '200_plus')),
  current_step INTEGER NOT NULL DEFAULT 1 CHECK (current_step >= 1 AND current_step <= 5),
  completed_steps_json TEXT NOT NULL DEFAULT '[]',
  starter_artifact_id TEXT,
  bg_memory_opt_in INTEGER NOT NULL DEFAULT 0 CHECK (bg_memory_opt_in IN (0, 1)),
  completed_at INTEGER,
  dismissed_at INTEGER,
  updated_at INTEGER NOT NULL
);
