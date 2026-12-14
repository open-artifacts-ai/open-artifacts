// open-artifacts-cloud#849 Slice 3: the hosted membership index. Triggers on
// users queue addresses; the drain resolves each against the live row and
// sends h1 hashes through the LoginGate; a full sync repairs drift daily.
import { env } from "cloudflare:workers";
import {
  MEMBER_SYNC_MAX_ENTRIES,
  type MemberSyncBody,
  MemberSyncBodySchema,
} from "@oa/provisioning-contract/members";
import { newId } from "@oa/shared";
import { beforeEach, describe, expect, it } from "vitest";
import { withBrokerProps } from "../src/auth/broker-transport.js";
import { withRetries } from "../src/db/retry.js";
import type { Env } from "../src/env.js";
import {
  maintenanceBudget,
  maintenanceUnit,
  withMaintenanceBudget,
} from "../src/services/maintenance-budget.js";
import {
  drainMemberDelta,
  FULL_LEASE_MS,
  FULL_SYNC_EVERY_MS,
  GATE_BACKOFF_MS,
  indexEntryOf,
  MEMBER_BACKOFF_KEY,
  MEMBER_FULL_AT_KEY,
  MEMBER_FULL_KEY,
  memberHash1,
  memberIndexTick,
  RATE_BACKOFF_MS,
} from "../src/services/member-index.js";
import { SYSTEM_ACTOR } from "../src/services/members.js";
import {
  direct,
  completeErasedCutoffFixture as eraseMember,
  completeStatusCutoffFixture as setUserStatus,
  TEST_BROKER_KEY,
} from "./auth-helpers.js";

// The contract's D2 vectors.
const KEY = "IRI5Pzvbop5idcv9rGoGKkGX0HlmE_XiMORK6dB0H74";
const ADA_H1 =
  "a8935d99a25cbada2840a8c37a90f8f2e2dee83635585f9f5ed582e587531299";

const E: Env = direct({
  HOSTED: "1",
  INSTALL_ID: "imemberidx01",
  BROKER_SIGNING_KEY: TEST_BROKER_KEY,
  AUTH_BROKER_URL: "https://auth.h.test",
  GOOGLE_CLIENT_SECRET: "",
  AUTH_DOMAIN_JOIN: "invite",
  MEMBER_HASH_KEY: KEY,
});

type Scripted = { status: number; body: unknown };
/** A fake LoginGate: records each parsed body, answers from a script (default 200). */
function fakeGate(
  script: (i: number, b: MemberSyncBody) => Scripted | undefined,
) {
  const calls: MemberSyncBody[] = [];
  const paths: string[] = [];
  const gate = {
    async fetch(req: Request): Promise<Response> {
      paths.push(new URL(req.url).pathname);
      const body = MemberSyncBodySchema.parse(await req.json());
      calls.push(body);
      const s = script(calls.length - 1, body);
      if (s) return Response.json(s.body, { status: s.status });
      return Response.json(
        body.mode === "delta"
          ? { ok: true, applied: body.upserts.length + body.removes.length }
          : { ok: true, page: body.page, done: body.last === true },
      );
    },
  };
  return { gate, calls, paths };
}

const withGate = <T>(gate: unknown, f: () => Promise<T>): Promise<T> =>
  withBrokerProps({ props: { LOGIN: gate } }, f);

async function seed(
  email: string,
  o: {
    role?: string;
    status?: string;
    lastSeenAt?: number | null;
    restrictedManual?: number;
    restrictedSync?: number;
    erasedAt?: number | null;
    id?: string;
  } = {},
): Promise<string> {
  const id = o.id ?? newId();
  await env.DB.prepare(
    `insert into users (id, email, name, role, created_at, status, last_seen_at,
       restricted_manual, restricted_sync, erased_at) values (?,?,?,?,?,?,?,?,?,?)`,
  )
    .bind(
      id,
      email,
      "n",
      o.role ?? "member",
      Date.now(),
      o.status ?? "active",
      o.lastSeenAt === undefined ? 1000 : o.lastSeenAt,
      o.restrictedManual ?? 0,
      o.restrictedSync ?? 0,
      o.erasedAt ?? null,
    )
    .run();
  return id;
}

const uniqEmail = (p: string) =>
  `${p}-${crypto.randomUUID().slice(0, 8)}@idx.test`;

const outbox = async (): Promise<string[]> =>
  (
    await env.DB.prepare(
      "select email from member_index_outbox order by id",
    ).all<{
      email: string;
    }>()
  ).results.map((r) => r.email);

const setting = async (key: string) =>
  (
    await env.DB.prepare("select value from settings where key = ?")
      .bind(key)
      .first<{ value: string }>()
  )?.value ?? null;

async function reset() {
  await env.DB.prepare("delete from users").run();
  await env.DB.prepare("delete from member_index_outbox").run();
  await env.DB.prepare(
    "delete from settings where key like 'members.index.%'",
  ).run();
}

describe("member hash (D2 vectors)", () => {
  it("h1 for the contract's address and key", async () => {
    expect(await memberHash1(KEY, "ada@example.com")).toBe(ADA_H1);
  });
});

describe("what a row is sent as (D7)", () => {
  const base = {
    role: "member",
    status: "active",
    restrictedManual: 0,
    restrictedSync: 0,
    lastSeenAt: 5,
    erasedAt: null,
  };
  it("maps rows to entries or removes", () => {
    expect(indexEntryOf(base)).toEqual({ role: "member", status: "active" });
    expect(indexEntryOf({ ...base, role: "owner" })).toEqual({
      role: "owner",
      status: "active",
    });
    expect(indexEntryOf({ ...base, status: "suspended" })).toEqual({
      role: "member",
      status: "suspended",
    });
    expect(indexEntryOf({ ...base, restrictedManual: 1 })).toEqual({
      role: "member",
      status: "restricted",
    });
    expect(indexEntryOf({ ...base, restrictedSync: 1 })).toEqual({
      role: "member",
      status: "restricted",
    });
    // Not indexable: a pending invite, removed, erased, a guest, missing.
    expect(indexEntryOf({ ...base, lastSeenAt: null })).toBeNull();
    expect(indexEntryOf({ ...base, status: "removed" })).toBeNull();
    expect(indexEntryOf({ ...base, erasedAt: 9 })).toBeNull();
    expect(indexEntryOf({ ...base, role: "guest" })).toBeNull();
    expect(indexEntryOf(null)).toBeNull();
  });
});

describe("outbox triggers (migration 0097)", () => {
  beforeEach(reset);

  it("an insert and a delete queue the address", async () => {
    const e = uniqEmail("a");
    const id = await seed(e);
    expect(await outbox()).toEqual([e]);
    await env.DB.prepare("delete from member_index_outbox").run();
    await env.DB.prepare("delete from users where id = ?").bind(id).run();
    expect(await outbox()).toEqual([e]);
  });

  it.each([
    ["role", "update users set role = 'admin' where id = ?"],
    ["status", "update users set status = 'suspended' where id = ?"],
    [
      "restricted_manual",
      "update users set restricted_manual = 1 where id = ?",
    ],
    ["restricted_sync", "update users set restricted_sync = 1 where id = ?"],
    [
      "last_seen_at null to set",
      "update users set last_seen_at = 7 where id = ?",
    ],
  ])("a real change of %s queues the address twice", async (_n, sql) => {
    const e = uniqEmail("c");
    const id = await seed(e, {
      lastSeenAt: _n.startsWith("last_seen") ? null : 1000,
    });
    await env.DB.prepare("delete from member_index_outbox").run();
    await env.DB.prepare(sql).bind(id).run();
    expect(await outbox()).toEqual([e, e]);
  });

  it("an email change queues the old and the new address", async () => {
    const a = uniqEmail("old");
    const b = uniqEmail("new");
    const id = await seed(a);
    await env.DB.prepare("delete from member_index_outbox").run();
    await env.DB.prepare("update users set email = ? where id = ?")
      .bind(b, id)
      .run();
    expect(await outbox()).toEqual([a, b]);
  });

  it("no-ops and unrelated columns queue nothing", async () => {
    const id = await seed(uniqEmail("n"));
    await env.DB.prepare("delete from member_index_outbox").run();
    await env.DB.prepare("update users set status = status where id = ?")
      .bind(id)
      .run();
    await env.DB.prepare(
      "update users set name = 'x', display_name = 'y' where id = ?",
    )
      .bind(id)
      .run();
    // last_seen_at moving between two set values is not a first sign-in.
    await env.DB.prepare("update users set last_seen_at = 99 where id = ?")
      .bind(id)
      .run();
    expect(await outbox()).toEqual([]);
  });

  it("a directory suspend (setUserStatus) leaves an outbox row", async () => {
    const e = uniqEmail("dir");
    const id = await seed(e);
    await env.DB.prepare("delete from member_index_outbox").run();
    await setUserStatus(E, id, "suspended", "directory_suspend", SYSTEM_ACTOR);
    expect(await outbox()).toContain(e);
  });
});

describe("outbox on an install that keeps no index", () => {
  beforeEach(reset);

  it("a cron tick without the gate empties the outbox", async () => {
    await seed(uniqEmail("p1"));
    await seed(uniqEmail("p2"));
    expect((await outbox()).length).toBe(2);
    // No LOGIN gate: not ready, nothing will ever drain it.
    await memberIndexTick(E, () => Date.now());
    expect(await outbox()).toEqual([]);
  });

  it("erasing a member leaves no row with their old address", async () => {
    const e = uniqEmail("gone");
    const id = await seed(e, { status: "removed" });
    await eraseMember(E, id, SYSTEM_ACTOR);
    const row = await env.DB.prepare(
      "select erased_at as at from users where id = ?",
    )
      .bind(id)
      .first<{ at: number | null }>();
    expect(row?.at).not.toBeNull();
    expect(await outbox()).not.toContain(e);
  });
});

describe("delta drain", () => {
  beforeEach(reset);

  it("maps live rows to upserts and removes", async () => {
    const act = uniqEmail("act");
    const inv = uniqEmail("inv");
    const sus = uniqEmail("sus");
    const res = uniqEmail("res");
    const rem = uniqEmail("rem");
    const era = uniqEmail("era");
    await seed(act, { role: "owner" });
    await seed(inv, { lastSeenAt: null });
    await seed(sus, { status: "suspended" });
    await seed(res, { restrictedManual: 1 });
    await seed(rem, { status: "removed" });
    await seed(era, { erasedAt: 5 });
    const g = fakeGate(() => undefined);
    await withGate(g.gate, () => drainMemberDelta(E));
    expect(g.paths).toEqual(["/members/sync"]);
    const b = g.calls[0] as MemberSyncBody;
    expect(b.mode).toBe("delta");
    expect(b.gen).toBeNull();
    expect(b.methods).toEqual(["google", "email"]);
    const h = (e: string) => memberHash1(KEY, e);
    expect(new Map(b.upserts.map((u) => [u.h1, u]))).toEqual(
      new Map([
        [await h(act), { h1: await h(act), role: "owner", status: "active" }],
        [
          await h(sus),
          { h1: await h(sus), role: "member", status: "suspended" },
        ],
        [
          await h(res),
          { h1: await h(res), role: "member", status: "restricted" },
        ],
      ]),
    );
    expect(new Set(b.removes)).toEqual(
      new Set([await h(inv), await h(rem), await h(era)]),
    );
    expect(await outbox()).toEqual([]);
  });

  it("sends only the methods this install offers", async () => {
    await seed(uniqEmail("m"));
    const g = fakeGate(() => undefined);
    const noGoogle = { ...E, AUTH_BROKER_URL: undefined } as Env;
    await withGate(g.gate, () => drainMemberDelta(noGoogle));
    expect(g.calls[0]?.methods).toEqual(["email"]);
  });

  it("a non-ASCII address is skipped and does not block the others", async () => {
    const good = uniqEmail("good");
    await seed("zoë@idx.test");
    await seed(good);
    const g = fakeGate(() => undefined);
    await withGate(g.gate, () => drainMemberDelta(E));
    expect(g.calls).toHaveLength(1);
    expect(g.calls[0]?.upserts).toHaveLength(1);
    expect(await outbox()).toEqual([]);
  });

  it("deletes only ids up to the max read: a row queued during the send survives", async () => {
    const e = uniqEmail("race");
    await seed(e);
    const g = fakeGate(() => undefined);
    const racing = {
      async fetch(req: Request) {
        const r = await g.gate.fetch(req);
        await env.DB.prepare(
          "insert into member_index_outbox (email) values (?)",
        )
          .bind(e)
          .run();
        return r;
      },
    };
    await withGate(racing, () => drainMemberDelta(E));
    expect(await outbox()).toEqual([e]);
  });

  it("is skipped while a full-sync lease is live", async () => {
    await seed(uniqEmail("l"));
    const now = 1_000_000;
    await env.DB.prepare("insert into settings (key, value) values (?, ?)")
      .bind(
        MEMBER_FULL_KEY,
        JSON.stringify({
          gen: "0123456789abcdef",
          page: 1,
          after: "",
          lease_until: now + 5,
        }),
      )
      .run();
    const g = fakeGate(() => undefined);
    await withGate(g.gate, () => drainMemberDelta(E, () => now));
    expect(g.calls).toHaveLength(0);
    await withGate(g.gate, () => drainMemberDelta(E, () => now + 6));
    expect(g.calls).toHaveLength(1);
  });

  it("a 404 backs off an hour and keeps the outbox; a 429 ten minutes", async () => {
    await seed(uniqEmail("b"));
    const g = fakeGate(() => ({ status: 404, body: "nf" }));
    const t0 = 5_000_000;
    await withGate(g.gate, () => drainMemberDelta(E, () => t0));
    expect(g.calls).toHaveLength(1);
    expect(await setting(MEMBER_BACKOFF_KEY)).toBe(
      String(t0 + GATE_BACKOFF_MS),
    );
    expect((await outbox()).length).toBeGreaterThan(0);
    await withGate(g.gate, () => drainMemberDelta(E, () => t0 + 1000));
    expect(g.calls).toHaveLength(1);
    const ok = fakeGate(() => ({
      status: 429,
      body: { error: "rate_limited" },
    }));
    await withGate(ok.gate, () =>
      drainMemberDelta(E, () => t0 + GATE_BACKOFF_MS),
    );
    expect(await setting(MEMBER_BACKOFF_KEY)).toBe(
      String(t0 + GATE_BACKOFF_MS + RATE_BACKOFF_MS),
    );
  });

  it("another failure keeps the outbox and never throws", async () => {
    await seed(uniqEmail("f"));
    const g = fakeGate(() => ({ status: 500, body: "x" }));
    await expect(
      withGate(g.gate, () => drainMemberDelta(E)),
    ).resolves.toBeUndefined();
    expect((await outbox()).length).toBeGreaterThan(0);
    expect(await setting(MEMBER_BACKOFF_KEY)).toBeNull();
    const boom = {
      fetch: async () => {
        throw new Error("Network connection lost");
      },
    };
    await expect(
      withGate(boom, () => drainMemberDelta(E)),
    ).resolves.toBeUndefined();
  });

  it("is inert without HOSTED, the gate, the signing key or the hash key", async () => {
    await seed(uniqEmail("i"));
    const g = fakeGate(() => undefined);
    await withGate(g.gate, () =>
      drainMemberDelta({ ...E, HOSTED: undefined } as Env),
    );
    await withGate(g.gate, () =>
      drainMemberDelta({ ...E, BROKER_SIGNING_KEY: undefined } as Env),
    );
    await withGate(g.gate, () =>
      drainMemberDelta({ ...E, MEMBER_HASH_KEY: undefined } as Env),
    );
    await drainMemberDelta(E);
    expect(g.calls).toHaveLength(0);
    expect((await outbox()).length).toBeGreaterThan(0);
  });
});

describe("full sync", () => {
  beforeEach(reset);
  const seedMany = async (n: number) => {
    // Ids sort in insert order (keyset paging); the tag keeps them unique.
    const tag = crypto.randomUUID().slice(0, 6);
    for (let i = 0; i < n; i++)
      await seed(`m${String(i).padStart(4, "0")}@idx.test`, {
        id: `u${String(i).padStart(5, "0")}${tag}`,
      });
    await env.DB.prepare("delete from member_index_outbox").run();
  };

  it("pages by 60, marks the last page and records full_at only when done", async () => {
    await seedMany(130);
    const g = fakeGate(() => undefined);
    const now = 9_000_000;
    await withGate(g.gate, () => memberIndexTick(E, () => now));
    expect(
      g.calls.map((c) => [c.mode, c.page, c.last, c.upserts.length]),
    ).toEqual([
      ["full", 0, false, 60],
      ["full", 1, false, 60],
      ["full", 2, true, 10],
    ]);
    expect(new Set(g.calls.map((c) => c.gen)).size).toBe(1);
    expect(await setting(MEMBER_FULL_AT_KEY)).toBe(String(now));
    expect(await setting(MEMBER_FULL_KEY)).toBeNull();
    // Not again within 24 hours; again after.
    await withGate(g.gate, () =>
      memberIndexTick(E, () => now + FULL_SYNC_EVERY_MS - 1),
    );
    expect(g.calls).toHaveLength(3);
    await withGate(g.gate, () =>
      memberIndexTick(E, () => now + FULL_SYNC_EVERY_MS),
    );
    expect(g.calls.length).toBeGreaterThan(3);
  });

  it("an exact multiple of 60 ends on a last page of 60", async () => {
    await seedMany(MEMBER_SYNC_MAX_ENTRIES);
    const g = fakeGate(() => undefined);
    await withGate(g.gate, () => memberIndexTick(E, () => 1));
    expect(g.calls.map((c) => [c.page, c.last, c.upserts.length])).toEqual([
      [0, true, 60],
    ]);
  });

  it("with no members it sends one empty last page", async () => {
    const g = fakeGate(() => undefined);
    await withGate(g.gate, () => memberIndexTick(E, () => 1));
    expect(
      g.calls.map((c) => [c.mode, c.page, c.last, c.upserts.length]),
    ).toEqual([["full", 0, true, 0]]);
  });

  it("sends at most four pages a tick and resumes with the same gen", async () => {
    await seedMany(250);
    const g = fakeGate(() => undefined);
    let t = 1_000;
    await withGate(g.gate, () => memberIndexTick(E, () => t));
    expect(g.calls.map((c) => c.page)).toEqual([0, 1, 2, 3]);
    expect(await setting(MEMBER_FULL_AT_KEY)).toBeNull();
    const gen = g.calls[0]?.gen;
    t += 120_000;
    await withGate(g.gate, () => memberIndexTick(E, () => t));
    expect(g.calls.map((c) => c.page)).toEqual([0, 1, 2, 3, 4]);
    expect(g.calls[4]?.gen).toBe(gen);
    expect(g.calls[4]?.last).toBe(true);
    expect(await setting(MEMBER_FULL_AT_KEY)).not.toBeNull();
    // Every member was sent exactly once across the pages.
    const all = g.calls.flatMap((c) => c.upserts.map((u) => u.h1));
    expect(new Set(all).size).toBe(250);
  });

  it("stops at the time budget and keeps its place", async () => {
    await seedMany(200);
    const g = fakeGate(() => undefined);
    let t = 0;
    // Each clock read moves 5 s: the 12 s budget ends the tick early.
    await withGate(g.gate, () => memberIndexTick(E, () => (t += 5_000)));
    expect(g.calls.length).toBeLessThan(4);
    expect(g.calls.length).toBeGreaterThan(0);
    expect(await setting(MEMBER_FULL_KEY)).not.toBeNull();
  });

  it("restarts with a new gen on sync_out_of_order, once per tick", async () => {
    await seedMany(70);
    const g = fakeGate((i) =>
      i === 0
        ? { status: 409, body: { error: "sync_out_of_order" } }
        : undefined,
    );
    await withGate(g.gate, () => memberIndexTick(E, () => 1));
    expect(g.calls.map((c) => c.page)).toEqual([0, 0, 1]);
    expect(g.calls[0]?.gen).not.toBe(g.calls[1]?.gen);
    expect(await setting(MEMBER_FULL_AT_KEY)).not.toBeNull();
  });

  it("an expired lease is abandoned: a new gen starts", async () => {
    await seedMany(5);
    await env.DB.prepare("insert into settings (key, value) values (?, ?)")
      .bind(
        MEMBER_FULL_KEY,
        JSON.stringify({
          gen: "aaaaaaaaaaaaaaaa",
          page: 3,
          after: "u00002zzzzzz",
          lease_until: 100,
        }),
      )
      .run();
    const g = fakeGate(() => undefined);
    await withGate(g.gate, () => memberIndexTick(E, () => 100 + FULL_LEASE_MS));
    expect(g.calls[0]?.gen).not.toBe("aaaaaaaaaaaaaaaa");
    expect(g.calls[0]?.page).toBe(0);
    expect(g.calls[0]?.upserts).toHaveLength(5);
  });

  it("a live lease resumes where it stopped", async () => {
    await seedMany(5);
    await env.DB.prepare("insert into settings (key, value) values (?, ?)")
      .bind(
        MEMBER_FULL_KEY,
        JSON.stringify({
          gen: "bbbbbbbbbbbbbbbb",
          page: 2,
          after: "u00002zzzzzz",
          lease_until: 500,
        }),
      )
      .run();
    const g = fakeGate(() => undefined);
    await withGate(g.gate, () => memberIndexTick(E, () => 100));
    expect(g.calls[0]).toMatchObject({
      gen: "bbbbbbbbbbbbbbbb",
      page: 2,
      last: true,
    });
    expect(g.calls[0]?.upserts).toHaveLength(2);
  });

  it("drains the outbox first, and starts a full sync only when it is empty", async () => {
    await seedMany(3);
    await seed(uniqEmail("pending"));
    const g = fakeGate(() => undefined);
    await withGate(g.gate, () => memberIndexTick(E, () => 1));
    expect(g.calls.map((c) => c.mode)).toEqual(["delta", "full"]);
  });

  it("a gate refusal during a full sync backs off and keeps progress", async () => {
    await seedMany(70);
    const g = fakeGate((i) =>
      i === 1 ? { status: 429, body: { error: "rate_limited" } } : undefined,
    );
    await withGate(g.gate, () => memberIndexTick(E, () => 10));
    expect(g.calls).toHaveLength(2);
    expect(await setting(MEMBER_BACKOFF_KEY)).toBe(
      String(10 + RATE_BACKOFF_MS),
    );
    expect(JSON.parse((await setting(MEMBER_FULL_KEY)) ?? "{}")).toMatchObject({
      page: 1,
    });
  });
});

describe("fixed original-invocation membership maintenance", () => {
  beforeEach(reset);
  it("admits one real delta with its suffix and keeps the other queued address", async () => {
    await seed(uniqEmail("fixed1"));
    await seed(uniqEmail("fixed2"));
    const g = fakeGate(() => undefined);
    const budget = maintenanceBudget(E.DB, 47);
    const e = withRetries({ ...E, DB: budget.DB });
    await withGate(g.gate, () =>
      withMaintenanceBudget(budget, () =>
        maintenanceUnit(e, 40, (owned) =>
          memberIndexTick(owned, () => Date.now(), true),
        ),
      ),
    );
    expect(g.calls).toHaveLength(1);
    expect(g.calls[0]?.mode).toBe("delta");
    expect(
      (g.calls[0]?.upserts.length ?? 0) + (g.calls[0]?.removes.length ?? 0),
    ).toBe(1);
    expect((await outbox()).length).toBe(1);
    expect(budget.census.statements).toBeLessThanOrEqual(40);
    expect(budget.census.rejected).toBe(0);
    expect(budget.held).toBe(0);
  });
});
