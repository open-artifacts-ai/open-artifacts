// open-artifacts-cloud#849 Slice 3: /mcp as reached through the MCP gateway.
// The gateway passes a verified identity as ctx.props.mcpGateway; this install
// runs its own rules on EVERY call (the platform's index is only a pointer).
import {
  createExecutionContext,
  waitOnExecutionContext,
} from "cloudflare:test";
import { env } from "cloudflare:workers";
import { newId } from "@oa/shared";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { createPat } from "../src/auth/pat.js";
import type { Env } from "../src/env.js";
import worker from "../src/index.js";
import { revokeAllGrants } from "../src/mcp/oauth-api.js";
import {
  advanceOwnedUserGrantDemand,
  postCutoffGrantDemandStatement,
} from "../src/mcp/oauth-receipts.js";
import { syncStoreMarkers } from "../src/mcp/oauth-store.js";
import {
  maintenanceBudget,
  withMaintenanceBudget,
} from "../src/services/maintenance-budget.js";
import { direct, TEST_BROKER_KEY, uniq } from "./auth-helpers.js";
import { cachePlan, fakeBilling } from "./billing-helpers.js";
import { MCP_URL, MEMORY_URL } from "./mcp-helpers.js";

const INSTALL = "igatewayt001";
const G: Env = direct({
  HOSTED: "1",
  INSTALL_ID: INSTALL,
  BROKER_SIGNING_KEY: TEST_BROKER_KEY,
  AUTH_BROKER_URL: "https://auth.h.test",
  GOOGLE_CLIENT_SECRET: "",
  AUTH_DOMAIN_JOIN: "invite",
  AUTH_DOMAINS: "a.com",
});

type GwProps = {
  v: number;
  grantId: string;
  userId: string;
  workspaceId: string;
  email: string;
  issuedAt: number;
  method: "google" | "email";
  sub: string | null;
  hd: string | null;
};

const billing = fakeBilling(INSTALL);

// The plan billing last answered (a business tier), as on a live hosted install.
beforeAll(() => cachePlan(billing.s.row, Date.now(), G));

/** A user who has signed in here (so a member), created long enough ago. */
async function member(
  o: {
    email?: string;
    role?: string;
    status?: string;
    statusChangedAt?: number | null;
    invitedAt?: number | null;
    lastSeenAt?: number | null;
    googleSub?: string;
    createdAt?: number;
    restricted?: boolean;
  } = {},
) {
  const id = newId();
  const email = o.email ?? uniq("gw", "a.com");
  await env.DB.prepare(
    `insert into users (id, email, name, role, created_at, status, status_changed_at,
       invited_at, last_seen_at, restricted_manual) values (?,?,?,?,?,?,?,?,?,?)`,
  )
    .bind(
      id,
      email,
      "gw",
      o.role ?? "member",
      o.createdAt ?? 1_000,
      o.status ?? "active",
      o.statusChangedAt ?? null,
      o.invitedAt ?? null,
      o.lastSeenAt === undefined ? 5_000 : o.lastSeenAt,
      o.restricted ? 1 : 0,
    )
    .run();
  if (o.googleSub)
    await env.DB.prepare(
      "insert into identities (provider, subject, tenant, user_id, created_at) values ('google', ?, 'a.com', ?, 1)",
    )
      .bind(o.googleSub, id)
      .run();
  return { id, email };
}

const propsFor = (email: string, over: Partial<GwProps> = {}): GwProps => ({
  v: 1,
  grantId: `g_${crypto.randomUUID().slice(0, 12)}`,
  userId: "oagw_u_abcdefgh12345",
  workspaceId: `hosted:${INSTALL}`,
  email,
  issuedAt: 10_000,
  method: "email",
  sub: null,
  hd: null,
  ...over,
});

const rpc = (
  body: Record<string, unknown>,
  headers: Record<string, string> = {},
  url = MCP_URL,
) =>
  new Request(url, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      ...headers,
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, ...body }),
  });

async function call(
  reqIn: Request | { clone: () => Request },

  props: Record<string, unknown> | undefined,
  e: Env = G,
): Promise<{ status: number; text: string; json: () => unknown }> {
  const req = "clone" in reqIn ? reqIn.clone() : reqIn;
  const ctx = createExecutionContext();
  if (props) Object.defineProperty(ctx, "props", { value: props });
  const res = await worker.fetch(req as never, e as never, ctx as never);
  const text = await res.text();
  await waitOnExecutionContext(ctx);
  return {
    status: res.status,
    text,
    json: () => {
      // An SSE answer carries the JSON on a data: line.
      const line = text.split("\n").find((l) => l.startsWith("data:"));
      return JSON.parse(line ? line.slice(5) : text);
    },
  };
}

const withBilling = (
  gw: GwProps | Record<string, unknown>,
  extra: Record<string, unknown> = {},
) => ({
  mcpGateway: gw,
  BILLING: billing.gate,
  ...extra,
});

// A fresh Request each time: a body is read once.
const toolsList = { clone: () => rpc({ method: "tools/list" }) };
const reasonOf = (r: { text: string }) => {
  try {
    return JSON.parse(r.text) as { error?: string; reason?: string };
  } catch {
    // An SSE answer: the call was served, not refused.
    return {} as { error?: string; reason?: string };
  }
};

describe("gateway entry: the ok path", () => {
  it("serves tools/list and a write, audits the gateway grant, never sets last_seen_at", async () => {
    const u = await member({ lastSeenAt: 5_000 });
    const p = propsFor(u.email);
    const list = await call(toolsList, withBilling(p));
    expect(list.status).toBe(200);
    const names = (
      list.json() as { result: { tools: { name: string }[] } }
    ).result.tools.map((t) => t.name);
    expect(names).toContain("publish_artifact");
    const pub = await call(
      rpc({
        method: "tools/call",
        params: {
          name: "publish_artifact",
          arguments: {
            title: "Via gateway",
            format: "markdown",
            content: "# hi",
          },
        },
      }),
      withBilling(p),
    );
    expect(pub.status).toBe(200);
    const id = (
      await env.DB.prepare(
        "select id from artifacts where owner_id = ? and title = 'Via gateway'",
      )
        .bind(u.id)
        .first<{ id: string }>()
    )?.id;
    expect(id).toBeTruthy();
    const vis = await call(
      rpc({
        method: "tools/call",
        params: {
          name: "set_visibility",
          arguments: { id, visibility: "team" },
        },
      }),
      withBilling(p),
    );
    expect(vis.status).toBe(200);
    const row = await env.DB.prepare(
      `select actor_cred_kind kind, actor_cred_id id from audit_events
        where actor_cred_id = ? limit 1`,
    )
      .bind(p.grantId)
      .first<{ kind: string; id: string }>();
    expect(row).toEqual({ kind: "gateway_grant", id: p.grantId });
    // The grant is bound, and a gateway call never counts as a login.
    const g = await env.DB.prepare(
      "select user_id u from gateway_grants where grant_id = ?",
    )
      .bind(p.grantId)
      .first<{ u: string }>();
    expect(g?.u).toBe(u.id);
    const seen = await env.DB.prepare(
      "select last_seen_at s from users where id = ?",
    )
      .bind(u.id)
      .first<{ s: number }>();
    expect(seen?.s).toBe(5_000);
  });

  it("matches the address case-insensitively", async () => {
    const u = await member({
      email: `mixed-${crypto.randomUUID().slice(0, 6)}@a.com`,
    });
    const r = await call(
      toolsList,
      withBilling(propsFor(u.email.toLowerCase())),
    );
    expect(r.status).toBe(200);
  });
});

describe("gateway entry: refusals before admission", () => {
  it("503 gateway_gates_missing without the billing gate", async () => {
    const u = await member();
    const r = await call(toolsList, { mcpGateway: propsFor(u.email) });
    expect(r.status).toBe(503);
    expect(reasonOf(r)).toEqual({ error: "gateway_gates_missing" });
  });

  it("400 with an Authorization header and props", async () => {
    const u = await member();
    const r = await call(
      rpc({ method: "tools/list" }, { authorization: "Bearer nope" }),
      withBilling(propsFor(u.email)),
    );
    expect(r.status).toBe(400);
    expect(reasonOf(r)).toEqual({ error: "ambiguous_credentials" });
  });

  it("bad_props with a LOGIN prop next to the gateway props", async () => {
    const u = await member();
    const r = await call(
      toolsList,
      withBilling(propsFor(u.email), {
        LOGIN: { fetch: async () => new Response("x") },
      }),
    );
    expect(r.status).toBe(401);
    expect(reasonOf(r)).toEqual({
      error: "gateway_identity_refused",
      reason: "bad_props",
    });
  });

  it.each<[string, (p: GwProps) => Record<string, unknown>]>([
    ["an extra key", (p) => ({ ...p, extra: 1 })],
    ["a wrong version", (p) => ({ ...p, v: 2 })],
    ["a bad grant id", (p) => ({ ...p, grantId: "has space" })],
    ["a bad user id", (p) => ({ ...p, userId: "u_short" })],
    [
      "a workspace of another install",
      (p) => ({ ...p, workspaceId: "hosted:iotherinst01" }),
    ],
    ["an unnormalized email", (p) => ({ ...p, email: p.email.toUpperCase() })],
    ["a zero issuedAt", (p) => ({ ...p, issuedAt: 0 })],
    ["a sub with the email method", (p) => ({ ...p, sub: "123" })],
    [
      "a google call with no sub",
      (p) => ({ ...p, method: "google", sub: null }),
    ],
    ["an hd with the email method", (p) => ({ ...p, hd: "a.com" })],
    ["a non-object", () => "nope" as unknown as Record<string, unknown>],
  ])("bad_props for %s", async (_n, mut) => {
    const u = await member();
    const r = await call(toolsList, withBilling(mut(propsFor(u.email))));
    expect(r.status).toBe(401);
    expect(reasonOf(r).reason).toBe("bad_props");
  });

  it("not_member for an address with no row", async () => {
    const r = await call(
      toolsList,
      withBilling(propsFor(uniq("nobody", "a.com"))),
    );
    expect(reasonOf(r)).toEqual({
      error: "gateway_identity_refused",
      reason: "not_member",
    });
  });
});

describe("gateway entry: this install's own rules, every call", () => {
  const reason = async (
    u: { email: string },
    over: Partial<GwProps> = {},
    e: Env = G,
  ) =>
    reasonOf(await call(toolsList, withBilling(propsFor(u.email, over)), e))
      .reason;

  it("stale_grant when the grant is not newer than the row (a reused address)", async () => {
    const u = await member({ createdAt: 20_000 });
    expect(await reason(u, { issuedAt: 20_000 })).toBe("stale_grant");
    expect(await reason(u, { issuedAt: 20_001 })).toBeUndefined();
  });

  it("stale_grant when it is not newer than the last status change", async () => {
    const u = await member({ statusChangedAt: 30_000 });
    expect(await reason(u, { issuedAt: 30_000 })).toBe("stale_grant");
    expect(await reason(u, { issuedAt: 30_001 })).toBeUndefined();
  });

  it("stale_grant when the grant is already bound to another person", async () => {
    const a = await member();
    const b = await member();
    const grantId = `g_${crypto.randomUUID().slice(0, 12)}`;
    expect(await reason(a, { grantId })).toBeUndefined();
    expect(await reason(b, { grantId })).toBe("stale_grant");
  });

  it("revoked after revokeAllGrants", async () => {
    const u = await member();
    const grantId = `g_${crypto.randomUUID().slice(0, 12)}`;
    expect(await reason(u, { grantId })).toBeUndefined();
    await revokeAllGrants(G, u.id);
    expect(await reason(u, { grantId })).toBe("revoked");
  });

  it("revoked for a grant this install has never seen, issued before the revocation", async () => {
    const u = await member();
    const before = Date.now() - 1_000;
    await revokeAllGrants(G, u.id);
    // Never called here: no gateway_grants row existed to update.
    expect(await reason(u, { issuedAt: before })).toBe("revoked");
    // A grant minted after the revocation is fine.
    expect(await reason(u, { issuedAt: Date.now() + 5_000 })).toBeUndefined();
  });

  it("stale_grant for a member erased and re-invited at the same address", async () => {
    const email = uniq("gw", "a.com");
    const old = await member({ email });
    await env.DB.prepare("delete from users where id = ?").bind(old.id).run();
    // The same address comes back as a new person, created later.
    await member({ email, createdAt: 50_000 });
    expect(await reason({ email }, { issuedAt: 40_000 })).toBe("stale_grant");
    expect(await reason({ email }, { issuedAt: 50_001 })).toBeUndefined();
  });

  it("policy:outsider_off for an outside guest row (email code rule, outside sharing off)", async () => {
    const u = await member({
      email: uniq("gw", "outside.test"),
      role: "guest",
    });
    expect(await reason(u)).toBe("policy:outsider_off");
  });

  it("cannot_connect for a restricted member", async () => {
    // Admitted by the code rule, but a capped caller never connects agents.
    const u = await member({ restricted: true });
    expect(await reason(u)).toBe("cannot_connect");
  });

  it("a suspended or removed person is not a member here", async () => {
    const s = await member({ status: "suspended", statusChangedAt: 2_000 });
    expect(await reason(s)).toBe("not_member");
    const r = await member({ status: "removed", statusChangedAt: 2_000 });
    expect(await reason(r)).toBe("not_member");
  });

  it("policy:tenant for a Google hd outside the verified domains", async () => {
    const u = await member({ googleSub: "sub-t" });
    expect(
      await reason(u, { method: "google", sub: "sub-t", hd: "other.com" }),
    ).toBe("policy:tenant");
  });

  it("google admits a linked subject and refuses another person's subject", async () => {
    const a = await member({ googleSub: "sub-a" });
    const b = await member();
    expect(
      await reason(a, { method: "google", sub: "sub-a", hd: "a.com" }),
    ).toBeUndefined();
    expect(
      await reason(b, { method: "google", sub: "sub-a", hd: "a.com" }),
    ).toBe("policy:identity_conflict");
  });

  it("policy:identity_conflict when the row is already linked to a different subject", async () => {
    const a = await member({ googleSub: "sub-linked" });
    expect(
      await reason(a, { method: "google", sub: "sub-new", hd: "a.com" }),
    ).toBe("policy:identity_conflict");
  });

  it("an unlinked row needs strong evidence, and a call never links it", async () => {
    const strong = await member();
    expect(
      await reason(strong, { method: "google", sub: "sub-s", hd: "a.com" }),
    ).toBeUndefined();
    // No verified domains: no tenant rule, so weak evidence (no hd) is what refuses.
    const weak = await member({ email: uniq("weak", "corp.example") });
    expect(
      await reason(weak, { method: "google", sub: "sub-w", hd: null }, {
        ...G,
        AUTH_DOMAINS: "",
      } as Env),
    ).toBe("policy:needs_code");
    const linked = await env.DB.prepare(
      "select count(*) n from identities where subject in ('sub-s','sub-w')",
    ).first<{ n: number }>();
    expect(linked?.n).toBe(0);
  });

  it("policy:invite_expired for a never-signed-in invite past its window", async () => {
    const u = await member({
      lastSeenAt: null,
      invitedAt: Date.now() - 60 * 86_400_000,
    });
    expect(await reason(u)).toBe("policy:invite_expired");
  });

  it("policy:method_not_offered when the method is off", async () => {
    const u = await member();
    expect(await reason(u, {}, { ...G, EMAIL: undefined } as Env)).toBe(
      "policy:method_not_offered",
    );
    expect(
      await reason(u, { method: "google", sub: "s", hd: "a.com" }, {
        ...G,
        AUTH_BROKER_URL: undefined,
      } as Env),
    ).toBe("policy:method_not_offered");
  });
});

describe("gateway entry: where the props apply", () => {
  it("is not taken on /memory/mcp", async () => {
    const u = await member();
    const r = await call(
      rpc({ method: "tools/list" }, {}, MEMORY_URL),
      withBilling(propsFor(u.email)),
    );
    expect(JSON.stringify(reasonOf(r))).not.toContain(
      "gateway_identity_refused",
    );
    expect([401, 404]).toContain(r.status);
  });

  it("falls through when HOSTED is unset", async () => {
    const u = await member();
    const r = await call(toolsList, withBilling(propsFor(u.email)), {
      ...G,
      HOSTED: undefined,
    } as Env);
    expect(r.status).toBe(401);
    expect(r.text).not.toContain("gateway_identity_refused");
  });

  it("revokeAllGrants leaves other people's grants alone", async () => {
    const a = await member();
    const b = await member();
    const ga = `g_${crypto.randomUUID().slice(0, 12)}`;
    const gb = `g_${crypto.randomUUID().slice(0, 12)}`;
    await call(toolsList, withBilling(propsFor(a.email, { grantId: ga })));
    await call(toolsList, withBilling(propsFor(b.email, { grantId: gb })));
    await revokeAllGrants(G, a.id);
    const rows = await env.DB.prepare(
      "select grant_id g, revoked_at r from gateway_grants where grant_id in (?, ?)",
    )
      .bind(ga, gb)
      .all<{ g: string; r: number | null }>();
    expect(
      Object.fromEntries(rows.results.map((x) => [x.g, x.r !== null])),
    ).toEqual({ [ga]: true, [gb]: false });
  });
});

describe("gateway entry: tools/list parity with a token call", () => {
  // Tools that reach the platform's LoginGate. The gateway never passes LOGIN,
  // so these fail closed through it: share_artifact still saves a share but
  // sends no outside email while the hosted opt-out list is on (services/shares.ts).
  const LOGIN_DEPENDENT_TOOLS = ["share_artifact"];

  // The PAT call stands in for the dispatch path: the OAuth path and a PAT
  // build the same server (createServer) from the same user and gates, and an
  // OAuth grant needs the full authorize flow to mint here.
  it("lists the same tools as a PAT call under the same gates", async () => {
    const u = await member();
    const pat = await createPat(env, u.id, "parity");
    const viaPat = await call(
      rpc({ method: "tools/list" }, { authorization: `Bearer ${pat.token}` }),
      { BILLING: billing.gate },
    );
    const viaGw = await call(toolsList, withBilling(propsFor(u.email)));
    expect(viaPat.status).toBe(200);
    expect(viaGw.status).toBe(200);
    const names = (r: typeof viaPat) =>
      (r.json() as { result: { tools: { name: string }[] } }).result.tools
        .map((t) => t.name)
        .sort();
    expect(names(viaGw)).toEqual(names(viaPat));
    for (const t of LOGIN_DEPENDENT_TOOLS) expect(names(viaGw)).toContain(t);
  });
});

it("a delayed nullable historical cutoff preserves known and unseen grants minted after restoration", async () => {
  const u = await member();
  const t0 = Date.now() + 1000;
  vi.useFakeTimers({ toFake: ["Date"] });
  try {
    vi.setSystemTime(t0 - 100);
    const old = propsFor(u.email, { issuedAt: t0 - 100 });
    expect((await call(toolsList, withBilling(old))).status).toBe(200);
    vi.setSystemTime(t0);
    // A supported historical inactive tuple, not a public guest PATCH.
    await G.DB.batch([
      G.DB.prepare(
        "update users set role='guest',status_changed_at=null,session_epoch=session_epoch+1 where id=?",
      ).bind(u.id),
      postCutoffGrantDemandStatement(G, {
        userId: u.id,
        purpose: "role-guest",
      }),
    ]);
    const demand = await G.DB.prepare(
      "select key,value from settings where key like 'oauth:cutoff-demand:%' and json_extract(value,'$.cutoff.id')=?",
    )
      .bind(u.id)
      .first<{ key: string; value: string }>();
    if (!demand) throw new Error("missing real nullable capture");
    expect(JSON.parse(demand.value).cutoff.changed).toBeNull();
    const witness = demand.key.replace(
      "oauth:cutoff-demand:",
      "oauth:gateway-cutoff:",
    );
    expect(
      await G.DB.prepare("select value from settings where key=?")
        .bind(witness)
        .first<string>("value"),
    ).toBe(String(t0));
    vi.setSystemTime(t0 + 1000);
    await G.DB.prepare(
      "update users set role='member',session_epoch=session_epoch+1 where id=?",
    )
      .bind(u.id)
      .run();
    const known = propsFor(u.email, { issuedAt: t0 + 1000 });
    const unseen = propsFor(u.email, { issuedAt: t0 + 1000 });
    expect((await call(toolsList, withBilling(known))).status).toBe(200);
    expect(reasonOf(await call(toolsList, withBilling(old))).reason).toBe(
      "revoked",
    );
    vi.setSystemTime(t0 + 2000);
    await syncStoreMarkers(G, { fresh: true });
    const budget = maintenanceBudget(G.DB, 35);
    const step = await withMaintenanceBudget(budget, () =>
      advanceOwnedUserGrantDemand(G, { demandKey: demand.key }),
    );
    expect(step).toMatchObject({
      admitted: true,
      value: { outcome: "closed", operationFailed: false },
    });
    expect(budget.census.statements).toBeLessThanOrEqual(35);
    expect(budget.census.rejected).toBe(0);
    expect(budget.held).toBe(0);
    expect(
      await G.DB.prepare("select value from settings where key=?")
        .bind("gateway_revoked:" + u.id)
        .first<string>("value"),
    ).toBe(String(t0));
    expect(
      await G.DB.prepare(
        "select revoked_at from gateway_grants where grant_id=?",
      )
        .bind(old.grantId)
        .first<number>("revoked_at"),
    ).toBe(t0);
    expect(
      await G.DB.prepare(
        "select revoked_at from gateway_grants where grant_id=?",
      )
        .bind(known.grantId)
        .first<number | null>("revoked_at"),
    ).toBeNull();
    expect((await call(toolsList, withBilling(known))).status).toBe(200);
    expect((await call(toolsList, withBilling(unseen))).status).toBe(200);
    expect(
      reasonOf(
        await call(
          toolsList,
          withBilling(propsFor(u.email, { issuedAt: t0 - 1 })),
        ),
      ).reason,
    ).toBe("revoked");
  } finally {
    vi.useRealTimers();
  }
});

it("keeps an origin-unproven legacy nullable demand unresolved instead of inventing a gateway cutoff", async () => {
  const u = await member();
  const now = Date.now();
  const cutoff = {
    id: u.id,
    epoch: 1,
    status: "active",
    changed: null,
    role: "guest",
    erased: null,
    guestLapsed: 0,
  };
  const value = JSON.stringify({ v: 1, purpose: "role-guest", cutoff });
  const hex = (s: string) =>
    [...new TextEncoder().encode(s)]
      .map((b) => b.toString(16).padStart(2, "0"))
      .join("")
      .toUpperCase();
  const key = "oauth:cutoff-demand:" + hex(u.id) + ":" + hex(value);
  // Seed the exact older supported format without a per-demand origin witness.
  await G.DB.batch([
    G.DB.prepare("insert into settings(key,value) values (?,?)").bind(
      key,
      value,
    ),
    G.DB.prepare("insert into settings(key,value) values (?,?)").bind(
      "gateway_revoked:" + u.id,
      String(now - 1000),
    ),
    G.DB.prepare("update users set session_epoch=2 where id=?").bind(u.id),
  ]);
  await syncStoreMarkers(G, { fresh: true });
  const budget = maintenanceBudget(G.DB, 35);
  const result = await withMaintenanceBudget(budget, () =>
    advanceOwnedUserGrantDemand(G, { demandKey: key }),
  );
  expect(result).toMatchObject({
    admitted: true,
    value: { outcome: "unknown", complete: false, operationFailed: false },
  });
  expect(
    await G.DB.prepare("select value from settings where key=?")
      .bind(key)
      .first<string>("value"),
  ).toBe(value);
  expect(
    await G.DB.prepare("select value from settings where key=?")
      .bind("gateway_revoked:" + u.id)
      .first<string>("value"),
  ).toBe(String(now - 1000));
  expect(
    await G.DB.prepare("select value from settings where key=?")
      .bind("oauth:control:user:" + u.id)
      .first<string>("value"),
  ).toBeNull();
  expect(
    (await call(toolsList, withBilling(propsFor(u.email, { issuedAt: now }))))
      .status,
  ).toBe(200);
  expect(budget.census.statements).toBeLessThanOrEqual(35);
  expect(budget.census.rejected).toBe(0);
  expect(budget.held).toBe(0);
});
