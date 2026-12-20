import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";

const DIR = join(import.meta.dirname, "../../migrations");
const files = readdirSync(DIR)
  .filter((f) => f.endsWith(".sql"))
  .sort();
const at = files.findIndex((f) => f.endsWith("_offer_v2_ai_credit_packs.sql"));
const sql = (f: string) => readFileSync(join(DIR, f), "utf8");

function migrated(upTo: number) {
  const db = new DatabaseSync(":memory:");
  db.exec("PRAGMA foreign_keys = OFF");
  for (const f of files.slice(0, upTo)) db.exec(sql(f));
  return db;
}

const tableSql = (db: DatabaseSync) =>
  (
    db
      .prepare(
        "select sql from sqlite_master where type = 'table' and name = 'ai_credit_accounts'",
      )
      .get() as { sql: string }
  ).sql;

describe("offer_v2_ai_credit_packs migration", () => {
  it("carries -- oa:non-additive and an explicit -- oa:verify plan", () => {
    expect(at).toBeGreaterThan(
      files.findIndex((f) => f.endsWith("_hosted_ai_credits.sql")),
    );
    const text = sql(files[at] as string);
    expect(text.split("\n")[0]).toBe("-- oa:non-additive");
    expect(text).toMatch(/^-- oa:verify\s+\S/m);
    expect(text).toContain("auto_reload_pack_usd IN (5, 10, 20, 24)");
  });

  it("preserves populated rows (count and sum), widens the pack CHECK, and leaves no holding table", () => {
    const db = migrated(at);
    db.exec("PRAGMA foreign_keys = ON");
    const insert = db.prepare(
      `INSERT INTO ai_credit_accounts (
        scope_id, prepaid_balance_micro_usd, auto_reload_enabled,
        auto_reload_threshold_micro_usd, auto_reload_pack_usd,
        auto_reload_monthly_cap_micro_usd, auto_reload_month,
        auto_reload_month_spent_micro_usd, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    insert.run(
      "legacy_5",
      5_000_000,
      1,
      1_000_000,
      5,
      5_000_000,
      "2026-12",
      0,
      100,
    );
    insert.run(
      "legacy_20",
      20_000_000,
      0,
      1_000_000,
      20,
      20_000_000,
      "2026-12",
      5_000_000,
      200,
    );

    expect(tableSql(db)).toContain("auto_reload_pack_usd IN (5, 20)");
    expect(() =>
      db.exec(
        "UPDATE ai_credit_accounts SET auto_reload_pack_usd = 10 WHERE scope_id = 'legacy_5'",
      ),
    ).toThrow(/ai_credit_accounts_pack_check|CHECK/);

    const beforeStats = db
      .prepare(
        "SELECT COUNT(*) AS n, COALESCE(SUM(prepaid_balance_micro_usd), 0) AS total FROM ai_credit_accounts",
      )
      .get();
    const beforeRows = db
      .prepare("SELECT * FROM ai_credit_accounts ORDER BY scope_id")
      .all();

    db.exec(sql(files[at] as string));

    expect(
      db
        .prepare(
          "SELECT COUNT(*) AS n, COALESCE(SUM(prepaid_balance_micro_usd), 0) AS total FROM ai_credit_accounts",
        )
        .get(),
    ).toEqual(beforeStats);
    expect(
      db.prepare("SELECT * FROM ai_credit_accounts ORDER BY scope_id").all(),
    ).toEqual(beforeRows);
    const afterSql = tableSql(db);
    expect(afterSql).toContain("auto_reload_pack_usd IN (5, 10, 20, 24)");
    expect(afterSql).toContain("DEFAULT 10");
    expect(afterSql).toContain("DEFAULT 24000000");
    expect(
      db
        .prepare(
          "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'ai_credit_accounts_new'",
        )
        .all(),
    ).toEqual([]);
    expect(
      db.prepare("PRAGMA foreign_key_check(ai_credit_accounts)").all(),
    ).toEqual([]);
  });

  it("applies Offer v2 defaults and accepts 5, 10, 20, 24 while rejecting unknown pack sizes", () => {
    const db = migrated(at + 1);
    db.exec("PRAGMA foreign_keys = ON");
    db.prepare(
      "INSERT INTO ai_credit_accounts (scope_id, updated_at) VALUES ('ws_default', 1)",
    ).run();
    const row = db
      .prepare(
        "SELECT auto_reload_pack_usd, auto_reload_monthly_cap_micro_usd, auto_reload_enabled FROM ai_credit_accounts WHERE scope_id = 'ws_default'",
      )
      .get() as {
      auto_reload_pack_usd: number;
      auto_reload_monthly_cap_micro_usd: number;
      auto_reload_enabled: number;
    };
    expect(row).toEqual({
      auto_reload_pack_usd: 10,
      auto_reload_monthly_cap_micro_usd: 24_000_000,
      auto_reload_enabled: 0,
    });
    for (const pack of [5, 10, 20, 24]) {
      db.prepare(
        "UPDATE ai_credit_accounts SET auto_reload_pack_usd = ? WHERE scope_id = 'ws_default'",
      ).run(pack);
    }
    expect(() =>
      db.exec(
        "UPDATE ai_credit_accounts SET auto_reload_pack_usd = 15 WHERE scope_id = 'ws_default'",
      ),
    ).toThrow(/ai_credit_accounts_pack_check|CHECK/);
  });
});
