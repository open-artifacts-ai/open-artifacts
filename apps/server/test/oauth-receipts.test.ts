import {
  createExecutionContext,
  waitOnExecutionContext,
} from "cloudflare:test";
import { env } from "cloudflare:workers";
import {
  OAuthAuthorizationServer,
  OAuthResourceServer,
} from "@cloudflare/workers-oauth-provider";
import { newId } from "@oa/shared";
import { beforeEach, expect, it, vi } from "vitest";
import {
  grantCleanupCutoffAllowed,
  type PostCutoffGrantCleanupPurpose,
} from "../src/auth/agents.js";
import { withRetries } from "../src/db/retry.js";
import type { Env } from "../src/env.js";
import {
  authServer,
  authServerOptions,
  oauthApi,
} from "../src/mcp/oauth-api.js";
import {
  advanceAuthorizationEffects,
  advanceAuthorizationManifest,
  advanceAuthorizationRecoveryClose,
  advanceClientRetirementEffects,
  advanceCutoffUserGrantEffects,
  advanceCutoffUserGrantRetirement,
  advanceOwnedUserGrantDemand,
  advanceTerminalRetirementHandoff,
  advanceUngrantedClientRetirement,
  advanceUserGrantTerminal,
  beginAuthorizationReceipt,
  beginAuthorizationRecoveryClose,
  beginCutoffUserGrantRetirement,
  beginPreparedAuthorizationClose,
  beginUngrantedClientRetirement,
  cancelAdmittedAuthorizationReceipt,
  checkAuthorizationAccess,
  checkOAuthWriterAccess,
  claimAuthorizationProducer,
  collectTerminalClientRetirement,
  collectTerminalOAuthWriter,
  collectTerminalUserGrantRetirement,
  commitAuthorizationReceipt,
  completeAuthorizationWithReceipt,
  finishAuthorizationHandoff,
  finishOAuthWriterRequest,
  maintainAuthorizationReceipts,
  oauthWriterExecutionContext,
  postCutoffGrantDemandStatement,
  prepareAuthorizationManifest,
  prepareOAuthWriterEnv,
  producePreparedAuthorization,
  reconcileAuthorizationProducer,
  recoverAuthorizationHandoff,
  recoverSettledOAuthWriter,
  reopenCompletedUserGrantRetirement,
  resumeQueuedAuthorizationReceipt,
  retainAuthorizationHandoff,
  runAuthorizationMaintenanceStage,
  takePreparedAuthorizationReply,
} from "../src/mcp/oauth-receipts.js";
import {
  BACKFILLED_KEY,
  COPY_GEN_KEY,
  KV_WRITES_OFF_KEY,
  oauthEnv,
  resetOAuthStoreMarkers,
} from "../src/mcp/oauth-store.js";
import {
  markClientGranted,
  sweepUngrantedClients,
  trackRegisteredClient,
} from "../src/mcp/registrations.js";
import { mcpResource } from "../src/mcp/server.js";
import { audit, sweepAuditEvents, userActor } from "../src/services/audit.js";
import {
  maintenanceBudget,
  withMaintenanceBudget,
} from "../src/services/maintenance-budget.js";
import { getUser, getUserWithEpoch } from "../src/services/users.js";
import {
  establishStatusCutoff,
  seedUser,
  settlePostCutoffDemand,
} from "./auth-helpers.js";
import { APP, pkce, REDIRECT } from "./mcp-helpers.js";

async function jsonDigest(value: unknown) {
  return [
    ...new Uint8Array(
      await crypto.subtle.digest(
        "SHA-256",
        new TextEncoder().encode(JSON.stringify(value)),
      ),
    ),
  ]
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("");
}

async function writerGC(e: Env) {
  const budget = maintenanceBudget(e.DB, 35);
  const result = await withMaintenanceBudget(budget, () =>
    collectTerminalOAuthWriter(e),
  );
  expect(result.admitted).toBe(true);
  if (!result.admitted) throw new Error("ordinary writer GC admission refused");
  expect(result.value.error).toBeUndefined();
  expect(result.value.complete).toBe(false);
  expect(result.value.checkpointed).toBe(true);
  expect(result.value.census).toEqual(budget.census);
  expect(budget.census.statements).toBeLessThanOrEqual(35);
  expect(budget.census.rejected).toBe(0);
  expect(budget.held).toBe(0);
  return result.value;
}

async function retirementHandoff(e: Env) {
  const budget = maintenanceBudget(e.DB, 32);
  const out = await withMaintenanceBudget(budget, () =>
    advanceTerminalRetirementHandoff(e),
  );
  expect(out.admitted).toBe(true);
  if (!out.admitted)
    throw new Error("ordinary terminal handoff admission refused");
  expect(out.value.error).toBeUndefined();
  expect(out.value.complete).toBe(false);
  expect(out.value.checkpointed).toBe(true);
  expect(budget.census.statements).toBeLessThanOrEqual(32);
  expect(budget.census.rejected).toBe(0);
  expect(budget.held).toBe(0);
  return out.value;
}

async function parentGC(e: Env) {
  const budget = maintenanceBudget(e.DB, 30);
  const out = await withMaintenanceBudget(budget, () =>
    collectTerminalClientRetirement(e),
  );
  expect(out.admitted).toBe(true);
  if (!out.admitted) throw new Error("ordinary parent GC admission refused");
  expect(out.value.error).toBeUndefined();
  expect(out.value.complete).toBe(false);
  expect(out.value.checkpointed).toBe(true);
  expect(out.value.census).toEqual(budget.census);
  expect(budget.census.statements).toBeLessThanOrEqual(30);
  expect(budget.census.rejected).toBe(0);
  expect(budget.held).toBe(0);
  console.info(
    "parent_gc_census",
    out.value.outcome,
    JSON.stringify(budget.census),
  );
  return out.value;
}

beforeEach(async () => {
  resetOAuthStoreMarkers();
  // The fixed reconciler scans this install's receipts rather than one
  // fixture's client. Keep this file's new protocol fixtures isolated, just
  // as its mode-marker fixtures below are reset between scenarios. Refresh
  // groups/pins must be removed WITH their fixture-owned writer/member roots;
  // leaving only dangling groups makes the merged inventory select corruption
  // from a prior test. This is test isolation, never production cleanup.
  await env.DB.prepare(
    "delete from settings where key like 'oauth:receipt:%' or key like 'oauth:receipt-ref:%' or key like 'oauth:receipt-maintenance:%' or key like 'oauth:effect:%' or key like 'oauth:manifest:%' or key like 'oauth:control:%' or key like 'oauth:recovery:%' or key like 'oauth:retirement:%' or key like 'oauth:audit-proof:%' or key like 'oauth:n1-proof:%' or key like 'oauth:writer:%' or key like 'oauth:writer-ref:%' or key like 'oauth:writer-effect:%' or key like 'oauth:writer-proof:%' or key like 'oauth:retire-manifest:%' or key like 'oauth:retire-ref:%' or key like 'oauth:retire-proof:%' or key like 'oauth:retire-effect:%' or key like 'oauth:user-retirement:%' or key like 'oauth:user-retire-manifest:%' or key like 'oauth:user-retire-ref:%' or key like 'oauth:user-retire-proof:%' or key like 'oauth:cutoff-demand:%' or key like 'oauth:cutoff-complete:%' or key like 'oauth:refresh-group:%' or key like 'oauth:refresh-group-ref:%' or key like 'oauth:refresh-member:%' or key like 'oauth:refresh-finish:%' or key like 'oauth:refresh-seal:%' or key like 'oauth:refresh-cutover:%' or key like 'oauth:refresh-cutover-proof:%' or key like 'oauth:refresh-route:%' or key like 'oauth:refresh-pin:%' or key like 'oauth:refresh-pin-ref:%' or key like 'oauth:refresh-invalidation:%'",
  ).run();
  // The eligibility selector also owns this disposable file's client counters.
  // Clearing protocol controls alone leaves prior scenarios' expired n=0
  // clients eligible, so a later scenario could select a different producer.
  await env.DB.prepare("delete from counters where key like 'client:%'").run();
  await env.DB.prepare("delete from settings where key in (?,?)")
    .bind(BACKFILLED_KEY, KV_WRITES_OFF_KEY)
    .run();
});

async function consent(overrides: Partial<Env> = {}) {
  const e = { ...env, OAUTH_STORE: "d1", OAUTH_KV: undefined, ...overrides };
  const id = await seedUser(`receipt-${newId()}@example.test`, "member");
  const user = await getUser(e, id);
  if (!user) throw new Error("missing fixture user");
  const api = oauthApi(e);
  const client = await api.createClient({
    clientName: "Receipt Agent",
    redirectUris: [REDIRECT],
    grantTypes: ["authorization_code", "refresh_token"],
    responseTypes: ["code"],
    tokenEndpointAuthMethod: "none",
  });
  const proof = await pkce();
  const url = new URL(`${APP}/oauth/authorize`);
  url.search = new URLSearchParams({
    client_id: client.clientId,
    redirect_uri: REDIRECT,
    response_type: "code",
    code_challenge: proof.challenge,
    code_challenge_method: "S256",
  }).toString();
  const request = await api.parseAuthRequest(new Request(url));
  const approved = { request, headers: new Headers() };
  return { e, user, client, approved, proof };
}

it("admits both ordinary eligible clients through the fair global selector", async () => {
  const a = await consent(),
    b = await consent();
  for (const f of [a, b])
    await env.DB.prepare(
      "insert into counters(key,n,day) values (?,0,'2000-01-01')",
    )
      .bind(`client:${f.client.clientId}`)
      .run();
  for (let n = 0; n < 2; n++) {
    const budget = maintenanceBudget(a.e.DB, 47);
    const result = await withMaintenanceBudget(budget, () =>
      beginUngrantedClientRetirement(a.e),
    );
    expect(result.admitted && result.value.outcome).toBe("closed");
    expect(budget.census.rejected).toBe(0);
    expect(budget.held).toBe(0);
  }
  const rows = await env.DB.prepare(
    "select json_extract(value,'$.clientId') clientId from settings where key>='oauth:retirement:' and key<'oauth:retirement;' order by clientId",
  ).all<{ clientId: string }>();
  expect(rows.results.map((r) => r.clientId)).toEqual(
    [a.client.clientId, b.client.clientId].sort(),
  );
});

it("seals global client membership before bounded token grant and client retirement actions", async (context) => {
  const f = await consent(),
    g = await consent();
  const grant = async (userId: string, request: typeof f.approved.request) =>
    oauthApi(f.e).completeAuthorization({
      request,
      userId,
      scope: request.scope,
      metadata: { clientName: "Legacy Client" },
      props: { userId, clientName: "Legacy Client", issuedAt: Date.now() },
      revokeExistingGrants: false,
    });
  const a = await grant(f.user.id, f.approved.request),
    b = await grant(g.user.id, f.approved.request),
    other = await grant(g.user.id, g.approved.request);
  const code = new URL(a.redirectTo).searchParams.get("code") as string;
  const aId = code.split(":")[1],
    bId = (new URL(b.redirectTo).searchParams.get("code") as string).split(
      ":",
    )[1],
    otherId = (
      new URL(other.redirectTo).searchParams.get("code") as string
    ).split(":")[1];
  const token = async (body: Record<string, string>) => {
    const e = oauthEnv(f.e),
      ctx = createExecutionContext();
    const res = await authServer(e).fetch(
      new Request(`${APP}/oauth/token`, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ ...body, client_id: f.client.clientId }),
      }),
      e,
      ctx,
    );
    expect(res.status).toBe(200);
    await waitOnExecutionContext(ctx);
    return (await res.json()) as { refresh_token: string };
  };
  const first = await token({
    grant_type: "authorization_code",
    code,
    redirect_uri: REDIRECT,
    code_verifier: f.proof.verifier,
  });
  await token({
    grant_type: "refresh_token",
    refresh_token: first.refresh_token,
  });
  await env.DB.prepare(
    "insert into counters(key,n,day) values (?,0,'2000-01-01') on conflict(key) do update set n=0,day=excluded.day",
  )
    .bind(`client:${f.client.clientId}`)
    .run();
  const start = await withMaintenanceBudget(maintenanceBudget(f.e.DB, 47), () =>
    beginUngrantedClientRetirement(f.e),
  );
  expect(start.admitted && start.value.outcome).toBe("closed");
  const ready = await withMaintenanceBudget(maintenanceBudget(f.e.DB, 47), () =>
    advanceUngrantedClientRetirement(f.e),
  );
  expect(ready.admitted && ready.value.outcome).toBe("ready");
  expect(await oauthApi(f.e).lookupClient(f.client.clientId)).not.toBeNull();
  const stages: string[] = [],
    counts: Record<string, number[]> = {};
  for (let n = 0; n < 64; n++) {
    const budget = maintenanceBudget(f.e.DB, 47),
      result = await withMaintenanceBudget(budget, () =>
        advanceClientRetirementEffects(f.e),
      );
    expect(result.admitted).toBe(true);
    if (!result.admitted) throw new Error("stage deferred");
    expect(result.value.error).toBeUndefined();
    expect(result.value.checkpointed).toBe(true);
    expect(result.value.complete).toBe(false);
    expect(result.value.census).toEqual(budget.census);
    expect(budget.census.statements).toBeLessThanOrEqual(47);
    expect(budget.census.rejected).toBe(0);
    expect(budget.held).toBe(0);
    stages.push(result.value.outcome);
    counts[result.value.outcome] ??= [];
    counts[result.value.outcome].push(budget.census.statements);
    if (result.value.outcome === "manifest-sealed") {
      expect(
        await oauthEnv(f.e).OAUTH_KV.get(`grant:${f.user.id}:${aId}`),
      ).not.toBeNull();
      expect(
        await oauthEnv(f.e).OAUTH_KV.get(`grant:${g.user.id}:${bId}`),
      ).not.toBeNull();
    }
    if (result.value.outcome === "retired") {
      expect(result.value.targetComplete).toBe(true);
      break;
    }
    expect(result.value.targetComplete).toBe(false);
  }
  expect(stages.at(-1)).toBe("retired");
  expect(stages.indexOf("manifest-sealed")).toBeLessThan(
    stages.indexOf("token-page"),
  );
  expect(stages.filter((s) => s === "grant-delete")).toHaveLength(2);
  const h = JSON.parse(
    (await env.DB.prepare(
      "select value from settings where key like 'oauth:retire-manifest:%:header'",
    ).first<string>("value")) as string,
  );
  const seal = JSON.parse(
    (await env.DB.prepare(
      "select value from settings where key like 'oauth:retire-proof:%:seal'",
    ).first<string>("value")) as string,
  );
  expect(h).toMatchObject({
    phase: "retired",
    count: 2,
    completed: 2,
    member: null,
  });
  expect(seal.count).toBe(2);
  expect(h.digest).toBe(seal.digest);
  expect(await oauthApi(f.e).lookupClient(f.client.clientId)).toBeNull();
  expect(await oauthApi(g.e).lookupClient(g.client.clientId)).not.toBeNull();
  expect(
    await oauthEnv(f.e).OAUTH_KV.get(`grant:${f.user.id}:${aId}`),
  ).toBeNull();
  expect(
    await oauthEnv(f.e).OAUTH_KV.get(`grant:${g.user.id}:${bId}`),
  ).toBeNull();
  expect(
    await oauthEnv(g.e).OAUTH_KV.get(`grant:${g.user.id}:${otherId}`),
  ).not.toBeNull();
  const control = JSON.parse(
    (await env.DB.prepare("select value from settings where key=?")
      .bind(`oauth:control:client:${f.client.clientId}`)
      .first<string>("value")) as string,
  );
  expect(control.phase).toBe("retired");
  expect(control.legacyAllowed).toBe(false);
  expect(control.generation).not.toBe(h.generation);
  expect(
    await env.DB.prepare("select n from counters where key=?")
      .bind(`client:${f.client.clientId}`)
      .first("n"),
  ).toBeNull();

  expect((await retirementHandoff(f.e)).outcome).toBe("handoff-released");
  const parentKey = `oauth:retirement:${h.owner}`;
  const readParent = async () => {
    const value = await env.DB.prepare("select value from settings where key=?")
      .bind(parentKey)
      .first<string>("value");
    return value === null ? null : JSON.parse(value);
  };
  expect((await parentGC(f.e)).outcome).toBe("collection-checkpointed");
  const initial = (await readParent()).collection;
  expect(initial).toMatchObject({
    count: 2,
    remaining: 2,
    effects: h.effects,
    effectsRemaining: h.effects,
    digest: h.digest,
  });
  expect(initial.effects).toBeGreaterThan(2);
  const foreignKey = `oauth:retire-ref:${h.owner}:external`;
  await env.DB.prepare("insert into settings(key,value) values (?,?)")
    .bind(foreignKey, "ordinary unresolved consumer")
    .run();
  expect((await parentGC(f.e)).outcome).toBe("retained");
  expect((await readParent()).collection).toEqual(initial);
  await env.DB.prepare("delete from settings where key=? and value=?")
    .bind(foreignKey, "ordinary unresolved consumer")
    .run();
  const collected: string[] = [];
  let previous = initial;
  for (let n = 0; n < 40; n++) {
    const result = await parentGC(f.e);
    collected.push(result.outcome);
    const parent = await readParent();
    if (parent === null) {
      expect(result.outcome).toBe("root-collected");
      break;
    }
    expect(parent.collection).toMatchObject({
      count: initial.count,
      digest: initial.digest,
      pages: initial.pages,
      effects: initial.effects,
      proof: initial.proof,
    });
    expect(parent.collection.remaining).toBeLessThanOrEqual(previous.remaining);
    expect(parent.collection.effectsRemaining).toBeLessThanOrEqual(
      previous.effectsRemaining,
    );
    previous = parent.collection;
  }
  expect(collected.at(-1)).toBe("root-collected");
  expect(collected.filter((x) => x === "effect-collected")).toHaveLength(
    initial.effects,
  );
  expect(collected.filter((x) => x === "member-collected")).toHaveLength(2);
  expect(collected.slice(-3)).toEqual([
    "seal-collected",
    "manifest-collected",
    "root-collected",
  ]);
  expect(
    await env.DB.prepare(
      "select key from settings where key like ? or key like ? or key like ? or key like ? or key like ?",
    )
      .bind(
        `oauth:effect:${h.owner}:%`,
        `oauth:retire-effect:${h.owner}:%`,
        `oauth:retire-manifest:${h.owner}:%`,
        `oauth:retire-proof:${h.owner}:%`,
        `oauth:retire-ref:${h.owner}:%`,
      )
      .all(),
  ).toMatchObject({ results: [] });
  expect(await oauthApi(g.e).lookupClient(g.client.clientId)).not.toBeNull();
  expect(
    await oauthEnv(g.e).OAUTH_KV.get(`grant:${g.user.id}:${otherId}`),
  ).not.toBeNull();
  console.info("client_retirement_stage_census", counts);
  await context.annotate(JSON.stringify(counts), "physical-sql-census");
});

it("collects only a cancelled partial selector snapshot without deleting unvisited grants", async () => {
  const f = await consent(),
    other = await consent();
  const grants: { userId: string; grantId: string }[] = [];
  for (let n = 0; n < 3; n++) {
    const a = await oauthApi(f.e).completeAuthorization({
      request: f.approved.request,
      userId: f.user.id,
      scope: f.approved.request.scope,
      props: { userId: f.user.id },
      metadata: {},
      revokeExistingGrants: false,
    });
    grants.push({
      userId: f.user.id,
      grantId: (new URL(a.redirectTo).searchParams.get("code") as string).split(
        ":",
      )[1],
    });
  }
  const foreign = await oauthApi(other.e).completeAuthorization({
    request: other.approved.request,
    userId: other.user.id,
    scope: other.approved.request.scope,
    props: { userId: other.user.id },
    metadata: {},
    revokeExistingGrants: false,
  });
  const foreignId = (
    new URL(foreign.redirectTo).searchParams.get("code") as string
  ).split(":")[1];
  await env.DB.prepare(
    "insert into counters(key,n,day) values (?,0,'2000-01-01')",
  )
    .bind(`client:${f.client.clientId}`)
    .run();
  const stage = async (fn: () => Promise<unknown>) =>
    withMaintenanceBudget(maintenanceBudget(f.e.DB, 47), fn);
  expect(await stage(() => beginUngrantedClientRetirement(f.e))).toMatchObject({
    admitted: true,
    value: { outcome: "closed" },
  });
  expect(
    await stage(() => advanceUngrantedClientRetirement(f.e)),
  ).toMatchObject({ admitted: true, value: { outcome: "ready" } });
  expect(await stage(() => advanceClientRetirementEffects(f.e))).toMatchObject({
    admitted: true,
    value: { outcome: "manifest-initialized" },
  });
  // Other ordinary scenarios can leave foreign grants. Advance only empty
  // filtered pages until the first positive target page, never seal/delete.
  // Three target grants guarantee that <=2 captured members is still partial.
  let h:
    | {
        owner: string;
        phase: string;
        pages: number;
        cursor: string | null;
        count: number;
        effects: number;
        digest: string;
      }
    | undefined;
  for (let n = 0; n < 64; n++) {
    expect(
      await stage(() => advanceClientRetirementEffects(f.e)),
    ).toMatchObject({
      admitted: true,
      value: { outcome: "manifest-page", checkpointed: true },
    });
    h = JSON.parse(
      (await env.DB.prepare(
        "select value from settings where key like 'oauth:retire-manifest:%:header'",
      ).first<string>("value")) as string,
    );
    if (h && h.count > 0) break;
  }
  if (!h) throw new Error("missing real partial header");
  expect(h.phase).toBe("building");
  expect(h.pages).toBeGreaterThanOrEqual(1);
  expect(h.cursor).not.toBeNull();
  expect(h.count).toBeGreaterThan(0);
  expect(h.count).toBeLessThan(3);
  expect(h.effects).toBe(0);
  const membersBefore = await env.DB.prepare(
    "select key from settings where key like ?",
  )
    .bind(`oauth:retire-manifest:${h.owner}:member:%`)
    .all();
  expect(membersBefore.results).toHaveLength(h.count);
  expect(
    await env.DB.prepare("select key from settings where key=?")
      .bind(`oauth:retire-proof:${h.owner}:seal`)
      .first(),
  ).toBeNull();
  await markClientGranted(f.e, f.client.clientId);
  expect(await stage(() => advanceClientRetirementEffects(f.e))).toMatchObject({
    admitted: true,
    value: { outcome: "cancelled", targetComplete: true },
  });
  expect((await retirementHandoff(f.e)).outcome).toBe("handoff-released");
  expect((await parentGC(f.e)).outcome).toBe("collection-checkpointed");
  const rootKey = `oauth:retirement:${h.owner}`;
  const snapshot = JSON.parse(
    (await env.DB.prepare("select value from settings where key=?")
      .bind(rootKey)
      .first<string>("value")) as string,
  ).collection;
  expect(snapshot).toMatchObject({
    terminal: "cancelled",
    count: h.count,
    remaining: h.count,
    digest: h.digest,
    pages: h.pages,
    effects: 0,
    effectsRemaining: 0,
    sealRemoved: true,
    manifestRemoved: false,
  });
  expect(Object.hasOwn(snapshot, "selectorComplete")).toBe(false);
  for (let n = 0; n < h.count; n++)
    expect((await parentGC(f.e)).outcome).toBe("member-collected");
  expect((await parentGC(f.e)).outcome).toBe("manifest-collected");
  expect((await parentGC(f.e)).outcome).toBe("root-collected");
  expect(
    await env.DB.prepare("select value from settings where key=?")
      .bind(rootKey)
      .first(),
  ).toBeNull();
  expect(await oauthApi(f.e).lookupClient(f.client.clientId)).not.toBeNull();
  expect(
    await oauthApi(other.e).lookupClient(other.client.clientId),
  ).not.toBeNull();
  for (const g of [...grants, { userId: other.user.id, grantId: foreignId }])
    expect(
      await oauthEnv(f.e).OAUTH_KV.get(`grant:${g.userId}:${g.grantId}`),
    ).not.toBeNull();
});

/** Separate owned completion invocation after the legacy root's positive proof. */
async function consumePositiveCapturedDemand(e: Env, userId: string) {
  const key = await e.DB.prepare(
    "select key from settings where key like 'oauth:cutoff-demand:%' and json_extract(value,'$.cutoff.id')=? and json_extract(value,'$.purpose')='status'",
  )
    .bind(userId)
    .first<string>("key");
  if (!key) throw new Error("expected_actual_captured_status_demand");
  const budget = maintenanceBudget(e.DB, 35);
  const done = await withMaintenanceBudget(budget, () =>
    advanceOwnedUserGrantDemand(e, { demandKey: key }),
  );
  expect(done).toMatchObject({
    admitted: true,
    value: { demandComplete: true },
  });
  expect(budget.census.rejected).toBe(0);
}

async function cutoffAdmission(
  e: Env,
  userId: string,
  purpose:
    | "status"
    | "role-guest"
    | "erase"
    | "guest-lapse"
    | "directory"
    | "outbox",
) {
  const budget = maintenanceBudget(e.DB, 31);
  const result = await withMaintenanceBudget(budget, () =>
    beginCutoffUserGrantRetirement(e, { userId, purpose }),
  );
  expect(result.admitted).toBe(true);
  if (!result.admitted)
    throw new Error("ordinary user cutoff admission deferred");
  expect(result.value.error).toBeUndefined();
  expect(result.value.operationFailed).toBe(false);
  expect(result.value.complete).toBe(false);
  expect(result.value.census).toEqual(budget.census);
  expect(budget.census.statements).toBeLessThanOrEqual(31);
  expect(budget.census.rejected).toBe(0);
  expect(budget.held).toBe(0);
  return result.value;
}

it("binds a distinct user retirement to a real admin status cutoff and retries without inventing completion", async () => {
  const f = await consent(),
    adminId = await seedUser(`cutoff-admin-${newId()}@example.test`, "admin"),
    admin = await getUser(f.e, adminId);
  if (!admin) throw new Error("missing admin");
  const ctx = createExecutionContext();
  await establishStatusCutoff(
    f.e,
    f.user.id,
    "suspended",
    "admin_suspend",
    admin,
    ctx,
  );
  await waitOnExecutionContext(ctx);
  const row = await env.DB.prepare(
    "select session_epoch epoch,status,status_changed_at changed from users where id=?",
  )
    .bind(f.user.id)
    .first<{ epoch: number; status: string; changed: number }>();
  const result = await cutoffAdmission(f.e, f.user.id, "status");
  expect(result.outcome).toBe("closed");
  const key = `oauth:user-retirement:${result.owner}`;
  const value = await env.DB.prepare("select value from settings where key=?")
    .bind(key)
    .first<string>("value");
  expect(JSON.parse(value as string)).toMatchObject({
    kind: "user-grants",
    purpose: "status",
    userId: f.user.id,
    phase: "closing",
    cutoff: row,
    incomingProducer: null,
    parentHandoff: { state: "pending" },
  });
  expect(await cutoffAdmission(f.e, f.user.id, "status")).toMatchObject({
    owner: result.owner,
    outcome: "pending",
    complete: false,
  });
  expect(
    await env.DB.prepare("select value from settings where key=?")
      .bind(key)
      .first<string>("value"),
  ).toBe(value);
  const control = JSON.parse(
    (await env.DB.prepare("select value from settings where key=?")
      .bind(`oauth:control:user:${f.user.id}`)
      .first<string>("value")) as string,
  );
  expect(control).toMatchObject({
    phase: "closing",
    closingPurpose: "user-retirement",
    closer: result.owner,
  });
  expect(
    await env.DB.prepare(
      "select key from settings where key like 'oauth:retirement:%'",
    ).first(),
  ).toBeNull();
});

it("captures the actual receipt producer and a separate user-retirement reference after the canonical cutoff", async () => {
  const f = await consent(),
    receipt = await beginAuthorizationReceipt(f.e, f.user, f.approved);
  expect(await claimAuthorizationProducer(receipt)).toMatchObject({
    claimed: true,
  });
  const before = JSON.parse(
    (await env.DB.prepare("select value from settings where key=?")
      .bind(`oauth:control:user:${f.user.id}`)
      .first<string>("value")) as string,
  );
  const adminId = await seedUser(
      `cutoff-admin-${newId()}@example.test`,
      "admin",
    ),
    admin = await getUser(f.e, adminId);
  if (!admin) throw new Error("missing admin");
  const ctx = createExecutionContext();
  await establishStatusCutoff(
    f.e,
    f.user.id,
    "suspended",
    "admin_suspend",
    admin,
    ctx,
  );
  await waitOnExecutionContext(ctx);
  const result = await cutoffAdmission(f.e, f.user.id, "status");
  expect(result.outcome).toBe("closed");
  const root = JSON.parse(
    (await env.DB.prepare("select value from settings where key=?")
      .bind(`oauth:user-retirement:${result.owner}`)
      .first<string>("value")) as string,
  );
  expect(root.incomingProducer).toEqual({
    family: "receipt",
    owner: before.producer,
  });
  const ref = await env.DB.prepare("select value from settings where key=?")
    .bind(
      `oauth:receipt-ref:${before.producer}:user-retirement:${result.owner}`,
    )
    .first<string>("value");
  expect(JSON.parse(ref as string)).toMatchObject({
    kind: "user-retirement",
    owner: before.producer,
    retirement: result.owner,
    userId: f.user.id,
    generation: before.generation,
  });
  expect((await retirementHandoff(f.e)).outcome).toBe("empty");
  expect(
    await env.DB.prepare("select value from settings where key=?")
      .bind(
        `oauth:receipt-ref:${before.producer}:user-retirement:${result.owner}`,
      )
      .first<string>("value"),
  ).toBe(ref);
});

async function userDrain(e: Env) {
  const budget = maintenanceBudget(e.DB, 40);
  const result = await withMaintenanceBudget(budget, () =>
    advanceCutoffUserGrantRetirement(e),
  );
  expect(result.admitted).toBe(true);
  if (!result.admitted) throw new Error("ordinary user drain deferred");
  expect(result.value.error).toBeUndefined();
  expect(result.value.operationFailed).toBe(false);
  expect(result.value.complete).toBe(false);
  expect(result.value.checkpointed).toBe(true);
  expect(result.value.census).toEqual(budget.census);
  expect(budget.census.statements).toBeLessThanOrEqual(40);
  expect(budget.census.rejected).toBe(0);
  expect(budget.held).toBe(0);
  return result.value;
}

async function suspendForUserRetirement(e: Env, userId: string) {
  const adminId = await seedUser(
      `drain-admin-${newId()}@example.test`,
      "admin",
    ),
    admin = await getUser(e, adminId);
  if (!admin) throw new Error("missing admin");
  const ctx = createExecutionContext();
  await establishStatusCutoff(
    e,
    userId,
    "suspended",
    "admin_suspend",
    admin,
    ctx,
  );
  await waitOnExecutionContext(ctx);
}

it("cancels only never-entered user tickets and keeps their incoming reference after known writer drain", async () => {
  const f = await consent();
  const issued = await oauthApi(f.e).completeAuthorization({
    request: f.approved.request,
    userId: f.user.id,
    scope: f.approved.request.scope,
    props: { userId: f.user.id },
    metadata: {},
    revokeExistingGrants: false,
  });
  const grantId = (
    new URL(issued.redirectTo).searchParams.get("code") as string
  ).split(":")[1];

  const first = await beginAuthorizationReceipt(f.e, f.user, f.approved),
    second = await beginAuthorizationReceipt(f.e, f.user, f.approved);
  expect(await claimAuthorizationProducer(first)).toMatchObject({
    claimed: true,
  });
  expect(await claimAuthorizationProducer(second)).toMatchObject({
    claimed: false,
    outcome: "queued",
  });
  const queuedSDK = prepareOAuthWriterEnv(f.e);
  await expect(
    oauthApi(queuedSDK).revokeGrant(grantId, f.user.id),
  ).rejects.toThrow();
  expect(await finishOAuthWriterRequest(queuedSDK)).toMatchObject({
    complete: false,
  });
  expect(
    await oauthEnv(f.e).OAUTH_KV.get(`grant:${f.user.id}:${grantId}`),
  ).not.toBeNull();
  const before = JSON.parse(
    (await env.DB.prepare("select value from settings where key=?")
      .bind(`oauth:control:user:${f.user.id}`)
      .first<string>("value")) as string,
  );
  await suspendForUserRetirement(f.e, f.user.id);
  const admission = await cutoffAdmission(f.e, f.user.id, "status");
  const ref = `oauth:receipt-ref:${before.producer}:user-retirement:${admission.owner}`;
  const refValue = await env.DB.prepare(
    "select value from settings where key=?",
  )
    .bind(ref)
    .first<string>("value");
  expect((await userDrain(f.e)).outcome).toBe(
    "producer-never-entered-cancelled",
  );
  expect((await userDrain(f.e)).outcome).toBe("producer-drained");
  expect((await userDrain(f.e)).outcome).toBe("queued-ticket-cancelled");
  expect((await userDrain(f.e)).outcome).toBe("queued-ticket-cancelled");
  expect((await userDrain(f.e)).outcome).toBe("writers-drained");
  await expect(claimAuthorizationProducer(second)).rejects.toThrow();
  const roots = await env.DB.prepare(
    "select json_extract(value,'$.phase') phase from settings where key>='oauth:receipt:' and key<'oauth:receipt;'",
  ).all<{ phase: string }>();
  expect(roots.results.map((r) => r.phase)).toEqual(["aborted", "aborted"]);
  expect(
    await env.DB.prepare("select value from settings where key=?")
      .bind(ref)
      .first<string>("value"),
  ).toBe(refValue);
  const parentValue = await env.DB.prepare(
    "select value from settings where key=?",
  )
    .bind(`oauth:user-retirement:${admission.owner}`)
    .first<string>("value");
  expect(JSON.parse(parentValue as string)).toMatchObject({
    phase: "drained",
    producerProof: { family: "receipt", phase: "aborted" },
    parentHandoff: { state: "pending" },
  });
  expect((await cutoffAdmission(f.e, f.user.id, "status")).outcome).toBe(
    "pending",
  );
  expect(
    await env.DB.prepare("select value from settings where key=?")
      .bind(`oauth:user-retirement:${admission.owner}`)
      .first<string>("value"),
  ).toBe(parentValue);
  const sdkTicket = JSON.parse(
    (await env.DB.prepare(
      "select value from settings where key>='oauth:writer:' and key<'oauth:writer;' order by key limit 1",
    ).first<string>("value")) as string,
  );
  expect(sdkTicket).toMatchObject({ phase: "aborted", count: 0 });
  expect(sdkTicket.claim).toBeUndefined();
  expect((await writerGC(f.e)).outcome).toBe("root-collected");
  expect((await retirementHandoff(f.e)).outcome).toBe("empty");
  // Drainage is not deletion. Complete the actual pending cleanup before
  // preserving the original definitive empty-grants assertion.
  await settlePostCutoffDemand(f.e, f.user.id, "status");
  expect(await oauthApi(f.e).listUserGrants(f.user.id)).toMatchObject({
    items: [],
  });
});

it("drains the original SDK lifetime without opening the user or foreign client retirement", async () => {
  const f = await consent();
  const issued = await oauthApi(f.e).completeAuthorization({
    request: f.approved.request,
    userId: f.user.id,
    scope: f.approved.request.scope,
    props: { userId: f.user.id },
    metadata: {},
    revokeExistingGrants: false,
  });
  const grantId = (
    new URL(issued.redirectTo).searchParams.get("code") as string
  ).split(":")[1];
  const live = prepareOAuthWriterEnv(f.e);
  await oauthApi(live).revokeGrant(grantId, f.user.id);
  const original = JSON.parse(
    (await env.DB.prepare("select value from settings where key=?")
      .bind(`oauth:control:user:${f.user.id}`)
      .first<string>("value")) as string,
  );
  expect(original.producerKind).toBe("writer");
  await suspendForUserRetirement(f.e, f.user.id);
  const admission = await cutoffAdmission(f.e, f.user.id, "status");
  const userRef = `oauth:writer-ref:${original.producer}:user-retirement:${admission.owner}`;
  const refValue = await env.DB.prepare(
    "select value from settings where key=?",
  )
    .bind(userRef)
    .first<string>("value");
  expect(refValue).not.toBeNull();
  // An ordinary separate client retirement is a foreign closer. Neither
  // original request completion nor user drain may reopen its target.
  await env.DB.prepare(
    "insert into counters(key,n,day) values (?,0,'2000-01-01')",
  )
    .bind(`client:${f.client.clientId}`)
    .run();
  const clientAdmission = await withMaintenanceBudget(
    maintenanceBudget(f.e.DB, 47),
    () => beginUngrantedClientRetirement(f.e),
  );
  expect(clientAdmission).toMatchObject({
    admitted: true,
    value: { outcome: "closed" },
  });
  const clientBefore = JSON.parse(
    (await env.DB.prepare("select value from settings where key=?")
      .bind(`oauth:control:client:${f.client.clientId}`)
      .first<string>("value")) as string,
  );
  expect((await userDrain(f.e)).outcome).toBe("pending-original-lifetime");
  expect(await finishOAuthWriterRequest(live)).toMatchObject({
    complete: true,
  });
  expect((await userDrain(f.e)).outcome).toBe("producer-drained");
  expect((await userDrain(f.e)).outcome).toBe("writers-drained");
  const userAfter = JSON.parse(
    (await env.DB.prepare("select value from settings where key=?")
      .bind(`oauth:control:user:${f.user.id}`)
      .first<string>("value")) as string,
  );
  const clientAfter = JSON.parse(
    (await env.DB.prepare("select value from settings where key=?")
      .bind(`oauth:control:client:${f.client.clientId}`)
      .first<string>("value")) as string,
  );
  expect(userAfter).toMatchObject({
    phase: "closing",
    closingPurpose: "user-retirement",
    closer: admission.owner,
    generation: original.generation,
  });
  expect(clientAfter).toMatchObject({
    phase: "closing",
    closingPurpose: "retirement",
    closer: clientBefore.closer,
    generation: clientBefore.generation,
  });
  expect(userAfter.producer).toBeUndefined();
  expect(clientAfter.producer).toBeUndefined();
  expect(
    await env.DB.prepare("select value from settings where key=?")
      .bind(userRef)
      .first<string>("value"),
  ).toBe(refValue);
  expect((await writerGC(f.e)).outcome).toBe("retained");
  const parent = JSON.parse(
    (await env.DB.prepare("select value from settings where key=?")
      .bind(`oauth:user-retirement:${admission.owner}`)
      .first<string>("value")) as string,
  );
  expect(parent).toMatchObject({
    phase: "drained",
    incomingProducer: { family: "writer", owner: original.producer },
    producerProof: { family: "writer", phase: "committed" },
    parentHandoff: { state: "pending" },
  });
  let cleaned = false;
  for (let n = 0; n < 32; n++)
    if ((await userEffects(f.e)).outcome === "cleanup-complete") {
      cleaned = true;
      break;
    }
  expect(cleaned).toBe(true);
  let handed = false;
  for (let n = 0; n < 64; n++)
    if ((await userTerminal(f.e)).outcome === "handoff-released") {
      handed = true;
      break;
    }
  expect(handed).toBe(true);
  expect(
    JSON.parse(
      (await env.DB.prepare("select value from settings where key=?")
        .bind(`oauth:control:client:${f.client.clientId}`)
        .first<string>("value")) as string,
    ),
  ).toEqual(clientAfter);
  // The foreign client retirement still owns its own producer reference.
  expect((await writerGC(f.e)).outcome).toBe("retained");
});

it.each([
  ["receipt", "missing"],
  ["receipt", "null"],
  ["writer", "missing"],
  ["writer", "null"],
] as const)(
  "retains relevant unresolved user tickets for %s phase %s",
  async (family, phase) => {
    const f = await consent();
    let ticket: { key: string; value: string } | null;
    if (family === "receipt") {
      await beginAuthorizationReceipt(f.e, f.user, f.approved);
      ticket = await env.DB.prepare(
        "select key,value from settings where key>='oauth:receipt:' and key<'oauth:receipt;' order by key limit 1",
      ).first<{ key: string; value: string }>();
    } else {
      const issued = await oauthApi(f.e).completeAuthorization({
        request: f.approved.request,
        userId: f.user.id,
        scope: f.approved.request.scope,
        props: { userId: f.user.id },
        metadata: {},
        revokeExistingGrants: false,
      });
      const grantId = (
        new URL(issued.redirectTo).searchParams.get("code") as string
      ).split(":")[1];
      const live = prepareOAuthWriterEnv(f.e);
      await oauthApi(live).revokeGrant(grantId, f.user.id);
      expect(await finishOAuthWriterRequest(live)).toMatchObject({
        complete: true,
      });
      ticket = await env.DB.prepare(
        "select key,value from settings where key>='oauth:writer:' and key<'oauth:writer;' order by key limit 1",
      ).first<{ key: string; value: string }>();
    }
    if (!ticket) throw new Error("missing real canonical ticket fixture");
    const original = JSON.parse(ticket.value);
    await suspendForUserRetirement(f.e, f.user.id);
    const admission = await cutoffAdmission(f.e, f.user.id, "status");
    expect((await userDrain(f.e)).outcome).toBe("producer-drained");
    const rootKey = `oauth:user-retirement:${admission.owner}`;
    const rootBefore = await env.DB.prepare(
      "select value from settings where key=?",
    )
      .bind(rootKey)
      .first<string>("value");
    const root = JSON.parse(rootBefore as string);
    expect(original.userId).toBe(root.userId);
    expect(original.userGeneration).toBe(root.generation);
    const unresolved = { ...original };
    if (phase === "missing") delete unresolved.phase;
    else unresolved.phase = null;
    const unresolvedValue = JSON.stringify(unresolved);
    await env.DB.prepare("update settings set value=? where key=? and value=?")
      .bind(unresolvedValue, ticket.key, ticket.value)
      .run();
    // Independently exercise both scope conjuncts. These malformed-format
    // fixtures belong to another user or an older generation and must remain
    // untouched; a phase-IS-NULL OR outside the scope would select them too.
    const outOfScope: { key: string; value: string }[] = [];
    for (const dimension of ["user", "generation"] as const) {
      const owner = family === "writer" ? `w_${newId()}` : newId();
      const value = JSON.stringify({
        ...unresolved,
        owner,
        userId: dimension === "user" ? newId() : root.userId,
        userGeneration: dimension === "generation" ? newId() : root.generation,
      });
      const key =
        family === "writer"
          ? `oauth:writer:${owner}`
          : `oauth:receipt:${owner}`;
      await env.DB.prepare("insert into settings(key,value) values (?,?)")
        .bind(key, value)
        .run();
      outOfScope.push({ key, value });
    }
    expect((await userDrain(f.e)).outcome).toBe("pending-unresolved-ticket");
    expect(
      await env.DB.prepare("select value from settings where key=?")
        .bind(rootKey)
        .first<string>("value"),
    ).toBe(rootBefore);
    expect(
      await env.DB.prepare("select value from settings where key=?")
        .bind(ticket.key)
        .first<string>("value"),
    ).toBe(unresolvedValue);
    // Restore only this format fixture, then use canonical terminal handling.
    // Actual receipt abort and actual SDK committed states must stay excluded;
    // foreign-user / old-generation missing/null rows cannot block this owner.
    await env.DB.prepare("update settings set value=? where key=? and value=?")
      .bind(ticket.value, ticket.key, unresolvedValue)
      .run();
    if (family === "receipt")
      expect(await cancelAdmittedAuthorizationReceipt(f.e)).toMatchObject({
        examined: true,
        cancelled: true,
      });
    expect((await userDrain(f.e)).outcome).toBe("writers-drained");
    for (const row of outOfScope)
      expect(
        await env.DB.prepare("select value from settings where key=?")
          .bind(row.key)
          .first<string>("value"),
      ).toBe(row.value);
    expect(
      JSON.parse(
        (await env.DB.prepare("select value from settings where key=?")
          .bind(rootKey)
          .first<string>("value")) as string,
      ).parentHandoff,
    ).toEqual({ state: "pending" });
  },
);

it("keeps captured no-producer authority local to known user generation and never reports cleanup complete", async () => {
  const f = await consent();
  await suspendForUserRetirement(f.e, f.user.id);
  const admission = await cutoffAdmission(f.e, f.user.id, "status");
  expect((await userDrain(f.e)).outcome).toBe("producer-drained");
  expect((await userDrain(f.e)).outcome).toBe("writers-drained");
  const root = JSON.parse(
    (await env.DB.prepare("select value from settings where key=?")
      .bind(`oauth:user-retirement:${admission.owner}`)
      .first<string>("value")) as string,
  );
  expect(root).toMatchObject({
    phase: "drained",
    incomingProducer: null,
    producerProof: { family: "none", proof: "captured-none" },
    parentHandoff: { state: "pending" },
  });
  const budget = maintenanceBudget(f.e.DB, 40);
  expect(
    await withMaintenanceBudget(budget, () =>
      runAuthorizationMaintenanceStage(f.e, "user-close"),
    ),
  ).toMatchObject({ complete: false, localEmpty: true });
  expect(
    await env.DB.prepare("select value from settings where key=?")
      .bind(`oauth:user-retirement:${admission.owner}`)
      .first(),
  ).not.toBeNull();
});

it("does not lend post-cutoff authority to an active member or an identity reset shortcut", async () => {
  const f = await consent();
  expect(await cutoffAdmission(f.e, f.user.id, "status")).toMatchObject({
    outcome: "not-eligible",
    complete: false,
  });
  expect(await cutoffAdmission(f.e, f.user.id, "outbox")).toMatchObject({
    outcome: "not-eligible",
    complete: false,
  });
  expect(
    await env.DB.prepare(
      "select key from settings where key like 'oauth:user-retirement:%'",
    ).first(),
  ).toBeNull();
  expect(
    await env.DB.prepare("select key from settings where key=?")
      .bind(`oauth:control:user:${f.user.id}`)
      .first(),
  ).toBeNull();
  const budget = maintenanceBudget(f.e.DB, 29);
  await expect(
    withMaintenanceBudget(budget, () =>
      beginCutoffUserGrantRetirement(f.e, {
        userId: f.user.id,
        purpose: "identity-reset",
      } as never),
    ),
  ).rejects.toThrow();
  expect(budget.census.statements).toBe(0);
});

it.each([
  ["authorization_code", "in-place"],
  ["authorization_code", "replacement"],
  ["refresh_token", "in-place"],
  ["refresh_token", "replacement"],
] as const)(
  "keeps verified issuance primitives across %s callback %s props",
  async (target, mode) => {
    const f = await consent(),
      user = await getUserWithEpoch(f.e, f.user.id);
    if (!user) throw new Error("missing fixture user");
    const identity = {
      userId: f.user.id,
      issuedAt: Date.now(),
      sessionEpoch: user.sessionEpoch,
    };
    const original = await oauthApi(f.e).completeAuthorization({
      request: f.approved.request,
      userId: f.user.id,
      scope: f.approved.request.scope,
      metadata: { clientName: "Callback Agent" },
      props: {
        ...identity,
        clientName: "Callback Agent",
        originalCustom: "retained",
      },
    });
    const code = new URL(original.redirectTo).searchParams.get(
      "code",
    ) as string;
    const seen: Record<string, unknown>[] = [];
    let customized = false;
    const tokens = async (body: Record<string, string>) => {
      const e = prepareOAuthWriterEnv(f.e),
        ctx = createExecutionContext();
      const options = authServerOptions(e),
        canonical = options.tokenExchangeCallback;
      options.tokenExchangeCallback = async (input) => {
        await canonical?.(input);
        const props = input.props as Record<string, unknown>;
        seen.push(structuredClone(props));
        if (input.grantType !== target || customized) return;
        customized = true;
        // Ordinary supported callback customization, no transport/storage
        // fault, pause or race. Public props must remain mutable.
        const next = mode === "in-place" ? props : { ...props };
        Object.assign(next, {
          userId: "callback-user",
          issuedAt: -1,
          sessionEpoch: -1,
          clientName: "Customized Agent",
          customGrant: target,
        });
        return {
          newProps: next,
          accessTokenProps: { ...next, customToken: target },
          accessTokenTTL: 120,
          accessTokenScope: [...input.scope],
        };
      };
      const res = await new OAuthAuthorizationServer(options).fetch(
        new Request(`${APP}/oauth/token`, {
          method: "POST",
          headers: { "content-type": "application/x-www-form-urlencoded" },
          body: new URLSearchParams({ ...body, client_id: f.client.clientId }),
        }),
        e,
        oauthWriterExecutionContext(e, ctx),
      );
      expect(res.status).toBe(200);
      const result = (await res.json()) as {
        access_token: string;
        refresh_token: string;
        expires_in: number;
        token_type: string;
      };
      expect(result.token_type).toBe("bearer");
      expect(await finishOAuthWriterRequest(e)).toEqual({ complete: true });
      await waitOnExecutionContext(ctx);
      return result;
    };
    const readVerified = async (token: string) => {
      const e = prepareOAuthWriterEnv(f.e),
        ctx = createExecutionContext();
      const resource = new OAuthResourceServer({
        resourceMetadata: {
          resource: `${APP}/mcp`,
          authorization_servers: [APP],
        },
        validateToken: (store: Env) => (audience: string, token: string) =>
          authServer(store).validateToken(audience, token, store),
        handler: {
          fetch: async (_req, actual, context) => {
            const c = context as ExecutionContext & {
              props: typeof identity & Record<string, unknown>;
              auth: { token: string };
            };
            const valid = await checkOAuthWriterAccess(actual, {
              userId: c.props.userId,
              grantId: c.auth.token.split(":")[1] ?? null,
              issuedAt: c.props.issuedAt,
              sessionEpoch: c.props.sessionEpoch,
            });
            return valid === true
              ? Response.json(c.props)
              : new Response(null, { status: 401 });
          },
        },
      });
      const res = await resource.fetch(
        new Request(`${APP}/mcp`, {
          headers: { authorization: `Bearer ${token}` },
        }),
        e,
        oauthWriterExecutionContext(e, ctx),
      );
      expect(res.status).toBe(200);
      const value = await res.json();
      expect(await finishOAuthWriterRequest(e)).toEqual({ complete: true });
      await waitOnExecutionContext(ctx);
      return value;
    };
    const first = await tokens({
      grant_type: "authorization_code",
      code,
      redirect_uri: REDIRECT,
      code_verifier: f.proof.verifier,
    });
    expect(await readVerified(first.access_token)).toMatchObject({
      ...identity,
      originalCustom: "retained",
      ...(target === "authorization_code"
        ? {
            customGrant: target,
            customToken: target,
            clientName: "Customized Agent",
          }
        : {}),
    });
    if (target === "authorization_code") expect(first.expires_in).toBe(120);
    const second = await tokens({
      grant_type: "refresh_token",
      refresh_token: first.refresh_token,
    });
    expect(await readVerified(second.access_token)).toMatchObject({
      ...identity,
      originalCustom: "retained",
      customGrant: target,
      clientName: "Customized Agent",
      ...(target === "refresh_token" ? { customToken: target } : {}),
    });
    if (target === "refresh_token") expect(second.expires_in).toBe(120);
    const third = await tokens({
      grant_type: "refresh_token",
      refresh_token: second.refresh_token,
    });
    expect(await readVerified(third.access_token)).toMatchObject({
      ...identity,
      originalCustom: "retained",
      customGrant: target,
      clientName: "Customized Agent",
    });
    expect(seen).toHaveLength(3);
    for (const props of seen) expect(props).toMatchObject(identity);
    expect(seen[2]).toMatchObject({
      customGrant: target,
      originalCustom: "retained",
    });
  },
);

it("enrolls real code refresh rotation and revoke under one canonical request lifetime", async () => {
  const f = await consent();
  const current = await getUserWithEpoch(f.e, f.user.id);
  const issuedAt = Date.now();
  const original = await oauthApi(f.e).completeAuthorization({
    request: f.approved.request,
    userId: f.user.id,
    scope: f.approved.request.scope,
    metadata: { clientName: "Receipt Agent" },
    props: {
      userId: f.user.id,
      clientName: "Receipt Agent",
      issuedAt,
      sessionEpoch: current?.sessionEpoch,
    },
  });
  const code = new URL(original.redirectTo).searchParams.get("code") as string;
  const grantId = code.split(":")[1];
  await env.DB.prepare(
    "update oauth_kv set value=json_set(value,'$.registrationExpiresAt',?) where key=?",
  )
    .bind(Math.floor(Date.now() / 1000) + 86400, `client:${f.client.clientId}`)
    .run();
  const token = async (body: Record<string, string>) => {
    const e = prepareOAuthWriterEnv(f.e),
      ctx = createExecutionContext();
    const response = await authServer(e).fetch(
      new Request(`${APP}/oauth/token`, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ ...body, client_id: f.client.clientId }),
      }),
      e,
      oauthWriterExecutionContext(e, ctx),
    );
    expect(response.status).toBe(200);
    const value = (await response.json()) as {
      access_token: string;
      refresh_token: string;
    };
    expect(await finishOAuthWriterRequest(e)).toEqual({ complete: true });
    await waitOnExecutionContext(ctx);
    return value;
  };
  const first = await token({
    grant_type: "authorization_code",
    code,
    redirect_uri: REDIRECT,
    code_verifier: f.proof.verifier,
  });
  const second = await token({
    grant_type: "refresh_token",
    refresh_token: first.refresh_token,
  });
  expect(second.access_token).not.toBe(first.access_token);
  // The public ClientInfo summary intentionally omits the TTL stamp.
  const client = await oauthEnv(f.e).OAUTH_KV.get<{
    registrationExpiresAt: number;
  }>(`client:${f.client.clientId}`, "json");
  expect(client?.registrationExpiresAt).toBeGreaterThan(
    Math.floor(Date.now() / 1000) + 86400,
  );
  const verifiedAccess = async () => {
    const e = prepareOAuthWriterEnv(f.e),
      ctx = createExecutionContext();
    const provider = new OAuthResourceServer({
      resourceMetadata: {
        resource: `${APP}/mcp`,
        authorization_servers: [APP],
      },
      validateToken: (store: Env) => (audience: string, token: string) =>
        authServer(store).validateToken(audience, token, store),
      handler: {
        fetch: async (_req, actual, context) => {
          const c = context as ExecutionContext & {
            props?: {
              userId: string;
              issuedAt: number;
              sessionEpoch: number;
            };
            auth?: { token: string };
          };
          const id = c.auth?.token?.split(":")[1] ?? null;
          const allowed = await checkOAuthWriterAccess(actual, {
            userId: c.props?.userId ?? "",
            grantId: id,
            issuedAt: c.props?.issuedAt,
            sessionEpoch: c.props?.sessionEpoch,
          });
          return new Response(null, { status: allowed === true ? 200 : 401 });
        },
      },
    });
    const res = await provider.fetch(
      new Request(`${APP}/mcp`, {
        headers: { authorization: `Bearer ${second.access_token}` },
      }),
      e,
      oauthWriterExecutionContext(e, ctx),
    );
    expect(await finishOAuthWriterRequest(e)).toEqual({ complete: true });
    await waitOnExecutionContext(ctx);
    return res.status;
  };
  expect(await verifiedAccess()).toBe(200);
  await env.DB.prepare(
    "update users set session_epoch=session_epoch+1 where id=?",
  )
    .bind(f.user.id)
    .run();
  expect(await verifiedAccess()).toBe(401);
  const deniedEnv = prepareOAuthWriterEnv(f.e),
    deniedCtx = createExecutionContext();
  const denied = await authServer(deniedEnv).fetch(
    new Request(`${APP}/oauth/token`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        client_id: f.client.clientId,
        grant_type: "refresh_token",
        refresh_token: second.refresh_token,
      }),
    }),
    deniedEnv,
    oauthWriterExecutionContext(deniedEnv, deniedCtx),
  );
  expect(denied.status).toBe(400);
  expect(await finishOAuthWriterRequest(deniedEnv)).toMatchObject({
    complete: false,
    error: expect.any(Error),
  });
  await waitOnExecutionContext(deniedCtx);
  await env.DB.prepare("update users set session_epoch=? where id=?")
    .bind(current?.sessionEpoch, f.user.id)
    .run();
  await token({
    grant_type: "refresh_token",
    refresh_token: second.refresh_token,
  });
  const e = prepareOAuthWriterEnv(f.e);
  await oauthApi(e).revokeGrant(grantId, f.user.id);
  expect(await finishOAuthWriterRequest(e)).toEqual({ complete: true });
  const roots = await env.DB.prepare(
    "select value from settings where key like 'oauth:writer:%'",
  ).all<{ value: string }>();
  expect(roots.results.map((row) => JSON.parse(row.value).kind).sort()).toEqual(
    ["authorization-code", "grant-revoke", "refresh", "refresh", "refresh"],
  );
  expect(
    roots.results.every((row) =>
      ["committed", "aborted"].includes(JSON.parse(row.value).phase),
    ),
  ).toBe(true);
  expect(
    roots.results
      .map((row) => JSON.parse(row.value))
      .filter((row) => row.phase === "aborted"),
  ).toEqual([expect.objectContaining({ kind: "refresh", count: 0 })]);
  const effects = await env.DB.prepare(
    "select value from settings where key like 'oauth:writer-effect:%'",
  ).all<{ value: string }>();
  expect(effects.results.length).toBeGreaterThan(4);
  expect(
    effects.results.every((row) => JSON.parse(row.value).phase === "definite"),
  ).toBe(true);
  expect(
    await env.DB.prepare(
      "select count(*) as n from settings where key like 'oauth:control:%' and json_type(value,'$.producer') is not null",
    ).first("n"),
  ).toBe(0);
});

it.each(["kv", "dual", "d1"])(
  "collects only settled SDK metadata while preserving the actual %s client",
  async (mode) => {
    const raw = {
      ...env,
      OAUTH_STORE: mode,
      // Native D1 installation, not a KV-bound installation with an
      // unproven copy. KV and dual exercise the real KV binding above.
      OAUTH_KV: mode === "d1" ? undefined : env.OAUTH_KV,
    };
    const e = prepareOAuthWriterEnv(raw);
    const client = await oauthApi(e).createClient({
      clientName: "GC ordinary mode",
      redirectUris: [REDIRECT],
      grantTypes: ["authorization_code"],
      responseTypes: ["code"],
      tokenEndpointAuthMethod: "none",
    });
    const root = await env.DB.prepare(
      "select value from settings where key>='oauth:writer:' and key<'oauth:writer;' and json_extract(value,'$.clientId')=?",
    )
      .bind(client.clientId)
      .first<string>("value");
    expect(JSON.parse(root as string)).toMatchObject({
      kind: "client-create",
      phase: "writing",
      count: 1,
    });
    expect((await writerGC(raw)).outcome).toBe("empty");
    expect(await finishOAuthWriterRequest(e)).toEqual({ complete: true });
    expect((await writerGC(raw)).outcome).toBe("effect-collected");
    expect((await writerGC(raw)).outcome).toBe("root-collected");
    expect(await oauthApi(raw).lookupClient(client.clientId)).toMatchObject({
      clientId: client.clientId,
      clientName: "GC ordinary mode",
    });
    expect(
      await env.DB.prepare("select value from settings where key=?")
        .bind(`oauth:writer:${JSON.parse(root as string).owner}`)
        .first(),
    ).toBeNull();
  },
);

it("recovers a settled DCR handoff from its exact positive effect without reminting", async () => {
  const f = await consent(),
    e = prepareOAuthWriterEnv(f.e),
    ctx = createExecutionContext();
  const response = await authServer(e).fetch(
    new Request(`${APP}/oauth/register`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        client_name: "Recover original DCR",
        redirect_uris: [REDIRECT],
        token_endpoint_auth_method: "none",
      }),
    }),
    e,
    oauthWriterExecutionContext(e, ctx),
  );
  expect(response.status).toBe(201);
  const client = (await response.json()) as { client_id: string };
  const read = () =>
    env.DB.prepare(
      "select value from settings where key like 'oauth:writer:%' and json_extract(value,'$.clientId')=?",
    )
      .bind(client.client_id)
      .first<string>("value");
  const initial = JSON.parse((await read()) as string);
  const stored = await oauthApi(e).lookupClient(client.client_id);
  const stages: string[] = [];
  const frame = async () => {
    const budget = maintenanceBudget(f.e.DB, 47),
      result = await withMaintenanceBudget(budget, () =>
        recoverSettledOAuthWriter(f.e),
      );
    expect(result.admitted).toBe(true);
    if (!result.admitted)
      throw new Error("ordinary recovery admission refused");
    expect(result.value.error).toBeUndefined();
    stages.push(result.value.outcome);
    expect(budget.census.rejected).toBe(0);
    expect(budget.held).toBe(0);
    expect(budget.census.statements).toBeLessThanOrEqual(47);
    return result.value;
  };
  // A provider return is not the original full-lifetime witness.
  expect((await frame()).outcome).toBe("pending-original-lifetime");
  expect(await read()).toBe(JSON.stringify(initial));
  // The original finisher detects the still-missing OA tracking handoff.
  // No transport rejection, paused storage, clock jump or parallel worker.
  expect(await finishOAuthWriterRequest(e)).toMatchObject({ complete: false });
  await waitOnExecutionContext(ctx);
  expect(JSON.parse((await read()) as string)).toMatchObject({
    phase: "unknown",
    lifetimeSettled: true,
    count: 1,
  });
  expect((await frame()).outcome).toBe("closed-owned-generation");
  expect((await frame()).outcome).toBe("effect-proven");
  // A later day's ordinary tracking may already have committed while this
  // original response handoff was still outstanding. Do not rewind its cap.
  const previousCap = await env.DB.prepare(
    "select n,day from counters where key='oauth_register'",
  ).first<{ n: number; day: string }>();
  const laterDay = new Date(Date.now() + 86_400_000).toISOString().slice(0, 10);
  await env.DB.prepare(
    "insert into counters(key,n,day) values ('oauth_register',7,?) on conflict(key) do update set n=excluded.n,day=excluded.day",
  )
    .bind(laterDay)
    .run();
  expect((await frame()).outcome).toBe("positive-owned-interrupted");
  expect(
    await env.DB.prepare(
      "select n,day from counters where key='oauth_register'",
    ).first(),
  ).toEqual({ n: 7, day: laterDay });
  if (previousCap)
    await env.DB.prepare(
      "update counters set n=?,day=? where key='oauth_register'",
    )
      .bind(previousCap.n, previousCap.day)
      .run();
  else
    await env.DB.prepare(
      "delete from counters where key='oauth_register'",
    ).run();
  const terminal = JSON.parse((await read()) as string);
  expect(terminal).toMatchObject({
    phase: "interrupted",
    recovery: { count: 1, checked: 1, complete: true },
    clientGeneration: initial.clientGeneration,
  });
  expect(await oauthApi(f.e).lookupClient(client.client_id)).toEqual(stored);
  expect(
    await env.DB.prepare("select value from settings where key=?")
      .bind(`oauth:writer-proof:${initial.owner}:registered`)
      .first<string>("value"),
  ).toBe(
    JSON.stringify({
      v: 1,
      owner: initial.owner,
      clientId: client.client_id,
      day: initial.registrationDay,
      kind: "registered",
    }),
  );
  expect(
    await env.DB.prepare("select count(*) as n from settings where key like ?")
      .bind(`oauth:writer-ref:${initial.owner}:%`)
      .first("n"),
  ).toBe(0);
  expect(
    JSON.parse(
      (await env.DB.prepare("select value from settings where key=?")
        .bind(`oauth:control:client:${client.client_id}`)
        .first<string>("value")) as string,
    ),
  ).toMatchObject({ phase: "open", generation: initial.clientGeneration });
  expect((await writerGC(f.e)).outcome).toBe("effect-collected");
  const afterChild = JSON.parse((await read()) as string);
  expect(afterChild).toMatchObject({
    phase: "interrupted",
    count: 1,
    gc: { v: 1, removed: 1 },
  });
  expect(
    await env.DB.prepare("select 1 from settings where key=?")
      .bind(`oauth:writer-proof:${initial.owner}:registered`)
      .first(),
  ).not.toBeNull();
  expect((await writerGC(f.e)).outcome).toBe("root-collected");
  expect(await read()).toBeNull();
  expect(
    await env.DB.prepare("select value from settings where key=?")
      .bind(`oauth:writer-proof:${initial.owner}:registered`)
      .first(),
  ).toBeNull();
  expect(await oauthApi(f.e).lookupClient(client.client_id)).toEqual(stored);
  const empty = await withMaintenanceBudget(maintenanceBudget(f.e.DB, 35), () =>
    runAuthorizationMaintenanceStage(f.e, "writer-gc"),
  );
  expect(empty).toMatchObject({
    stage: "writer-gc",
    admitted: true,
    complete: false,
    localEmpty: true,
    progress: { outcome: "empty" },
  });
});

it("keeps DCR owned through original daily tracking and postresponse tasks", async () => {
  const f = await consent(),
    e = prepareOAuthWriterEnv(f.e),
    ctx = createExecutionContext();
  const response = await authServer(e).fetch(
    new Request(`${APP}/oauth/register`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        client_name: "Lifecycle DCR",
        redirect_uris: [REDIRECT],
        token_endpoint_auth_method: "none",
      }),
    }),
    e,
    oauthWriterExecutionContext(e, ctx),
  );
  expect(response.status).toBe(201);
  const client = (await response.clone().json()) as { client_id: string };
  const root = await env.DB.prepare(
    "select value from settings where key like 'oauth:writer:%' and json_extract(value,'$.clientId')=?",
  )
    .bind(client.client_id)
    .first<string>("value");
  expect(JSON.parse(root as string).phase).toBe("writing");
  expect((await writerGC(f.e)).outcome).toBe("empty");
  expect(
    await env.DB.prepare(
      "select value from settings where key like 'oauth:writer:%' and json_extract(value,'$.clientId')=?",
    )
      .bind(client.client_id)
      .first<string>("value"),
  ).toBe(root);
  await trackRegisteredClient(e, response);
  const count = await env.DB.prepare(
    "select n from counters where key='oauth_register'",
  ).first("n");
  // Same positive owner proof is idempotent without incrementing the cap.
  await trackRegisteredClient(e, response);
  expect(
    await env.DB.prepare(
      "select n from counters where key='oauth_register'",
    ).first("n"),
  ).toBe(count);
  // Sequential close while the real request still owns the stored client.
  // No paused storage, injected rejection, clock wait or parallel fixture.
  await env.DB.prepare(
    "update counters set day='2000-01-01' where key=? and n=0",
  )
    .bind(`client:${client.client_id}`)
    .run();
  const admission = await withMaintenanceBudget(
    maintenanceBudget(f.e.DB, 47),
    () => beginUngrantedClientRetirement(f.e),
  );
  expect(admission.admitted && admission.value.outcome).toBe("closed");
  const parentRow = await env.DB.prepare(
    "select key,value from settings where key>='oauth:retirement:' and key<'oauth:retirement;' and json_extract(value,'$.clientId')=?",
  )
    .bind(client.client_id)
    .first<{ key: string; value: string }>();
  if (!parentRow) throw new Error("missing original retirement parent");
  expect(JSON.parse(parentRow.value)).toMatchObject({
    incomingProducer: {
      family: "writer",
      owner: JSON.parse(root as string).owner,
    },
    parentHandoff: { state: "pending" },
  });
  expect(await finishOAuthWriterRequest(e)).toEqual({ complete: true });
  await waitOnExecutionContext(ctx);
  expect(
    await env.DB.prepare("select n from counters where key=?")
      .bind(`client:${client.client_id}`)
      .first("n"),
  ).toBe(0);
  const before = JSON.parse(
    (await env.DB.prepare("select value from settings where key=?")
      .bind(`oauth:control:client:${client.client_id}`)
      .first<string>("value")) as string,
  );
  expect(before.producerKind).toBe("writer");
  expect((await writerGC(f.e)).outcome).toBe("retained");
  const budget = maintenanceBudget(f.e.DB, 47);
  const drained = await withMaintenanceBudget(budget, () =>
    advanceUngrantedClientRetirement(f.e),
  );
  expect(drained.admitted && drained.value.outcome).toBe("producer-drained");
  expect(budget.census.statements).toBeLessThanOrEqual(47);
  expect(budget.held).toBe(0);
  console.info("sdk_writer_retirement_census", JSON.stringify(budget.census));
  expect((await writerGC(f.e)).outcome).toBe("retained");
  await markClientGranted(f.e, client.client_id);
  const cancelled = await withMaintenanceBudget(
    maintenanceBudget(f.e.DB, 47),
    () => advanceUngrantedClientRetirement(f.e),
  );
  expect(cancelled.admitted && cancelled.value.outcome).toBe("cancelled");
  const after = JSON.parse(
    (await env.DB.prepare("select value from settings where key=?")
      .bind(`oauth:control:client:${client.client_id}`)
      .first<string>("value")) as string,
  );
  expect(after.phase).toBe("open");
  expect(after.generation).toBe(before.generation);
  expect(after.producer).toBeUndefined();
  const terminalWriter = await env.DB.prepare(
    "select value from settings where key=?",
  )
    .bind(`oauth:writer:${JSON.parse(root as string).owner}`)
    .first<string>("value");
  expect((await writerGC(f.e)).outcome).toBe("reference-collected");
  const parentCheckpoint = await env.DB.prepare(
    "select value from settings where key=?",
  )
    .bind(parentRow.key)
    .first<string>("value");
  expect(JSON.parse(parentCheckpoint as string).parentHandoff).toEqual({
    state: "released",
    phase: "committed",
    proof: await jsonDigest(JSON.parse(terminalWriter as string)),
  });
  expect((await writerGC(f.e)).outcome).toBe("effect-collected");
  expect((await writerGC(f.e)).outcome).toBe("root-collected");
  expect(
    await env.DB.prepare("select value from settings where key=?")
      .bind(parentRow.key)
      .first<string>("value"),
  ).toBe(parentCheckpoint);
  expect((await parentGC(f.e)).outcome).toBe("collection-checkpointed");
  expect((await parentGC(f.e)).outcome).toBe("root-collected");
  expect(
    await env.DB.prepare("select value from settings where key=?")
      .bind(parentRow.key)
      .first(),
  ).toBeNull();
  expect(await oauthApi(f.e).lookupClient(client.client_id)).not.toBeNull();
});

it("retries the exact nonproducing SDK ticket without blocking later legitimate updates", async () => {
  const f = await consent(),
    first = prepareOAuthWriterEnv(f.e);
  await oauthApi(first).updateClient(f.client.clientId, {
    clientName: "First",
  });
  const second = prepareOAuthWriterEnv(f.e);
  await expect(
    oauthApi(second).updateClient(f.client.clientId, { clientName: "Second" }),
  ).rejects.toThrow();
  expect(await finishOAuthWriterRequest(second)).toEqual({
    complete: false,
    outcome: "queued",
  });
  const queued = await env.DB.prepare(
    "select key,value from settings where key like 'oauth:writer:%' and json_extract(value,'$.phase')='admitted'",
  ).first<{ key: string; value: string }>();
  expect(queued).not.toBeNull();
  expect(JSON.parse(queued?.value as string).count).toBe(0);
  expect(await finishOAuthWriterRequest(first)).toEqual({ complete: true });
  const retry = prepareOAuthWriterEnv(f.e);
  await oauthApi(retry).updateClient(f.client.clientId, {
    clientName: "Second",
  });
  expect(await finishOAuthWriterRequest(retry)).toEqual({ complete: true });
  expect(
    JSON.parse(
      (await env.DB.prepare("select value from settings where key=?")
        .bind(queued?.key)
        .first<string>("value")) as string,
    ).phase,
  ).toBe("committed");
  const later = prepareOAuthWriterEnv(f.e);
  await oauthApi(later).updateClient(f.client.clientId, {
    clientName: "Third",
  });
  expect(await finishOAuthWriterRequest(later)).toEqual({ complete: true });
  expect(
    (await oauthApi(f.e).lookupClient(f.client.clientId))?.clientName,
  ).toBe("Third");
});

it("atomically queues overlapping targets and converges sequential producers without consuming retained replies", async () => {
  const f = await consent(),
    g = await consent();
  const a = await beginAuthorizationReceipt(f.e, f.user, f.approved);
  const b = await beginAuthorizationReceipt(f.e, f.user, g.approved);
  const c = await beginAuthorizationReceipt(f.e, g.user, g.approved);
  const claim = (cap: Parameters<typeof claimAuthorizationProducer>[0]) => {
    const budget = maintenanceBudget(f.e.DB, 47);
    return withMaintenanceBudget(budget, async () => {
      const result = await claimAuthorizationProducer(cap);
      expect(budget.census.statements).toBeLessThanOrEqual(47);
      return result;
    });
  };
  expect((await claim(a)).claimed).toBe(true);
  expect(await claim(b)).toEqual({ claimed: false, outcome: "queued" });
  // B shares A's user, but must not hold g's client while waiting. C can
  // obtain both of its targets: this is not merely a pair-specific lock.
  expect((await claim(c)).claimed).toBe(true);
  for (let n = 0; n < 3; n++) {
    const scan = await withMaintenanceBudget(
      maintenanceBudget(f.e.DB, 47),
      () => maintainAuthorizationReceipts(f.e),
    );
    expect(scan.complete).toBe(false);
    expect(scan.outcome).toBe("retained");
  }
  const queued = JSON.parse(
    (await env.DB.prepare(
      "select value from settings where key like 'oauth:receipt:%' and json_extract(value,'$.userId')=? and json_extract(value,'$.clientId')=?",
    )
      .bind(f.user.id, g.client.clientId)
      .first<string>("value")) as string,
  );
  expect(queued.phase).toBe("admitted");
  expect(queued.operation).toBeUndefined();
  expect(queued.producer).toBeUndefined();
  const complete = async (
    cap: typeof a,
    userId: string,
    approved: typeof f.approved,
  ) => {
    const issued = await completeAuthorizationWithReceipt(cap, {
      request: approved.request,
      userId,
      scope: approved.request.scope,
      metadata: { clientName: "Receipt Agent" },
      props: { userId, clientName: "Receipt Agent", issuedAt: Date.now() },
    });
    await commitAuthorizationReceipt(cap, { clientName: "Receipt Agent" });
    return issued;
  };
  const first = await complete(a, f.user.id, f.approved);
  expect(await claim(b)).toEqual({ claimed: false, outcome: "queued" });
  await complete(c, g.user.id, g.approved);
  expect((await claim(b)).claimed).toBe(true);
  const last = await complete(b, f.user.id, g.approved);
  // Original handoff references were intentionally not consumed. A lost
  // reply cannot hold the producer gate forever or authorize another mint.
  expect(
    await env.DB.prepare(
      "select count(*) n from settings where key like 'oauth:receipt-ref:%:handoff'",
    ).first("n"),
  ).toBe(3);
  expect(
    (await oauthApi(f.e).listUserGrants(f.user.id)).items
      .map((grant) => grant.id)
      .sort(),
  ).toEqual([first.grantId, last.grantId].sort());
  expect(
    await env.DB.prepare(
      "select count(*) n from settings where key like 'oauth:control:%' and (json_extract(value,'$.producer') is not null or json_extract(value,'$.phase')!='open')",
    ).first("n"),
  ).toBe(0);
});

it("resumes only positively nonproducing same-request admissions and fences the old capabilities", async () => {
  const f = await consent();
  const blocker = await beginAuthorizationReceipt(f.e, f.user, f.approved);
  const options = {
    request: f.approved.request,
    userId: f.user.id,
    scope: f.approved.request.scope,
    metadata: { clientName: "Receipt Agent" },
    props: {
      userId: f.user.id,
      clientName: "Receipt Agent",
      issuedAt: Date.now(),
    },
  };
  await completeAuthorizationWithReceipt(blocker, options);
  const original = await beginAuthorizationReceipt(f.e, f.user, f.approved);
  expect(await claimAuthorizationProducer(original)).toEqual({
    claimed: false,
    outcome: "queued",
  });
  await expect(
    resumeQueuedAuthorizationReceipt(f.e, f.user, {
      ...f.approved,
      request: { ...f.approved.request, state: "different-approved-request" },
    }),
  ).rejects.toThrow();
  const recovered = await resumeQueuedAuthorizationReceipt(
    f.e,
    f.user,
    f.approved,
  );
  await expect(claimAuthorizationProducer(original)).rejects.toThrow();
  expect(await claimAuthorizationProducer(recovered)).toEqual({
    claimed: false,
    outcome: "queued",
  });
  await commitAuthorizationReceipt(blocker, { clientName: "Receipt Agent" });
  expect((await claimAuthorizationProducer(recovered)).claimed).toBe(true);
  expect((await reconcileAuthorizationProducer(recovered)).claimed).toBe(true);
  // A positive admitted root with no operation can survive process loss.
  // Rotating its exact value makes the former producer's writing CAS lose.
  const admitted = await resumeQueuedAuthorizationReceipt(
    f.e,
    f.user,
    f.approved,
  );
  expect((await reconcileAuthorizationProducer(recovered)).outcome).toBe(
    "pending",
  );
  await expect(
    completeAuthorizationWithReceipt(recovered, options),
  ).rejects.toThrow();
  const produced = await completeAuthorizationWithReceipt(admitted, options);
  // A provider return is NOT an admission continuation or permission to mint
  // another code after a lost original response.
  await expect(
    resumeQueuedAuthorizationReceipt(f.e, f.user, f.approved),
  ).rejects.toThrow();
  await commitAuthorizationReceipt(admitted, { clientName: "Receipt Agent" });
  expect(
    (await oauthApi(f.e).listUserGrants(f.user.id)).items.map(
      (grant) => grant.id,
    ),
  ).toEqual([produced.grantId]);
});

it("keeps local empty and queued stages incomplete at the owned ledger boundary", async () => {
  const f = await consent();
  const emptyBudget = maintenanceBudget(f.e.DB);
  const empty = await withMaintenanceBudget(emptyBudget, () =>
    runAuthorizationMaintenanceStage(f.e, "receipt"),
  );
  expect(empty.complete).toBe(false);
  expect(empty.localEmpty).toBe(true);
  expect(emptyBudget.census.operationFailures).toBe(0);
  const owner = await beginAuthorizationReceipt(f.e, f.user, f.approved);
  expect((await claimAuthorizationProducer(owner)).claimed).toBe(true);
  const pendingBudget = maintenanceBudget(f.e.DB);
  const pending = await withMaintenanceBudget(pendingBudget, () =>
    runAuthorizationMaintenanceStage(f.e, "receipt"),
  );
  expect(pending.complete).toBe(false);
  expect(pending.localEmpty).toBe(false);
  expect(pending.progress?.outcome).toBe("retained");
  expect(pendingBudget.census.operationFailures).toBe(0);
});

it("closes real client retirement, drains a positive producer, cancels queued work and keeps a granted client", async () => {
  const f = await consent(),
    receipt = await beginAuthorizationReceipt(f.e, f.user, f.approved);
  const issuedAt = Date.now();
  const issued = await completeAuthorizationWithReceipt(receipt, {
    request: f.approved.request,
    userId: f.user.id,
    scope: f.approved.request.scope,
    metadata: { clientName: "Receipt Agent" },
    props: { userId: f.user.id, clientName: "Receipt Agent", issuedAt },
  });
  const queued = await beginAuthorizationReceipt(f.e, f.user, f.approved);
  expect((await claimAuthorizationProducer(queued)).outcome).toBe("queued");
  await env.DB.prepare(
    "insert into counters(key,n,day) values (?,0,'2000-01-01') on conflict(key) do update set n=0,day=excluded.day",
  )
    .bind(`client:${f.client.clientId}`)
    .run();
  const epoch = await getUserWithEpoch(f.e, f.user.id);
  if (!epoch) throw new Error("missing member epoch");
  const access = {
    userId: f.user.id,
    grantId: issued.grantId,
    issuedAt,
  };
  expect(await checkAuthorizationAccess(f.e, access)).toBe(true);
  const before = await env.DB.prepare("select value from settings where key=?")
    .bind(`oauth:control:client:${f.client.clientId}`)
    .first<string>("value");
  const start = await withMaintenanceBudget(maintenanceBudget(f.e.DB, 47), () =>
    beginUngrantedClientRetirement(f.e),
  );
  expect(start.admitted && start.value.outcome).toBe("closed");
  expect(await checkAuthorizationAccess(f.e, access)).toBe(false);
  await expect(
    beginAuthorizationReceipt(f.e, f.user, f.approved),
  ).rejects.toThrow();
  const outcomes = [];
  for (let n = 0; n < 4; n++) {
    resetOAuthStoreMarkers();
    const budget = maintenanceBudget(f.e.DB, 47);
    const step = await withMaintenanceBudget(budget, () =>
      advanceUngrantedClientRetirement(f.e),
    );
    expect(step.admitted).toBe(true);
    if (!step.admitted) throw new Error("retirement not admitted");
    expect(
      "error" in step.value ? step.value.error : undefined,
    ).toBeUndefined();
    expect(step.value.complete).toBe(false);
    expect(step.value.checkpointed).toBe(true);
    expect(budget.census.statements).toBeLessThanOrEqual(47);
    expect(budget.census.rejected).toBe(0);
    expect(budget.held).toBe(0);
    outcomes.push(step.value.outcome);
  }
  expect(outcomes).toEqual([
    "producer-committed",
    "producer-drained",
    "queued-cancelled",
    "cancelled",
  ]);
  expect(await checkAuthorizationAccess(f.e, access)).toBe(true);
  const after = JSON.parse(
    (await env.DB.prepare("select value from settings where key=?")
      .bind(`oauth:control:client:${f.client.clientId}`)
      .first<string>("value")) as string,
  );
  expect(after.generation).toBe(JSON.parse(before as string).generation);
  expect(after.phase).toBe("open");
  expect(after.producer).toBeUndefined();
  expect(await oauthApi(f.e).lookupClient(f.client.clientId)).not.toBeNull();
  expect(
    await env.DB.prepare("select n from counters where key=?")
      .bind(`client:${f.client.clientId}`)
      .first("n"),
  ).toBe(1);
  await expect(claimAuthorizationProducer(queued)).rejects.toThrow();
  await env.DB.prepare(
    "update users set session_epoch=session_epoch+1 where id=?",
  )
    .bind(f.user.id)
    .run();
  expect(await checkAuthorizationAccess(f.e, access)).toBe(false);
  await env.DB.prepare("update users set session_epoch=? where id=?")
    .bind(epoch.sessionEpoch, f.user.id)
    .run();
  await env.DB.prepare("update users set restricted_manual=1 where id=?")
    .bind(f.user.id)
    .run();
  expect(await checkAuthorizationAccess(f.e, access)).toBe(false);
  await env.DB.prepare("update users set restricted_manual=0 where id=?")
    .bind(f.user.id)
    .run();
  await env.DB.prepare(
    "update settings set value=json_set(value,'$.generation',?,'$.legacyAllowed',json('false')) where key=?",
  )
    .bind(newId(), `oauth:control:client:${f.client.clientId}`)
    .run();
  expect(await checkAuthorizationAccess(f.e, access)).toBe(false);
});

it("cancels a never-producing admitted owner only under true retirement and leaves deletion as unfinished work", async () => {
  const f = await consent(),
    receipt = await beginAuthorizationReceipt(f.e, f.user, f.approved);
  expect((await claimAuthorizationProducer(receipt)).claimed).toBe(true);
  await env.DB.prepare(
    "insert into counters(key,n,day) values (?,0,'2000-01-01') on conflict(key) do update set n=0,day=excluded.day",
  )
    .bind(`client:${f.client.clientId}`)
    .run();
  const started = await withMaintenanceBudget(
    maintenanceBudget(f.e.DB, 47),
    () => beginUngrantedClientRetirement(f.e),
  );
  expect(started.admitted && started.value.outcome).toBe("closed");
  const drainBudget = maintenanceBudget(f.e.DB, 47);
  const drained = await withMaintenanceBudget(drainBudget, () =>
    advanceUngrantedClientRetirement(f.e),
  );
  expect(drained.admitted && drained.value.outcome).toBe("producer-drained");
  expect(drainBudget.census.rejected).toBe(0);
  const budget = maintenanceBudget(f.e.DB, 47);
  const ready = await withMaintenanceBudget(budget, () =>
    advanceUngrantedClientRetirement(f.e),
  );
  expect(ready.admitted && ready.value.outcome).toBe("ready");
  expect(budget.census.rejected).toBe(0);
  expect(budget.held).toBe(0);
  await expect(
    completeAuthorizationWithReceipt(receipt, {
      request: f.approved.request,
      userId: f.user.id,
      scope: f.approved.request.scope,
      metadata: {},
      props: {
        userId: f.user.id,
        clientName: "Receipt Agent",
        issuedAt: Date.now(),
      },
    }),
  ).rejects.toThrow();
  expect(await oauthApi(f.e).lookupClient(f.client.clientId)).not.toBeNull();
  expect((await oauthApi(f.e).listUserGrants(f.user.id)).items).toEqual([]);
  expect(
    await env.DB.prepare(
      "select json_extract(value,'$.phase') as phase from settings where key like 'oauth:retirement:%'",
    ).first("phase"),
  ).toBe("ready-to-delete");
  await expect(
    beginAuthorizationReceipt(f.e, f.user, f.approved),
  ).rejects.toThrow();
});

it("retains a positive receipt ref until an atomic terminal parent handoff survives receipt GC", async () => {
  const f = await consent(),
    receipt = await beginAuthorizationReceipt(f.e, f.user, f.approved);
  await completeAuthorizationWithReceipt(receipt, {
    request: f.approved.request,
    userId: f.user.id,
    scope: f.approved.request.scope,
    metadata: { clientName: "Receipt Agent" },
    props: {
      userId: f.user.id,
      clientName: "Receipt Agent",
      issuedAt: Date.now(),
    },
  });
  const producer = await env.DB.prepare(
    "select key,value from settings where key>='oauth:receipt:' and key<'oauth:receipt;' order by key limit 1",
  ).first<{ key: string; value: string }>();
  if (!producer) throw new Error("missing actual receipt producer");
  const owner = JSON.parse(producer.value).owner;
  await env.DB.prepare(
    "insert into counters(key,n,day) values (?,0,'2000-01-01') on conflict(key) do update set n=0,day=excluded.day",
  )
    .bind(`client:${f.client.clientId}`)
    .run();
  const start = await withMaintenanceBudget(maintenanceBudget(f.e.DB, 47), () =>
    beginUngrantedClientRetirement(f.e),
  );
  expect(start.admitted && start.value.outcome).toBe("closed");
  const parent = await env.DB.prepare(
    "select key,value from settings where key>='oauth:retirement:' and key<'oauth:retirement;' order by key limit 1",
  ).first<{ key: string; value: string }>();
  if (!parent) throw new Error("missing exact receipt consumer");
  const parentOwner = JSON.parse(parent.value).owner;
  expect(JSON.parse(parent.value)).toMatchObject({
    incomingProducer: { family: "receipt", owner },
    parentHandoff: { state: "pending" },
  });
  const close = async () => {
    const budget = maintenanceBudget(f.e.DB, 47),
      out = await withMaintenanceBudget(budget, () =>
        advanceUngrantedClientRetirement(f.e),
      );
    expect(out.admitted).toBe(true);
    if (!out.admitted) throw new Error("ordinary receipt close deferred");
    expect("error" in out.value ? out.value.error : undefined).toBeUndefined();
    expect(budget.census.rejected).toBe(0);
    expect(budget.held).toBe(0);
    return out.value.outcome;
  };
  expect(await close()).toBe("producer-committed");
  await commitAuthorizationReceipt(receipt, { clientName: "Receipt Agent" });
  await finishAuthorizationHandoff(receipt);
  expect(await close()).toBe("producer-drained");
  const refKey = `oauth:receipt-ref:${owner}:retirement:${parentOwner}`;
  expect(
    await env.DB.prepare("select value from settings where key=?")
      .bind(refKey)
      .first(),
  ).not.toBeNull();
  expect(
    await withMaintenanceBudget(maintenanceBudget(f.e.DB, 33), () =>
      maintainAuthorizationReceipts(f.e),
    ),
  ).toMatchObject({ outcome: "retained", reason: "referenced" });
  // Parent still closing is not a releasable handoff, even with both exact
  // producer root/proof and a positively drained producer control.
  expect((await retirementHandoff(f.e)).outcome).toBe("empty");
  expect(await close()).toBe("cancelled");
  expect(
    await env.DB.prepare("select value from settings where key=?")
      .bind(refKey)
      .first(),
  ).not.toBeNull();
  const terminal = await env.DB.prepare(
    "select value from settings where key=?",
  )
    .bind(producer.key)
    .first<string>("value");
  expect((await retirementHandoff(f.e)).outcome).toBe("handoff-released");
  const checkpoint = await env.DB.prepare(
    "select value from settings where key=?",
  )
    .bind(parent.key)
    .first<string>("value");
  expect(JSON.parse(checkpoint as string).parentHandoff).toEqual({
    state: "released",
    phase: "committed",
    proof: await jsonDigest(JSON.parse(terminal as string)),
  });
  expect(
    await env.DB.prepare("select value from settings where key=?")
      .bind(refKey)
      .first(),
  ).toBeNull();
  for (const outcome of [
    "effect-collected",
    "manifest-collected",
    "collected",
  ]) {
    expect(
      await withMaintenanceBudget(maintenanceBudget(f.e.DB, 33), () =>
        maintainAuthorizationReceipts(f.e),
      ),
    ).toMatchObject({ outcome, checkpointed: true });
  }
  expect(
    await env.DB.prepare("select value from settings where key=?")
      .bind(producer.key)
      .first(),
  ).toBeNull();
  expect(
    await env.DB.prepare("select value from settings where key=?")
      .bind(parent.key)
      .first<string>("value"),
  ).toBe(checkpoint);
  expect((await parentGC(f.e)).outcome).toBe("collection-checkpointed");
  expect((await parentGC(f.e)).outcome).toBe("root-collected");
  expect(
    await env.DB.prepare("select value from settings where key=?")
      .bind(parent.key)
      .first(),
  ).toBeNull();
  expect(await oauthApi(f.e).lookupClient(f.client.clientId)).not.toBeNull();
});

it("retains old missing incoming metadata instead of inferring none from an empty control", async () => {
  const f = await consent();
  await env.DB.prepare(
    "insert into counters(key,n,day) values (?,0,'2000-01-01') on conflict(key) do update set n=0,day=excluded.day",
  )
    .bind(`client:${f.client.clientId}`)
    .run();
  const start = await withMaintenanceBudget(maintenanceBudget(f.e.DB, 47), () =>
    beginUngrantedClientRetirement(f.e),
  );
  expect(start.admitted && start.value.outcome).toBe("closed");
  const parent = await env.DB.prepare(
    "select key,value from settings where key>='oauth:retirement:' and key<'oauth:retirement;' order by key limit 1",
  ).first<{ key: string; value: string }>();
  if (!parent) throw new Error("missing canonical none producer snapshot");
  expect(JSON.parse(parent.value)).toMatchObject({
    incomingProducer: null,
    parentHandoff: { state: "pending" },
  });
  const old = (value: string) => {
    const parsed = JSON.parse(value);
    delete parsed.incomingProducer;
    delete parsed.parentHandoff;
    return JSON.stringify(parsed);
  };
  const legacy = old(parent.value);
  await env.DB.prepare("update settings set value=? where key=? and value=?")
    .bind(legacy, parent.key, parent.value)
    .run();
  const held = await withMaintenanceBudget(maintenanceBudget(f.e.DB, 47), () =>
    advanceUngrantedClientRetirement(f.e),
  );
  expect(held.admitted && held.value.outcome).toBe("unknown");
  expect(
    await env.DB.prepare("select value from settings where key=?")
      .bind(parent.key)
      .first<string>("value"),
  ).toBe(legacy);
  expect(await oauthApi(f.e).lookupClient(f.client.clientId)).not.toBeNull();
  // Compare the two known static input schemas, without changing a provider
  // operation, pausing work, fault injection or a concurrent writer.
  await env.DB.prepare("update settings set value=? where key=? and value=?")
    .bind(parent.value, parent.key, legacy)
    .run();
  await markClientGranted(f.e, f.client.clientId);
  const cancel = await withMaintenanceBudget(
    maintenanceBudget(f.e.DB, 47),
    () => advanceUngrantedClientRetirement(f.e),
  );
  expect(cancel.admitted && cancel.value.outcome).toBe("cancelled");
  const known = await env.DB.prepare("select value from settings where key=?")
    .bind(parent.key)
    .first<string>("value");
  const terminalLegacy = old(known as string);
  await env.DB.prepare("update settings set value=? where key=? and value=?")
    .bind(terminalLegacy, parent.key, known)
    .run();
  expect((await retirementHandoff(f.e)).outcome).toBe("unknown-legacy");
  expect((await parentGC(f.e)).outcome).toBe("unknown-legacy");
  expect(
    await env.DB.prepare("select value from settings where key=?")
      .bind(parent.key)
      .first<string>("value"),
  ).toBe(terminalLegacy);
  await env.DB.prepare("update settings set value=? where key=? and value=?")
    .bind(known, parent.key, terminalLegacy)
    .run();
  expect((await retirementHandoff(f.e)).outcome).toBe("handoff-released");
  expect(
    JSON.parse(
      (await env.DB.prepare("select value from settings where key=?")
        .bind(parent.key)
        .first<string>("value")) as string,
    ).parentHandoff,
  ).toEqual({ state: "released", proof: "no-producer" });
});

it("preserves a true retirement closer when a producer commits positively", async () => {
  const f = await consent();
  const receipt = await beginAuthorizationReceipt(f.e, f.user, f.approved);
  await completeAuthorizationWithReceipt(receipt, {
    request: f.approved.request,
    userId: f.user.id,
    scope: f.approved.request.scope,
    metadata: { clientName: "Receipt Agent" },
    props: {
      userId: f.user.id,
      clientName: "Receipt Agent",
      issuedAt: Date.now(),
    },
  });
  const before = await env.DB.prepare(
    "select key,value from settings where key like 'oauth:control:%' order by key",
  ).all<{ key: string; value: string }>();
  const foreign = newId();
  await env.DB.prepare(
    "update settings set value=json_set(value,'$.phase','closing','$.closer',?) where key=?",
  )
    .bind(foreign, `oauth:control:user:${encodeURIComponent(f.user.id)}`)
    .run();
  await commitAuthorizationReceipt(receipt, { clientName: "Receipt Agent" });
  const after = await env.DB.prepare(
    "select key,value from settings where key like 'oauth:control:%' order by key",
  ).all<{ key: string; value: string }>();
  for (const row of after.results) {
    const previous = before.results.find((entry) => entry.key === row.key);
    if (!previous) throw new Error("missing original control");
    const original = JSON.parse(previous.value);
    const current = JSON.parse(row.value);
    expect(current.generation).toBe(original.generation);
    expect(current.producer).toBe(original.producer);
    if (row.key.includes(":user:")) {
      expect(current.phase).toBe("closing");
      expect(current.closer).toBe(foreign);
    } else expect(current.phase).toBe("open");
  }
});

it("keeps the admitted receipt through provider return and commits n1/audit once", async () => {
  const f = await consent();
  const budget = maintenanceBudget(f.e.DB);
  const e = withRetries({ ...f.e, DB: budget.DB });
  const receipt = await beginAuthorizationReceipt(e, f.user, f.approved);
  const result = await completeAuthorizationWithReceipt(receipt, {
    request: f.approved.request,
    userId: f.user.id,
    scope: f.approved.request.scope,
    metadata: { clientName: "Receipt Agent" },
    props: {
      userId: f.user.id,
      clientName: "Receipt Agent",
      issuedAt: Date.now(),
    },
  });
  const read = () =>
    env.DB.prepare(
      "select value from settings where key like 'oauth:receipt:%' and json_extract(value,'$.clientId')=?",
    )
      .bind(f.client.clientId)
      .first<string>("value");
  const pending = JSON.parse((await read()) as string);
  expect(pending.phase).toBe("provider");
  expect(pending.grantId).toBe(result.grantId);
  expect(pending.operation).toEqual({
    v: 2,
    kind: "authorization",
    grantId: result.grantId,
    manifest: `oauth:manifest:${pending.owner}:header`,
    count: 0,
    digest: expect.stringMatching(/^[a-f0-9]{64}$/),
    requestDigest: await jsonDigest(f.approved.request),
    selectorDigest: await jsonDigest({
      v: 1,
      policy: "oa-replacement-v1",
      userId: f.user.id,
      clientId: f.client.clientId,
      resource: mcpResource(f.e),
      redirectUri: null,
    }),
    stage: "provider-returned",
  });
  expect(pending).not.toHaveProperty("redirectTo");
  expect(pending).not.toHaveProperty("code");
  expect(
    await env.DB.prepare("select n from counters where key=?")
      .bind(`client:${f.client.clientId}`)
      .first("n"),
  ).toBeNull();
  await commitAuthorizationReceipt(receipt, { clientName: "Receipt Agent" });
  await commitAuthorizationReceipt(receipt, { clientName: "Receipt Agent" });
  expect(budget.census.statements).toBe(48);
  expect(budget.census.rejected).toBe(0);
  expect(JSON.parse((await read()) as string).phase).toBe("committed");
  expect(
    await env.DB.prepare("select n from counters where key=?")
      .bind(`client:${f.client.clientId}`)
      .first("n"),
  ).toBe(1);
  const audits = await env.DB.prepare(
    "select id,actor_id,action,target_id,detail from audit_events where id=?",
  )
    .bind(pending.auditId)
    .all();
  expect(audits.results).toHaveLength(1);
  expect(audits.results[0]).toMatchObject({
    actor_id: f.user.id,
    action: "agent.grant",
    target_id: result.grantId,
  });
  expect(JSON.parse(audits.results[0]?.detail as string)).toEqual({
    clientId: f.client.clientId,
    clientName: "Receipt Agent",
  });
});

it("closes real admissions and preserves queued calls through positive handoff without replaying the producer", async () => {
  const f = await consent();
  const receipt = await beginAuthorizationReceipt(f.e, f.user, f.approved);
  const result = await completeAuthorizationWithReceipt(receipt, {
    request: f.approved.request,
    userId: f.user.id,
    scope: f.approved.request.scope,
    metadata: { clientName: "Receipt Agent" },
    props: {
      userId: f.user.id,
      clientName: "Receipt Agent",
      issuedAt: Date.now(),
    },
  });
  const untouched = await beginAuthorizationReceipt(f.e, f.user, f.approved);
  const deferred = maintenanceBudget(f.e.DB, 47);
  await withMaintenanceBudget(deferred, () =>
    retainAuthorizationHandoff(receipt),
  );
  const closeBudget = maintenanceBudget(f.e.DB, 47);
  await withMaintenanceBudget(closeBudget, () =>
    beginAuthorizationRecoveryClose(receipt),
  );
  expect(closeBudget.census.statements).toBeLessThanOrEqual(47);
  expect(closeBudget.held).toBe(0);
  await expect(
    beginAuthorizationReceipt(f.e, f.user, f.approved),
  ).rejects.toThrow();
  const outcomes: string[] = [];
  for (let n = 0; n < 2; n++) {
    resetOAuthStoreMarkers();
    const budget = maintenanceBudget(f.e.DB, 47);
    const stage = await withMaintenanceBudget(budget, () =>
      advanceAuthorizationRecoveryClose(f.e),
    );
    expect(stage.admitted).toBe(true);
    if (!stage.admitted) throw new Error("recovery stage not admitted");
    expect(stage.value.error).toBeUndefined();
    expect(stage.value.checkpointed).toBe(true);
    expect(stage.value.census?.statements).toBe(budget.census.statements);
    expect(budget.census.statements).toBeLessThanOrEqual(47);
    expect(budget.census.rejected).toBe(0);
    expect(budget.held).toBe(0);
    outcomes.push(stage.value.outcome);
  }
  expect(outcomes).toEqual(["receipt-writers-drained", "committed"]);
  expect((await claimAuthorizationProducer(untouched)).claimed).toBe(true);
  const grants = await oauthApi(f.e).listUserGrants(f.user.id);
  expect(grants.items.map((grant) => grant.id)).toEqual([result.grantId]);
  expect(
    await env.DB.prepare("select n from counters where key=?")
      .bind(`client:${f.client.clientId}`)
      .first("n"),
  ).toBe(1);
  expect(
    await env.DB.prepare(
      "select count(*) n from audit_events where action='agent.grant' and target_id=?",
    )
      .bind(result.grantId)
      .first("n"),
  ).toBe(1);
  const roots = await env.DB.prepare(
    "select value from settings where key like 'oauth:receipt:%'",
  ).all<{ value: string }>();
  expect(
    roots.results.map((row) => JSON.parse(row.value).phase).sort(),
  ).toEqual(["admitted", "committed"]);
  expect(roots.results.some((row) => JSON.parse(row.value).recoveryTag)).toBe(
    true,
  );
  const controls = await env.DB.prepare(
    "select value from settings where key like 'oauth:control:%'",
  ).all<{ value: string }>();
  expect(
    controls.results.every((row) => JSON.parse(row.value).phase === "open"),
  ).toBe(true);
  const controlClient = await oauthApi(f.e).createClient({
    clientName: "Unreferenced",
    redirectUris: [REDIRECT],
  });
  await markClientGranted(f.e, controlClient.clientId);
  const controlAudit = newId();
  await audit(
    f.e,
    "agent.grant",
    { type: "agent_grant", id: controlAudit },
    userActor(f.user.id),
    { id: controlAudit },
  ).run();
  const future = Date.now() + 401 * 86_400_000;
  await sweepUngrantedClients(f.e, future, 0);
  await sweepAuditEvents(f.e, future);
  expect(
    await env.DB.prepare("select n from counters where key=?")
      .bind(`client:${f.client.clientId}`)
      .first("n"),
  ).toBe(1);
  expect(
    await env.DB.prepare("select n from counters where key=?")
      .bind(`client:${controlClient.clientId}`)
      .first("n"),
  ).toBeNull();
  expect(
    await env.DB.prepare("select id from audit_events where id=?")
      .bind(controlAudit)
      .first("id"),
  ).toBeNull();
  expect(
    await env.DB.prepare(
      "select count(*) n from audit_events where action='agent.grant' and target_id=?",
    )
      .bind(result.grantId)
      .first("n"),
  ).toBe(0);
  const committed = roots.results.find(
    (row) => JSON.parse(row.value).phase === "committed",
  );
  if (!committed) throw new Error("committed root missing");
  const record = JSON.parse(committed.value);
  expect(
    await env.DB.prepare("select value from settings where key=?")
      .bind(`oauth:audit-proof:${record.auditId}`)
      .first("value"),
  ).toBe(
    JSON.stringify({ v: 1, owner: record.owner, committed: committed.value }),
  );
});

it("preserves a handoff the original caller committed while the close was draining", async () => {
  const f = await consent();
  const receipt = await beginAuthorizationReceipt(f.e, f.user, f.approved);
  const issued = await completeAuthorizationWithReceipt(receipt, {
    request: f.approved.request,
    userId: f.user.id,
    scope: f.approved.request.scope,
    metadata: { clientName: "Receipt Agent" },
    props: {
      userId: f.user.id,
      clientName: "Receipt Agent",
      issuedAt: Date.now(),
    },
  });
  await withMaintenanceBudget(maintenanceBudget(f.e.DB, 47), () =>
    beginAuthorizationRecoveryClose(receipt),
  );
  await commitAuthorizationReceipt(receipt, { clientName: "Receipt Agent" });
  const before = await env.DB.prepare(
    "select value from settings where key like 'oauth:receipt:%'",
  ).first<string>("value");
  const budget = maintenanceBudget(f.e.DB, 47);
  const done = await withMaintenanceBudget(budget, () =>
    advanceAuthorizationRecoveryClose(f.e),
  );
  expect(done.admitted && done.value.outcome).toBe("committed");
  expect(budget.census.statements).toBeLessThanOrEqual(47);
  expect(budget.held).toBe(0);
  expect(
    await env.DB.prepare(
      "select value from settings where key like 'oauth:receipt:%'",
    ).first("value"),
  ).toBe(before);
  expect(
    await env.DB.prepare(
      "select count(*) n from audit_events where target_id=?",
    )
      .bind(issued.grantId)
      .first("n"),
  ).toBe(1);
});

it("keeps an existing unclaimed writing owner pending instead of guessing it never produced", async () => {
  const f = await consent();
  const receipt = await beginAuthorizationReceipt(f.e, f.user, f.approved);
  await completeAuthorizationWithReceipt(receipt, {
    request: f.approved.request,
    userId: f.user.id,
    scope: f.approved.request.scope,
    metadata: { clientName: "Receipt Agent" },
    props: {
      userId: f.user.id,
      clientName: "Receipt Agent",
      issuedAt: Date.now(),
    },
  });
  await beginAuthorizationReceipt(f.e, f.user, f.approved);
  // A persisted pre-ownership-version writer cannot be discarded merely
  // because it has no new producer marker. No timed late-write probe.
  await env.DB.prepare(
    "update settings set value=json_set(value,'$.phase','writing') where key like 'oauth:receipt:%' and json_extract(value,'$.phase')='admitted'",
  ).run();
  await withMaintenanceBudget(maintenanceBudget(f.e.DB, 47), () =>
    beginAuthorizationRecoveryClose(receipt),
  );
  const budget = maintenanceBudget(f.e.DB, 47);
  const result = await withMaintenanceBudget(budget, () =>
    advanceAuthorizationRecoveryClose(f.e),
  );
  expect(result.admitted).toBe(true);
  if (!result.admitted) throw new Error("drain not admitted");
  expect(result.value.outcome).toBe("pending");
  expect(result.value.error).toBeUndefined();
  expect(budget.census.statements).toBeLessThanOrEqual(47);
  expect(budget.held).toBe(0);
  expect(
    await env.DB.prepare("select n from counters where key=?")
      .bind(`client:${f.client.clientId}`)
      .first("n"),
  ).toBeNull();
});

it("advances one durable selector page or seal per invocation without minting provider material", async () => {
  const f = await consent();
  const old: string[] = [];
  for (let n = 0; n < 5; n++) {
    const grant = await oauthApi(f.e).completeAuthorization({
      request: f.approved.request,
      userId: f.user.id,
      scope: f.approved.request.scope,
      props: { userId: f.user.id },
      metadata: {},
      revokeExistingGrants: false,
    });
    old.push(
      new URL(grant.redirectTo).searchParams
        .get("code")
        ?.split(":")[1] as string,
    );
  }
  const receipt = await beginAuthorizationReceipt(f.e, f.user, f.approved);
  const setup = maintenanceBudget(f.e.DB);
  await expect(prepareAuthorizationManifest(receipt)).rejects.toThrow();
  const absentLedger = maintenanceBudget(f.e.DB);
  await expect(
    advanceAuthorizationManifest({ ...f.e, DB: absentLedger.DB }),
  ).rejects.toThrow();
  expect(absentLedger.census.statements).toBe(0);
  expect(
    (
      await withMaintenanceBudget(maintenanceBudget(f.e.DB, 47), () =>
        claimAuthorizationProducer(receipt),
      )
    ).claimed,
  ).toBe(true);
  await withMaintenanceBudget(setup, () =>
    prepareAuthorizationManifest(receipt),
  );
  expect(setup.census.rejected).toBe(0);
  expect(setup.held).toBe(0);
  const getRoot = () =>
    env.DB.prepare(
      "select value from settings where key like 'oauth:receipt:%'",
    ).first<string>("value");
  const before = await getRoot();
  const insufficient = maintenanceBudget(f.e.DB, 46);
  expect(
    await withMaintenanceBudget(insufficient, () =>
      advanceAuthorizationManifest(f.e),
    ),
  ).toEqual({ admitted: false });
  expect(insufficient.census.statements).toBe(0);
  expect(await getRoot()).toBe(before);
  const outcomes: string[] = [];
  for (let n = 0; n < 4; n++) {
    resetOAuthStoreMarkers();
    const budget = maintenanceBudget(f.e.DB, 47);
    const result = await withMaintenanceBudget(budget, () =>
      advanceAuthorizationManifest(f.e),
    );
    expect(result.admitted).toBe(true);
    if (!result.admitted) throw new Error("stage was not admitted");
    expect(result.value.error).toBeUndefined();
    outcomes.push(result.value.outcome);
    expect(result.value.census?.statements).toBe(budget.census.statements);
    expect(budget.census.statements).toBeLessThanOrEqual(47);
    expect(budget.census.rejected).toBe(0);
    expect(budget.held).toBe(0);
  }
  expect(outcomes).toEqual(["advanced", "advanced", "advanced", "prepared"]);
  const root = JSON.parse((await getRoot()) as string);
  const header = JSON.parse(
    (await env.DB.prepare("select value from settings where key=?")
      .bind(root.operation.manifest)
      .first<string>("value")) as string,
  );
  expect(header).toMatchObject({
    pages: 3,
    count: 5,
    remaining: 5,
    phase: "ready",
    selector: {
      v: 1,
      policy: "oa-replacement-v1",
      userId: f.user.id,
      clientId: f.approved.request.clientId,
      redirectUri: null,
      resource: mcpResource(f.e),
    },
  });
  expect(Object.keys(header.selector).sort()).toEqual([
    "clientId",
    "policy",
    "redirectUri",
    "resource",
    "userId",
    "v",
  ]);
  expect(root.operation).toMatchObject({
    execution: "detached",
    stage: "prepared",
    count: 5,
  });
  expect(
    (await oauthApi(f.e).listUserGrants(f.user.id)).items
      .map((grant) => grant.id)
      .sort(),
  ).toEqual(old.sort());
});

it("rejects a prewrapped canonical receipt input before SQL and preserves ordinary idempotence", async () => {
  const f = await consent();
  const budget = maintenanceBudget(f.e.DB);
  const canonical = oauthEnv({ ...f.e, DB: budget.DB });
  expect(oauthEnv(canonical)).toBe(canonical);
  await expect(
    beginAuthorizationReceipt(canonical, f.user, f.approved),
  ).rejects.toThrow("authorization_receipt_requires_raw_oauth_bindings");
  expect(budget.census.statements).toBe(0);
  expect(budget.held).toBe(0);
});

it("charges cached marker and provider statements to the admitted effect reservation", async () => {
  const f = await consent();
  // The manifest prefix is25 statements and the new-grant unit reserves22.
  // A cached statement still bound to the unreserved DB would fail at this
  // exact edge; the private descriptor routes execution to the held unit.
  const budget = maintenanceBudget(f.e.DB, 47);
  const admitted: { size: number; submitted: number }[] = [];
  const reserve = budget.reserve.bind(budget);
  vi.spyOn(budget, "reserve").mockImplementation((size) => {
    admitted.push({ size, submitted: budget.census.statements });
    return reserve(size);
  });
  const e = withRetries({ ...f.e, DB: budget.DB });
  const receipt = await beginAuthorizationReceipt(e, f.user, f.approved);
  // Producer admission is now its own complete durable stage. The original
  // effect invocation retains its47 limit and cached-statement assertions.
  await withMaintenanceBudget(maintenanceBudget(f.e.DB, 47), () =>
    claimAuthorizationProducer(receipt),
  );
  await withMaintenanceBudget(budget, async () => {
    await completeAuthorizationWithReceipt(receipt, {
      request: f.approved.request,
      userId: f.user.id,
      scope: f.approved.request.scope,
      metadata: { clientName: "Receipt Agent" },
      props: {
        userId: f.user.id,
        clientName: "Receipt Agent",
        issuedAt: Date.now(),
      },
    });
    await commitAuthorizationReceipt(receipt, { clientName: "Receipt Agent" });
  });
  expect(budget.census.statements).toBe(42);
  expect(admitted).toContainEqual({ size: 22, submitted: 25 });
  expect(budget.census.rejected).toBe(0);
  expect(budget.census.deferred).toBe(0);
  expect(budget.held).toBe(0);
});

it("cancels an exact admitted owner before it can enter the provider", async () => {
  const f = await consent();
  const receipt = await beginAuthorizationReceipt(f.e, f.user, f.approved);
  expect(await cancelAdmittedAuthorizationReceipt(f.e)).toEqual({
    examined: true,
    cancelled: true,
  });
  await expect(
    completeAuthorizationWithReceipt(receipt, {
      request: f.approved.request,
      userId: f.user.id,
      scope: f.approved.request.scope,
      metadata: { clientName: "Receipt Agent" },
      props: {
        userId: f.user.id,
        clientName: "Receipt Agent",
        issuedAt: Date.now(),
      },
    }),
  ).rejects.toThrow("Try connecting");
  expect((await oauthApi(f.e).listUserGrants(f.user.id)).items).toEqual([]);
  expect(await cancelAdmittedAuthorizationReceipt(f.e)).toEqual({
    examined: false,
    cancelled: false,
  });
});

it("persists the canonical replacement grant set as nonsecret intent", async () => {
  const f = await consent();
  const api = oauthApi(f.e);
  const old = await api.completeAuthorization({
    request: f.approved.request,
    userId: f.user.id,
    scope: f.approved.request.scope,
    metadata: { clientName: "Receipt Agent" },
    props: { userId: f.user.id, clientName: "Receipt Agent" },
  });
  const oldId = new URL(old.redirectTo).searchParams.get("code")?.split(":")[1];
  expect(oldId).toBeTruthy();
  const receipt = await beginAuthorizationReceipt(f.e, f.user, f.approved);
  const result = await completeAuthorizationWithReceipt(receipt, {
    request: f.approved.request,
    userId: f.user.id,
    scope: f.approved.request.scope,
    metadata: { clientName: "Receipt Agent" },
    props: {
      userId: f.user.id,
      clientName: "Receipt Agent",
      issuedAt: Date.now(),
    },
  });
  const row = await env.DB.prepare(
    "select value from settings where key like 'oauth:receipt:%' and json_extract(value,'$.clientId')=?",
  )
    .bind(f.client.clientId)
    .first<string>("value");
  const record = JSON.parse(row as string);
  expect(record.operation).toEqual({
    v: 2,
    kind: "authorization",
    grantId: result.grantId,
    manifest: `oauth:manifest:${record.owner}:header`,
    count: 1,
    digest: expect.stringMatching(/^[a-f0-9]{64}$/),
    requestDigest: await jsonDigest(f.approved.request),
    selectorDigest: await jsonDigest({
      v: 1,
      policy: "oa-replacement-v1",
      userId: f.user.id,
      clientId: f.client.clientId,
      resource: mcpResource(f.e),
      redirectUri: null,
    }),
    stage: "provider-returned",
  });
  const members = await env.DB.prepare(
    "select value from settings where key like ?",
  )
    .bind(`oauth:manifest:${record.owner}:member:%`)
    .all<{ value: string }>();
  expect(
    members.results.map((value) => JSON.parse(value.value).grantId),
  ).toEqual([oldId]);
  expect(row).not.toContain(new URL(old.redirectTo).searchParams.get("code"));
  expect(row).not.toContain(
    new URL(result.redirectTo).searchParams.get("code"),
  );
  // A new request/store: the earlier API intentionally caches its own
  // pre-replacement list; it is not an authoritative cross-request reader.
  expect(
    (await oauthApi(f.e).listUserGrants(f.user.id)).items.map((g) => g.id),
  ).toEqual([result.grantId]);
});

it("executes member token and final stages under a real drained close and returns only the original live reply", async () => {
  const f = await consent();
  const old = await oauthApi(f.e).completeAuthorization({
    request: f.approved.request,
    userId: f.user.id,
    scope: f.approved.request.scope,
    metadata: { clientName: "Receipt Agent" },
    props: {
      userId: f.user.id,
      clientName: "Receipt Agent",
      issuedAt: Date.now(),
    },
  });
  const code = new URL(old.redirectTo).searchParams.get("code") as string;
  const oldId = code.split(":")[1];
  const providerEnv = oauthEnv(f.e),
    provider = authServer(providerEnv);
  const token = async (body: Record<string, string>) => {
    const ctx = createExecutionContext();
    const response = await provider.fetch(
      new Request(`${APP}/oauth/token`, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ ...body, client_id: f.client.clientId }),
      }),
      providerEnv,
      ctx,
    );
    await waitOnExecutionContext(ctx);
    expect(response.ok).toBe(true);
    return (await response.json()) as {
      access_token: string;
      refresh_token: string;
    };
  };
  let issued = await token({
    grant_type: "authorization_code",
    code,
    redirect_uri: REDIRECT,
    code_verifier: f.proof.verifier,
  });
  const tokens = [issued.access_token];
  for (let n = 0; n < 2; n++) {
    issued = await token({
      grant_type: "refresh_token",
      refresh_token: issued.refresh_token,
    });
    tokens.push(issued.access_token);
  }
  const receipt = await beginAuthorizationReceipt(f.e, f.user, f.approved);
  expect(
    (
      await withMaintenanceBudget(maintenanceBudget(f.e.DB, 47), () =>
        claimAuthorizationProducer(receipt),
      )
    ).claimed,
  ).toBe(true);
  await withMaintenanceBudget(maintenanceBudget(f.e.DB, 47), () =>
    prepareAuthorizationManifest(receipt),
  );
  for (let n = 0; n < 2; n++)
    await withMaintenanceBudget(maintenanceBudget(f.e.DB, 47), () =>
      advanceAuthorizationManifest(f.e),
    );
  const preparedKey = await env.DB.prepare(
    "select key from settings where key like 'oauth:receipt:%'",
  ).first<string>("key");
  const getRoot = () =>
    env.DB.prepare("select value from settings where key=?")
      .bind(preparedKey)
      .first<string>("value");
  const prepared = JSON.parse((await getRoot()) as string);
  const stableId = prepared.operation.grantId;
  const mintBudget = maintenanceBudget(f.e.DB, 47);
  const input = {
    request: { ...f.approved.request, scope: [...f.approved.request.scope] },
    userId: f.user.id,
    scope: [...f.approved.request.scope],
    metadata: { clientName: "Receipt Agent" },
    props: {
      userId: f.user.id,
      clientName: "Receipt Agent",
      issuedAt: Date.now(),
    },
  };
  const producing = withMaintenanceBudget(mintBudget, () =>
    producePreparedAuthorization(receipt, input),
  );
  // Deterministic caller-side mutation after the first await: the issued
  // scope, attribution and redirect must still use the entry snapshot.
  input.request.state = "unapproved-state";
  input.scope.push("unapproved-scope");
  input.props.clientName = "Unapproved attribution";
  await producing;
  expect(JSON.parse((await getRoot()) as string).clientName).toBe(
    "Receipt Agent",
  );
  expect(mintBudget.census.statements).toBeLessThanOrEqual(47);
  expect(mintBudget.held).toBe(0);
  await expect(
    withMaintenanceBudget(maintenanceBudget(f.e.DB, 47), () =>
      takePreparedAuthorizationReply(receipt),
    ),
  ).rejects.toThrow();
  const beforeClose = maintenanceBudget(f.e.DB, 47);
  const blocked = await withMaintenanceBudget(beforeClose, () =>
    advanceAuthorizationEffects(f.e),
  );
  expect(blocked.admitted && blocked.value.outcome).toBe("unknown");
  // No private rehydration occurred without the required close/ref proof.
  expect(JSON.parse((await getRoot()) as string).operation.stage).toBe(
    "issued",
  );
  const waiting = await beginAuthorizationReceipt(f.e, f.user, f.approved);
  expect(
    await withMaintenanceBudget(maintenanceBudget(f.e.DB, 47), () =>
      claimAuthorizationProducer(waiting),
    ),
  ).toEqual({ claimed: false, outcome: "queued" });
  await withMaintenanceBudget(maintenanceBudget(f.e.DB, 47), () =>
    retainAuthorizationHandoff(receipt),
  );
  expect(JSON.parse((await getRoot()) as string).phase).toBe("unknown");
  await withMaintenanceBudget(maintenanceBudget(f.e.DB, 47), () =>
    beginPreparedAuthorizationClose(receipt),
  );
  const fenced = await withMaintenanceBudget(
    maintenanceBudget(f.e.DB, 47),
    () => advanceAuthorizationRecoveryClose(f.e),
  );
  expect(fenced.admitted && fenced.value.outcome).toBe(
    "receipt-writers-drained",
  );
  const stages: string[] = [];
  const physicalStages: { stage: string; statements: number }[] = [];
  for (let n = 0; n < 5; n++) {
    resetOAuthStoreMarkers();
    const budget = maintenanceBudget(f.e.DB, 47);
    const result = await withMaintenanceBudget(budget, () =>
      advanceAuthorizationEffects(f.e),
    );
    expect(result.admitted).toBe(true);
    if (!result.admitted) throw new Error("effect stage not admitted");
    expect(result.value.error).toBeUndefined();
    expect(result.value.checkpointed).toBe(true);
    expect(result.value.census?.statements).toBe(budget.census.statements);
    expect(budget.census.statements).toBeLessThanOrEqual(47);
    expect(budget.census.rejected).toBe(0);
    expect(budget.held).toBe(0);
    stages.push(result.value.outcome);
    physicalStages.push({
      stage: result.value.outcome,
      statements: budget.census.statements,
    });
  }
  expect(stages).toEqual([
    "member",
    "token-page",
    "token-page",
    "grant-delete",
    "provider",
  ]);
  const checkpoint = JSON.parse((await getRoot()) as string);
  expect(checkpoint.operation.cleanup).toMatchObject({
    step: "member",
    completed: 1,
    after: oldId,
  });
  const tracked = await withMaintenanceBudget(
    maintenanceBudget(f.e.DB, 47),
    () => advanceAuthorizationRecoveryClose(f.e),
  );
  expect(tracked.admitted && tracked.value.outcome).toBe("committed");
  // A queued call survives normal replacement close and acquires both
  // controls after positive commit, before the original reply is consumed.
  expect(
    (
      await withMaintenanceBudget(maintenanceBudget(f.e.DB, 47), () =>
        claimAuthorizationProducer(waiting),
      )
    ).claimed,
  ).toBe(true);
  await sweepAuditEvents(f.e, Date.now() + 401 * 86_400_000);
  expect(
    await env.DB.prepare(
      "select count(*) n from audit_events where target_id=?",
    )
      .bind(stableId)
      .first("n"),
  ).toBe(0);
  const reply = await withMaintenanceBudget(maintenanceBudget(f.e.DB, 47), () =>
    takePreparedAuthorizationReply(receipt),
  );
  expect(reply.grantId).toBe(stableId);
  expect(new URL(reply.redirectTo).searchParams.get("state")).not.toBe(
    "unapproved-state",
  );
  expect(
    new URL(reply.redirectTo).searchParams.get("code")?.split(":")[1],
  ).toBe(stableId);
  await expect(
    withMaintenanceBudget(maintenanceBudget(f.e.DB, 47), () =>
      takePreparedAuthorizationReply(receipt),
    ),
  ).rejects.toThrow();
  for (const value of tokens)
    expect(await oauthApi(f.e).unwrapToken(value)).toBeNull();
  expect(
    (await oauthApi(f.e).listUserGrants(f.user.id)).items.map(
      (grant) => grant.id,
    ),
  ).toEqual([stableId]);
  expect(
    (await oauthApi(f.e).listUserGrants(f.user.id)).items[0].scope,
  ).toEqual(f.approved.request.scope);
  const persisted = (
    await env.DB.prepare(
      "select value from settings where key like 'oauth:%'",
    ).all<{ value: string }>()
  ).results;
  const secret = new URL(reply.redirectTo).searchParams.get("code") as string;
  expect(
    persisted.every(
      (entry) =>
        !entry.value.includes(secret) &&
        tokens.every((value) => !entry.value.includes(value)),
    ),
  ).toBe(true);
  // Nonsecret actual-case evidence, not a parent/invocation bound.
  console.info("oauth_owned_stage_census", {
    mint: mintBudget.census.statements,
    stages: physicalStages,
  });
});

it("checkpoints actual replacement token pages before retiring the exact old grant", async () => {
  const f = await consent();
  const api = oauthApi(f.e);
  const old = await api.completeAuthorization({
    request: f.approved.request,
    userId: f.user.id,
    scope: f.approved.request.scope,
    metadata: { clientName: "Receipt Agent" },
    props: {
      userId: f.user.id,
      clientName: "Receipt Agent",
      issuedAt: Date.now(),
    },
  });
  const code = new URL(old.redirectTo).searchParams.get("code") as string;
  const oldId = code.split(":")[1];
  const providerEnv = oauthEnv(f.e);
  const provider = authServer(providerEnv);
  const token = async (body: Record<string, string>) => {
    const ctx = createExecutionContext();
    const response = await provider.fetch(
      new Request(`${APP}/oauth/token`, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ ...body, client_id: f.client.clientId }),
      }),
      providerEnv,
      ctx,
    );
    await waitOnExecutionContext(ctx);
    expect(response.ok).toBe(true);
    return (await response.json()) as {
      access_token: string;
      refresh_token: string;
    };
  };
  let issued = await token({
    grant_type: "authorization_code",
    code,
    redirect_uri: REDIRECT,
    code_verifier: f.proof.verifier,
  });
  const tokens = [issued.access_token];
  for (let n = 0; n < 2; n++) {
    issued = await token({
      grant_type: "refresh_token",
      refresh_token: issued.refresh_token,
    });
    tokens.push(issued.access_token);
  }
  const receipt = await beginAuthorizationReceipt(f.e, f.user, f.approved);
  await completeAuthorizationWithReceipt(receipt, {
    request: f.approved.request,
    userId: f.user.id,
    scope: f.approved.request.scope,
    metadata: { clientName: "Receipt Agent" },
    props: {
      userId: f.user.id,
      clientName: "Receipt Agent",
      issuedAt: Date.now(),
    },
  });
  const rows = await env.DB.prepare(
    "select value from settings where key like 'oauth:effect:%' order by key",
  ).all<{ value: string }>();
  const effects = rows.results.map((row) => JSON.parse(row.value).effect);
  expect(effects).toHaveLength(4);
  expect(effects.every((effect) => effect.phase === "definite")).toBe(true);
  const pages = effects
    .filter((effect) => effect.kind === "replacement-token-page")
    .sort((a, b) => a.index - b.index);
  expect(pages.map((page) => page.tokenIds.length)).toEqual([2, 1]);
  expect(pages[0].cursor).toBeNull();
  expect(pages[0].nextCursor).toBe(pages[1].cursor);
  expect(pages[1].nextCursor).toBeNull();
  expect(
    effects.find((effect) => effect.kind === "replacement-grant-delete")
      .grantId,
  ).toBe(oldId);
  for (const value of tokens)
    expect(await oauthApi(f.e).unwrapToken(value)).toBeNull();
  expect(
    rows.results.every((row) =>
      tokens.every((value) => !row.value.includes(value)),
    ),
  ).toBe(true);
});

it("seals all canonical replacement members across bounded pages and retires their exact metadata", async () => {
  const f = await consent();
  const old: string[] = [];
  for (let n = 0; n < 5; n++) {
    const result = await oauthApi(f.e).completeAuthorization({
      request: f.approved.request,
      userId: f.user.id,
      scope: f.approved.request.scope,
      metadata: { clientName: "Receipt Agent" },
      props: { userId: f.user.id, clientName: "Receipt Agent" },
      revokeExistingGrants: false,
    });
    old.push(
      new URL(result.redirectTo).searchParams
        .get("code")
        ?.split(":")[1] as string,
    );
  }
  // Pre-metadata canonical storage format: retain the actual grant value.
  await env.DB.prepare("update oauth_kv set metadata=null where key=?")
    .bind(`grant:${f.user.id}:${old[0]}`)
    .run();
  const receipt = await beginAuthorizationReceipt(f.e, f.user, f.approved);
  await completeAuthorizationWithReceipt(receipt, {
    request: f.approved.request,
    userId: f.user.id,
    scope: f.approved.request.scope,
    metadata: { clientName: "Receipt Agent" },
    props: {
      userId: f.user.id,
      clientName: "Receipt Agent",
      issuedAt: Date.now(),
    },
  });
  const row = await env.DB.prepare(
    "select value from settings where key like 'oauth:receipt:%'",
  ).first<string>("value");
  const root = JSON.parse(row as string);
  expect(root.operation).not.toHaveProperty("revokeGrantIds");
  const header = JSON.parse(
    (await env.DB.prepare("select value from settings where key=?")
      .bind(root.operation.manifest)
      .first<string>("value")) as string,
  );
  expect(header).toMatchObject({
    phase: "ready",
    pages: 3,
    count: 5,
    remaining: 5,
    digest: root.operation.digest,
  });
  const members = await env.DB.prepare(
    "select value from settings where key like ?",
  )
    .bind(`oauth:manifest:${root.owner}:member:%`)
    .all<{ value: string }>();
  expect(
    members.results.map((entry) => JSON.parse(entry.value).grantId).sort(),
  ).toEqual(old.sort());
  expect((await oauthApi(f.e).listUserGrants(f.user.id)).items).toHaveLength(1);
  await commitAuthorizationReceipt(receipt, { clientName: "Receipt Agent" });
  await finishAuthorizationHandoff(receipt);
  const retired: string[] = [];
  for (let n = 0; n < 18; n++) {
    const budget = maintenanceBudget(f.e.DB);
    const result = await withMaintenanceBudget(budget, () =>
      maintainAuthorizationReceipts(f.e),
    );
    retired.push(result.outcome);
    expect(budget.census.statements).toBeLessThanOrEqual(33);
    expect(budget.census.rejected).toBe(0);
    expect(budget.held).toBe(0);
  }
  expect(retired.filter((kind) => kind === "effect-collected")).toHaveLength(
    11,
  );
  expect(
    retired.filter((kind) => kind === "manifest-member-collected"),
  ).toHaveLength(5);
  expect(retired.slice(-2)).toEqual(["manifest-collected", "collected"]);
});

it.each([false, true])(
  "preserves metadata-first selector semantics and the bounded legacy branch=%s",
  async (legacy) => {
    const f = await consent();
    const values = new Map<string, string>();
    const oldId = newId();
    const oldKey = `grant:${f.user.id}:${oldId}`;
    let clientId = "";
    const get = vi.fn(async (key: string, options?: unknown) => {
      const value = values.get(key) ?? null;
      const json =
        options === "json" ||
        (!!options &&
          typeof options === "object" &&
          (options as { type?: string }).type === "json");
      return json && value !== null ? JSON.parse(value) : value;
    });
    const kv = {
      get,
      put: async (key: string, value: string) => {
        values.set(key, value);
      },
      delete: async (key: string) => {
        values.delete(key);
      },
      list: async (options: { prefix?: string }) => ({
        keys:
          options.prefix === `grant:${f.user.id}:`
            ? [
                {
                  name: oldKey,
                  ...(legacy
                    ? {}
                    : { metadata: { clientId, resource: mcpResource(f.e) } }),
                },
              ]
            : [],
        list_complete: true,
      }),
    } as unknown as KVNamespace;
    const e = { ...f.e, OAUTH_STORE: "kv", OAUTH_KV: kv };
    const client = await oauthApi(e).createClient({
      clientName: "Receipt Agent",
      redirectUris: [REDIRECT],
      grantTypes: ["authorization_code", "refresh_token"],
      responseTypes: ["code"],
      tokenEndpointAuthMethod: "none",
    });
    clientId = client.clientId;
    if (legacy)
      values.set(
        oldKey,
        JSON.stringify({
          id: oldId,
          userId: f.user.id,
          clientId,
          resource: mcpResource(e),
          redirectUri: REDIRECT,
        }),
      );
    const url = new URL(`${APP}/oauth/authorize`);
    url.search = new URLSearchParams({
      client_id: clientId,
      redirect_uri: REDIRECT,
      response_type: "code",
      code_challenge: f.proof.challenge,
      code_challenge_method: "S256",
    }).toString();
    const request = await oauthApi(e).parseAuthRequest(new Request(url));
    const receipt = await beginAuthorizationReceipt(e, f.user, {
      request,
      headers: new Headers(),
    });
    await completeAuthorizationWithReceipt(receipt, {
      request,
      userId: f.user.id,
      scope: request.scope,
      metadata: { clientName: "Receipt Agent" },
      props: {
        userId: f.user.id,
        clientName: "Receipt Agent",
        issuedAt: Date.now(),
      },
    });
    expect(get.mock.calls.some(([key]) => key === oldKey)).toBe(legacy);
    const member = await env.DB.prepare(
      "select value from settings where key like ?",
    )
      .bind(`oauth:manifest:%:member:${oldId}`)
      .first<string>("value");
    expect(JSON.parse(member as string).grantId).toBe(oldId);
  },
);

it("recovers a definite handoff and recognizes the same live owner's committed result", async () => {
  const f = await consent();
  const receipt = await beginAuthorizationReceipt(f.e, f.user, f.approved);
  const result = await completeAuthorizationWithReceipt(receipt, {
    request: f.approved.request,
    userId: f.user.id,
    scope: f.approved.request.scope,
    metadata: { clientName: "Receipt Agent" },
    props: {
      userId: f.user.id,
      clientName: "Receipt Agent",
      issuedAt: Date.now(),
    },
  });
  expect(await cancelAdmittedAuthorizationReceipt(f.e)).toEqual({
    examined: false,
    cancelled: false,
  });
  expect(await recoverAuthorizationHandoff(f.e)).toEqual({
    examined: true,
    committed: true,
  });
  // No process-loss or negative-read assumption: a separate canonical
  // recovery invocation committed the exact persisted handoff first.
  await commitAuthorizationReceipt(receipt, { clientName: "Receipt Agent" });
  expect(await recoverAuthorizationHandoff(f.e)).toEqual({
    examined: false,
    committed: false,
  });
  const audits = await env.DB.prepare(
    "select actor_id,target_id,detail from audit_events where action='agent.grant' and target_id=?",
  )
    .bind(result.grantId)
    .all();
  expect(audits.results).toHaveLength(1);
  expect(audits.results[0]?.actor_id).toBe(f.user.id);
  expect(JSON.parse(audits.results[0]?.detail as string)).toEqual({
    clientId: f.client.clientId,
    clientName: "Receipt Agent",
  });
});

it("retains a definite handoff when the canonical store authority changed", async () => {
  const f = await consent();
  const receipt = await beginAuthorizationReceipt(f.e, f.user, f.approved);
  await completeAuthorizationWithReceipt(receipt, {
    request: f.approved.request,
    userId: f.user.id,
    scope: f.approved.request.scope,
    metadata: { clientName: "Receipt Agent" },
    props: {
      userId: f.user.id,
      clientName: "Receipt Agent",
      issuedAt: Date.now(),
    },
  });
  await env.DB.prepare(
    "insert into settings(key,value) values (?,?) on conflict(key) do update set value=excluded.value",
  )
    .bind(COPY_GEN_KEY, newId())
    .run();
  await expect(recoverAuthorizationHandoff(f.e)).rejects.toThrow(
    "Try connecting",
  );
  const value = await env.DB.prepare(
    "select value from settings where key like 'oauth:receipt:%' and json_extract(value,'$.clientId')=?",
  )
    .bind(f.client.clientId)
    .first<string>("value");
  const record = JSON.parse(value as string);
  expect(record.phase).toBe("unknown");
  expect(record.lastDefinitivePhase).toBe("provider");
  expect(record.operation.stage).toBe("provider-returned");
  expect(await maintainAuthorizationReceipts(f.e)).toMatchObject({
    outcome: "retained",
    reason: "pending",
    checkpointed: true,
    complete: false,
  });
  expect(await cancelAdmittedAuthorizationReceipt(f.e)).toEqual({
    examined: false,
    cancelled: false,
  });
});

it("reserves the complete receipt maintenance unit before touching cursor or receipts", async () => {
  const f = await consent();
  await beginAuthorizationReceipt(f.e, f.user, f.approved);
  const short = maintenanceBudget(f.e.DB, 31);
  expect(
    await withMaintenanceBudget(short, () =>
      maintainAuthorizationReceipts(f.e),
    ),
  ).toEqual({ outcome: "deferred", complete: false, checkpointed: false });
  expect(short.census.statements).toBe(0);
  expect(short.census.deferred).toBe(1);
  expect(short.held).toBe(0);
  const full = maintenanceBudget(f.e.DB);
  expect(
    await withMaintenanceBudget(full, () => maintainAuthorizationReceipts(f.e)),
  ).toMatchObject({
    outcome: "cancelled",
    complete: false,
    checkpointed: true,
  });
  expect(full.census.statements).toBe(6);
  expect(full.census.rejected).toBe(0);
  expect(full.held).toBe(0);
});

it("fairly advances past malformed work without deleting it or starving a valid owner", async () => {
  const f = await consent();
  const receipt = await beginAuthorizationReceipt(f.e, f.user, f.approved);
  const bad = "oauth:receipt:!malformed";
  await env.DB.prepare("insert into settings(key,value) values (?,?)")
    .bind(bad, "not-json")
    .run();
  const malformed = await maintainAuthorizationReceipts(f.e);
  expect(malformed).toMatchObject({
    outcome: "retained",
    reason: "malformed",
    complete: false,
    checkpointed: true,
  });
  expect(malformed.error).toBeInstanceOf(SyntaxError);
  expect(await maintainAuthorizationReceipts(f.e)).toMatchObject({
    outcome: "cancelled",
    complete: false,
    checkpointed: true,
  });
  expect(
    await env.DB.prepare("select value from settings where key=?")
      .bind(bad)
      .first("value"),
  ).toBe("not-json");
  await expect(
    completeAuthorizationWithReceipt(receipt, {
      request: f.approved.request,
      userId: f.user.id,
      scope: f.approved.request.scope,
      metadata: { clientName: "Receipt Agent" },
      props: {
        userId: f.user.id,
        clientName: "Receipt Agent",
        issuedAt: Date.now(),
      },
    }),
  ).rejects.toThrow("Try connecting");
});

it("fairly retains an authority-mismatched provider before processing the next valid admission", async () => {
  const stale = await consent();
  const receipt = await beginAuthorizationReceipt(
    stale.e,
    stale.user,
    stale.approved,
  );
  await completeAuthorizationWithReceipt(receipt, {
    request: stale.approved.request,
    userId: stale.user.id,
    scope: stale.approved.request.scope,
    metadata: { clientName: "Receipt Agent" },
    props: {
      userId: stale.user.id,
      clientName: "Receipt Agent",
      issuedAt: Date.now(),
    },
  });
  const staleKey = await env.DB.prepare(
    "select key from settings where key like 'oauth:receipt:%' and json_extract(value,'$.clientId')=?",
  )
    .bind(stale.client.clientId)
    .first<string>("key");
  await env.DB.prepare(
    "insert into settings(key,value) values (?,?) on conflict(key) do update set value=excluded.value",
  )
    .bind(COPY_GEN_KEY, newId())
    .run();
  const valid = await consent();
  await beginAuthorizationReceipt(valid.e, valid.user, valid.approved);
  const validKey = await env.DB.prepare(
    "select key from settings where key like 'oauth:receipt:%' and json_extract(value,'$.clientId')=?",
  )
    .bind(valid.client.clientId)
    .first<string>("key");
  expect(staleKey).toBeTruthy();
  expect(validKey).toBeTruthy();
  await env.DB.prepare("insert into settings(key,value) values (?,?)")
    .bind(
      "oauth:receipt-maintenance:cursor",
      JSON.stringify({
        v: 1,
        after: (validKey as string) < (staleKey as string) ? validKey : "",
      }),
    )
    .run();
  const owned = maintenanceBudget(valid.e.DB);
  const failed = await withMaintenanceBudget(owned, () =>
    runAuthorizationMaintenanceStage(valid.e, "receipt"),
  );
  expect(failed.complete).toBe(false);
  expect(failed.progress).toMatchObject({
    outcome: "retained",
    reason: "operation_failed",
    complete: false,
    checkpointed: true,
  });
  expect(failed.progress?.error).toBeInstanceOf(Error);
  expect(owned.census.operationFailures).toBe(1);
  expect(await maintainAuthorizationReceipts(valid.e)).toMatchObject({
    outcome: "cancelled",
    complete: false,
    checkpointed: true,
  });
  const record = JSON.parse(
    (await env.DB.prepare("select value from settings where key=?")
      .bind(staleKey)
      .first<string>("value")) as string,
  );
  expect(record.phase).toBe("unknown");
  expect(record.lastDefinitivePhase).toBe("provider");
});

it("collects only an exact reference-free terminal receipt and preserves audit and controls", async () => {
  const f = await consent();
  const receipt = await beginAuthorizationReceipt(f.e, f.user, f.approved);
  await completeAuthorizationWithReceipt(receipt, {
    request: f.approved.request,
    userId: f.user.id,
    scope: f.approved.request.scope,
    metadata: { clientName: "Receipt Agent" },
    props: {
      userId: f.user.id,
      clientName: "Receipt Agent",
      issuedAt: Date.now(),
    },
  });
  await commitAuthorizationReceipt(receipt, { clientName: "Receipt Agent" });
  const value = await env.DB.prepare(
    "select value from settings where key like 'oauth:receipt:%'",
  ).first<string>("value");
  const record = JSON.parse(value as string);
  const retained = maintenanceBudget(f.e.DB);
  expect(
    await withMaintenanceBudget(retained, () =>
      maintainAuthorizationReceipts(f.e),
    ),
  ).toMatchObject({
    outcome: "retained",
    reason: "referenced",
  });
  expect(retained.census.statements).toBe(8);
  expect(retained.held).toBe(0);
  await finishAuthorizationHandoff(receipt);
  const collected = maintenanceBudget(f.e.DB);
  expect(
    await withMaintenanceBudget(collected, () =>
      maintainAuthorizationReceipts(f.e),
    ),
  ).toMatchObject({
    outcome: "effect-collected",
    checkpointed: true,
  });
  expect(collected.census.statements).toBe(9);
  expect(collected.held).toBe(0);
  expect(await maintainAuthorizationReceipts(f.e)).toMatchObject({
    outcome: "manifest-collected",
  });
  expect(await maintainAuthorizationReceipts(f.e)).toMatchObject({
    outcome: "collected",
  });
  expect(
    await env.DB.prepare("select value from settings where key=?")
      .bind(`oauth:receipt:${record.owner}`)
      .first("value"),
  ).toBeNull();
  expect(
    await env.DB.prepare("select id from audit_events where id=?")
      .bind(record.auditId)
      .first("id"),
  ).toBe(record.auditId);
  expect(
    await env.DB.prepare(
      "select count(*) as n from settings where key like 'oauth:control:%'",
    ).first("n"),
  ).toBe(2);
});

it("meters a fixed positive recovery and its own terminal collection without losing its suffix", async () => {
  const f = await consent();
  const receipt = await beginAuthorizationReceipt(f.e, f.user, f.approved);
  await completeAuthorizationWithReceipt(receipt, {
    request: f.approved.request,
    userId: f.user.id,
    scope: f.approved.request.scope,
    metadata: { clientName: "Receipt Agent" },
    props: {
      userId: f.user.id,
      clientName: "Receipt Agent",
      issuedAt: Date.now(),
    },
  });
  const budget = maintenanceBudget(f.e.DB);
  expect(
    await withMaintenanceBudget(budget, () =>
      maintainAuthorizationReceipts(f.e),
    ),
  ).toMatchObject({
    outcome: "committed",
    checkpointed: true,
    complete: false,
  });
  expect(budget.census.statements).toBe(13);
  expect(budget.held).toBe(0);
  expect(
    await withMaintenanceBudget(budget, () =>
      maintainAuthorizationReceipts(f.e),
    ),
  ).toMatchObject({
    outcome: "effect-collected",
    checkpointed: true,
  });
  expect(budget.census.statements).toBe(22);
  expect(budget.census.rejected).toBe(0);
  expect(budget.held).toBe(0);
  const final = maintenanceBudget(f.e.DB);
  expect(
    await withMaintenanceBudget(final, () =>
      maintainAuthorizationReceipts(f.e),
    ),
  ).toMatchObject({ outcome: "manifest-collected" });
  expect(final.census.statements).toBe(10);
  expect(
    await withMaintenanceBudget(final, () =>
      maintainAuthorizationReceipts(f.e),
    ),
  ).toMatchObject({ outcome: "collected" });
  expect(final.census.statements).toBe(19);
});

it("refuses admission to a closed canonical client without provider mutations", async () => {
  const f = await consent();
  await env.DB.prepare("insert into settings(key,value) values (?,?)")
    .bind(
      `oauth:control:client:${encodeURIComponent(f.client.clientId)}`,
      JSON.stringify({ v: 1, generation: "existing", phase: "closing" }),
    )
    .run();
  await expect(
    beginAuthorizationReceipt(f.e, f.user, f.approved),
  ).rejects.toThrow("Try connecting");
  expect(
    await env.DB.prepare(
      "select count(*) n from settings where key like 'oauth:receipt:%' and json_extract(value,'$.clientId')=?",
    )
      .bind(f.client.clientId)
      .first("n"),
  ).toBe(0);
  expect(await oauthApi(f.e).lookupClient(f.client.clientId)).not.toBeNull();
});

it("re-reads canonical user policy after admission and proves a no-effect abort", async () => {
  const f = await consent();
  const receipt = await beginAuthorizationReceipt(f.e, f.user, f.approved);
  await env.DB.prepare("update users set status='suspended' where id=?")
    .bind(f.user.id)
    .run();
  await expect(
    completeAuthorizationWithReceipt(receipt, {
      request: f.approved.request,
      userId: f.user.id,
      scope: f.approved.request.scope,
      metadata: { clientName: "Receipt Agent" },
      props: {
        userId: f.user.id,
        clientName: "Receipt Agent",
        issuedAt: Date.now(),
      },
    }),
  ).rejects.toThrow("Try connecting");
  const record = await env.DB.prepare(
    "select value from settings where key like 'oauth:receipt:%' and json_extract(value,'$.clientId')=?",
  )
    .bind(f.client.clientId)
    .first<string>("value");
  expect(JSON.parse(record as string).phase).toBe("aborted");
  expect((await oauthApi(f.e).listUserGrantsPage(f.user.id)).items).toEqual([]);
});

it("retains receipt ownership and the exact error after a canonical dual partial write", async () => {
  const f = await consent();
  const error = new Error("KV returned an unknown grant write result");
  const put = vi.fn(async () => {
    throw error;
  });
  const e = {
    ...f.e,
    OAUTH_STORE: "dual",
    OAUTH_KV: {
      list: async () => ({ keys: [], list_complete: true }),
      get: async () => null,
      put,
    } as unknown as KVNamespace,
  };
  const receipt = await beginAuthorizationReceipt(e, f.user, f.approved);
  await expect(
    completeAuthorizationWithReceipt(receipt, {
      request: f.approved.request,
      userId: f.user.id,
      scope: f.approved.request.scope,
      metadata: { clientName: "Receipt Agent" },
      props: {
        userId: f.user.id,
        clientName: "Receipt Agent",
        issuedAt: Date.now(),
      },
    }),
  ).rejects.toBe(error);
  expect(put).toHaveBeenCalledTimes(1);
  const value = await env.DB.prepare(
    "select value from settings where key like 'oauth:receipt:%' and json_extract(value,'$.clientId')=?",
  )
    .bind(f.client.clientId)
    .first<string>("value");
  const record = JSON.parse(value as string);
  expect(record.phase).toBe("unknown");
  expect(
    await env.DB.prepare(
      "select count(*) n from oauth_kv where key>=? and key<? and json_extract(value,'$.metadata.oaReceiptOwner')=?",
    )
      .bind(`grant:${f.user.id}:`, `grant:${f.user.id}:\uffff`, record.owner)
      .first("n"),
  ).toBe(1);
  expect(
    await env.DB.prepare("select n from counters where key=?")
      .bind(`client:${f.client.clientId}`)
      .first("n"),
  ).toBeNull();
  await expect(
    commitAuthorizationReceipt(receipt, { clientName: "Receipt Agent" }),
  ).rejects.toThrow("Try connecting");
});

async function userEffects(e: Env) {
  const budget = maintenanceBudget(e.DB, 43);
  const out = await withMaintenanceBudget(budget, () =>
    advanceCutoffUserGrantEffects(e),
  );
  expect(out.admitted).toBe(true);
  if (!out.admitted) throw new Error("ordinary user effects deferred");
  expect(out.value.error).toBeUndefined();
  expect(out.value.operationFailed).toBe(false);
  expect(out.value.complete).toBe(false);
  expect(out.value.checkpointed).toBe(true);
  expect(out.value.census).toEqual(budget.census);
  expect(budget.census.statements).toBeLessThanOrEqual(43);
  expect(budget.census.rejected).toBe(0);
  expect(budget.held).toBe(0);
  return out.value;
}

for (const mode of ["d1", "dual"])
  it(`seals finite user membership before owned token and grant cleanup in ${mode} without deleting clients`, async (context) => {
    const f = await consent({
        OAUTH_STORE: mode,
        OAUTH_KV: mode === "dual" ? env.OAUTH_KV : undefined,
      }),
      foreign = await consent();
    const cimd = `https://user-cimd.example/${"a".repeat(300)}/metadata.json`;
    const realFetch = globalThis.fetch;
    const fetchSpy = vi
      .spyOn(globalThis, "fetch")
      .mockImplementation((input, init) => {
        const url =
          typeof input === "string"
            ? input
            : input instanceof URL
              ? input.href
              : input.url;
        if (url !== cimd) return realFetch(input, init);
        return Promise.resolve(
          new Response(
            JSON.stringify({
              client_id: cimd,
              client_name: "User CIMD",
              redirect_uris: [REDIRECT],
              grant_types: ["authorization_code", "refresh_token"],
              response_types: ["code"],
              token_endpoint_auth_method: "none",
            }),
            { headers: { "content-type": "application/json" } },
          ),
        );
      });
    try {
      const ids: string[] = [];
      let firstCode = "";
      const cimdUrl = new URL(`${APP}/oauth/authorize`);
      cimdUrl.search = new URLSearchParams({
        client_id: cimd,
        redirect_uri: REDIRECT,
        response_type: "code",
        code_challenge: f.proof.challenge,
        code_challenge_method: "S256",
      }).toString();
      const cimdRequest = await oauthApi(f.e).parseAuthRequest(
        new Request(cimdUrl),
      );
      for (let n = 0; n < 3; n++) {
        const result = await oauthApi(f.e).completeAuthorization({
          request: n === 2 ? cimdRequest : f.approved.request,
          userId: f.user.id,
          scope: f.approved.request.scope,
          props: { userId: f.user.id, issuedAt: Date.now(), sessionEpoch: 0 },
          metadata: {},
          revokeExistingGrants: false,
        });
        const code = new URL(result.redirectTo).searchParams.get(
          "code",
        ) as string;
        ids.push(code.split(":")[1]);
        if (n === 0) firstCode = code;
      }
      const other = await oauthApi(foreign.e).completeAuthorization({
        request: foreign.approved.request,
        userId: foreign.user.id,
        scope: foreign.approved.request.scope,
        props: { userId: foreign.user.id },
        metadata: {},
        revokeExistingGrants: false,
      });
      const otherId = (
        new URL(other.redirectTo).searchParams.get("code") as string
      ).split(":")[1];
      const tokenEnv = oauthEnv(f.e),
        ctx = createExecutionContext();
      const response = await authServer(tokenEnv).fetch(
        new Request(`${APP}/oauth/token`, {
          method: "POST",
          headers: { "content-type": "application/x-www-form-urlencoded" },
          body: new URLSearchParams({
            grant_type: "authorization_code",
            client_id: f.client.clientId,
            code: firstCode,
            redirect_uri: REDIRECT,
            code_verifier: f.proof.verifier,
          }),
        }),
        tokenEnv,
        ctx,
      );
      expect(response.status).toBe(200);
      await waitOnExecutionContext(ctx);
      const tokenKeys = await tokenEnv.OAUTH_KV.list({
        prefix: `token:${f.user.id}:${ids[0]}:`,
      });
      expect(tokenKeys.keys.length).toBeGreaterThan(0);
      // Static pre-existing legacy cutoff snapshot, with no primary demand.
      // This tests executor membership; actual caller capture has separate cases.
      await env.DB.prepare(
        "update users set status='suspended',status_changed_at=?,session_epoch=session_epoch+1 where id=?",
      )
        .bind(Date.now(), f.user.id)
        .run();
      const admission = await cutoffAdmission(f.e, f.user.id, "status");
      expect(admission.outcome).toBe("closed");
      expect((await userDrain(f.e)).outcome).toBe("producer-drained");
      expect((await userDrain(f.e)).outcome).toBe("writers-drained");
      const owner = admission.owner;
      if (mode === "d1") {
        // Sequential ordinary restore while the old retirement is still closed:
        // it must not admit a fresh old-generation SDK ticket or receipt.
        const aid = await seedUser(
            `closed-admission-admin-${newId()}@example.test`,
            "admin",
          ),
          admin = await getUser(f.e, aid);
        if (!admin) throw new Error("missing restore admin");
        const ctx = createExecutionContext();
        await establishStatusCutoff(
          f.e,
          f.user.id,
          "active",
          "admin_restore",
          admin,
          ctx,
        );
        await waitOnExecutionContext(ctx);
        const closed = prepareOAuthWriterEnv(f.e);
        await expect(
          oauthApi(closed).revokeGrant(ids[0], f.user.id),
        ).rejects.toThrow();
        expect(await finishOAuthWriterRequest(closed)).toMatchObject({
          complete: false,
        });
        expect(
          (
            await env.DB.prepare(
              "select key from settings where key>='oauth:writer:' and key<'oauth:writer;' and json_extract(value,'$.userId')=?",
            )
              .bind(f.user.id)
              .all()
          ).results,
        ).toEqual([]);
        const restored = await getUser(f.e, f.user.id);
        if (!restored) throw new Error("missing restored member");
        await expect(
          beginAuthorizationReceipt(f.e, restored, f.approved),
        ).rejects.toThrow();
      }
      const histogram: Record<string, number[]> = {};
      let complete = false,
        sawContinuation = false,
        sawSeal = false;
      for (let n = 0; n < 64; n++) {
        const stage = await userEffects(f.e);
        if (!stage.census) throw new Error("missing physical census");
        histogram[stage.outcome] ??= [];
        histogram[stage.outcome].push(stage.census.statements);
        const value = await env.DB.prepare(
          "select value from settings where key=?",
        )
          .bind(`oauth:user-retire-manifest:${owner}:header`)
          .first<string>("value");
        const header = JSON.parse(value as string);
        if (header.phase === "building") {
          sawContinuation ||= header.cursor !== null;
          for (const id of ids)
            expect(
              await oauthEnv(f.e).OAUTH_KV.get(`grant:${f.user.id}:${id}`),
            ).not.toBeNull();
          expect(header.effects).toBe(0);
        }
        if (stage.outcome === "manifest-sealed") {
          sawSeal = true;
          expect(header).toMatchObject({
            count: 3,
            cursor: null,
            completed: 0,
            effects: 0,
          });
          const members = await env.DB.prepare(
            "select value from settings where key>=? and key<?",
          )
            .bind(
              `oauth:user-retire-manifest:${owner}:member:`,
              `oauth:user-retire-manifest:${owner}:member;`,
            )
            .all<{ value: string }>();
          expect(
            members.results.map((v) => JSON.parse(v.value).clientId),
          ).toContain(cimd);
        }
        if (stage.outcome === "cleanup-complete") {
          complete = true;
          break;
        }
      }
      expect(complete).toBe(true);
      expect(sawSeal).toBe(true);
      expect(sawContinuation).toBe(true);
      for (const id of ids)
        expect(
          await oauthEnv(f.e).OAUTH_KV.get(`grant:${f.user.id}:${id}`),
        ).toBeNull();
      for (const key of tokenKeys.keys)
        expect(await oauthEnv(f.e).OAUTH_KV.get(key.name)).toBeNull();
      expect(
        await oauthApi(f.e).lookupClient(f.client.clientId),
      ).not.toBeNull();
      expect(
        await oauthApi(foreign.e).lookupClient(foreign.client.clientId),
      ).not.toBeNull();
      expect(
        await oauthEnv(foreign.e).OAUTH_KV.get(
          `grant:${foreign.user.id}:${otherId}`,
        ),
      ).not.toBeNull();
      const root = JSON.parse(
        (await env.DB.prepare("select value from settings where key=?")
          .bind(`oauth:user-retirement:${owner}`)
          .first<string>("value")) as string,
      );
      expect(root).toMatchObject({
        phase: "cleanup-complete",
        parentHandoff: { state: "pending" },
        cleanup: { count: 3 },
      });
      const control = JSON.parse(
        (await env.DB.prepare("select value from settings where key=?")
          .bind(`oauth:control:user:${f.user.id}`)
          .first<string>("value")) as string,
      );
      expect(control).toMatchObject({
        phase: "closing",
        generation: root.generation,
        closer: owner,
      });
      const terminalHistogram: Record<string, number[]> = {};
      let released = false;
      for (let n = 0; n < 64; n++) {
        const step = await userTerminal(f.e);
        if (!step.census) throw new Error("missing terminal census");
        terminalHistogram[step.outcome] ??= [];
        terminalHistogram[step.outcome].push(step.census.statements);
        if (step.outcome === "handoff-released") {
          released = true;
          break;
        }
      }
      expect(released).toBe(true);
      const verified = JSON.parse(
        (await env.DB.prepare("select value from settings where key=?")
          .bind(`oauth:user-retirement:${owner}`)
          .first<string>("value")) as string,
      );
      expect(verified.verification).toMatchObject({
        phase: "complete",
        members: 3,
        effects: root.cleanup.effects,
      });
      let freshGrant: string | undefined;
      if (mode === "d1") {
        const aid = await seedUser(
            `before-gc-admin-${newId()}@example.test`,
            "admin",
          ),
          admin = await getUser(f.e, aid);
        if (!admin) throw new Error("missing restore admin");
        const ctx = createExecutionContext();
        await establishStatusCutoff(
          f.e,
          f.user.id,
          "active",
          "admin_restore",
          admin,
          ctx,
        );
        await waitOnExecutionContext(ctx);
        const reopened = await withMaintenanceBudget(
          maintenanceBudget(f.e.DB, 30),
          () => reopenCompletedUserGrantRetirement(f.e, { userId: f.user.id }),
        );
        expect(reopened).toMatchObject({
          admitted: true,
          value: { outcome: "reopened", operationFailed: false },
        });
        const user = await getUserWithEpoch(f.e, f.user.id);
        if (!user) throw new Error("missing restored member");
        const receipt = await beginAuthorizationReceipt(
            f.e,
            user.user,
            f.approved,
          ),
          issuedAt = Math.max(Date.now(), (user.statusChangedAt ?? 0) + 1);
        const grant = await completeAuthorizationWithReceipt(receipt, {
          request: f.approved.request,
          userId: f.user.id,
          scope: f.approved.request.scope,
          metadata: { clientName: "Receipt Agent" },
          props: { userId: f.user.id, clientName: "Receipt Agent", issuedAt },
        });
        await commitAuthorizationReceipt(receipt, {
          clientName: "Receipt Agent",
        });
        freshGrant = grant.grantId;
        expect((await userEffects(f.e)).outcome).toBe("empty");
        expect(
          await checkAuthorizationAccess(f.e, {
            userId: f.user.id,
            grantId: grant.grantId,
            issuedAt,
          }),
        ).toBe(true);
      }
      let collected = false;
      for (let n = 0; n < 64; n++) {
        const step = await userTerminal(f.e, true);
        if (!step.census) throw new Error("missing collection census");
        terminalHistogram[step.outcome] ??= [];
        terminalHistogram[step.outcome].push(step.census.statements);
        if (step.outcome === "root-collected") {
          collected = true;
          break;
        }
      }
      expect(collected).toBe(true);
      if (freshGrant)
        expect(
          await oauthEnv(f.e).OAUTH_KV.get(`grant:${f.user.id}:${freshGrant}`),
        ).not.toBeNull();
      expect(
        await env.DB.prepare("select value from settings where key=?")
          .bind(`oauth:user-retirement:${owner}`)
          .first<string>("value"),
      ).toBeNull();
      expect(
        await oauthApi(f.e).lookupClient(f.client.clientId),
      ).not.toBeNull();
      expect(
        await oauthEnv(foreign.e).OAUTH_KV.get(
          `grant:${foreign.user.id}:${otherId}`,
        ),
      ).not.toBeNull();
      Object.assign(context.task.meta, {
        userTerminalCensus: terminalHistogram,
      });
      Object.assign(context.task.meta, { physicalSQLCensus: histogram });
      await context.annotate(JSON.stringify(histogram), "physical-sql-census");
      console.info("user_cleanup_census", mode, JSON.stringify(histogram));
    } finally {
      fetchSpy.mockRestore();
    }
  });

async function userTerminal(e: Env, gc = false) {
  const limit = gc ? 30 : 33;
  const budget = maintenanceBudget(e.DB, limit);
  const out = await withMaintenanceBudget(budget, () =>
    gc ? collectTerminalUserGrantRetirement(e) : advanceUserGrantTerminal(e),
  );
  expect(out.admitted).toBe(true);
  if (!out.admitted) throw new Error("ordinary user terminal frame deferred");
  expect(out.value.error).toBeUndefined();
  expect(out.value.operationFailed).toBe(false);
  expect(out.value.complete).toBe(false);
  expect(out.value.checkpointed).toBe(true);
  expect(out.value.census).toEqual(budget.census);
  expect(budget.census.statements).toBeLessThanOrEqual(limit);
  expect(budget.census.rejected).toBe(0);
  expect(budget.held).toBe(0);
  return out.value;
}

for (const family of ["receipt", "writer"] as const)
  it(`preserves ${family} incoming proof until user terminal handoff and reopens from a positive checkpoint after root GC`, async (context) => {
    const f = await consent();
    const issued = await oauthApi(f.e).completeAuthorization({
      request: f.approved.request,
      userId: f.user.id,
      scope: f.approved.request.scope,
      props: { userId: f.user.id },
      metadata: {},
      revokeExistingGrants: false,
    });
    const grantId = (
      new URL(issued.redirectTo).searchParams.get("code") as string
    ).split(":")[1];
    let live: ReturnType<typeof prepareOAuthWriterEnv> | undefined;
    if (family === "receipt") {
      const receipt = await beginAuthorizationReceipt(f.e, f.user, f.approved);
      expect(await claimAuthorizationProducer(receipt)).toMatchObject({
        claimed: true,
      });
    } else {
      live = prepareOAuthWriterEnv(f.e);
      await oauthApi(live).revokeGrant(grantId, f.user.id);
    }
    const original = JSON.parse(
      (await env.DB.prepare("select value from settings where key=?")
        .bind(`oauth:control:user:${f.user.id}`)
        .first<string>("value")) as string,
    );
    await suspendForUserRetirement(f.e, f.user.id);
    const admission = await cutoffAdmission(f.e, f.user.id, "status"),
      key = `oauth:user-retirement:${admission.owner}`;
    const ref = `oauth:${family === "writer" ? "writer" : "receipt"}-ref:${original.producer}:user-retirement:${admission.owner}`;
    const refValue = await env.DB.prepare(
      "select value from settings where key=?",
    )
      .bind(ref)
      .first<string>("value");
    expect(refValue).not.toBeNull();
    if (family === "receipt")
      expect((await userDrain(f.e)).outcome).toBe(
        "producer-never-entered-cancelled",
      );
    else {
      expect((await userDrain(f.e)).outcome).toBe("pending-original-lifetime");
      if (!live) throw new Error("missing original SDK lifetime");
      expect(await finishOAuthWriterRequest(live)).toMatchObject({
        complete: true,
      });
    }
    expect((await userDrain(f.e)).outcome).toBe("producer-drained");
    expect((await userDrain(f.e)).outcome).toBe("writers-drained");
    let completed = false;
    for (let n = 0; n < 32; n++)
      if ((await userEffects(f.e)).outcome === "cleanup-complete") {
        completed = true;
        break;
      }
    expect(completed).toBe(true);
    const histogram: Record<string, number[]> = {};
    let terminal = false;
    for (let n = 0; n < 64; n++) {
      const step = await userTerminal(f.e);
      if (!step.census) throw new Error("missing verification census");
      histogram[step.outcome] ??= [];
      histogram[step.outcome].push(step.census.statements);
      expect(
        await env.DB.prepare("select value from settings where key=?")
          .bind(ref)
          .first<string>("value"),
      ).toBe(refValue);
      if (step.outcome === "terminal-checkpointed") {
        terminal = true;
        break;
      }
      expect(step.outcome).toBe("terminal-verifying");
    }
    expect(terminal).toBe(true);
    expect(
      await env.DB.prepare("select value from settings where key=?")
        .bind(ref)
        .first<string>("value"),
    ).toBe(refValue);
    const before = JSON.parse(
      (await env.DB.prepare("select value from settings where key=?")
        .bind(key)
        .first<string>("value")) as string,
    );
    expect(before).toMatchObject({
      phase: "terminal",
      parentHandoff: { state: "pending" },
    });
    const handoff = await userTerminal(f.e);
    expect(handoff.outcome).toBe("handoff-released");
    expect(
      await env.DB.prepare("select value from settings where key=?")
        .bind(ref)
        .first<string>("value"),
    ).toBeNull();
    const checkpointed = await env.DB.prepare(
      "select value from settings where key=?",
    )
      .bind(key)
      .first<string>("value");
    const cp = JSON.parse(checkpointed as string);
    expect(cp.parentHandoff).toEqual({
      state: "released",
      proof: cp.terminal.proof,
    });
    const producerKey = `oauth:${family === "writer" ? "writer" : "receipt"}:${original.producer}`;
    let producerGone = false;
    for (let n = 0; n < 16; n++) {
      if (family === "writer") await writerGC(f.e);
      else {
        const out = await withMaintenanceBudget(
          maintenanceBudget(f.e.DB, 47),
          () => maintainAuthorizationReceipts(f.e),
        );
        expect(out.error).toBeUndefined();
      }
      if (
        (await env.DB.prepare("select value from settings where key=?")
          .bind(producerKey)
          .first<string>("value")) === null
      ) {
        producerGone = true;
        break;
      }
    }
    expect(producerGone).toBe(true);
    expect(
      await env.DB.prepare("select value from settings where key=?")
        .bind(key)
        .first<string>("value"),
    ).toBe(checkpointed);
    let rootGone = false;
    for (let n = 0; n < 48; n++) {
      const stage = await userTerminal(f.e, true);
      if (!stage.census) throw new Error("missing terminal census");
      histogram[stage.outcome] ??= [];
      histogram[stage.outcome].push(stage.census.statements);
      if (stage.outcome === "root-collected") {
        rootGone = true;
        break;
      }
    }
    expect(rootGone).toBe(true);
    const retired = JSON.parse(
      (await env.DB.prepare("select value from settings where key=?")
        .bind(`oauth:control:user:${f.user.id}`)
        .first<string>("value")) as string,
    );
    expect(retired).toMatchObject({
      phase: "retired",
      legacyAllowed: false,
      generation: original.generation,
      userCleanup: { proof: cp.terminal.proof },
    });
    await consumePositiveCapturedDemand(f.e, f.user.id);
    expect((await cutoffAdmission(f.e, f.user.id, "status")).outcome).toBe(
      "cleanup-complete",
    );
    expect(
      await env.DB.prepare("select value from settings where key=?")
        .bind(key)
        .first<string>("value"),
    ).toBeNull();
    const denied = await withMaintenanceBudget(
      maintenanceBudget(f.e.DB, 30),
      () => reopenCompletedUserGrantRetirement(f.e, { userId: f.user.id }),
    );
    expect(denied).toMatchObject({
      admitted: true,
      value: { outcome: "not-eligible", operationFailed: false },
    });
    const adminId = await seedUser(
        `reopen-admin-${newId()}@example.test`,
        "admin",
      ),
      admin = await getUser(f.e, adminId);
    if (!admin) throw new Error("missing admin");
    const ctx = createExecutionContext();
    await establishStatusCutoff(
      f.e,
      f.user.id,
      "active",
      "admin_restore",
      admin,
      ctx,
    );
    await waitOnExecutionContext(ctx);
    const reopened = await withMaintenanceBudget(
      maintenanceBudget(f.e.DB, 30),
      () => reopenCompletedUserGrantRetirement(f.e, { userId: f.user.id }),
    );
    expect(reopened).toMatchObject({
      admitted: true,
      value: { outcome: "reopened", operationFailed: false },
    });
    const current = await getUserWithEpoch(f.e, f.user.id);
    if (!current) throw new Error("missing reactivated user");
    const newReceipt = await beginAuthorizationReceipt(
        f.e,
        current.user,
        f.approved,
      ),
      issuedAt = Math.max(Date.now(), (current.statusChangedAt ?? 0) + 1);
    const fresh = await completeAuthorizationWithReceipt(newReceipt, {
      request: f.approved.request,
      userId: f.user.id,
      scope: f.approved.request.scope,
      metadata: { clientName: "Receipt Agent" },
      props: { userId: f.user.id, clientName: "Receipt Agent", issuedAt },
    });
    await commitAuthorizationReceipt(newReceipt, {
      clientName: "Receipt Agent",
    });
    expect((await userEffects(f.e)).outcome).toBe("empty");
    expect(
      await oauthEnv(f.e).OAUTH_KV.get(`grant:${f.user.id}:${fresh.grantId}`),
    ).not.toBeNull();
    expect(
      await checkAuthorizationAccess(f.e, {
        userId: f.user.id,
        grantId: fresh.grantId,
        issuedAt,
      }),
    ).toBe(true);
    const after = JSON.parse(
      (await env.DB.prepare("select value from settings where key=?")
        .bind(`oauth:control:user:${f.user.id}`)
        .first<string>("value")) as string,
    );
    expect(after.generation).not.toBe(original.generation);
    expect(after.legacyAllowed).toBe(false);
    Object.assign(context.task.meta, { userTerminalCensus: histogram });
  });

it("hands off an incoming CIMD receipt through its exact encoded client control", async (context) => {
  const f = await consent(),
    cimd = `https://incoming-cimd.example/${"a".repeat(300)}/metadata.json`,
    realFetch = globalThis.fetch;
  const spy = vi
    .spyOn(globalThis, "fetch")
    .mockImplementation((input, init) => {
      const url =
        typeof input === "string"
          ? input
          : input instanceof URL
            ? input.href
            : input.url;
      return url === cimd
        ? Promise.resolve(
            new Response(
              JSON.stringify({
                client_id: cimd,
                client_name: "Incoming CIMD",
                redirect_uris: [REDIRECT],
                grant_types: ["authorization_code", "refresh_token"],
                response_types: ["code"],
                token_endpoint_auth_method: "none",
              }),
              { headers: { "content-type": "application/json" } },
            ),
          )
        : realFetch(input, init);
    });
  try {
    const url = new URL(`${APP}/oauth/authorize`);
    url.search = new URLSearchParams({
      client_id: cimd,
      redirect_uri: REDIRECT,
      response_type: "code",
      code_challenge: f.proof.challenge,
      code_challenge_method: "S256",
    }).toString();
    const request = await oauthApi(f.e).parseAuthRequest(new Request(url)),
      receipt = await beginAuthorizationReceipt(f.e, f.user, {
        request,
        headers: new Headers(),
      });
    expect(await claimAuthorizationProducer(receipt)).toMatchObject({
      claimed: true,
    });
    await suspendForUserRetirement(f.e, f.user.id);
    const admitted = await cutoffAdmission(f.e, f.user.id, "status");
    expect((await userDrain(f.e)).outcome).toBe(
      "producer-never-entered-cancelled",
    );
    expect((await userDrain(f.e)).outcome).toBe("producer-drained");
    expect((await userDrain(f.e)).outcome).toBe("writers-drained");
    const encodedKey = `oauth:control:client:${encodeURIComponent(cimd)}`,
      clientBefore = await env.DB.prepare(
        "select value from settings where key=?",
      )
        .bind(encodedKey)
        .first<string>("value");
    expect(clientBefore).not.toBeNull();
    expect(
      await env.DB.prepare("select value from settings where key=?")
        .bind(`oauth:control:client:${cimd}`)
        .first<string>("value"),
    ).toBeNull();
    let clean = false;
    for (let n = 0; n < 32; n++)
      if ((await userEffects(f.e)).outcome === "cleanup-complete") {
        clean = true;
        break;
      }
    expect(clean).toBe(true);
    const histogram: Record<string, number[]> = {};
    let released = false;
    for (let n = 0; n < 32; n++) {
      const stage = await userTerminal(f.e);
      if (!stage.census) throw new Error("missing CIMD census");
      histogram[stage.outcome] ??= [];
      histogram[stage.outcome].push(stage.census.statements);
      if (stage.outcome === "handoff-released") {
        released = true;
        break;
      }
    }
    expect(released).toBe(true);
    expect(
      await env.DB.prepare("select value from settings where key=?")
        .bind(encodedKey)
        .first<string>("value"),
    ).toBe(clientBefore);
    const parent = JSON.parse(
      (await env.DB.prepare("select value from settings where key=?")
        .bind(`oauth:user-retirement:${admitted.owner}`)
        .first<string>("value")) as string,
    );
    expect(parent).toMatchObject({
      phase: "terminal",
      parentHandoff: { state: "released" },
      producerProof: { family: "receipt", phase: "aborted" },
    });
    Object.assign(context.task.meta, { userTerminalCensus: histogram });
  } finally {
    spy.mockRestore();
  }
});

it("collects an older terminal root without dropping a later same-generation user cutoff", async (context) => {
  const f = await consent(),
    aid = await seedUser(`successor-admin-${newId()}@example.test`, "admin"),
    admin = await getUser(f.e, aid);
  if (!admin) throw new Error("missing admin");
  const cutoff = async (status: "suspended" | "removed") => {
    const ctx = createExecutionContext();
    await establishStatusCutoff(
      f.e,
      f.user.id,
      status,
      status === "suspended" ? "admin_suspend" : "admin_remove",
      admin,
      ctx,
    );
    await waitOnExecutionContext(ctx);
    return cutoffAdmission(f.e, f.user.id, "status");
  };
  const finish = async () => {
    expect((await userDrain(f.e)).outcome).toBe("producer-drained");
    expect((await userDrain(f.e)).outcome).toBe("writers-drained");
    let done = false;
    for (let n = 0; n < 16; n++)
      if ((await userEffects(f.e)).outcome === "cleanup-complete") {
        done = true;
        break;
      }
    expect(done).toBe(true);
    done = false;
    for (let n = 0; n < 32; n++)
      if ((await userTerminal(f.e)).outcome === "handoff-released") {
        done = true;
        break;
      }
    expect(done).toBe(true);
  };
  const first = await cutoff("suspended");
  await finish();
  const oldKey = `oauth:user-retirement:${first.owner}`;
  const second = await cutoff("removed");
  expect(second.outcome).toBe("closed");
  expect(second.owner).not.toBe(first.owner);
  const nextKey = `oauth:user-retirement:${second.owner}`,
    foreign = await env.DB.prepare("select value from settings where key=?")
      .bind(nextKey)
      .first<string>("value"),
    control = await env.DB.prepare("select value from settings where key=?")
      .bind(`oauth:control:user:${f.user.id}`)
      .first<string>("value");
  expect(foreign).not.toBeNull();
  expect((await userTerminal(f.e, true)).outcome).toBe(
    "collection-checkpointed",
  );
  expect(
    await env.DB.prepare("select value from settings where key=?")
      .bind(nextKey)
      .first<string>("value"),
  ).toBe(foreign);
  expect(
    await env.DB.prepare("select value from settings where key=?")
      .bind(`oauth:control:user:${f.user.id}`)
      .first<string>("value"),
  ).toBe(control);
  await finish();
  const latestControl = await env.DB.prepare(
    "select value from settings where key=?",
  )
    .bind(`oauth:control:user:${f.user.id}`)
    .first<string>("value");
  const histogram: Record<string, number[]> = {};
  let gone = false;
  for (let n = 0; n < 64; n++) {
    const out = await userTerminal(f.e, true);
    if (!out.census) throw new Error("missing lineage census");
    histogram[out.outcome] ??= [];
    histogram[out.outcome].push(out.census.statements);
    const old = await env.DB.prepare("select value from settings where key=?")
        .bind(oldKey)
        .first<string>("value"),
      next = await env.DB.prepare("select value from settings where key=?")
        .bind(nextKey)
        .first<string>("value");
    if (old === null && next === null) {
      gone = true;
      break;
    }
  }
  expect(gone).toBe(true);
  expect(
    await env.DB.prepare("select value from settings where key=?")
      .bind(`oauth:control:user:${f.user.id}`)
      .first<string>("value"),
  ).toBe(latestControl);
  expect(JSON.parse(latestControl as string)).toMatchObject({
    phase: "retired",
    legacyAllowed: false,
    userCleanup: { owner: second.owner },
  });
  Object.assign(context.task.meta, { userTerminalCensus: histogram });
});

it("captures an immutable post-cutoff demand in the owner batch and keeps restored admission fenced until positive completion", async (context) => {
  const census: Record<string, number[]> = {};
  const f = await consent();
  const receipt = await beginAuthorizationReceipt(f.e, f.user, f.approved);
  const write = () =>
    postCutoffGrantDemandStatement(f.e, {
      userId: f.user.id,
      purpose: "status",
    });
  await f.e.DB.batch([
    f.e.DB.prepare(
      "update users set status='suspended',status_changed_at=12345,session_epoch=session_epoch+1 where id=?",
    ).bind(f.user.id),
    write(),
  ]);
  const demand = await f.e.DB.prepare(
    "select key,value from settings where key like 'oauth:cutoff-demand:%' and json_extract(value,'$.cutoff.id')=?",
  )
    .bind(f.user.id)
    .first<{ key: string; value: string }>();
  if (!demand) throw new Error("missing demand");
  const payload = JSON.parse(demand.value);
  expect(payload).toMatchObject({
    v: 1,
    purpose: "status",
    cutoff: { id: f.user.id, status: "suspended", changed: 12345 },
  });
  await write().run();
  expect(
    await f.e.DB.prepare(
      "select count(*) n from settings where key like 'oauth:cutoff-demand:%' and json_extract(value,'$.cutoff.id')=?",
    )
      .bind(f.user.id)
      .first<number>("n"),
  ).toBe(1);
  // Ordinary restore is not permission to ignore the already committed cutoff.
  await f.e.DB.prepare(
    "update users set status='active',status_changed_at=12346,session_epoch=session_epoch+1 where id=?",
  )
    .bind(f.user.id)
    .run();
  const restored = await getUser(f.e, f.user.id);
  if (!restored) throw new Error("missing restored user");
  await expect(
    beginAuthorizationReceipt(f.e, restored, f.approved),
  ).rejects.toThrow();
  expect(await claimAuthorizationProducer(receipt)).toMatchObject({
    claimed: false,
  });
  const advance = async () => {
    const budget = maintenanceBudget(f.e.DB, 35);
    const step = await withMaintenanceBudget(budget, () =>
      advanceOwnedUserGrantDemand(f.e, { demandKey: demand.key }),
    );
    expect(step.admitted).toBe(true);
    if (!step.admitted) throw new Error("demand deferred");
    expect(step.value.operationFailed).toBe(false);
    expect(budget.census.statements).toBeLessThanOrEqual(35);
    expect(budget.census.rejected).toBe(0);
    census[step.value.outcome] ??= [];
    census[step.value.outcome].push(budget.census.statements);
    Object.assign(context.task.meta, { demandCensus: census });
    return step.value;
  };
  const admitted = await advance();
  expect(admitted.outcome).toBe("closed");
  const rootKey = `oauth:user-retirement:${admitted.owner}`;
  expect(
    JSON.parse(
      (await f.e.DB.prepare("select value from settings where key=?")
        .bind(rootKey)
        .first<string>("value")) as string,
    ),
  ).toMatchObject({ cutoff: payload.cutoff, demand });
  // Claim refusal leaves an admitted ticket, which the fixed drain cancels
  // without provider entry. Each call is one durable normal stage.
  for (let n = 0; n < 8; n++) {
    const budget = maintenanceBudget(f.e.DB, 40);
    const step = await withMaintenanceBudget(budget, () =>
      advanceCutoffUserGrantRetirement(f.e),
    );
    expect(step.admitted).toBe(true);
    if (step.admitted) expect(step.value.error).toBeUndefined();
    const r = JSON.parse(
      (await f.e.DB.prepare("select value from settings where key=?")
        .bind(rootKey)
        .first<string>("value")) as string,
    );
    if (r.phase === "drained") break;
  }
  expect(
    JSON.parse(
      (await f.e.DB.prepare("select value from settings where key=?")
        .bind(rootKey)
        .first<string>("value")) as string,
    ).phase,
  ).toBe("drained");
  for (let n = 0; n < 8; n++) {
    await userEffects(f.e);
    const r = JSON.parse(
      (await f.e.DB.prepare("select value from settings where key=?")
        .bind(rootKey)
        .first<string>("value")) as string,
    );
    if (r.phase === "cleanup-complete") break;
  }
  expect(
    JSON.parse(
      (await f.e.DB.prepare("select value from settings where key=?")
        .bind(rootKey)
        .first<string>("value")) as string,
    ).phase,
  ).toBe("cleanup-complete");
  for (let n = 0; n < 10; n++) {
    await userTerminal(f.e);
    const r = JSON.parse(
      (await f.e.DB.prepare("select value from settings where key=?")
        .bind(rootKey)
        .first<string>("value")) as string,
    );
    if (r.parentHandoff.state === "released") break;
  }
  expect(
    JSON.parse(
      (await f.e.DB.prepare("select value from settings where key=?")
        .bind(rootKey)
        .first<string>("value")) as string,
    ).parentHandoff.state,
  ).toBe("released");
  // The demand ref protects this terminal root until receipt+deletion+release.
  expect((await userTerminal(f.e, true)).outcome).toBe("retained");
  expect(await advance()).toMatchObject({
    outcome: "cleanup-complete",
    demandComplete: true,
  });
  expect(await advance()).toMatchObject({
    outcome: "cleanup-complete",
    demandComplete: true,
  });
  expect(
    await f.e.DB.prepare("select value from settings where key=?")
      .bind(demand.key)
      .first(),
  ).toBeNull();
  for (let n = 0; n < 8; n++)
    if ((await userTerminal(f.e, true)).outcome === "root-collected") break;
  expect(
    await f.e.DB.prepare("select value from settings where key=?")
      .bind(rootKey)
      .first(),
  ).toBeNull();
  expect(await advance()).toMatchObject({
    outcome: "cleanup-complete",
    demandComplete: true,
  });
});

it("matches canonical post-cutoff SQL eligibility and retains a repeated guest tuple without an unsupported guest PATCH", async () => {
  const f = await consent();
  const purposes: PostCutoffGrantCleanupPurpose[] = [
    "status",
    "role-guest",
    "erase",
    "guest-lapse",
    "directory",
    "outbox",
  ];
  for (const state of [
    {
      status: "active",
      role: "member",
      changed: null,
      erased: null,
      guestLapsed: 0,
    },
    {
      status: "suspended",
      role: "member",
      changed: 20,
      erased: null,
      guestLapsed: 0,
    },
    {
      status: "removed",
      role: "guest",
      changed: 21,
      erased: null,
      guestLapsed: 1,
    },
  ] as const) {
    await f.e.DB.prepare(
      "update users set status=?,role=?,status_changed_at=?,erased_at=?,guest_lapsed=? where id=?",
    )
      .bind(
        state.status,
        state.role,
        state.changed,
        state.erased,
        state.guestLapsed,
        f.user.id,
      )
      .run();
    for (const purpose of purposes) {
      const result = await postCutoffGrantDemandStatement(f.e, {
        userId: f.user.id,
        purpose,
      }).run();
      expect(result.meta.changes).toBe(
        grantCleanupCutoffAllowed(state, purpose) ? 3 : 0,
      );
      if (grantCleanupCutoffAllowed(state, purpose))
        expect(
          (
            await postCutoffGrantDemandStatement(f.e, {
              userId: f.user.id,
              purpose,
            }).run()
          ).meta.changes,
        ).toBe(1); // gateway fence only: the exact existing demand is not rewritten
    }
  }
});

it("queues a later captured cutoff instead of adopting it before an earlier durable user demand", async () => {
  const f = await consent();
  for (const [epoch, status] of [
    [2, "suspended"],
    [3, "removed"],
  ] as const) {
    await f.e.DB.batch([
      f.e.DB.prepare(
        "update users set status=?,session_epoch=?,status_changed_at=? where id=?",
      ).bind(status, epoch, epoch, f.user.id),
      postCutoffGrantDemandStatement(f.e, {
        userId: f.user.id,
        purpose: "status",
      }),
    ]);
  }
  const rows = (
    await f.e.DB.prepare(
      "select key,value from settings where key like 'oauth:cutoff-demand:%' and json_extract(value,'$.cutoff.id')=? order by json_extract(value,'$.cutoff.epoch')",
    )
      .bind(f.user.id)
      .all<{ key: string; value: string }>()
  ).results;
  expect(rows).toHaveLength(2);
  const step = async (key: string) => {
    const budget = maintenanceBudget(f.e.DB, 35);
    const out = await withMaintenanceBudget(budget, () =>
      advanceOwnedUserGrantDemand(f.e, { demandKey: key }),
    );
    expect(out.admitted).toBe(true);
    if (!out.admitted) throw new Error("demand deferred");
    expect(out.value.error).toBeUndefined();
    expect(budget.census.statements).toBeLessThanOrEqual(35);
    return out.value;
  };
  expect((await step(rows[1].key)).outcome).toBe("pending");
  expect(
    await f.e.DB.prepare(
      "select key from settings where key like 'oauth:user-retirement:%'",
    ).first(),
  ).toBeNull();
  expect((await step(rows[0].key)).outcome).toBe("closed");
  expect((await step(rows[1].key)).outcome).toBe("pending");
  const finish = async (key: string) => {
    for (let n = 0; n < 4; n++)
      if ((await userDrain(f.e)).outcome === "writers-drained") break;
    for (let n = 0; n < 8; n++)
      if ((await userEffects(f.e)).outcome === "cleanup-complete") break;
    for (let n = 0; n < 10; n++)
      if ((await userTerminal(f.e)).outcome === "handoff-released") break;
    expect(await step(key)).toMatchObject({ demandComplete: true });
  };
  await finish(rows[0].key);
  expect((await step(rows[1].key)).outcome).toBe("closed");
  await finish(rows[1].key);
});

it("refuses a new SDK producer at the real claim CAS while a restored user's captured demand remains", async () => {
  const f = await consent();
  const issued = await oauthApi(f.e).completeAuthorization({
    request: f.approved.request,
    userId: f.user.id,
    scope: f.approved.request.scope,
    props: { userId: f.user.id },
    metadata: {},
    revokeExistingGrants: false,
  });
  const grantId = (
    new URL(issued.redirectTo).searchParams.get("code") as string
  ).split(":")[1];
  const original = await oauthEnv(f.e).OAUTH_KV.get(
    `grant:${f.user.id}:${grantId}`,
  );
  expect(original).not.toBeNull();
  await f.e.DB.batch([
    f.e.DB.prepare(
      "update users set status='suspended',status_changed_at=21,session_epoch=session_epoch+1 where id=?",
    ).bind(f.user.id),
    postCutoffGrantDemandStatement(f.e, {
      userId: f.user.id,
      purpose: "status",
    }),
  ]);
  await f.e.DB.prepare(
    "update users set status='active',status_changed_at=22,session_epoch=session_epoch+1 where id=?",
  )
    .bind(f.user.id)
    .run();
  const live = prepareOAuthWriterEnv(f.e);
  await expect(
    oauthApi(live).revokeGrant(grantId, f.user.id),
  ).rejects.toThrow();
  expect(await finishOAuthWriterRequest(live)).toMatchObject({
    complete: false,
  });
  expect(
    await oauthEnv(f.e).OAUTH_KV.get(`grant:${f.user.id}:${grantId}`),
  ).toBe(original);
  expect(
    await f.e.DB.prepare(
      "select json_extract(value,'$.producer') producer from settings where key=?",
    )
      .bind(`oauth:control:user:${f.user.id}`)
      .first<string>("producer"),
  ).toBeNull();
});

it("reuses a positive completion receipt for the same still-eligible guest cutoff without rebuilding cleanup", async () => {
  const f = await consent();
  const capture = () =>
    postCutoffGrantDemandStatement(f.e, {
      userId: f.user.id,
      purpose: "role-guest",
    });
  await f.e.DB.batch([
    f.e.DB.prepare(
      "update users set role='guest',session_epoch=session_epoch+1 where id=?",
    ).bind(f.user.id),
    capture(),
  ]);
  const demand = await f.e.DB.prepare(
    "select key,value from settings where key like 'oauth:cutoff-demand:%' and json_extract(value,'$.cutoff.id')=?",
  )
    .bind(f.user.id)
    .first<{ key: string; value: string }>();
  if (!demand) throw new Error("missing guest demand");
  const step = async () => {
    const budget = maintenanceBudget(f.e.DB, 35);
    const out = await withMaintenanceBudget(budget, () =>
      advanceOwnedUserGrantDemand(f.e, { demandKey: demand.key }),
    );
    expect(out.admitted).toBe(true);
    if (!out.admitted) throw new Error("guest demand deferred");
    expect(out.value.error).toBeUndefined();
    expect(budget.census.statements).toBeLessThanOrEqual(35);
    return out.value;
  };
  const admitted = await step();
  expect(admitted.outcome).toBe("closed");
  for (let n = 0; n < 4; n++)
    if ((await userDrain(f.e)).outcome === "writers-drained") break;
  for (let n = 0; n < 8; n++)
    if ((await userEffects(f.e)).outcome === "cleanup-complete") break;
  for (let n = 0; n < 10; n++)
    if ((await userTerminal(f.e)).outcome === "handoff-released") break;
  expect(await step()).toMatchObject({ demandComplete: true });
  for (let n = 0; n < 8; n++)
    if ((await userTerminal(f.e, true)).outcome === "root-collected") break;
  const before = await f.e.DB.prepare(
    "select session_epoch from users where id=?",
  )
    .bind(f.user.id)
    .first();
  // This is the actual companion again on the unchanged eligible row, not
  // a forged historical tuple or new authority. It fences until receipt readback.
  expect((await capture().run()).meta.changes).toBe(2);
  expect(await step()).toMatchObject({ demandComplete: true });
  expect(
    await f.e.DB.prepare("select value from settings where key=?")
      .bind(`oauth:user-retirement:${admitted.owner}`)
      .first(),
  ).toBeNull();
  expect(
    await f.e.DB.prepare("select value from settings where key=?")
      .bind(demand.key)
      .first(),
  ).toBeNull();
  expect(
    await f.e.DB.prepare("select session_epoch from users where id=?")
      .bind(f.user.id)
      .first(),
  ).toEqual(before);
});
