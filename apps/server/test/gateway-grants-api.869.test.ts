// open-artifacts-cloud#869 (Item 1 / PR 1a): per-user listing & revocation of
// gateway_grants via /api/v1/oauth-clients + additive clientName propagation.
import {
  createExecutionContext,
  waitOnExecutionContext,
} from "cloudflare:test";
import { env } from "cloudflare:workers";
import { BUS_CAPS } from "@oa/bus-protocol";
import {
  type BusRoles,
  MCP_PATH,
  newId,
  type OAuthClient,
  OAuthClientSchema,
  R,
} from "@oa/shared";
import { beforeAll, describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import { sessionCookieName, signSession } from "../src/auth/session.js";
import type { Env } from "../src/env.js";
import worker from "../src/index.js";
import { ownGrantClient } from "../src/mcp/oauth.js";
import {
  gatewayCutoffKey,
  gatewayGrantListBounds,
  listActiveGatewayGrants,
  revokeAllGrants,
} from "../src/mcp/oauth-api.js";
import { direct, TEST_BROKER_KEY, uniq } from "./auth-helpers.js";
import { cachePlan, fakeBilling } from "./billing-helpers.js";
import { daemon, machine, ns, waitFor } from "./bus/helpers.js";
import { MCP_URL, oauthToken } from "./mcp-helpers.js";

const app = createApp();
const INSTALL = "igateway869a";
const HOSTED_ENV: Env = direct({
  HOSTED: "1",
  INSTALL_ID: INSTALL,
  BROKER_SIGNING_KEY: TEST_BROKER_KEY,
  AUTH_BROKER_URL: "https://auth.h.test",
  GOOGLE_CLIENT_SECRET: "",
  AUTH_DOMAIN_JOIN: "invite",
  AUTH_DOMAINS: "a.com",
});
const SELF_HOSTED_ENV: Env = direct({
  HOSTED: undefined,
  INSTALL_ID: "selfhosted-869",
});

const billing = fakeBilling(INSTALL);
beforeAll(() => cachePlan(billing.s.row, Date.now(), HOSTED_ENV));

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
  clientName?: string;
};

async function seedMember(
  o: {
    email?: string;
    role?: string;
    restricted?: boolean;
    createdAt?: number;
  } = {},
) {
  const id = newId();
  const email = o.email ?? uniq("gw869", "a.com");
  await env.DB.prepare(
    `insert into users (id, email, name, role, created_at, status, last_seen_at, restricted_manual)
     values (?, ?, ?, ?, ?, 'active', 5000, ?)`,
  )
    .bind(
      id,
      email,
      "gw869",
      o.role ?? "member",
      o.createdAt ?? 1_000,
      o.restricted ? 1 : 0,
    )
    .run();
  return { id, email };
}

async function cookieFor(
  e: Env,
  userId: string,
  opts: { provider?: "access" | "code" | "google"; cap?: "revoke_only" } = {},
): Promise<string> {
  const row = await env.DB.prepare(
    "select session_epoch e from users where id = ?",
  )
    .bind(userId)
    .first<{ e: number }>();
  const token = await signSession(e, userId, Date.now(), {
    provider: opts.provider ?? "access",
    epoch: row?.e ?? 0,
    ...(opts.cap ? { cap: opts.cap } : {}),
  });
  return `${sessionCookieName(e)}=${token}`;
}

async function callApi(
  e: Env,
  path: string,
  cookie: string,
  opts: {
    method?: string;
    body?: unknown;
    props?: Record<string, unknown>;
  } = {},
): Promise<Response> {
  const headers: Record<string, string> = {
    cookie,
    "x-oa-request": "1",
    origin: `https://${e.APP_HOST}`,
  };
  let body: string | undefined;
  if (opts.body !== undefined) {
    headers["content-type"] = "application/json";
    body = JSON.stringify(opts.body);
  }
  const req = new Request(`https://${e.APP_HOST}${path}`, {
    method: opts.method ?? "GET",
    headers,
    body,
  });
  const ctx = createExecutionContext();
  if (opts.props) Object.defineProperty(ctx, "props", { value: opts.props });
  else if (e.HOSTED === "1") {
    Object.defineProperty(ctx, "props", {
      value: { BILLING: billing.gate },
    });
  }
  const res = await app.fetch(req, e, ctx);
  await waitOnExecutionContext(ctx);
  return res;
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

const rpc = (body: Record<string, unknown>) =>
  new Request(MCP_URL, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, ...body }),
  });

async function callGatewayMcp(
  gw: Record<string, unknown>,
  body: Record<string, unknown> = { method: "tools/list" },
  e: Env = HOSTED_ENV,
): Promise<{ status: number; text: string; json: () => unknown }> {
  const ctx = createExecutionContext();
  Object.defineProperty(ctx, "props", {
    value: { mcpGateway: gw, BILLING: billing.gate },
  });
  const res = await worker.fetch(rpc(body) as never, e as never, ctx as never);
  const text = await res.text();
  await waitOnExecutionContext(ctx);
  return {
    status: res.status,
    text,
    json: () => {
      const line = text.split("\n").find((l) => l.startsWith("data:"));
      return JSON.parse(line ? line.slice(5) : text);
    },
  };
}

async function seedGatewayRow(o: {
  grantId: string;
  userId: string;
  firstSeenAt: number;
  lastSeenAt?: number;
  revokedAt?: number | null;
  clientName?: string | null;
}) {
  await env.DB.prepare(
    `insert into gateway_grants (grant_id, user_id, first_seen_at, last_seen_at, revoked_at, client_name)
     values (?, ?, ?, ?, ?, ?)`,
  )
    .bind(
      o.grantId,
      o.userId,
      o.firstSeenAt,
      o.lastSeenAt ?? o.firstSeenAt,
      o.revokedAt ?? null,
      o.clientName ?? null,
    )
    .run();
}

describe.each([
  ["self-hosted", SELF_HOSTED_ENV],
  ["HOSTED=1", HOSTED_ENV],
])("gateway_grants API (%s)", (_mode, modeEnv) => {
  it("lists active gateway_grants alongside KV OAuth grants with fallback and populated clientName", async () => {
    const email = uniq("gw-list", "a.com");
    const { member } = await oauthToken(email, "Direct OAuth Client");
    const cookie = await cookieFor(modeEnv, member.userId);
    const namedId = `gw_named_${newId().slice(0, 8)}`;
    const fallbackId = `gw_anon_${newId().slice(0, 8)}`;
    const revokedId = `gw_rev_${newId().slice(0, 8)}`;

    await seedGatewayRow({
      grantId: namedId,
      userId: member.userId,
      firstSeenAt: 1_700_000_000_000,
      lastSeenAt: 1_700_000_060_000,
      clientName: "Claude Desktop\u202e",
    });
    await seedGatewayRow({
      grantId: fallbackId,
      userId: member.userId,
      firstSeenAt: 1_700_000_010_000,
      lastSeenAt: 1_700_000_020_000,
      clientName: null,
    });
    await seedGatewayRow({
      grantId: revokedId,
      userId: member.userId,
      firstSeenAt: 1_700_000_030_000,
      lastSeenAt: 1_700_000_030_000,
      revokedAt: 1_700_000_040_000,
      clientName: "Already Revoked",
    });

    const res = await callApi(modeEnv, R.oauthClients, cookie);
    expect(res.status).toBe(200);
    const list = ((await res.json()) as OAuthClient[]).map((c) =>
      OAuthClientSchema.parse(c),
    );
    const byId = new Map(list.map((c) => [c.grantId, c]));

    expect(byId.has(revokedId)).toBe(false);
    expect(byId.get(namedId)).toEqual({
      grantId: namedId,
      clientName: "Claude Desktop",
      createdAt: new Date(1_700_000_000_000).toISOString(),
      lastUsedAt: new Date(1_700_000_060_000).toISOString(),
      versionsPublished: 0,
      resource: MCP_PATH,
      source: "gateway",
    });
    expect(byId.get(fallbackId)).toEqual({
      grantId: fallbackId,
      clientName: "MCP gateway",
      createdAt: new Date(1_700_000_010_000).toISOString(),
      lastUsedAt: new Date(1_700_000_020_000).toISOString(),
      versionsPublished: 0,
      resource: MCP_PATH,
      source: "gateway",
    });

    const kv = list.find((c) => c.clientName === "Direct OAuth Client");
    expect(kv).toBeDefined();
    expect(kv?.source).toBeUndefined();
  });

  it("excludes rows cut by gateway_revoked:<userId> even if revoked_at IS NULL, and keeps newer rows", async () => {
    const u = await seedMember();
    const cookie = await cookieFor(modeEnv, u.id);
    const cutId = `gw_cut_${newId().slice(0, 8)}`;
    const exactId = `gw_eq_${newId().slice(0, 8)}`;
    const newerId = `gw_new_${newId().slice(0, 8)}`;
    const cutoff = 1_700_100_000_000;

    await env.DB.prepare(
      "insert or replace into settings (key, value) values (?, ?)",
    )
      .bind(gatewayCutoffKey(u.id), String(cutoff))
      .run();
    await seedGatewayRow({
      grantId: cutId,
      userId: u.id,
      firstSeenAt: cutoff - 1_000,
      clientName: "Before Cutoff",
    });
    await seedGatewayRow({
      grantId: exactId,
      userId: u.id,
      firstSeenAt: cutoff,
      clientName: "At Cutoff",
    });
    await seedGatewayRow({
      grantId: newerId,
      userId: u.id,
      firstSeenAt: cutoff + 1,
      clientName: "After Cutoff",
    });

    const list = (await (
      await callApi(modeEnv, R.oauthClients, cookie)
    ).json()) as OAuthClient[];
    expect(list.map((c) => c.grantId)).toEqual([newerId]);

    // Deleting a cut row returns 404 and does not audit.
    const delCut = await callApi(modeEnv, R.oauthClient(cutId), cookie, {
      method: "DELETE",
    });
    expect(delCut.status).toBe(404);
    const cutAudit = await env.DB.prepare(
      "select count(*) n from audit_events where action = 'agent.revoke' and target_id = ?",
    )
      .bind(cutId)
      .first<{ n: number }>();
    expect(cutAudit?.n).toBe(0);
  });

  it("DELETE revokes only the single gateway_grants row, audits agent.revoke, and never writes gateway_revoked:<userId>", async () => {
    const u = await seedMember();
    const cookie = await cookieFor(modeEnv, u.id);
    const g1 = `gw_del1_${newId().slice(0, 8)}`;
    const g2 = `gw_del2_${newId().slice(0, 8)}`;
    await seedGatewayRow({
      grantId: g1,
      userId: u.id,
      firstSeenAt: 1_700_200_000_000,
      clientName: "Cursor",
    });
    await seedGatewayRow({
      grantId: g2,
      userId: u.id,
      firstSeenAt: 1_700_200_010_000,
      clientName: "Claude Code",
    });

    const del = await callApi(modeEnv, R.oauthClient(g1), cookie, {
      method: "DELETE",
    });
    expect(del.status).toBe(204);

    // Repeating DELETE returns 404 and does not emit a second audit row.
    const delAgain = await callApi(modeEnv, R.oauthClient(g1), cookie, {
      method: "DELETE",
    });
    expect(delAgain.status).toBe(404);

    // Sibling grant stays active; cutoff setting is untouched.
    const list = (await (
      await callApi(modeEnv, R.oauthClients, cookie)
    ).json()) as OAuthClient[];
    expect(list.map((c) => c.grantId)).toEqual([g2]);

    const cutoff = await env.DB.prepare(
      "select value from settings where key = ?",
    )
      .bind(gatewayCutoffKey(u.id))
      .first<{ value: string }>();
    expect(cutoff).toBeNull();

    const audits = await env.DB.prepare(
      "select actor_id, target_type, target_id, detail from audit_events where action = 'agent.revoke' and target_id = ?",
    )
      .bind(g1)
      .all<{
        actor_id: string;
        target_type: string;
        target_id: string;
        detail: string;
      }>();
    expect(audits.results).toHaveLength(1);
    expect(audits.results[0]).toMatchObject({
      actor_id: u.id,
      target_type: "agent_grant",
      target_id: g1,
    });
    expect(JSON.parse(audits.results[0]?.detail ?? "{}")).toEqual({
      clientName: "Cursor",
      source: "gateway",
    });
  });

  it("allows a capped (!canConnect) user to list and revoke their own gateway_grants, while refusing PATCH", async () => {
    const u = await seedMember({ restricted: true });
    const cappedCookie = await cookieFor(modeEnv, u.id, {
      provider: "code",
      cap: "revoke_only",
    });
    const gid = `gw_cap_${newId().slice(0, 8)}`;
    await seedGatewayRow({
      grantId: gid,
      userId: u.id,
      firstSeenAt: 1_700_300_000_000,
      clientName: "Capped Client",
    });

    const listRes = await callApi(modeEnv, R.oauthClients, cappedCookie);
    expect(listRes.status).toBe(200);
    const list = (await listRes.json()) as OAuthClient[];
    expect(list.map((c) => c.grantId)).toEqual([gid]);

    const patchRes = await callApi(modeEnv, R.oauthClient(gid), cappedCookie, {
      method: "PATCH",
      body: { label: "Nope" },
    });
    expect(patchRes.status).toBe(404);

    const delRes = await callApi(modeEnv, R.oauthClient(gid), cappedCookie, {
      method: "DELETE",
    });
    expect(delRes.status).toBe(204);

    const after = (await (
      await callApi(modeEnv, R.oauthClients, cappedCookie)
    ).json()) as OAuthClient[];
    expect(after).toEqual([]);
  });

  it("enforces cross-user isolation: user B cannot list, patch, or delete user A's gateway_grants", async () => {
    const a = await seedMember();
    const b = await seedMember();
    const cookieA = await cookieFor(modeEnv, a.id);
    const cookieB = await cookieFor(modeEnv, b.id);
    const gid = `gw_iso_${newId().slice(0, 8)}`;
    await seedGatewayRow({
      grantId: gid,
      userId: a.id,
      firstSeenAt: 1_700_400_000_000,
      clientName: "Alice Gateway",
    });

    const listB = (await (
      await callApi(modeEnv, R.oauthClients, cookieB)
    ).json()) as OAuthClient[];
    expect(listB).toEqual([]);

    const patchB = await callApi(modeEnv, R.oauthClient(gid), cookieB, {
      method: "PATCH",
      body: { label: "hijack", githubReads: true },
    });
    expect(patchB.status).toBe(404);

    const delB = await callApi(modeEnv, R.oauthClient(gid), cookieB, {
      method: "DELETE",
    });
    expect(delB.status).toBe(404);

    // ownGrantClient also returns null for both cross-user and gateway grants.
    expect(await ownGrantClient(modeEnv, b.id, gid)).toBeNull();
    expect(await ownGrantClient(modeEnv, a.id, gid)).toBeNull();

    // Alice's grant is untouched.
    const listA = (await (
      await callApi(modeEnv, R.oauthClients, cookieA)
    ).json()) as OAuthClient[];
    expect(listA.map((c) => c.grantId)).toEqual([gid]);
  });

  it("PATCH on an own gateway_grants row fails closed (400) and never writes agent_grants or github_reads", async () => {
    const u = await seedMember();
    const cookie = await cookieFor(modeEnv, u.id);
    const gid = `gw_patch_${newId().slice(0, 8)}`;
    await seedGatewayRow({
      grantId: gid,
      userId: u.id,
      firstSeenAt: 1_700_500_000_000,
      clientName: "Codex",
    });

    const patchLabel = await callApi(modeEnv, R.oauthClient(gid), cookie, {
      method: "PATCH",
      body: { label: "Work" },
    });
    expect(patchLabel.status).toBe(400);

    const patchGh = await callApi(modeEnv, R.oauthClient(gid), cookie, {
      method: "PATCH",
      body: { githubReads: true },
    });
    expect(patchGh.status).toBe(400);

    const usageRow = await env.DB.prepare(
      "select grant_id from agent_grants where grant_id = ?",
    )
      .bind(gid)
      .first();
    expect(usageRow).toBeNull();

    // After revocation, PATCH returns 404.
    expect(
      (await callApi(modeEnv, R.oauthClient(gid), cookie, { method: "DELETE" }))
        .status,
    ).toBe(204);
    expect(
      (
        await callApi(modeEnv, R.oauthClient(gid), cookie, {
          method: "PATCH",
          body: { label: "After revoke" },
        })
      ).status,
    ).toBe(404);
  });

  it("pruneGrantUsage stays scoped to KV OAuth grant IDs when gateway_grants are present", async () => {
    const email = uniq("gw-prune", "a.com");
    const { member } = await oauthToken(email, "Live OAuth");
    const cookie = await cookieFor(modeEnv, member.userId);
    const initial = (await (
      await callApi(modeEnv, R.oauthClients, cookie)
    ).json()) as OAuthClient[];
    const kvGrantId = initial[0]?.grantId ?? "";
    expect(kvGrantId).toBeTruthy();

    // Label the live OAuth grant (creates an agent_grants row) and add a stale orphan row.
    const labeled = await callApi(modeEnv, R.oauthClient(kvGrantId), cookie, {
      method: "PATCH",
      body: { label: "Keep Me" },
    });
    expect(labeled.status).toBe(200);
    const orphanId = `orphan_${newId().slice(0, 8)}`;
    await env.DB.prepare(
      "insert into agent_grants (grant_id, user_id, label, artifacts_connected) values (?, ?, 'Old', 0)",
    )
      .bind(orphanId, member.userId)
      .run();

    // Add a live gateway grant.
    const gwId = `gw_prn_${newId().slice(0, 8)}`;
    await seedGatewayRow({
      grantId: gwId,
      userId: member.userId,
      firstSeenAt: 1_700_600_000_000,
      clientName: "Gateway Peer",
    });

    // Listing triggers waitUntil(pruneGrantUsage(env, user.id, kvIds)).
    const listed = (await (
      await callApi(modeEnv, R.oauthClients, cookie)
    ).json()) as OAuthClient[];
    expect(listed.map((c) => c.grantId).sort()).toEqual(
      [kvGrantId, gwId].sort(),
    );

    const kept = await env.DB.prepare(
      "select label from agent_grants where grant_id = ?",
    )
      .bind(kvGrantId)
      .first<{ label: string }>();
    expect(kept?.label).toBe("Keep Me");

    const pruned = await env.DB.prepare(
      "select grant_id from agent_grants where grant_id = ?",
    )
      .bind(orphanId)
      .first();
    expect(pruned).toBeNull();

    // Gateway grant row is untouched.
    const gwStillThere = await env.DB.prepare(
      "select revoked_at from gateway_grants where grant_id = ?",
    )
      .bind(gwId)
      .first<{ revoked_at: number | null }>();
    expect(gwStillThere).toEqual({ revoked_at: null });
  });

  it("source-qualified ?source=gateway and ?source=oauth disambiguate same-ID KV and gateway grants", async () => {
    const email = uniq("gw-collide", "a.com");
    const { member } = await oauthToken(email, "KV Same ID");
    const cookie = await cookieFor(modeEnv, member.userId);
    const initial = (await (
      await callApi(modeEnv, R.oauthClients, cookie)
    ).json()) as OAuthClient[];
    const sharedId = initial[0]?.grantId ?? "";
    expect(sharedId).toBeTruthy();

    // Seed a gateway_grants row with the exact same grant_id for the same user.
    await seedGatewayRow({
      grantId: sharedId,
      userId: member.userId,
      firstSeenAt: 1_700_700_000_000,
      clientName: "Gateway Same ID",
    });

    // Invalid source query fails closed with 400.
    expect(
      (
        await callApi(
          modeEnv,
          `${R.oauthClient(sharedId)}?source=bogus`,
          cookie,
          { method: "DELETE" },
        )
      ).status,
    ).toBe(400);

    // PATCH ?source=gateway targets ONLY gateway (400) and does not edit KV.
    expect(
      (
        await callApi(
          modeEnv,
          `${R.oauthClient(sharedId)}?source=gateway`,
          cookie,
          { method: "PATCH", body: { label: "Should Not Hit KV" } },
        )
      ).status,
    ).toBe(400);

    // PATCH ?source=oauth targets ONLY KV (200).
    const patchedKv = await callApi(
      modeEnv,
      `${R.oauthClient(sharedId)}?source=oauth`,
      cookie,
      { method: "PATCH", body: { label: "KV Label" } },
    );
    expect(patchedKv.status).toBe(200);
    expect(((await patchedKv.json()) as OAuthClient).label).toBe("KV Label");

    // DELETE ?source=gateway revokes ONLY the gateway row; KV stays live.
    expect(
      (
        await callApi(
          modeEnv,
          `${R.oauthClient(sharedId)}?source=gateway`,
          cookie,
          { method: "DELETE" },
        )
      ).status,
    ).toBe(204);

    // Repeating DELETE ?source=gateway returns 404 (never falls through to KV).
    expect(
      (
        await callApi(
          modeEnv,
          `${R.oauthClient(sharedId)}?source=gateway`,
          cookie,
          { method: "DELETE" },
        )
      ).status,
    ).toBe(404);

    // KV grant is still listed with its label; gateway grant is gone.
    const remaining = (await (
      await callApi(modeEnv, R.oauthClients, cookie)
    ).json()) as OAuthClient[];
    expect(remaining).toHaveLength(1);
    expect(remaining[0]).toMatchObject({
      grantId: sharedId,
      clientName: "KV Same ID",
      label: "KV Label",
    });
    expect(remaining[0]?.source).toBeUndefined();

    // DELETE ?source=oauth revokes the KV grant.
    expect(
      (
        await callApi(
          modeEnv,
          `${R.oauthClient(sharedId)}?source=oauth`,
          cookie,
          { method: "DELETE" },
        )
      ).status,
    ).toBe(204);
    expect(
      (await (
        await callApi(modeEnv, R.oauthClients, cookie)
      ).json()) as OAuthClient[],
    ).toEqual([]);
  });
});

describe("gateway_grants keyset pagination", () => {
  it("pages all active gateway_grants across ties and beyond 500 without truncation", async () => {
    const u = await seedMember();
    const cookie = await cookieFor(HOSTED_ENV, u.id);

    // 1. Small page size with tied last_seen_at values across page boundaries.
    const smallIds: string[] = [];
    for (let i = 0; i < 10; i++) {
      const id = `gw_pg_${String(i).padStart(2, "0")}_${newId().slice(0, 6)}`;
      smallIds.push(id);
      await seedGatewayRow({
        grantId: id,
        userId: u.id,
        firstSeenAt: 1_700_800_000_000 + i,
        lastSeenAt: 1_700_800_000_000 + Math.floor(i / 3) * 1_000,
        clientName: `Client ${i}`,
      });
    }
    const prevPageSize = gatewayGrantListBounds.pageSize;
    gatewayGrantListBounds.pageSize = 3;
    try {
      const paged = await listActiveGatewayGrants(HOSTED_ENV, u.id);
      expect(paged.map((r) => r.grantId).sort()).toEqual(smallIds.sort());
      expect(new Set(paged.map((r) => r.grantId)).size).toBe(10);
    } finally {
      gatewayGrantListBounds.pageSize = prevPageSize;
    }

    // 2. >500 active grants with default pageSize (500): none silently truncated.
    const bulkUser = await seedMember();
    const bulkCookie = await cookieFor(HOSTED_ENV, bulkUser.id);
    const total = 505;
    const stmts: D1PreparedStatement[] = [];
    for (let i = 0; i < total; i++) {
      stmts.push(
        env.DB.prepare(
          `insert into gateway_grants (grant_id, user_id, first_seen_at, last_seen_at, revoked_at, client_name)
           values (?, ?, ?, ?, null, ?)`,
        ).bind(
          `gw_bulk_${String(i).padStart(4, "0")}_${newId().slice(0, 4)}`,
          bulkUser.id,
          1_700_900_000_000 + i,
          1_700_900_000_000 + Math.floor(i / 5),
          `Bulk ${i}`,
        ),
      );
      if (stmts.length === 100) {
        await env.DB.batch(stmts.splice(0, stmts.length));
      }
    }
    if (stmts.length > 0) await env.DB.batch(stmts);

    const listed = (await (
      await callApi(HOSTED_ENV, R.oauthClients, bulkCookie)
    ).json()) as OAuthClient[];
    expect(listed).toHaveLength(total);
    expect(new Set(listed.map((c) => c.grantId)).size).toBe(total);
    expect(cookie).toBeTruthy();
  });
});

describe("gateway /mcp live integration: single-grant revoke & clientName propagation (HOSTED=1)", () => {
  it("revoking one gateway grant immediately fails closed (401 revoked) on /mcp while sibling keeps working", async () => {
    const u = await seedMember();
    const cookie = await cookieFor(HOSTED_ENV, u.id);
    const p1 = propsFor(u.email, { clientName: "Claude Desktop" });
    const p2 = propsFor(u.email, { clientName: "Cursor" });

    expect((await callGatewayMcp(p1)).status).toBe(200);
    expect((await callGatewayMcp(p2)).status).toBe(200);

    const before = (await (
      await callApi(HOSTED_ENV, R.oauthClients, cookie)
    ).json()) as OAuthClient[];
    expect(before.map((c) => c.grantId).sort()).toEqual(
      [p1.grantId, p2.grantId].sort(),
    );

    // Revoke only p1 via DELETE /api/v1/oauth-clients/:grantId.
    const del = await callApi(HOSTED_ENV, R.oauthClient(p1.grantId), cookie, {
      method: "DELETE",
    });
    expect(del.status).toBe(204);

    // p1 immediately fails closed on /mcp; p2 still succeeds.
    const r1 = await callGatewayMcp(p1);
    expect(r1.status).toBe(401);
    expect(JSON.parse(r1.text)).toEqual({
      error: "gateway_identity_refused",
      reason: "revoked",
    });

    const r2 = await callGatewayMcp(p2);
    expect(r2.status).toBe(200);
  });

  it("supports backward-compatible GatewayPropsSchema without/with clientName, backfills/updates D1, and rejects invalid clientName", async () => {
    const u = await seedMember();
    const cookie = await cookieFor(HOSTED_ENV, u.id);

    // 1. Backward-compatible: omit clientName -> client_name NULL, listed as "MCP gateway".
    const legacyProps = propsFor(u.email);
    expect((await callGatewayMcp(legacyProps)).status).toBe(200);
    const row1 = await env.DB.prepare(
      "select client_name from gateway_grants where grant_id = ?",
    )
      .bind(legacyProps.grantId)
      .first<{ client_name: string | null }>();
    expect(row1?.client_name).toBeNull();

    const listed1 = (await (
      await callApi(HOSTED_ENV, R.oauthClients, cookie)
    ).json()) as OAuthClient[];
    expect(
      listed1.find((c) => c.grantId === legacyProps.grantId)?.clientName,
    ).toBe("MCP gateway");

    // 2. Backfill client_name when a subsequent call carries clientName (even within 60s throttle).
    expect(
      (
        await callGatewayMcp({
          ...legacyProps,
          clientName: "  Claude Code\u200b  ",
        })
      ).status,
    ).toBe(200);
    const row2 = await env.DB.prepare(
      "select client_name from gateway_grants where grant_id = ?",
    )
      .bind(legacyProps.grantId)
      .first<{ client_name: string | null }>();
    expect(row2?.client_name).toBe("Claude Code");

    // 3. Subsequent call omitting clientName preserves existing client_name in D1.
    expect((await callGatewayMcp(legacyProps)).status).toBe(200);
    const row3 = await env.DB.prepare(
      "select client_name from gateway_grants where grant_id = ?",
    )
      .bind(legacyProps.grantId)
      .first<{ client_name: string | null }>();
    expect(row3?.client_name).toBe("Claude Code");

    // 4. Subsequent call with a changed clientName updates D1 and attributes publish truthfully.
    const pubRes = await callGatewayMcp(
      { ...legacyProps, clientName: "Antigravity" },
      {
        method: "tools/call",
        params: {
          name: "publish_artifact",
          arguments: {
            title: "Gateway Named Publish",
            format: "markdown",
            content: "# hello",
          },
        },
      },
    );
    expect(pubRes.status).toBe(200);
    const row4 = await env.DB.prepare(
      "select client_name from gateway_grants where grant_id = ?",
    )
      .bind(legacyProps.grantId)
      .first<{ client_name: string | null }>();
    expect(row4?.client_name).toBe("Antigravity");

    const ver = await env.DB.prepare(
      `select v.agent_name from versions v
       join artifacts a on a.id = v.artifact_id
       where a.owner_id = ? and a.title = 'Gateway Named Publish' limit 1`,
    )
      .bind(u.id)
      .first<{ agent_name: string }>();
    expect(ver?.agent_name).toBe("Antigravity");

    // 5. Reject blank, C0/C1/bidi control-only, oversized, and non-string clientName cleanly with 401 bad_props.
    for (const bad of [
      "",
      "   ",
      "\u200b\u0007",
      "\u0081",
      "\u0080\u009f",
      "a".repeat(121),
      null,
      42,
    ]) {
      const r = await callGatewayMcp({
        ...propsFor(u.email),
        clientName: bad,
      });
      expect(r.status).toBe(401);
      expect(JSON.parse(r.text)).toEqual({
        error: "gateway_identity_refused",
        reason: "bad_props",
      });
    }

    // 6. C1 control characters embedded in a valid clientName are stripped cleanly.
    const c1Props = propsFor(u.email, { clientName: "Claude\u0081Code" });
    expect((await callGatewayMcp(c1Props)).status).toBe(200);
    const c1Row = await env.DB.prepare(
      "select client_name from gateway_grants where grant_id = ?",
    )
      .bind(c1Props.grantId)
      .first<{ client_name: string | null }>();
    expect(c1Row?.client_name).toBe("ClaudeCode");
  });

  it("grant admitted after revokeAllGrants appears active in GET /api/v1/oauth-clients even in the same millisecond", async () => {
    const u = await seedMember();
    const cookie = await cookieFor(HOSTED_ENV, u.id);
    const beforeGrant = propsFor(u.email, {
      issuedAt: Date.now() - 10_000,
      clientName: "Before All Revoke",
    });
    expect((await callGatewayMcp(beforeGrant)).status).toBe(200);

    await revokeAllGrants(HOSTED_ENV, u.id);

    const afterGrant = propsFor(u.email, {
      issuedAt: Date.now() + 5_000,
      clientName: "After All Revoke",
    });
    expect((await callGatewayMcp(afterGrant)).status).toBe(200);

    const list = (await (
      await callApi(HOSTED_ENV, R.oauthClients, cookie)
    ).json()) as OAuthClient[];
    expect(list.map((c) => c.grantId)).toEqual([afterGrant.grantId]);
    expect(list[0]?.clientName).toBe("After All Revoke");
  });

  it("atomic GRANT_INSERT cutoff check prevents stale/raced first-use grants from being listed active", async () => {
    const u = await seedMember();
    const cookie = await cookieFor(HOSTED_ENV, u.id);

    // 1. Stale grant minted before revokeAllGrants never inserts a gateway_grants row.
    const staleProps = propsFor(u.email, {
      issuedAt: Date.now() - 5_000,
      clientName: "Stale Client",
    });
    await revokeAllGrants(HOSTED_ENV, u.id);
    const staleRes = await callGatewayMcp(staleProps);
    expect(staleRes.status).toBe(401);
    expect(JSON.parse(staleRes.text)).toEqual({
      error: "gateway_identity_refused",
      reason: "revoked",
    });
    expect(
      await env.DB.prepare(
        "select grant_id from gateway_grants where grant_id = ?",
      )
        .bind(staleProps.grantId)
        .first(),
    ).toBeNull();
    expect(
      (await (
        await callApi(HOSTED_ENV, R.oauthClients, cookie)
      ).json()) as OAuthClient[],
    ).toEqual([]);

    // 2. Intervening revokeAllGrants racing during GRANT_INSERT (simulated via BEFORE INSERT trigger),
    // including the non-future cutoff case where issuedAt (10_000) <= cutoff (20_000) < first_seen_at (Date.now()):
    // returns 401 revoked, marks any raced row revoked_at IS NOT NULL, and never lists it active.
    for (const [label, issuedAt, cutoffExpr] of [
      [
        "future cutoff",
        Date.now() - 1_000,
        "cast(new.first_seen_at + 10000 as text)",
      ],
      [
        "non-future cutoff (issuedAt <= cutoff < first_seen_at)",
        10_000,
        "'20000'",
      ],
    ] as const) {
      const racedUser = await seedMember();
      const racedCookie = await cookieFor(HOSTED_ENV, racedUser.id);
      const racedProps = propsFor(racedUser.email, {
        issuedAt,
        clientName: `Raced ${label}`,
      });
      const trigName = `trg_race_cutoff_${newId().slice(0, 8)}`;
      await env.DB.prepare(
        `create trigger ${trigName} before insert on gateway_grants
         when new.grant_id = '${racedProps.grantId}'
         begin
           insert or replace into settings (key, value)
           values ('gateway_revoked:' || new.user_id, ${cutoffExpr});
         end`,
      ).run();
      try {
        const racedRes = await callGatewayMcp(racedProps);
        expect(racedRes.status, label).toBe(401);
        expect(JSON.parse(racedRes.text), label).toEqual({
          error: "gateway_identity_refused",
          reason: "revoked",
        });
        const row = await env.DB.prepare(
          "select revoked_at from gateway_grants where grant_id = ?",
        )
          .bind(racedProps.grantId)
          .first<{ revoked_at: number | null }>();
        if (row) expect(row.revoked_at, label).not.toBeNull();
        const listed = (await (
          await callApi(HOSTED_ENV, R.oauthClients, racedCookie)
        ).json()) as OAuthClient[];
        expect(listed, label).toEqual([]);
      } finally {
        await env.DB.prepare(`drop trigger if exists ${trigName}`).run();
      }
    }
  });

  it("bus role proposals created via gateway grant expire on single-grant DELETE and on revokeAllGrants without touching agent_grants", async () => {
    const busHostedEnv: Env = { ...HOSTED_ENV, FEATURES: "bus" };
    const u = await seedMember();
    const cookie = await cookieFor(busHostedEnv, u.id);
    const mach = await machine("GatewayMac", u.id);
    const d = await daemon(mach.token);
    try {
      d.send({
        v: 1,
        id: "h",
        type: "hello",
        machine_label: "GatewayMac",
        client_version: "0.0.0",
        caps: [BUS_CAPS.roles],
      });
      await waitFor(d, "hello_ok");
      const n = ns("gw869");
      d.send({
        v: 1,
        id: "u1",
        type: "agent_up",
        agent_ref: "r1",
        kind: "opencode",
        proposed_name: "gw-agent",
        namespace: n,
        global: false,
      });
      const up = await waitFor(d, "agent_ok");
      const agentName = up.bus_name;

      const p1 = propsFor(u.email, { clientName: "Gateway One" });
      const p2 = propsFor(u.email, { clientName: "Gateway Two" });

      // Propose a bus role through gateway grant p1 and another through p2.
      const r1 = await callGatewayMcp(
        p1,
        {
          method: "tools/call",
          params: {
            name: "bus_role_propose",
            arguments: {
              action: "set",
              namespace: n,
              name: "gw-lead-1",
              agent: agentName,
            },
          },
        },
        busHostedEnv,
      );
      expect(r1.status).toBe(200);
      const res1 = r1.json() as {
        result?: {
          isError?: boolean;
          structuredContent?: { proposal?: { id: string } };
        };
      };
      expect(res1.result?.isError).not.toBe(true);
      const prop1Id = res1.result?.structuredContent?.proposal?.id;
      expect(prop1Id).toBeTruthy();

      const r2 = await callGatewayMcp(
        p2,
        {
          method: "tools/call",
          params: {
            name: "bus_role_propose",
            arguments: {
              action: "set",
              namespace: n,
              name: "gw-lead-2",
              agent: agentName,
            },
          },
        },
        busHostedEnv,
      );
      expect(r2.status).toBe(200);
      const res2 = r2.json() as {
        result?: {
          isError?: boolean;
          structuredContent?: { proposal?: { id: string } };
        };
      };
      expect(res2.result?.isError).not.toBe(true);
      const prop2Id = res2.result?.structuredContent?.proposal?.id;
      expect(prop2Id).toBeTruthy();

      // Neither gateway grant wrote to KV agent_grants.
      expect(
        await env.DB.prepare(
          "select count(*) n from agent_grants where grant_id in (?, ?)",
        )
          .bind(p1.grantId, p2.grantId)
          .first<{ n: number }>(),
      ).toEqual({ n: 0 });

      // Single-grant DELETE expires ONLY p1's proposal; p2's remains pending.
      const del1 = await callApi(
        busHostedEnv,
        R.oauthClient(p1.grantId),
        cookie,
        { method: "DELETE" },
      );
      expect(del1.status).toBe(204);

      const rolesAfter1 = (await (
        await callApi(busHostedEnv, R.busRoles, cookie)
      ).json()) as BusRoles;
      expect(rolesAfter1.proposals?.find((p) => p.id === prop1Id)?.status).toBe(
        "expired",
      );
      expect(rolesAfter1.proposals?.find((p) => p.id === prop2Id)?.status).toBe(
        "pending",
      );

      const expAudits1 = await env.DB.prepare(
        "select detail from audit_events where action = 'bus.role.expired' and target_id = ?",
      )
        .bind(u.id)
        .all<{ detail: string }>();
      expect(
        expAudits1.results.some((row) => {
          const d = JSON.parse(row.detail) as {
            proposalId?: string;
            why?: string;
          };
          return d.proposalId === prop1Id && d.why === "credential_revoked";
        }),
      ).toBe(true);

      // Bulk revokeAllGrants expires p2's proposal on the next sweep (R.busRoles).
      await revokeAllGrants(busHostedEnv, u.id);
      const rolesAfterAll = (await (
        await callApi(busHostedEnv, R.busRoles, cookie)
      ).json()) as BusRoles;
      expect(
        rolesAfterAll.proposals?.find((p) => p.id === prop2Id)?.status,
      ).toBe("expired");
    } finally {
      d.close();
    }
  });
});
