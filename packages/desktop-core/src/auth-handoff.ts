import {
  createHash,
  randomBytes as nodeRandomBytes,
  timingSafeEqual,
} from "node:crypto";
import { DEEP_LINK_SCHEME, normalizeInstanceOrigin } from "./origins.ts";

export const DEFAULT_AUTH_TTL_MS = 5 * 60 * 1000;
const CALLBACK_PATH = "/auth/callback";
const AUTHORIZE_PATH = "/auth/desktop/authorize";
const MIN_LOOPBACK_PORT = 1024;
const MAX_LOOPBACK_PORT = 65535;
const VERIFIER_BYTES = 32;
const STATE_BYTES = 24;
const SAFE_CODE_RE = /^[A-Za-z0-9._~-]{1,512}$/;
const SAFE_ERROR_RE = /^[a-z_]{1,64}$/;
// biome-ignore lint/suspicious/noControlCharactersInRegex: rejects control characters in callback URLs
const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/;

/** Value-based single-use state registry (bounded FIFO) so clones and bad-code callbacks cannot replay. */
const MAX_CONSUMED_STATES = 10_000;
const consumedStates = new Set<string>();

function markStateConsumed(state: string): void {
  if (consumedStates.has(state)) return;
  if (consumedStates.size >= MAX_CONSUMED_STATES) {
    const oldest = consumedStates.values().next().value;
    if (oldest !== undefined) consumedStates.delete(oldest);
  }
  consumedStates.add(state);
}

export interface CreateAuthHandoffOptions {
  instanceOrigin: string;
  redirectUri: string;
  allowDevHttp?: boolean;
  now?: () => number;
  randomBytes?: (size: number) => Uint8Array;
  ttlMs?: number;
}

export interface AuthHandoff {
  readonly instanceOrigin: string;
  readonly redirectUri: string;
  readonly authorizeUrl: string;
  readonly codeVerifier: string;
  readonly codeChallenge: string;
  readonly state: string;
  readonly expiresAt: number;
}

export type AuthCallbackResult =
  | { ok: true; code: string; codeVerifier: string }
  | {
      ok: false;
      reason:
        | "invalid_callback"
        | "expired"
        | "replayed"
        | "state_mismatch"
        | "invalid_code";
    }
  | { ok: false; reason: "denied"; error: string };

function validateRedirectUri(raw: string): URL {
  if (!raw || CONTROL_CHAR_RE.test(raw)) {
    throw new Error("Invalid redirectUri");
  }
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new Error("Invalid redirectUri URL");
  }
  if (url.username || url.password || url.search || url.hash) {
    throw new Error("redirectUri must not include credentials, query, or hash");
  }

  if (url.protocol === DEEP_LINK_SCHEME) {
    if (url.hostname !== "auth" || url.pathname !== "/callback" || url.port) {
      throw new Error(
        `Custom-scheme redirectUri must be ${DEEP_LINK_SCHEME}//auth/callback`,
      );
    }
    return url;
  }

  if (url.protocol === "http:") {
    if (url.hostname !== "127.0.0.1") {
      throw new Error("HTTP redirectUri must use 127.0.0.1 loopback");
    }
    const port = Number(url.port);
    if (
      !Number.isInteger(port) ||
      port < MIN_LOOPBACK_PORT ||
      port > MAX_LOOPBACK_PORT
    ) {
      throw new Error("Loopback redirectUri must specify an ephemeral port");
    }
    if (url.pathname !== CALLBACK_PATH) {
      throw new Error(`Loopback redirectUri path must be ${CALLBACK_PATH}`);
    }
    return url;
  }

  throw new Error(`Disallowed redirectUri scheme: ${url.protocol}`);
}

function sameCallbackEndpoint(expected: URL, actual: URL): boolean {
  return (
    actual.protocol === expected.protocol &&
    actual.hostname === expected.hostname &&
    actual.port === expected.port &&
    actual.pathname === expected.pathname
  );
}

function constantTimeEquals(a: string, b: string): boolean {
  const bufA = Buffer.from(a, "utf8");
  const bufB = Buffer.from(b, "utf8");
  if (bufA.length !== bufB.length) return false;
  return timingSafeEqual(bufA, bufB);
}

function drawExactBytes(
  rng: (size: number) => Uint8Array,
  size: number,
): Buffer {
  const bytes = rng(size);
  if (!(bytes instanceof Uint8Array) || bytes.byteLength !== size) {
    throw new Error(`RNG must return exactly ${size} bytes`);
  }
  return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
}

/**
 * Creates a single-use system-browser OAuth/PKCE (S256) handoff for Desktop sign-in.
 */
export function createAuthHandoff(opts: CreateAuthHandoffOptions): AuthHandoff {
  const instanceOrigin = normalizeInstanceOrigin(opts.instanceOrigin, {
    allowDevHttp: opts.allowDevHttp,
  });
  const redirectUrl = validateRedirectUri(opts.redirectUri);
  const now = opts.now ?? Date.now;
  const rng = opts.randomBytes ?? ((n: number) => nodeRandomBytes(n));
  const ttlMs = opts.ttlMs ?? DEFAULT_AUTH_TTL_MS;
  if (!Number.isFinite(ttlMs) || ttlMs <= 0) {
    throw new Error("ttlMs must be a positive finite number");
  }

  const codeVerifier = drawExactBytes(rng, VERIFIER_BYTES).toString(
    "base64url",
  );
  const codeChallenge = createHash("sha256")
    .update(codeVerifier)
    .digest("base64url");
  const state = drawExactBytes(rng, STATE_BYTES).toString("base64url");

  const authorize = new URL(AUTHORIZE_PATH, instanceOrigin);
  authorize.searchParams.set("response_type", "code");
  authorize.searchParams.set("code_challenge", codeChallenge);
  authorize.searchParams.set("code_challenge_method", "S256");
  authorize.searchParams.set("state", state);
  authorize.searchParams.set("redirect_uri", redirectUrl.href);

  return Object.freeze({
    instanceOrigin,
    redirectUri: redirectUrl.href,
    authorizeUrl: authorize.href,
    codeVerifier,
    codeChallenge,
    state,
    expiresAt: now() + ttlMs,
  });
}

/**
 * Validates and consumes a system-browser OAuth callback URL once.
 */
export function completeAuthCallback(
  handoff: AuthHandoff,
  callbackUrl: string,
  now: () => number = Date.now,
): AuthCallbackResult {
  if (consumedStates.has(handoff.state)) {
    return { ok: false, reason: "replayed" };
  }
  if (now() > handoff.expiresAt) {
    return { ok: false, reason: "expired" };
  }
  if (!callbackUrl || CONTROL_CHAR_RE.test(callbackUrl)) {
    return { ok: false, reason: "invalid_callback" };
  }

  let parsed: URL;
  let expected: URL;
  try {
    parsed = new URL(callbackUrl);
    expected = new URL(handoff.redirectUri);
  } catch {
    return { ok: false, reason: "invalid_callback" };
  }

  if (
    parsed.username ||
    parsed.password ||
    !sameCallbackEndpoint(expected, parsed)
  ) {
    return { ok: false, reason: "invalid_callback" };
  }

  const state = parsed.searchParams.get("state") ?? "";
  if (!state || !constantTimeEquals(state, handoff.state)) {
    return { ok: false, reason: "state_mismatch" };
  }

  // Burn state immediately on match before inspecting error or code.
  markStateConsumed(handoff.state);

  const rawErr = parsed.searchParams.get("error");
  if (rawErr !== null) {
    const error = SAFE_ERROR_RE.test(rawErr) ? rawErr : "unknown_error";
    return { ok: false, reason: "denied", error };
  }

  const code = parsed.searchParams.get("code") ?? "";
  if (!SAFE_CODE_RE.test(code)) {
    return { ok: false, reason: "invalid_code" };
  }

  return { ok: true, code, codeVerifier: handoff.codeVerifier };
}
