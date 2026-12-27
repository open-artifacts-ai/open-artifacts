// open-artifacts-cloud#849 Slice 3: /mcp as reached through the MCP gateway.
// The gateway passes a verified identity as ctx.props.mcpGateway; this install
// runs its own rules on EVERY call (the platform's index is only a pointer).
import {
  createExecutionContext,
  waitOnExecutionContext,
} from "cloudflare:test";
import { env } from "cloudflare:workers";
import { publicFromPkcs8, verifyRequest } from "@oa/auth-core";
import {
  NOTES_PATH,
  parseSharing,
  type ShareNote,
} from "@oa/auth-core/sharing";
import {
  OPTOUT_CHECK_PATH,
  OPTOUT_MINT_PATH,
  OptoutBodySchema,
} from "@oa/provisioning-contract/optouts";
import { newId } from "@oa/shared";
import { beforeAll, describe, expect, it } from "vitest";
import {
  loginGate,
  loginPropPresent,
  optoutGate,
  withBrokerProps,
} from "../src/auth/broker-transport.js";
import { createPat } from "../src/auth/pat.js";
import type { Env } from "../src/env.js";
import { ApiError } from "../src/http/errors.js";
import worker from "../src/index.js";
import { revokeAllGrants } from "../src/mcp/oauth-api.js";
import { optoutHash } from "../src/services/hosted-optout.js";
import { loginEditable } from "../src/services/login.js";
import { changeLoginDomains } from "../src/services/login-change.js";
import { memberIndexReady } from "../src/services/member-index.js";
import { OUTSIDE_SHARING_KEY } from "../src/services/outside.js";
import { noteReferralStep } from "../src/services/referral-qualify.js";
import { getUser } from "../src/services/users.js";
import { direct, mailer, TEST_BROKER_KEY, uniq } from "./auth-helpers.js";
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
  // share_artifact reaches the platform's narrow OPTOUT gate (ctx.props.OPTOUT)
  // when present on gateway calls, and fails closed without OPTOUT/LOGIN (saving
  // the share row while sending no outside email while OPTOUT_PLATFORM=on).
  const OPTOUT_DEPENDENT_TOOLS = ["share_artifact"];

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
    for (const t of OPTOUT_DEPENDENT_TOOLS) expect(names(viaGw)).toContain(t);
  });
});

describe("gateway entry: share_artifact with narrow OPTOUT and SHARING gates (cloud #869)", () => {
  const OPTOUT_PAGE = "https://signup.example.test/unsubscribe";
  const OPTOUT_TOKEN = `${"U".repeat(31)}.${"m".repeat(43)}`;

  async function withOutsideSharingOn<T>(f: () => Promise<T>): Promise<T> {
    const prev = await env.DB.prepare(
      "select value from settings where key = ?",
    )
      .bind(OUTSIDE_SHARING_KEY)
      .first<{ value: string }>();
    await env.DB.prepare(
      "insert into settings (key, value) values (?1, 'true') on conflict (key) do update set value = 'true'",
    )
      .bind(OUTSIDE_SHARING_KEY)
      .run();
    try {
      return await f();
    } finally {
      if (prev) {
        await env.DB.prepare("update settings set value = ?1 where key = ?2")
          .bind(prev.value, OUTSIDE_SHARING_KEY)
          .run();
      } else {
        await env.DB.prepare("delete from settings where key = ?1")
          .bind(OUTSIDE_SHARING_KEY)
          .run();
      }
    }
  }

  async function publishViaGateway(
    gw: GwProps,
    e: Env,
    url = MCP_URL,
    extraProps: Record<string, unknown> = {},
  ): Promise<string> {
    const res = await call(
      rpc(
        {
          method: "tools/call",
          params: {
            name: "publish_artifact",
            arguments: {
              title: "Gateway Share Doc",
              format: "markdown",
              content: "# shared via gateway",
            },
          },
        },
        {},
        url,
      ),
      withBilling(gw, extraProps),
      e,
    );
    expect(res.status).toBe(200);
    const out = res.json() as {
      result?: { structuredContent?: { id?: string }; isError?: boolean };
    };
    expect(out.result?.isError).not.toBe(true);
    const id = out.result?.structuredContent?.id;
    expect(id).toBeTruthy();
    return id as string;
  }

  function fakeOptoutGate(optedOut: boolean) {
    const seen: {
      path: string;
      text: string;
      body: unknown;
      kid: string;
      sig: string;
    }[] = [];
    const gate = {
      async fetch(req: Request): Promise<Response> {
        const path = new URL(req.url).pathname;
        const text = await req.text();
        const body = JSON.parse(text);
        seen.push({
          path,
          text,
          body,
          kid: req.headers.get("x-oa-kid") ?? "",
          sig: req.headers.get("x-oa-sig") ?? "",
        });
        if (path === OPTOUT_CHECK_PATH) return Response.json({ optedOut });
        if (path === OPTOUT_MINT_PATH)
          return Response.json({ token: OPTOUT_TOKEN });
        return Response.json(
          { error: "not_found" },
          { status: 404, headers: { "x-oa-gate": "1" } },
        );
      },
    };
    return { gate, seen };
  }

  it("checks/mints via narrow OPTOUT prop (no LOGIN) and sends outside share email when not opted out", async () => {
    await withOutsideSharingOn(async () => {
      const m = mailer();
      const e: Env = {
        ...G,
        ...m.env,
        OPTOUT_PLATFORM: "on",
        OPTOUT_HASH_KEY: "gw-optout-hash-key",
        OPTOUT_UNSUBSCRIBE_URL: OPTOUT_PAGE,
      };
      const u = await member();
      const gw = propsFor(u.email);
      const optout = fakeOptoutGate(false);
      const id = await publishViaGateway(gw, e, MCP_URL, {
        OPTOUT: optout.gate,
      });
      const to = uniq("out-ok", "gmail.com");

      const res = await call(
        rpc({
          method: "tools/call",
          params: {
            name: "share_artifact",
            arguments: { id, email: to, role: "viewer" },
          },
        }),
        withBilling(gw, { OPTOUT: optout.gate }),
        e,
      );
      expect(res.status).toBe(200);
      const sc = (
        res.json() as {
          result?: {
            isError?: boolean;
            structuredContent?: { emailed: boolean; email: string };
          };
        }
      ).result;
      expect(sc?.isError).not.toBe(true);
      expect(sc?.structuredContent).toMatchObject({
        email: to,
        emailed: true,
      });
      expect(optout.seen.map((s) => s.path)).toEqual([
        OPTOUT_CHECK_PATH,
        OPTOUT_MINT_PATH,
      ]);
      const h1 = await optoutHash(e, to);
      const pub = await publicFromPkcs8(TEST_BROKER_KEY);
      for (const s of optout.seen) {
        expect(OptoutBodySchema.parse(s.body)).toMatchObject({ h1 });
        expect(s.text).not.toContain(to);
        expect(await verifyRequest(pub, s.path, s.kid, s.text, s.sig)).toBe(
          true,
        );
      }
      const mail = m.sent.find((x) => x.to === to);
      expect(mail).toBeDefined();
      expect(mail?.headers?.["List-Unsubscribe"]).toBe(
        `<${OPTOUT_PAGE}?t=${OPTOUT_TOKEN}>`,
      );
      const row = await env.DB.prepare(
        "select email from shares where artifact_id = ? and email = ?",
      )
        .bind(id, to)
        .first<{ email: string }>();
      expect(row?.email).toBe(to);
    });
  });

  it("suppresses outside share email via narrow OPTOUT prop when opted out (no mint, share row saved)", async () => {
    await withOutsideSharingOn(async () => {
      const m = mailer();
      const e: Env = {
        ...G,
        ...m.env,
        OPTOUT_PLATFORM: "on",
        OPTOUT_HASH_KEY: "gw-optout-hash-key",
        OPTOUT_UNSUBSCRIBE_URL: OPTOUT_PAGE,
      };
      const u = await member();
      const gw = propsFor(u.email);
      const optout = fakeOptoutGate(true);
      const id = await publishViaGateway(gw, e, MCP_URL, {
        OPTOUT: optout.gate,
      });
      const to = uniq("out-sup", "gmail.com");

      const res = await call(
        rpc({
          method: "tools/call",
          params: {
            name: "share_artifact",
            arguments: { id, email: to, role: "viewer" },
          },
        }),
        withBilling(gw, { OPTOUT: optout.gate }),
        e,
      );
      expect(res.status).toBe(200);
      const sc = (
        res.json() as {
          result?: {
            isError?: boolean;
            structuredContent?: {
              emailed: boolean;
              notEmailed?: string;
              email: string;
            };
          };
        }
      ).result;
      expect(sc?.isError).not.toBe(true);
      expect(sc?.structuredContent).toMatchObject({
        email: to,
        emailed: false,
        notEmailed: "skipped",
      });
      expect(optout.seen.map((s) => s.path)).toEqual([OPTOUT_CHECK_PATH]);
      expect(m.sent.some((x) => x.to === to)).toBe(false);
      const row = await env.DB.prepare(
        "select email from shares where artifact_id = ? and email = ?",
      )
        .bind(id, to)
        .first<{ email: string }>();
      expect(row?.email).toBe(to);
    });
  });

  it("fails closed without OPTOUT and without LOGIN (emailed: false, notEmailed: skipped, share row saved)", async () => {
    await withOutsideSharingOn(async () => {
      const m = mailer();
      const e: Env = {
        ...G,
        ...m.env,
        OPTOUT_PLATFORM: "on",
        OPTOUT_HASH_KEY: "gw-optout-hash-key",
        OPTOUT_UNSUBSCRIBE_URL: OPTOUT_PAGE,
      };
      const u = await member();
      const gw = propsFor(u.email);
      const id = await publishViaGateway(gw, e);
      const to = uniq("out-nogate", "gmail.com");

      const res = await call(
        rpc({
          method: "tools/call",
          params: {
            name: "share_artifact",
            arguments: { id, email: to, role: "viewer" },
          },
        }),
        withBilling(gw),
        e,
      );
      expect(res.status).toBe(200);
      const sc = (
        res.json() as {
          result?: {
            isError?: boolean;
            structuredContent?: {
              emailed: boolean;
              notEmailed?: string;
              email: string;
            };
          };
        }
      ).result;
      expect(sc?.isError).not.toBe(true);
      expect(sc?.structuredContent).toMatchObject({
        email: to,
        emailed: false,
        notEmailed: "skipped",
      });
      expect(m.sent.some((x) => x.to === to)).toBe(false);
      const row = await env.DB.prepare(
        "select email from shares where artifact_id = ? and email = ?",
      )
        .bind(id, to)
        .first<{ email: string }>();
      expect(row?.email).toBe(to);
    });
  });

  it("OPTOUT prop NEVER grants loginGate, loginEditable, changeLoginDomains, member-index, or referral-qualify", async () => {
    const owner = await member({ role: "owner" });
    const ownerRow = await getUser(G, owner.id);
    if (!ownerRow) throw new Error("missing owner");
    const optout = fakeOptoutGate(false);
    const e: Env = {
      ...G,
      MEMBER_HASH_KEY: "gw-member-hash-key",
    };

    // Even if LOGIN_EDITABLE were somehow passed without LOGIN, OPTOUT never satisfies loginGate().
    await withBrokerProps(
      {
        props: {
          mcpGateway: propsFor(owner.email),
          BILLING: billing.gate,
          OPTOUT: optout.gate,
          LOGIN_EDITABLE: true,
        },
      },
      async () => {
        expect(optoutGate()).toBe(optout.gate);
        expect(loginGate()).toBeNull();
        expect(loginPropPresent()).toBe(false);
        expect(loginEditable(e)).toBe(false);
        expect(memberIndexReady(e)).toBe(false);
        await expect(
          changeLoginDomains(e, ownerRow, "a.com", {
            domains: ["a.com"],
            autoJoin: false,
          }),
        ).rejects.toSatisfy(
          (err: unknown) =>
            err instanceof ApiError && err.code === "apply_pending",
        );
        const pending: Promise<unknown>[] = [];
        noteReferralStep(e, owner.id, "published_artifact", {
          waitUntil: (p) => void pending.push(p),
        });
        await Promise.allSettled(pending);
      },
    );
    expect(optout.seen).toEqual([]);

    // Passing LOGIN alongside OPTOUT on gateway is still refused with 401 bad_props.
    const bad = await call(
      toolsList,
      withBilling(propsFor(owner.email), {
        OPTOUT: optout.gate,
        LOGIN: { fetch: async () => new Response("x") },
      }),
    );
    expect(bad.status).toBe(401);
    expect(reasonOf(bad)).toEqual({
      error: "gateway_identity_refused",
      reason: "bad_props",
    });
  });

  it("SHARING prop parity: cross-instance share enqueues and delivers over gateway without LOGIN, and degrades safely when absent", async () => {
    await withOutsideSharingOn(async () => {
      const m = mailer();
      const xshareEnv: Env = {
        ...G,
        ...m.env,
        APP_HOST: "team.example.com",
        CONTENT_HOST: "content.example.com",
        ENVIRONMENT: "production",
        FLAG_OVERRIDES: "sharing.cross_instance=true",
      };
      const gwUrl = "https://team.example.com/mcp";
      const u = await member();
      const gw = propsFor(u.email);

      // 1. With SHARING present (and LOGIN absent): enqueues xshare_out & delivers signed ShareNote.
      const delivered: { path: string; note: ShareNote }[] = [];
      const sharingGateStub = {
        async fetch(req: Request): Promise<Response> {
          const path = new URL(req.url).pathname;
          const parsed = parseSharing(await req.text());
          if (parsed?.type === "ShareNote") {
            delivered.push({ path, note: parsed });
            return new Response(null, { status: 202 });
          }
          return new Response("unexpected", { status: 400 });
        },
      };
      const idWith = await publishViaGateway(gw, xshareEnv, gwUrl, {
        SHARING: sharingGateStub,
      });
      const toWith = uniq("xshare-on", "other.example.net");
      const resWith = await call(
        rpc(
          {
            method: "tools/call",
            params: {
              name: "share_artifact",
              arguments: { id: idWith, email: toWith, role: "commenter" },
            },
          },
          {},
          gwUrl,
        ),
        withBilling(gw, { SHARING: sharingGateStub }),
        xshareEnv,
      );
      expect(resWith.status).toBe(200);
      expect(
        (resWith.json() as { result?: { isError?: boolean } }).result?.isError,
      ).not.toBe(true);
      const outRow = await env.DB.prepare(
        "select artifact, recipient, event from xshare_out where artifact = ? and recipient = ?",
      )
        .bind(idWith, toWith)
        .first<{ artifact: string; recipient: string; event: string }>();
      expect(outRow).toEqual({
        artifact: idWith,
        recipient: toWith,
        event: "grant",
      });
      expect(delivered).toHaveLength(1);
      expect(delivered[0]?.path).toBe(NOTES_PATH);
      expect(delivered[0]?.note).toMatchObject({
        type: "ShareNote",
        iss: "https://team.example.com",
        aud: toWith,
        artifact: idWith,
        sender: u.email,
        event: "grant",
        role: "commenter",
      });

      // 2. Without SHARING (and LOGIN absent): safely degrades with zero errors and no xshare_out row.
      const idWithout = await publishViaGateway(gw, xshareEnv, gwUrl);
      const toWithout = uniq("xshare-off", "other.example.net");
      const resWithout = await call(
        rpc(
          {
            method: "tools/call",
            params: {
              name: "share_artifact",
              arguments: { id: idWithout, email: toWithout, role: "viewer" },
            },
          },
          {},
          gwUrl,
        ),
        withBilling(gw),
        xshareEnv,
      );
      expect(resWithout.status).toBe(200);
      expect(
        (resWithout.json() as { result?: { isError?: boolean } }).result
          ?.isError,
      ).not.toBe(true);
      expect(
        await env.DB.prepare(
          "select 1 from xshare_out where artifact = ? and recipient = ?",
        )
          .bind(idWithout, toWithout)
          .first(),
      ).toBeNull();
      expect(
        await env.DB.prepare(
          "select email from shares where artifact_id = ? and email = ?",
        )
          .bind(idWithout, toWithout)
          .first<{ email: string }>(),
      ).toEqual({ email: toWithout });
    });
  });

  it("regression: inspect_instance_config (section: sharing) works over gateway and propose_instance_change stays fail-closed", async () => {
    const owner = await member({ role: "owner" });
    const gw = propsFor(owner.email);
    const optout = fakeOptoutGate(false);
    const cfgEnv: Env = {
      ...G,
      FLAG_OVERRIDES: "mcp.instance_config=true,asks.system=true",
    };

    // inspect_instance_config(section: "sharing") works over gateway with OPTOUT (no LOGIN).
    const inspectRes = await call(
      rpc({
        method: "tools/call",
        params: {
          name: "inspect_instance_config",
          arguments: { section: "sharing" },
        },
      }),
      withBilling(gw, { OPTOUT: optout.gate }),
      cfgEnv,
    );
    expect(inspectRes.status).toBe(200);
    const inspectOut = (
      inspectRes.json() as {
        result?: {
          isError?: boolean;
          structuredContent?: {
            section: string;
            data: Record<string, unknown>;
            patchableKeys: string[];
          };
        };
      }
    ).result;
    expect(inspectOut?.isError).not.toBe(true);
    expect(inspectOut?.structuredContent).toMatchObject({
      section: "sharing",
      data: {
        allowedDomains: ["a.com"],
        autoJoin: false,
      },
    });
    expect(inspectOut?.structuredContent?.patchableKeys).toContain(
      "outsideSharing",
    );

    // propose_instance_change for login domains NEVER applies directly over gateway (requires passkey confirmation + browser LOGIN/LOGIN_EDITABLE).
    const proposeRes = await call(
      rpc({
        method: "tools/call",
        params: {
          name: "propose_instance_change",
          arguments: {
            section: "sharing",
            operation: "sharing.update_login_domains",
            patch: { allowedDomains: ["a.com", "b.com"] },
            reason: "Gateway regression check",
            requestId: `req_gw_${newId()}`,
          },
        },
      }),
      withBilling(gw, { OPTOUT: optout.gate }),
      cfgEnv,
    );
    expect(proposeRes.status).toBe(200);
    const proposeOut = (
      proposeRes.json() as {
        result?: {
          isError?: boolean;
          structuredContent?: {
            status: string;
            confirm?: string;
          };
        };
      }
    ).result;
    expect(proposeOut?.isError).not.toBe(true);
    expect(proposeOut?.structuredContent).toMatchObject({
      status: "confirmation_required",
      confirm: "passkey",
    });
    // OPTOUT gate was never called for login domain changes.
    expect(optout.seen).toEqual([]);
    // Applying the login domain change under gateway props still fails closed (apply_pending).
    const ownerRow = await getUser(cfgEnv, owner.id);
    if (!ownerRow) throw new Error("missing owner");
    await withBrokerProps(
      { props: withBilling(gw, { OPTOUT: optout.gate }) },
      async () => {
        await expect(
          changeLoginDomains(cfgEnv, ownerRow, "a.com", {
            domains: ["a.com"],
            autoJoin: false,
          }),
        ).rejects.toSatisfy(
          (err: unknown) =>
            err instanceof ApiError && err.code === "apply_pending",
        );
      },
    );
    expect(optout.seen).toEqual([]);
  });
});
