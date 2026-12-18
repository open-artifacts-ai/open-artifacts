import {
  AuthorizationError,
  CimdFetchError,
  type GrantSummary,
  OAuthError,
  OAuthResourceServer,
} from "@cloudflare/workers-oauth-provider";
import type { McpServer } from "@modelcontextprotocol/server";
import {
  ApprovedFromSchema,
  AUTH,
  DESKTOP_APP_FLAG,
  MCP_PATH,
  MEMORY_FLAG,
  MEMORY_MCP_PATH,
  type Member,
  type OAuthClient,
  OAuthClientPatchSchema,
  R,
  RedirectKindSchema,
  type RuntimeFlags,
  resourceEndpointPath,
  stripNameControls,
} from "@oa/shared";
import type { Context } from "hono";
import { canConnect } from "../auth/agents.js";
import {
  caller,
  capOfCaller,
  interactiveSession,
  requireUser,
} from "../auth/authz.js";
import { withCred } from "../auth/cred.js";
import { orgCan } from "../auth/policy.js";
import { isStorageFailure } from "../db/storage-failure.js";
import type { Env } from "../env.js";
import { runtimeFlags } from "../flags/index.js";
import { resolveMemoryAlwaysOnLimit } from "../flags/memory-limit.js";
import { jsonBody, readCappedRequest } from "../http/body.js";
import { ApiError, errorJson } from "../http/errors.js";
import { type AppEnv, execCtx } from "../http/middleware.js";
import {
  checkFormCsrf,
  formCsrf,
  pageResponse as html,
  messagePage,
  sessionUser,
} from "../http/pages.js";
import { installCache } from "../install-cache.js";
import { logError, logWarn } from "../log.js";
import type { AppType } from "../routes/index.js";
import { ipKey } from "../runtime/routes.js";
import {
  type AgentAttr,
  clientVersionOf,
  dropGrantUsage,
  type GrantIdentity,
  type GrantUsage,
  grantUsage,
  lateVersion,
  pruneGrantUsage,
  redirectInfo,
  setGrantGithubReads,
  setGrantLabel,
  touchGrant,
  uaFamily,
} from "../services/agent-usage.js";
import { mcpTrackingOn } from "../services/analytics.js";
import { audit, auditText, userActor } from "../services/audit.js";
import { expireBusRoleProposalsOf, reportLink } from "../services/bus.js";
import { getSettings } from "../services/members.js";
import {
  formatMemoryReaches,
  memoryConsentSummary,
} from "../services/memory.js";
import { noteReferralStep } from "../services/referral-qualify.js";
import { getUser, getUserWithEpoch } from "../services/users.js";
import {
  type McpTrackingState,
  noteMcpConnection,
  trackPreDispatchMcpRejection,
} from "./analytics.js";
import { consentClientIcon } from "./client-marks.js";
import {
  CONSENT_TEMPLATE,
  MEMORY_CONSENT_TEMPLATE,
} from "./consent-template.js";
import { guardMcpEntry, linkOrUnlinked } from "./entry.js";
import { oauthTokenIdOf } from "./memory-auth.js";
import { createMemoryServer, loadPerUserAlwaysOn } from "./memory-server.js";
import {
  asIssuerRequest,
  authServer,
  desktopGrantActive,
  isMemoryEnabled,
  listAllUserGrants,
  lookupUserGrant,
  OAUTH,
  oauthApi,
  oauthRawEnv,
  withOAuthApiStore,
} from "./oauth-api.js";
import { isOAuthCopyRequest } from "./oauth-copy.js";
import {
  beginAuthorizationReceipt,
  checkOAuthWriterAccess,
  commitAuthorizationReceipt,
  completeAuthorizationWithReceipt,
  completeHttpGrantRevocation,
  enrollHttpGrantRevocation,
  finishOAuthWriterRequest,
  oauthWriterExecutionContext,
  prepareOAuthWriterEnv,
  recordOAuthWriterRequestFailure,
  retainAsyncOAuthCompletion,
} from "./oauth-receipts.js";
import {
  type OAuthEnv,
  OAuthStoreConfigError,
  oauthEnv,
  storeMisconfigured,
  syncStoreMarkers,
} from "./oauth-store.js";
import {
  markClientGranted,
  registrationAllowed,
  trackRegisteredClient,
} from "./registrations.js";
import {
  capMcpBody,
  createServer,
  issuerOrigin,
  type McpEndpoint,
  mcpHandler,
  mcpResource,
  mcpUnauthorized,
  mintMcpCaller,
} from "./server.js";
import { mcpSession, sessionResponse } from "./session.js";
import { fillTemplate } from "./template.js";

export { OAUTH, oauthApi } from "./oauth-api.js";

/** What a grant carries to the MCP handler (ctx.props) and in its metadata. */
export type GrantProps = {
  userId: string;
  clientName: string;
  /** When consent was approved (ms); compared with users.status_changed_at. */
  issuedAt?: number;
  /** Server-bound at coordinated issuance, never an HTTP request field. */
  sessionEpoch?: number;
  /** A combined Desktop consent ends when that sign-in is revoked. */
  desktopTokenId?: string;
};

const MAX_CLIENT_NAME = 64;
/** Client registrations per IP (IPv6: per /64) per window of RL_ANON. */
const REGISTER_KEY = "reg:ip:";
/** Token requests (grants and revocations) per IP (IPv6: per /64) per RL_ANON window. */
const TOKEN_IP_KEY = "tok:ip:";
/** Consent page renders (beginConsent: a KV write) per user per RL_ANON window. */
const CONSENT_KEY = "consent:u:";
const MAX_TOKEN_BODY = 16 * 1024;
const MAX_FORM_BYTES = 8 * 1024;
const GRANT_ID = /^[A-Za-z0-9_-]{1,128}$/;

/** Controls, bidi overrides/isolates and zero-width characters: they can disguise a name. */
const HIDDEN_CHARS =
  // biome-ignore lint/suspicious/noControlCharactersInRegex: stripping them is the point
  /[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2066-\u2069\ufeff]/g;

/** The client's self-asserted name, made safe to show and store (≤ 64 chars). */
export const clientNameOf = (name: string | undefined, fallback: string) =>
  (name?.replace(HIDDEN_CHARS, "").trim() || fallback)
    .replace(HIDDEN_CHARS, "")
    .slice(0, MAX_CLIENT_NAME);

/** What the grant's KV metadata holds (identity fields absent on grants from before them). */
type GrantMetadata = { clientName?: string } & Partial<GrantIdentity>;

/** The grant id of a provider access token (`{userId}:{grantId}:{secret}`). */
const grantIdOf = (token: string | undefined): string | null => {
  const id = token?.split(":")[1];
  return id && GRANT_ID.test(id) ? id : null;
};

/**
 * Bearer OAuth access tokens at /mcp and /memory/mcp: the grant's user,
 * attributed to the registered client name and the MCP clientInfo.version.
 * Each request records the grant's use in waitUntil (touchGrant: at most one
 * write a minute). Both endpoints run the same checks.
 */
const apiHandlerFor = (endpoint: McpEndpoint) => ({
  fetch(req: Request, env: Env, ctx: ExecutionContext) {
    return guardMcpEntry(req, () => apiFetch(req, env, ctx, endpoint));
  },
});

async function apiFetch(
  req: Request,
  env: Env,
  ctx: ExecutionContext,
  endpoint: McpEndpoint,
): Promise<Response> {
  const authzAt = Date.now();
  {
    const props = (ctx as ExecutionContext & { props?: Partial<GrantProps> })
      .props;
    const row = props?.userId
      ? await getUserWithEpoch(env, props.userId)
      : null;
    // A grant issued at or before the user's last status change (or with no
    // issuedAt, from before P3 T6) is refused: one minted during a
    // suspension, or missed by the KV revocation, never outlives it.
    if (
      !row ||
      (row.statusChangedAt !== null &&
        !((props?.issuedAt ?? 0) > row.statusChangedAt))
    )
      return mcpUnauthorized(env, undefined, endpoint);
    const { user } = row;
    // A member demoted to guest loses agent access (grants are also revoked).
    if (!canConnect(user))
      return mcpUnauthorized(env, "Only members can connect agents", endpoint);
    const grantId = grantIdOf(
      (ctx as ExecutionContext & { auth?: { token?: string } }).auth?.token,
    );
    // Identity, issuance epoch and status time came from the canonical
    // provider's verified/decrypted props, never HTTP JSON or current epoch.
    if (
      (await checkOAuthWriterAccess(env, {
        userId: user.id,
        grantId,
        issuedAt: props?.issuedAt,
        sessionEpoch: props?.sessionEpoch,
      })) === false
    )
      return mcpUnauthorized(env, undefined, endpoint);
    if (
      props?.desktopTokenId !== undefined &&
      (endpoint !== MEMORY_MCP_PATH ||
        !(await desktopGrantActive(env, user.id, props.desktopTokenId)))
    )
      return mcpUnauthorized(env, undefined, endpoint);
    // #1217/#3947: re-check memory.enabled for the authenticated user (allowStale: false)
    // before initializing or exposing L0 instructions on /memory/mcp.
    let flags: RuntimeFlags | undefined;
    if (endpoint === MEMORY_MCP_PATH) {
      flags = await runtimeFlags(env, user, ctx, { allowStale: false });
      if (flags[MEMORY_FLAG] !== true) {
        return errorJson(404, "not_found", "Not found");
      }
    }
    const startedAt = Date.now();
    const capped0 = await capMcpBody(req, env);
    if (capped0 instanceof Response) return capped0;
    const link = await linkOrUnlinked(env, user.id, capped0, ctx);
    const capped = link.req;
    const authInfo = (
      ctx as ExecutionContext & {
        auth?: { token?: string; expiresAt?: number };
      }
    ).auth;
    const tokenId = authInfo?.token
      ? await oauthTokenIdOf(authInfo.token)
      : null;
    const verdict = grantId
      ? await reportLink(env, user.id, `grant:${grantId}`, link)
      : "never";
    const forgedOrInvalidProof =
      endpoint === MEMORY_MCP_PATH &&
      link.proofAttempted === true &&
      link.identity === undefined;
    const agent: AgentAttr = {
      name: props?.clientName || "unknown agent",
      version: null,
      ...(grantId ? { via: { kind: "grant" as const, id: grantId } } : {}),
      ...(link.late ? { [lateVersion]: link.late } : {}),
      ...(link.identity ? { identity: link.identity } : {}),
      ...(!link.identity && link.why ? { unlinked: link.why } : {}),
      ...(verdict === "must" || forgedOrInvalidProof ? { mustLink: true } : {}),
      ...(verdict === "unknown" ? { linkUnknown: true } : {}),
    };
    const oauthCred = {
      kind: "oauth_grant" as const,
      grantId,
      tokenId,
      expiresAt: authInfo?.expiresAt ?? null,
      issuedAt: props?.issuedAt,
      desktopTokenId: props?.desktopTokenId,
    };
    let alwaysOn: Awaited<ReturnType<typeof loadPerUserAlwaysOn>> = [];
    if (endpoint === MEMORY_MCP_PATH) {
      try {
        alwaysOn = await loadPerUserAlwaysOn(
          env,
          capped,
          user,
          ctx,
          oauthCred,
          link.identity?.namespace,
        );
      } catch (e) {
        if (e instanceof ApiError && e.code === "unauthorized") {
          return mcpUnauthorized(env, e.message, endpoint);
        }
        throw e;
      }
    }
    flags ??= await runtimeFlags(env, user, ctx, { allowStale: false });
    const session =
      endpoint === MEMORY_MCP_PATH
        ? {}
        : await mcpSession(link, env, flags, user, agent, authzAt);
    const analyticsState: McpTrackingState = { handled: false };
    const analyticsReq = mcpTrackingOn(env, flags) ? capped.clone() : undefined;
    let server: McpServer | undefined;
    // Audit rows from these tools name the grant (by id, never the token).
    const res = await withCred({ kind: "oauth_grant", id: grantId }, () =>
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
                  credential: oauthCred,
                  exec: ctx,
                  clientVersion: true,
                  linkKind: link.linkKind,
                  flags,
                  alwaysOn,
                  analyticsState,
                })
              : createServer({
                  viewerAgent: session.viewer,
                  env,
                  user,
                  sessionEpoch: row.sessionEpoch,
                  agent,
                  credential: oauthCred,
                  exec: ctx,
                  clientVersion: true,
                  linkKind: link.linkKind,
                  flags,
                  analyticsState,
                });
          return server;
        },
        endpoint,
        flags[DESKTOP_APP_FLAG] ? { user: user.id, ctx } : undefined,
      )(capped, env, ctx),
    );
    if (analyticsReq && (res.status === 400 || res.status === 403)) {
      await trackPreDispatchMcpRejection(analyticsReq, res.status, {
        env,
        flags,
        endpoint,
        user,
        agent,
        credential: oauthCred,
        linkKind: link.linkKind,
        clientVersion: true,
        exec: ctx,
        startedAt,
        state: analyticsState,
      });
    }
    if (grantId) {
      const version = clientVersionOf(
        server?.server.getClientVersion()?.version,
      );
      ctx.waitUntil(
        touchGrant(env, grantId, user.id, version).catch((e) =>
          logError("grant_touch_failed", e),
        ),
      );
      if (res.ok && req.method === "POST")
        noteMcpConnection(env, user.id, endpoint, oauthCred, ctx, {
          flags,
          clientInfoName: server?.server.getClientVersion()?.name,
          linkKind: link.linkKind,
          agent,
          userAgent: req.headers.get("user-agent") ?? undefined,
        });
      noteReferralStep(env, user.id, "connected_agent", ctx);
    }
    return sessionResponse(res, session);
  }
}

/**
 * A failure inside the token check, by the request's store env. The resource
 * server turns any thrown error into a bare 503; serveAppHost rethrows this
 * one so its catch answers with the install's own 503 (storage unavailable,
 * with retry-after, or store misconfigured).
 */
const validatorFailures = new WeakMap<object, unknown>();

const resourceServersFor = installCache(
  () => new Map<string, OAuthResourceServer<Env, GrantProps>>(),
);

/**
 * One OAuth resource server per endpoint (built once per isolate and
 * resource URL): it serves that endpoint's RFC 9728 metadata and accepts only
 * tokens issued for its own resource, so a token for one endpoint is a 401 at
 * the other.
 */
export function resourceServer(
  env: Env,
  endpoint: McpEndpoint,
): OAuthResourceServer<Env, GrantProps> {
  const resource = mcpResource(env, endpoint);
  const resourceServers = resourceServersFor(env);
  let rs = resourceServers.get(resource);
  if (!rs) {
    rs = new OAuthResourceServer<Env, GrantProps>({
      resourceMetadata: {
        resource,
        authorization_servers: [new URL(resource).origin],
        bearer_methods_supported: ["header"],
        resource_name:
          endpoint === MEMORY_MCP_PATH
            ? "Open Artifacts memory"
            : "Open Artifacts",
      },
      handler: {
        fetch: (request, _store, context) =>
          apiHandlerFor(endpoint).fetch(request, oauthRawEnv(_store), context),
      },
      // The store env (oauthEnv) the request came in with: never raw env.
      validateToken: (store) => async (res, token) => {
        try {
          return await authServer(
            store,
            endpoint === MEMORY_MCP_PATH,
          ).validateToken<GrantProps>(res, token, store);
        } catch (e) {
          validatorFailures.set(store, e);
          throw e;
        }
      },
    });
    resourceServers.set(resource, rs);
  }
  return rs;
}

// Module-scope warm-up (startup limit, not a request's CPU): the first
// OAuthAuthorizationServer and OAuthResourceServer construction compiles their
// validation code, ~1 ms of a cold isolate's first request. The real ones need
// env, so they stay lazy; these use a placeholder host and are discarded.
{
  const warm = { APP_HOST: "warmup.invalid", ENVIRONMENT: "production" } as Env;
  authServer(warm, false);
  authServer(warm, true);
  resourceServer(warm, MCP_PATH);
  resourceServer(warm, MEMORY_MCP_PATH);
  resourceServersFor().clear();
}

/**
 * Dynamic client registration is unauthenticated and each one is a KV write
 * (Free plan: 1000/day): RL_ANON per client IP (`reg:ip:<ipKey>`, IPv6 per /64),
 * then an instance-wide daily cap in D1. Without the RL_ANON binding it fails
 * closed, except in dev (where only the daily cap applies).
 */
async function registrationLimited(
  req: Request,
  env: Env,
): Promise<Response | null> {
  if (req.method !== "POST" || new URL(req.url).pathname !== OAUTH.register)
    return null;
  const rl = env.RL_ANON as RateLimit | undefined;
  if (!rl && env.ENVIRONMENT !== "dev")
    return errorJson(503, "internal", "Client registration is unavailable");
  if (rl) {
    const ip = ipKey(req.headers.get("cf-connecting-ip") ?? "") ?? "unknown";
    const { success } = await rl.limit({ key: REGISTER_KEY + ip });
    if (!success)
      return errorJson(
        429,
        "rate_limited",
        "Too many client registrations",
        undefined,
        { "retry-after": "60" },
      );
  }
  // Instance-wide daily cap (D1, read only: rejected attempts write nothing).
  if (!(await registrationAllowed(env)))
    return errorJson(
      429,
      "rate_limited",
      "registration limit reached; try tomorrow",
    );
  return null;
}

/** OAuth-style JSON error for the token endpoint (RFC 6749 §5.2 shape). */
const tokenError = (status: number, error: string, description: string) =>
  new Response(JSON.stringify({ error, error_description: description }), {
    status,
    headers: {
      "content-type": "application/json",
      "cache-control": "no-store",
      ...(status === 429 ? { "retry-after": "60" } : {}),
    },
  });

const isTokenRequest = (req: Request) =>
  req.method === "POST" && new URL(req.url).pathname === OAUTH.token;

/**
 * /oauth/token before the provider: bodies over 16 KB → 413 (a body without
 * a numeric Content-Length is read through a capped reader and re-attached), then
 * RL_ANON per IP (`tok:ip:<ipKey>`) on every request, revocations included:
 * keyed on the caller, it cannot drain anyone else's bucket. Without RL_ANON
 * it fails closed outside dev. The per-client limit runs inside the provider,
 * after authentication (tokenExchangeCallback in oauth-api.ts).
 */
async function tokenGate(req: Request, env: Env): Promise<Request | Response> {
  const rl = env.RL_ANON as RateLimit | undefined;
  if (!rl && env.ENVIRONMENT !== "dev")
    return tokenError(
      503,
      "temporarily_unavailable",
      "Token endpoint is unavailable",
    );
  const tooLarge = () =>
    tokenError(413, "invalid_request", "Token request body is too large");
  let gated = req;
  const declared = req.headers.get("content-length") ?? "";
  if (/^\d+$/.test(declared)) {
    if (Number(declared) > MAX_TOKEN_BODY) return tooLarge();
  } else {
    try {
      const body = await readCappedRequest(req, MAX_TOKEN_BODY);
      gated = new Request(req, { body: body as Uint8Array<ArrayBuffer> });
    } catch {
      return tooLarge();
    }
  }
  if (!rl) return gated;
  const ip = ipKey(req.headers.get("cf-connecting-ip") ?? "") ?? "unknown";
  if ((await rl.limit({ key: TOKEN_IP_KEY + ip })).success) return gated;
  return tokenError(
    429,
    "temporarily_unavailable",
    "Too many token requests; try again in a minute",
  );
}

/** The MCP endpoint a path belongs to (the endpoint itself or beneath it), else null. */
const mcpEndpointOf = (path: string): McpEndpoint | null => {
  for (const e of [MCP_PATH, MEMORY_MCP_PATH] as const)
    if (path === e || path.startsWith(`${e}/`)) return e;
  return null;
};

const PROTECTED_RESOURCE_META = "/.well-known/oauth-protected-resource";

const NO_TOKEN_HINT =
  "No token sent. Check that your MCP client actually sends the token (a client running as a background service may not see your shell's environment), or connect with OAuth instead.";

/**
 * The provider's 401 at /mcp when no bearer token parses has an empty body;
 * clients then show only "HTTP 401". Adds an RFC 6750-style JSON body and keeps
 * the provider's headers (the WWW-Authenticate OAuth discovery challenge) as is.
 * Missing header → invalid_token; empty `Bearer` or a malformed header → invalid_request.
 */
function explainNoToken(req: Request, res: Response): Response {
  if (mcpEndpointOf(new URL(req.url).pathname) === null) return res;
  const auth = req.headers.get("authorization");
  const empty = auth !== null && /^(bearer)?$/i.test(auth.trim());
  // A well-formed bearer token the resource server parsed and refused
  // (unknown, expired, revoked, or issued for the other endpoint). Must match
  // the provider's Bearer parser (no commas or whitespace in the token) and
  // its invalid_token challenge so malformed headers like `Bearer foo,bar`
  // stay `invalid_request`.
  const refused =
    auth !== null &&
    /^bearer[\t ]+[^\s,]+$/i.test(auth.trim()) &&
    /\berror="invalid_token"/.test(res.headers.get("www-authenticate") ?? "");
  const body = refused
    ? { error: "invalid_token", error_description: "Invalid access token" }
    : auth === null || empty
      ? {
          error: auth === null ? "invalid_token" : "invalid_request",
          error_description: NO_TOKEN_HINT,
        }
      : {
          error: "invalid_request",
          error_description:
            "The Authorization header is malformed; send `Authorization: Bearer <token>`, or connect with OAuth instead.",
        };
  const headers = new Headers(res.headers);
  headers.set("content-type", "application/json");
  return new Response(JSON.stringify(body), { status: 401, headers });
}

/**
 * A transient D1 or KV failure (db/storage-failure.ts, the classifier
 * db/retry.ts uses) inside the provider: RFC 6749 5.2 JSON, 503, retry soon
 * (#2155). The log line has the route and the error class only.
 *
 * Single-use codes: the provider reads the grant, then saves it with the code
 * dropped (saveGrantWithTTL), then writes the access token. A 503 before the
 * grant save leaves the code unredeemed, so the same request may be retried.
 * A 503 from the access-token write comes after the save: the code is
 * already consumed and a retry gets invalid_grant; the agent must restart
 * authorization. Redeem semantics are the provider's and unchanged here.
 */
function temporarilyUnavailable(req: Request, e: unknown): Response {
  logWarn("oauth_storage_unavailable", undefined, {
    route: new URL(req.url).pathname,
    class: e instanceof Error ? e.name : typeof e,
  });
  return new Response(
    JSON.stringify({
      error: "temporarily_unavailable",
      error_description:
        "The server's storage is briefly unavailable. Try again in a few seconds. An authorization code that failed this way may already be used; if it is rejected on retry, start authorization again.",
    }),
    {
      status: 503,
      headers: {
        "content-type": "application/json",
        "retry-after": "2",
        "cache-control": "no-store",
      },
    },
  );
}

/** The app: everything on the app host the OAuth servers do not serve. */
export type AppHandler = {
  fetch(
    req: Request,
    env: Env,
    ctx: ExecutionContext,
  ): Response | Promise<Response>;
};

/** Everything on the app host except PAT-authenticated /mcp and /memory/mcp. */
export async function serveAppHost(
  req: Request,
  env: Env,
  ctx: ExecutionContext,
  app: AppHandler,
): Promise<Response> {
  const limited = await registrationLimited(req, env);
  if (limited) return limited;
  if (isTokenRequest(req)) {
    const gated = await tokenGate(req, env);
    if (gated instanceof Response) return gated;
    req = gated;
  }
  // This install's OAuth store (OAUTH_STORE), one per request; the app and
  // the /mcp handler get it too, so their helpers share its cache. /healthz
  // only reads (oauthStoreHealth): the markers are written on serve paths.
  // kv refuses leaving d1 at its first store operation, which may run
  // inside the provider: that refusal is the same 503.
  let res: Response | undefined;
  try {
    // The copy route checks them itself (mcp/oauth-copy.ts), so it can say
    // "markers" once its key verifies.
    const path = new URL(req.url).pathname;
    // #1217, #3947: fail closed with 404 on /memory/mcp and its protected-resource
    // metadata when Quonfig memory.enabled is off.
    const memorySurface =
      mcpEndpointOf(path) === MEMORY_MCP_PATH ||
      path === `${PROTECTED_RESOURCE_META}${MEMORY_MCP_PATH}` ||
      path.startsWith(`${PROTECTED_RESOURCE_META}${MEMORY_MCP_PATH}/`);
    if (memorySurface && !(await isMemoryEnabled(env, ctx))) {
      return errorJson(404, "not_found", "Not found");
    }
    if (path !== "/healthz" && !isOAuthCopyRequest(env, path))
      await syncStoreMarkers(env, {
        // Provider entry mutations need fresh mode markers here. Ordinary
        // app routes retain main's resolved-value cache; any canonical
        // OAuth mutation they actually invoke still checks fresh authority
        // in its exact writer admission before the first store effect.
        fresh:
          req.method !== "GET" &&
          req.method !== "HEAD" &&
          (mcpEndpointOf(path) !== null ||
            Object.values(OAUTH).some((p) => p === path)),
      });
    const store = prepareOAuthWriterEnv(
      env,
      isTokenRequest(req) ? { tokenRequest: true } : undefined,
    );
    const ownedContext = oauthWriterExecutionContext(store, ctx);
    // OA services keep their original raw domain bindings; canonical OAuth
    // helpers JOIN the one request-private SDK store through this scope.
    const rawApp: AppHandler = {
      fetch: (request, _store, context) => {
        return app.fetch(request, env, context);
      },
    };
    let failure: unknown;
    let failed = false;
    try {
      res = await withOAuthApiStore(env, store, async () => {
        if (
          path === OAUTH.token ||
          path === OAUTH.register ||
          path.startsWith("/.well-known/oauth-authorization-server")
        ) {
          const memoryOn = await isMemoryEnabled(env, ownedContext);
          return authServer(env, memoryOn).fetch(
            asIssuerRequest(req, env),
            store,
            ownedContext,
          );
        }
        if (
          mcpEndpointOf(path) !== null ||
          path.startsWith(PROTECTED_RESOURCE_META)
        ) {
          const endpoint =
            mcpEndpointOf(path) ??
            (path === `${PROTECTED_RESOURCE_META}${MEMORY_MCP_PATH}`
              ? MEMORY_MCP_PATH
              : MCP_PATH);
          const response = await resourceServer(env, endpoint).fetch(
            asIssuerRequest(req, env),
            store,
            ownedContext,
          );
          if (validatorFailures.has(store)) throw validatorFailures.get(store);
          return response;
        }
        if (!rawApp.fetch) throw new Error("oauth_app_handler_missing");
        return rawApp.fetch(req, store, ownedContext);
      });
      if (req.method === "POST" && path === OAUTH.register)
        await trackRegisteredClient(store, res);
    } catch (error) {
      failed = true;
      failure = error;
      recordOAuthWriterRequestFailure(store, error);
    }
    if (
      !failed &&
      res?.status === 202 &&
      (await retainAsyncOAuthCompletion(store, ctx))
    )
      return res;
    try {
      const finished = await finishOAuthWriterRequest(store);
      // Keep the provider/app's actual failure response after the owned
      // lifetime drains. This does not turn an unknown/queued writer into a
      // positive completion or release it: finish retained that exact owner.
      // Never return a success response from an incomplete request.
      const handledFailure = !!res && res.status >= 400 && res.status < 600;
      if (!finished.complete && !handledFailure)
        throw (
          ("error" in finished ? finished.error : undefined) ??
          new ApiError(
            "storage_unavailable",
            "Authorization is still completing. Try again.",
          )
        );
    } catch (error) {
      if (failed && failure !== error)
        throw new AggregateError(
          [failure, error],
          "oauth_request_and_completion_failed",
        );
      throw error;
    }
    if (failed) throw failure;
    if (!res)
      throw new ApiError(
        "storage_unavailable",
        "Authorization is still completing. Try again.",
      );
  } catch (e) {
    if (e instanceof OAuthStoreConfigError) return storeMisconfigured(e);
    if (isStorageFailure(e)) return temporarilyUnavailable(req, e);
    throw e;
  }
  if (res.status === 401 && res.body === null) return explainNoToken(req, res);
  return res;
}

// ------------------------------------------------------------------ consent

const membersOnly = () =>
  messagePage(
    "Only members can connect agents",
    "Ask an admin of this workspace to make you a member, then try connecting again.",
    403,
  );

/** The consent form's CSRF scope (http/pages.ts formCsrf). */
const CONSENT_SCOPE = "oauth-consent";

/** `{exp}.{hmac}` bound to the session user and the consent handle (itself single-use). */
const consentCsrf = (env: Env, uid: string, handle: string) =>
  formCsrf(env, CONSENT_SCOPE, uid, handle);

const checkConsentCsrf = (
  env: Env,
  uid: string,
  handle: string,
  token: string,
): Promise<boolean> => checkFormCsrf(env, CONSENT_SCOPE, uid, handle, token);

/** parseAuthRequest/approve/deny failures: redirect only when the library says it's safe. */
function authorizeError(e: unknown): Response {
  if (e instanceof AuthorizationError) {
    if (e.redirectTo)
      return new Response(null, {
        status: 302,
        headers: { location: e.redirectTo, "cache-control": "no-store" },
      });
    return messagePage(
      "Can't connect this agent",
      `${e.description || e.code}. Start connecting again from your agent.`,
      400,
    );
  }
  if (e instanceof CimdFetchError)
    return messagePage(
      "Can't connect this agent",
      "This app could not be verified.",
      400,
    );
  throw e;
}

/** An authorization request for the memory endpoint, which cannot be granted yet. */
const memoryNotOpen = (
  env: Env,
  request: { redirectUri: string; state?: string },
): AuthorizationError =>
  new AuthorizationError("invalid_target", {
    description: "The memory connection is not open yet.",
    redirectUri: request.redirectUri,
    state: request.state,
    issuer: issuerOrigin(env),
  });

async function showConsent(c: Context<AppEnv>): Promise<Response> {
  const url = new URL(c.req.url);
  const here = `${url.pathname}${url.search}`;
  const login = `${AUTH.login}?next=${encodeURIComponent(here)}`;
  const user = sessionUser(c);
  if (!user)
    return new Response(null, {
      status: 302,
      headers: { location: login, "cache-control": "no-store" },
    });
  if (!canConnect(user)) return membersOnly();
  // beginConsent writes KV: cap renders per user (RL_ANON, when bound).
  const rl = c.env.RL_ANON as RateLimit | undefined;
  if (rl && !(await rl.limit({ key: CONSENT_KEY + user.id })).success)
    return messagePage(
      "Too many requests",
      "Wait a minute, then start connecting again from your agent.",
      429,
    );
  const memoryOn = await isMemoryEnabled(c.env, execCtx(c), user);
  const oauth = oauthApi(c.env, memoryOn);
  try {
    const request = await oauth.parseAuthRequest(
      asIssuerRequest(c.req.raw, c.env),
    );
    const isMemoryTarget =
      request.resource === mcpResource(c.env, MEMORY_MCP_PATH);
    if (isMemoryTarget && !memoryOn) throw memoryNotOpen(c.env, request);
    const details = await oauth.describeConsent(request);
    const consent = await oauth.beginConsent(request);
    const clientName = clientNameOf(details.clientName, details.clientId);
    const csrfToken = await consentCsrf(c.env, user.id, consent.handle);
    if (isMemoryTarget) {
      const [summary, alwaysOnLimit] = await Promise.all([
        memoryConsentSummary(c.env, user.id),
        resolveMemoryAlwaysOnLimit(c.env, user, execCtx(c)),
      ]);
      const reaches = formatMemoryReaches(summary, alwaysOnLimit.limit);
      const page = fillTemplate(
        MEMORY_CONSENT_TEMPLATE,
        {
          client_name: clientName,
          redirect_host: details.redirectHost,
          user_email: user.email,
          instance_host: c.env.APP_HOST,
          form_action: OAUTH.authorize,
          csrf_token: csrfToken,
          request_id: consent.handle,
          switch_url: login,
          ...reaches,
        },
        {
          client_icon: consentClientIcon(clientName),
        },
      );
      return html(page, 200, consent.headers);
    }
    const settings = await getSettings(c.env);
    const page = fillTemplate(CONSENT_TEMPLATE, {
      client_name: clientName,
      redirect_host: details.redirectHost,
      user_email: user.email,
      instance_name: settings.name,
      instance_host: c.env.APP_HOST,
      form_action: OAUTH.authorize,
      csrf_token: csrfToken,
      request_id: consent.handle,
      switch_url: login,
      desktop_memory: "",
    });
    return html(page, 200, consent.headers);
  } catch (e) {
    return authorizeError(e);
  }
}

async function decideConsent(c: Context<AppEnv>): Promise<Response> {
  // No sameOrigin(): the page's no-referrer policy makes browsers send
  // `Origin: null`. The signed token and the SameSite=Lax cookie cover CSRF.
  if (c.req.header("sec-fetch-site") === "cross-site")
    return messagePage("Can't connect this agent", "Cross-site request.", 403);
  const user = sessionUser(c);
  if (!user)
    return messagePage(
      "Logged out",
      "Your session ended. Start connecting again from your agent.",
      401,
    );
  const len = Number(c.req.header("content-length") ?? Number.NaN);
  if (!(len <= MAX_FORM_BYTES))
    return messagePage("Can't connect this agent", "Invalid form.", 400);
  let form: FormData;
  try {
    form = await c.req.raw.formData();
  } catch {
    return messagePage("Can't connect this agent", "Invalid form.", 400);
  }
  const handle = String(form.get("request") ?? "");
  const csrf = String(form.get("csrf") ?? "");
  if (!handle || !(await checkConsentCsrf(c.env, user.id, handle, csrf)))
    return messagePage(
      "This page expired",
      "Start connecting again from your agent.",
      403,
    );
  if (!canConnect(user)) return membersOnly();
  const memoryOn = await isMemoryEnabled(c.env, execCtx(c), user);
  const oauth = oauthApi(c.env, memoryOn);
  try {
    const raw = asIssuerRequest(c.req.raw, c.env);
    if (form.get("decision") !== "approve") {
      const denied = await oauth.denyConsent(raw, handle);
      return new Response(null, { status: 302, headers: denied.headers });
    }
    const approved = await oauth.approveConsent(raw, handle);
    if (
      approved.request.resource === mcpResource(c.env, MEMORY_MCP_PATH) &&
      !memoryOn
    )
      throw memoryNotOpen(c.env, approved.request);
    const client = await oauth.lookupClient(approved.request.clientId);
    const props: GrantProps = {
      userId: user.id,
      clientName: clientNameOf(client?.clientName, approved.request.clientId),
      issuedAt: Date.now(),
    };
    // Still active right before the grant is written. A status change that
    // commits after this read is later than issuedAt, so the grant is
    // refused at use (apiHandler).
    if (!(await getUser(c.env, user.id)))
      return messagePage(
        "Logged out",
        "Your session ended. Start connecting again from your agent.",
        401,
      );
    // Only the redirect_uri of this request (validated against the client's
    // registered URIs), never client metadata such as client_uri; and only
    // coarse browser and OS families, no raw User-Agent or IP.
    const metadata: GrantMetadata = {
      clientName: props.clientName,
      ...redirectInfo(approved.request.redirectUri),
      approvedFrom: uaFamily(c.req.header("user-agent")),
    };
    const receipt = await beginAuthorizationReceipt(c.env, user, approved);
    const { redirectTo } = await completeAuthorizationWithReceipt(receipt, {
      request: approved.request,
      userId: user.id,
      metadata,
      scope: approved.request.scope,
      props,
    });
    await commitAuthorizationReceipt(receipt, { clientName: props.clientName });
    approved.headers.set("location", redirectTo);
    return new Response(null, { status: 302, headers: approved.headers });
  } catch (e) {
    return authorizeError(e);
  }
}

// ------------------------------------------------------------ oauth clients

/** The grant id in an authorization redirect's `code` (`user:grant:secret`); the secret is dropped. */
function grantIdOfRedirect(redirectTo: string): string | null {
  try {
    const code = new URL(redirectTo).searchParams.get("code");
    const id = code?.split(":")[1];
    return id && GRANT_ID.test(id) ? id : null;
  } catch {
    return null;
  }
}

/**
 * The agent.grant row's target: the grant id from the redirect's code. If the
 * code is missing or malformed (the provider's format changed), the row
 * falls back to the client's id, so it still has a stable target; its detail
 * names that client either way.
 */
export const grantTargetId = (redirectTo: string, clientId: string): string =>
  grantIdOfRedirect(redirectTo) ?? clientId;

const notFound = () => new ApiError("not_found", "Not found");

const iso = (ms: number) => new Date(ms).toISOString();

/** One grant as a card: its approval facts (KV metadata) and usage row. */
function toClient(
  g: GrantSummary,
  u: GrantUsage | undefined,
  includeResource = false,
): OAuthClient {
  const m = (g.metadata ?? {}) as GrantMetadata;
  const kind = RedirectKindSchema.safeParse(m.redirectKind);
  const from = ApprovedFromSchema.safeParse(m.approvedFrom);
  return {
    grantId: g.id,
    clientName: stripNameControls(clientNameOf(m.clientName, g.clientId)),
    createdAt: iso(g.createdAt * 1000),
    ...(u?.label ? { label: u.label } : {}),
    ...(kind.success ? { redirectKind: kind.data } : {}),
    ...(kind.data === "hosted" && typeof m.redirectHost === "string"
      ? { redirectHost: m.redirectHost }
      : {}),
    ...(from.success ? { approvedFrom: from.data } : {}),
    ...(u?.lastUsedAt != null ? { lastUsedAt: iso(u.lastUsedAt) } : {}),
    ...(clientVersionOf(u?.clientVersion)
      ? { clientVersion: clientVersionOf(u?.clientVersion) as string }
      : {}),
    ...(from.success ? { versionsPublished: u?.versionsPublished ?? 0 } : {}),
    ...(u?.githubReads === 1 ? { githubReads: true } : {}),
    ...(includeResource ? { resource: resourceEndpointPath(g.resource) } : {}),
  };
}

/**
 * The caller's grants (KV, every page), each with its usage row (D1),
 * newest first. With `ctx`, and when every page was read, usage rows of
 * grants not listed are deleted in waitUntil (pruneGrantUsage, one
 * statement; rows used within its grace stay, for KV list lag).
 */
async function listClients(
  env: Env,
  user: Member,
  ctx?: Pick<ExecutionContext, "waitUntil">,
  includeResource = false,
): Promise<OAuthClient[]> {
  const { items, complete } = await listAllUserGrants(env, user.id);
  const ids = items.map((g) => g.id);
  const usage = await grantUsage(env, user.id, ids);
  if (ctx && complete)
    ctx.waitUntil(
      pruneGrantUsage(env, user.id, ids).catch((e) =>
        logError("grant_usage_prune_failed", e),
      ),
    );
  const visible = includeResource
    ? items
    : items.filter((g) => resourceEndpointPath(g.resource) !== MEMORY_MCP_PATH);
  return visible
    .map((g) => toClient(g, usage.get(g.id), includeResource))
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
}

/** The caller's grant named by :grantId (a direct lookup, not a listing), or 404. */
/** #2921: one of `userId`'s own grants as Settings lists it, or null (bad shape, absent, or another member's). */
export async function ownGrantClient(
  env: Env,
  userId: string,
  grantId: string,
): Promise<OAuthClient | null> {
  if (!GRANT_ID.test(grantId)) return null;
  const g = await lookupUserGrant(env, userId, grantId);
  if (!g) return null;
  const usage = await grantUsage(env, userId, [g.id]);
  return toClient(g, usage.get(g.id));
}

async function ownGrant(
  c: Context<AppEnv>,
  includeResource = false,
): Promise<{ user: Member; grant: OAuthClient; isMemory: boolean }> {
  const user = requireUser(c);
  const grantId = c.req.param("grantId") ?? "";
  if (!GRANT_ID.test(grantId)) throw notFound();
  const g = await lookupUserGrant(c.env, user.id, grantId);
  if (!g) throw notFound();
  const usage = await grantUsage(c.env, user.id, [g.id]);
  return {
    user,
    grant: toClient(g, usage.get(g.id), includeResource),
    isMemory: resourceEndpointPath(g.resource) === MEMORY_MCP_PATH,
  };
}

export function mountOAuth(app: AppType): void {
  app.get(OAUTH.authorize, showConsent);
  app.post(OAUTH.authorize, decideConsent);

  app.get(R.oauthClients, async (c) => {
    const user = requireUser(c);
    const memoryOn = await isMemoryEnabled(c.env, execCtx(c), user);
    return c.json(await listClients(c.env, user, execCtx(c), memoryOn));
  });

  // Not for a capped caller (404): DELETE stays open so they can revoke.
  app.patch(`${R.oauthClients}/:grantId`, async (c) => {
    const u = requireUser(c);
    if (!canConnect(u)) throw notFound();
    const memoryOn = await isMemoryEnabled(c.env, execCtx(c), u);
    const { user, grant, isMemory } = await ownGrant(c, memoryOn);
    const patch = await jsonBody(c, OAuthClientPatchSchema);
    if (patch.githubReads !== undefined) {
      if (isMemory) {
        throw new ApiError(
          "bad_request",
          "GitHub repo reads are not available on memory connections",
        );
      }
      if (c.var.tokenId || !interactiveSession(c)) {
        throw new ApiError(
          "forbidden",
          "Browser session required to change GitHub repo read access",
        );
      }
      if (
        patch.githubReads &&
        !orgCan(user, "github.read", { cap: capOfCaller(caller(c)) })
      ) {
        throw notFound();
      }
    }
    if (patch.label !== undefined) {
      await setGrantLabel(c.env, grant.grantId, user.id, patch.label);
    }
    if (patch.githubReads !== undefined) {
      await setGrantGithubReads(
        c.env,
        grant.grantId,
        user.id,
        patch.githubReads,
      );
      await audit(
        c.env,
        "github.grant",
        { type: "agent_grant", id: grant.grantId },
        userActor(user.id),
        {
          detail: {
            clientName: auditText(grant.clientName),
            label:
              (patch.label ?? grant.label)
                ? auditText(patch.label ?? grant.label ?? "")
                : null,
            githubReads: patch.githubReads,
          },
        },
      ).run();
    }
    const next: OAuthClient = { ...grant };
    if (patch.label !== undefined) {
      if (patch.label === null) delete next.label;
      else next.label = patch.label;
    }
    if (patch.githubReads !== undefined) {
      if (patch.githubReads) next.githubReads = true;
      else delete next.githubReads;
    }
    return c.json(next);
  });

  app.delete(`${R.oauthClients}/:grantId`, async (c) => {
    const { user, grant } = await ownGrant(c);
    enrollHttpGrantRevocation(c.env, {
      userId: user.id,
      grantId: grant.grantId,
      clientName: grant.clientName,
    });
    try {
      await oauthApi(c.env).revokeGrant(grant.grantId, user.id);
      await completeHttpGrantRevocation(c.env, {
        userId: user.id,
        grantId: grant.grantId,
      });
    } catch (error) {
      recordOAuthWriterRequestFailure(c.env, error);
      throw error;
    }
    return c.body(null, 204);
  });
}
