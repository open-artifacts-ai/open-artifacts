-- oa:non-additive
-- oa:verify before: select count(*), coalesce(sum(bytes), 0), coalesce(max(bytes), 0) from memory_scopes, and the sqlite_master sql of memory_scopes reads `bytes <= 25600`. After: the same count, sum and max, every (folder_id, bytes) pair unchanged, the sqlite_master sql reads `bytes <= 262144`, no _oa0092_ table is left, and PRAGMA foreign_key_check(memory_scopes) returns no rows.
-- Leo's 2026-12-11 directive (#4335 PR) raises MEMORY_LIMITS: 16 KB per item,
-- 256 KB (262,144 bytes) per global or project memory scope, and a 100,000-char
-- always-on block. The scope total is also enforced by the memory_scope_cap
-- CHECK from 0075, which still says 25,600, so it must widen with the limit.
--
-- SQLite can't alter a CHECK in place: widening it needs a table rebuild.
-- memory_scopes is a leaf: no table has a foreign key into it, it has no index
-- or trigger beyond its primary key, and it is WITHOUT ROWID (no rowid to
-- keep). Its bytes column is a cache that every scope-growing write recomputes
-- in its own batch (page-reads/memory-cap.ts), so the copy only has to keep
-- the rows as they are. Dropping it fires no cascade (nothing references it).
--
-- Widening is rollback safe: the previous release's checkMemoryCaps refuses a
-- total over 25,600 before it writes, and every row it writes passes the wider
-- CHECK. Only the column list is unchanged, so check-migrations-additive sees
-- no removal.
--
-- Rehearsed by test/node/migration-memory-scope-cap.test.ts (a populated DB at
-- 0091, then this file: rows, the CHECK at 262,144 and 262,145, the folder
-- cascade, foreign_key_check and sqlite_master).
CREATE TABLE `_oa0092_memory_scopes` AS SELECT `folder_id`, `bytes` FROM `memory_scopes`;
--> statement-breakpoint
DROP TABLE `memory_scopes`;
--> statement-breakpoint
CREATE TABLE memory_scopes (
  folder_id TEXT NOT NULL PRIMARY KEY REFERENCES folders(id) ON DELETE CASCADE,
  bytes     INTEGER NOT NULL,
  CONSTRAINT memory_scope_cap CHECK (bytes >= 0 AND bytes <= 262144)
) WITHOUT ROWID;
--> statement-breakpoint
INSERT INTO `memory_scopes` (`folder_id`, `bytes`) SELECT `folder_id`, `bytes` FROM `_oa0092_memory_scopes`;
--> statement-breakpoint
DROP TABLE `_oa0092_memory_scopes`;
