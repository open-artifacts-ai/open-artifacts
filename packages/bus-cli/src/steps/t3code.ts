import { lstatSync } from "node:fs";
import { join } from "node:path";
import {
  t3codeHome as daemonT3CodeHome,
  inspectT3CodeRuntime,
  inspectT3CodeToken,
  isLoopbackT3Origin,
  listT3CodeThreads,
  removeT3CodeToken,
  type T3CodeFetch,
  type T3CodeRuntimeInspect,
  type T3CodeServerRuntime,
  type T3CodeTokenInspect,
  writeT3CodeToken,
} from "@oa/bus-daemon";
import type { Env } from "../term.ts";
import type { Exec } from "./adapters.ts";

/** Resolves `$T3CODE_HOME` (default `~/.t3`). */
export const t3codeHome = (home: string, env: Env = {}): string =>
  daemonT3CodeHome(env, home);

/** True if `t3` CLI is on PATH or `<T3CODE_HOME>` exists on disk. */
export function hasT3Code(deps: {
  home: string;
  which: (cmd: string) => boolean;
  env?: Env;
}): boolean {
  if (deps.which("t3")) return true;
  try {
    lstatSync(t3codeHome(deps.home, deps.env ?? {}));
    return true;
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

export type T3CodeInstallDeps = {
  home: string;
  busHome?: string;
  env?: Env;
  which: (cmd: string) => boolean;
  exec: Exec;
  fetch?: typeof fetch;
  isRunning?: (pid: number) => boolean;
};

export type T3CodeInstallResult = {
  ok: boolean;
  changed: boolean;
  source?: "cli" | "oauth" | "existing";
  notes: string[];
};

const toT3Fetch = (fn?: typeof fetch): T3CodeFetch | undefined =>
  fn
    ? async (url, init) => {
        const res = await fn(url, init);
        return {
          ok: res.ok,
          status: res.status,
          type: res.type,
          headers: res.headers,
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

/**
 * Fallback MCP OAuth token issuance against `${runtime.origin}/mcp` when the
 * `t3` CLI binary is absent or failed to issue a session token.
 * Strictly loopback-only (`redirect: "manual"`), never leaks tokens into logs.
 */
async function tryMcpOAuthFallback(opts: {
  runtime: T3CodeServerRuntime;
  fetchFn: typeof fetch;
}): Promise<string | null> {
  const { runtime, fetchFn } = opts;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 5_000);
  timer.unref();

  try {
    // 1. Discover OAuth metadata from well-known MCP endpoints on the same loopback origin.
    let tokenEndpoint: string | null = null;
    let registrationEndpoint: string | null = null;

    for (const path of [
      "/.well-known/oauth-authorization-server",
      "/.well-known/oauth-protected-resource",
    ]) {
      const metaRes = await fetchFn(`${runtime.origin}${path}`, {
        method: "GET",
        headers: { Accept: "application/json" },
        redirect: "manual",
        signal: controller.signal,
      }).catch(() => undefined);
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

      const te = safeLoopbackEndpoint(meta.token_endpoint, runtime);
      if (te) tokenEndpoint = te;
      const re = safeLoopbackEndpoint(meta.registration_endpoint, runtime);
      if (re) registrationEndpoint = re;

      // Protected resource metadata may point to an authorization_servers entry on loopback.
      if (
        !tokenEndpoint &&
        Array.isArray(meta.authorization_servers) &&
        typeof meta.authorization_servers[0] === "string"
      ) {
        const authServer = isLoopbackT3Origin(
          meta.authorization_servers[0],
          runtime.port,
        );
        if (authServer === runtime.origin) {
          const asRes = await fetchFn(
            `${authServer}/.well-known/oauth-authorization-server`,
            {
              method: "GET",
              headers: { Accept: "application/json" },
              redirect: "manual",
              signal: controller.signal,
            },
          ).catch(() => undefined);
          if (asRes?.ok) {
            const asMeta = (await asRes.json().catch(() => null)) as Record<
              string,
              unknown
            > | null;
            if (asMeta) {
              tokenEndpoint =
                safeLoopbackEndpoint(asMeta.token_endpoint, runtime) ??
                tokenEndpoint;
              registrationEndpoint =
                safeLoopbackEndpoint(asMeta.registration_endpoint, runtime) ??
                registrationEndpoint;
            }
          }
        }
      }
      if (tokenEndpoint) break;
    }

    if (!tokenEndpoint) return null;

    // 2. Dynamic client registration if advertised on loopback.
    let clientId = "oa-bus";
    let clientSecret: string | undefined;
    if (registrationEndpoint) {
      const regRes = await fetchFn(registrationEndpoint, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json",
        },
        body: JSON.stringify({
          client_name: "oa-bus",
          grant_types: ["client_credentials"],
          token_endpoint_auth_method: "client_secret_post",
        }),
        redirect: "manual",
        signal: controller.signal,
      }).catch(() => undefined);
      if (regRes?.ok) {
        const reg = (await regRes.json().catch(() => null)) as Record<
          string,
          unknown
        > | null;
        if (typeof reg?.client_id === "string" && reg.client_id) {
          clientId = reg.client_id;
        }
        if (typeof reg?.client_secret === "string" && reg.client_secret) {
          clientSecret = reg.client_secret;
        }
      }
    }

    // 3. Exchange for a scoped local session access token.
    const form = new URLSearchParams({
      grant_type: "client_credentials",
      client_id: clientId,
      ...(clientSecret ? { client_secret: clientSecret } : {}),
      resource: runtime.mcpUrl,
    });
    const tokRes = await fetchFn(tokenEndpoint, {
      method: "POST",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
        Accept: "application/json",
      },
      body: form.toString(),
      redirect: "manual",
      signal: controller.signal,
    }).catch(() => undefined);
    if (
      !tokRes ||
      !tokRes.ok ||
      (tokRes.status >= 300 && tokRes.status < 400)
    ) {
      return null;
    }
    const tokBody = (await tokRes.json().catch(() => null)) as Record<
      string,
      unknown
    > | null;
    if (typeof tokBody?.access_token === "string") {
      return parseCliToken(tokBody.access_token);
    }
    return null;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Wires T3 Code authentication during `oa-bus install`:
 * - Keeps an existing valid `0600` token (verifying against a live server when
 *   running, re-issuing automatically if revoked with HTTP 401/403).
 * - Primary issuance: `t3 auth session issue --label oa-bus --token-only`.
 * - Fallback issuance: loopback MCP OAuth against `${origin}/mcp`.
 * - Stores the token mode `0600` in `<busHome>/t3code-token.json`, never in
 *   logs or any harness config file.
 */
export async function installT3Code(
  deps: T3CodeInstallDeps,
): Promise<T3CodeInstallResult> {
  const busDir = deps.busHome ?? join(deps.home, ".oa-bus");
  const t3Home = t3codeHome(deps.home, deps.env ?? {});
  const runtime = inspectT3CodeRuntime(t3Home, { isRunning: deps.isRunning });
  const existing = inspectT3CodeToken(busDir);
  const t3Fetch = toT3Fetch(deps.fetch);

  if (existing.state === "ok") {
    if (runtime.state !== "ok") {
      return { ok: true, changed: false, source: "existing", notes: [] };
    }
    const probe = await listT3CodeThreads({
      runtime: runtime.runtime,
      token: existing.record.token,
      fetch: t3Fetch,
    });
    if (probe.ok || probe.kind !== "unauthorized") {
      return { ok: true, changed: false, source: "existing", notes: [] };
    }
    // Existing token was revoked (401/403): fall through to re-issue.
  }

  // Primary path: issue scoped bearer token via `t3 auth session issue`.
  if (deps.which("t3")) {
    try {
      const res = await deps.exec("t3", [
        "auth",
        "session",
        "issue",
        "--label",
        "oa-bus",
        "--token-only",
      ]);
      if (res.code === 0) {
        const token = parseCliToken(res.stdout);
        if (token) {
          writeT3CodeToken(busDir, {
            token,
            origin: runtime.state === "ok" ? runtime.runtime.origin : undefined,
            label: "oa-bus",
            source: "cli",
          });
          return { ok: true, changed: true, source: "cli", notes: [] };
        }
      }
    } catch {
      // Fall through to OAuth fallback / clear actionable note.
    }
  }

  // Fallback path: loopback MCP OAuth against live T3 Code server.
  if (runtime.state === "ok") {
    const oauthToken = await tryMcpOAuthFallback({
      runtime: runtime.runtime,
      fetchFn: deps.fetch ?? fetch,
    });
    if (oauthToken) {
      writeT3CodeToken(busDir, {
        token: oauthToken,
        origin: runtime.runtime.origin,
        label: "oa-bus",
        source: "oauth",
      });
      return { ok: true, changed: true, source: "oauth", notes: [] };
    }
  }

  return {
    ok: false,
    changed: false,
    notes: [
      "Could not issue a T3 Code session token. Make sure T3 Code is running (or `t3` CLI is available) and re-run `oa-bus install`.",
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
  runtime: T3CodeRuntimeInspect;
  mcpAuth?:
    | { state: "ok"; threadCount: number }
    | { state: "unauthorized"; message: string }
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
}): Promise<T3CodeDoctorReport> {
  const env = deps.env ?? {};
  const busDir = deps.busHome ?? join(deps.home, ".oa-bus");
  const t3Home = t3codeHome(deps.home, env);
  const cliFound = deps.which("t3");
  const present = hasT3Code(deps);
  const token = inspectT3CodeToken(busDir);
  const runtime = inspectT3CodeRuntime(t3Home, { isRunning: deps.isRunning });

  let mcpAuth: T3CodeDoctorReport["mcpAuth"];
  if (runtime.state === "ok" && token.state === "ok") {
    const listed = await listT3CodeThreads({
      runtime: runtime.runtime,
      token: token.record.token,
      fetch: toT3Fetch(deps.fetch),
    });
    if (listed.ok) {
      mcpAuth = { state: "ok", threadCount: listed.threads.length };
    } else if (listed.kind === "unauthorized") {
      mcpAuth = { state: "unauthorized", message: listed.message };
    } else {
      mcpAuth = { state: "unreachable", message: listed.message };
    }
  }

  return {
    present,
    cliFound,
    t3Home,
    token,
    runtime,
    ...(mcpAuth ? { mcpAuth } : {}),
  };
}
