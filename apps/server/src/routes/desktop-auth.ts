import { newMachineLabel, newMachineToken } from "@oa/bus-protocol";
import {
  AUTH,
  DESKTOP_APP_FLAG,
  MCP_UNIFIED_MEMORY_FLAG,
  newId,
  newPat,
  ONBOARDING_DESKTOP_FIRST_FLAG,
  R,
  type RateKey,
  type RatePrefix,
} from "@oa/shared";
import type { Context } from "hono";
import { getCookie } from "hono/cookie";
import { z } from "zod";
import { canConnect } from "../auth/agents.js";
import {
  callerOf,
  capOfCaller,
  interactiveSession,
  isInteractiveAuthMethod,
  requireUser,
  suspendedMember,
} from "../auth/authz.js";
import { DESKTOP_TOKEN_SQL } from "../auth/desktop-token.js";
import { orgCan } from "../auth/policy.js";
import {
  isLinkOnlyProvider,
  providerGeneration,
} from "../auth/provider-sessions.js";
import {
  isSessionRevoked,
  readSession,
  type SessionProvider,
  sessionCookie,
  sessionCookieName,
  signSession,
} from "../auth/session.js";
import { busConfigRefusal } from "../bus/cap.js";
import type { Env } from "../env.js";
import { runtimeFlags } from "../flags/index.js";
import { cappedJson, readCapped } from "../http/body.js";
import { appOrigin } from "../http/errors.js";
import { type AppEnv, execCtx } from "../http/middleware.js";
import {
  checkFormCsrf,
  formCsrf,
  messagePage,
  newNonce,
  pageResponse,
  sessionUser,
} from "../http/pages.js";
import { CONSENT_TEMPLATE } from "../mcp/consent-template.js";
import { desktopMemoryCode } from "../mcp/desktop-memory.js";
import { escapeHtml, fillTemplate } from "../mcp/template.js";
import { ipKey } from "../runtime/routes.js";
import { noteMemberFirst } from "../services/analytics.js";
import { audit, auditText, userActor } from "../services/audit.js";
import {
  busOn,
  closeDesktopMachines,
  desktopMachinesOfToken,
  MAX_ACTIVE_MACHINES,
} from "../services/bus.js";
import { getSettings } from "../services/members.js";
import { getUser, getUserWithEpoch } from "../services/users.js";
import { b64urlEncode, sameKey, sha256Hex } from "../util/crypto.js";
import { utf8Decoder, utf8Encoder } from "../util/text.js";
import type { AppType } from "./index.js";

export const DESKTOP_AUTHORIZE_PATH = "/auth/desktop/authorize";
export const DESKTOP_TOKEN_PATH = "/auth/desktop/token";
/**
 * #4270: the token exchange's optional form field. Present (any value): the
 * Desktop app asks for this machine to be enrolled on the bus, under this
 * name (cleaned as the device flow cleans `machine_label`).
 */
export const DESKTOP_BUS_MACHINE_LABEL_PARAM = "bus_machine_label";

/**
 * #4270: `bus_machine` of the token exchange's answer. Exactly what the bus
 * daemon reads from `machine.json` (packages/bus-daemon/src/config.ts
 * `Config`), so the app writes it as that file: no `oa-bus install`, no
 * approval page. `machine_token` is shown once, here; only its hash is kept.
 */
export interface DesktopBusMachine {
  readonly hub: string;
  readonly machine_id: string;
  readonly label: string;
  readonly machine_token: string;
}

/**
 * #4270: `bus_machine_error` of the token exchange's answer, when a machine
 * was asked for and none was made. The sign-in itself still succeeded.
 * - `unsupported_client`: only the Desktop client enrolls a machine.
 * - `bus_off`: this instance has no bus.
 * - `plan_capped`: the member's plan allows no new bus configuration (#1299).
 * - `machine_limit`: the member is at the active machine limit.
 */
export type DesktopBusMachineError =
  | "unsupported_client"
  | "bus_off"
  | "plan_capped"
  | "machine_limit";

type DesktopClient = "desktop" | "ios";

interface ClientCopy {
  readonly name: string;
  readonly label: string;
  readonly app: string;
}

const CLIENTS: Record<DesktopClient, ClientCopy> = {
  desktop: {
    name: "Open Artifacts Desktop",
    label: "Open Artifacts Desktop",
    app: "Open Artifacts Desktop",
  },
  ios: {
    name: "Open Artifacts for iPhone",
    label: "Open Artifacts for iPhone",
    app: "the Open Artifacts app",
  },
};

function clientFromStored(raw: string | null | undefined): DesktopClient {
  return raw === "ios" ? "ios" : "desktop";
}

function restart(copy: ClientCopy): string {
  return `Start signing in again from ${copy.app}.`;
}
const CONSENT_SCOPE = "desktop-oauth";
// Server-side only. The handle binds the precise scope the person saw.
const MEMORY_CONSENT = JSON.stringify({ memory: true });
const MEMORY_ROW = `
      <li><svg viewBox="0 0 16 16"><path d="m3.5 8.5 3 3 6-7"/></svg><div><b>Read and change your private Memory</b><small>AI apps you connect can read, save and delete global and project notes.</small></div></li>`;
const CONSENT_TTL_MS = 5 * 60 * 1000;
const CODE_TTL_MS = 2 * 60 * 1000;
const HANDOFF_TTL_MS = 60 * 1000;
const HANDOFF_REDIRECT_URI = "open-artifacts://handoff";
const HANDOFF_CHALLENGE_MARKER = "handoff";
const MAX_FORM_BYTES = 8 * 1024;
const MAX_TOKEN_BODY_BYTES = 4 * 1024;
const MAX_ACTIVE_TOKENS = 50;
const MIN_LOOPBACK_PORT = 1024;
const MAX_LOOPBACK_PORT = 65535;
const CODE_CHALLENGE_RE = /^[A-Za-z0-9_-]{43}$/;
const STATE_RE = /^[A-Za-z0-9._~-]{16,128}$/;
const CODE_RE = /^[A-Za-z0-9_-]{32,128}$/;
const VERIFIER_RE = /^[A-Za-z0-9._~-]{43,128}$/;
// biome-ignore lint/suspicious/noControlCharactersInRegex: rejects control characters in redirect_uri
const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/;
// Both the exchange and on-demand enrollment require an active member's
// unrevoked Desktop token and a free machine slot at the instant of insertion.
const ENROLL_MACHINE = `insert into bus_machines
  (id, user_id, label, token_hash, created_at, desktop_token_id)
  select ?1, ?2, ?3, ?4, ?5, ?6
  where exists (select 1 from tokens t
      where t.id = ?6 and t.user_id = ?2 and t.revoked_at is null
        and t.scope = 'full' and ${DESKTOP_TOKEN_SQL})
    and not exists (select 1 from bus_machines where desktop_token_id = ?6 and revoked_at is null)
    and exists (select 1 from users u where u.id = ?2 and u.status = 'active')
    and (select count(*) from bus_machines m
      where m.user_id = ?2 and m.revoked_at is null) < ?7`;

const CONSENT_KEY = "desktop:consent:u:" satisfies RatePrefix<"desktopConsent">;
const TOKEN_KEY = "desktop:token:ip:" satisfies RatePrefix<"desktopToken">;
const HANDOFF_KEY = "desktop:handoff:u:" satisfies RatePrefix<"desktopHandoff">;

const enrollment = z
  .object({
    bus_machine_label: z.string().max(512).default("Desktop"),
    credential_sha256: z
      .string()
      .regex(/^[0-9a-f]{64}$/)
      .optional(),
  })
  .strict();

function issueMachine(env: Env, label: string): DesktopBusMachine {
  return {
    hub: appOrigin(env),
    machine_id: newId(),
    label: newMachineLabel(label),
    machine_token: newMachineToken(),
  };
}

async function enrollStatements(
  env: Env,
  machine: DesktopBusMachine,
  userId: string,
  tokenId: string,
  now: number,
  via: "desktop_sign_in" | "desktop_enroll",
) {
  return [
    env.DB.prepare(ENROLL_MACHINE).bind(
      machine.machine_id,
      userId,
      machine.label,
      await sha256Hex(machine.machine_token),
      now,
      tokenId,
      MAX_ACTIVE_MACHINES,
    ),
    audit(
      env,
      "machine.approve",
      { type: "bus_machine", id: machine.machine_id },
      userActor(userId),
      {
        detail: { label: auditText(machine.label), via, tokenId },
        when: { sql: "changes() > 0", args: [] },
      },
    ),
  ];
}

/** Recover a missing or revoked machine without repeating browser consent.
 * A local CLI credential may be reused, never adopted by the Desktop token.
 * Only this PKCE sign-in's own previous machine can be replaced. */
async function enrollDesktopMachine(c: Context<AppEnv>) {
  const user = requireUser(c);
  const input = await cappedJson(c, enrollment, MAX_TOKEN_BODY_BYTES);
  const tokenId = c.var.tokenId;
  const db = c.env.DB;
  if (
    c.var.authMethod !== "pat" ||
    c.var.tokenScope !== "full" ||
    !tokenId ||
    !(await db
      .prepare(`select 1 from tokens t where t.id=? and t.user_id=? and t.revoked_at is null
      and t.scope='full' and ${DESKTOP_TOKEN_SQL}`)
      .bind(tokenId, user.id)
      .first())
  )
    return tokenJson(403, { error: "desktop_sign_in_required" });
  if (busConfigRefusal(user)) return tokenJson(403, { error: "plan_capped" });
  if (!canAuthorizeDesktop(user))
    return tokenJson(403, { error: "access_denied" });
  if (!busOn(c.env)) return tokenJson(409, { error: "bus_off" });

  if (input.credential_sha256) {
    const current = await db
      .prepare(`select id, user_id, desktop_token_id from bus_machines
      where token_hash=? and revoked_at is null`)
      .bind(input.credential_sha256)
      .first<{
        id: string;
        user_id: string;
        desktop_token_id: string | null;
      }>();
    if (current) {
      if (current.user_id !== user.id)
        return tokenJson(409, { error: "different_account" });
      return tokenJson(200, {
        hub: appOrigin(c.env),
        current: true,
        machine_id: current.id,
        owned: current.desktop_token_id === tokenId,
      });
    }
  }

  const rl = c.env.RL_ANON;
  if (
    rl &&
    !(
      await rl.limit({
        key: `desktop:enroll:u:${user.id}` satisfies RateKey<"desktopEnroll">,
      })
    ).success
  )
    return tokenJson(429, { error: "temporarily_unavailable" });

  const previous = await desktopMachinesOfToken(c.env, user.id, tokenId);
  const now = Date.now();
  const machine = issueMachine(c.env, input.bus_machine_label);
  // One transaction. The old slot is freed even at the machine limit. A
  // concurrent winner holds a different id, so neither its row nor an
  // unrelated CLI enrollment is revoked by a late request.
  const replace = previous.flatMap((old) => [
    db
      .prepare(`update bus_machines set revoked_at=?1
      where id=?2 and user_id=?3 and desktop_token_id=?4 and revoked_at is null
        and exists (select 1 from tokens where id=?4 and user_id=?3 and revoked_at is null)
        and exists (select 1 from users where id=?3 and status='active')`)
      .bind(now, old.id, user.id, tokenId),
    audit(
      c.env,
      "machine.revoke",
      { type: "bus_machine", id: old.id },
      userActor(user.id),
      {
        detail: { label: auditText(old.label), via: "desktop_enroll", tokenId },
        when: { sql: "changes() > 0", args: [] },
      },
    ),
  ]);
  const result = await db.batch([
    ...replace,
    ...(await enrollStatements(
      c.env,
      machine,
      user.id,
      tokenId,
      now,
      "desktop_enroll",
    )),
  ]);
  if (!result[replace.length]?.meta.changes) {
    const competing = await desktopMachinesOfToken(c.env, user.id, tokenId);
    return tokenJson(409, {
      error: competing.length ? "enrollment_changed" : "machine_limit",
    });
  }
  if (previous.length) await closeDesktopMachines(c.env, user.id, previous);
  return tokenJson(200, { bus_machine: machine });
}

interface ValidatedRedirect {
  readonly href: string;
  readonly redirectHost: string;
}

/**
 * Strictly validates Desktop OAuth redirect URIs:
 * - `http://127.0.0.1:<1024..65535>/auth/callback` (no credentials/query/hash)
 * - `open-artifacts://auth/callback` (exact, no port/credentials/query/hash)
 */
export function validateDesktopRedirectUri(
  raw: string | undefined,
): ValidatedRedirect | null {
  if (!raw || CONTROL_CHAR_RE.test(raw)) return null;
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return null;
  }
  if (url.username || url.password || url.search || url.hash) return null;

  if (url.protocol === "open-artifacts:") {
    if (url.hostname !== "auth" || url.pathname !== "/callback" || url.port) {
      return null;
    }
    return {
      href: "open-artifacts://auth/callback",
      redirectHost: "open-artifacts://auth/callback",
    };
  }

  if (url.protocol === "http:") {
    if (url.hostname !== "127.0.0.1" || url.pathname !== "/auth/callback") {
      return null;
    }
    const port = Number(url.port);
    if (
      !Number.isInteger(port) ||
      port < MIN_LOOPBACK_PORT ||
      port > MAX_LOOPBACK_PORT
    ) {
      return null;
    }
    return {
      href: `http://127.0.0.1:${port}/auth/callback`,
      redirectHost: `127.0.0.1:${port}`,
    };
  }

  return null;
}

const DESKTOP_RETURN_STYLE = `:root{color-scheme:light;--bg:#eef0f3;--surface:#fff;--border:#bec4cd;--border-strong:#848b95;--text:#15181c;--text-2:#454c56;--muted:#5f6670;--accent:#2350d0;--shadow:0 1px 0 rgba(20,24,30,.04),0 0 0 1px var(--border)}@media (prefers-color-scheme:dark){:root{color-scheme:dark;--bg:#131518;--surface:#1c1f23;--border:#3b414a;--border-strong:#676e78;--text:#e9ebee;--text-2:#b7bdc6;--muted:#9097a1;--accent:#7f9cff;--shadow:0 0 0 1px var(--border)}}*{box-sizing:border-box}html,body{margin:0}body{min-height:100vh;display:flex;flex-direction:column;align-items:center;justify-content:center;padding:24px 16px;background:var(--bg);color:var(--text);font:400 14px/1.5 ui-sans-serif,system-ui,-apple-system,"Segoe UI",sans-serif;-webkit-font-smoothing:antialiased}main{width:100%;max-width:420px;background:var(--surface);border-radius:8px;box-shadow:var(--shadow);padding:28px;text-align:center}h1{margin:0 0 8px;font-size:20px;line-height:1.25;font-weight:600;letter-spacing:-.02em}p{margin:0 0 20px;color:var(--text-2)}a.btn{display:inline-flex;align-items:center;justify-content:center;height:36px;padding:0 16px;border-radius:6px;border:1px solid var(--border);background:var(--surface);color:var(--text);font:inherit;font-size:14px;font-weight:500;line-height:1;text-decoration:none}a.btn:hover{border-color:var(--border-strong)}a.btn.primary{background:var(--text);border-color:var(--text);color:var(--surface)}a.btn:focus-visible{outline:2px solid var(--accent);outline-offset:2px}.foot{margin:16px 0 0;font-size:12px;color:var(--muted)}@media (max-width:480px){main{padding:20px}a.btn{width:100%}}`;

const DESKTOP_RETURN_SCRIPT =
  'try{var a=document.getElementById("oa-open");var u=a&&a.getAttribute("href");if(u)window.location.replace(u);}catch{}';

function desktopDeepLinkCompletionPage(
  callbackUrl: string,
  outcome: "approved" | "denied",
): Response {
  const nonce = newNonce();
  const escapedHref = escapeHtml(callbackUrl);
  const heading =
    outcome === "approved" ? "Sign-in complete" : "Sign-in cancelled";
  const btnClass = outcome === "approved" ? "btn primary" : "btn";
  const html = `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex, nofollow">
<meta name="referrer" content="no-referrer">
<title>Open Artifacts Desktop</title>
<noscript><meta http-equiv="refresh" content="0;url=${escapedHref}"></noscript>
<style>${DESKTOP_RETURN_STYLE}</style>
</head>
<body>
<main>
<h1>${heading}</h1>
<p>Returning you to Open Artifacts Desktop. If the app does not open, use the button below.</p>
<a id="oa-open" class="${btnClass}" href="${escapedHref}">Open Open Artifacts</a>
<p class="foot">You can close this browser tab once the app is open.</p>
</main>
<script nonce="${nonce}">${DESKTOP_RETURN_SCRIPT}</script>
</body>
</html>`;
  return new Response(html, {
    status: 200,
    headers: {
      "content-type": "text/html; charset=utf-8",
      "cache-control": "no-store, no-cache, must-revalidate",
      "content-security-policy": `default-src 'none'; style-src 'unsafe-inline'; script-src 'nonce-${nonce}'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`,
      "x-frame-options": "DENY",
      "x-content-type-options": "nosniff",
      "referrer-policy": "no-referrer",
    },
  });
}

function redirectNoStore(location: string): Response {
  return new Response(null, {
    status: 302,
    headers: {
      location,
      "cache-control": "no-store",
    },
  });
}

function tokenJson(
  status: number,
  body: Record<string, unknown>,
  setCookie?: string,
): Response {
  const headers = new Headers({
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
    pragma: "no-cache",
  });
  if (setCookie) {
    headers.append("set-cookie", setCookie);
  }
  return new Response(JSON.stringify(body), {
    status,
    headers,
  });
}

function randomToken(): string {
  return b64urlEncode(crypto.getRandomValues(new Uint8Array(32)));
}

async function s256Challenge(verifier: string): Promise<string> {
  const digest = await crypto.subtle.digest(
    "SHA-256",
    utf8Encoder.encode(verifier),
  );
  return b64urlEncode(new Uint8Array(digest));
}

function canAuthorizeDesktop(
  user: NonNullable<ReturnType<typeof sessionUser>>,
): boolean {
  const who = callerOf(user);
  return (
    orgCan(user, "tokens.create", {
      cap: capOfCaller(who),
      suspended: suspendedMember(user),
    }) && canConnect(user)
  );
}

interface DesktopAuthRow {
  user_id: string;
  redirect_uri: string;
  code_challenge: string;
  state: string;
  session_meta?: string | null;
  client?: string | null;
}

interface DesktopSessionMeta {
  memoryConsentAt?: number;
  p: SessionProvider;
  t?: string;
  h?: string;
  g?: string;
  a?: number;
  m?: 1;
  e: number;
  s: string;
}

function canMintWebSessionProvider(
  env: Pick<Env, "ENVIRONMENT">,
  provider: string,
): provider is SessionProvider {
  return (
    provider !== "reviewer" &&
    (isInteractiveAuthMethod(provider) ||
      (env.ENVIRONMENT === "dev" &&
        (provider === "dev" || provider === "test")))
  );
}

function parseDesktopSessionMeta(
  env: Pick<Env, "ENVIRONMENT">,
  raw: string | null | undefined,
): DesktopSessionMeta | null {
  if (!raw) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return null;
  }
  const obj = parsed as Record<string, unknown>;
  if (typeof obj.p !== "string" || !canMintWebSessionProvider(env, obj.p)) {
    return null;
  }
  if (obj.t !== undefined && (typeof obj.t !== "string" || !obj.t)) return null;
  if (obj.h !== undefined && (typeof obj.h !== "string" || !obj.h)) return null;
  if (obj.g !== undefined && (typeof obj.g !== "string" || !obj.g)) return null;
  if (
    obj.a !== undefined &&
    (typeof obj.a !== "number" || !Number.isFinite(obj.a))
  ) {
    return null;
  }
  if (obj.m !== undefined && obj.m !== 1) return null;
  if (typeof obj.e !== "number" || !Number.isSafeInteger(obj.e) || obj.e < 0) {
    return null;
  }
  if (typeof obj.s !== "string" || !obj.s) return null;

  return {
    p: obj.p,
    ...(typeof obj.memoryConsentAt === "number" &&
    Number.isSafeInteger(obj.memoryConsentAt) &&
    obj.memoryConsentAt > 0
      ? { memoryConsentAt: obj.memoryConsentAt }
      : {}),
    ...(obj.t !== undefined ? { t: obj.t } : {}),
    ...(obj.p === "google" && obj.h !== undefined ? { h: obj.h } : {}),
    ...(isLinkOnlyProvider(obj.p) && obj.g !== undefined ? { g: obj.g } : {}),
    ...(obj.a !== undefined ? { a: obj.a } : {}),
    ...(obj.m === 1 ? { m: 1 as const } : {}),
    e: obj.e,
    s: obj.s,
  };
}

/**
 * Mounts `/auth/desktop/authorize` (GET/POST) and `/auth/desktop/token` (POST).
 * All routes are gated fail-closed by Quonfig flag `desktop.app` via `ROUTE_POLICY`.
 * #4270: the exchange also enrolls the machine on the bus when the Desktop app
 * asks (`bus_machine_label`), answering `bus_machine` or `bus_machine_error`.
 * Reuses `CONSENT_TEMPLATE` verbatim (DoR: `design/screens/oauth-consent.html`, Task D4).
 */
/**
 * #5851: Mints a short-lived (60s), single-use handoff code for an active
 * interactive browser session so clicking "Open in Desktop" lands directly
 * in the signed-in Desktop workspace without a double login.
 * Gated fail-closed behind `desktop.app` AND `onboarding.desktop_first`.
 */
async function createDesktopHandoff(c: Context<AppEnv>) {
  const secFetchSite = c.req.header("sec-fetch-site");
  const reqOrigin = c.req.header("origin");
  if (
    secFetchSite === "cross-site" ||
    (reqOrigin !== undefined && reqOrigin !== appOrigin(c.env))
  ) {
    return tokenJson(403, { error: "access_denied" });
  }

  const user = requireUser(c);
  if (
    c.req.header("authorization") !== undefined ||
    !interactiveSession(c) ||
    !canAuthorizeDesktop(user)
  ) {
    return tokenJson(403, { error: "access_denied" });
  }

  const rl = c.env.RL_ANON;
  if (
    rl &&
    !(
      await rl.limit({
        key: HANDOFF_KEY + user.id,
      })
    ).success
  ) {
    return tokenJson(429, { error: "temporarily_unavailable" });
  }

  const now = Date.now();
  const browserSession = await readSession(
    c.env,
    getCookie(c, sessionCookieName(c.env)),
    now,
  );
  if (
    !browserSession ||
    browserSession.uid !== user.id ||
    !canMintWebSessionProvider(c.env, browserSession.p)
  ) {
    return tokenJson(403, { error: "access_denied" });
  }
  const meta: DesktopSessionMeta = {
    p: browserSession.p,
    ...(browserSession.t !== undefined ? { t: browserSession.t } : {}),
    ...(browserSession.p === "google" && browserSession.h !== undefined
      ? { h: browserSession.h }
      : {}),
    ...(browserSession.g !== undefined ? { g: browserSession.g } : {}),
    ...(browserSession.a !== undefined ? { a: browserSession.a } : {}),
    ...(browserSession.m === 1 ? { m: 1 as const } : {}),
    e: browserSession.e,
    s: browserSession.sid,
  };
  const sessionMetaJson = JSON.stringify(meta);

  const code = randomToken();
  const codeHash = await sha256Hex(code);
  const expiresAt = now + HANDOFF_TTL_MS;
  await c.env.DB.batch([
    c.env.DB.prepare(
      "delete from desktop_auth_codes where expires_at <= ?",
    ).bind(now),
    c.env.DB.prepare(
      `insert into desktop_auth_codes
        (token_hash, kind, user_id, redirect_uri, code_challenge, state, created_at, expires_at, session_meta, client)
       values (?1, 'code', ?2, ?3, ?4, '', ?5, ?6, ?7, 'desktop')`,
    ).bind(
      codeHash,
      user.id,
      HANDOFF_REDIRECT_URI,
      HANDOFF_CHALLENGE_MARKER,
      now,
      expiresAt,
      sessionMetaJson,
    ),
  ]);

  return tokenJson(200, {
    code,
    origin: appOrigin(c.env),
    expiresAt: new Date(expiresAt).toISOString(),
  });
}

export function mountDesktopAuth(app: AppType): void {
  app.post(R.desktopEnrollMachine, enrollDesktopMachine);
  app.post(R.desktopHandoff, createDesktopHandoff);
  app.get(DESKTOP_AUTHORIZE_PATH, async (c: Context<AppEnv>) => {
    const responseType = c.req.query("response_type");
    const codeChallengeMethod = c.req.query("code_challenge_method");
    const codeChallenge = c.req.query("code_challenge") ?? "";
    const state = c.req.query("state") ?? "";
    const redirect = validateDesktopRedirectUri(c.req.query("redirect_uri"));
    const clientParam = c.req.query("client");
    const clientValid =
      clientParam === undefined ||
      clientParam === "desktop" ||
      clientParam === "ios";
    const client: DesktopClient = clientParam === "ios" ? "ios" : "desktop";
    const copy = CLIENTS[client];

    if (
      !clientValid ||
      responseType !== "code" ||
      codeChallengeMethod !== "S256" ||
      !CODE_CHALLENGE_RE.test(codeChallenge) ||
      !STATE_RE.test(state) ||
      !redirect
    ) {
      return messagePage(
        `Can't connect ${copy.name}`,
        `Invalid sign-in parameters. ${restart(copy)}`,
        400,
      );
    }

    const url = new URL(c.req.url);
    const here = `${url.pathname}${url.search}`;
    const loginUrl = `${AUTH.login}?next=${encodeURIComponent(here)}`;
    const user = sessionUser(c);
    if (!user) {
      return redirectNoStore(loginUrl);
    }

    if (!canAuthorizeDesktop(user)) {
      return messagePage(
        `Can't connect ${copy.name}`,
        "Ask an admin of this workspace for member access, then try connecting again.",
        403,
      );
    }

    const rl = c.env.RL_ANON;
    if (rl && !(await rl.limit({ key: CONSENT_KEY + user.id })).success) {
      return messagePage(
        "Too many requests",
        `Wait a minute, then start signing in again from ${copy.app}.`,
        429,
      );
    }

    const now = Date.now();
    const handle = randomToken();
    const handleHash = await sha256Hex(handle);
    // Hosted signup already supplies the custom-scheme Desktop callback.
    // Older loopback clients and iOS continue to see the original scopes.
    const memory =
      client === "desktop" &&
      (c.req.query("memory") === "1" ||
        redirect.href === "open-artifacts://auth/callback");

    await c.env.DB.batch([
      c.env.DB.prepare(
        "delete from desktop_auth_codes where expires_at <= ?",
      ).bind(now),
      c.env.DB.prepare(
        `insert into desktop_auth_codes
          (token_hash, kind, user_id, redirect_uri, code_challenge, state, created_at, expires_at, client, session_meta)
         values (?1, 'consent', ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)`,
      ).bind(
        handleHash,
        user.id,
        redirect.href,
        codeChallenge,
        state,
        now,
        now + CONSENT_TTL_MS,
        client,
        memory ? MEMORY_CONSENT : null,
      ),
    ]);

    const [csrfToken, settings] = await Promise.all([
      formCsrf(c.env, CONSENT_SCOPE, user.id, handle),
      getSettings(c.env),
    ]);

    // Verbatim reuse of CONSENT_TEMPLATE (DoR: design/screens/oauth-consent.html, Task D4).
    const page = fillTemplate(
      CONSENT_TEMPLATE,
      {
        client_name: copy.name,
        redirect_host: redirect.redirectHost,
        user_email: user.email,
        instance_name: settings.name,
        instance_host: c.env.APP_HOST,
        form_action: DESKTOP_AUTHORIZE_PATH,
        csrf_token: csrfToken,
        request_id: handle,
        switch_url: loginUrl,
      },
      { desktop_memory: memory ? MEMORY_ROW : "" },
    );
    return pageResponse(page, 200);
  });

  app.post(DESKTOP_AUTHORIZE_PATH, async (c: Context<AppEnv>) => {
    if (c.req.header("sec-fetch-site") === "cross-site") {
      return messagePage(
        `Can't connect ${CLIENTS.desktop.name}`,
        "Cross-site request.",
        403,
      );
    }

    const user = sessionUser(c);
    if (!user) {
      return messagePage(
        "Logged out",
        "Your session ended. Start signing in again from Open Artifacts Desktop.",
        401,
      );
    }

    let rawBody: Uint8Array;
    try {
      rawBody = await readCapped(c, MAX_FORM_BYTES);
    } catch {
      return messagePage(
        `Can't connect ${CLIENTS.desktop.name}`,
        "Invalid form.",
        400,
      );
    }

    const params = new URLSearchParams(utf8Decoder.decode(rawBody));
    const handle = params.get("request") ?? "";
    const csrf = params.get("csrf") ?? "";
    const decision = params.get("decision") ?? "";

    if (
      !handle ||
      !(await checkFormCsrf(c.env, CONSENT_SCOPE, user.id, handle, csrf))
    ) {
      return messagePage(
        "This page expired",
        "Start signing in again from Open Artifacts Desktop.",
        403,
      );
    }

    const now = Date.now();
    const handleHash = await sha256Hex(handle);
    const pending = await c.env.DB.prepare(
      `delete from desktop_auth_codes
       where token_hash = ?1 and kind = 'consent' and user_id = ?2 and expires_at > ?3
       returning user_id, redirect_uri, code_challenge, state, client, session_meta`,
    )
      .bind(handleHash, user.id, now)
      .first<DesktopAuthRow>();

    if (!pending) {
      return messagePage(
        "This page expired",
        "Start signing in again from Open Artifacts Desktop.",
        403,
      );
    }

    const client = clientFromStored(pending.client);
    const copy = CLIENTS[client];
    const renderDesktopDeepLinkPage =
      client === "desktop" &&
      pending.redirect_uri === "open-artifacts://auth/callback";

    if (decision !== "approve") {
      const callbackUrl = `${pending.redirect_uri}?error=access_denied&state=${encodeURIComponent(pending.state)}`;
      return renderDesktopDeepLinkPage
        ? desktopDeepLinkCompletionPage(callbackUrl, "denied")
        : redirectNoStore(callbackUrl);
    }

    const freshUser = await getUser(c.env, user.id);
    if (!freshUser) {
      return messagePage(
        "Logged out",
        `Your session ended. ${restart(copy)}`,
        401,
      );
    }
    if (!canAuthorizeDesktop(freshUser)) {
      return messagePage(
        `Can't connect ${copy.name}`,
        "Ask an admin of this workspace for member access, then try connecting again.",
        403,
      );
    }

    let sessionMetaJson: string | null = null;
    if (c.req.header("authorization") === undefined) {
      const browserSession = await readSession(
        c.env,
        getCookie(c, sessionCookieName(c.env)),
        now,
      );
      if (
        browserSession &&
        browserSession.uid === freshUser.id &&
        canMintWebSessionProvider(c.env, browserSession.p)
      ) {
        const meta: DesktopSessionMeta = {
          p: browserSession.p,
          ...(pending.client === "desktop" &&
          pending.session_meta === MEMORY_CONSENT
            ? { memoryConsentAt: now }
            : {}),
          ...(browserSession.t !== undefined ? { t: browserSession.t } : {}),
          ...(browserSession.p === "google" && browserSession.h !== undefined
            ? { h: browserSession.h }
            : {}),
          ...(browserSession.g !== undefined ? { g: browserSession.g } : {}),
          ...(browserSession.a !== undefined ? { a: browserSession.a } : {}),
          ...(browserSession.m === 1 ? { m: 1 as const } : {}),
          e: browserSession.e,
          s: browserSession.sid,
        };
        sessionMetaJson = JSON.stringify(meta);
      }
    }

    const code = randomToken();
    const codeHash = await sha256Hex(code);
    await c.env.DB.prepare(
      `insert into desktop_auth_codes
        (token_hash, kind, user_id, redirect_uri, code_challenge, state, created_at, expires_at, session_meta, client)
       values (?1, 'code', ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)`,
    )
      .bind(
        codeHash,
        freshUser.id,
        pending.redirect_uri,
        pending.code_challenge,
        pending.state,
        now,
        now + CODE_TTL_MS,
        sessionMetaJson,
        pending.client ?? null,
      )
      .run();

    const callbackUrl = `${pending.redirect_uri}?code=${encodeURIComponent(code)}&state=${encodeURIComponent(pending.state)}`;
    return renderDesktopDeepLinkPage
      ? desktopDeepLinkCompletionPage(callbackUrl, "approved")
      : redirectNoStore(callbackUrl);
  });

  app.post(DESKTOP_TOKEN_PATH, async (c: Context<AppEnv>) => {
    const rl = c.env.RL_ANON;
    const ip = ipKey(c.req.header("cf-connecting-ip") ?? "") ?? "unknown";
    if (rl && !(await rl.limit({ key: TOKEN_KEY + ip })).success) {
      return tokenJson(429, { error: "temporarily_unavailable" });
    }

    let rawBody: Uint8Array;
    try {
      rawBody = await readCapped(c, MAX_TOKEN_BODY_BYTES);
    } catch {
      return tokenJson(400, { error: "invalid_request" });
    }

    const params = new URLSearchParams(utf8Decoder.decode(rawBody));
    const grantType = params.get("grant_type");
    const code = params.get("code") ?? "";
    const codeVerifier = params.get("code_verifier") ?? "";
    const redirect = validateDesktopRedirectUri(
      params.get("redirect_uri") ?? undefined,
    );
    // #4270: null when the app did not ask for a bus machine.
    const busMachineLabel = params.get(DESKTOP_BUS_MACHINE_LABEL_PARAM);

    const isHandoff = grantType === "handoff_code";
    if (isHandoff) {
      if (!CODE_RE.test(code)) {
        return tokenJson(400, { error: "invalid_request" });
      }
    } else if (
      grantType !== "authorization_code" ||
      !CODE_RE.test(code) ||
      !VERIFIER_RE.test(codeVerifier) ||
      !redirect
    ) {
      return tokenJson(400, { error: "invalid_request" });
    }

    const now = Date.now();
    const codeHash = await sha256Hex(code);

    // Atomically consume the single-use code BEFORE checking verifier/redirect
    // so any failed attempt burns the code and blocks brute-force or replay.
    const row = isHandoff
      ? await c.env.DB.prepare(
          `delete from desktop_auth_codes
           where token_hash = ?1 and kind = 'code' and redirect_uri = ?2 and code_challenge = ?3 and expires_at > ?4
           returning user_id, redirect_uri, code_challenge, state, session_meta, client`,
        )
          .bind(codeHash, HANDOFF_REDIRECT_URI, HANDOFF_CHALLENGE_MARKER, now)
          .first<DesktopAuthRow>()
      : await c.env.DB.prepare(
          `delete from desktop_auth_codes
           where token_hash = ?1 and kind = 'code' and expires_at > ?2
           returning user_id, redirect_uri, code_challenge, state, session_meta, client`,
        )
          .bind(codeHash, now)
          .first<DesktopAuthRow>();

    if (!row) {
      return tokenJson(400, { error: "invalid_grant" });
    }

    if (!isHandoff) {
      const computedChallenge = await s256Challenge(codeVerifier);
      const challengeMatches = await sameKey(
        computedChallenge,
        row.code_challenge,
      );
      if (
        !redirect ||
        row.redirect_uri !== redirect.href ||
        !challengeMatches
      ) {
        return tokenJson(400, { error: "invalid_grant" });
      }
    }

    const userWithEpoch = await getUserWithEpoch(c.env, row.user_id, {
      cookie: true,
    });
    const user = userWithEpoch?.user ?? null;
    if (!user || !userWithEpoch || !canAuthorizeDesktop(user)) {
      return tokenJson(403, { error: "access_denied" });
    }

    const flags = await runtimeFlags(c.env, user, execCtx(c), {
      allowStale: false,
      only: isHandoff
        ? [DESKTOP_APP_FLAG, ONBOARDING_DESKTOP_FIRST_FLAG]
        : [DESKTOP_APP_FLAG],
    });
    if (
      flags[DESKTOP_APP_FLAG] !== true ||
      (isHandoff && flags[ONBOARDING_DESKTOP_FIRST_FLAG] !== true)
    ) {
      return tokenJson(404, { error: "not_found" });
    }

    const client = clientFromStored(row.client);
    const tokenLabel = CLIENTS[client].label;
    const tokenId = newId();
    const pat = newPat();
    const patHash = await sha256Hex(pat);

    // #4270 (product ruling of 2026-12-13): signing in to Open Artifacts
    // Desktop enrolls this machine on the bus. The person just approved this
    // app in their browser session, and only the app that started that
    // sign-in holds the PKCE verifier, so the exchange stands in for the
    // /bus/approve page. The machine is tied to the token minted here:
    // revoking that token (sign-out) revokes it (routes/tokens.ts).
    let busMachine: DesktopBusMachine | undefined;
    let busMachineError: DesktopBusMachineError | undefined;
    if (busMachineLabel !== null) {
      if (client !== "desktop") busMachineError = "unsupported_client";
      else if (!busOn(c.env)) busMachineError = "bus_off";
      else if (busConfigRefusal(user)) busMachineError = "plan_capped";
      else busMachine = issueMachine(c.env, busMachineLabel);
    }

    const [insertRes, , machineRes] = await c.env.DB.batch([
      c.env.DB.prepare(
        `insert into tokens (id, user_id, label, token_hash, created_at, scope, desktop_client)
         select ?1, ?2, ?3, ?4, ?5, 'full', ?7
         where (select count(*) from tokens where user_id = ?2 and revoked_at is null) < ?6
           and exists (select 1 from users where id = ?2 and status = 'active')`,
      ).bind(
        tokenId,
        user.id,
        tokenLabel,
        patHash,
        now,
        MAX_ACTIVE_TOKENS,
        client,
      ),
      audit(
        c.env,
        "token.create",
        { type: "token", id: tokenId },
        userActor(user.id),
        {
          detail: { label: tokenLabel, scope: "full" },
          when: { sql: "changes() > 0", args: [] },
        },
      ),
      ...(busMachine
        ? await enrollStatements(
            c.env,
            busMachine,
            user.id,
            tokenId,
            now,
            "desktop_sign_in",
          )
        : []),
    ]);

    if (!insertRes || insertRes.meta.changes === 0) {
      const stillActive = await getUser(c.env, user.id);
      if (!stillActive) {
        return tokenJson(403, { error: "access_denied" });
      }
      return tokenJson(409, {
        error: "token_limit_reached",
        error_description: `At most ${MAX_ACTIVE_TOKENS} active tokens; revoke one in Settings first.`,
      });
    }

    // The token was made and the member is active (the same batch), so a
    // machine insert that made no row was stopped by the cap.
    if (busMachine && !machineRes?.meta.changes) {
      busMachine = undefined;
      busMachineError = "machine_limit";
    }

    let webSessionSetCookie: string | undefined;
    const sessionMeta = parseDesktopSessionMeta(c.env, row.session_meta);
    if (sessionMeta) {
      try {
        const generationOk =
          !isLinkOnlyProvider(sessionMeta.p) ||
          (sessionMeta.g !== undefined &&
            sessionMeta.g === (await providerGeneration(c.env, sessionMeta.p)));
        const epochOk = sessionMeta.e === userWithEpoch.sessionEpoch;
        const notRevoked = !(await isSessionRevoked(c.env, sessionMeta.s));
        if (generationOk && epochOk && notRevoked) {
          const webSession = await signSession(c.env, user.id, now, {
            provider: sessionMeta.p,
            epoch: userWithEpoch.sessionEpoch,
            ...(sessionMeta.g !== undefined
              ? { linkGeneration: sessionMeta.g }
              : {}),
            ...(sessionMeta.t !== undefined ? { tenant: sessionMeta.t } : {}),
            ...(sessionMeta.h !== undefined ? { hd: sessionMeta.h } : {}),
            ...(sessionMeta.a !== undefined ? { authAt: sessionMeta.a } : {}),
            ...(sessionMeta.m === 1 ? { rowCode: true } : {}),
          });
          webSessionSetCookie = sessionCookie(webSession, c.env);
        }
      } catch {
        // Fail closed on disabled link-only provider / invalid session meta:
        // return the minted PAT without emitting a web session cookie.
      }
    }

    // #6135: When mcp.unified_memory is ON, Private Memory is unified into /mcp
    // so Desktop sign-in no longer mints a separate "Open Artifacts Desktop Memory"
    // OAuth grant. When OFF, preserve the existing Desktop Memory code exchange.
    const unifiedMemory = (
      await runtimeFlags(c.env, user, execCtx(c), {
        only: [MCP_UNIFIED_MEMORY_FLAG],
      })
    )[MCP_UNIFIED_MEMORY_FLAG];
    const memory =
      !unifiedMemory &&
      client === "desktop" &&
      webSessionSetCookie &&
      sessionMeta?.memoryConsentAt &&
      params.get("memory") === "1"
        ? await desktopMemoryCode(
            c.env,
            user.id,
            tokenId,
            row.code_challenge,
            sessionMeta.memoryConsentAt,
          ).catch(() => null)
        : undefined;

    // Only the successful, single-use Desktop exchange counts. iOS shares
    // this endpoint. Old Desktop clients without an OS report "unknown".
    if (client === "desktop")
      void noteMemberFirst(
        c.env,
        user.id,
        {
          event: "desktop_signed_in",
          os: params.get("os"),
        },
        execCtx(c),
      );
    return tokenJson(
      200,
      {
        token_type: "Bearer",
        session_token: pat,
        access_token: pat,
        token_id: tokenId,
        ...(memory !== undefined ? { memory_oauth: memory } : {}),
        ...(busMachine ? { bus_machine: busMachine } : {}),
        ...(busMachineError ? { bus_machine_error: busMachineError } : {}),
      },
      webSessionSetCookie,
    );
  });
}
