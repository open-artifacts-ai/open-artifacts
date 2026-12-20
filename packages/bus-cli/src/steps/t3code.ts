import { createHash, randomBytes } from "node:crypto";
import { statSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import {
  t3codeHome as daemonT3CodeHome,
  inspectT3CodeRuntime,
  inspectT3CodeToken,
  inspectT3CodeTokenCeiling,
  inspectT3CodeTokenEnvelope,
  isLoopbackT3Origin,
  isT3CodeAccess,
  listT3CodeThreads,
  removeT3CodeToken,
  type T3CodeAccess,
  type T3CodeFetch,
  type T3CodeLivenessDeps,
  type T3CodeRuntimeInspect,
  type T3CodeServerRuntime,
  type T3CodeTokenCeiling,
  type T3CodeTokenInspect,
  t3codeModeAboveCeiling,
  t3codeTokenAccess,
  verifyT3CodeTokenForRuntime,
  verifyT3CodeTokenHome,
  writeT3CodeToken,
} from "@oa/bus-daemon";
import { T3CODE_OAUTH_STEPS } from "../copy.ts";
import type { Env } from "../term.ts";
import type { Exec } from "./adapters.ts";

/** Resolves `$T3CODE_HOME` (default `~/.t3`). */
export const t3codeHome = (home: string, env: Env = {}): string =>
  daemonT3CodeHome(env, home);

/** True if `t3` CLI is on PATH or `<T3CODE_HOME>` is an existing directory on disk. */
export function hasT3Code(deps: {
  home: string;
  which: (cmd: string) => boolean;
  env?: Env;
}): boolean {
  if (deps.which("t3")) return true;
  try {
    return statSync(t3codeHome(deps.home, deps.env ?? {})).isDirectory();
  } catch {
    return false;
  }
}

/** True when `<busHome>/t3code-token.json` exists with strict mode `0600` and valid schema. */
export function isT3CodeConfigured(deps: {
  home: string;
  busHome?: string;
}): boolean {
  const busDir = deps.busHome ?? join(deps.home, ".oa-bus");
  return inspectT3CodeToken(busDir).state === "ok";
}

export type T3CodeInstallDeps = Pick<
  T3CodeLivenessDeps,
  | "isRunning"
  | "isListeningOnPort"
  | "listeningFamilies"
  | "procStart"
  | "procUid"
  | "platform"
> & {
  home: string;
  busHome?: string;
  env?: Env;
  which: (cmd: string) => boolean;
  exec: Exec;
  fetch?: typeof fetch;
  /** Opens the loopback OAuth authorization URL in a browser for PKCE auth_code fallback. */
  openBrowser?: (url: string) => Promise<boolean>;
  /** Timeout for waiting on the loopback OAuth callback (ms); default 300_000. */
  oauthTimeoutMs?: number;
  /** Skip CLI token issuance and explicitly authorize via interactive T3 Code MCP OAuth. */
  preferOAuth?: boolean;
  /** #4299: prints a line in the terminal (the OAuth steps, before the browser opens). */
  print?: (line: string) => void;
};

export type T3CodeInstallResult = {
  ok: boolean;
  changed: boolean;
  source?: "cli" | "oauth" | "existing";
  /** Present when the saved/reused token is capped below `full-access` (e.g. `approval-required`). */
  limitedCeiling?: string;
  /** True when T3 Code token setup/auth failed (e.g. bearer rejection or missing OAuth). */
  authFailed?: boolean;
  notes: string[];
};

const ALLOWLISTED_LEGACY_T3_SUBJECTS = new Set(["cli-issued-session"]);
const ACCESS_LABELS: Record<T3CodeAccess, string> = {
  "read-only": "Read only",
  "approval-required": "Supervised",
  "auto-accept-edits": "Auto-accept edits",
  auto: "Auto",
  "full-access": "Full access",
};

/** Match T3's approval screen without printing arbitrary token claims. */
export function t3codeAccessLabel(
  ceiling?: T3CodeTokenCeiling,
): string | undefined {
  if (
    !ceiling ||
    ceiling.state === "unknown" ||
    !isT3CodeAccess(ceiling.ceiling)
  )
    return;
  return ACCESS_LABELS[ceiling.ceiling];
}

/**
 * #4299: what to do on T3 Code's sign-in page, printed before the browser
 * opens so nobody waits on it without knowing where the code comes from or
 * which access to pick.
 */
export function t3codeOAuthSteps(url: string, timeoutMs: number): string[] {
  const secs = Math.max(1, Math.round(timeoutMs / 1000));
  return [
    "Authorize oa-bus on T3 Code's sign-in page.",
    ...T3CODE_OAUTH_STEPS,
    `  If the browser does not open, go to: ${url}`,
    `  Waiting up to ${secs} s for your approval…`,
  ];
}

export const t3codeAccessFix = (busCmd: string) =>
  `Run '${busCmd} install --t3code-oauth' and choose Full access for Full access threads or Auto for Auto threads.`;

/**
 * Formats a safe wrong-subject diagnostic for terminal output. Never echoes
 * unverified arbitrary subject claims (preventing ANSI/newline/secret injection);
 * only names an explicit allowlisted legacy value (`cli-issued-session`).
 */
export function formatT3CodeWrongSubjectDetail(
  subject: string | null | undefined,
): string {
  if (
    typeof subject === "string" &&
    ALLOWLISTED_LEGACY_T3_SUBJECTS.has(subject)
  ) {
    return `legacy token subject '${subject}' instead of 'mcp-client'`;
  }
  return "token subject is not 'mcp-client'";
}

/**
 * Formats an actionable warning when a T3 Code token lacks a `full-access`
 * runtimeModeCeiling (`rtc`), explaining that `t3_thread_send` delivery to
 * higher-privilege threads will fail with `runtime_mode_escalation_denied`.
 */
export function formatT3CodeCeilingWarning(
  ceiling: T3CodeTokenCeiling,
  source: "cli" | "oauth",
  busCmd = "oa-bus",
  /** #4299: threads above the ceiling, when T3 named every thread's mode. */
  above?: { count: number; total: number },
): string | null {
  if (ceiling.state !== "limited") return null;
  const safeCeiling = isT3CodeAccess(ceiling.ceiling) ? ceiling.ceiling : null;
  // #4299: every thread T3 listed runs at or below the ceiling: nothing to fix.
  if (above !== undefined && above.count === 0 && safeCeiling !== "read-only")
    return null;
  if (safeCeiling === "read-only") {
    return `The T3 Code token is read only. It can list and read threads but lacks permission to send messages (capability_denied). ${t3codeAccessFix(busCmd)}`;
  }
  if (above !== undefined && safeCeiling !== null) {
    return `T3 Code token is capped at '${safeCeiling}', below ${above.count} of ${above.total} T3 Code thread${above.total === 1 ? "" : "s"}: messages to ${above.count === 1 ? "it" : "them"} are refused (runtime_mode_escalation_denied). ${t3codeAccessFix(busCmd)}`;
  }
  if (safeCeiling === "auto") {
    return `T3 Code token is capped at 'auto': messages to full-access threads (T3 Code's default) are refused (runtime_mode_escalation_denied). ${t3codeAccessFix(busCmd)}`;
  }
  if (safeCeiling === "approval-required") {
    const why =
      source === "cli" || ceiling.inferredFromCli
        ? "CLI-issued tokens lack a full-access runtimeModeCeiling"
        : "token runtimeModeCeiling is set to 'approval-required'";
    return `T3 Code token is capped at 'approval-required' (${why}). Messages to Auto-accept edits, Auto or Full access threads are refused (runtime_mode_escalation_denied). ${t3codeAccessFix(busCmd)}`;
  }
  if (safeCeiling === "auto-accept-edits") {
    return `T3 Code token is capped at 'auto-accept-edits'. Messages to Auto or Full access threads are refused (runtime_mode_escalation_denied). ${t3codeAccessFix(busCmd)}`;
  }
  return `T3 Code may refuse messages to threads above the token's access level (runtime_mode_escalation_denied). ${t3codeAccessFix(busCmd)}`;
}

export const toT3Fetch = (fn?: typeof fetch): T3CodeFetch | undefined =>
  fn
    ? async (url, init) => {
        const res = await fn(url, init);
        return {
          ok: res.ok,
          status: res.status,
          type: res.type,
          headers: res.headers,
          body: res.body,
          text: () => res.text(),
        };
      }
    : undefined;

const parseCliToken = (stdout: string): string | null => {
  const lines = stdout
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  const candidate = lines.at(-1);
  if (!candidate || candidate.length > 4096) return null;
  // biome-ignore lint/suspicious/noControlCharactersInRegex: reject control chars
  if (/[\u0000-\u001f\u007f\s]/.test(candidate)) return null;
  return candidate;
};

/**
 * Validates that a discovered OAuth endpoint URL stays strictly on the same
 * loopback origin as the running T3 Code server (SSRF guard).
 */
function safeLoopbackEndpoint(
  rawUrl: unknown,
  runtime: Pick<T3CodeServerRuntime, "origin" | "port">,
): string | null {
  if (typeof rawUrl !== "string") return null;
  let u: URL;
  try {
    u = new URL(rawUrl, runtime.origin);
  } catch {
    return null;
  }
  const safeOrigin = isLoopbackT3Origin(u.origin, runtime.port);
  if (!safeOrigin || safeOrigin !== runtime.origin) return null;
  return `${safeOrigin}${u.pathname}${u.search}`;
}

function pinnedFetchUrl(
  url: string,
  runtime: Pick<T3CodeServerRuntime, "origin" | "connectOrigin">,
): string {
  if (
    runtime.connectOrigin &&
    runtime.connectOrigin !== runtime.origin &&
    url.startsWith(runtime.origin)
  ) {
    return `${runtime.connectOrigin}${url.slice(runtime.origin.length)}`;
  }
  return url;
}

type OAuthCallback =
  | { code: string }
  | { reason: "denied" | "timeout" | "failed" };

type OAuthFallbackOutcome =
  | { ok: true; token: string; scope?: string }
  | {
      ok: false;
      reason:
        | "headless"
        | "unsupported"
        | "failed"
        | "denied"
        | "timeout"
        | "exchange";
    };

/**
 * Fallback MCP OAuth token issuance against `${runtime.origin}/mcp` matching
 * T3 Code's `mcpOAuthHttp.ts` contract: public OAuth client registration with
 * `grant_types: ["authorization_code"]` and `token_endpoint_auth_method: "none"`,
 * followed by a loopback PKCE (`S256`) authorization-code exchange.
 *
 * Refuses non-loopback endpoints (SSRF guard), never fakes an incompatible
 * `client_credentials` grant, and fails cleanly in headless/non-interactive
 * environments without a browser opener.
 */
async function tryMcpOAuthFallback(opts: {
  runtime: T3CodeServerRuntime;
  fetchFn: typeof fetch;
  openBrowser?: (url: string) => Promise<boolean>;
  oauthTimeoutMs?: number;
  print?: (line: string) => void;
}): Promise<OAuthFallbackOutcome> {
  const { runtime, fetchFn, openBrowser } = opts;
  if (!openBrowser && !opts.print) {
    return { ok: false, reason: "headless" };
  }

  const metaController = new AbortController();
  const metaTimer = setTimeout(() => metaController.abort(), 5_000);
  metaTimer.unref();

  let authorizationEndpoint: string | null = null;
  let tokenEndpoint: string | null = null;
  let registrationEndpoint: string | null = null;
  let supportsAuthCode = true;
  let supportsS256 = true;

  const inspectMeta = (meta: Record<string, unknown>) => {
    const ae = safeLoopbackEndpoint(meta.authorization_endpoint, runtime);
    if (ae) authorizationEndpoint = ae;
    const te = safeLoopbackEndpoint(meta.token_endpoint, runtime);
    if (te) tokenEndpoint = te;
    const re = safeLoopbackEndpoint(meta.registration_endpoint, runtime);
    if (re) registrationEndpoint = re;
    if (Array.isArray(meta.grant_types_supported)) {
      supportsAuthCode =
        meta.grant_types_supported.includes("authorization_code");
    }
    if (Array.isArray(meta.code_challenge_methods_supported)) {
      supportsS256 = meta.code_challenge_methods_supported.includes("S256");
    }
  };

  try {
    // 1. Discover OAuth metadata from well-known MCP endpoints on the same loopback origin.
    for (const path of [
      "/.well-known/oauth-authorization-server",
      "/.well-known/oauth-protected-resource",
      "/.well-known/oauth-protected-resource/mcp",
    ]) {
      const metaRes = await fetchFn(
        pinnedFetchUrl(`${runtime.origin}${path}`, runtime),
        {
          method: "GET",
          headers: { Accept: "application/json" },
          redirect: "manual",
          signal: metaController.signal,
        },
      ).catch(() => undefined);
      if (
        !metaRes ||
        !metaRes.ok ||
        (metaRes.status >= 300 && metaRes.status < 400)
      ) {
        continue;
      }
      const meta = (await metaRes.json().catch(() => null)) as Record<
        string,
        unknown
      > | null;
      if (!meta || typeof meta !== "object") continue;

      inspectMeta(meta);

      // Protected resource metadata may point to an authorization_servers entry on loopback.
      if (
        (!authorizationEndpoint || !tokenEndpoint) &&
        Array.isArray(meta.authorization_servers) &&
        typeof meta.authorization_servers[0] === "string"
      ) {
        const authServer = isLoopbackT3Origin(
          meta.authorization_servers[0],
          runtime.port,
        );
        if (authServer === runtime.origin) {
          const asRes = await fetchFn(
            pinnedFetchUrl(
              `${authServer}/.well-known/oauth-authorization-server`,
              runtime,
            ),
            {
              method: "GET",
              headers: { Accept: "application/json" },
              redirect: "manual",
              signal: metaController.signal,
            },
          ).catch(() => undefined);
          if (asRes?.ok && !(asRes.status >= 300 && asRes.status < 400)) {
            const asMeta = (await asRes.json().catch(() => null)) as Record<
              string,
              unknown
            > | null;
            if (asMeta) inspectMeta(asMeta);
          }
        }
      }
      if (authorizationEndpoint && tokenEndpoint) break;
    }
  } finally {
    clearTimeout(metaTimer);
  }

  if (
    !authorizationEndpoint ||
    !tokenEndpoint ||
    !supportsAuthCode ||
    !supportsS256
  ) {
    return { ok: false, reason: "unsupported" };
  }

  // 2. Bind ephemeral loopback callback server for PKCE authorization_code flow.
  const state = randomBytes(16).toString("base64url");
  const codeVerifier = randomBytes(32).toString("base64url");
  const codeChallenge = createHash("sha256")
    .update(codeVerifier)
    .digest("base64url");

  let resolveCallback: (result: OAuthCallback) => void;
  const callbackPromise = new Promise<OAuthCallback>((resolve) => {
    resolveCallback = resolve;
  });

  let settled = false;
  const cbServer = createServer((req, res) => {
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
      res.end("T3 Code authorization already completed.");
      return;
    }
    const gotState = reqUrl.searchParams.get("state");
    const code = reqUrl.searchParams.get("code");
    const err = reqUrl.searchParams.get("error");
    if (gotState !== state) {
      res.writeHead(400, { "content-type": "text/plain; charset=utf-8" });
      res.end("Invalid OAuth state.");
      return;
    }
    if (err) {
      settled = true;
      res.writeHead(400, { "content-type": "text/plain; charset=utf-8" });
      res.end("T3 Code authorization failed. You can close this tab.");
      resolveCallback({
        reason: err === "access_denied" ? "denied" : "failed",
      });
      return;
    }
    if (!code) {
      res.writeHead(400, { "content-type": "text/plain; charset=utf-8" });
      res.end("Missing authorization code.");
      return;
    }
    settled = true;
    res.writeHead(200, { "content-type": "text/plain; charset=utf-8" });
    res.end(
      "Return to your terminal to check whether oa-bus connected. You can close this tab.",
    );
    resolveCallback({ code });
  });

  const timeoutMs = opts.oauthTimeoutMs ?? 300_000;
  let cbTimer: ReturnType<typeof setTimeout> | undefined;

  try {
    await new Promise<void>((resolve, reject) => {
      cbServer.once("error", reject);
      cbServer.listen(0, "127.0.0.1", () => resolve());
    });
    const { port: cbPort } = cbServer.address() as AddressInfo;
    const redirectUri = `http://127.0.0.1:${cbPort}/callback`;

    // 3. Dynamic public client registration matching T3 Code's mcpOAuthHttp.ts contract.
    let clientId = "oa-bus";
    if (registrationEndpoint) {
      const regController = new AbortController();
      const regTimer = setTimeout(() => regController.abort(), 5_000);
      regTimer.unref();
      try {
        const regRes = await fetchFn(
          pinnedFetchUrl(registrationEndpoint, runtime),
          {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              Accept: "application/json",
            },
            body: JSON.stringify({
              client_name: "oa-bus",
              redirect_uris: [redirectUri],
              grant_types: ["authorization_code"],
              response_types: ["code"],
              token_endpoint_auth_method: "none",
            }),
            redirect: "manual",
            signal: regController.signal,
          },
        ).catch(() => undefined);
        if (
          !regRes ||
          !regRes.ok ||
          (regRes.status >= 300 && regRes.status < 400)
        ) {
          return { ok: false, reason: "failed" };
        }
        const reg = (await regRes.json().catch(() => null)) as Record<
          string,
          unknown
        > | null;
        if (typeof reg?.client_id !== "string" || !reg.client_id.trim()) {
          return { ok: false, reason: "failed" };
        }
        clientId = reg.client_id.trim();
      } finally {
        clearTimeout(regTimer);
      }
    }

    // 4. Open verified loopback authorization URL in browser with PKCE S256.
    const authUrl = new URL(authorizationEndpoint);
    authUrl.searchParams.set("response_type", "code");
    authUrl.searchParams.set("client_id", clientId);
    authUrl.searchParams.set("redirect_uri", redirectUri);
    authUrl.searchParams.set("code_challenge", codeChallenge);
    authUrl.searchParams.set("code_challenge_method", "S256");
    authUrl.searchParams.set("state", state);
    authUrl.searchParams.set("resource", runtime.mcpUrl);

    // #4299: say what the page will ask before it opens.
    for (const line of t3codeOAuthSteps(authUrl.toString(), timeoutMs))
      opts.print?.(line);
    const opened = await openBrowser?.(authUrl.toString()).catch(() => false);
    // Keep the callback alive for the manual URL we just printed.
    if (!opened && !opts.print) {
      return { ok: false, reason: "headless" };
    }

    // 5. Wait for loopback callback with bounded timeout.
    const callback = await new Promise<OAuthCallback>((resolve) => {
      cbTimer = setTimeout(() => resolve({ reason: "timeout" }), timeoutMs);
      cbTimer.unref();
      void callbackPromise.then((c) => {
        if (cbTimer) clearTimeout(cbTimer);
        resolve(c);
      });
    });
    if ("reason" in callback) {
      return { ok: false, reason: callback.reason };
    }

    // 6. Exchange authorization_code + PKCE code_verifier for scoped access token.
    const tokController = new AbortController();
    const tokTimer = setTimeout(() => tokController.abort(), 5_000);
    tokTimer.unref();
    try {
      const form = new URLSearchParams({
        grant_type: "authorization_code",
        code: callback.code,
        redirect_uri: redirectUri,
        client_id: clientId,
        code_verifier: codeVerifier,
        resource: runtime.mcpUrl,
      });
      const tokRes = await fetchFn(pinnedFetchUrl(tokenEndpoint, runtime), {
        method: "POST",
        headers: {
          "Content-Type": "application/x-www-form-urlencoded",
          Accept: "application/json",
        },
        body: form.toString(),
        redirect: "manual",
        signal: tokController.signal,
      }).catch(() => undefined);
      if (
        !tokRes ||
        !tokRes.ok ||
        (tokRes.status >= 300 && tokRes.status < 400)
      ) {
        return { ok: false, reason: "exchange" };
      }
      const tokBody = (await tokRes.json().catch(() => null)) as Record<
        string,
        unknown
      > | null;
      if (
        typeof tokBody?.access_token === "string" &&
        !/\s/.test(tokBody.access_token) &&
        (tokBody.token_type === undefined ||
          (typeof tokBody.token_type === "string" &&
            tokBody.token_type.toLowerCase() === "bearer"))
      ) {
        return {
          ok: true,
          token: tokBody.access_token,
          ...(typeof tokBody.scope === "string"
            ? { scope: tokBody.scope }
            : {}),
        };
      }
      return { ok: false, reason: "exchange" };
    } finally {
      clearTimeout(tokTimer);
    }
  } catch {
    return { ok: false, reason: "failed" };
  } finally {
    if (cbTimer) clearTimeout(cbTimer);
    await new Promise<void>((resolve) => cbServer.close(() => resolve()));
  }
}

/**
 * Wires T3 Code authentication during `oa-bus install`:
 * - Keeps an existing valid `0600` token (verifying subject, origin/instance
 *   binding, and liveness against a running server; re-issuing automatically if
 *   wrong-subject, mismatched, or revoked with HTTP 401/403).
 * - Primary issuance: `t3 auth session issue --subject mcp-client --label oa-bus --token-only`.
 * - Verifies a CLI-issued token against a running T3 server before succeeding;
 *   never silently reports success when the live server rejects it.
 * - Fallback issuance: interactive loopback PKCE `authorization_code` OAuth
 *   against `${origin}/mcp` (public client, `token_endpoint_auth_method=none`).
 * - Stores the token mode `0600` in `<busHome>/t3code-token.json`, never in
 *   logs or any harness config file.
 */
export async function installT3Code(
  deps: T3CodeInstallDeps,
): Promise<T3CodeInstallResult> {
  if (
    (deps.platform ?? process.platform) === "win32" &&
    !deps.listeningFamilies &&
    !deps.isListeningOnPort
  ) {
    return {
      ok: false,
      changed: false,
      notes: [
        "Windows cannot verify the T3 Code listener. Run T3 Code and oa-bus together on Linux or macOS.",
      ],
    };
  }
  const busDir = deps.busHome ?? join(deps.home, ".oa-bus");
  const t3Home = t3codeHome(deps.home, deps.env ?? {});
  const runtimeDeps: T3CodeLivenessDeps = {
    ...(deps.isRunning !== undefined ? { isRunning: deps.isRunning } : {}),
    ...(deps.isListeningOnPort !== undefined
      ? { isListeningOnPort: deps.isListeningOnPort }
      : {}),
    ...(deps.listeningFamilies !== undefined
      ? { listeningFamilies: deps.listeningFamilies }
      : {}),
    ...(deps.procStart !== undefined ? { procStart: deps.procStart } : {}),
    ...(deps.procUid !== undefined ? { procUid: deps.procUid } : {}),
    ...(deps.platform !== undefined ? { platform: deps.platform } : {}),
  };
  const runtime = inspectT3CodeRuntime(t3Home, runtimeDeps);
  const existing = inspectT3CodeToken(busDir);
  const t3Fetch = toT3Fetch(deps.fetch);

  let existingRejected = false;
  if (existing.state === "ok" && !deps.preferOAuth) {
    const existingEnv = inspectT3CodeTokenEnvelope(existing.record.token);
    const wrongSubject =
      existingEnv.kind === "session" && existingEnv.sub !== "mcp-client";
    const homeBinding = verifyT3CodeTokenHome(existing.record, t3Home);
    if (existingEnv.kind !== "malformed" && !wrongSubject) {
      if (runtime.state !== "ok") {
        if (homeBinding.ok) {
          const ceiling = inspectT3CodeTokenCeiling(
            existing.record.token,
            existing.record.source,
            existing.record.access,
          );
          const ceilingWarn = formatT3CodeCeilingWarning(
            ceiling,
            existing.record.source,
          );
          return {
            ok: true,
            changed: false,
            source: "existing",
            ...(ceiling.state === "limited"
              ? { limitedCeiling: ceiling.ceiling }
              : {}),
            notes: ceilingWarn ? [ceilingWarn] : [],
          };
        }
      } else {
        const binding = verifyT3CodeTokenForRuntime(
          existing.record,
          runtime.runtime,
          t3Home,
        );
        if (binding.ok) {
          const probe = await listT3CodeThreads({
            runtime: runtime.runtime,
            expectedOrigin: existing.record.origin,
            token: existing.record.token,
            fetch: t3Fetch,
          });
          if (probe.ok || probe.kind !== "unauthorized") {
            const ceiling = inspectT3CodeTokenCeiling(
              existing.record.token,
              existing.record.source,
              existing.record.access,
            );
            const ceilingWarn = formatT3CodeCeilingWarning(
              ceiling,
              existing.record.source,
            );
            return {
              ok: true,
              changed: false,
              source: "existing",
              ...(ceiling.state === "limited"
                ? { limitedCeiling: ceiling.ceiling }
                : {}),
              notes: ceilingWarn ? [ceilingWarn] : [],
            };
          }
          existingRejected = true;
        }
      }
    }
    // Existing token had wrong subject, was malformed/unbound/mismatched, or was revoked (401/403): fall through to re-issue.
  }

  let cliRejected = false;
  let cliRejectedSubject: string | null = null;
  let cliFailedNote: string | undefined;

  if (deps.preferOAuth && runtime.state !== "ok") {
    return {
      ok: false,
      changed: false,
      authFailed: true,
      notes: [
        runtime.state === "invalid"
          ? "Cannot verify the T3 Code server. Run 'oa-bus doctor' to check the runtime and T3CODE_HOME, then retry 'oa-bus install --t3code-oauth'."
          : "The T3 Code server is not running. Start T3 Code on this machine, then run 'oa-bus install --t3code-oauth' again.",
      ],
    };
  }

  // Primary path: issue scoped MCP client bearer token via `t3 auth session issue --subject mcp-client`.
  if (!deps.preferOAuth && deps.which("t3")) {
    try {
      const cliArgs = [
        "auth",
        "session",
        "issue",
        "--subject",
        "mcp-client",
        "--label",
        "oa-bus",
        "--token-only",
        ...(deps.env?.T3CODE_HOME?.trim() ? ["--base-dir", t3Home] : []),
      ];
      const res = await deps.exec("t3", cliArgs);
      if (res.code === 0) {
        const token = parseCliToken(res.stdout);
        if (token) {
          const tokenEnv = inspectT3CodeTokenEnvelope(token);
          if (tokenEnv.kind === "malformed") {
            cliFailedNote =
              "The `t3` CLI returned a malformed session token instead of a valid T3 session envelope.";
          } else if (
            tokenEnv.kind === "session" &&
            tokenEnv.sub !== "mcp-client"
          ) {
            // Never persist a fresh token with a known wrong subject, even offline or if a live probe times out / returns 500.
            cliRejected = true;
            cliRejectedSubject = tokenEnv.sub;
          } else {
            const ceiling = inspectT3CodeTokenCeiling(token, "cli");
            const ceilingWarn = formatT3CodeCeilingWarning(ceiling, "cli");
            if (runtime.state === "ok") {
              const probe = await listT3CodeThreads({
                runtime: runtime.runtime,
                expectedOrigin: runtime.runtime.origin,
                token,
                fetch: t3Fetch,
              });
              if (probe.ok) {
                writeT3CodeToken(busDir, {
                  token,
                  origin: runtime.runtime.origin,
                  t3Home,
                  label: "oa-bus",
                  source: "cli",
                });
                return {
                  ok: true,
                  changed: true,
                  source: "cli",
                  ...(ceiling.state === "limited"
                    ? { limitedCeiling: ceiling.ceiling }
                    : {}),
                  notes: ceilingWarn ? [ceilingWarn] : [],
                };
              }
              if (probe.kind === "unauthorized") {
                cliRejected = true;
                cliRejectedSubject =
                  tokenEnv.kind === "session" ? tokenEnv.sub : null;
              } else {
                writeT3CodeToken(busDir, {
                  token,
                  origin: runtime.runtime.origin,
                  t3Home,
                  label: "oa-bus",
                  source: "cli",
                });
                return {
                  ok: true,
                  changed: true,
                  source: "cli",
                  ...(ceiling.state === "limited"
                    ? { limitedCeiling: ceiling.ceiling }
                    : {}),
                  notes: [
                    `Issued a T3 Code token, but could not verify it against ${runtime.runtime.origin} (${probe.message}). Run 'oa-bus doctor' to verify.`,
                    ...(ceilingWarn ? [ceilingWarn] : []),
                  ],
                };
              }
            } else {
              writeT3CodeToken(busDir, {
                token,
                t3Home,
                label: "oa-bus",
                source: "cli",
              });
              return {
                ok: true,
                changed: true,
                source: "cli",
                ...(ceiling.state === "limited"
                  ? { limitedCeiling: ceiling.ceiling }
                  : {}),
                notes: ceilingWarn ? [ceilingWarn] : [],
              };
            }
          }
        }
      } else {
        cliFailedNote =
          "The `t3` CLI failed to issue an mcp-client session token (`t3 auth session issue --subject mcp-client`).";
      }
    } catch {
      // Fall through to OAuth fallback / clear actionable note.
    }
  }

  // Fallback (or explicit --t3code-oauth) path: interactive loopback PKCE authorization_code OAuth against live T3 server.
  if (runtime.state === "ok") {
    const oauthRes = await tryMcpOAuthFallback({
      runtime: runtime.runtime,
      fetchFn: deps.fetch ?? fetch,
      openBrowser: deps.openBrowser,
      oauthTimeoutMs: deps.oauthTimeoutMs,
      // An explicit --t3code-oauth --no-open can use the printed URL.
      // Automatic setup on a headless machine must never wait for a browser.
      ...((deps.openBrowser || deps.preferOAuth) && deps.print
        ? { print: deps.print }
        : {}),
    });
    if (oauthRes.ok) {
      const oauthEnv = inspectT3CodeTokenEnvelope(oauthRes.token);
      if (
        oauthEnv.kind === "malformed" ||
        (oauthEnv.kind === "session" && oauthEnv.sub !== "mcp-client")
      ) {
        return {
          ok: false,
          changed: false,
          authFailed: true,
          notes: [
            `T3 Code OAuth returned an invalid MCP token (${oauthEnv.kind === "session" ? formatT3CodeWrongSubjectDetail(oauthEnv.sub) : "malformed session envelope"}). Re-run 'oa-bus install --t3code-oauth' or check T3 Code.`,
          ],
        };
      }
      // The callback only proves that we got a code. Verify the resulting
      // bearer with the same MCP endpoint the daemon uses before replacing it.
      const probe = await listT3CodeThreads({
        runtime: runtime.runtime,
        expectedOrigin: runtime.runtime.origin,
        token: oauthRes.token,
        fetch: t3Fetch,
      });
      if (!probe.ok) {
        const detail =
          probe.kind === "unauthorized"
            ? "T3 Code rejected the new OAuth token."
            : `Could not verify the new T3 Code token (${probe.message}).`;
        return {
          ok: false,
          changed: false,
          authFailed: true,
          notes: [
            `${detail} No token was saved. Check T3CODE_HOME and run 'oa-bus install --t3code-oauth' with a fresh code.`,
          ],
        };
      }
      // #4299: keep what T3 granted, so doctor reports it as it is.
      const access = t3codeTokenAccess(oauthRes.token, oauthRes.scope);
      writeT3CodeToken(busDir, {
        token: oauthRes.token,
        origin: runtime.runtime.origin,
        t3Home,
        label: "oa-bus",
        source: "oauth",
        ...(access ? { access } : {}),
      });
      const ceiling = inspectT3CodeTokenCeiling(
        oauthRes.token,
        "oauth",
        access,
      );
      const ceilingWarn = formatT3CodeCeilingWarning(ceiling, "oauth");
      return {
        ok: true,
        changed: true,
        source: "oauth",
        ...(ceiling.state === "limited"
          ? { limitedCeiling: ceiling.ceiling }
          : {}),
        notes: ceilingWarn ? [ceilingWarn] : [],
      };
    }
    if (
      deps.preferOAuth ||
      ["denied", "timeout", "exchange"].includes(oauthRes.reason)
    ) {
      const oauthDetail = {
        headless: "T3 Code needs an interactive browser. Omit --no-open.",
        unsupported:
          "The running T3 Code server does not offer the required OAuth endpoints. Check your T3 Code version.",
        failed:
          "T3 Code sign-in did not finish. Check that T3 Code is running.",
        denied: "T3 Code sign-in was denied.",
        timeout:
          "Timed out waiting for T3 Code approval. Close the old sign-in page.",
        exchange:
          "T3 Code could not exchange the authorization code for a bearer token.",
      }[oauthRes.reason];
      return {
        ok: false,
        changed: false,
        authFailed: deps.preferOAuth || cliRejected || existingRejected,
        notes: [
          `${oauthDetail} To try again, run 'oa-bus install --t3code-oauth' and use a fresh code.`,
        ],
      };
    }
    if (cliRejected) {
      const subjectDetail =
        cliRejectedSubject !== null && cliRejectedSubject !== "mcp-client"
          ? formatT3CodeWrongSubjectDetail(cliRejectedSubject)
          : "HTTP 401/403";
      const nextStep =
        oauthRes.reason === "headless"
          ? "Re-run 'oa-bus install --t3code-oauth' interactively to authorize via OAuth, or update `t3` / check T3CODE_HOME and restart T3 Code."
          : "Check T3CODE_HOME, restart T3 Code, and re-run 'oa-bus install'.";
      return {
        ok: false,
        changed: false,
        authFailed: true,
        notes: [
          `The running T3 Code server at ${runtime.runtime.origin} rejected the bearer token issued by 't3 auth session issue' (${subjectDetail}). ${nextStep}`,
        ],
      };
    }
    if (oauthRes.reason === "headless") {
      return {
        ok: false,
        changed: false,
        ...(existingRejected ? { authFailed: true } : {}),
        notes: [
          existingRejected
            ? `The running T3 Code server at ${runtime.runtime.origin} rejected the stored bearer token (HTTP 401/403), and it could not be replaced because interactive browser OAuth is unavailable and the \`t3\` CLI did not issue a token. Install or update the \`t3\` CLI so \`t3 auth session issue --subject mcp-client --label oa-bus --token-only\` succeeds, or re-run \`oa-bus install --t3code-oauth\` in an interactive session.`
            : `${cliFailedNote ? `${cliFailedNote} ` : ""}Could not issue a T3 Code session token: interactive browser OAuth is unavailable and the \`t3\` CLI did not issue a token. Install or update the \`t3\` CLI so \`t3 auth session issue --subject mcp-client --label oa-bus --token-only\` succeeds, or re-run \`oa-bus install --t3code-oauth\` in an interactive session.`,
        ],
      };
    }
  }

  if (cliRejected) {
    return {
      ok: false,
      changed: false,
      authFailed: true,
      notes: [
        `The \`t3\` CLI issued a token with an unsupported subject (${formatT3CodeWrongSubjectDetail(cliRejectedSubject)}), which T3 Code MCP rejects. Update T3 Code / \`t3\` CLI and re-run \`oa-bus install\`, or run \`oa-bus install --t3code-oauth\` interactively.`,
      ],
    };
  }

  return {
    ok: false,
    changed: false,
    ...(existingRejected ? { authFailed: true } : {}),
    notes: [
      existingRejected
        ? `The running T3 Code server at ${runtime.state === "ok" ? runtime.runtime.origin : "T3 Code"} rejected the stored bearer token (HTTP 401/403), and a replacement token could not be issued. Make sure T3 Code is running (or install/update the \`t3\` CLI for \`t3 auth session issue --subject mcp-client --label oa-bus --token-only\`) and re-run \`oa-bus install\`.`
        : `${cliFailedNote ? `${cliFailedNote} ` : ""}Could not issue a T3 Code session token. Make sure T3 Code is running (or install/update the \`t3\` CLI for \`t3 auth session issue --subject mcp-client --label oa-bus --token-only\`) and re-run \`oa-bus install\`.`,
    ],
  };
}

/** Cleanly removes `<busHome>/t3code-token.json` during `oa-bus uninstall`. */
export function uninstallT3Code(deps: { home: string; busHome?: string }): {
  changed: boolean;
  notes: string[];
} {
  const busDir = deps.busHome ?? join(deps.home, ".oa-bus");
  try {
    const removed = removeT3CodeToken(busDir);
    return { changed: removed, notes: [] };
  } catch (e) {
    return {
      changed: false,
      notes: [
        `Could not remove T3 Code session token: ${e instanceof Error ? e.message : String(e)}`,
      ],
    };
  }
}

export type T3CodeDoctorReport = {
  present: boolean;
  cliFound: boolean;
  t3Home: string;
  token: T3CodeTokenInspect;
  tokenCeiling?: T3CodeTokenCeiling;
  runtime: T3CodeRuntimeInspect;
  mcpAuth?:
    | {
        state: "ok";
        threadCount: number;
        /**
         * #4299: threads whose runtime mode is above the token's ceiling,
         * when the ceiling is limited and T3 named every thread's mode.
         */
        aboveCeiling?: number;
      }
    | {
        state: "unauthorized";
        message: string;
        cause?: "binding" | "subject" | "rejected";
        /** Only populated for explicit allowlisted legacy subjects (never arbitrary unverified claims). */
        tokenSubject?: string;
      }
    | { state: "unreachable"; message: string };
};

/** Inspects T3 Code token, runtime discovery, and live MCP auth for `oa-bus doctor`. */
export async function inspectT3Code(deps: {
  home: string;
  busHome?: string;
  env?: Env;
  which: (cmd: string) => boolean;
  fetch?: typeof fetch;
  isRunning?: (pid: number) => boolean;
  isListeningOnPort?: T3CodeLivenessDeps["isListeningOnPort"];
  listeningFamilies?: T3CodeLivenessDeps["listeningFamilies"];
  procStart?: (pid: number) => string | null;
  procUid?: T3CodeLivenessDeps["procUid"];
  platform?: NodeJS.Platform;
}): Promise<T3CodeDoctorReport> {
  const env = deps.env ?? {};
  const busDir = deps.busHome ?? join(deps.home, ".oa-bus");
  const t3Home = t3codeHome(deps.home, env);
  const cliFound = deps.which("t3");
  const present = hasT3Code(deps);
  const token = inspectT3CodeToken(busDir);
  const runtime = inspectT3CodeRuntime(t3Home, {
    ...(deps.isRunning !== undefined ? { isRunning: deps.isRunning } : {}),
    ...(deps.isListeningOnPort !== undefined
      ? { isListeningOnPort: deps.isListeningOnPort }
      : {}),
    ...(deps.listeningFamilies !== undefined
      ? { listeningFamilies: deps.listeningFamilies }
      : {}),
    ...(deps.procStart !== undefined ? { procStart: deps.procStart } : {}),
    ...(deps.procUid !== undefined ? { procUid: deps.procUid } : {}),
    ...(deps.platform !== undefined ? { platform: deps.platform } : {}),
  });

  let tokenCeiling: T3CodeTokenCeiling | undefined;
  let mcpAuth: T3CodeDoctorReport["mcpAuth"];
  if (token.state === "ok") {
    tokenCeiling = inspectT3CodeTokenCeiling(
      token.record.token,
      token.record.source,
      token.record.access,
    );
    const tokenEnv = inspectT3CodeTokenEnvelope(token.record.token);
    const homeCheck = verifyT3CodeTokenHome(token.record, t3Home);
    if (
      !homeCheck.ok &&
      (token.record.t3_home !== undefined || runtime.state !== "ok")
    ) {
      mcpAuth = {
        state: "unauthorized",
        message: homeCheck.reason,
        cause: "binding",
      };
    } else if (tokenEnv.kind === "session" && tokenEnv.sub !== "mcp-client") {
      mcpAuth = {
        state: "unauthorized",
        message: `T3 Code bearer token has unsupported subject (${formatT3CodeWrongSubjectDetail(tokenEnv.sub)})`,
        cause: "subject",
        ...(ALLOWLISTED_LEGACY_T3_SUBJECTS.has(tokenEnv.sub)
          ? { tokenSubject: tokenEnv.sub }
          : {}),
      };
    } else if (runtime.state === "ok") {
      const binding = verifyT3CodeTokenForRuntime(
        token.record,
        runtime.runtime,
        t3Home,
      );
      if (!binding.ok) {
        mcpAuth = {
          state: "unauthorized",
          message: binding.reason,
          cause: "binding",
        };
      } else {
        const listed = await listT3CodeThreads({
          runtime: runtime.runtime,
          expectedOrigin: token.record.origin,
          token: token.record.token,
          allPages: true,
          fetch: toT3Fetch(deps.fetch),
        });
        if (listed.ok) {
          const ceilingNow = tokenCeiling;
          const verdicts =
            ceilingNow?.state === "limited"
              ? listed.threads.map((t) =>
                  t.runtimeMode === undefined
                    ? null
                    : t3codeModeAboveCeiling(t.runtimeMode, ceilingNow.ceiling),
                )
              : [];
          const known =
            verdicts.length > 0 && verdicts.every((v) => v !== null);
          mcpAuth = {
            state: "ok",
            threadCount: listed.threads.length,
            ...(known
              ? { aboveCeiling: verdicts.filter((v) => v === true).length }
              : {}),
          };
        } else if (listed.kind === "unauthorized") {
          mcpAuth = {
            state: "unauthorized",
            message: listed.message,
            cause: "rejected",
          };
        } else {
          mcpAuth = { state: "unreachable", message: listed.message };
        }
      }
    }
  }

  return {
    present,
    cliFound,
    t3Home,
    token,
    ...(tokenCeiling ? { tokenCeiling } : {}),
    runtime,
    ...(mcpAuth ? { mcpAuth } : {}),
  };
}
