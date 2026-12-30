import { createHash } from "node:crypto";
import {
  createServer,
  type IncomingMessage,
  type ServerResponse,
} from "node:http";
import type { AddressInfo } from "node:net";
import {
  type AuthCallbackResult,
  type AuthHandoff,
  completeAuthCallback,
  createAuthHandoff,
  DEFAULT_AUTH_TTL_MS,
  DESKTOP_FOCUS_DEEP_LINK,
  normalizeInstanceOrigin,
} from "@oa/desktop-core";
import type { createDesktopMemory } from "./desktop-memory.ts";
import { desktopOs } from "./onboarding-events.ts";

export type LoopbackOAuthOutcome =
  | AuthCallbackResult
  | { ok: false; reason: "cancelled" | "timeout" };

export interface StartLoopbackOAuthOptions {
  instanceOrigin: string;
  allowDevHttp?: boolean;
  ttlMs?: number;
  now?: () => number;
  signal?: AbortSignal;
  scheduleTimer?: (fn: () => void, ms: number) => unknown;
  clearTimer?: (handle: unknown) => void;
}

export interface LoopbackOAuthSession {
  readonly authorizeUrl: string;
  readonly redirectUri: string;
  readonly state: string;
  readonly handoff: AuthHandoff;
  waitForCallback(): Promise<LoopbackOAuthOutcome>;
  cancel(): Promise<void>;
}

const MAX_URL_LENGTH = 2048;
const MAX_CONCURRENT_CONNECTIONS = 10;
const CONNECTION_TIMEOUT_MS = 5_000;
// biome-ignore lint/suspicious/noControlCharactersInRegex: rejects control characters in callback request URL
const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/;

const REDIRECT_SCRIPT = `try{window.location.replace(${JSON.stringify(DESKTOP_FOCUS_DEEP_LINK)});}catch{}`;
const REDIRECT_SCRIPT_CSP_HASH = `'sha256-${createHash("sha256").update(REDIRECT_SCRIPT, "utf8").digest("base64")}'`;

const STATIC_PAGE_STYLE = `:root{color-scheme:light;--bg:#eef0f3;--surface:#fff;--border:#bec4cd;--border-strong:#848b95;--text:#15181c;--text-2:#454c56;--muted:#5f6670;--accent:#2350d0;--shadow:0 1px 0 rgba(20,24,30,.04),0 0 0 1px var(--border)}@media (prefers-color-scheme:dark){:root{color-scheme:dark;--bg:#131518;--surface:#1c1f23;--border:#3b414a;--border-strong:#676e78;--text:#e9ebee;--text-2:#b7bdc6;--muted:#9097a1;--accent:#7f9cff;--shadow:0 0 0 1px var(--border)}}*{box-sizing:border-box}html,body{margin:0}body{min-height:100vh;display:flex;flex-direction:column;align-items:center;justify-content:center;padding:24px 16px;background:var(--bg);color:var(--text);font:400 14px/1.5 ui-sans-serif,system-ui,-apple-system,"Segoe UI",sans-serif;-webkit-font-smoothing:antialiased}main{width:100%;max-width:420px;background:var(--surface);border-radius:8px;box-shadow:var(--shadow);padding:28px;text-align:center}h1{margin:0 0 8px;font-size:20px;line-height:1.25;font-weight:600;letter-spacing:-.02em}p{margin:0 0 20px;color:var(--text-2)}a.btn{display:inline-flex;align-items:center;justify-content:center;height:36px;padding:0 16px;border-radius:6px;border:1px solid var(--border);background:var(--surface);color:var(--text);font:inherit;font-size:14px;font-weight:500;line-height:1;text-decoration:none}a.btn:hover{border-color:var(--border-strong)}a.btn.primary{background:var(--text);border-color:var(--text);color:var(--surface)}a.btn:focus-visible{outline:2px solid var(--accent);outline-offset:2px}.foot{margin:16px 0 0;font-size:12px;color:var(--muted)}@media (max-width:480px){main{padding:20px}a.btn{width:100%}}`;

const BASE_STATIC_CSP =
  "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";
const SUCCESS_STATIC_CSP = `default-src 'none'; style-src 'unsafe-inline'; script-src ${REDIRECT_SCRIPT_CSP_HASH}; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`;

const STATIC_SUCCESS_HTML = `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex, nofollow">
<meta name="referrer" content="no-referrer">
<title>Open Artifacts Desktop</title>
<noscript><meta http-equiv="refresh" content="0;url=${DESKTOP_FOCUS_DEEP_LINK}"></noscript>
<style>${STATIC_PAGE_STYLE}</style>
</head>
<body>
<main>
<h1>Sign-in complete</h1>
<p>Returning you to Open Artifacts Desktop. If the app does not open, use the button below.</p>
<a class="btn primary" href="${DESKTOP_FOCUS_DEEP_LINK}">Open Open Artifacts</a>
<p class="foot">You can close this browser tab once the app is open.</p>
</main>
<script>${REDIRECT_SCRIPT}</script>
</body>
</html>`;

const STATIC_ERROR_HTML = `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex, nofollow">
<meta name="referrer" content="no-referrer">
<title>Open Artifacts Desktop</title>
<style>${STATIC_PAGE_STYLE}</style>
</head>
<body>
<main>
<h1>Sign-in could not be completed</h1>
<p>Return to Open Artifacts Desktop to try again.</p>
<a class="btn" href="${DESKTOP_FOCUS_DEEP_LINK}">Open Open Artifacts</a>
</main>
</body>
</html>`;

function sendStaticHtml(
  res: ServerResponse,
  statusCode: number,
  body: string,
  csp: string = BASE_STATIC_CSP,
): void {
  res.writeHead(statusCode, {
    "Content-Type": "text/html; charset=utf-8",
    "Cache-Control": "no-store, no-cache, must-revalidate",
    "Content-Security-Policy": csp,
    "X-Frame-Options": "DENY",
    "X-Content-Type-Options": "nosniff",
    "Referrer-Policy": "no-referrer",
    Connection: "close",
  });
  res.end(body);
}

function isLoopbackRemote(addr: string | undefined): boolean {
  return addr === "127.0.0.1" || addr === "::ffff:127.0.0.1";
}

/**
 * Starts a single-use ephemeral `127.0.0.1:0` loopback HTTP callback server paired with
 * an S256 PKCE `AuthHandoff`, shutting down immediately after completion, cancel, or timeout.
 */
export async function startLoopbackOAuthSession(
  opts: StartLoopbackOAuthOptions,
): Promise<LoopbackOAuthSession> {
  const ttlMs = opts.ttlMs ?? DEFAULT_AUTH_TTL_MS;
  const now = opts.now ?? Date.now;
  const schedule = opts.scheduleTimer ?? setTimeout;
  const clear =
    opts.clearTimer ??
    ((h: unknown) => clearTimeout(h as ReturnType<typeof setTimeout>));

  let boundPort = 0;
  let handoff: AuthHandoff | null = null;
  let settled = false;
  let settling = false;
  let timerHandle: unknown;
  let resolveOutcome!: (outcome: LoopbackOAuthOutcome) => void;
  const outcomePromise = new Promise<LoopbackOAuthOutcome>((resolve) => {
    resolveOutcome = resolve;
  });

  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    if (!isLoopbackRemote(req.socket.remoteAddress)) {
      res.writeHead(403, { "Cache-Control": "no-store" });
      res.end("Forbidden");
      return;
    }
    if (req.method !== "GET") {
      res.writeHead(405, { Allow: "GET", "Cache-Control": "no-store" });
      res.end("Method Not Allowed");
      return;
    }
    const rawReqUrl = req.url ?? "";
    if (rawReqUrl.length > MAX_URL_LENGTH) {
      res.writeHead(414, { "Cache-Control": "no-store" });
      res.end("URI Too Long");
      return;
    }
    if (!rawReqUrl || CONTROL_CHAR_RE.test(rawReqUrl)) {
      res.writeHead(400, { "Cache-Control": "no-store" });
      res.end("Bad Request");
      return;
    }

    // Construct URL strictly from bound 127.0.0.1:port so Host header spoofing is impossible.
    const fullUrl = `http://127.0.0.1:${boundPort}${rawReqUrl}`;
    let parsed: URL;
    try {
      parsed = new URL(fullUrl);
    } catch {
      res.writeHead(400, { "Cache-Control": "no-store" });
      res.end("Bad Request");
      return;
    }

    if (parsed.pathname !== "/auth/callback") {
      res.writeHead(404, { "Cache-Control": "no-store" });
      res.end("Not Found");
      return;
    }

    if (!handoff || settled || settling) {
      sendStaticHtml(res, 400, STATIC_ERROR_HTML);
      return;
    }

    const result = completeAuthCallback(handoff, fullUrl, now);
    if (!result.ok && result.reason === "state_mismatch") {
      // Reject forged/wrong-state requests without tearing down the loopback listener.
      sendStaticHtml(res, 400, STATIC_ERROR_HTML);
      return;
    }

    settling = true;
    const settleOnce = (): void => {
      finish(result, false);
    };
    res.once("finish", settleOnce);
    res.once("close", settleOnce);
    sendStaticHtml(
      res,
      result.ok ? 200 : 400,
      result.ok ? STATIC_SUCCESS_HTML : STATIC_ERROR_HTML,
      result.ok ? SUCCESS_STATIC_CSP : BASE_STATIC_CSP,
    );
  });

  let closePromise: Promise<void> | null = null;
  const closeServer = (forceClose: boolean): Promise<void> => {
    if (forceClose && typeof server.closeAllConnections === "function") {
      server.closeAllConnections();
    }
    if (closePromise) return closePromise;
    if (!server.listening) return Promise.resolve();
    closePromise = new Promise((resolve) => {
      server.close(() => resolve());
      if (forceClose) {
        if (typeof server.closeAllConnections === "function") {
          server.closeAllConnections();
        }
      } else if (typeof server.closeIdleConnections === "function") {
        server.closeIdleConnections();
      }
    });
    return closePromise;
  };

  const onAbort = (): void => {
    finish({ ok: false, reason: "cancelled" }, true);
  };

  const finish = (outcome: LoopbackOAuthOutcome, forceClose: boolean): void => {
    if (settled) return;
    settled = true;
    settling = true;
    if (timerHandle !== undefined) {
      clear(timerHandle);
      timerHandle = undefined;
    }
    opts.signal?.removeEventListener("abort", onAbort);
    void closeServer(forceClose);
    resolveOutcome(outcome);
  };

  let activeConnections = 0;
  server.maxConnections = MAX_CONCURRENT_CONNECTIONS;
  server.headersTimeout = CONNECTION_TIMEOUT_MS;
  server.requestTimeout = CONNECTION_TIMEOUT_MS;
  server.setTimeout(CONNECTION_TIMEOUT_MS);
  server.on("connection", (socket) => {
    if (activeConnections >= MAX_CONCURRENT_CONNECTIONS) {
      socket.destroy();
      return;
    }
    activeConnections++;
    socket.once("close", () => {
      activeConnections = Math.max(0, activeConnections - 1);
    });
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      server.off("error", reject);
      resolve();
    });
  });

  const addr = server.address() as AddressInfo | null;
  if (!addr || typeof addr === "string" || addr.port < 1024) {
    await closeServer(true);
    throw new Error("Failed to bind ephemeral loopback OAuth callback port");
  }
  boundPort = addr.port;

  try {
    handoff = createAuthHandoff({
      instanceOrigin: opts.instanceOrigin,
      redirectUri: `http://127.0.0.1:${boundPort}/auth/callback`,
      allowDevHttp: opts.allowDevHttp,
      ttlMs,
      now,
    });
  } catch (err) {
    await closeServer(true);
    throw err;
  }

  if (opts.signal?.aborted) {
    finish({ ok: false, reason: "cancelled" }, true);
  } else {
    opts.signal?.addEventListener("abort", onAbort, { once: true });
    timerHandle = schedule(() => {
      finish({ ok: false, reason: "timeout" }, true);
    }, ttlMs);
  }

  return {
    authorizeUrl: handoff.authorizeUrl,
    redirectUri: handoff.redirectUri,
    state: handoff.state,
    handoff,
    waitForCallback: () => outcomePromise,
    cancel: async () => {
      finish({ ok: false, reason: "cancelled" }, true);
      await closeServer(true);
    },
  };
}

/**
 * Validates and consumes a custom-scheme (`open-artifacts://auth/callback`) deep-link callback.
 */
export function handleDeepLinkCallback(
  handoff: AuthHandoff,
  rawUrl: string,
  now: () => number = Date.now,
): AuthCallbackResult {
  return completeAuthCallback(handoff, rawUrl, now);
}

export interface ExchangeDesktopAuthCodeOptions {
  readonly instanceOrigin: string;
  readonly code: string;
  readonly codeVerifier: string;
  readonly redirectUri: string;
  readonly enrollMachine?: boolean;
  readonly seedMemory?: ReturnType<typeof createDesktopMemory>["seed"];
  readonly allowDevHttp?: boolean;
  readonly fetchFn?: typeof fetch;
}

export interface DesktopWebSessionCookie {
  readonly name: "__Host-oa_session" | "oa_session";
  readonly value: string;
  readonly path: "/";
  readonly httpOnly: true;
  readonly secure: boolean;
  readonly sameSite: "lax" | "strict" | "no_restriction";
  readonly maxAgeSeconds?: number;
}

export interface ExchangeDesktopAuthCodeResult {
  readonly busMachine?: unknown;
  readonly tokenId?: string;
  readonly sessionToken: string;
  readonly instanceOrigin: string;
  readonly webSessionCookie?: DesktopWebSessionCookie;
}

const DESKTOP_TOKEN_PATH = "/auth/desktop/token";
const MAX_COOKIE_VALUE_LENGTH = 2048;
const INTEGER_RE = /^-?\d+$/;

function isLoopbackHost(hostname: string): boolean {
  return (
    hostname === "127.0.0.1" || hostname === "localhost" || hostname === "[::1]"
  );
}

function getSetCookieHeaders(headers: Headers): string[] {
  const maybeGetSetCookie = (
    headers as Headers & { getSetCookie?: () => string[] }
  ).getSetCookie;
  if (typeof maybeGetSetCookie === "function") {
    return maybeGetSetCookie.call(headers);
  }
  const single = headers.get("set-cookie");
  return single ? [single] : [];
}

/**
 * Strictly parses an interactive web session `Set-Cookie` header emitted by
 * `POST /auth/desktop/token`, rejecting missing `HttpOnly`/`Secure`/`Path=/`,
 * any `Domain` attribute (host-only enforcement), expired cookies, or wrong
 * cookie names for the target origin.
 */
export function parseDesktopWebSessionCookie(
  headers: Headers,
  instanceOrigin: string,
  allowDevHttp: boolean,
): DesktopWebSessionCookie | undefined {
  let parsedOrigin: URL;
  try {
    parsedOrigin = new URL(instanceOrigin);
  } catch {
    return undefined;
  }

  let expectedName: "__Host-oa_session" | "oa_session";
  if (parsedOrigin.protocol === "https:") {
    expectedName = "__Host-oa_session";
  } else if (
    allowDevHttp &&
    parsedOrigin.protocol === "http:" &&
    isLoopbackHost(parsedOrigin.hostname)
  ) {
    expectedName = "oa_session";
  } else {
    return undefined;
  }

  for (const rawHeader of getSetCookieHeaders(headers)) {
    const parts = rawHeader.split(";").map((part) => part.trim());
    const first = parts[0] ?? "";
    const eqIdx = first.indexOf("=");
    if (eqIdx <= 0) continue;
    const name = first.slice(0, eqIdx).trim();
    const value = first.slice(eqIdx + 1).trim();
    if (name !== expectedName) continue;
    if (
      !value ||
      value.length > MAX_COOKIE_VALUE_LENGTH ||
      CONTROL_CHAR_RE.test(value)
    ) {
      continue;
    }

    let httpOnly = false;
    let secure = false;
    let path: string | undefined;
    let hasDomain = false;
    let sameSite: DesktopWebSessionCookie["sameSite"] = "lax";
    let maxAgeSeconds: number | undefined;
    let invalidAttr = false;

    for (const attr of parts.slice(1)) {
      if (!attr) continue;
      const attrEq = attr.indexOf("=");
      const attrName = (attrEq >= 0 ? attr.slice(0, attrEq) : attr)
        .trim()
        .toLowerCase();
      const attrVal = attrEq >= 0 ? attr.slice(attrEq + 1).trim() : "";

      if (attrName === "httponly") {
        httpOnly = true;
      } else if (attrName === "secure") {
        secure = true;
      } else if (attrName === "domain") {
        hasDomain = true;
      } else if (attrName === "path") {
        path = attrVal;
      } else if (attrName === "samesite") {
        const lower = attrVal.toLowerCase();
        if (lower === "lax") sameSite = "lax";
        else if (lower === "strict") sameSite = "strict";
        else if (lower === "none") sameSite = "no_restriction";
        else invalidAttr = true;
      } else if (attrName === "max-age") {
        if (!INTEGER_RE.test(attrVal)) {
          invalidAttr = true;
        } else {
          const seconds = Number(attrVal);
          if (!Number.isSafeInteger(seconds) || seconds <= 0) {
            invalidAttr = true;
          } else {
            maxAgeSeconds = seconds;
          }
        }
      }
    }

    if (invalidAttr || hasDomain || !httpOnly || path !== "/") continue;
    if (expectedName === "__Host-oa_session" && !secure) continue;
    if (sameSite === "no_restriction" && !secure) continue;

    return {
      name: expectedName,
      value,
      path: "/",
      httpOnly: true,
      secure,
      sameSite,
      ...(maxAgeSeconds !== undefined ? { maxAgeSeconds } : {}),
    };
  }

  return undefined;
}

/**
 * Exchanges a single-use OAuth authorization code + PKCE `codeVerifier` for a real desktop
 * session token over HTTPS with `redirect: "error"` (never leaks code/verifier across redirects
 * and never accepts an empty or unexchanged token).
 */
export async function exchangeDesktopAuthCode(
  opts: ExchangeDesktopAuthCodeOptions,
): Promise<ExchangeDesktopAuthCodeResult> {
  const normalizedOrigin = normalizeInstanceOrigin(opts.instanceOrigin, {
    allowDevHttp: opts.allowDevHttp,
  });
  const code = opts.code.trim();
  const codeVerifier = opts.codeVerifier.trim();
  const redirectUri = opts.redirectUri.trim();
  if (!code || !codeVerifier || !redirectUri) {
    throw new Error("Missing PKCE exchange parameters");
  }

  const body = new URLSearchParams({
    grant_type: "authorization_code",
    os: desktopOs(process.platform),
    code,
    code_verifier: codeVerifier,
    redirect_uri: redirectUri,
    ...(opts.seedMemory ? { memory: "1" } : {}),
    ...(opts.enrollMachine ? { bus_machine_label: "Desktop" } : {}),
  });

  const doFetch = opts.fetchFn ?? fetch;
  const res = await doFetch(`${normalizedOrigin}${DESKTOP_TOKEN_PATH}`, {
    method: "POST",
    redirect: "error",
    headers: {
      "Content-Type": "application/x-www-form-urlencoded",
      Accept: "application/json",
    },
    body: body.toString(),
  });

  if (!res.ok) {
    throw new Error(`Desktop PKCE token exchange failed (${res.status})`);
  }

  let data: unknown;
  try {
    data = await res.json();
  } catch {
    throw new Error("Desktop PKCE token exchange returned invalid JSON");
  }

  if (!data || typeof data !== "object") {
    throw new Error("Desktop PKCE token exchange returned invalid payload");
  }
  const obj = data as Record<string, unknown>;
  const token =
    typeof obj.session_token === "string" && obj.session_token.trim()
      ? obj.session_token.trim()
      : typeof obj.access_token === "string" && obj.access_token.trim()
        ? obj.access_token.trim()
        : null;

  if (!token) {
    throw new Error("Desktop PKCE token exchange returned no session token");
  }

  const webSessionCookie = parseDesktopWebSessionCookie(
    res.headers,
    normalizedOrigin,
    opts.allowDevHttp === true,
  );
  const tokenId =
    typeof obj.token_id === "string" &&
    /^[1-9A-HJ-NP-Za-km-z]{16}$/.test(obj.token_id)
      ? obj.token_id
      : undefined;
  if (tokenId && webSessionCookie && "memory_oauth" in obj && opts.seedMemory) {
    // Keep Desktop usable on a Memory-only failure. The connector will
    // verify the grant before it reports success and offer an inline retry.
    await opts
      .seedMemory(normalizedOrigin, tokenId, obj.memory_oauth, codeVerifier)
      .catch(() => {});
  }

  return {
    sessionToken: token,
    ...(tokenId ? { tokenId } : {}),
    ...(opts.enrollMachine && obj.bus_machine
      ? { busMachine: obj.bus_machine }
      : {}),
    instanceOrigin: normalizedOrigin,
    ...(webSessionCookie ? { webSessionCookie } : {}),
  };
}
