-- oa:additive-reviewed
-- oa:verify One new private table for idempotent memory distill receipts (#5643). Starts empty; no existing table, row, or setting changes.
CREATE TABLE memory_distill_receipts (
  owner_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  receipt_id TEXT NOT NULL,
  payload_hash TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','completed','failed','unknown')),
  reservation_id TEXT,
  input_tokens INTEGER CHECK (input_tokens IS NULL OR input_tokens >= 0),
  output_tokens INTEGER CHECK (output_tokens IS NULL OR output_tokens >= 0),
  result_json TEXT CHECK (result_json IS NULL OR json_valid(result_json)),
  error_code TEXT,
  error_message TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  PRIMARY KEY (owner_id, receipt_id)
) WITHOUT ROWID;
--> statement-breakpoint
CREATE INDEX memory_distill_receipts_expiry ON memory_distill_receipts(expires_at);
