import { AsyncLocalStorage } from "node:async_hooks";
import {
  type GrantSummary,
  OAuthAuthorizationServer,
  type OAuthAuthorizationServerOptions,
  OAuthError,
  type OAuthHelpers,
} from "@cloudflare/workers-oauth-provider";
import {
  MCP_PATH,
  MEMORY_FLAG,
  MEMORY_MCP_PATH,
  normalizeHost,
} from "@oa/shared";
import { deriveKey } from "../auth/keys.js";
import { stmt } from "../db/stmt.js";
import type { Env } from "../env.js";
import { type FlagUser, runtimeFlags } from "../flags/index.js";
import { installCache } from "../install-cache.js";
import { logWarn } from "../log.js";
import { hmacSign } from "../util/crypto.js";
import { type OAuthEnv, oauthEnv } from "./oauth-store.js";
import { issuerOrigin, mcpResource } from "./server.js";

// The provider's configuration and its helpers, without the MCP handler, so
// services (member changes) can revoke grants without importing the server.

export const OAUTH = {
  authorize: "/oauth/authorize",
  token: "/oauth/token",
  register: "/oauth/register",
} as const;

/** Token grants (refresh storms: 2 KV writes each) per client per RL_ANON window. */
const TOKEN_KEY = "tok:";

/** OAuth access-token lifetime (24 h; the provider default is 1 h). */
export const ACCESS_TOKEN_TTL_S = 86_400;

// An additional revocation condition, never a way to authenticate to Memory.
export const DESKTOP_ACTIVE = `exists (select 1 from tokens dt where dt.id = ? and dt.user_id = ? and dt.desktop_client = 'desktop' and dt.scope = 'full' and dt.revoked_at is null)`;

export async function desktopGrantActive(
  env: Env,
  userId: string,
  tokenId: string,
) {
  return !!(await env.DB.prepare(`select 1 where ${DESKTOP_ACTIVE}`)
    .bind(tokenId, userId)
    .first());
}

type AuthServerOptions = OAuthAuthorizationServerOptions<Env>;

const ANON_FLAG_USER: FlagUser = { id: "anon", role: "guest", email: "" };

/**
 * True when the Quonfig runtime flag `memory.enabled` is on (#1217, #3947).
 * Disallows stale snapshots so an expired cache entry fails closed if Quonfig
 * is unreachable rather than keeping the gated surface open indefinitely.
 */
export async function isMemoryEnabled(
  env: Env,
  ctx?: Pick<ExecutionContext, "waitUntil">,
  user: FlagUser = ANON_FLAG_USER,
): Promise<boolean> {
  return (
    (await runtimeFlags(env, user, ctx, { allowStale: false }))[MEMORY_FLAG] ===
    true
  );
}

/**
 * The one authorization server for both MCP endpoints (#1217): each endpoint is
 * its own resource, so a token minted for one is refused at the other. A
 * request with no `resource` (and any grant or token record from before
 * resources) belongs to /mcp. When `memoryEnabled` is false (default in prod),
 * only `/mcp` is configured so OAuth rejects `/memory/mcp` cleanly.
 */
export function authServerOptions(
  env: Env,
  memoryEnabled = false,
): AuthServerOptions {
  const main = mcpResource(env, MCP_PATH);
  return {
    issuer: issuerOrigin(env),
    authorizeEndpoint: OAUTH.authorize,
    tokenEndpoint: OAUTH.token,
    // Dormant RFC8693 minting is not part of the enrolled canonical writers.
    allowTokenExchangeGrant: false,
    clientRegistrationEndpoint: OAUTH.register,
    resources: memoryEnabled
      ? [main, mcpResource(env, MEMORY_MCP_PATH)]
      : [main],
    defaultResource: main,
    legacyGrantResource: main,
    // #3473 (P5): enable OAuth Client ID Metadata Documents (CIMD). Requires
    // the global_fetch_strictly_public compatibility flag for SSRF-safe fetches.
    clientIdMetadataDocumentEnabled: true,
    // Each refresh costs 2 KV writes (Free plan: 1000/day): long-lived access
    // tokens keep agents from refreshing hourly.
    accessTokenTTL: ACCESS_TOKEN_TTL_S,
    // #3904: pinned provider patch. R0 must always produce the same R1,
    // including across isolates and retries after a lost response. Keep
    // the provider's 32 base64url characters (192 bits). The input includes
    // the actual secret, so a stored token id cannot derive a successor.
    refreshTokenSuccessor: async (env, token) => {
      const key = await deriveKey(env, "oa:oauth-refresh");
      return (await hmacSign(key, `${issuerOrigin(env)}\n${token}`)).slice(
        0,
        32,
      );
    },
    // The provider calls this only once the client and its code or refresh
    // token are verified, and before it writes KV, so `tok:<client_id>` is
    // charged to the authenticated client: a forged client_id cannot drain it.
    tokenExchangeCallback: async ({
      clientId,
      env,
      props,
      userId,
      resource,
    }) => {
      // The OAuth provider also tears down the grant on invalid_grant.
      if (
        props?.desktopTokenId !== undefined &&
        (resource !== mcpResource(env, MEMORY_MCP_PATH) ||
          !(await desktopGrantActive(env, userId, props.desktopTokenId)))
      )
        throw new OAuthError("invalid_grant", {
          description: "Desktop sign-in ended.",
        });
      const rl = env.RL_ANON as RateLimit | undefined;
      if (!rl || (await rl.limit({ key: TOKEN_KEY + clientId })).success)
        return;
      throw new OAuthError("temporarily_unavailable", {
        description: "Too many token requests; try again in a minute",
        statusCode: 429,
        headers: { "retry-after": "60", "cache-control": "no-store" },
      });
    },
    // #769: a refresh with a token that is neither the grant's current nor
    // its previous one (refresh_token_mismatch: a client replaying an old
    // token, or two refreshing at once). The event only: never the token,
    // the client secret or who it was.
    onError: ({ internal }) => {
      if (internal?.reason === "refresh_token_mismatch")
        logWarn("oauth_refresh_mismatch");
    },
  };
}

const requestStore = new AsyncLocalStorage<{ raw: Env; store: OAuthEnv }>();

/** Request-private canonical store only; never exposes its raw allocator. */
export function withOAuthApiStore<T>(
  raw: Env,
  store: OAuthEnv,
  run: () => T,
): T {
  return requestStore.run({ raw, store }, run);
}
export function oauthRequestEnv(env: Env): Env {
  const request = requestStore.getStore();
  return request?.raw === env ? request.store : env;
}

/** Original domain bindings for the request-private canonical store. */
export function oauthRawEnv(env: Env): Env {
  const request = requestStore.getStore();
  return request?.store === env ? request.raw : env;
}

const authServersFor = installCache(
  () => new Map<string, OAuthAuthorizationServer<Env>>(),
);

/** This install's authorization server, built once per isolate, (APP_HOST, ENVIRONMENT) and memory-flag state. */
export function authServer(
  env: Env,
  memoryEnabled = false,
): OAuthAuthorizationServer<Env> {
  const key = `${env.APP_HOST}|${env.ENVIRONMENT}|${memoryEnabled ? "1" : "0"}`;
  const authServers = authServersFor(env);
  let s = authServers.get(key);
  if (!s) {
    s = new OAuthAuthorizationServer<Env>(
      authServerOptions(env, memoryEnabled),
    );
    authServers.set(key, s);
  }
  return s;
}

// Loopback aliases accepted in dev alongside APP_HOST (matches index.ts LOCAL_HOSTS
// and server.ts LOOPBACK).
const DEV_LOOPBACK_HOST = /^(localhost|127\.\d+\.\d+\.\d+|\[::1\])$/i;

/**
 * The request as the authorization and resource servers expect it: on the
 * issuer's origin. In dev, the Worker may be reached over http on a
 * non-loopback APP_HOST (while the issuer is https, since OAuth allows http
 * only on loopback), on an alternate port, or on a loopback alias
 * (`localhost`, `127.0.0.1`, `[::1]`); the request is rebuilt on the issuer
 * origin so OAuth discovery, registration and resource requests do not 404.
 * A no-op everywhere else.
 */
export function asIssuerRequest(req: Request, env: Env): Request {
  if (env.ENVIRONMENT !== "dev") return req;
  const url = new URL(req.url);
  const issuer = new URL(issuerOrigin(env));
  if (url.origin === issuer.origin) return req;
  const reqHost = normalizeHost(url.hostname);
  const issuerHost = normalizeHost(issuer.hostname);
  if (reqHost !== issuerHost && !DEV_LOOPBACK_HOST.test(reqHost)) return req;
  const rebuilt = new URL(
    `${issuer.origin}${url.pathname}${url.search}${url.hash}`,
  );
  // A body already read (the consent form) is not carried over: the helpers
  // that take this request read only its URL, method and headers.
  return req.bodyUsed
    ? new Request(rebuilt, { method: req.method, headers: req.headers })
    : new Request(rebuilt, req);
}

/**
 * OAuth helpers (parse/consent/complete, grants) outside the provider's
 * fetch, on this install's store (oauthEnv). Calls on one helpers object
 * share the store's per-request cache.
 */
export const oauthApi = (env: Env, memoryEnabled = false): OAuthHelpers =>
  authServer(env, memoryEnabled).getOAuthApi(oauthEnv(oauthRequestEnv(env)));

/** Upper bound on grant pages walked per revocation (100 grants per page). */
const MAX_GRANT_PAGES = 10;

/**
 * Every grant the user holds, page by page (100 per page, at most
 * MAX_GRANT_PAGES). `complete` is false when pages were left unread, so a
 * caller never prunes against a partial list (review item 40).
 */
export async function listAllUserGrants(
  env: Env,
  userId: string,
): Promise<{ items: GrantSummary[]; complete: boolean }> {
  const oauth = oauthApi(env);
  const items: GrantSummary[] = [];
  let cursor: string | undefined;
  for (let page = 0; page < MAX_GRANT_PAGES; page++) {
    const r = await oauth.listUserGrants(userId, { limit: 100, cursor });
    items.push(...r.items);
    cursor = r.cursor;
    if (!cursor) return { items, complete: true };
  }
  return { items, complete: false };
}

/**
 * One of the user's grants by id: a direct read of the provider's grant
 * record (`grant:<userId>:<grantId>`, the key listUserGrants lists), so no
 * listing page or KV list lag decides whether it exists. Null when absent
 * or not this user's. The caller checked grantId's shape (no ':').
 */
export async function lookupUserGrant(
  env: Env,
  userId: string,
  grantId: string,
): Promise<GrantSummary | null> {
  const g = await oauthEnv(env).OAUTH_KV.get<GrantSummary>(
    `grant:${userId}:${grantId}`,
    "json",
  );
  return g && g.id === grantId && g.userId === userId ? g : null;
}

/** settings key holding the time (ms) a user's gateway grants were last all revoked. */
export const gatewayCutoffKey = (userId: string): string =>
  `gateway_revoked:${userId}`;
const GATEWAY_CUTOFF_WRITE = `insert into settings (key, value) values (?1, ?2)
  on conflict (key) do update set value = max(cast(value as integer), cast(excluded.value as integer))`;

/** Runtime batch bounds for `revokeAllGrants`; tests may override and restore in finally. */
export const revokeGrantBounds = {
  maxPages: MAX_GRANT_PAGES,
  pageSize: 100,
};

/**
 * Revokes every OAuth grant (and its tokens) the user holds, up to
 * `revokeGrantBounds.maxPages` batches of `revokeGrantBounds.pageSize`.
 * Advances via `cursor` across pages so an empty page with a non-empty cursor
 * (e.g. disappeared/expired values omitted by the provider) never returns
 * early or loops on the same keys. Returns `{ complete: true }` only when no
 * cursor remains; `{ complete: false }` when `maxPages` is exhausted with a
 * cursor still present. Retained for ordinary compatibility; production Cron
 * and member cleanup use owned, sealed, single-stage receipt executors instead
 * of this all-at-once API.
 */
export async function revokeAllGrants(
  env: Env,
  userId: string,
): Promise<{ complete: boolean }> {
  // The MCP gateway's grants for this user (cloud #849 Slice 3) are D1 rows,
  // not KV grants: every revocation path comes through here, so they end too.
  // Plus a per-user cutoff: a grant that never called this install has no row
  // to update, and must not come back live on its first call.
  const at = Date.now();
  await env.DB.batch([
    stmt(
      env.DB,
      "update gateway_grants set revoked_at = ?1 where user_id = ?2 and revoked_at is null",
    ).bind(at, userId),
    stmt(env.DB, GATEWAY_CUTOFF_WRITE).bind(
      gatewayCutoffKey(userId),
      String(at),
    ),
  ]);
  // One store for every page: its cache and batched deletes keep a large
  // revocation within D1's per-invocation query limit.
  const oauth = oauthApi(env);
  let cursor: string | undefined;
  for (let page = 0; page < revokeGrantBounds.maxPages; page++) {
    const { items, cursor: nextCursor } = await oauth.listUserGrants(userId, {
      limit: revokeGrantBounds.pageSize,
      ...(cursor ? { cursor } : {}),
    });
    if (items.length > 0) {
      await Promise.all(items.map((g) => oauth.revokeGrant(g.id, userId)));
    }
    if (!nextCursor) return { complete: true };
    cursor = nextCursor;
  }
  return { complete: false };
}
