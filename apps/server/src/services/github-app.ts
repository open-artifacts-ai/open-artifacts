import {
  GITHUB_APP_EVENTS,
  GITHUB_APP_READ_PERMISSIONS,
  type GithubAppManifestInput,
  type GithubAppView,
  type GithubManifestStartView,
  type Member,
  parseGithubLogin,
} from "@oa/shared";
import { deriveKey } from "../auth/keys.js";
import { stmt } from "../db/stmt.js";
import type { Env } from "../env.js";
import { ApiError, appOrigin } from "../http/errors.js";
import { installCache } from "../install-cache.js";
import { logInfo, logWarn } from "../log.js";
import { BoundedMemo } from "../util/bounded-memo.js";
import {
  b64urlDecode,
  b64urlEncode,
  hmacSign,
  hmacVerify,
  sha256Hex,
} from "../util/crypto.js";
import { audit, userActor } from "./audit.js";
import { maintenanceFailed } from "./maintenance-budget.js";

export const GITHUB_API_ORIGIN = "https://api.github.com";
const GITHUB_WEB_ORIGIN = "https://github.com";
const GITHUB_USER_AGENT = "Open-Artifacts-GitHub-App";
const GITHUB_API_VERSION = "2022-11-28";

export const GITHUB_APP_ROW_ID = "default";
export const SETTINGS_INTEGRATIONS = "/settings/integrations";
const MANIFEST_COOKIE_BASE = "oa_ghm";
const MANIFEST_STATE_TTL_MS = 10 * 60_000;
const PERMISSIONS_STALE_MS = 6 * 3_600_000;
const INST_TOKEN_MAX_TTL_MS = 50 * 60_000;
const INST_TOKEN_REFRESH_MARGIN_MS = 60_000;
const INST_TOKEN_CACHE_MAX = 256;
const PRIVATE_READ_CACHE_MAX = 200;
const CODE_RE = /^[A-Za-z0-9_-]{8,128}$/;
const APP_ID_RE = /^\d{1,12}$/;
const SLUG_RE = /^[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?$/;

const ALLOWED_READ_PERMISSION_KEYS = new Set<string>(
  Object.keys(GITHUB_APP_READ_PERMISSIONS),
);

const enc = new TextEncoder();

/** Fails closed on HOSTED=1: self-hosted instances hold their own GitHub App secret. */
export const githubAppSelfHostOnly = (env: Pick<Env, "HOSTED">): boolean =>
  env.HOSTED !== "1";

export class GithubApiError extends Error {
  constructor(
    public status: number,
    public reason: string | null = null,
  ) {
    super(`github api: http ${status}${reason ? ` ${reason}` : ""}`);
    this.name = "GithubApiError";
  }
}

export function appIdOf(env: Pick<Env, "GITHUB_APP_ID">): string | null {
  const id = env.GITHUB_APP_ID?.trim() ?? "";
  return APP_ID_RE.test(id) ? id : null;
}

function appPrivateKeysOf(
  env: Pick<Env, "GITHUB_APP_PRIVATE_KEY" | "GITHUB_APP_PRIVATE_KEY_NEXT">,
): string[] {
  const out: string[] = [];
  for (const raw of [
    env.GITHUB_APP_PRIVATE_KEY,
    env.GITHUB_APP_PRIVATE_KEY_NEXT,
  ]) {
    const s = raw?.trim();
    if (s && !out.includes(s)) out.push(s);
  }
  return out;
}

export function githubReadsConfigured(
  env: Pick<
    Env,
    | "HOSTED"
    | "GITHUB_APP_ID"
    | "GITHUB_APP_PRIVATE_KEY"
    | "GITHUB_APP_PRIVATE_KEY_NEXT"
  >,
): boolean {
  if (!githubAppSelfHostOnly(env)) return false;
  return appIdOf(env) !== null && appPrivateKeysOf(env).length > 0;
}

// RSA OID 1.2.840.113549.1.1.1 + NULL parameters
const RSA_ALGO_ID = Uint8Array.from([
  0x30, 0x0d, 0x06, 0x09, 0x2a, 0x86, 0x48, 0x86, 0xf7, 0x0d, 0x01, 0x01, 0x01,
  0x05, 0x00,
]);
const PKCS8_V1 = Uint8Array.from([0x02, 0x01, 0x00]);

function encodeDerLen(len: number): Uint8Array {
  if (len < 128) return Uint8Array.from([len]);
  if (len < 256) return Uint8Array.from([0x81, len]);
  if (len < 65_536) return Uint8Array.from([0x82, len >> 8, len & 0xff]);
  return Uint8Array.from([
    0x83,
    (len >> 16) & 0xff,
    (len >> 8) & 0xff,
    len & 0xff,
  ]);
}

function wrapPkcs1AsPkcs8(pkcs1: Uint8Array): Uint8Array<ArrayBuffer> {
  const octLen = encodeDerLen(pkcs1.length);
  const innerLen =
    PKCS8_V1.length + RSA_ALGO_ID.length + 1 + octLen.length + pkcs1.length;
  const seqLen = encodeDerLen(innerLen);
  const out = new Uint8Array(1 + seqLen.length + innerLen);
  let off = 0;
  out[off++] = 0x30;
  out.set(seqLen, off);
  off += seqLen.length;
  out.set(PKCS8_V1, off);
  off += PKCS8_V1.length;
  out.set(RSA_ALGO_ID, off);
  off += RSA_ALGO_ID.length;
  out[off++] = 0x04;
  out.set(octLen, off);
  off += octLen.length;
  out.set(pkcs1, off);
  return out;
}

function decodeBase64(b64: string): Uint8Array<ArrayBuffer> | null {
  const clean = b64.replace(/\s+/g, "");
  if (!clean || clean.length % 4 !== 0 || !/^[A-Za-z0-9+/]+=*$/.test(clean)) {
    return null;
  }
  try {
    const bin = atob(clean);
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
  } catch {
    return null;
  }
}

function pemToPkcs8(pemRaw: string): Uint8Array<ArrayBuffer> | null {
  const normalized = pemRaw.replace(/\\n/g, "\n").trim();
  const pkcs8Match =
    /-----BEGIN PRIVATE KEY-----([\s\S]+?)-----END PRIVATE KEY-----/.exec(
      normalized,
    );
  if (pkcs8Match?.[1]) {
    return decodeBase64(pkcs8Match[1]);
  }
  const pkcs1Match =
    /-----BEGIN RSA PRIVATE KEY-----([\s\S]+?)-----END RSA PRIVATE KEY-----/.exec(
      normalized,
    );
  if (pkcs1Match?.[1]) {
    const pkcs1 = decodeBase64(pkcs1Match[1]);
    if (!pkcs1) return null;
    try {
      return wrapPkcs1AsPkcs8(pkcs1);
    } finally {
      pkcs1.fill(0);
    }
  }
  return null;
}

const importedAppKeys = new BoundedMemo<CryptoKey>();
const installationTokensFor = installCache(
  () => new Map<string, { token: string; expiresAt: number }>(),
);

export type PrivateReadMemoryEntry = {
  repo: string;
  etag: string | null;
  data: unknown;
  expiresAt: number;
};

const privateReadMemoryFor = installCache(
  () => new Map<string, PrivateReadMemoryEntry>(),
);

export function getPrivateReadMemory(
  key: string,
  env?: Env,
): PrivateReadMemoryEntry | undefined {
  return privateReadMemoryFor(env).get(key);
}

export function setPrivateReadMemory(
  key: string,
  entry: PrivateReadMemoryEntry,
  env?: Env,
): void {
  const privateReadMemory = privateReadMemoryFor(env);
  privateReadMemory.delete(key);
  while (privateReadMemory.size >= PRIVATE_READ_CACHE_MAX) {
    const oldest = privateReadMemory.keys().next().value;
    if (oldest === undefined) break;
    privateReadMemory.delete(oldest);
  }
  privateReadMemory.set(key, entry);
}

export function clearPrivateReadCache(repo?: string, env?: Env): void {
  const privateReadMemory = privateReadMemoryFor(env);
  if (!repo) {
    privateReadMemory.clear();
    return;
  }
  for (const [k, v] of privateReadMemory) {
    if (v.repo === repo) privateReadMemory.delete(k);
  }
}

export function clearGithubAppCaches(env?: Env): void {
  installationTokensFor(env).clear();
  privateReadMemoryFor(env).clear();
}

async function importAppSigningKey(pem: string): Promise<CryptoKey> {
  const cacheKey = await sha256Hex(pem);
  const hit = importedAppKeys.get(cacheKey);
  if (hit) return hit;
  const der = pemToPkcs8(pem);
  if (!der) throw new ApiError("github_unavailable", "GitHub App key invalid");
  let k: CryptoKey;
  try {
    k = await crypto.subtle.importKey(
      "pkcs8",
      der,
      { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
      false,
      ["sign"],
    );
  } catch {
    throw new ApiError("github_unavailable", "GitHub App key invalid");
  } finally {
    der.fill(0);
  }
  importedAppKeys.set(cacheKey, k);
  return k;
}

async function signAppJwt(
  appId: string,
  pem: string,
  nowMs = Date.now(),
): Promise<string> {
  const key = await importAppSigningKey(pem);
  const iat = Math.floor(nowMs / 1000) - 60;
  const exp = Math.floor(nowMs / 1000) + 540; // 9 min (< 10 min GitHub cap)
  const header = b64urlEncode(
    enc.encode(JSON.stringify({ alg: "RS256", typ: "JWT" })),
  );
  const payload = b64urlEncode(
    enc.encode(JSON.stringify({ iat, exp, iss: appId })),
  );
  const input = `${header}.${payload}`;
  const sig = await crypto.subtle.sign(
    "RSASSA-PKCS1-v1_5",
    key,
    enc.encode(input),
  );
  return `${input}.${b64urlEncode(new Uint8Array(sig))}`;
}

/**
 * Checks that GitHub App permissions contain ONLY read-only scopes from the fixed allowlist.
 * Refuses any `"write"`, `"admin"`, empty map, or unknown scope.
 */
export function hasOnlyReadPermissions(perms: unknown): boolean {
  if (!perms || typeof perms !== "object" || Array.isArray(perms)) return false;
  const entries = Object.entries(perms as Record<string, unknown>);
  if (entries.length === 0) return false;
  for (const [k, v] of entries) {
    if (v !== "read" || !ALLOWED_READ_PERMISSION_KEYS.has(k)) return false;
  }
  return true;
}

/** Safe, SSRF-pinned fetch strictly targeting https://api.github.com with manual redirects. */
export async function githubApiFetch(
  path: string,
  opts: {
    method?: "GET" | "POST";
    bearer?: string;
    accept?: string;
    etag?: string | null;
    body?: string;
  } = {},
): Promise<Response> {
  if (!path.startsWith("/") || path.startsWith("//")) {
    throw new Error("Invalid GitHub API path");
  }
  const url = new URL(path, GITHUB_API_ORIGIN);
  if (url.origin !== GITHUB_API_ORIGIN) {
    throw new Error("GitHub API origin mismatch");
  }
  const headers: Record<string, string> = {
    "user-agent": GITHUB_USER_AGENT,
    accept: opts.accept ?? "application/vnd.github+json",
    "x-github-api-version": GITHUB_API_VERSION,
  };
  if (opts.bearer) headers.authorization = `Bearer ${opts.bearer}`;
  if (opts.etag) headers["if-none-match"] = opts.etag;
  if (opts.body !== undefined) headers["content-type"] = "application/json";

  let res: Response;
  try {
    res = await fetch(url.toString(), {
      method: opts.method ?? "GET",
      headers,
      body: opts.body,
      redirect: "manual",
    });
  } catch {
    throw new GithubApiError(0);
  }
  // Never follow redirects off-origin or forward bearer credentials.
  if (res.status >= 300 && res.status < 400 && res.status !== 304) {
    await res.body?.cancel().catch(() => {});
    throw new GithubApiError(res.status, "redirect_refused");
  }
  return res;
}

async function fetchWithAppJwt(
  env: Env,
  path: string,
  opts: { method?: "GET" | "POST"; body?: string } = {},
): Promise<Response> {
  const id = appIdOf(env);
  const pems = appPrivateKeysOf(env);
  if (!id || pems.length === 0) {
    throw new ApiError(
      "github_unavailable",
      "GitHub shared reads are disabled (App secrets not configured)",
    );
  }
  let lastRes: Response | null = null;
  for (const [i, pem] of pems.entries()) {
    const jwt = await signAppJwt(id, pem);
    const res = await githubApiFetch(path, {
      method: opts.method ?? "GET",
      bearer: jwt,
      body: opts.body,
    });
    if (res.status !== 401 || i === pems.length - 1) return res;
    await res.body?.cancel().catch(() => {});
    lastRes = res;
  }
  return lastRes as Response;
}

export type GithubAppRow = {
  id: string;
  appId: string;
  appSlug: string;
  permissionsOk: number;
  permissionsError: string | null;
  permissionsCheckedAt: number | null;
  connectedBy: string | null;
  createdAt: number;
  updatedAt: number;
};

export async function getGithubAppRow(env: Env): Promise<GithubAppRow | null> {
  return stmt(
    env.DB,
    `select id, app_id as appId, app_slug as appSlug, permissions_ok as permissionsOk,
       permissions_error as permissionsError, permissions_checked_at as permissionsCheckedAt,
       connected_by as connectedBy, created_at as createdAt, updated_at as updatedAt
     from github_app_config where id = ?1`,
  )
    .bind(GITHUB_APP_ROW_ID)
    .first<GithubAppRow>();
}

export async function getGithubAppStatus(env: Env): Promise<GithubAppView> {
  const [row, countRow] = await Promise.all([
    getGithubAppRow(env),
    stmt(
      env.DB,
      "select count(*) as n from github_repos where suspended_at is null",
    ).first<{ n: number }>(),
  ]);
  const hasKey = githubReadsConfigured(env);
  const envAppId = appIdOf(env);
  const permissionsOk = row ? row.permissionsOk === 1 : false;
  return {
    configured: row !== null || envAppId !== null,
    readReady:
      githubAppSelfHostOnly(env) &&
      hasKey &&
      row !== null &&
      row.appId === envAppId &&
      permissionsOk,
    appId: row?.appId ?? envAppId,
    slug: row?.appSlug ?? null,
    permissionsOk,
    permissionsError: row?.permissionsError ?? null,
    permissionsCheckedAt:
      row?.permissionsCheckedAt != null
        ? new Date(row.permissionsCheckedAt).toISOString()
        : null,
    hasPrivateKey: appPrivateKeysOf(env).length > 0,
    connectedRepoCount: countRow?.n ?? 0,
  };
}

// ------------------------------------------------------------ Manifest flow

const hostPrefixed = (env: Env) => env.ENVIRONMENT !== "dev";
export const manifestCookieName = (env: Env) =>
  hostPrefixed(env) ? `__Host-${MANIFEST_COOKIE_BASE}` : MANIFEST_COOKIE_BASE;
const manifestCookieAttrs = (env: Env) =>
  hostPrefixed(env)
    ? "HttpOnly; Secure; SameSite=Lax; Path=/"
    : "HttpOnly; SameSite=Lax; Path=/api/v1/integrations/github";
export const clearManifestCookie = (env: Env) =>
  `${manifestCookieName(env)}=; ${manifestCookieAttrs(env)}; Max-Age=0`;

type ManifestStatePayload = { s: string; u: string; exp: number };

/**
 * Starts the GitHub App manifest setup flow for an interactive browser owner/admin.
 * Requests ONLY strictly read-only permissions; returns `{ actionUrl, manifest, state }`
 * plus the signed HttpOnly state cookie header.
 */
export async function startGithubAppManifest(
  env: Env,
  actor: Member,
  input: GithubAppManifestInput,
  now = Date.now(),
): Promise<GithubManifestStartView & { cookie: string }> {
  if (!githubAppSelfHostOnly(env)) {
    throw new ApiError(
      "github_unavailable",
      "GitHub App manifest setup is only available on self-hosted instances",
    );
  }
  let org: string | null = null;
  if (input.organization !== undefined && input.organization.trim() !== "") {
    org = parseGithubLogin(input.organization);
    if (!org || org.includes("[")) {
      throw new ApiError("bad_request", "Invalid GitHub organization");
    }
  }
  const appName = input.name?.trim() || "Open Artifacts Reader";
  const origin = appOrigin(env);
  const manifestObj = {
    name: appName,
    url: origin,
    hook_attributes: {
      url: `${origin}/webhooks/github`,
      active: true,
    },
    redirect_url: `${origin}/api/v1/integrations/github/app/callback`,
    public: false,
    default_permissions: GITHUB_APP_READ_PERMISSIONS,
    default_events: GITHUB_APP_EVENTS,
  };

  const state = b64urlEncode(crypto.getRandomValues(new Uint8Array(24)));
  const payload: ManifestStatePayload = {
    s: state,
    u: actor.id,
    exp: now + MANIFEST_STATE_TTL_MS,
  };
  const encoded = b64urlEncode(enc.encode(JSON.stringify(payload)));
  const key = await deriveKey(env, "oa:github-manifest");
  const sig = await hmacSign(key, encoded);
  const cookieVal = `${encoded}.${sig}`;
  const cookie = `${manifestCookieName(env)}=${cookieVal}; ${manifestCookieAttrs(env)}; Max-Age=${Math.floor(MANIFEST_STATE_TTL_MS / 1000)}`;

  const actionUrl = org
    ? `${GITHUB_WEB_ORIGIN}/organizations/${encodeURIComponent(org)}/settings/apps/new`
    : `${GITHUB_WEB_ORIGIN}/settings/apps/new`;

  await audit(
    env,
    "github.app.connect",
    { type: "github_app", id: GITHUB_APP_ROW_ID },
    userActor(actor.id),
    { detail: { outcome: "started" } },
  ).run();

  return {
    actionUrl,
    manifest: JSON.stringify(manifestObj),
    state,
    cookie,
  };
}

async function readManifestStateCookie(
  env: Env,
  rawCookie: string | undefined,
): Promise<ManifestStatePayload | null> {
  if (!rawCookie) return null;
  const dot = rawCookie.indexOf(".");
  if (dot <= 0) return null;
  const encoded = rawCookie.slice(0, dot);
  const sig = rawCookie.slice(dot + 1);
  const key = await deriveKey(env, "oa:github-manifest");
  if (!(await hmacVerify(key, encoded, sig))) return null;
  const raw = b64urlDecode(encoded);
  if (!raw) return null;
  try {
    const parsed = JSON.parse(
      new TextDecoder().decode(raw),
    ) as Partial<ManifestStatePayload>;
    if (
      typeof parsed.s === "string" &&
      typeof parsed.u === "string" &&
      typeof parsed.exp === "number"
    ) {
      return { s: parsed.s, u: parsed.u, exp: parsed.exp };
    }
    return null;
  } catch {
    return null;
  }
}

/**
 * Completes the GitHub App manifest callback cleanly: verifies state cookie,
 * converts code via pinned https://api.github.com, refuses writable permissions,
 * and NEVER logs, stores, or returns `pem` or `webhook_secret`.
 */
export async function finishGithubAppManifest(
  env: Env,
  actor: Member,
  opts: {
    code?: string;
    state?: string;
    rawCookie?: string;
  },
  now = Date.now(),
): Promise<{ location: string }> {
  const redirectErr = (err: string) => ({
    location: `${SETTINGS_INTEGRATIONS}?github_error=${encodeURIComponent(err)}`,
  });
  if (!githubAppSelfHostOnly(env)) {
    return redirectErr("not_available");
  }

  const cookieState = await readManifestStateCookie(env, opts.rawCookie);
  const code = opts.code?.trim() ?? "";
  const state = opts.state?.trim() ?? "";
  if (
    !cookieState ||
    cookieState.u !== actor.id ||
    cookieState.exp <= now ||
    !state ||
    cookieState.s !== state ||
    !CODE_RE.test(code)
  ) {
    await audit(
      env,
      "github.app.connect",
      { type: "github_app", id: GITHUB_APP_ROW_ID },
      userActor(actor.id),
      { detail: { outcome: "refused", why: "invalid_state" } },
    ).run();
    return redirectErr("invalid_state");
  }

  let res: Response;
  try {
    res = await githubApiFetch(
      `/app-manifests/${encodeURIComponent(code)}/conversions`,
      { method: "POST" },
    );
  } catch {
    await audit(
      env,
      "github.app.connect",
      { type: "github_app", id: GITHUB_APP_ROW_ID },
      userActor(actor.id),
      { detail: { outcome: "refused", why: "github_unreachable" } },
    ).run();
    return redirectErr("github_unreachable");
  }

  if (!res.ok) {
    await res.body?.cancel().catch(() => {});
    await audit(
      env,
      "github.app.connect",
      { type: "github_app", id: GITHUB_APP_ROW_ID },
      userActor(actor.id),
      { detail: { outcome: "refused", why: "conversion_failed" } },
    ).run();
    return redirectErr("conversion_failed");
  }

  let rawBody: Record<string, unknown>;
  try {
    rawBody = (await res.json()) as Record<string, unknown>;
  } catch {
    return redirectErr("conversion_failed");
  }

  const rawId = rawBody.id;
  const appId =
    typeof rawId === "number" && Number.isSafeInteger(rawId) && rawId > 0
      ? String(rawId)
      : typeof rawId === "string" && APP_ID_RE.test(rawId)
        ? rawId
        : null;
  const slug =
    typeof rawBody.slug === "string" ? rawBody.slug.trim().toLowerCase() : null;
  const permissionsOk = hasOnlyReadPermissions(rawBody.permissions);

  // Immediately drop any references to `pem` / `webhook_secret` without logging or returning them.
  rawBody.pem = undefined;
  rawBody.webhook_secret = undefined;

  if (!appId || !slug || !SLUG_RE.test(slug)) {
    return redirectErr("conversion_failed");
  }

  if (!permissionsOk) {
    await stmt(
      env.DB,
      `insert into github_app_config
         (id, app_id, app_slug, permissions_ok, permissions_error, permissions_checked_at, connected_by, created_at, updated_at)
       values (?1, ?2, ?3, 0, 'writable_permissions', ?4, ?5, ?4, ?4)
       on conflict(id) do update set
         app_id = excluded.app_id,
         app_slug = excluded.app_slug,
         permissions_ok = 0,
         permissions_error = 'writable_permissions',
         permissions_checked_at = excluded.permissions_checked_at,
         connected_by = excluded.connected_by,
         updated_at = excluded.updated_at`,
    )
      .bind(GITHUB_APP_ROW_ID, appId, slug, now, actor.id)
      .run();
    clearGithubAppCaches(env);
    logWarn("github_app_writable_permissions_refused", undefined, { slug });
    await audit(
      env,
      "github.app.connect",
      { type: "github_app", id: GITHUB_APP_ROW_ID },
      userActor(actor.id),
      { detail: { outcome: "refused", why: "writable_permissions", slug } },
    ).run();
    return redirectErr("writable_permissions");
  }

  await stmt(
    env.DB,
    `insert into github_app_config
       (id, app_id, app_slug, permissions_ok, permissions_error, permissions_checked_at, connected_by, created_at, updated_at)
     values (?1, ?2, ?3, 1, null, ?4, ?5, ?4, ?4)
     on conflict(id) do update set
       app_id = excluded.app_id,
       app_slug = excluded.app_slug,
       permissions_ok = 1,
       permissions_error = null,
       permissions_checked_at = excluded.permissions_checked_at,
       connected_by = excluded.connected_by,
       updated_at = excluded.updated_at`,
  )
    .bind(GITHUB_APP_ROW_ID, appId, slug, now, actor.id)
    .run();

  logInfo("github_app_connected", { slug });
  await audit(
    env,
    "github.app.connect",
    { type: "github_app", id: GITHUB_APP_ROW_ID },
    userActor(actor.id),
    { detail: { outcome: "connected", slug } },
  ).run();
  return {
    location: `${SETTINGS_INTEGRATIONS}?github=connected&app_id=${encodeURIComponent(appId)}&slug=${encodeURIComponent(slug)}`,
  };
}

// ------------------------------------------------------------ Permission verify & disconnect

/**
 * Verifies with GitHub that the App AND its active installations retain strictly
 * read-only permissions. Refuses / disables shared reads on any writable scope.
 */
export async function verifyGithubAppPermissions(
  env: Env,
  actor?: Member,
  now = Date.now(),
): Promise<GithubAppView> {
  await persistGithubAppPermissions(env, actor, now);
  return getGithubAppStatus(env);
}

async function persistGithubAppPermissions(
  env: Env,
  actor: Member | undefined,
  now: number,
): Promise<void> {
  if (!githubReadsConfigured(env)) {
    throw new ApiError(
      "github_unavailable",
      "GitHub App credentials are not configured",
    );
  }
  const appId = appIdOf(env) as string;

  let appRes: Response;
  try {
    appRes = await fetchWithAppJwt(env, "/app");
  } catch (e) {
    if (e instanceof ApiError) throw e;
    throw new ApiError("github_unavailable", "Could not reach GitHub API");
  }
  if (!appRes.ok) {
    await appRes.body?.cancel().catch(() => {});
    throw new ApiError("github_unavailable", "GitHub App verification failed");
  }
  const appBody = (await appRes.json()) as {
    id?: unknown;
    slug?: unknown;
    permissions?: unknown;
  };
  const slug =
    typeof appBody.slug === "string" && SLUG_RE.test(appBody.slug.toLowerCase())
      ? appBody.slug.toLowerCase()
      : "github-app";

  let permissionsOk = hasOnlyReadPermissions(appBody.permissions);
  let permissionsError: string | null = permissionsOk
    ? null
    : "writable_permissions";

  if (permissionsOk) {
    const { results: repos } = await stmt(
      env.DB,
      `with installations as (
         select distinct installation_id from github_repos
         where installation_id is not null and suspended_at is null
         order by installation_id limit 25
       )
       select r.repo, r.installation_id as installationId,
         r.verification_generation as generation
       from github_repos r join installations i using (installation_id)
       where r.suspended_at is null order by r.installation_id, r.repo`,
    ).all<{
      repo: string;
      installationId: number;
      generation: string | null;
    }>();

    const suspended = new Set<number>();
    try {
      for (const installationId of new Set(
        repos.map((repo) => repo.installationId),
      )) {
        let instRes: Response;
        try {
          instRes = await fetchWithAppJwt(
            env,
            `/app/installations/${installationId}`,
          );
        } catch {
          permissionsOk = false;
          permissionsError = "verification_failed";
          break;
        }
        if (instRes.status === 404) {
          await instRes.body?.cancel().catch(() => {});
          suspended.add(installationId);
          continue;
        }
        if (!instRes.ok) {
          await instRes.body?.cancel().catch(() => {});
          permissionsOk = false;
          permissionsError = "verification_failed";
          break;
        }
        const instBody = (await instRes.json()) as {
          permissions?: unknown;
          suspended_at?: unknown;
        };
        if (!hasOnlyReadPermissions(instBody.permissions)) {
          permissionsOk = false;
          permissionsError = "writable_permissions";
          break;
        }
        if (instBody.suspended_at != null) {
          clearGithubAppCaches(env);
          suspended.add(installationId);
        }
      }
    } finally {
      // Preserve suspensions discovered before an error or permission refusal.
      // The full installation window costs the same two writes as one repo.
      if (suspended.size > 0) {
        const snapshot = JSON.stringify(
          repos.filter(({ installationId }) => suspended.has(installationId)),
        );
        const eligible = `select r.repo from github_repos r join json_each(?1) j
          on r.repo = json_extract(j.value, '$.repo')
         where r.installation_id = json_extract(j.value, '$.installationId')
           and r.verification_generation is json_extract(j.value, '$.generation')
           and r.suspended_at is null`;
        // D1 runs the batch atomically. Delete against the same pre-update
        // predicate so an unsuspend or relink protects its newer follows.
        await env.DB.batch([
          stmt(
            env.DB,
            `delete from github_follows where repo in (${eligible})`,
          ).bind(snapshot),
          stmt(
            env.DB,
            `update github_repos set suspended_at = ?2,
            updated_at = max(updated_at + 1, ?2) where repo in (${eligible})`,
          ).bind(snapshot, now),
        ]);
      }
    }
  }

  await stmt(
    env.DB,
    `insert into github_app_config
       (id, app_id, app_slug, permissions_ok, permissions_error, permissions_checked_at, connected_by, created_at, updated_at)
     values (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?6, ?6)
     on conflict(id) do update set
       app_id = excluded.app_id,
       app_slug = excluded.app_slug,
       permissions_ok = excluded.permissions_ok,
       permissions_error = excluded.permissions_error,
       permissions_checked_at = excluded.permissions_checked_at,
       updated_at = excluded.updated_at`,
  )
    .bind(
      GITHUB_APP_ROW_ID,
      appId,
      slug,
      permissionsOk ? 1 : 0,
      permissionsError,
      now,
      actor?.id ?? null,
    )
    .run();

  if (!permissionsOk) {
    clearGithubAppCaches(env);
    logWarn("github_app_permissions_invalid", undefined, {
      reason: permissionsError,
    });
  }

  if (actor) {
    await audit(
      env,
      "github.app.verify",
      { type: "github_app", id: GITHUB_APP_ROW_ID },
      userActor(actor.id),
      { detail: { permissionsOk, slug } },
    ).run();
  }
}

/** Fixed environment-local refusal. Ordinary verification keeps its local batch. */
export async function refuseGithubInstallation(
  env: Env,
  installationId: number,
  at: number,
  scheduled = false,
): Promise<void> {
  if (scheduled) {
    if (!env.DIRECTORY_SYNC)
      throw new Error(
        "maintenance_unavailable: DIRECTORY_SYNC binding missing",
      );
    const report = await env.DIRECTORY_SYNC.get(
      env.DIRECTORY_SYNC.idFromName("install"),
    ).maintenance({ job: "github-installation-refusal", installationId, at });
    if (report.boundary !== "github-installation-refusal" || !report.complete) {
      maintenanceFailed();
      throw new AggregateError(
        report.errors ?? [
          report.error ?? new Error("github_refusal_maintenance_incomplete"),
        ],
        "github_refusal_maintenance_incomplete",
      );
    }
    return;
  }
  await env.DB.batch([
    stmt(
      env.DB,
      "update github_repos set suspended_at = ?2, updated_at = ?2 where installation_id = ?1 and suspended_at is null",
    ).bind(installationId, at),
    stmt(
      env.DB,
      "delete from github_follows where repo in (select repo from github_repos where installation_id = ?1)",
    ).bind(installationId),
  ]);
}

/** Cron timer helper: no-op unless App credentials are configured; catches failures cleanly. */
export async function checkGithubAppPermissions(
  env: Env,
  now = Date.now(),
): Promise<void> {
  await runGithubPermissionMaintenance(env, now);
}

/** Same verifier/refusal children, with the original owned error in its result. */
export async function runGithubPermissionMaintenance(
  env: Env,
  now = Date.now(),
): Promise<{ complete: true } | { complete: false; error: unknown }> {
  if (!githubReadsConfigured(env)) return { complete: true };
  try {
    await persistGithubAppPermissions(env, undefined, now);
    return { complete: true };
  } catch (error) {
    maintenanceFailed();
    logWarn("github_app_cron_verify_failed", error);
    return { complete: false, error };
  }
}

/** Owner/admin: disconnects the GitHub App and wipes read cache & cached installation tokens. */
export async function disconnectGithubApp(
  env: Env,
  actor: Member,
): Promise<void> {
  clearGithubAppCaches(env);
  await env.DB.batch([
    stmt(env.DB, "delete from github_app_config where id = ?1").bind(
      GITHUB_APP_ROW_ID,
    ),
    stmt(env.DB, "delete from github_read_cache"),
    audit(
      env,
      "github.app.disconnect",
      { type: "github_app", id: GITHUB_APP_ROW_ID },
      userActor(actor.id),
    ),
  ]);
  logInfo("github_app_disconnected", {});
}

// ------------------------------------------------------------ Scoped installation token minting

/**
 * Verifies shared reads are currently enabled (App id + private key configured
 * and read-only permission check is fresh and passing). Keeps reads disabled
 * even for cached responses when credentials are removed or writable scopes appear.
 */
export async function assertGithubReadsEnabled(
  env: Env,
  now = Date.now(),
): Promise<{ appId: string }> {
  if (!githubReadsConfigured(env)) {
    throw new ApiError(
      "github_unavailable",
      "GitHub shared reads are disabled",
    );
  }
  const appId = appIdOf(env) as string;
  let appRow = await getGithubAppRow(env);
  if (
    !appRow ||
    appRow.appId !== appId ||
    appRow.permissionsCheckedAt === null ||
    now - appRow.permissionsCheckedAt > PERMISSIONS_STALE_MS
  ) {
    await verifyGithubAppPermissions(env, undefined, now);
    appRow = await getGithubAppRow(env);
  }
  if (!appRow || appRow.appId !== appId || appRow.permissionsOk !== 1) {
    clearGithubAppCaches(env);
    throw new ApiError(
      "forbidden",
      "GitHub App shared reads disabled: App permissions are missing or writable",
    );
  }
  return { appId };
}

/**
 * Mints or returns an in-memory-cached, single-repo, strictly read-only
 * GitHub App installation token (`<= 1 h` lifetime). Never returns to callers,
 * never leaves server memory, never stored in DB/KV, and never logged.
 */
export async function getRepoInstallationToken(
  env: Env,
  installationId: number,
  repoFullName: string,
  now = Date.now(),
): Promise<string> {
  const { appId } = await assertGithubReadsEnabled(env, now);

  const cacheKey = `${appId}:${installationId}:${repoFullName}`;
  const installationTokens = installationTokensFor(env);
  const cached = installationTokens.get(cacheKey);
  if (cached && cached.expiresAt - INST_TOKEN_REFRESH_MARGIN_MS > now) {
    return cached.token;
  }
  installationTokens.delete(cacheKey);

  const [, repoName] = repoFullName.split("/");
  if (!repoName) throw new ApiError("bad_request", "Invalid repository");

  const body = JSON.stringify({
    repositories: [repoName],
    permissions: GITHUB_APP_READ_PERMISSIONS,
  });
  const res = await fetchWithAppJwt(
    env,
    `/app/installations/${installationId}/access_tokens`,
    { method: "POST", body },
  );
  if (!res.ok) {
    await res.body?.cancel().catch(() => {});
    if (res.status === 404 || res.status === 422) {
      throw new ApiError(
        "forbidden",
        "GitHub App is not installed on this repository",
      );
    }
    throw new ApiError(
      "github_unavailable",
      "Failed to mint GitHub installation token",
    );
  }

  const json = (await res.json()) as {
    token?: unknown;
    expires_at?: unknown;
    permissions?: unknown;
  };
  if (typeof json.token !== "string" || json.token.length === 0) {
    throw new ApiError(
      "github_unavailable",
      "Invalid token response from GitHub",
    );
  }
  if (
    json.permissions !== undefined &&
    !hasOnlyReadPermissions(json.permissions)
  ) {
    throw new ApiError(
      "forbidden",
      "Refused installation token with writable permissions",
    );
  }

  const parsedExp =
    typeof json.expires_at === "string"
      ? Date.parse(json.expires_at)
      : Number.NaN;
  const expiresAt = Number.isFinite(parsedExp)
    ? Math.min(parsedExp, now + INST_TOKEN_MAX_TTL_MS)
    : now + INST_TOKEN_MAX_TTL_MS;

  if (installationTokens.size >= INST_TOKEN_CACHE_MAX) {
    const firstKey = installationTokens.keys().next().value;
    if (firstKey) installationTokens.delete(firstKey);
  }
  installationTokens.set(cacheKey, { token: json.token, expiresAt });
  return json.token;
}
