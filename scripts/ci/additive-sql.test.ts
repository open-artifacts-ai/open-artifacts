import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { hasMigrationVerification, nonAdditiveReason } from "./additive-sql.ts";

describe("structurally additive SQLite migrations", () => {
  it.each([
    "SELECT 1",
    "CREATE TABLE IF NOT EXISTS main.a (id INTEGER PRIMARY KEY, b REFERENCES t ON DELETE CASCADE)",
    "CREATE TABLE a AS SELECT 1",
    "CREATE VIRTUAL TABLE docs USING fts5(title, body)",
    "CREATE INDEX idx ON a(x)",
    "CREATE UNIQUE INDEX IF NOT EXISTS idx ON a(lower(name)) WHERE y IS NULL",
    "CREATE VIEW v AS SELECT * FROM a",
    "DROP INDEX IF EXISTS main.idx; DROP INDEX idx;",
    "ALTER TABLE [a] ADD b; ALTER/**/TABLE main.`a` ADD COLUMN \"DROP\" TEXT DEFAULT ';DELETE'",
    "INSERT INTO t DEFAULT VALUES",
    "INSERT OR IGNORE INTO t SELECT * FROM src",
    "INSERT INTO t VALUES (1) ON CONFLICT(x) DO NOTHING",
    "-- DROP TABLE a;\n select 'it''s; DELETE', \"a\"\";\", [;], `;``;x`; /* UPDATE */SELECT (1+(2));",
    ...["", "TEMP", "TEMPORARY"].map(
      (temp) => `CREATE ${temp} TRIGGER tr AFTER UPDATE ON a
    WHEN (new.x > 0) BEGIN
      INSERT INTO t SELECT CASE WHEN new.x THEN CASE WHEN 1 THEN 'END;' END ELSE 0 END;
      SELECT CASE WHEN 1 THEN 1 END;
    END; SELECT 1;`,
    ),
  ])("accepts %s", (sql) => expect(nonAdditiveReason(sql)).toBeNull());

  it.each([
    ["-- oa:non-additive  \r\n SELECT 1", "marker"],
    ["SELECT 1; DROP/**/TABLE a;", "drop_table"],
    ["ALTER TABLE a RENAME TO b", "rename"],
    ['ALTER TABLE main."a" RENAME COLUMN x TO y', "rename"],
    ["ALTER TABLE a DROP COLUMN x", "drop_column"],
    ["INSERT OR REPLACE INTO a VALUES(1)", "replace"],
    ["CREATE TABLE t(x UNIQUE ON CONFLICT REPLACE)", "replace"],
    ["REPLACE INTO t VALUES(1)", "replace"],
    ["INSERT OR FAIL INTO t VALUES(1)", "unknown"],
    [
      "INSERT OR IGNORE INTO t VALUES (1) ON CONFLICT(x) DO /* hi */ UPDATE SET x=2",
      "upsert",
    ],
    ["-- oa:additive-reviewed\nUPDATE t SET x=1", "update"],
    [
      "CREATE TRIGGER t AFTER INSERT ON x BEGIN SELECT 'END;'; DELETE FROM y; END",
      "delete",
    ],
    [
      "CREATE TEMP TRIGGER t AFTER UPDATE ON x BEGIN SELECT CASE WHEN 1 THEN 0 END; UPDATE y SET x=2; END;",
      "update",
    ],
    [
      "CREATE TRIGGER t AFTER DELETE ON x BEGIN SELECT 1; END; DELETE FROM x",
      "delete",
    ],
    ["PRAGMA foreign_keys=OFF", "unknown"],
    ["CREATE SEQUENCE s", "unknown"],
    ["WITH src AS (SELECT 1) DELETE FROM x", "unknown"],
    ["-- no statements", "unreadable"],
    ["SELECT (1; DELETE FROM t;)", "unreadable"],
    ["SELECT 1)", "unreadable"],
    ["SELECT (1", "unreadable"],
    ["SELECT 1 /*", "unreadable"],
    ["SELECT 1\0", "unreadable"],
    ["CREATE TRIGGER x AFTER INSERT ON y BEGIN SELECT 1;", "unreadable"],
    ["CREATE TRIGGER x AFTER INSERT ON y BEGIN END;", "unreadable"],
    ["CREATE TRIGGER x AFTER INSERT ON y SELECT 1; END", "unreadable"],
    [
      "CREATE TRIGGER x AFTER INSERT ON y BEGIN SELECT 1; END UPDATE t SET a=1",
      "unreadable",
    ],
  ])("refuses %s", (sql, reason) =>
    expect(nonAdditiveReason(sql)).toBe(reason),
  );
  it.each(["'", '"', "`", "["])("rejects unterminated %s", (quote) => {
    expect(nonAdditiveReason(`SELECT ${quote}abc; DELETE FROM x`)).toBe(
      "unreadable",
    );
  });

  it("only accepts a verification note in the leading comment block", () => {
    expect(
      hasMigrationVerification(
        "-- oa:non-additive\r\n/* context */\n-- oa:verify Check counts.\nDELETE FROM t",
      ),
    ).toBe(true);
    for (const sql of [
      "-- oa:verify  \nDELETE FROM t",
      "-- oa:verifyLater plan",
      "/*\n-- oa:verify hidden\n*/",
      "SELECT 1;\n-- oa:verify late",
      "SELECT '-- oa:verify fake'",
    ])
      expect(hasMigrationVerification(sql)).toBe(false);
  });

  it.each([
    ["0112_inbox_done", "marker"],
    ["0118_recall_vectors", null],
    ["0119_ask_follows", null],
    ["0122_user_words_held_owners", null],
    ["0123_hosted_ai_credits", null],
    ["0053_account_push", "delete"],
  ])("classifies %s", (file, reason) => {
    const sql = readFileSync(
      new URL(`../../apps/server/migrations/${file}.sql`, import.meta.url),
      "utf8",
    );
    expect(nonAdditiveReason(sql)).toBe(reason);
  });
});
