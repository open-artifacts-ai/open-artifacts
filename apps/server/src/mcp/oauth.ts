import {
  AuthorizationError,
  CimdFetchError,
  type GrantSummary,
  OAuthResourceServer,
} from "@cloudflare/workers-oauth-provider";
import type { McpServer } from "@modelcontextprotocol/server";
import {
  ApprovedFromSchema,
  AUTH,
  AUTH_DAFNY_POLICY_FLAG,
  connectedAppBucketKey,
  DESKTOP_APP_FLAG,
  MCP_PATH,
  MCP_UNIFIED_MEMORY_FLAG,
  MEMORY_MCP_PATH,
  type Member,
  type OAuthClient,
  OAuthClientPatchSchema,
  type OAuthClientSource,
  OAuthClientSourceSchema,
  OAuthClientsToggleSchema,
  R,
  type RatePrefix,
  RedirectKindSchema,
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
import { withDafnyPolicy } from "../auth/dafny-policy/runtime.js";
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
  grantDisabledStmt,
  grantsDisabledBulkStmt,
  grantUsage,
  lateVersion,
  pruneGrantUsage,
  redirectInfo,
  setGrantDisabled,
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
import {
  checkExtensionRegistrationRedirects,
  isExtensionRedirectDomain,
  validateExtensionRedirectUri,
} from "./extension-oauth.js";
import { oauthTokenIdOf } from "./memory-auth.js";
import { createMemoryServer, loadPerUserAlwaysOn } from "./memory-server.js";
import {
  asIssuerRequest,
  authServer,
  desktopGrantActive,
  type GatewayGrantRow,
  gatewayGrantDisabledStmt,
  gatewayGrantsDisabledBulkStmt,
  listActiveGatewayGrants,
  listAllUserGrants,
  lookupActiveGatewayGrant,
  lookupUserGrant,
  OAUTH,
  oauthApi,
  revokeGatewayGrant,
  setGatewayGrantDisabled,
} from "./oauth-api.js";
import { isOAuthCopyRequest } from "./oauth-copy.js";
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
  /** A combined Desktop consent ends when that sign-in is revoked. */
  desktopTokenId?: string;
  /** Granted OAuth scopes for this client (#5431). */
  scope?: string[];
};

const MAX_CLIENT_NAME = 64;
/** Client registrations per IP (IPv6: per /64) per window of RL_ANON. */
const REGISTER_KEY = "reg:ip:" satisfies RatePrefix<"oauthRegister">;
/** Token requests (grants and revocations) per IP (IPv6: per /64) per RL_ANON window. */
const TOKEN_IP_KEY = "tok:ip:" satisfies RatePrefix<"oauthTokenIp">;
/** Consent page renders (beginConsent: a KV write) per user per RL_ANON window. */
const CONSENT_KEY = "consent:u:" satisfies RatePrefix<"oauthConsent">;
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
type GrantMetadata = {
  clientName?: string;
  redirectPath?: string;
} & Partial<GrantIdentity>;

/** The grant id of a provider access token (`{userId}:{grantId}:{secret}`). */
const grantIdOf = (token: string | undefined): string | null => {
  const id = token?.split(":")[1];
  return id && GRANT_ID.test(id) ? id : null;
};

/**
 * Bearer OAuth access tokens at /mcp and /memory/mcp: the grant's user,
 * attributed to the registered client name and the MCP clientInfo.version.
 * Each request records the grant's use in waitUntil. Both endpoints run the
 * same checks, but only the Artifacts endpoint can earn the connection step.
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
    const authInfo = (
      ctx as ExecutionContext & {
        auth?: { token?: string; expiresAt?: number };
      }
    ).auth;
    const grantId = grantIdOf(authInfo?.token);
    const row = props?.userId
      ? await getUserWithEpoch(env, props.userId, {
          ...(grantId ? { grantId } : {}),
        })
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
    if (row.grantDisabled)
      return mcpUnauthorized(
        env,
        "This app is currently disabled in Settings.",
        endpoint,
      );
    const { user } = row;
    // A member demoted to guest loses agent access (grants are also revoked).
    if (!canConnect(user))
      return mcpUnauthorized(env, "Only members can connect agents", endpoint);
    if (
      props?.desktopTokenId !== undefined &&
      (endpoint !== MEMORY_MCP_PATH ||
        !(await desktopGrantActive(env, user.id, props.desktopTokenId)))
    )
      return mcpUnauthorized(env, undefined, endpoint);
    const startedAt = Date.now();
    const capped0 = await capMcpBody(req, env);
    if (capped0 instanceof Response) return capped0;
    const link = await linkOrUnlinked(env, user.id, capped0, ctx);
    const capped = link.req;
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
    const flags = await runtimeFlags(env, user, ctx, { allowStale: false });
    const session =
      endpoint === MEMORY_MCP_PATH
        ? {}
        : await mcpSession(link, env, flags, user, agent, authzAt);
    const analyticsState: McpTrackingState = { handled: false };
    const analyticsReq = mcpTrackingOn(env, flags) ? capped.clone() : undefined;
    let server: McpServer | undefined;
    // Audit rows from these tools name the grant (by id, never the token).
    const res = await withDafnyPolicy(
      flags[AUTH_DAFNY_POLICY_FLAG] === true,
      () =>
        withCred({ kind: "oauth_grant", id: grantId }, () =>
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
                      ...(props?.scope !== undefined
                        ? { oauthScopes: props.scope }
                        : {}),
                    });
              return server;
            },
            endpoint,
            flags[DESKTOP_APP_FLAG] ? { user: user.id, ctx } : undefined,
          )(capped, env, ctx),
        ),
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
      // The SDK sets clientInfo on successful legacy initialization. Modern
      // requests carry it on ordinary tool calls too, so require discovery
      // (the SDK validates MCP-Method against the request body).
      const client = server?.server.getClientVersion();
      const version = clientVersionOf(client?.version);
      const handshake =
        res.status === 200 &&
        ((link.initializeVersion !== undefined && !!client?.name) ||
          (link.perRequest === true &&
            req.headers.get("MCP-Method") === "server/discover"));
      const connected =
        endpoint === MEMORY_MCP_PATH ||
        client?.name === "open-artifacts-desktop-probe"
          ? false
          : handshake || null;
      ctx.waitUntil(
        touchGrant(env, grantId, user.id, version, startedAt, connected).catch(
          (e) => logError("grant_touch_failed", e),
        ),
      );
      if (res.ok && req.method === "POST")
        noteMcpConnection(env, user.id, endpoint, oauthCred, ctx, {
          clientInfoName: client?.name,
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
      handler: apiHandlerFor(endpoint),
      // The store env (oauthEnv) the request came in with: never raw env.
      validateToken: (store) => async (res, token) => {
        try {
          return await authServer(store).validateToken<GrantProps>(
            res,
            token,
            store,
          );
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

/**
 * Enforces strict extension redirect URI validation on POST /oauth/register
 * whenever any requested redirect URI targets (or spoofs) Chrome's
 * `*.chromiumapp.org` or Firefox's `*.extensions.allizom.org` domains.
 */
async function checkExtensionRegistration(
  req: Request,
): Promise<Response | null> {
  if (req.method !== "POST" || new URL(req.url).pathname !== OAUTH.register)
    return null;
  let body: { redirect_uris?: unknown };
  try {
    body = (await req.clone().json()) as { redirect_uris?: unknown };
  } catch {
    return null;
  }
  const error = checkExtensionRegistrationRedirects(body?.redirect_uris);
  if (!error) return null;
  return new Response(
    JSON.stringify({
      error: "invalid_client_metadata",
      error_description: error,
    }),
    {
      status: 400,
      headers: {
        "content-type": "application/json",
        "cache-control": "no-store",
      },
    },
  );
}

/** Everything on the app host except PAT-authenticated /mcp and /memory/mcp. */
export async function serveAppHost(
  req: Request,
  env: Env,
  ctx: ExecutionContext,
  app: AppHandler,
): Promise<Response> {
  const limited = await registrationLimited(req, env);
  if (limited) return limited;
  const invalidExtReg = await checkExtensionRegistration(req);
  if (invalidExtReg) return invalidExtReg;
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
  let res: Response;
  try {
    // The copy route checks them itself (mcp/oauth-copy.ts), so it can say
    // "markers" once its key verifies.
    const path = new URL(req.url).pathname;
    if (path !== "/healthz" && !isOAuthCopyRequest(env, path))
      await syncStoreMarkers(env);
    const store: OAuthEnv = oauthEnv(env, {
      tokenEndpoint: isTokenRequest(req),
    });
    if (
      path === OAUTH.token ||
      path === OAUTH.register ||
      path.startsWith("/.well-known/oauth-authorization-server")
    ) {
      res = await authServer(env).fetch(asIssuerRequest(req, env), store, ctx);
    } else if (
      mcpEndpointOf(path) !== null ||
      path.startsWith(PROTECTED_RESOURCE_META)
    ) {
      // Each endpoint is its own resource: its server answers its own paths
      // and metadata. Any other metadata path is the main one's 404.
      const endpoint =
        mcpEndpointOf(path) ??
        (path === `${PROTECTED_RESOURCE_META}${MEMORY_MCP_PATH}`
          ? MEMORY_MCP_PATH
          : MCP_PATH);
      res = await resourceServer(env, endpoint).fetch(
        asIssuerRequest(req, env),
        store,
        ctx,
      );
      // A failure in the token check: the catch below answers it.
      const failed = validatorFailures.get(store);
      if (failed !== undefined) throw failed;
    } else {
      res = await app.fetch(req, store, ctx);
    }
  } catch (e) {
    if (e instanceof OAuthStoreConfigError) return storeMisconfigured(e);
    if (isStorageFailure(e)) return temporarilyUnavailable(req, e);
    throw e;
  }
  if (res.status === 401 && res.body === null) return explainNoToken(req, res);
  if (req.method === "POST" && new URL(req.url).pathname === OAUTH.register)
    await trackRegisteredClient(env, res);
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

// Server-owned row for /mcp OAuth consent:
// - Flag off (default): /mcp exposes private Memory search/read only.
// - Flag on (#6135, mcp.unified_memory): /mcp includes full Private Memory read/write.
const MCP_MEMORY_ROW_READ_ONLY = `
      <li><svg viewBox="0 0 16 16"><path d="m3.5 8.5 3 3 6-7"/></svg><div><b>Search and read your private Memory</b><small>Search and read your private memory notes, decisions, and threads. Cannot save or delete memory notes.</small></div></li>`;

const MCP_MEMORY_ROW_UNIFIED = `
      <li><svg viewBox="0 0 16 16"><path d="m3.5 8.5 3 3 6-7"/></svg><div><b>Read and change your private Memory</b><small>Read, search, save, and forget your private global and project memory notes.</small></div></li>`;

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

function requirePkce(request: {
  codeChallenge?: string;
  codeChallengeMethod?: string;
}) {
  if (!request.codeChallenge || request.codeChallengeMethod !== "S256")
    throw new AuthorizationError("invalid_request", {
      description: "PKCE with code_challenge_method=S256 is required",
    });
}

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
  const oauth = oauthApi(c.env);
  try {
    const request = await oauth.parseAuthRequest(
      asIssuerRequest(c.req.raw, c.env),
    );
    try {
      const parsedRedirect = new URL(request.redirectUri);
      if (isExtensionRedirectDomain(parsedRedirect.hostname)) {
        const extCheck = validateExtensionRedirectUri(request.redirectUri);
        if (!extCheck.ok) {
          throw new AuthorizationError("invalid_request", {
            description: extCheck.reason,
          });
        }
      }
    } catch (err) {
      if (err instanceof AuthorizationError) throw err;
    }
    requirePkce(request);
    const isMemoryTarget =
      request.resource === mcpResource(c.env, MEMORY_MCP_PATH);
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
    const [settings, flags] = await Promise.all([
      getSettings(c.env),
      runtimeFlags(c.env, user, execCtx(c), {
        only: [MCP_UNIFIED_MEMORY_FLAG],
      }),
    ]);
    const page = fillTemplate(
      CONSENT_TEMPLATE,
      {
        client_name: clientName,
        redirect_host: details.redirectHost,
        user_email: user.email,
        instance_name: settings.name,
        instance_host: c.env.APP_HOST,
        form_action: OAUTH.authorize,
        csrf_token: csrfToken,
        request_id: consent.handle,
        switch_url: login,
      },
      {
        desktop_memory: flags[MCP_UNIFIED_MEMORY_FLAG]
          ? MCP_MEMORY_ROW_UNIFIED
          : MCP_MEMORY_ROW_READ_ONLY,
      },
    );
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
  const oauth = oauthApi(c.env);
  try {
    const raw = asIssuerRequest(c.req.raw, c.env);
    if (form.get("decision") !== "approve") {
      const denied = await oauth.denyConsent(raw, handle);
      return new Response(null, { status: 302, headers: denied.headers });
    }
    const approved = await oauth.approveConsent(raw, handle);
    requirePkce(approved.request);
    const client = await oauth.lookupClient(approved.request.clientId);
    const props: GrantProps = {
      userId: user.id,
      clientName: clientNameOf(client?.clientName, approved.request.clientId),
      issuedAt: Date.now(),
      ...(Array.isArray(approved.request.scope) &&
      approved.request.scope.length > 0
        ? { scope: approved.request.scope }
        : {}),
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
    const extRedirect = validateExtensionRedirectUri(
      approved.request.redirectUri,
    );
    const metadata: GrantMetadata = {
      clientName: props.clientName,
      ...redirectInfo(approved.request.redirectUri),
      ...(extRedirect.ok ? { redirectPath: extRedirect.url.pathname } : {}),
      approvedFrom: uaFamily(c.req.header("user-agent")),
    };
    const { redirectTo } = await oauth.completeAuthorization({
      request: approved.request,
      userId: user.id,
      metadata,
      scope: approved.request.scope,
      props,
    });
    const newGrantId = grantIdOfRedirect(redirectTo);
    // agent.grant: the grant's id (second part of the code, never the code)
    // and the client's name, in the batch of the client's granted mark. The
    // grant itself lives in KV, so this row follows it.
    await markClientGranted(c.env, approved.request.clientId, Date.now(), [
      audit(
        c.env,
        "agent.grant",
        {
          type: "agent_grant",
          id: newGrantId ?? approved.request.clientId,
        },
        userActor(user.id),
        {
          detail: {
            clientId: approved.request.clientId,
            clientName: auditText(props.clientName),
          },
        },
      ),
    ]);
    // #6135: supersede stale Never-used legacy /memory/mcp grants ONLY when
    // re-authorizing the exact same OAuth clientId. Never sweep grants with a
    // distinct clientId (loopback redirects all normalize to kind="computer"
    // with no host, so two same-OS laptops registering "Open Artifacts Memory"
    // would otherwise collide and lose an unused grant).
    if (
      approved.request.resource === mcpResource(c.env, MEMORY_MCP_PATH) &&
      newGrantId
    ) {
      try {
        const { items } = await listAllUserGrants(c.env, user.id);
        const candidates = items.filter(
          (g) =>
            g.id !== newGrantId &&
            resourceEndpointPath(g.resource) === MEMORY_MCP_PATH &&
            g.clientId === approved.request.clientId,
        );
        if (candidates.length > 0) {
          const usage = await grantUsage(
            c.env,
            user.id,
            candidates.map((g) => g.id),
          );
          const stale = candidates.filter(
            (g) => usage.get(g.id)?.lastUsedAt == null,
          );
          await Promise.all(
            stale.map((g) =>
              oauth
                .revokeGrant(g.id, user.id)
                .then(() => dropGrantUsage(c.env, g.id, user.id)),
            ),
          );
        }
      } catch (cleanupErr) {
        logWarn("memory_grant_dedup_failed", undefined, {
          class:
            cleanupErr instanceof Error ? cleanupErr.name : typeof cleanupErr,
        });
      }
    }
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

/** Shared normalized display name for direct OAuth grants (used by both GET and PATCH so grouping cannot drift). */
const directClientNameOf = (g: GrantSummary): string => {
  const m = (g.metadata ?? {}) as GrantMetadata;
  return stripNameControls(clientNameOf(m.clientName, g.clientId));
};

/** One grant as a card: its approval facts (KV metadata) and usage row. */
function toClient(g: GrantSummary, u: GrantUsage | undefined): OAuthClient {
  const m = (g.metadata ?? {}) as GrantMetadata;
  const kind = RedirectKindSchema.safeParse(m.redirectKind);
  const from = ApprovedFromSchema.safeParse(m.approvedFrom);
  return {
    grantId: g.id,
    clientName: directClientNameOf(g),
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
    ...(u?.disabledAt != null ? { disabledAt: iso(u.disabledAt) } : {}),
    resource: resourceEndpointPath(g.resource),
  };
}

const GATEWAY_DEFAULT_CLIENT_NAME = "MCP gateway";

const gatewayClientNameOf = (name: string | null | undefined): string =>
  stripNameControls(name ?? "")
    .replace(/\p{Cc}/gu, "")
    .trim() || GATEWAY_DEFAULT_CLIENT_NAME;

function parseGrantSourceQuery(
  c: Context<AppEnv>,
): OAuthClientSource | undefined {
  const raw = c.req.query("source");
  if (raw === undefined) return undefined;
  const parsed = OAuthClientSourceSchema.safeParse(raw);
  if (!parsed.success) {
    throw new ApiError("bad_request", "Invalid source filter");
  }
  return parsed.data;
}

/** One active gateway_grants row shaped as an OAuthClient card (cloud#869). */
function toGatewayClient(g: GatewayGrantRow): OAuthClient {
  return {
    grantId: g.grantId,
    clientName: gatewayClientNameOf(g.clientName),
    createdAt: iso(g.firstSeenAt),
    lastUsedAt: iso(g.lastSeenAt),
    versionsPublished: 0,
    resource: MCP_PATH,
    source: "gateway",
    ...(g.disabledAt != null ? { disabledAt: iso(g.disabledAt) } : {}),
  };
}

/**
 * The caller's grants (KV, every page), each with its usage row (D1), plus
 * active MCP gateway grants (D1 `gateway_grants`), newest first. With `ctx`,
 * and when every KV page was read, usage rows of KV grants not listed are
 * deleted in waitUntil (pruneGrantUsage, strictly scoped to KV OAuth grant IDs).
 */
async function listClients(
  env: Env,
  user: Member,
  ctx?: Pick<ExecutionContext, "waitUntil">,
): Promise<OAuthClient[]> {
  const [{ items, complete }, gatewayGrants] = await Promise.all([
    listAllUserGrants(env, user.id),
    listActiveGatewayGrants(env, user.id),
  ]);
  const ids = items.map((g) => g.id);
  const usage = await grantUsage(env, user.id, ids);
  if (ctx && complete)
    ctx.waitUntil(
      pruneGrantUsage(env, user.id, ids).catch((e) =>
        logError("grant_usage_prune_failed", e),
      ),
    );
  return [
    ...items.map((g) => toClient(g, usage.get(g.id))),
    ...gatewayGrants.map(toGatewayClient),
  ].sort(
    (a, b) =>
      b.createdAt.localeCompare(a.createdAt) ||
      (b.lastUsedAt ?? "").localeCompare(a.lastUsedAt ?? ""),
  );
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

async function ownKvGrant(
  env: Env,
  userId: string,
  grantId: string,
): Promise<{ grant: OAuthClient; isMemory: boolean } | null> {
  const g = await lookupUserGrant(env, userId, grantId);
  if (!g) return null;
  const usage = await grantUsage(env, userId, [g.id]);
  return {
    grant: toClient(g, usage.get(g.id)),
    isMemory: resourceEndpointPath(g.resource) === MEMORY_MCP_PATH,
  };
}

export function mountOAuth(app: AppType): void {
  app.get(OAUTH.authorize, showConsent);
  app.post(OAUTH.authorize, decideConsent);

  app.get(R.oauthClients, async (c) => {
    const user = requireUser(c);
    return c.json(await listClients(c.env, user, execCtx(c)));
  });

  // #6135: Atomically toggle every grant belonging to one AI app ON or OFF in
  // a single D1 batch after verifying ownership of every grant ID.
  app.patch(R.oauthClients, async (c) => {
    const user = requireUser(c);
    const flags = await runtimeFlags(c.env, user, execCtx(c), {
      only: [MCP_UNIFIED_MEMORY_FLAG],
    });
    if (!flags[MCP_UNIFIED_MEMORY_FLAG]) throw notFound();
    const patch = await jsonBody(c, OAuthClientsToggleSchema);
    if (!canConnect(user) && patch.enabled !== false) throw notFound();
    if (c.var.tokenId || !interactiveSession(c)) {
      throw new ApiError(
        "forbidden",
        "Browser session required to change app access",
      );
    }
    const resolved: Array<
      | { kind: "gateway"; gw: GatewayGrantRow }
      | { kind: "oauth"; grant: OAuthClient }
    > = [];
    const targetAppKey = "appKey" in patch ? patch.appKey : undefined;
    if ("appKey" in patch) {
      const targetBucket = `app:${patch.appKey}`;
      const [kvList, gwList] = await Promise.all([
        listAllUserGrants(c.env, user.id),
        listActiveGatewayGrants(c.env, user.id),
      ]);
      // Fail closed if direct-grant pagination stopped before reaching the end:
      // returning 200 OK on a partial listing could silently leave matching
      // direct grants on unread pages active.
      if (!kvList.complete) {
        throw new ApiError(
          "storage_unavailable",
          "Too many connected app grants to update this app completely in one request.",
        );
      }
      const matchedKv = kvList.items.filter(
        (g) =>
          connectedAppBucketKey({
            grantId: g.id,
            clientName: directClientNameOf(g),
            resource: resourceEndpointPath(g.resource),
            source: "oauth",
          }) === targetBucket,
      );
      const matchedGw = gwList.filter(
        (gw) =>
          connectedAppBucketKey({
            grantId: gw.grantId,
            clientName: gatewayClientNameOf(gw.clientName),
            resource: MCP_PATH,
            source: "gateway",
          }) === targetBucket,
      );
      if (matchedKv.length === 0 && matchedGw.length === 0) throw notFound();
      const usage = await grantUsage(
        c.env,
        user.id,
        matchedKv.map((g) => g.id),
      );
      for (const summary of matchedKv) {
        resolved.push({
          kind: "oauth",
          grant: toClient(summary, usage.get(summary.id)),
        });
      }
      for (const gw of matchedGw) {
        resolved.push({ kind: "gateway", gw });
      }
    } else {
      const seen = new Set<string>();
      const refs = patch.grants.filter((ref) => {
        const k = `${ref.source ?? "any"}:${ref.grantId}`;
        if (seen.has(k)) return false;
        seen.add(k);
        return true;
      });
      for (const ref of refs) {
        if (!GRANT_ID.test(ref.grantId)) throw notFound();
      }
      if (refs.length === 1) {
        const ref = refs[0];
        if (!ref) throw notFound();
        if (ref.source === "gateway") {
          const gw = await lookupActiveGatewayGrant(
            c.env,
            user.id,
            ref.grantId,
          );
          if (!gw) throw notFound();
          resolved.push({ kind: "gateway", gw });
        } else {
          const own = await ownKvGrant(c.env, user.id, ref.grantId);
          if (own) {
            resolved.push({ kind: "oauth", grant: own.grant });
          } else if (ref.source !== "oauth") {
            const gw = await lookupActiveGatewayGrant(
              c.env,
              user.id,
              ref.grantId,
            );
            if (!gw) throw notFound();
            resolved.push({ kind: "gateway", gw });
          } else {
            throw notFound();
          }
        }
      } else {
        const needKv = refs.some((r) => r.source !== "gateway");
        const needGw = refs.some((r) => r.source !== "oauth");
        const [kvList, gwList] = await Promise.all([
          needKv
            ? listAllUserGrants(c.env, user.id)
            : Promise.resolve({ items: [] as GrantSummary[], complete: true }),
          needGw
            ? listActiveGatewayGrants(c.env, user.id)
            : Promise.resolve([] as GatewayGrantRow[]),
        ]);
        const kvById = new Map(kvList.items.map((g) => [g.id, g]));
        const gwById = new Map(gwList.map((g) => [g.grantId, g]));
        const matched: Array<
          | { kind: "gateway"; gw: GatewayGrantRow }
          | { kind: "oauth"; summary: GrantSummary }
        > = [];
        for (const ref of refs) {
          if (ref.source === "gateway") {
            const gw = gwById.get(ref.grantId);
            if (!gw) throw notFound();
            matched.push({ kind: "gateway", gw });
            continue;
          }
          let summary = kvById.get(ref.grantId) ?? null;
          if (!summary && !kvList.complete) {
            summary = await lookupUserGrant(c.env, user.id, ref.grantId);
          }
          if (summary) {
            matched.push({ kind: "oauth", summary });
          } else if (ref.source !== "oauth") {
            const gw = gwById.get(ref.grantId);
            if (!gw) throw notFound();
            matched.push({ kind: "gateway", gw });
          } else {
            throw notFound();
          }
        }
        const oauthIds = matched
          .filter(
            (m): m is { kind: "oauth"; summary: GrantSummary } =>
              m.kind === "oauth",
          )
          .map((m) => m.summary.id);
        const usage = await grantUsage(c.env, user.id, oauthIds);
        for (const item of matched) {
          if (item.kind === "gateway") {
            resolved.push(item);
          } else {
            resolved.push({
              kind: "oauth",
              grant: toClient(item.summary, usage.get(item.summary.id)),
            });
          }
        }
      }
    }
    const disabledAt = patch.enabled ? null : Date.now();
    const stmts: D1PreparedStatement[] = [];
    const results: OAuthClient[] = [];
    for (const item of resolved) {
      if (item.kind === "gateway") {
        results.push(toGatewayClient({ ...item.gw, disabledAt }));
      } else {
        const next: OAuthClient = { ...item.grant };
        if (disabledAt !== null) next.disabledAt = iso(disabledAt);
        else delete next.disabledAt;
        results.push(next);
      }
    }
    if (resolved.length <= 50) {
      for (const item of resolved) {
        if (item.kind === "gateway") {
          stmts.push(
            gatewayGrantDisabledStmt(
              c.env,
              user.id,
              item.gw.grantId,
              disabledAt,
            ),
            audit(
              c.env,
              patch.enabled ? "agent.enable" : "agent.disable",
              { type: "agent_grant", id: item.gw.grantId },
              userActor(user.id),
              {
                detail: {
                  clientName: auditText(
                    gatewayClientNameOf(item.gw.clientName),
                  ),
                  source: "gateway",
                },
                when: { sql: "changes() > 0", args: [] },
              },
            ),
          );
        } else {
          stmts.push(
            grantDisabledStmt(c.env, item.grant.grantId, user.id, disabledAt),
            audit(
              c.env,
              patch.enabled ? "agent.enable" : "agent.disable",
              { type: "agent_grant", id: item.grant.grantId },
              userActor(user.id),
              {
                detail: {
                  clientName: auditText(item.grant.clientName),
                },
              },
            ),
          );
        }
      }
    } else {
      // Large app groups (51..1,001+ grants): execute bulk json_each updates
      // (3-4 bound params per statement) plus one group-level audit row in ONE
      // atomic D1 batch transaction so we never hit D1 parameter or batch limits.
      const oauthIds = resolved
        .filter(
          (item): item is { kind: "oauth"; grant: OAuthClient } =>
            item.kind === "oauth",
        )
        .map((item) => item.grant.grantId);
      const gwIds = resolved
        .filter(
          (item): item is { kind: "gateway"; gw: GatewayGrantRow } =>
            item.kind === "gateway",
        )
        .map((item) => item.gw.grantId);
      if (oauthIds.length > 0) {
        stmts.push(
          grantsDisabledBulkStmt(c.env, user.id, oauthIds, disabledAt),
        );
      }
      if (gwIds.length > 0) {
        stmts.push(
          gatewayGrantsDisabledBulkStmt(c.env, user.id, gwIds, disabledAt),
        );
      }
      const first = resolved[0];
      const firstId =
        first?.kind === "gateway"
          ? first.gw.grantId
          : (first?.grant.grantId ?? "group");
      const firstName =
        first?.kind === "gateway"
          ? gatewayClientNameOf(first.gw.clientName)
          : (first?.grant.clientName ?? targetAppKey ?? "Connected app");
      stmts.push(
        audit(
          c.env,
          patch.enabled ? "agent.enable" : "agent.disable",
          { type: "agent_grant", id: firstId },
          userActor(user.id),
          {
            detail: {
              clientName: auditText(firstName),
              grantCount: resolved.length,
              ...(targetAppKey ? { appKey: targetAppKey } : {}),
            },
          },
        ),
      );
    }
    await c.env.DB.batch(stmts);
    return c.json(results);
  });

  // Capped callers (!canConnect) get 404 on label/githubReads/enable, but may
  // pause (`{ enabled: false }`) their own grants just like DELETE revokes.
  app.patch(`${R.oauthClients}/:grantId`, async (c) => {
    const user = requireUser(c);
    const grantId = c.req.param("grantId") ?? "";
    if (!GRANT_ID.test(grantId)) throw notFound();
    const source = parseGrantSourceQuery(c);
    // Check grant ownership before validating the body so missing/foreign grants
    // always fail closed with 404 regardless of payload.
    let gw: GatewayGrantRow | null = null;
    let own: { grant: OAuthClient; isMemory: boolean } | null = null;
    if (source === "gateway") {
      gw = await lookupActiveGatewayGrant(c.env, user.id, grantId);
      if (!gw) throw notFound();
    } else {
      own = await ownKvGrant(c.env, user.id, grantId);
      if (!own) {
        if (source !== "oauth") {
          gw = await lookupActiveGatewayGrant(c.env, user.id, grantId);
        }
        if (!gw) throw notFound();
      }
    }
    const patch = await jsonBody(c, OAuthClientPatchSchema);
    if (patch.enabled !== undefined) {
      const flags = await runtimeFlags(c.env, user, execCtx(c), {
        only: [MCP_UNIFIED_MEMORY_FLAG],
      });
      if (!flags[MCP_UNIFIED_MEMORY_FLAG]) throw notFound();
    }
    const pauseOnly =
      patch.enabled === false &&
      patch.label === undefined &&
      patch.githubReads === undefined;
    if (!canConnect(user) && !pauseOnly) throw notFound();
    if (
      patch.enabled !== undefined &&
      (c.var.tokenId || !interactiveSession(c))
    ) {
      throw new ApiError(
        "forbidden",
        "Browser session required to change app access",
      );
    }
    if (gw) {
      if (patch.label !== undefined || patch.githubReads !== undefined) {
        throw new ApiError(
          "bad_request",
          "Gateway connections cannot be edited",
        );
      }
      const disabledAt = patch.enabled ? null : Date.now();
      const updated = await setGatewayGrantDisabled(
        c.env,
        user.id,
        gw.grantId,
        disabledAt,
        [
          audit(
            c.env,
            patch.enabled ? "agent.enable" : "agent.disable",
            { type: "agent_grant", id: gw.grantId },
            userActor(user.id),
            {
              detail: {
                clientName: auditText(gatewayClientNameOf(gw.clientName)),
                source: "gateway",
              },
              when: { sql: "changes() > 0", args: [] },
            },
          ),
        ],
      );
      if (!updated) throw notFound();
      return c.json(toGatewayClient({ ...gw, disabledAt }));
    }
    if (!own) throw notFound();
    const { grant, isMemory } = own;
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
    let nextDisabledAt: number | null | undefined;
    if (patch.enabled !== undefined) {
      nextDisabledAt = patch.enabled ? null : Date.now();
      await setGrantDisabled(c.env, grant.grantId, user.id, nextDisabledAt, [
        audit(
          c.env,
          patch.enabled ? "agent.enable" : "agent.disable",
          { type: "agent_grant", id: grant.grantId },
          userActor(user.id),
          {
            detail: {
              clientName: auditText(grant.clientName),
            },
          },
        ),
      ]);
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
    if (nextDisabledAt !== undefined) {
      if (nextDisabledAt !== null) next.disabledAt = iso(nextDisabledAt);
      else delete next.disabledAt;
    }
    return c.json(next);
  });

  app.delete(`${R.oauthClients}/:grantId`, async (c) => {
    const user = requireUser(c);
    const grantId = c.req.param("grantId") ?? "";
    if (!GRANT_ID.test(grantId)) throw notFound();
    const source = parseGrantSourceQuery(c);
    if (source !== "gateway") {
      const own = await ownKvGrant(c.env, user.id, grantId);
      if (own) {
        const { grant } = own;
        await oauthApi(c.env).revokeGrant(grant.grantId, user.id);
        await dropGrantUsage(c.env, grant.grantId, user.id, [
          audit(
            c.env,
            "agent.revoke",
            { type: "agent_grant", id: grant.grantId },
            userActor(user.id),
            { detail: { clientName: auditText(grant.clientName) } },
          ),
        ]);
        // #1403: the pending bus role proposals this grant made lapse with it.
        await expireBusRoleProposalsOf(c.env, user.id, {
          kind: "grant",
          id: grant.grantId,
        });
        return c.body(null, 204);
      }
      if (source === "oauth") throw notFound();
    }
    const gw = await lookupActiveGatewayGrant(c.env, user.id, grantId);
    if (!gw) throw notFound();
    const clientName = gatewayClientNameOf(gw.clientName);
    const revoked = await revokeGatewayGrant(c.env, user.id, gw.grantId, [
      audit(
        c.env,
        "agent.revoke",
        { type: "agent_grant", id: gw.grantId },
        userActor(user.id),
        {
          detail: { clientName: auditText(clientName), source: "gateway" },
          when: { sql: "changes() > 0", args: [] },
        },
      ),
    ]);
    if (!revoked) throw notFound();
    await expireBusRoleProposalsOf(c.env, user.id, {
      kind: "gateway",
      id: gw.grantId,
    });
    return c.body(null, 204);
  });
}
