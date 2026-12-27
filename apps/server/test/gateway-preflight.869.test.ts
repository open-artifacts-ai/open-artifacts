// open-artifacts-cloud#869: read-only admission preflight for the MCP gateway
// workspace picker (POST /_gateway/admit-check). Reuses the install's own
// admission and canConnect rules under trusted ctx.props.mcpGateway without
// writing gateway_grants, identities, users.last_seen_at, settings, or audit.
import {
  createExecutionContext,
  waitOnExecutionContext,
} from "cloudflare:test";
import { env } from "cloudflare:workers";
import { newId } from "@oa/shared";
import { beforeAll, describe, expect, it } from "vitest";
import type { Env } from "../src/env.js";
import worker from "../src/index.js";
import { GATEWAY_ADMIT_CHECK_PATH } from "../src/mcp/gateway-entry.js";
import { revokeAllGrants } from "../src/mcp/oauth-api.js";
import { OUTSIDE_SHARING_KEY } from "../src/services/outside.js";
import { direct, TEST_BROKER_KEY, uniq } from "./auth-helpers.js";
import { cachePlan, fakeBilling } from "./billing-helpers.js";
import { APP, MCP_URL } from "./mcp-helpers.js";

const INSTALL = "ipreflight01";
const PREFLIGHT_URL = `${APP}${GATEWAY_ADMIT_CHECK_PATH}`;

const G: Env = direct({
  HOSTED: "1",
  INSTALL_ID: INSTALL,
  BROKER_SIGNING_KEY: TEST_BROKER_KEY,
  AUTH_BROKER_URL: "https://auth.h.test",
  GOOGLE_CLIENT_SECRET: "",
  AUTH_DOMAIN_JOIN: "invite",
  AUTH_DOMAINS: "a.com",
});

type PreflightProps = {
  v: number;
  mode: "preflight";
  workspaceId: string;
  email: string;
  issuedAt?: number;
  method: "google" | "email";
  sub: string | null;
  hd: string | null;
};

const billing = fakeBilling(INSTALL);

beforeAll(() => cachePlan(billing.s.row, Date.now(), G));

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
  const email = o.email ?? uniq("pf", "a.com");
  await env.DB.prepare(
    `insert into users (id, email, name, role, created_at, status, status_changed_at,
       invited_at, last_seen_at, restricted_manual) values (?,?,?,?,?,?,?,?,?,?)`,
  )
    .bind(
      id,
      email,
      "pf",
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

const preflightProps = (
  email: string,
  over: Partial<PreflightProps> = {},
): PreflightProps => ({
  v: 1,
  mode: "preflight",
  workspaceId: `hosted:${INSTALL}`,
  email,
  method: "email",
  sub: null,
  hd: null,
  ...over,
});

const withBilling = (
  gw: PreflightProps | Record<string, unknown>,
  extra: Record<string, unknown> = {},
) => ({
  mcpGateway: gw,
  BILLING: billing.gate,
  ...extra,
});

async function call(
  req: Request,
  props: Record<string, unknown> | undefined,
  e: Env = G,
): Promise<{
  status: number;
  headers: Headers;
  text: string;
  json: () => unknown;
}> {
  const ctx = createExecutionContext();
  if (props) Object.defineProperty(ctx, "props", { value: props });
  const res = await worker.fetch(req as never, e as never, ctx as never);
  const text = await res.text();
  await waitOnExecutionContext(ctx);
  return {
    status: res.status,
    headers: res.headers,
    text,
    json: () => JSON.parse(text),
  };
}

const postPreflight = (headers: Record<string, string> = {}) =>
  new Request(PREFLIGHT_URL, { method: "POST", headers });

async function tableCounts() {
  const [grants, identities, audit, users] = await Promise.all([
    env.DB.prepare("select count(*) n from gateway_grants").first<{
      n: number;
    }>(),
    env.DB.prepare("select count(*) n from identities").first<{ n: number }>(),
    env.DB.prepare("select count(*) n from audit_events").first<{
      n: number;
    }>(),
    env.DB.prepare("select count(*) n from users").first<{ n: number }>(),
  ]);
  return {
    grants: grants?.n ?? 0,
    identities: identities?.n ?? 0,
    audit: audit?.n ?? 0,
    users: users?.n ?? 0,
  };
}

describe("gateway preflight: boundary and public invisibility", () => {
  it("404s public POST, GET, and HEAD requests to /_gateway/* with no-store and 0 D1 writes (hosted, self-hosted, ASSETS, and unbackfilled OAUTH_STORE=d1)", async () => {
    const fakeAssets = {
      fetch: async () =>
        new Response("<html>spa</html>", {
          status: 200,
          headers: { "content-type": "text/html" },
        }),
    };
    const hostedWithAssets = { ...G, ASSETS: fakeAssets } as unknown as Env;
    const selfHosted = { ...G, HOSTED: undefined } as unknown as Env;
    const selfHostedWithAssets = {
      ...G,
      HOSTED: undefined,
      ASSETS: fakeAssets,
    } as unknown as Env;
    const hostedUnbackfilledD1 = {
      ...G,
      OAUTH_STORE: "d1",
      ASSETS: fakeAssets,
    } as unknown as Env;
    const selfHostedUnbackfilledD1 = {
      ...G,
      HOSTED: undefined,
      OAUTH_STORE: "d1",
      ASSETS: fakeAssets,
    } as unknown as Env;

    const settingsCount = async () =>
      (
        await env.DB.prepare("select count(*) n from settings").first<{
          n: number;
        }>()
      )?.n ?? 0;

    const beforeCounts = await tableCounts();
    const beforeSettings = await settingsCount();

    const envs = [
      G,
      hostedWithAssets,
      selfHosted,
      selfHostedWithAssets,
      hostedUnbackfilledD1,
      selfHostedUnbackfilledD1,
    ];
    const urls = [PREFLIGHT_URL, `${APP}/_gateway/other`, `${APP}/_gateway`];
    const methods = ["POST", "GET", "HEAD"] as const;

    for (const e of envs) {
      for (const url of urls) {
        for (const method of methods) {
          const r = await call(new Request(url, { method }), undefined, e);
          expect(r.status, `${method} ${url}`).toBe(404);
          expect(r.headers.get("cache-control"), `${method} ${url}`).toBe(
            "no-store",
          );
          if (method === "HEAD") {
            expect(r.text).toBe("");
          } else {
            expect(r.json()).toEqual({
              error: { code: "not_found", message: "Not found" },
            });
          }
        }
      }
    }

    expect(await tableCounts()).toEqual(beforeCounts);
    expect(await settingsCount()).toBe(beforeSettings);
  });

  it("404s self-hosted installs with no-store even when ctx.props.mcpGateway is present", async () => {
    const u = await member();
    const r = await call(
      postPreflight(),
      withBilling(preflightProps(u.email)),
      {
        ...G,
        HOSTED: undefined,
      } as Env,
    );
    expect(r.status).toBe(404);
    expect(r.headers.get("cache-control")).toBe("no-store");
    expect(r.json()).toEqual({
      error: { code: "not_found", message: "Not found" },
    });
  });

  it("404s non-POST methods with no-store even with trusted ctx.props.mcpGateway", async () => {
    const u = await member();
    const get = await call(
      new Request(PREFLIGHT_URL, { method: "GET" }),
      withBilling(preflightProps(u.email)),
    );
    expect(get.status).toBe(404);
    expect(get.headers.get("cache-control")).toBe("no-store");
    expect(get.json()).toEqual({
      error: { code: "not_found", message: "Not found" },
    });
    const head = await call(
      new Request(PREFLIGHT_URL, { method: "HEAD" }),
      withBilling(preflightProps(u.email)),
    );
    expect(head.status).toBe(404);
    expect(head.headers.get("cache-control")).toBe("no-store");
    expect(head.text).toBe("");
  });

  it("rejects preflight props on /mcp so they cannot be used for MCP calls", async () => {
    const u = await member();
    const r = await call(
      new Request(MCP_URL, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
      }),
      withBilling(preflightProps(u.email)),
    );
    expect(r.status).toBe(401);
    expect(r.json()).toEqual({
      error: "gateway_identity_refused",
      reason: "bad_props",
    });
  });

  it("rejects live MCP props (grantId/userId, no mode) on /_gateway/admit-check", async () => {
    const u = await member();
    const r = await call(
      postPreflight(),
      withBilling({
        v: 1,
        grantId: "g_livegrant1234",
        userId: "oagw_u_abcdefgh12345",
        workspaceId: `hosted:${INSTALL}`,
        email: u.email,
        issuedAt: 10_000,
        method: "email",
        sub: null,
        hd: null,
      }),
    );
    expect(r.status).toBe(401);
    expect(r.json()).toEqual({
      error: "gateway_identity_refused",
      reason: "bad_props",
    });
  });

  it("503 gateway_gates_missing without BILLING gate", async () => {
    const u = await member();
    const r = await call(postPreflight(), {
      mcpGateway: preflightProps(u.email),
    });
    expect(r.status).toBe(503);
    expect(r.json()).toEqual({ error: "gateway_gates_missing" });
  });

  it("400 ambiguous_credentials with Authorization header", async () => {
    const u = await member();
    const r = await call(
      postPreflight({ authorization: "Bearer nope" }),
      withBilling(preflightProps(u.email)),
    );
    expect(r.status).toBe(400);
    expect(r.json()).toEqual({ error: "ambiguous_credentials" });
  });

  it("401 bad_props with a LOGIN prop next to mcpGateway", async () => {
    const u = await member();
    const r = await call(
      postPreflight(),
      withBilling(preflightProps(u.email), {
        LOGIN: { fetch: async () => new Response("x") },
      }),
    );
    expect(r.status).toBe(401);
    expect(r.json()).toEqual({
      error: "gateway_identity_refused",
      reason: "bad_props",
    });
  });

  it.each<[string, (p: PreflightProps) => Record<string, unknown>]>([
    ["extra key", (p) => ({ ...p, extra: 1 })],
    ["wrong version", (p) => ({ ...p, v: 2 })],
    ["wrong mode", (p) => ({ ...p, mode: "live" })],
    [
      "workspace of another install",
      (p) => ({ ...p, workspaceId: "hosted:iotherinst01" }),
    ],
    ["unnormalized email", (p) => ({ ...p, email: p.email.toUpperCase() })],
    ["zero issuedAt", (p) => ({ ...p, issuedAt: 0 })],
    ["sub with email method", (p) => ({ ...p, sub: "123" })],
    ["google with null sub", (p) => ({ ...p, method: "google", sub: null })],
    ["hd with email method", (p) => ({ ...p, hd: "a.com" })],
    ["non-object", () => "nope" as unknown as Record<string, unknown>],
  ])("401 bad_props for %s", async (_name, mut) => {
    const u = await member();
    const r = await call(
      postPreflight(),
      withBilling(mut(preflightProps(u.email))),
    );
    expect(r.status).toBe(401);
    expect(r.json()).toEqual({
      error: "gateway_identity_refused",
      reason: "bad_props",
    });
  });
});

describe("gateway preflight: eligible members (strictly read-only)", () => {
  it("admits eligible email-code member with zero DB writes", async () => {
    const u = await member({ lastSeenAt: 5_000 });
    const before = await tableCounts();
    const r = await call(
      postPreflight(),
      withBilling(preflightProps(u.email, { issuedAt: 10_000 })),
    );
    expect(r.status).toBe(200);
    expect(r.headers.get("cache-control")).toBe("no-store");
    expect(r.json()).toEqual({ ok: true });

    const after = await tableCounts();
    expect(after).toEqual(before);
    const seen = await env.DB.prepare(
      "select last_seen_at s from users where id = ?",
    )
      .bind(u.id)
      .first<{ s: number }>();
    expect(seen?.s).toBe(5_000);
  });

  it("admits eligible Google member (linked and unlinked-strong) without linking or writing", async () => {
    const linked = await member({
      googleSub: "pf-sub-linked",
      lastSeenAt: 7_000,
    });
    const unlinked = await member({ lastSeenAt: null, invitedAt: Date.now() });
    const before = await tableCounts();

    const r1 = await call(
      postPreflight(),
      withBilling(
        preflightProps(linked.email, {
          method: "google",
          sub: "pf-sub-linked",
          hd: "a.com",
        }),
      ),
    );
    expect(r1.status).toBe(200);
    expect(r1.json()).toEqual({ ok: true });

    const r2 = await call(
      postPreflight(),
      withBilling(
        preflightProps(unlinked.email, {
          method: "google",
          sub: "pf-sub-new-strong",
          hd: "a.com",
        }),
      ),
    );
    expect(r2.status).toBe(200);
    expect(r2.json()).toEqual({ ok: true });

    const after = await tableCounts();
    expect(after).toEqual(before);
    const unlinkedSeen = await env.DB.prepare(
      "select last_seen_at s from users where id = ?",
    )
      .bind(unlinked.id)
      .first<{ s: number | null }>();
    expect(unlinkedSeen?.s).toBeNull();
  });

  it("matches email case-insensitively", async () => {
    const u = await member({
      email: `Mixed-${crypto.randomUUID().slice(0, 6)}@a.com`,
    });
    const r = await call(
      postPreflight(),
      withBilling(preflightProps(u.email.toLowerCase())),
    );
    expect(r.status).toBe(200);
    expect(r.json()).toEqual({ ok: true });
  });

  it("still returns ok: true after a prior revokeAllGrants (new consent mints a fresh grant)", async () => {
    const u = await member();
    await revokeAllGrants(G, u.id);
    const r = await call(
      postPreflight(),
      withBilling(preflightProps(u.email, { issuedAt: Date.now() - 10_000 })),
    );
    expect(r.status).toBe(200);
    expect(r.json()).toEqual({ ok: true });
  });
});

describe("gateway preflight: structured refusals", () => {
  const check = async (
    email: string,
    over: Partial<PreflightProps> = {},
    e: Env = G,
  ) => {
    const r = await call(
      postPreflight(),
      withBilling(preflightProps(email, over)),
      e,
    );
    expect(r.status).toBe(200);
    expect(r.headers.get("cache-control")).toBe("no-store");
    return r.json() as { ok: boolean; reason?: string };
  };

  it("not_member for unknown address, suspended user, and removed user", async () => {
    expect(await check(uniq("nobody", "a.com"))).toEqual({
      ok: false,
      reason: "not_member",
    });
    const s = await member({ status: "suspended", statusChangedAt: 2_000 });
    expect(await check(s.email)).toEqual({ ok: false, reason: "not_member" });
    const r = await member({ status: "removed", statusChangedAt: 2_000 });
    expect(await check(r.email)).toEqual({ ok: false, reason: "not_member" });
  });

  it("policy:tenant for Google hd outside verified AUTH_DOMAINS", async () => {
    const u = await member({ googleSub: "pf-sub-t" });
    expect(
      await check(u.email, {
        method: "google",
        sub: "pf-sub-t",
        hd: "other.com",
      }),
    ).toEqual({ ok: false, reason: "policy:tenant" });
  });

  it("policy:identity_conflict when sub belongs to another user or row has a different sub", async () => {
    const a = await member({ googleSub: "pf-sub-a" });
    const b = await member();
    expect(
      await check(b.email, {
        method: "google",
        sub: "pf-sub-a",
        hd: "a.com",
      }),
    ).toEqual({ ok: false, reason: "policy:identity_conflict" });
    expect(
      await check(a.email, {
        method: "google",
        sub: "pf-sub-other",
        hd: "a.com",
      }),
    ).toEqual({ ok: false, reason: "policy:identity_conflict" });
  });

  it("policy:needs_code for weak Google evidence on an unlinked row", async () => {
    const weak = await member({ email: uniq("pfweak", "corp.example") });
    expect(
      await check(
        weak.email,
        { method: "google", sub: "pf-sub-weak", hd: null },
        { ...G, AUTH_DOMAINS: "" } as Env,
      ),
    ).toEqual({ ok: false, reason: "policy:needs_code" });
  });

  it("policy:method_not_offered when email or google is disabled on the install", async () => {
    const u = await member();
    expect(await check(u.email, {}, { ...G, EMAIL: undefined } as Env)).toEqual(
      { ok: false, reason: "policy:method_not_offered" },
    );
    expect(
      await check(u.email, { method: "google", sub: "pf-s", hd: "a.com" }, {
        ...G,
        AUTH_BROKER_URL: undefined,
      } as Env),
    ).toEqual({ ok: false, reason: "policy:method_not_offered" });
  });

  it("policy:invite_expired for a never-signed-in invite past its TTL", async () => {
    const u = await member({
      lastSeenAt: null,
      invitedAt: Date.now() - 60 * 86_400_000,
    });
    expect(await check(u.email)).toEqual({
      ok: false,
      reason: "policy:invite_expired",
    });
  });

  it("policy:outsider_off for an outside share-made guest without writing outside_sharing or audit", async () => {
    await env.DB.prepare("delete from settings where key = ?")
      .bind(OUTSIDE_SHARING_KEY)
      .run();
    const u = await member({
      email: uniq("pfguest", "outside.test"),
      role: "guest",
    });
    const before = await tableCounts();
    expect(await check(u.email)).toEqual({
      ok: false,
      reason: "policy:outsider_off",
    });
    const stored = await env.DB.prepare(
      "select value from settings where key = ?",
    )
      .bind(OUTSIDE_SHARING_KEY)
      .first<{ value: string }>();
    expect(stored).toBeNull();
    expect(await tableCounts()).toEqual(before);
  });

  it("cannot_connect for restricted member, Google guest, and billing-suspended member", async () => {
    const restricted = await member({ restricted: true });
    expect(await check(restricted.email)).toEqual({
      ok: false,
      reason: "cannot_connect",
    });

    const guest = await member({ role: "guest" });
    expect(
      await check(guest.email, {
        method: "google",
        sub: "pf-guest-sub",
        hd: "a.com",
      }),
    ).toEqual({ ok: false, reason: "cannot_connect" });

    // Billing-suspended workspace: non-billing-contact member cannot connect.
    const suspendedMember = await member();
    const suspendedRow = {
      ...billing.s.row,
      status: "suspended" as const,
      version: billing.s.row.version + 1,
    };
    await cachePlan(suspendedRow, Date.now(), G);
    try {
      expect(await check(suspendedMember.email)).toEqual({
        ok: false,
        reason: "cannot_connect",
      });
    } finally {
      await cachePlan(
        { ...billing.s.row, version: suspendedRow.version + 1 },
        Date.now(),
        G,
      );
    }
  });

  it("returns ok: false, reason: unavailable without leaking internal DB errors", async () => {
    const brokenDb = {
      prepare: () => {
        throw new Error("SQLITE_SECRET_TABLE_CORRUPT: internal detail");
      },
    };
    const r = await call(
      postPreflight(),
      withBilling(preflightProps(uniq("dberr", "a.com"))),
      { ...G, DB: brokenDb } as unknown as Env,
    );
    expect(r.status).toBe(200);
    expect(r.json()).toEqual({ ok: false, reason: "unavailable" });
    expect(r.text).not.toContain("SQLITE_SECRET");
    expect(r.text).not.toContain("internal detail");
  });
});
