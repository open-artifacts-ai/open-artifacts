import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { expect, it } from "vitest";

const dir = join(import.meta.dirname, "../../migrations");
const files = readdirSync(dir)
  .filter((f) => f.endsWith(".sql"))
  .sort();
const at = files.findIndex((f) => f.endsWith("_ai_member_credits.sql"));
const sql = (name: string) => readFileSync(join(dir, name), "utf8");

it.each([true, false])(
  "preserves existing balances and holds, populated=%s",
  (populated) => {
    const db = new DatabaseSync(":memory:");
    try {
      expect(at).toBeGreaterThan(0);
      db.exec("PRAGMA foreign_keys=OFF");
      for (const f of files.slice(0, at)) db.exec(sql(f));
      db.exec("PRAGMA foreign_keys=ON");
      if (populated)
        db.exec(`
      INSERT INTO ai_credit_accounts(scope_id, prepaid_balance_micro_usd, updated_at) VALUES ('w', 7500000, 1);
      INSERT INTO ai_credit_allowances(scope_id, period_key, plan_tier, seat_count, granted_micro_usd, used_micro_usd, created_at, updated_at)
        VALUES ('w','2026-12','team',2,4000000,30000,1,1);
      INSERT INTO ai_credit_reservations(id,scope_id,user_id,period_key,model,reserved_micro_usd,created_at,expires_at)
        VALUES ('hold','w','member','2026-12','model',5000,1,2);
      INSERT INTO ai_credit_ledger(id,scope_id,user_id,kind,period_key,amount_micro_usd,included_delta_micro_usd,created_at)
        VALUES ('usage','w','member','turn_usage','2026-12',-30000,-30000,1);
    `);
      const balances = () =>
        ["accounts", "allowances", "ledger"].map((table) =>
          db.prepare(`SELECT * FROM ai_credit_${table}`).all(),
        );
      const before = balances();
      db.exec(sql(files[at] as string));
      expect(balances()).toEqual(before);
      expect(db.prepare("SELECT * FROM ai_credit_allocations").all()).toEqual(
        [],
      );
      expect(
        db
          .prepare(
            "SELECT id, reserved_micro_usd, member_limit_micro_usd, held_prepaid_micro_usd FROM ai_credit_reservations",
          )
          .all(),
      ).toEqual(
        populated
          ? [
              {
                id: "hold",
                reserved_micro_usd: 5000,
                member_limit_micro_usd: null,
                held_prepaid_micro_usd: null,
              },
            ]
          : [],
      );
      if (populated) {
        const pin = db.prepare(
          "UPDATE ai_credit_reservations SET member_limit_micro_usd=?, held_prepaid_micro_usd=? WHERE id='hold'",
        );
        expect(() => pin.run(2000000, null)).toThrow(/CHECK/);
        expect(() => pin.run(null, 0)).toThrow(/CHECK/);
        expect(() => pin.run(2000000, 5001)).toThrow(/CHECK/);
        expect(() => pin.run(-1, 0)).toThrow(/CHECK/);
        expect(pin.run(2000000, 0).changes).toBe(1);
        db.exec(
          "INSERT INTO users(id,email,name,role,created_at) VALUES ('member','member@example.com','Member','member',1)",
        );
        const assign = db.prepare(
          "INSERT INTO ai_credit_allocations(scope_id,user_id,remaining_micro_usd,revision,updated_at) VALUES (?,?,?,'v1',1)",
        );
        expect(() => assign.run("w", "unknown", 1)).toThrow(/FOREIGN KEY/);
        expect(() => assign.run("missing", "member", 1)).toThrow(/FOREIGN KEY/);
        expect(() => assign.run("w", "member", -1)).toThrow(/CHECK/);
        expect(assign.run("w", "member", 5000).changes).toBe(1);
        expect(() => assign.run("w", "member", 5000)).toThrow(/UNIQUE/);
        expect(balances()).toEqual(before);
      }
    } finally {
      db.close();
    }
  },
);
