-- oa:non-additive
-- oa:verify Existing repository rows and timestamps remain unchanged; inserts and updates rotate the verifier generation.
ALTER TABLE github_repos ADD COLUMN verification_generation TEXT;

--> statement-breakpoint
CREATE TRIGGER github_repos_verification_generation_insert
AFTER INSERT ON github_repos
BEGIN
  UPDATE github_repos
  SET verification_generation = lower(hex(randomblob(16)))
  WHERE repo = NEW.repo;
END;

--> statement-breakpoint
CREATE TRIGGER github_repos_verification_generation_update
AFTER UPDATE ON github_repos
WHEN NEW.verification_generation IS OLD.verification_generation
BEGIN
  UPDATE github_repos
  SET verification_generation = lower(hex(randomblob(16)))
  WHERE repo = NEW.repo;
END;
