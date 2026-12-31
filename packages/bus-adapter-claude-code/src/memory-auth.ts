import { spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import {
  closeSync,
  constants,
  fstatSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { hostname } from "node:os";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { isMachineToken } from "@oa/bus-ipc";
import {
  MemoryAuthRequiredError,
  originOf,
  SingleFlightTokenStore,
} from "./artifacts-proxy.ts";
import { memoryMcpUrl } from "./forward.ts";

export { MemoryAuthRequiredError };

/**
 * Memory-scoped credential stored mode 0600 under
 * `<home>/memory-credentials/<sha256(origin).slice(0,32)>.json`.
 *
 * #3847 / #1218: Strictly isolated from main `/mcp` machine credentials
 * (`machine.json` / `instances/*.json`). Never accepts or sends `oa_machine_...`
 * tokens; only OAuth 2.1 tokens minted for `<origin>/memory/mcp` or an explicit
 * PAT (`oa_pat_...`).
 */
export type MemoryCredentialRecord = {
  /** Canonical origin (`https://...` or loopback `http://...`). */
  origin: string;
  /** Exact RFC 9728 protected resource URL (`<origin>/memory/mcp`). */
  resource: string;
  /** OAuth 2.1 access token (or PAT). Never an `oa_machine_...` token. */
  access_token: string;
  /** OAuth 2.1 refresh token for single-flight refresh on 401/expiry. */
  refresh_token?: string;
  /** OAuth 2.1 token endpoint URL for refresh_token grant. */
  token_endpoint?: string;
  /** OAuth registered client_id for refresh_token grant. */
  client_id?: string;
  /** Optional OAuth client_secret for confidential clients. */
  client_secret?: string;
  /** Access token expiry in epoch milliseconds (optional). */
  expires_at?: number;
};

export type MemoryOAuthMetadata = {
  origin: string;
  resource: string;
  authorizationServer: string;
  authorizationEndpoint: string;
  tokenEndpoint: string;
  registrationEndpoint?: string;
};

const readFlags =
  constants.O_RDONLY |
  (constants.O_NONBLOCK ?? 0) |
  (constants.O_NOFOLLOW ?? 0);

const LOOPBACK = /^(localhost|127\.\d+\.\d+\.\d+|\[::1\])$/i;
const SAFE_BEARER_TOKEN = /^[A-Za-z0-9._~+/=:-]+$/;
const isAnyMachineToken = (tok: string): boolean => {
  const trimmed = tok.trim();
  return trimmed.startsWith("oa_machine_") || isMachineToken(trimmed);
};

/**
 * Accepts only a single raw non-machine bearer token (OAuth access token or PAT).
 * Rejects ALL valid JSON payloads (`null`, booleans, numbers, strings, arrays,
 * objects — e.g. enrolled `machine.json` / `instances/*.json` or `null` sentinel
 * files), multi-line/whitespace text, and any machine-token field or
 * `oa_machine_` prefix.
 */
function isValidRawMemoryToken(raw: string): boolean {
  const trimmed = raw.trim();
  if (!trimmed) return false;
  if (trimmed.startsWith("{") || trimmed.startsWith("[")) return false;
  try {
    JSON.parse(trimmed);
    return false;
  } catch {
    // Expected: raw bearer tokens must never parse as valid JSON values.
  }
  if (
    isAnyMachineToken(trimmed) ||
    trimmed.includes("oa_machine_") ||
    trimmed.includes("machine_token")
  ) {
    return false;
  }
  return SAFE_BEARER_TOKEN.test(trimmed);
}

function assertSafeEndpointUrl(raw: unknown, label: string): URL {
  if (typeof raw !== "string" || !raw) {
    throw new Error(`Invalid ${label} URL in OAuth metadata`);
  }
  const url = new URL(raw);
  if (url.username || url.password) {
    throw new Error(`${label} URL must not carry credentials`);
  }
  if (
    url.protocol !== "https:" &&
    !(url.protocol === "http:" && LOOPBACK.test(url.hostname))
  ) {
    throw new Error(`${label} URL must use https (or http on loopback)`);
  }
  return url;
}

function originHash(origin: string): string {
  return createHash("sha256")
    .update(originOf(origin))
    .digest("hex")
    .slice(0, 32);
}

export function memoryCredentialsDir(home: string): string {
  return join(home, "memory-credentials");
}

export function memoryCredentialPath(home: string, origin: string): string {
  return join(memoryCredentialsDir(home), `${originHash(origin)}.json`);
}

export function memoryAuthLock(home: string, origin: string): string {
  return join(home, `memory-auth-${originHash(origin)}.lock`);
}

// Each Desktop sign-in has its own non-secret profile id. Never overwrite a
// CLI grant for this origin or let a running app pick up another user's grant.
export function desktopMemoryHome(home: string, profile: string): string {
  if (!/^[a-f0-9]{64}$/.test(profile))
    throw new Error("Invalid Desktop Memory profile.");
  return join(home, `desktop-memory-${profile}`);
}

// Desktop uses only this workspace's public OAuth client. In particular a
// PAT, an ambient token or a cross-origin refresh URL is never a substitute.
const GRANT_TOKEN =
  /^([1-9A-HJ-NP-Za-km-z]{16}):([A-Za-z0-9_-]+):[A-Za-z0-9_-]+$/;
export function isDesktopMemoryGrant(
  record: MemoryCredentialRecord,
  userId?: string,
) {
  const owner = GRANT_TOKEN.exec(record.access_token);
  const refresh = GRANT_TOKEN.exec(record.refresh_token ?? "");
  return (
    !!owner &&
    !!refresh &&
    (!userId || owner[1] === userId) &&
    record.resource === `${record.origin}/memory/mcp` &&
    record.token_endpoint === `${record.origin}/oauth/token` &&
    !!record.client_id &&
    !record.client_secret &&
    refresh[1] === owner[1] &&
    refresh[2] === owner[2]
  );
}

function isPrivateDir(dir: string): boolean {
  try {
    const st = lstatSync(dir);
    return (
      st.isDirectory() &&
      (!process.getuid ||
        (st.uid === process.getuid() && (st.mode & 0o777) === 0o700))
    );
  } catch {
    return false;
  }
}

/**
 * Reads the memory-scoped credential for `expectedOrigin` only if:
 * - `<home>/memory-credentials` is a private (0700) user-owned directory,
 * - the credential file is a regular (non-symlink) 0600 user-owned file,
 * - `origin` and `resource` match `expectedOrigin` and `<expectedOrigin>/memory/mcp`,
 * - `access_token` is non-empty and is NOT an `oa_machine_...` token.
 */
export function readSafeMemoryCredential(
  home: string,
  expectedOrigin: string,
  onWarn?: (msg: string) => void,
): MemoryCredentialRecord | undefined {
  const canonicalOrigin = memoryMcpUrl(expectedOrigin).origin;
  const expectedResource = memoryMcpUrl(canonicalOrigin).href;
  const dir = memoryCredentialsDir(home);
  if (!isPrivateDir(dir)) return undefined;
  const file = memoryCredentialPath(home, canonicalOrigin);
  let text: string;
  try {
    const fd = openSync(file, readFlags);
    try {
      const st = fstatSync(fd);
      if (!st.isFile() || (process.getuid && st.uid !== process.getuid())) {
        return undefined;
      }
      if (process.platform !== "win32" && (st.mode & 0o777) !== 0o600) {
        onWarn?.(
          `Refusing to use ${file}: memory credential files must have mode 0600.`,
        );
        return undefined;
      }
      text = readFileSync(fd, "utf8");
    } finally {
      closeSync(fd);
    }
  } catch {
    return undefined;
  }
  try {
    const parsed = JSON.parse(text) as Record<string, unknown>;
    if (
      typeof parsed.origin !== "string" ||
      typeof parsed.resource !== "string" ||
      typeof parsed.access_token !== "string" ||
      !parsed.access_token.trim()
    ) {
      return undefined;
    }
    if (originOf(parsed.origin) !== canonicalOrigin) {
      onWarn?.(
        `Refusing memory credential for ${parsed.origin} on mismatched origin ${canonicalOrigin}.`,
      );
      return undefined;
    }
    if (parsed.resource !== expectedResource) {
      onWarn?.(
        `Refusing memory credential for resource ${parsed.resource}; expected ${expectedResource}.`,
      );
      return undefined;
    }
    if (isAnyMachineToken(parsed.access_token)) {
      onWarn?.(
        `Refusing main /mcp machine token stored in ${file}; /memory/mcp requires a memory-scoped OAuth token or PAT.`,
      );
      return undefined;
    }
    return {
      origin: canonicalOrigin,
      resource: expectedResource,
      access_token: parsed.access_token.trim(),
      ...(typeof parsed.refresh_token === "string" && parsed.refresh_token
        ? { refresh_token: parsed.refresh_token }
        : {}),
      ...(typeof parsed.token_endpoint === "string" && parsed.token_endpoint
        ? { token_endpoint: parsed.token_endpoint }
        : {}),
      ...(typeof parsed.client_id === "string" && parsed.client_id
        ? { client_id: parsed.client_id }
        : {}),
      ...(typeof parsed.client_secret === "string" && parsed.client_secret
        ? { client_secret: parsed.client_secret }
        : {}),
      ...(typeof parsed.expires_at === "number" &&
      Number.isFinite(parsed.expires_at)
        ? { expires_at: parsed.expires_at }
        : {}),
    };
  } catch {
    return undefined;
  }
}

/** Lists canonical origins that have a valid, private memory credential stored in `home`. */
export function storedMemoryCredentialOrigins(home: string): string[] {
  const dir = memoryCredentialsDir(home);
  if (!isPrivateDir(dir)) return [];
  let files: string[];
  try {
    files = readdirSync(dir).sort();
  } catch {
    return [];
  }
  const origins: string[] = [];
  for (const file of files) {
    if (!/^[0-9a-f]{32}\.json$/.test(file)) continue;
    try {
      const fd = openSync(join(dir, file), readFlags);
      let raw: string;
      try {
        const st = fstatSync(fd);
        if (
          !st.isFile() ||
          (process.getuid && st.uid !== process.getuid()) ||
          (process.platform !== "win32" && (st.mode & 0o777) !== 0o600)
        ) {
          continue;
        }
        raw = readFileSync(fd, "utf8");
      } finally {
        closeSync(fd);
      }
      const rec = JSON.parse(raw) as Record<string, unknown>;
      if (
        typeof rec.origin === "string" &&
        typeof rec.access_token === "string" &&
        !isAnyMachineToken(rec.access_token)
      ) {
        const canonical = memoryMcpUrl(rec.origin).origin;
        if (
          memoryCredentialPath(home, canonical) === join(dir, file) &&
          rec.resource === memoryMcpUrl(canonical).href &&
          !origins.includes(canonical)
        ) {
          origins.push(canonical);
        }
      }
    } catch {}
  }
  return origins;
}

/**
 * Atomically persists a memory-scoped credential with strict 0700/0600
 * permissions. Refuses any `oa_machine_...` token or mismatched resource.
 */
export function writeSafeMemoryCredential(
  home: string,
  record: MemoryCredentialRecord,
): string {
  const canonicalOrigin = memoryMcpUrl(record.origin).origin;
  const expectedResource = memoryMcpUrl(canonicalOrigin).href;
  if (record.resource !== expectedResource) {
    throw new Error(
      `Memory credential resource must be ${expectedResource}, got ${record.resource}`,
    );
  }
  if (!record.access_token.trim() || isAnyMachineToken(record.access_token)) {
    throw new Error(
      "Refusing to store a main /mcp machine token or empty token as a /memory/mcp credential.",
    );
  }
  if (record.token_endpoint) {
    assertSafeEndpointUrl(record.token_endpoint, "token_endpoint");
  }
  const dir = memoryCredentialsDir(home);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (!isPrivateDir(dir))
    throw new Error("Memory credentials require a private directory.");
  const target = memoryCredentialPath(home, canonicalOrigin);
  const tmp = `${target}.tmp.${process.pid}.${randomBytes(8).toString("hex")}`;
  const payload: MemoryCredentialRecord = {
    origin: canonicalOrigin,
    resource: expectedResource,
    access_token: record.access_token.trim(),
    ...(record.refresh_token ? { refresh_token: record.refresh_token } : {}),
    ...(record.token_endpoint ? { token_endpoint: record.token_endpoint } : {}),
    ...(record.client_id ? { client_id: record.client_id } : {}),
    ...(record.client_secret ? { client_secret: record.client_secret } : {}),
    ...(record.expires_at !== undefined
      ? { expires_at: record.expires_at }
      : {}),
  };
  const fd = openSync(
    tmp,
    constants.O_CREAT |
      constants.O_EXCL |
      constants.O_WRONLY |
      (constants.O_NOFOLLOW ?? 0),
    0o600,
  );
  try {
    try {
      writeFileSync(fd, `${JSON.stringify(payload, null, 2)}\n`);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    renameSync(tmp, target);
  } catch (e) {
    try {
      unlinkSync(tmp);
    } catch {}
    throw e;
  }
  return target;
}

/**
 * Discovers RFC 9728 protected-resource metadata for `/memory/mcp` and RFC 8414
 * authorization-server metadata, enforcing `redirect: "manual"` and exact
 * resource binding.
 */
export async function discoverMemoryOAuth(
  instance: string,
  fetchFn: typeof fetch = fetch,
  timeoutMs = 5000,
): Promise<MemoryOAuthMetadata> {
  const resourceUrl = memoryMcpUrl(instance);
  const prmUrl = new URL(
    "/.well-known/oauth-protected-resource/memory/mcp",
    resourceUrl.origin,
  );
  const prmRes = await fetchFn(prmUrl, {
    method: "GET",
    headers: { accept: "application/json" },
    redirect: "manual",
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!prmRes.ok) {
    throw new Error(
      `Shared memory OAuth metadata unavailable (HTTP ${prmRes.status}) for ${resourceUrl.origin}.`,
    );
  }
  const prm = (await prmRes.json()) as {
    resource?: unknown;
    authorization_servers?: unknown;
  };
  if (prm.resource !== resourceUrl.href) {
    throw new Error(
      `Protected-resource metadata mismatch: expected ${resourceUrl.href}.`,
    );
  }
  const asList = Array.isArray(prm.authorization_servers)
    ? prm.authorization_servers.filter(
        (x): x is string => typeof x === "string",
      )
    : [];
  const authServerUrl = assertSafeEndpointUrl(
    asList[0] ?? resourceUrl.origin,
    "authorization_server",
  );
  const asMetaUrl = new URL(
    "/.well-known/oauth-authorization-server",
    authServerUrl.origin,
  );
  const asRes = await fetchFn(asMetaUrl, {
    method: "GET",
    headers: { accept: "application/json" },
    redirect: "manual",
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!asRes.ok) {
    throw new Error(
      `OAuth authorization-server metadata unavailable (HTTP ${asRes.status}).`,
    );
  }
  const asMeta = (await asRes.json()) as {
    authorization_endpoint?: unknown;
    token_endpoint?: unknown;
    registration_endpoint?: unknown;
  };
  const authorizationEndpoint = assertSafeEndpointUrl(
    asMeta.authorization_endpoint,
    "authorization_endpoint",
  ).href;
  const tokenEndpoint = assertSafeEndpointUrl(
    asMeta.token_endpoint,
    "token_endpoint",
  ).href;
  const registrationEndpoint = asMeta.registration_endpoint
    ? assertSafeEndpointUrl(
        asMeta.registration_endpoint,
        "registration_endpoint",
      ).href
    : undefined;
  return {
    origin: resourceUrl.origin,
    resource: resourceUrl.href,
    authorizationServer: authServerUrl.origin,
    authorizationEndpoint,
    tokenEndpoint,
    ...(registrationEndpoint ? { registrationEndpoint } : {}),
  };
}

/** Generates a PKCE S256 verifier/challenge pair (RFC 7636). */
export function createPkcePair(): { verifier: string; challenge: string } {
  const verifier = randomBytes(32).toString("base64url");
  const challenge = createHash("sha256").update(verifier).digest("base64url");
  return { verifier, challenge };
}

/** Builds an RFC 8707 resource-bound OAuth 2.1 authorization URL for `/memory/mcp`. */
export function buildMemoryAuthorizeUrl(args: {
  metadata: Pick<MemoryOAuthMetadata, "authorizationEndpoint" | "resource">;
  clientId: string;
  redirectUri: string;
  codeChallenge: string;
  state: string;
  scope?: string;
}): URL {
  const url = assertSafeEndpointUrl(
    args.metadata.authorizationEndpoint,
    "authorization_endpoint",
  );
  url.searchParams.set("response_type", "code");
  url.searchParams.set("client_id", args.clientId);
  url.searchParams.set("redirect_uri", args.redirectUri);
  url.searchParams.set("resource", args.metadata.resource);
  url.searchParams.set("code_challenge", args.codeChallenge);
  url.searchParams.set("code_challenge_method", "S256");
  url.searchParams.set("state", args.state);
  if (args.scope) url.searchParams.set("scope", args.scope);
  return url;
}

/**
 * Exchanges an OAuth 2.1 authorization code for a `/memory/mcp`-scoped token
 * and persists it safely to `<home>/memory-credentials/`.
 */
export async function exchangeMemoryOAuthCode(args: {
  home: string;
  metadata: Pick<MemoryOAuthMetadata, "origin" | "resource" | "tokenEndpoint">;
  clientId: string;
  clientSecret?: string;
  code: string;
  redirectUri: string;
  codeVerifier: string;
  beforeSave?: (record: MemoryCredentialRecord) => void;
  fetch?: typeof fetch;
  now?: () => number;
}): Promise<MemoryCredentialRecord> {
  const fetchFn = args.fetch ?? fetch;
  const now = args.now ?? Date.now;
  const tokenUrl = assertSafeEndpointUrl(
    args.metadata.tokenEndpoint,
    "token_endpoint",
  );
  const body = new URLSearchParams({
    grant_type: "authorization_code",
    code: args.code,
    redirect_uri: args.redirectUri,
    client_id: args.clientId,
    code_verifier: args.codeVerifier,
    resource: args.metadata.resource,
  });
  if (args.clientSecret) body.set("client_secret", args.clientSecret);
  const res = await fetchFn(tokenUrl, {
    method: "POST",
    headers: {
      "content-type": "application/x-www-form-urlencoded",
      accept: "application/json",
    },
    body: body.toString(),
    redirect: "manual",
    signal: AbortSignal.timeout(10_000),
  });
  if (!res.ok) {
    throw new Error(
      `Memory OAuth token exchange failed with HTTP ${res.status}.`,
    );
  }
  const data = (await res.json()) as {
    access_token?: unknown;
    refresh_token?: unknown;
    expires_in?: unknown;
  };
  if (
    typeof data.access_token !== "string" ||
    !data.access_token.trim() ||
    isAnyMachineToken(data.access_token)
  ) {
    throw new Error(
      "OAuth token endpoint did not return a valid memory-scoped access token.",
    );
  }
  const record: MemoryCredentialRecord = {
    origin: args.metadata.origin,
    resource: args.metadata.resource,
    access_token: data.access_token.trim(),
    ...(typeof data.refresh_token === "string" && data.refresh_token
      ? { refresh_token: data.refresh_token }
      : {}),
    token_endpoint: tokenUrl.href,
    client_id: args.clientId,
    ...(args.clientSecret ? { client_secret: args.clientSecret } : {}),
    ...(typeof data.expires_in === "number" &&
    Number.isFinite(data.expires_in) &&
    data.expires_in > 0
      ? { expires_at: now() + Math.floor(data.expires_in * 1000) }
      : {}),
  };
  args.beforeSave?.(record);
  writeSafeMemoryCredential(args.home, record);
  return record;
}

type RefreshArgs = {
  home: string;
  origin: string;
  failedToken: string | undefined;
  desktop?: boolean;
  fetch?: typeof fetch;
  now?: () => number;
};

/** Direct callers share the proxy's lock and never use ambient credentials. */
export function refreshMemoryOAuthToken(
  args: RefreshArgs,
): Promise<string | undefined> {
  const { home, origin, desktop, fetch, now } = args;
  return createMemoryTokenStore({
    home,
    origin,
    desktop,
    fetch,
    now,
    env: {},
  }).refresh(args.failedToken);
}

// Do not send a transient failure down the interactive sign-in path.
const needsConsent = Symbol("needsConsent");
// Undefined tells the MCP proxy to report revocation. A failed refresh
// must instead leave the credential in place for the next request.
const refreshUnavailable = () =>
  new Error(
    "Memory OAuth refresh is temporarily unavailable. Retry the request.",
  );

/** Called under the per-origin lock. Only missing or rejected grants need consent. */
async function refreshLocked(
  args: RefreshArgs,
): Promise<string | typeof needsConsent | undefined> {
  const fetchFn = args.fetch ?? fetch;
  const now = args.now ?? Date.now;
  const canonicalOrigin = memoryMcpUrl(args.origin).origin;
  const expectedResource = memoryMcpUrl(canonicalOrigin).href;
  if (args.desktop && !isPrivateDir(args.home)) return undefined;
  const read = () => {
    const record = readSafeMemoryCredential(args.home, canonicalOrigin);
    return record && (!args.desktop || isDesktopMemoryGrant(record))
      ? record
      : undefined;
  };
  const current = read();
  if (!current) return needsConsent;
  if (current.access_token !== args.failedToken) {
    return current.access_token;
  }
  if (!current.refresh_token || !current.client_id) {
    return needsConsent;
  }
  let tokenEndpoint = current.token_endpoint;
  if (!tokenEndpoint) {
    const meta = await discoverMemoryOAuth(canonicalOrigin, fetchFn).catch(
      () => undefined,
    );
    tokenEndpoint = meta?.tokenEndpoint;
  }
  if (!tokenEndpoint) throw refreshUnavailable();
  const tokenUrl = assertSafeEndpointUrl(tokenEndpoint, "token_endpoint");
  const body = new URLSearchParams({
    grant_type: "refresh_token",
    refresh_token: current.refresh_token,
    client_id: current.client_id,
    resource: expectedResource,
  });
  if (current.client_secret) body.set("client_secret", current.client_secret);
  let res: Response;
  try {
    res = await fetchFn(tokenUrl, {
      method: "POST",
      headers: {
        "content-type": "application/x-www-form-urlencoded",
        accept: "application/json",
      },
      body: body.toString(),
      redirect: "manual",
      signal: AbortSignal.timeout(10_000),
    });
  } catch (e) {
    const latest = read();
    if (!isDeepStrictEqual(latest, current)) return latest?.access_token;
    throw e;
  }
  const data = (await res.json().catch(() => null)) as {
    error?: unknown;
    access_token?: unknown;
    refresh_token?: unknown;
    expires_in?: unknown;
  } | null;
  // A sign-out, new sign-in, or another version of the proxy may have
  // replaced the file during the network request. Never write over it.
  const latest = read();
  if (!isDeepStrictEqual(latest, current)) return latest?.access_token;
  if (!res.ok) {
    if (
      (res.status === 400 || res.status === 401) &&
      (data?.error === "invalid_grant" || data?.error === "invalid_client")
    ) {
      if (args.desktop)
        unlinkSync(memoryCredentialPath(args.home, canonicalOrigin));
      return needsConsent;
    }
    throw refreshUnavailable();
  }
  if (
    !data ||
    typeof data.access_token !== "string" ||
    !SAFE_BEARER_TOKEN.test(data.access_token) ||
    isAnyMachineToken(data.access_token) ||
    (data.refresh_token !== undefined &&
      (typeof data.refresh_token !== "string" ||
        !SAFE_BEARER_TOKEN.test(data.refresh_token) ||
        isAnyMachineToken(data.refresh_token)))
  ) {
    throw refreshUnavailable();
  }
  const updated: MemoryCredentialRecord = {
    ...current,
    access_token: data.access_token.trim(),
    token_endpoint: tokenUrl.href,
    ...(typeof data.refresh_token === "string" && data.refresh_token
      ? { refresh_token: data.refresh_token }
      : {}),
    ...(typeof data.expires_in === "number" &&
    Number.isFinite(data.expires_in) &&
    data.expires_in > 0
      ? { expires_at: now() + Math.floor(data.expires_in * 1000) }
      : {}),
  };
  if (
    args.desktop &&
    (!isDesktopMemoryGrant(updated, current.access_token.split(":")[0]) ||
      updated.access_token.split(":")[1] !== current.access_token.split(":")[1])
  )
    throw refreshUnavailable();
  writeSafeMemoryCredential(args.home, updated);
  return updated.access_token;
}

function readPrivateTokenFile(
  file: string,
  onWarn?: (msg: string) => void,
): string | undefined {
  try {
    const fd = openSync(file, readFlags);
    try {
      const st = fstatSync(fd);
      if (
        !st.isFile() ||
        (process.getuid && st.uid !== process.getuid()) ||
        (process.platform !== "win32" && (st.mode & 0o777) !== 0o600)
      ) {
        return undefined;
      }
      const raw = readFileSync(fd, "utf8").trim();
      if (!isValidRawMemoryToken(raw)) {
        if (raw) {
          onWarn?.(
            `Refusing ${file}: tokenFile must contain a raw memory-scoped OAuth token or PAT (not JSON or an enrolled machine credential).`,
          );
        }
        return undefined;
      }
      return raw;
    } finally {
      closeSync(fd);
    }
  } catch {
    return undefined;
  }
}

export type InteractiveMemoryAuthOpts = {
  home: string;
  origin: string;
  /** Host app or CLI name shown during OAuth consent (never generic "Open Artifacts Memory"). */
  clientName?: string;
  beforeSave?: (record: MemoryCredentialRecord) => void;
  /** Desktop has no terminal fallback and cancels pending consent on sign-out. */
  browserSignal?: AbortSignal;
  fetch?: typeof fetch;
  /** Opens the authorization URL in a browser; defaults to platform open/xdg-open/start. */
  openBrowser?: (url: string) => Promise<boolean> | boolean;
  /** Called with the authorization URL (defaults to printing a stderr notice). */
  onAuthUrl?: (url: string) => void;
  /** Maximum time to wait for browser OAuth callback (ms, default 120s). */
  timeoutMs?: number;
  now?: () => number;
};

function defaultOpenBrowser(url: string): Promise<boolean> {
  return new Promise((resolve) => {
    try {
      const cmd =
        process.platform === "darwin"
          ? "open"
          : process.platform === "win32"
            ? "cmd"
            : "xdg-open";
      const args =
        process.platform === "win32" ? ["/c", "start", "", url] : [url];
      const child = spawn(cmd, args, {
        detached: true,
        stdio: "ignore",
      });
      child.once("error", () => resolve(false));
      child.unref();
      resolve(true);
    } catch {
      resolve(false);
    }
  });
}

export function resolveMemoryClientName(explicit?: string): string {
  const candidate = (
    explicit ??
    process.env.OA_MEMORY_CLIENT_NAME ??
    ""
  ).trim();
  if (candidate) return candidate.slice(0, 64);
  try {
    const shortHost = hostname()
      .split(".")[0]
      ?.replace(/[^A-Za-z0-9 _.-]/g, "")
      .trim();
    if (shortHost) return `Open Artifacts CLI (${shortHost})`.slice(0, 64);
  } catch {}
  return "Open Artifacts CLI";
}

/**
 * Runs the interactive OAuth 2.1 PKCE + dynamic public-client registration flow
 * for `<origin>/memory/mcp` over an ephemeral loopback (`127.0.0.1`) callback
 * server and persists the resulting credential mode 0600 to
 * `<home>/memory-credentials/`. Never reads or falls back to `machine.json`.
 */
export async function authenticateMemoryOAuth(
  opts: InteractiveMemoryAuthOpts,
): Promise<MemoryCredentialRecord> {
  const fetchFn = opts.fetch ?? fetch;
  const now = opts.now ?? Date.now;
  const canonicalOrigin = memoryMcpUrl(opts.origin).origin;
  const clientName = resolveMemoryClientName(opts.clientName);
  const metadata = await discoverMemoryOAuth(canonicalOrigin, fetchFn);
  if (!metadata.registrationEndpoint) {
    throw new Error(
      `OAuth server for ${canonicalOrigin}/memory/mcp does not advertise a dynamic client registration endpoint.`,
    );
  }
  const regUrl = assertSafeEndpointUrl(
    metadata.registrationEndpoint,
    "registration_endpoint",
  );
  const pkce = createPkcePair();
  const state = randomBytes(16).toString("base64url");

  let resolveCb: ((res: { code: string } | { error: string }) => void) | null =
    null;
  const cbPromise = new Promise<{ code: string } | { error: string }>(
    (resolve) => {
      resolveCb = resolve;
    },
  );
  let settled = false;
  const server = createServer((req, res) => {
    let reqUrl: URL;
    try {
      reqUrl = new URL(req.url ?? "/", "http://127.0.0.1");
    } catch {
      res.writeHead(400, { "content-type": "text/plain; charset=utf-8" });
      res.end("Bad request");
      return;
    }
    if (reqUrl.pathname !== "/callback") {
      res.writeHead(404, { "content-type": "text/plain; charset=utf-8" });
      res.end("Not found");
      return;
    }
    if (req.method !== "GET") {
      res.writeHead(405, { "content-type": "text/plain; charset=utf-8" });
      res.end("Method not allowed");
      return;
    }
    if (settled) {
      res.writeHead(400, { "content-type": "text/plain; charset=utf-8" });
      res.end("Memory authorization already completed.");
      return;
    }
    if (reqUrl.searchParams.get("state") !== state) {
      res.writeHead(400, { "content-type": "text/plain; charset=utf-8" });
      res.end("Invalid OAuth state.");
      return;
    }
    const err = reqUrl.searchParams.get("error");
    if (err) {
      const desc = reqUrl.searchParams.get("error_description") ?? err;
      settled = true;
      res.writeHead(400, { "content-type": "text/plain; charset=utf-8" });
      res.end(
        `Open Artifacts Memory authorization failed (${desc}). You can close this tab.`,
      );
      resolveCb?.({ error: desc });
      return;
    }
    const code = reqUrl.searchParams.get("code");
    if (!code) {
      res.writeHead(400, { "content-type": "text/plain; charset=utf-8" });
      res.end("Missing authorization code.");
      return;
    }
    settled = true;
    res.writeHead(200, { "content-type": "text/plain; charset=utf-8" });
    res.end("Open Artifacts Memory connected. You can close this tab.");
    resolveCb?.({ code });
  });

  const timeoutMs = opts.timeoutMs ?? 120_000;
  const abort = () => resolveCb?.({ error: "cancelled" });
  opts.browserSignal?.addEventListener("abort", abort, { once: true });
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", () => resolve());
    });
    const { port } = server.address() as AddressInfo;
    const redirectUri = `http://127.0.0.1:${port}/callback`;

    const regRes = await fetchFn(regUrl, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json",
      },
      body: JSON.stringify({
        client_name: clientName,
        redirect_uris: [redirectUri],
        grant_types: ["authorization_code", "refresh_token"],
        response_types: ["code"],
        token_endpoint_auth_method: "none",
      }),
      redirect: "manual",
      signal: AbortSignal.timeout(10_000),
    });
    if (!regRes.ok) {
      throw new Error(
        `Memory OAuth client registration failed with HTTP ${regRes.status}.`,
      );
    }
    const reg = (await regRes.json()) as {
      client_id?: unknown;
      client_secret?: unknown;
    };
    if (typeof reg.client_id !== "string" || !reg.client_id.trim()) {
      throw new Error(
        "Memory OAuth client registration did not return a client_id.",
      );
    }
    const clientId = reg.client_id.trim();
    const clientSecret =
      typeof reg.client_secret === "string" && reg.client_secret.trim()
        ? reg.client_secret.trim()
        : undefined;

    const authUrl = buildMemoryAuthorizeUrl({
      metadata,
      clientId,
      redirectUri,
      codeChallenge: pkce.challenge,
      state,
    });
    const onAuthUrl =
      opts.onAuthUrl ??
      ((u: string) => {
        process.stderr.write(
          `Authorize Open Artifacts Memory in your browser:\n  ${u}\n`,
        );
      });
    onAuthUrl(authUrl.href);
    const opener = opts.openBrowser ?? defaultOpenBrowser;
    opts.browserSignal?.throwIfAborted();
    const opened = await Promise.resolve(opener(authUrl.href)).catch(
      () => false,
    );
    if (opts.browserSignal && !opened)
      throw new MemoryAuthRequiredError("Could not open Memory consent.");

    const outcome = await new Promise<{ code: string } | { error: string }>(
      (resolve) => {
        timer = setTimeout(
          () => resolve({ error: "timed out waiting for OAuth callback" }),
          timeoutMs,
        );
        timer.unref();
        void cbPromise.then((res) => {
          if (timer) clearTimeout(timer);
          resolve(res);
        });
      },
    );
    if ("error" in outcome) {
      throw new MemoryAuthRequiredError(
        `Memory OAuth authorization did not complete: ${outcome.error}`,
      );
    }
    return await exchangeMemoryOAuthCode({
      home: opts.home,
      metadata,
      clientId,
      clientSecret,
      code: outcome.code,
      redirectUri,
      codeVerifier: pkce.verifier,
      beforeSave: opts.beforeSave,
      fetch: fetchFn,
      now,
    });
  } finally {
    opts.browserSignal?.removeEventListener("abort", abort);
    if (timer) clearTimeout(timer);
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

export type MemoryTokenStoreOpts = {
  home: string;
  origin: string;
  desktop?: boolean;
  /** Optional explicit private 0600 file holding a memory PAT or OAuth access token. */
  tokenFile?: string;
  /**
   * Environment map: reads `OA_MEMORY_TOKEN` ONLY when `OA_MEMORY_ORIGIN` is
   * explicitly set and resolves to the exact target `origin`, so a
   * multi-instance client can never leak one instance's token to another.
   */
  env?: Record<string, string | undefined>;
  fetch?: typeof fetch;
  now?: () => number;
  wait?: (ms: number) => Promise<void>;
  onWarn?: (msg: string) => void;
  /**
   * When enabled (`true` or options object), missing or unrefreshable memory
   * credentials start the interactive `/memory/mcp` OAuth 2.1 flow inside the
   * single-flight cross-process lock instead of exiting without auth.
   */
  interactiveAuth?:
    | boolean
    | Omit<InteractiveMemoryAuthOpts, "home" | "origin" | "fetch" | "now">;
};

/**
 * Builds the `SingleFlightTokenStore` for `oa-bus mcp-memory`:
 * - Reads ONLY memory-scoped credentials (never `machine.json` or `instances/*.json`),
 * - Binds `OA_MEMORY_TOKEN` strictly to an explicit matching `OA_MEMORY_ORIGIN`,
 * - Unconditionally refuses any `oa_machine_...` token (even whitespace-prefixed),
 * - Refreshes OAuth 2.1 tokens single-flight across processes on 401 via
 *   `memory-auth-<originHash>.lock`, and optionally runs interactive `/memory/mcp`
 *   OAuth 2.1 authorization on first use when `interactiveAuth` is enabled.
 */
export function createMemoryTokenStore(
  opts: MemoryTokenStoreOpts,
): SingleFlightTokenStore {
  const canonicalOrigin = memoryMcpUrl(opts.origin).origin;
  const envMap = opts.env ?? process.env;
  const readToken = (): string | undefined => {
    if (opts.desktop && !isPrivateDir(opts.home)) return undefined;
    const cred = readSafeMemoryCredential(
      opts.home,
      canonicalOrigin,
      opts.onWarn,
    );
    if (opts.desktop)
      return cred && isDesktopMemoryGrant(cred) ? cred.access_token : undefined;
    if (cred) return cred.access_token;
    if (opts.tokenFile) {
      const fromFile = readPrivateTokenFile(opts.tokenFile, opts.onWarn);
      if (fromFile) return fromFile;
    }
    const envTok = envMap.OA_MEMORY_TOKEN?.trim();
    if (envTok) {
      const envOriginRaw = envMap.OA_MEMORY_ORIGIN?.trim();
      if (!envOriginRaw) {
        opts.onWarn?.(
          `Ignoring OA_MEMORY_TOKEN for ${canonicalOrigin}: set OA_MEMORY_ORIGIN=${canonicalOrigin} to bind the token to a single instance.`,
        );
        return undefined;
      }
      let envOrigin: string;
      try {
        envOrigin = memoryMcpUrl(envOriginRaw).origin;
      } catch {
        opts.onWarn?.(
          `Ignoring OA_MEMORY_TOKEN: invalid OA_MEMORY_ORIGIN "${envOriginRaw}".`,
        );
        return undefined;
      }
      if (envOrigin !== canonicalOrigin) {
        opts.onWarn?.(
          `Ignoring OA_MEMORY_TOKEN bound to ${envOrigin} while targeting ${canonicalOrigin}.`,
        );
        return undefined;
      }
      if (!isValidRawMemoryToken(envTok)) {
        opts.onWarn?.(
          "Refusing OA_MEMORY_TOKEN containing a machine token or invalid credential format; /memory/mcp requires a memory-scoped OAuth token or PAT.",
        );
        return undefined;
      }
      return envTok;
    }
    return undefined;
  };
  return new SingleFlightTokenStore({
    getToken: readToken,
    refreshToken: async (failedToken) => {
      const refreshed = await refreshLocked({
        home: opts.home,
        origin: canonicalOrigin,
        failedToken,
        desktop: opts.desktop,
        fetch: opts.fetch,
        now: opts.now,
      });
      if (refreshed !== needsConsent) return refreshed;
      if (opts.desktop || !opts.interactiveAuth) return undefined;
      // Another process may have completed interactive auth while we waited
      // on the cross-process lock: re-read before opening a browser.
      const latest = readSafeMemoryCredential(opts.home, canonicalOrigin);
      if (latest && latest.access_token !== failedToken) {
        return latest.access_token;
      }
      const interactiveOpts =
        typeof opts.interactiveAuth === "object" ? opts.interactiveAuth : {};
      const record = await authenticateMemoryOAuth({
        ...interactiveOpts,
        home: opts.home,
        origin: canonicalOrigin,
        fetch: opts.fetch,
        now: opts.now,
      });
      return record.access_token;
    },
    lockPath: memoryAuthLock(opts.home, canonicalOrigin),
    now: opts.now,
    wait: opts.wait,
  });
}
