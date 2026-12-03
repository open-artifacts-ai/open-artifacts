// Regression adapted from the independently reproduced PR3658 B1 fixture.
import { env } from "cloudflare:workers";
import { newId } from "@oa/shared";
import { expect, it } from "vitest";
import {
  reclaimStages,
  sweepLegacyJournal,
} from "../src/services/upload-staging.js";
import { login } from "./helpers.js";

it("global reclaim examines a fixed page and advances past live leases", async () => {
  await env.DB.prepare(
    "insert into settings(key,value) values ('upload_protocol','2') on conflict(key) do update set value='2'",
  ).run();
  const users = await Promise.all(
    Array.from({ length: 10 }, () =>
      login(`independent-${newId()}@example.com`),
    ),
  );
  for (const total of [1000, 10000]) {
    const start = total === 1000 ? 0 : 1000;
    for (let i = start; i < total; i += 50) {
      await env.DB.batch(
        Array.from({ length: 50 }, (_, j) => {
          const n = i + j;
          return env.DB.prepare(`insert into uploads(id,artifact_id,user_id,r2_key,size,content_type,path,created_at,stage_cell,stage_charge,stage_phase,durable_key)
        values (?, ?, ?, ?, 1, 'text/plain', 'x', ?, ?, 2, 'open', ?)`).bind(
            `independent-${String(n).padStart(6, "0")}`,
            `artifact-${Math.floor(n / 100)}`,
            users[Math.floor(n / 1000)].userId,
            `row/${n}`,
            Date.now(),
            n % 1000,
            `upload-durable/v1/independent/${n}`,
          );
        }),
      );
    }
    let reads = 0;
    const db = new Proxy(env.DB, {
      get(target, key) {
        if (key === "prepare")
          return (sql: string) => {
            const statement = target.prepare(sql);
            if (
              !sql.includes(
                "select * from uploads where stage_cell is not null",
              )
            )
              return statement;
            return new Proxy(statement, {
              get(stmt, prop) {
                if (prop === "bind")
                  return (...args: unknown[]) => {
                    const bound = stmt.bind(...args);
                    return new Proxy(bound, {
                      get(b, k) {
                        if (k === "all")
                          return async () => {
                            const result = await b.all();
                            reads += result.meta.rows_read;
                            return result;
                          };
                        const value = Reflect.get(b, k, b);
                        return typeof value === "function"
                          ? value.bind(b)
                          : value;
                      },
                    });
                  };
                const value = Reflect.get(stmt, prop, stmt);
                return typeof value === "function" ? value.bind(stmt) : value;
              },
            });
          };
        const value = Reflect.get(target, key, target);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    expect(
      await reclaimStages({ ...env, DB: db }, Date.now(), undefined, {
        nightly: true,
      }),
    ).toBe(0);
    console.info(
      "INDEPENDENT RECLAIM live leases",
      total,
      "D1 rows_read",
      reads,
    );
    expect(reads).toBeLessThanOrEqual(100);
    const cursor = await env.DB.prepare(
      "select value from settings where key = 'upload_stage_cursor'",
    ).first<string>("value");
    expect(cursor).toBe(
      `independent-${String(total === 1000 ? 31 : 63).padStart(6, "0")}`,
    );
  }
  // A live prefix must not hide an expired tail, and stopping at one effect
  // must not skip the next eligible row in the fetched raw page.
  await env.DB.prepare(
    "update settings set value = 'independent-009967' where key = 'upload_stage_cursor'",
  ).run();
  await env.DB.prepare(
    "update uploads set created_at = 0, stage_revision = stage_revision + 1 where id = 'independent-009999'",
  ).run();
  expect(
    await reclaimStages(env, Date.now(), undefined, { nightly: true }),
  ).toBe(1);
  expect(
    await reclaimStages(env, Date.now(), undefined, { nightly: true }),
  ).toBe(0);
  await env.DB.prepare(
    "update uploads set created_at = 0, stage_revision = stage_revision + 1 where id in ('independent-000000', 'independent-000001')",
  ).run();
  expect(
    await reclaimStages(env, Date.now(), undefined, { nightly: true }),
  ).toBe(1);
  expect(
    await env.DB.prepare(
      "select value from settings where key = 'upload_stage_cursor'",
    ).first("value"),
  ).toBe("independent-000000");
  expect(
    await reclaimStages(env, Date.now(), undefined, { nightly: true }),
  ).toBe(1);
  expect(
    await env.DB.prepare(
      "select value from settings where key = 'upload_stage_cursor'",
    ).first("value"),
  ).toBe("independent-000001");
});

it("legacy journal wraps through indexed bounded pages instead of sorting the whole journal", async () => {
  await env.DB.prepare(
    "with recursive n(x) as (select 0 union all select x + 1 from n where x < 9999) insert into upload_legacy_gc(r2_key) select 'legacy-bound-' || printf('%06d', x) from n",
  ).run();
  for (const cursor of ["", "zzzz-after-journal"]) {
    await env.DB.prepare(
      "insert into settings(key,value) values ('upload_legacy_gc_cursor', ?) on conflict(key) do update set value=excluded.value",
    )
      .bind(cursor)
      .run();
    let reads = 0;
    const DB = new Proxy(env.DB, {
      get(target, key) {
        if (key === "prepare")
          return (sql: string) => {
            const statement = target.prepare(sql);
            if (!sql.includes("with page as materialized")) return statement;
            return new Proxy(statement, {
              get(t, k) {
                if (k === "bind")
                  return (...args: unknown[]) => {
                    const bound = t.bind(...args);
                    return new Proxy(bound, {
                      get(b, p) {
                        if (p === "all")
                          return async () => {
                            const result = await b.all();
                            reads += result.meta.rows_read;
                            return result;
                          };
                        const value = Reflect.get(b, p, b);
                        return typeof value === "function"
                          ? value.bind(b)
                          : value;
                      },
                    });
                  };
                const value = Reflect.get(t, k, t);
                return typeof value === "function" ? value.bind(t) : value;
              },
            });
          };
        const value = Reflect.get(target, key, target);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    await sweepLegacyJournal({ ...env, DB }, true);
    expect(reads).toBeLessThanOrEqual(1000);
    expect(
      await env.DB.prepare(
        "select value from settings where key = 'upload_legacy_gc_cursor'",
      ).first("value"),
    ).toBe("legacy-bound-000099");
  }
});
