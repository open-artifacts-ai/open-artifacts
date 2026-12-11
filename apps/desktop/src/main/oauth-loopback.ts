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
  normalizeInstanceOrigin,
} from "@oa/desktop-core";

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

const STATIC_SUCCESS_HTML = `<!DOCTYPE html>
<html lang="en">
<head><meta charset="utf-8"><title>Open Artifacts Desktop</title></head>
<body style="font-family:system-ui,sans-serif;padding:40px;text-align:center">
<h1>Sign-in complete</h1>
<p>You can close this browser tab and return to Open Artifacts Desktop.</p>
</body>
</html>`;

const STATIC_ERROR_HTML = `<!DOCTYPE html>
<html lang="en">
<head><meta charset="utf-8"><title>Open Artifacts Desktop</title></head>
<body style="font-family:system-ui,sans-serif;padding:40px;text-align:center">
<h1>Sign-in could not be completed</h1>
<p>Return to Open Artifacts Desktop to try again.</p>
</body>
</html>`;

function sendStaticHtml(
  res: ServerResponse,
  statusCode: number,
  body: string,
): void {
  res.writeHead(statusCode, {
    "Content-Type": "text/html; charset=utf-8",
    "Cache-Control": "no-store, no-cache, must-revalidate",
    "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'",
    "X-Frame-Options": "DENY",
    "X-Content-Type-Options": "nosniff",
    "Referrer-Policy": "no-referrer",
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
    );
  });

  const closeServer = (forceClose: boolean): Promise<void> =>
    new Promise((resolve) => {
      if (!server.listening) {
        resolve();
        return;
      }
      server.close(() => resolve());
      if (forceClose) {
        if (typeof server.closeAllConnections === "function") {
          server.closeAllConnections();
        }
      } else if (typeof server.closeIdleConnections === "function") {
        server.closeIdleConnections();
      }
    });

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
  readonly allowDevHttp?: boolean;
  readonly fetchFn?: typeof fetch;
}

export interface ExchangeDesktopAuthCodeResult {
  readonly sessionToken: string;
  readonly instanceOrigin: string;
}

const DESKTOP_TOKEN_PATH = "/auth/desktop/token";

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
    code,
    code_verifier: codeVerifier,
    redirect_uri: redirectUri,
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

  return {
    sessionToken: token,
    instanceOrigin: normalizedOrigin,
  };
}
