// /mcp as reached through the MCP gateway (cloud #849 Slice 3). The gateway
// has signed a person in once (Google or an emailed code), and calls this
// install with ctx.props.mcpGateway: a verified identity, no token. This
// install does not trust it as authority. On EVERY call it runs its own rules
// (the membership index is only a pointer): is there a member at that
// address, would this install's own login admit them by that method, is the
// grant newer than the row and the last status change, is the grant bound to
// that person and not revoked, and may they connect agents. A refusal is
// 401 { error: "gateway_identity_refused", reason } with a fixed reason word.
//
// Honoured only at /mcp (never /memory/mcp), only under HOSTED=1, and only
// with no Authorization header and no LOGIN prop (the gateway sends neither).
import { normalizeEmail } from "@oa/auth-core";
import { DESKTOP_APP_FLAG, MCP_PATH } from "@oa/shared";
import { z } from "zod";
import { canConnect } from "../auth/agents.js";
import {
  billingGate,
  loginPropPresent,
  mcpGatewayProp,
} from "../auth/broker-transport.js";
import { authConfig } from "../auth/config.js";
import { withCred } from "../auth/cred.js";
import { stmt } from "../db/stmt.js";
import type { Env } from "../env.js";
import { runtimeFlags } from "../flags/index.js";
import { logError } from "../log.js";
import { type AgentAttr, lateVersion } from "../services/agent-usage.js";
import { mcpTrackingOn } from "../services/analytics.js";
import { reportLink } from "../services/bus.js";
import { admitGatewayIdentity } from "../services/identity.js";
import { getUserWithEpoch } from "../services/users.js";
import {
  type McpTrackingState,
  noteMcpConnection,
  trackPreDispatchMcpRejection,
} from "./analytics.js";
import { guardMcpEntry, linkOrUnlinked } from "./entry.js";
import type { MemoryCredential } from "./memory-auth.js";
import { gatewayCutoffKey } from "./oauth-api.js";
import { capMcpBody, createServer, mcpHandler } from "./server.js";
import { mcpSession, sessionResponse } from "./session.js";

/** The one props version this install understands (D8). */
export const GATEWAY_PROPS_VERSION = 1;

/** Internal gateway-only admission preflight path (cloud #869). Never public. */
export const GATEWAY_ADMIT_CHECK_PATH = "/_gateway/admit-check";

const GatewayPropsSchema = z
  .strictObject({
    v: z.literal(GATEWAY_PROPS_VERSION),
    grantId: z.string().regex(/^[A-Za-z0-9_-]{1,80}$/),
    userId: z.string().regex(/^oagw_u_[A-Za-z0-9_-]{8,80}$/),
    workspaceId: z.string().regex(/^hosted:[A-Za-z0-9_-]{1,64}$/),
    email: z.string().max(254),
    issuedAt: z.number().int().positive(),
    method: z.enum(["google", "email"]),
    sub: z.string().min(1).max(255).nullable(),
    hd: z.string().min(1).max(255).nullable(),
  })
  .refine((p) => normalizeEmail(p.email) === p.email, "email not normalized")
  // sub is set if and only if the method is google; email has no hd.
  .refine((p) => (p.method === "google") === (p.sub !== null), "sub")
  .refine((p) => p.method === "google" || p.hd === null, "hd");

export type GatewayProps = z.infer<typeof GatewayPropsSchema>;

/**
 * Props for read-only workspace-picker preflight (cloud #869): runs before a
 * grant or gateway user exists, so it carries mode: "preflight" and neither
 * grantId nor userId. Strict mode discrimination prevents preflight props from
 * ever being accepted on /mcp.
 */
export const GatewayPreflightPropsSchema = z
  .strictObject({
    v: z.literal(GATEWAY_PROPS_VERSION),
    mode: z.literal("preflight"),
    workspaceId: z.string().regex(/^hosted:[A-Za-z0-9_-]{1,64}$/),
    email: z.string().max(254),
    issuedAt: z.number().int().positive().optional(),
    method: z.enum(["google", "email"]),
    sub: z.string().min(1).max(255).nullable(),
    hd: z.string().min(1).max(255).nullable(),
  })
  .refine((p) => normalizeEmail(p.email) === p.email, "email not normalized")
  // sub is set if and only if the method is google; email has no hd.
  .refine((p) => (p.method === "google") === (p.sub !== null), "sub")
  .refine((p) => p.method === "google" || p.hd === null, "hd");

export type GatewayPreflightProps = z.infer<typeof GatewayPreflightPropsSchema>;

/** A grant's last_seen_at moves at most this often. */
const GRANT_TOUCH_MS = 60_000;

const refused = (reason: string): Response =>
  Response.json(
    { error: "gateway_identity_refused", reason },
    { status: 401, headers: { "cache-control": "no-store" } },
  );

const preflightJson = (
  body: { ok: true } | { ok: false; reason: string },
): Response =>
  Response.json(body, {
    status: 200,
    headers: { "cache-control": "no-store" },
  });

/** Whether this call carries the gateway's props and is one this install honours. */
export function isGatewayCall(env: Env, path: string): boolean {
  return (
    path === MCP_PATH && env.HOSTED === "1" && mcpGatewayProp() !== undefined
  );
}

/**
 * Whether this call is a trusted read-only gateway admission preflight
 * (cloud #869): POST /_gateway/admit-check, hosted only, with ctx.props.mcpGateway.
 */
export function isGatewayPreflightCall(
  env: Env,
  method: string,
  path: string,
): boolean {
  return (
    method === "POST" &&
    path === GATEWAY_ADMIT_CHECK_PATH &&
    env.HOSTED === "1" &&
    mcpGatewayProp() !== undefined
  );
}

/**
 * Read-only admission & connect-eligibility preflight for the MCP gateway's
 * workspace picker (cloud #869). Runs the same install admission and
 * canConnect rules as serveGatewayMcpUnguarded, without ever writing to D1
 * (no gateway_grants insert/touch, no last_seen_at update, no user/identity
 * creation, no settings/audit writes).
 *
 * Intentionally does NOT reject on a past gateway_revoked:<userId> cutoff or
 * stale_grant: preflight runs before consent approval, and any grant minted
 * after the picker will carry a fresh issuedAt newer than prior revocations.
 */
export async function serveGatewayPreflight(
  req: Request,
  env: Env,
): Promise<Response> {
  // 1. One credential only: props alone. A LOGIN prop never comes with them.
  if (req.headers.has("authorization"))
    return Response.json(
      { error: "ambiguous_credentials" },
      { status: 400, headers: { "cache-control": "no-store" } },
    );
  if (loginPropPresent()) return refused("bad_props");
  // 2. Billing must be enforced as on the dispatch path; without the gate
  // billingActive is false and plan suspension caps would fail open.
  if (billingGate() === null)
    return Response.json(
      { error: "gateway_gates_missing" },
      { status: 503, headers: { "cache-control": "no-store" } },
    );
  // 3. Strict v1 preflight parse + workspace binding check.
  const parsed = GatewayPreflightPropsSchema.safeParse(mcpGatewayProp());
  if (!parsed.success) return refused("bad_props");
  const p = parsed.data;
  const installId = env.INSTALL_ID?.trim();
  if (installId && p.workspaceId !== `hosted:${installId}`)
    return refused("bad_props");
  try {
    // 4. The person, by address (NOCASE), through the install's own user read.
    const found = await stmt(env.DB, USER_BY_EMAIL)
      .bind(p.email)
      .first<{ id: string; createdAt: number }>();
    const row = found ? await getUserWithEpoch(env, found.id) : null;
    if (!found || !row)
      return preflightJson({ ok: false, reason: "not_member" });
    // 5. Admission parity with this install's own login (strictly read-only).
    const admit = await admitGatewayIdentity(
      env,
      authConfig(env),
      { method: p.method, email: p.email, sub: p.sub, hd: p.hd },
      row.user,
      undefined,
      { readOnly: true },
    );
    if (!admit.ok) return preflightJson({ ok: false, reason: admit.reason });
    // 6. Members only, never a capped/restricted/billing-suspended caller.
    if (!canConnect(row.user))
      return preflightJson({ ok: false, reason: "cannot_connect" });
    return preflightJson({ ok: true });
  } catch (e) {
    logError("gateway_preflight_failed", e);
    return preflightJson({ ok: false, reason: "unavailable" });
  }
}

const USER_BY_EMAIL =
  "select id, created_at as createdAt from users where email = ?1 limit 1";
const GRANT_ROW =
  "select user_id as userId, revoked_at as revokedAt, last_seen_at as lastSeenAt from gateway_grants where grant_id = ?1";
const GRANT_INSERT =
  "insert or ignore into gateway_grants (grant_id, user_id, first_seen_at, last_seen_at) values (?1, ?2, ?3, ?3)";
const GRANT_TOUCH =
  "update gateway_grants set last_seen_at = ?2 where grant_id = ?1 and last_seen_at < ?3";

export function serveGatewayMcp(
  req: Request,
  env: Env,
  ctx: ExecutionContext,
): Promise<Response> {
  return guardMcpEntry(req, () => serveGatewayMcpUnguarded(req, env, ctx));
}

async function serveGatewayMcpUnguarded(
  req: Request,
  env: Env,
  ctx: ExecutionContext,
): Promise<Response> {
  const authzAt = Date.now();
  // 1. One credential only: props alone. A LOGIN prop never comes with them.
  if (req.headers.has("authorization"))
    return Response.json(
      { error: "ambiguous_credentials" },
      { status: 400, headers: { "cache-control": "no-store" } },
    );
  if (loginPropPresent()) return refused("bad_props");
  // 2. Billing must be enforced as on the dispatch path; without the gate it
  // would fail open (billingActive false skips the plan checks).
  if (billingGate() === null)
    return Response.json(
      { error: "gateway_gates_missing" },
      { status: 503, headers: { "cache-control": "no-store" } },
    );
  // 3. Strict v1 parse.
  const parsed = GatewayPropsSchema.safeParse(mcpGatewayProp());
  if (!parsed.success) return refused("bad_props");
  const p = parsed.data;
  const installId = env.INSTALL_ID?.trim();
  if (installId && p.workspaceId !== `hosted:${installId}`)
    return refused("bad_props");
  // 4. The person, by address (NOCASE), through the install's own user read.
  const found = await stmt(env.DB, USER_BY_EMAIL)
    .bind(p.email)
    .first<{ id: string; createdAt: number }>();
  const row = found ? await getUserWithEpoch(env, found.id) : null;
  if (!found || !row) return refused("not_member");
  const { user, sessionEpoch, statusChangedAt } = row;
  // 5. Admission parity with this install's own login.
  const admit = await admitGatewayIdentity(
    env,
    authConfig(env),
    { method: p.method, email: p.email, sub: p.sub, hd: p.hd },
    user,
  );
  if (!admit.ok) return refused(admit.reason);
  // 6. A grant minted before this row existed (a reused address), or at or
  // before its last status change, is stale.
  if (
    p.issuedAt <= admit.createdAt ||
    (statusChangedAt !== null && p.issuedAt <= statusChangedAt)
  )
    return refused("stale_grant");
  // 6b. A revocation of all this person's grants reaches a grant this install
  // has never seen too: nothing minted at or before it is honoured.
  const cutoff = await stmt(env.DB, "select value from settings where key = ?1")
    .bind(gatewayCutoffKey(user.id))
    .first<{ value: string }>();
  if (cutoff && p.issuedAt <= Number(cutoff.value)) return refused("revoked");
  // 7. The grant is bound to the first person it called as, and can be revoked.
  const now = Date.now();
  await stmt(env.DB, GRANT_INSERT).bind(p.grantId, user.id, now).run();
  const grant = await stmt(env.DB, GRANT_ROW)
    .bind(p.grantId)
    .first<{ userId: string; revokedAt: number | null; lastSeenAt: number }>();
  if (!grant || grant.userId !== user.id) return refused("stale_grant");
  if (grant.revokedAt !== null) return refused("revoked");
  // 8. Members only, never a capped caller.
  if (!canConnect(user)) return refused("cannot_connect");
  // 9. The same pipeline as a machine token.
  if (now - grant.lastSeenAt >= GRANT_TOUCH_MS)
    ctx.waitUntil(
      stmt(env.DB, GRANT_TOUCH)
        .bind(p.grantId, now, now - GRANT_TOUCH_MS + 1)
        .run()
        .then(() => undefined)
        .catch(() => undefined),
    );
  const startedAt = Date.now();
  const capped = await capMcpBody(req, env);
  if (capped instanceof Response) return capped;
  const link = await linkOrUnlinked(env, user.id, capped, ctx);
  const verdict = await reportLink(env, user.id, `gateway:${p.grantId}`, link);
  const forgedOrInvalidProof =
    link.proofAttempted === true && link.identity === undefined;
  const agent: AgentAttr = {
    name: "MCP gateway",
    version: null,
    ...(link.late ? { [lateVersion]: link.late } : {}),
    ...(link.identity ? { identity: link.identity } : {}),
    ...(!link.identity && link.why ? { unlinked: link.why } : {}),
    ...(verdict === "must" || forgedOrInvalidProof ? { mustLink: true } : {}),
    ...(verdict === "unknown" ? { linkUnknown: true } : {}),
  };
  const flags = await runtimeFlags(env, user, ctx, { allowStale: false });
  const credential: MemoryCredential = {
    kind: "gateway_grant",
    grantId: p.grantId,
  };
  const session = await mcpSession(
    link,
    env,
    flags,
    user,
    agent,
    authzAt,
    `gateway:${p.grantId}`,
  );
  const analyticsState: McpTrackingState = { handled: false };
  const analyticsReq = mcpTrackingOn(env, flags) ? link.req.clone() : undefined;
  const res = await withCred({ kind: "gateway_grant", id: p.grantId }, () =>
    mcpHandler(
      env,
      () =>
        createServer({
          viewerAgent: session.viewer,
          env,
          user,
          sessionEpoch,
          agent,
          credential,
          exec: ctx,
          linkKind: link.linkKind,
          flags,
          analyticsState,
        }),
      "/mcp",
      flags[DESKTOP_APP_FLAG] ? { user: user.id, ctx } : undefined,
    ).fetch(link.req, {
      authInfo: { token: "", clientId: `gateway:${p.grantId}`, scopes: [] },
    }),
  );
  if (res.ok && req.method === "POST")
    noteMcpConnection(env, user.id, MCP_PATH, credential, ctx, {
      agent,
      linkKind: link.linkKind,
      userAgent: req.headers.get("user-agent") ?? undefined,
    });
  if (analyticsReq && (res.status === 400 || res.status === 403)) {
    await trackPreDispatchMcpRejection(analyticsReq, res.status, {
      env,
      flags,
      endpoint: MCP_PATH,
      user,
      agent,
      credential,
      linkKind: link.linkKind,
      exec: ctx,
      startedAt,
      state: analyticsState,
    });
  }
  return sessionResponse(res, session);
}
