import { LINK_KIND_HEADER } from "@oa/bus-protocol";
import {
  AUTH_DAFNY_POLICY_FLAG,
  DESKTOP_APP_FLAG,
  MCP_PATH,
  MEMORY_MCP_PATH,
  normalizeHost as normHost,
} from "@oa/shared";
import { app } from "./app.js";
import { canConnect } from "./auth/agents.js";
import { withBrokerProps } from "./auth/broker-transport.js";
import { withCred } from "./auth/cred.js";
import { withDafnyPolicy } from "./auth/dafny-policy/runtime.js";
import { verifyPat } from "./auth/pat.js";
import { withPlanScope } from "./billing/features.js";
import { touchMachine, verifyMachineToken } from "./bus/machine-auth.js";
import { RELEASE_LAG_HUB, releaseOf } from "./bus/updates.js";
import { withReadBudget, withRetries } from "./db/retry.js";
import type { Env } from "./env.js";
import { cachedRuntimeFlags, runtimeFlags } from "./flags/index.js";
import { ApiError, errorJson } from "./http/errors.js";
import { appHostOpts, withSecurityHeaders } from "./http/middleware.js";
import { isSiteHost } from "./index.js";
import { createLazyModuleLoader } from "./lazy-do.js";
import {
  type McpTrackingState,
  noteMcpConnection,
  trackPreDispatchMcpRejection,
} from "./mcp/analytics.js";
import { desktopProofKey, rejectedSetup } from "./mcp/desktop-connection.js";
import { guardMcpEntry, linkOrUnlinked } from "./mcp/entry.js";
import {
  GATEWAY_ADMIT_CHECK_PATH,
  isGatewayCall,
  isGatewayPreflightCall,
  serveGatewayMcp,
  serveGatewayPreflight,
} from "./mcp/gateway-entry.js";
import {
  createMemoryServer,
  loadPerUserAlwaysOn,
} from "./mcp/memory-server.js";
import { serveAppHost } from "./mcp/oauth.js";
import {
  capMcpBody,
  createServer,
  type McpEndpoint,
  mcpHandler,
  mcpUnauthorized,
  mintMcpCaller,
  refuseReadOnlyMcpCall,
  refuseScopedMcpCall,
} from "./mcp/server.js";
import { mcpSession, sessionResponse } from "./mcp/session.js";
import { type AgentAttr, lateVersion } from "./services/agent-usage.js";
import { analyticsOn, mcpTrackingOn } from "./services/analytics.js";
import { busOn, reportLink } from "./services/bus.js";
import { getUserWithEpoch } from "./services/users.js";
import { PREVIOUS_RELEASE, VERSION } from "./version.gen.js";

// URL.hostname keeps the brackets for IPv6: "[::1]", never "::1".
const LOCAL_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);
const loadContentApp = createLazyModuleLoader(() => import("./content/app.js"));
const loadSiteApp = createLazyModuleLoader(() => import("./site/app.js"));
const loadXshareReceiver = createLazyModuleLoader(
  () => import("./services/xshare-receiver.js"),
);

/**
 * True for a host this Worker must not answer. It answers APP_HOST and
 * CONTENT_HOST only (route policy: a request whose host is neither gets a
 * plain 404, before any auth or D1). Under a WfP wildcard route this is what
 * keeps another install's hostname from reaching this one.
 *
 * Every install, hosted or self-hosted: setup always renders both hosts (it
 * refuses an empty, placeholder or duplicate pair), so a missing APP_HOST is
 * a broken config and fails closed; a missing CONTENT_HOST matches nothing. Dev (ENVIRONMENT=dev) also answers localhost/127.0.0.1/[::1], so
 * `wrangler dev` and the dev dashboard keep working. X-Forwarded-Host is
 * never consulted (URL.hostname only).
 */
function isForeignHost(env: Env, hostname: string): boolean {
  const appHost = normHost(env.APP_HOST ?? "");
  if (!appHost) return true;
  const host = normHost(hostname);
  if (host === appHost) return false;
  return !(env.ENVIRONMENT === "dev" && LOCAL_HOSTS.has(host));
}

const PAT_BEARER = /^\s*Bearer\s+(oa_pat_\S*)\s*$/i;
const MACHINE_BEARER = /^\s*Bearer\s+(oa_machine_\S*)\s*$/i;

/** /mcp with `Authorization: Bearer oa_pat_…`: the token's user, attributed to its label. */
function mcpWithPat(
  req: Request,
  env: Env,
  ctx: ExecutionContext,
  token: string,
  endpoint: McpEndpoint,
): Promise<Response> {
  return guardMcpEntry(req, () =>
    mcpWithPatUnguarded(req, env, ctx, token, endpoint),
  );
}

async function mcpWithPatUnguarded(
  req: Request,
  env: Env,
  ctx: ExecutionContext,
  token: string,
  endpoint: McpEndpoint,
): Promise<Response> {
  const authzAt = Date.now();
  const pat = await verifyPat(env, token, ctx, "mcp");
  const row = pat ? await getUserWithEpoch(env, pat.userId) : null;
  if (!pat || !row) return mcpUnauthorized(env, undefined, endpoint);
  // #3998: a stream key is write-only and bound to one stream; it never
  // reaches the tools, on either endpoint.
  if (pat.scope === "stream")
    return errorJson(
      403,
      "insufficient_scope",
      "This API key can only produce its own stream",
    );
  const { user, sessionEpoch } = row;
  // Members only, never a capped caller (a guest, a restricted member): the
  // same rule as an OAuth grant (canConnect).
  if (!canConnect(user))
    return mcpUnauthorized(env, "Only members can connect agents", endpoint);
  const startedAt = Date.now();
  const capped = await capMcpBody(req, env);
  if (capped instanceof Response) return capped;
  const patCred = {
    kind: "pat" as const,
    tokenId: pat.tokenId,
    scope: pat.scope,
    scopes: pat.scopes,
  };
  // #5782: refuse /memory/mcp outright for scoped PATs that grant neither
  // memory:read nor memory:write (blocks initialize/server/discover leaks).
  if (
    endpoint === MEMORY_MCP_PATH &&
    pat.scopes !== null &&
    !pat.scopes.includes("memory:read") &&
    !pat.scopes.includes("memory:write")
  ) {
    return errorJson(
      403,
      "insufficient_scope",
      "This token does not have permission for shared memory",
    );
  }
  // #5782: refuse any non-allowlisted tools/call on a fine-grained scoped PAT
  // with HTTP 403 insufficient_scope (enforced unconditionally).
  // #3997: refuse any non-allowlisted tools/call on a read-only PAT with HTTP
  // 403 insufficient_scope (enforced unconditionally, even when the flag is off).
  if (pat.scopes !== null || pat.scope === "read") {
    const refused =
      pat.scopes !== null
        ? await refuseScopedMcpCall(capped, endpoint, pat.scopes)
        : await refuseReadOnlyMcpCall(capped, endpoint);
    if (refused) {
      // Never await flag fetches or analytics before returning 403, and never
      // hit Quonfig over HTTP on a cold cache when MCP tracking is disabled.
      if (analyticsOn(env)) {
        const refusedReq = capped.clone();
        const refusedStatus = refused.status;
        ctx.waitUntil(
          (async () => {
            const effectiveFlags = await cachedRuntimeFlags(env, user);
            const pending: Promise<unknown>[] = [];
            await trackPreDispatchMcpRejection(refusedReq, refusedStatus, {
              env,
              flags: effectiveFlags,
              endpoint,
              user,
              agent: null,
              credential: patCred,
              linkKind: refusedReq.headers.get(LINK_KIND_HEADER) ?? undefined,
              exec: { waitUntil: (p) => void pending.push(p) },
              startedAt,
            });
            await Promise.allSettled(pending);
          })().catch(() => {}),
        );
      }
      return refused;
    }
  }
  const link = await linkOrUnlinked(env, user.id, capped, ctx);
  const verdict = await reportLink(env, user.id, `token:${pat.tokenId}`, link);
  const forgedOrInvalidProof =
    endpoint === MEMORY_MCP_PATH &&
    link.proofAttempted === true &&
    link.identity === undefined;
  const agent: AgentAttr = {
    name: pat.label,
    version: null,
    via: { kind: "token", id: pat.tokenId },
    ...(link.late ? { [lateVersion]: link.late } : {}),
    ...(link.identity ? { identity: link.identity } : {}),
    ...(!link.identity && link.why ? { unlinked: link.why } : {}),
    ...(verdict === "must" || forgedOrInvalidProof ? { mustLink: true } : {}),
    ...(verdict === "unknown" ? { linkUnknown: true } : {}),
  };
  let alwaysOn: Awaited<ReturnType<typeof loadPerUserAlwaysOn>> = [];
  if (
    endpoint === MEMORY_MCP_PATH &&
    (pat.scopes === null || pat.scopes.includes("memory:read"))
  ) {
    try {
      alwaysOn = await loadPerUserAlwaysOn(
        env,
        link.req,
        user,
        ctx,
        patCred,
        link.identity?.namespace,
      );
    } catch (e) {
      if (e instanceof ApiError && e.code === "unauthorized") {
        return mcpUnauthorized(env, e.message, endpoint);
      }
      throw e;
    }
  }
  const flags = await runtimeFlags(env, user, ctx, { allowStale: false });
  const session =
    endpoint === MEMORY_MCP_PATH
      ? {}
      : await mcpSession(link, env, flags, user, agent, authzAt);
  const analyticsState: McpTrackingState = { handled: false };
  const analyticsReq = mcpTrackingOn(env, flags) ? link.req.clone() : undefined;
  // Audit rows from these tools name the PAT (by id, never its text).
  let server: ReturnType<typeof createServer> | undefined;
  const res = await withDafnyPolicy(
    flags[AUTH_DAFNY_POLICY_FLAG] === true,
    () =>
      withCred({ kind: "pat", id: pat.tokenId }, () =>
        mcpHandler(
          env,
          () => {
            server =
              endpoint === MEMORY_MCP_PATH
                ? createMemoryServer({
                    env,
                    user,
                    caller: mintMcpCaller(user),
                    agent,
                    credential: patCred,
                    exec: ctx,
                    tokenScope: pat.scope,
                    tokenScopes: pat.scopes,
                    linkKind: link.linkKind,
                    flags,
                    alwaysOn,
                    analyticsState,
                  })
                : createServer({
                    viewerAgent: session.viewer,
                    env,
                    user,
                    sessionEpoch,
                    agent,
                    credential: patCred,
                    exec: ctx,
                    tokenScope: pat.scope,
                    tokenScopes: pat.scopes,
                    linkKind: link.linkKind,
                    flags,
                    analyticsState,
                  });
            return server;
          },
          endpoint,
          flags[DESKTOP_APP_FLAG] ? { user: user.id, ctx } : undefined,
        ).fetch(link.req, {
          // token is deliberately empty: tools never need it, and the SDK must not
          // be able to log or echo the PAT. clientId names the token row instead.
          authInfo: {
            token: "",
            clientId: `pat:${pat.tokenId}`,
            scopes: pat.scopes !== null ? [...pat.scopes] : [pat.scope],
          },
        }),
      ),
  );
  if (res.ok && req.method === "POST")
    noteMcpConnection(env, user.id, endpoint, patCred, ctx, {
      clientInfoName: server?.server.getClientVersion()?.name,
      linkKind: link.linkKind,
      agent,
      userAgent: req.headers.get("user-agent") ?? undefined,
    });
  if (analyticsReq && (res.status === 400 || res.status === 403)) {
    await trackPreDispatchMcpRejection(analyticsReq, res.status, {
      env,
      flags,
      endpoint,
      user,
      agent,
      credential: patCred,
      linkKind: link.linkKind,
      exec: ctx,
      startedAt,
      state: analyticsState,
    });
  }
  return sessionResponse(res, session);
}

/**
 * /mcp with `Authorization: Bearer oa_machine_…` (#3995, #3847): the machine's
 * user, attributed to its machine label. Strictly scoped to `/mcp` only so main
 * `/mcp` machine tokens never cross into `/memory/mcp`. Revoking the machine in
 * Settings > Machines immediately invalidates this token on the very next request.
 */
function mcpWithMachine(
  req: Request,
  env: Env,
  ctx: ExecutionContext,
  token: string,
): Promise<Response> {
  return guardMcpEntry(req, () =>
    mcpWithMachineUnguarded(req, env, ctx, token),
  );
}

async function mcpWithMachineUnguarded(
  req: Request,
  env: Env,
  ctx: ExecutionContext,
  token: string,
): Promise<Response> {
  const authzAt = Date.now();
  if (!busOn(env)) return mcpUnauthorized(env);
  const machine = await verifyMachineToken(env, token);
  const row = machine ? await getUserWithEpoch(env, machine.userId) : null;
  if (!machine || !row) return mcpUnauthorized(env);
  const { user, sessionEpoch } = row;
  if (!canConnect(user))
    return mcpUnauthorized(env, "Only members can connect agents");
  if (!(await touchMachine(env, machine, ctx))) return mcpUnauthorized(env);
  const startedAt = Date.now();
  const capped = await capMcpBody(req, env);
  if (capped instanceof Response) return capped;
  const link = await linkOrUnlinked(env, user.id, capped, ctx);
  // #3995: scope must-link per (machine, harness kind) so one linked interactive
  // harness enforces linking across daemon restarts without locking out
  // separate unlinked harnesses or headless callers sharing `oa_machine_...`.
  // Any explicitly presented proof that fails verification always fails closed
  // on writes (even on a never-linked machine).
  const harnessKind = link.identity?.kind ?? link.linkKind;
  const verdict = harnessKind
    ? await reportLink(
        env,
        user.id,
        `machine:${machine.id}:${harnessKind}`,
        link,
      )
    : "never";
  const forgedOrInvalidProof =
    link.proofAttempted === true && link.identity === undefined;
  const agent: AgentAttr = {
    name: machine.label,
    version: null,
    via: { kind: "machine", id: machine.id },
    ...(link.late ? { [lateVersion]: link.late } : {}),
    ...(link.identity ? { identity: link.identity } : {}),
    ...(!link.identity && link.why ? { unlinked: link.why } : {}),
    ...(verdict === "must" || forgedOrInvalidProof ? { mustLink: true } : {}),
    ...(verdict === "unknown" ? { linkUnknown: true } : {}),
  };
  const flags = await runtimeFlags(env, user, ctx, { allowStale: false });
  const machineCred = { kind: "machine" as const, machineId: machine.id };
  const session = await mcpSession(link, env, flags, user, agent, authzAt);
  const analyticsState: McpTrackingState = { handled: false };
  const analyticsReq = mcpTrackingOn(env, flags) ? link.req.clone() : undefined;
  const res = await withDafnyPolicy(
    flags[AUTH_DAFNY_POLICY_FLAG] === true,
    () =>
      withCred({ kind: "machine", id: machine.id }, () =>
        mcpHandler(
          env,
          () =>
            createServer({
              viewerAgent: session.viewer,
              env,
              user,
              sessionEpoch,
              agent,
              desktopProof: flags[DESKTOP_APP_FLAG]
                ? desktopProofKey(
                    link.req,
                    machine.id,
                    link.identity?.identityId,
                  )
                : undefined,
              credential: machineCred,
              exec: ctx,
              linkKind: link.linkKind,
              flags,
              analyticsState,
            }),
          "/mcp",
          flags[DESKTOP_APP_FLAG] ? { user: user.id, ctx } : undefined,
        ).fetch(link.req, {
          authInfo: {
            token: "",
            clientId: `machine:${machine.id}`,
            scopes: [],
          },
        }),
      ),
  );
  if (analyticsReq && (res.status === 400 || res.status === 403)) {
    await trackPreDispatchMcpRejection(analyticsReq, res.status, {
      env,
      flags,
      endpoint: MCP_PATH,
      user,
      agent,
      credential: machineCred,
      linkKind: link.linkKind,
      exec: ctx,
      startedAt,
      state: analyticsState,
    });
  }
  return sessionResponse(res, session);
}

// The deploy probe (or the first app request) observes a release even if every daemon is offline.
const observedBindings = new WeakSet<NonNullable<Env["BUS_HUB"]>>();
function observeRunningRelease(env: Env, ctx: ExecutionContext) {
  const ns = env.BUS_HUB;
  if (
    !ns ||
    !PREVIOUS_RELEASE ||
    !releaseOf(VERSION) ||
    !busOn(env) ||
    observedBindings.has(ns)
  )
    return;
  observedBindings.add(ns);
  ctx.waitUntil(
    ns
      .get(ns.idFromName(RELEASE_LAG_HUB))
      .observeRelease(VERSION, PREVIOUS_RELEASE)
      .catch((error) => {
        observedBindings.delete(ns);
        throw error;
      }),
  );
}

export function handleFetch(
  req: Request,
  env: Env,
  ctx: ExecutionContext,
): Promise<Response> {
  const e = withRetries(env);
  // The platform's broker capabilities (ctx.props) for this invocation,
  // then (hosted) the billing plan, read once for every features check.
  return withReadBudget(() =>
    withBrokerProps(ctx, () => withPlanScope(e, () => serve(req, e, ctx))),
  );
}

async function serve(
  req: Request,
  env: Env,
  ctx: ExecutionContext,
): Promise<Response> {
  // URL.hostname only: port stripped; X-Forwarded-Host is ignored.
  const url = new URL(req.url);
  if (normHost(url.hostname) === normHost(env.CONTENT_HOST ?? "")) {
    const { contentApp } = await loadContentApp();
    return await contentApp.fetch(req, env, ctx);
  }
  // #3313: an allowed custom-domain site host is served by siteApp, before the
  // foreign-host 404 (the 404 stays the answer for every other hostname).
  if (isSiteHost(env, url.hostname)) {
    const { siteApp } = await loadSiteApp();
    return await siteApp.fetch(req, env, ctx);
  }
  // Another install's hostname (WfP wildcard) or a stray alias: 404 before
  // auth, OAuth, the route policy or D1. Plain body, no other headers.
  if (isForeignHost(env, url.hostname))
    return new Response("Not found", { status: 404 });
  if (url.pathname.startsWith("/xshare/")) {
    const { receiveSharing } = await loadXshareReceiver();
    return await receiveSharing(req, env, ctx);
  }
  observeRunningRelease(env, ctx);
  const endpoint: McpEndpoint | null =
    url.pathname === MCP_PATH
      ? MCP_PATH
      : url.pathname === MEMORY_MCP_PATH
        ? MEMORY_MCP_PATH
        : null;
  // The MCP gateway's verified identity (cloud #849 Slice 3, #869): /mcp and
  // POST /_gateway/admit-check only, hosted only, props only (mcp/gateway-entry.ts).
  // Before the PAT and machine checks.
  if (isGatewayPreflightCall(env, req.method, url.pathname))
    return withSecurityHeaders(
      await serveGatewayPreflight(req, env),
      appHostOpts(env, req.method, url.pathname),
    );
  // Any other request under /_gateway/* (public/untrusted, self-hosted, or
  // non-POST) stops here with a fixed no-store 404 before OAuth dispatch or D1
  // so it can never hit oauthEnv/syncMarkers or ASSETS.
  if (
    url.pathname === GATEWAY_ADMIT_CHECK_PATH ||
    url.pathname === "/_gateway" ||
    url.pathname.startsWith("/_gateway/")
  )
    return withSecurityHeaders(
      req.method === "HEAD"
        ? new Response(null, {
            status: 404,
            headers: {
              "content-type": "application/json",
              "cache-control": "no-store",
            },
          })
        : errorJson(404, "not_found", "Not found", undefined, {
            "cache-control": "no-store",
          }),
      appHostOpts(env, req.method, url.pathname),
    );
  if (isGatewayCall(env, url.pathname))
    return withSecurityHeaders(
      await serveGatewayMcp(req, env, ctx),
      appHostOpts(env, req.method, url.pathname),
    );
  const authHeader = req.headers.get("authorization") ?? "";
  const pat = endpoint ? PAT_BEARER.exec(authHeader) : null;
  // #3847: machine tokens (`oa_machine_...`) are enrolled for the bus and /mcp
  // only — never allow main /mcp machine tokens to cross into /memory/mcp.
  const machine =
    !pat && url.pathname === MCP_PATH ? MACHINE_BEARER.exec(authHeader) : null;
  // PATs at /mcp and /memory/mcp and machine tokens
  // at /mcp; everything else through the OAuth servers: OAuth bearer at either
  // endpoint, the token/register/metadata endpoints, then the app.
  const res =
    pat?.[1] && endpoint
      ? await mcpWithPat(req, env, ctx, pat[1], endpoint)
      : machine?.[1]
        ? await mcpWithMachine(req, env, ctx, machine[1])
        : await serveAppHost(req, env, ctx, app);
  if (
    (res.status === 401 || res.status === 403) &&
    url.searchParams.has("oa_setup")
  )
    ctx.waitUntil(rejectedSetup(env, req).catch(() => {}));
  return withSecurityHeaders(res, appHostOpts(env, req.method, url.pathname));
}
