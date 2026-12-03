-- #3313: custom-domain sites. One row per hostname the install serves; the
-- infrastructure allowlist is SITE_HOSTS, this is the mutable mapping.
CREATE TABLE sites (
  host TEXT PRIMARY KEY,            -- normalized lowercase hostname
  artifact_id TEXT NOT NULL REFERENCES artifacts(id) ON DELETE CASCADE,
  mode TEXT NOT NULL CHECK (mode IN ('single', 'hub')),
  -- #3313: may crawlers index this site? 1 = allow (the default), 0 = no.
  robots_index INTEGER NOT NULL DEFAULT 1 CHECK (robots_index IN (0, 1)),
  created_by TEXT NOT NULL REFERENCES users(id),
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
-- The purge cron deletes artifacts (services/artifacts.ts): CASCADE keeps it
-- from a foreign-key failure and takes a site with its artifact.
CREATE INDEX sites_artifact ON sites (artifact_id);
