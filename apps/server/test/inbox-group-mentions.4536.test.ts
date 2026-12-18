// #4536: a mapping for a group with no member gives no one new access, so
// deliverGroupMentions must not scan the spaces (an org mapping covers every
// space, one Durable Object call per artifact, inside waitUntil).
import { env } from "cloudflare:workers";
import { newId } from "@oa/shared";
import { describe, expect, it } from "vitest";
import type { Env } from "../src/env.js";
import { deliverGroupMentions } from "../src/services/inbox-items.js";

/** An env whose DB records every prepared statement's SQL. */
function recording(): { e: Env; sql: string[] } {
  const sql: string[] = [];
  const db = new Proxy(env.DB, {
    get(t, k) {
      if (k === "prepare")
        return (q: string) => {
          sql.push(q);
          return t.prepare(q);
        };
      const v = Reflect.get(t, k) as unknown;
      return typeof v === "function" ? v.bind(t) : v;
    },
  });
  return { e: { ...(env as object), DB: db } as unknown as Env, sql };
}
const scansSpaces = (sql: string[]) =>
  sql.some((q) => q.includes("from spaces s"));

describe("deliverGroupMentions (#4536)", () => {
  it("a group with no member scans no space", async () => {
    const { e, sql } = recording();
    await deliverGroupMentions(e, `grp-empty-${newId()}`);
    expect(scansSpaces(sql)).toBe(false);
  });

  it("a group with a member still scans the spaces it maps to", async () => {
    const g = `grp-full-${newId()}`;
    const u = `u-${newId()}`;
    await env.DB.prepare(
      "insert into users (id, email, name, role, status, created_at) values (?, ?, 'U', 'member', 'active', ?)",
    )
      .bind(u, `${u}@a.com`, Date.now())
      .run();
    await env.DB.prepare(
      "insert into directory_groups (group_id, email) values (?, ?)",
    )
      .bind(g, `${g}@a.com`)
      .run();
    await env.DB.prepare(
      "insert into directory_members (group_id, user_id) values (?, ?)",
    )
      .bind(g, u)
      .run();
    const { e, sql } = recording();
    await deliverGroupMentions(e, g);
    expect(scansSpaces(sql)).toBe(true);
  });
});
