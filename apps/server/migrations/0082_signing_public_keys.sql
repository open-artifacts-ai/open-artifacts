-- Persist public Ed25519 JWKs for legal e-signing so /.well-known/oa-signing.json
-- keeps historical signatures verifiable across secret rotations.
-- Public metadata only (NEVER store private key bytes).
CREATE TABLE signing_public_keys (
  kid TEXT PRIMARY KEY NOT NULL,
  x TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
