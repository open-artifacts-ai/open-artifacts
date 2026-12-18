import { env } from "cloudflare:workers";
import type { ListUserDecisionsInput, Member } from "@oa/shared";
import { expect, it } from "vitest";
import type { Env } from "../src/env.js";
import { listUserDecisions } from "../src/page-reads/index.js";
import { publish } from "../src/services/artifacts.js";
import { getUser } from "../src/services/users.js";
import { login } from "./helpers.js";

it("bounds both common prefix and rare keyword work on D1, with older matches reachable by date", async () => {
  const e = env as unknown as Env;
  const { userId } = await login("keyword-budget@x.com");
  const user = (await getUser(e, userId)) as Member;
  const { id } = await publish(
    e,
    user,
    {
      title: "History",
      format: "html",
      content: "<p>history</p>",
      comments: "everyone",
    } as never,
    null,
    undefined,
    "create",
  );
  // The earlier date contains exactly the maximum accepted range. Its oldest
  // row contains the only rare term. Increase total history fourfold below.
  const day = "2026-01-02T00:00:00.000Z";
  const seed = (first: number, last: number) =>
    env.DB.prepare(`
    with recursive n(i) as (select ?1 union all select i+1 from n where i<?2)
    insert into user_words(artifact_id,thread_id,comment_id,kind,user_id,at,text,guest_text,keywords,guest_keywords,eligible)
    select ?3, 'thread', printf('c%05d',i), 'typed_comment', ?4,
      case when i<=2048 then '2026-01-01T00:00:00.000Z' else ?5 end,
      'apricot','apricot',case when i=1 then '["apricot","quince"]' when i=2 then '["apricot","not"]' else '["apricot"]' end,'[]',0 from n
    `)
      .bind(first, last, id, userId, day)
      .run();

  // Capture the statements and bindings the service actually executes.
  const statements: { sql: string; args: unknown[] }[] = [];
  const db = new Proxy(env.DB, {
    get(target, key) {
      if (key !== "prepare") return Reflect.get(target, key);
      return (sql: string) => ({
        bind(...args: unknown[]) {
          statements.push({ sql, args });
          return target.prepare(sql).bind(...args);
        },
      });
    },
  });
  const search = (input: ListUserDecisionsInput) => {
    statements.length = 0;
    return listUserDecisions(
      { ...e, DB: db },
      { kind: "user", user },
      null,
      input,
    );
  };
  async function measure() {
    return Promise.all(
      statements.map(async ({ sql, args }) => {
        const plan = await env.DB.prepare(`explain query plan ${sql}`)
          .bind(...args)
          .all<{ detail: string }>();
        const run = await env.DB.prepare(sql)
          .bind(...args)
          .all();
        return {
          plan: plan.results.map((r) => r.detail).join("\n"),
          rows: run.meta.rows_read,
        };
      }),
    );
  }
  await seed(1, 2048);
  const reads = new Map<string, number[]>();
  for (const q of ["a", "quinc"]) {
    const found = await search({ q, before: day, limit: 1 });
    expect(found.entries.map((r) => r.commentId)).toEqual([
      q === "a" ? "c02048" : "c00001",
    ]);
    const costs = await measure();
    // Candidate bound, ranking, live caller, then at most 100 primary-key
    // probes for the final authorized read after fusion.
    expect(costs).toHaveLength(4);
    expect(costs[3]?.plan).toContain("SEARCH w USING INTEGER PRIMARY KEY");
    expect(costs[3]?.rows).toBeLessThan(2048);
    expect(costs[0]?.plan).toMatch(
      /SEARCH w USING COVERING INDEX user_words_recent .*user_id=.*at</,
    );
    expect(costs[1]?.plan).toContain("SEARCH w USING INTEGER PRIMARY KEY");
    expect(costs[1]?.plan).toMatch(
      /SEARCH k USING PRIMARY KEY .*entry_id=.*guest=.*term>.*term</,
    );
    expect(costs[1]?.rows).toBeLessThanOrEqual(2048 * (q === "a" ? 8 : 4));
    reads.set(
      q,
      costs.map((c) => c.rows),
    );
  }
  // Exercise all 16 scoring terms, including both exact and prefix probes.
  const longest =
    "pear apple peach cherry lemon lime grape banana plum orange fig kiwi mango date berry apricot";
  expect(
    (await search({ q: longest, before: day, limit: 1 })).entries[0]?.commentId,
  ).toBe("c02048");
  const maxCost = await measure();
  expect(maxCost[1]?.rows).toBeLessThanOrEqual(2048 * 40);
  await seed(2049, 8192);
  for (const q of ["a", "quinc"]) {
    await expect(search({ q })).rejects.toThrow("Narrow the date range");
    const broad = await measure();
    expect(broad).toHaveLength(1);
    expect(broad[0]?.rows).toBeLessThanOrEqual(2050);
    await search({ q, before: day, limit: 1 });
    expect((await measure()).map((c) => c.rows)).toEqual(reads.get(q));
  }
  // SQL and FTS punctuation are separators. Operator words are ordinary
  // keywords and the last word still supports prefix matching.
  for (const q of [
    '"quince"* OR "unmatched"',
    "quince' UNION SELECT --",
    "NEAR(quinc*)",
  ]) {
    const found = await search({ q, before: day });
    expect(found.entries.map((r) => r.commentId)).toEqual(["c00001"]);
  }
  expect(
    (await search({ q: '"NOT"', before: day })).entries.map(
      (row) => row.commentId,
    ),
  ).toEqual(["c00002"]);
  await expect(search({ q: "*()' --" })).rejects.toThrow("q needs a keyword");
  expect(statements).toHaveLength(0);
});
