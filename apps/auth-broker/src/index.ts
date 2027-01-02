// Hosted auth broker (P2 T11): Sign in with Google for every hosted install
// through ONE multi-tenant Google client. Stateless. It holds the Google client
// secret and nothing that can sign for an install:
// - GET  /google/authorize  install → Google, with the install's own nonce and
//   PKCE challenge, and a signed broker state naming the install.
// - GET  /google/callback   Google → the install's registered origin only.
// - POST /google/redeem     the install (Ed25519-signed, within 60 s) trades
//   the code for Google's raw ID token, returned unmodified. It sends back the
//   broker state with H(client nonce || challenge), which must match. The install
//   verifies it itself (signature, aud, its nonce, hd); the broker never
//   vouches for anyone.
import {
  APPLE_AUTHORIZE_URL,
  APPLE_ISSUER,
  APPLE_TOKEN_URL,
  type AppleClientSecretSpec,
  type BrokerSignInProvider,
  brokerNonce,
  CONNECTOR_CALLBACK_PATH,
  CONNECTOR_OAUTH_SPECS,
  connectorBrokerPaths,
  connectorBrokerStateDomain,
  flowHash,
  GITHUB_AUTHORIZE_URL,
  GITHUB_EMAILS_URL,
  GITHUB_TOKEN_URL,
  GITHUB_USER_URL,
  GOOGLE_AUTHORIZE_URL,
  GOOGLE_TOKEN_URL,
  isBrokerSignInProvider,
  isPlatformPrincipalId,
  isStaticOAuthConnectorPreset,
  MICROSOFT_AUTHORIZE_URL,
  MICROSOFT_TOKEN_URL,
  parseGithubProfile,
  SILENT_TICKET_MAX_LEN,
  type StaticOAuthConnectorPreset,
  safeExtraAuthorizeParams,
  signAppleClientSecret,
  signInBrokerPaths,
  signInBrokerStateDomain,
  verifyBrokerTicket,
  verifySilentTicket,
} from "@oa/auth-core";
import {
  ASSERTION_SKEW_MS,
  type BrokerState,
  badFlow,
  boundedText,
  json,
  installLimited as limitInstall,
  ipLimited as limitIp,
  logger,
  MAX_BODY,
  notFound,
  fixedOrigin as originOf,
  rateKeyOf,
  readState as readSigned,
  refused,
  s256,
  same,
  signState as signSigned,
  staleAssertion,
  verifyAssertion,
  verifyState as verifySigned,
} from "@oa/broker-core";
import { lookupInstall } from "./registry.js";

export interface Env {
  BROKER_REGISTRY: KVNamespace;
  GOOGLE_CLIENT_ID: string;
  GOOGLE_CLIENT_SECRET: string;
  /**
   * The broker's fixed public origin (https://auth.<hosted>). redirect_uri is
   * always built from this var, never from the request Host: the one URI
   * registered with Google must not move with a forged or proxied Host header.
   */
  BROKER_ORIGIN: string;
  /** HMAC key for the broker's own state parameter (32+ chars). */
  BROKER_STATE_KEY: string;
  /** Per-IP and per-install rate limits; unbound means fail closed (503). */
  RL_BROKER_IP?: RateLimit;
  RL_BROKER_INSTALL?: RateLimit;
  /** Optional static OAuth app credentials for non-DCR MCP connector presets (#5474, #6066). */
  GITHUB_MCP_CLIENT_ID?: string;
  GITHUB_MCP_CLIENT_SECRET?: string;
  SLACK_MCP_CLIENT_ID?: string;
  SLACK_MCP_CLIENT_SECRET?: string;
  GOOGLE_MCP_CLIENT_ID?: string;
  GOOGLE_MCP_CLIENT_SECRET?: string;
  /** Optional sign-in OAuth/OIDC credentials for GitHub, Microsoft, and Apple (#3087). */
  GITHUB_CLIENT_ID?: string;
  GITHUB_CLIENT_SECRET?: string;
  MICROSOFT_CLIENT_ID?: string;
  MICROSOFT_CLIENT_SECRET?: string;
  APPLE_CLIENT_ID?: string;
  APPLE_TEAM_ID?: string;
  APPLE_KEY_ID?: string;
  APPLE_PRIVATE_KEY?: string;
  APPLE_CLIENT_SECRET?: string;
}

// Responses, logging, the signed state, rate limits and the install
// assertion are @oa/broker-core's, shared with the directory broker.
const STATE_TTL_MS = 10 * 60_000;
const REDEEM_PATH = "/google/redeem";
/** S256 of 32 bytes, base64url: exactly what the installs generate. */
const CHALLENGE_RE = /^[A-Za-z0-9_-]{43}$/;
const enc = new TextEncoder();
const log = logger("broker");

/**
 * The broker state binds the exact flow: install, the install's client state,
 * H(client nonce || code challenge), and a short expiry. A state minted for
 * one nonce/challenge pair can't be replayed for another. Sign-in states are
 * MACed over the payload alone (no domain), as in P2.
 */
const signState = (env: Env, st: BrokerState) =>
  signSigned(env.BROKER_STATE_KEY, st);
const readState = (env: Env, v: string, now: number) =>
  readSigned(env.BROKER_STATE_KEY, v, now);

/** The fixed public origin, or null when BROKER_ORIGIN is missing/invalid. */
const fixedOrigin = (env: Env) => originOf(env.BROKER_ORIGIN);

const callbackUrl = (origin: string) => `${origin}/google/callback`;

const limits = (env: Env) => ({
  ip: env.RL_BROKER_IP,
  install: env.RL_BROKER_INSTALL,
});
const ipLimited = (env: Env, req: Request) => limitIp(limits(env), req, log);
/**
 * Per-install buckets, one per route (review item 24): the unauthenticated
 * authorize can't drain the signed redeem's bucket, so a few IPs naming an
 * install (its id is public in /healthz) can't block its sign-ins. The
 * directory broker scopes its routes the same way.
 */
const installLimited = (env: Env, install: string, scope: string) =>
  limitInstall(limits(env), install, log, scope);

/**
 * The ticket's expected Google sub, or null (fall back to the picker). The
 * ticket verifies against the i00000signup registry keys, for this install
 * and this install's registered origin.
 */
async function silentSubOf(
  env: Env,
  q: URLSearchParams,
  install: string,
  entry: { origin: string },
  now: number,
): Promise<string | null> {
  const t = q.get("silent") ?? "";
  if (!t || t.length > SILENT_TICKET_MAX_LEN) return null;
  const signup = await lookupInstall(env.BROKER_REGISTRY, "i00000signup", now);
  if (!signup) return null;
  const v = await verifySilentTicket(
    signup.keys,
    t,
    { install, aud: entry.origin },
    now,
  );
  return v?.sub ?? null;
}

/** The `sub` claim of a Google ID token, read without verifying (see redeem). */
function tokenSub(idToken: string): string | null {
  try {
    const p = idToken.split(".")[1] ?? "";
    const raw = atob(p.replace(/-/g, "+").replace(/_/g, "/"));
    const sub = (JSON.parse(raw) as { sub?: unknown }).sub;
    return typeof sub === "string" ? sub : null;
  } catch {
    return null;
  }
}

async function authorize(
  req: Request,
  env: Env,
  now: number,
): Promise<Response> {
  const q = new URL(req.url).searchParams;
  const install = q.get("install") ?? "";
  const state = q.get("state") ?? "";
  const nonce = q.get("nonce") ?? "";
  const challenge = q.get("code_challenge") ?? "";
  if (
    !state ||
    !nonce ||
    !CHALLENGE_RE.test(challenge) ||
    state.length > 512 ||
    nonce.length > 512
  )
    return notFound();
  const origin = fixedOrigin(env);
  if (!origin)
    return (
      log("authorize", "misconfigured"), json({ error: "server_error" }, 500)
    );
  const limited = await ipLimited(env, req);
  if (limited) return limited;
  const entry = await lookupInstall(env.BROKER_REGISTRY, install, now);
  if (!entry) return log("authorize", "unknown_install"), notFound();
  // Platform principals (the Provisioning API's admin sign-in, design v7
  // 4.3): a ticket signed by the entry's key over this flow, checked before
  // the install bucket, so nobody can drain it and lock the admin out.
  const platform = isPlatformPrincipalId(install);
  if (
    platform &&
    !(await verifyBrokerTicket(
      entry.keys,
      q.get("ticket") ?? "",
      { install, state, challenge },
      now,
    ))
  )
    return log("authorize", "bad_ticket"), notFound();
  // A ticket is still anonymous (anyone may start a sign-in) and replayable
  // until exp, so a platform principal's authorize bucket is per client
  // (rateKeyOf, IPv6 by /64), never one shared bucket: replays drain only
  // the replayer's own key and the admin's sign-in stays open.
  const busy = await installLimited(
    env,
    install,
    platform ? `authorize:${rateKeyOf(req)}` : "authorize",
  );
  if (busy) return busy;
  // Silent sign-in (#2026): prompt=none + login_hint only for a ticket the
  // sign-up host signed for exactly this install and its registered origin,
  // unexpired, and never on a break-glass (reauth) flow. Anything else is
  // today's account picker.
  const reauth = q.get("reauth") === "1";
  const silentSub =
    !platform && !reauth
      ? await silentSubOf(env, q, install, entry, now)
      : null;
  const u = new URL(GOOGLE_AUTHORIZE_URL);
  u.search = new URLSearchParams({
    client_id: env.GOOGLE_CLIENT_ID,
    redirect_uri: callbackUrl(origin),
    response_type: "code",
    scope: "openid email profile",
    state: await signState(env, {
      i: install,
      s: state,
      h: await flowHash(nonce, challenge),
      exp: now + STATE_TTL_MS,
      ...(silentSub ? { u: silentSub } : {}),
    }),
    // One Google client, one redirect URI: bind the nonce to this install so
    // a token minted through another install can never redeem here. The
    // install keeps `nonce` itself and recomputes this for verification.
    nonce: await brokerNonce(install, nonce),
    code_challenge: challenge,
    code_challenge_method: "S256",
    prompt: silentSub ? "none" : "select_account",
    ...(silentSub ? { login_hint: silentSub } : {}),
    ...(entry.domains?.[0] ? { hd: entry.domains[0] } : {}),
    // The install's break-glass sign-in (P3 T18): Google must
    // re-authenticate; the install checks auth_time.
    ...(reauth ? { max_age: "0" } : {}),
  }).toString();
  log("authorize", "ok");
  return Response.redirect(u.toString(), 302);
}

async function callback(
  req: Request,
  env: Env,
  now: number,
): Promise<Response> {
  const q = new URL(req.url).searchParams;
  const raw = q.get("state") ?? "";
  const st = await readState(env, raw, now);
  // A late return (Google sat open past STATE_TTL_MS) carries a state this
  // broker signed: send the user back to their install's sign-in, not a raw
  // 404. Forgeries still 404, and an expired state never carries a code on.
  const late = st ? null : await verifySigned(env.BROKER_STATE_KEY, raw);
  const flow = st ?? late;
  if (!flow) return log("callback", "bad_state"), notFound();
  const entry = await lookupInstall(env.BROKER_REGISTRY, flow.i, now);
  if (!entry) return log("callback", "unknown_install"), notFound();
  // Only the registry decides where the user goes next.
  const to = new URL("/auth/callback/google", entry.origin);
  const code = late ? null : q.get("code");
  const error = q.get("error");
  if (late) to.searchParams.set("error", "expired");
  else if (code) to.searchParams.set("code", code);
  else
    to.searchParams.set(
      "error",
      error && /^[a-z_]{1,64}$/.test(error) ? error : "access_denied",
    );
  to.searchParams.set("state", flow.s);
  // Back at redeem, with the install's H(nonce || challenge) to match.
  if (!late) to.searchParams.set("bstate", raw);
  log("callback", late ? "expired" : code ? "ok" : "idp_error");
  return new Response(null, {
    status: 302,
    headers: {
      location: to.toString(),
      "cache-control": "no-store",
      "referrer-policy": "no-referrer",
    },
  });
}

type Redeem = {
  install: string;
  code: string;
  verifier: string;
  ts: number;
  /** The broker state this flow's callback carried. */
  bstate: string;
  /** H(client nonce || challenge), recomputed by the install. */
  h: string;
};

async function readBoundedBody(req: Request): Promise<string | null> {
  try {
    return await boundedText(req, MAX_BODY);
  } catch {
    return null;
  }
}

async function redeem(req: Request, env: Env, now: number): Promise<Response> {
  const kid = req.headers.get("x-oa-kid") ?? "";
  const sig = req.headers.get("x-oa-sig") ?? "";
  const text = await readBoundedBody(req);
  if (text === null) return refused();
  let body: Redeem;
  try {
    body = JSON.parse(text) as Redeem;
  } catch {
    return refused();
  }
  if (
    typeof body?.install !== "string" ||
    typeof body.code !== "string" ||
    typeof body.verifier !== "string" ||
    typeof body.ts !== "number" ||
    typeof body.bstate !== "string" ||
    typeof body.h !== "string"
  )
    return refused();
  const origin = fixedOrigin(env);
  if (!origin)
    return log("redeem", "misconfigured"), json({ error: "server_error" }, 500);
  // A platform principal's redeem arrives over the gate (no
  // cf-connecting-ip), so its IP key is the one shared `gate:<id>` bucket,
  // and the Provisioning API signs anyone's callback (4.3): charging it
  // before the flow check would let junk bstates lock the admin out. That
  // redeem is charged per flow below instead; every other caller (a public
  // one naming a platform id included) pays its IP bucket first.
  const platform = isPlatformPrincipalId(body.install);
  const gated = platform && rateKeyOf(req).startsWith("gate:");
  if (gated) {
    if (!env.RL_BROKER_IP || !env.RL_BROKER_INSTALL)
      return log("rate_limit", "unbound"), json({ error: "unavailable" }, 503);
  } else {
    const limited = await ipLimited(env, req);
    if (limited) return limited;
  }
  const entry = await lookupInstall(env.BROKER_REGISTRY, body.install, now);
  if (!entry) return log("redeem", "unknown_install"), refused();
  // The kid must be one of this install's keys AND derive from its x. The
  // signature covers method, path, kid and body: a valid redeem can't be
  // transplanted to another route or replayed under another key id.
  if (!(await verifyAssertion(entry, REDEEM_PATH, kid, text, sig)))
    return log("redeem", "bad_signature"), refused();
  if (Math.abs(now - body.ts) > ASSERTION_SKEW_MS)
    return log("redeem", "stale"), staleAssertion();
  // The broker state must be this install's, unexpired, and bind the flow
  // the install holds: H(client nonce || challenge), compared in constant time.
  // Checked before the install bucket, so a bad flow charges nothing.
  const st = await readState(env, body.bstate, now);
  if (
    !st ||
    st.i !== body.install ||
    !same(enc.encode(st.h), enc.encode(body.h))
  )
    return log("redeem", "bad_flow"), badFlow();
  // A platform principal's redeem is signed by the Provisioning API for
  // anyone's callback (design v7 4.3), so its bucket is per flow: replaying
  // one flow (anyone may start one) never drains the admin's. The flow is
  // its state, which the ticket binds (authorize).
  const busy = await installLimited(
    env,
    body.install,
    platform ? `redeem:${st.s}` : "redeem",
  );
  if (busy) return busy;

  const res = await fetch(GOOGLE_TOKEN_URL, {
    method: "POST",
    headers: {
      "content-type": "application/x-www-form-urlencoded",
      accept: "application/json",
    },
    body: new URLSearchParams({
      grant_type: "authorization_code",
      code: body.code,
      redirect_uri: callbackUrl(origin),
      client_id: env.GOOGLE_CLIENT_ID,
      client_secret: env.GOOGLE_CLIENT_SECRET,
      code_verifier: body.verifier,
    }),
    redirect: "manual",
  }).catch(() => null);
  if (!res?.ok) {
    await res?.body?.cancel();
    return (
      log("redeem", "exchange_failed"), json({ error: "exchange_failed" }, 400)
    );
  }
  const out = (await res.json().catch(() => null)) as {
    id_token?: unknown;
  } | null;
  if (typeof out?.id_token !== "string")
    return (
      log("redeem", "no_id_token"), json({ error: "exchange_failed" }, 400)
    );
  // A silent flow relays only the signed ticket's expected Google sub. This
  // filters Google's raw token (fetched straight from Google over TLS); the
  // broker still vouches for nobody and the install verifies the token itself.
  if (st.u !== undefined && tokenSub(out.id_token) !== st.u)
    return (
      log("redeem", "silent_sub_mismatch"), json({ error: "sub_mismatch" }, 403)
    );
  log("redeem", "ok");
  return json({ id_token: out.id_token });
}

const nonEmpty = (v: string | undefined): v is string =>
  typeof v === "string" && v.trim() !== "";

const UPSTREAM_TIMEOUT_MS = 10_000;
const APPLE_CALLBACK_MAX_BODY = 32_768;

type SignInProviderCreds =
  | { provider: "github"; clientId: string; clientSecret: string }
  | { provider: "microsoft"; clientId: string; clientSecret: string }
  | { provider: "apple"; clientId: string; secret: AppleClientSecretSpec };

function signInCreds(
  env: Env,
  provider: BrokerSignInProvider,
): SignInProviderCreds | null {
  if (provider === "github") {
    if (!nonEmpty(env.GITHUB_CLIENT_ID) || !nonEmpty(env.GITHUB_CLIENT_SECRET))
      return null;
    return {
      provider: "github",
      clientId: env.GITHUB_CLIENT_ID.trim(),
      clientSecret: env.GITHUB_CLIENT_SECRET,
    };
  }
  if (provider === "microsoft") {
    if (
      !nonEmpty(env.MICROSOFT_CLIENT_ID) ||
      !nonEmpty(env.MICROSOFT_CLIENT_SECRET)
    )
      return null;
    return {
      provider: "microsoft",
      clientId: env.MICROSOFT_CLIENT_ID.trim(),
      clientSecret: env.MICROSOFT_CLIENT_SECRET,
    };
  }
  if (!nonEmpty(env.APPLE_CLIENT_ID)) return null;
  const clientId = env.APPLE_CLIENT_ID.trim();
  if (
    nonEmpty(env.APPLE_TEAM_ID) &&
    nonEmpty(env.APPLE_KEY_ID) &&
    nonEmpty(env.APPLE_PRIVATE_KEY)
  ) {
    return {
      provider: "apple",
      clientId,
      secret: {
        kind: "jwt",
        teamId: env.APPLE_TEAM_ID.trim(),
        keyId: env.APPLE_KEY_ID.trim(),
        privateKey: env.APPLE_PRIVATE_KEY,
      },
    };
  }
  if (nonEmpty(env.APPLE_CLIENT_SECRET)) {
    return {
      provider: "apple",
      clientId,
      secret: { kind: "static", value: env.APPLE_CLIENT_SECRET },
    };
  }
  return null;
}

const noStoreRedirect = (location: string, status: 302 | 303 = 302) =>
  new Response(null, {
    status,
    headers: {
      location,
      "cache-control": "no-store",
      "referrer-policy": "no-referrer",
    },
  });

async function signInAuthorize(
  req: Request,
  env: Env,
  provider: BrokerSignInProvider,
  now: number,
): Promise<Response> {
  const q = new URL(req.url).searchParams;
  const install = q.get("install") ?? "";
  const state = q.get("state") ?? "";
  const nonce = q.get("nonce") ?? "";
  const challenge = q.get("code_challenge") ?? "";
  if (
    !state ||
    !nonce ||
    !CHALLENGE_RE.test(challenge) ||
    state.length > 512 ||
    nonce.length > 512 ||
    isPlatformPrincipalId(install)
  )
    return notFound();
  const origin = fixedOrigin(env);
  if (!origin)
    return (
      log(`signin_${provider}_authorize`, "misconfigured"),
      json({ error: "server_error" }, 500)
    );
  const limited = await ipLimited(env, req);
  if (limited) return limited;
  const entry = await lookupInstall(env.BROKER_REGISTRY, install, now);
  if (!entry)
    return log(`signin_${provider}_authorize`, "unknown_install"), notFound();
  const paths = signInBrokerPaths(provider);
  const creds = signInCreds(env, provider);
  if (!creds) {
    const to = new URL(paths.installCallback, entry.origin);
    to.searchParams.set("error", "not_configured");
    to.searchParams.set("state", state);
    log(`signin_${provider}_authorize`, "not_configured");
    return noStoreRedirect(to.toString(), 302);
  }
  const busy = await installLimited(
    env,
    install,
    `signin:${provider}:authorize`,
  );
  if (busy) return busy;

  const domain = signInBrokerStateDomain(provider);
  const bstate = await signSigned(
    env.BROKER_STATE_KEY,
    {
      i: install,
      s: state,
      h: await flowHash(nonce, challenge),
      c: challenge,
      exp: now + STATE_TTL_MS,
    },
    domain,
  );
  const reauth = q.get("reauth") === "1";
  let u: URL;
  if (provider === "github") {
    u = new URL(GITHUB_AUTHORIZE_URL);
    u.search = new URLSearchParams({
      client_id: creds.clientId,
      redirect_uri: `${origin}${paths.callback}`,
      scope: "read:user user:email",
      state: bstate,
      code_challenge: challenge,
      code_challenge_method: "S256",
    }).toString();
  } else if (provider === "microsoft") {
    u = new URL(MICROSOFT_AUTHORIZE_URL);
    u.search = new URLSearchParams({
      client_id: creds.clientId,
      redirect_uri: `${origin}${paths.callback}`,
      response_type: "code",
      scope: "openid email profile",
      state: bstate,
      nonce: await brokerNonce(install, nonce),
      code_challenge: challenge,
      code_challenge_method: "S256",
      prompt: reauth ? "login" : "select_account",
      ...(reauth ? { max_age: "0" } : {}),
    }).toString();
  } else {
    u = new URL(APPLE_AUTHORIZE_URL);
    u.search = new URLSearchParams({
      client_id: creds.clientId,
      redirect_uri: `${origin}${paths.callback}`,
      response_type: "code",
      response_mode: "form_post",
      scope: "name email",
      state: bstate,
      nonce: await brokerNonce(install, nonce),
      code_challenge: challenge,
      code_challenge_method: "S256",
      ...(reauth ? { max_age: "0" } : {}),
    }).toString();
  }
  log(`signin_${provider}_authorize`, "ok");
  return noStoreRedirect(u.toString(), 302);
}

async function relaySignInCallback(
  params: URLSearchParams,
  env: Env,
  provider: BrokerSignInProvider,
  status: 302 | 303,
  now: number,
): Promise<Response> {
  const raw = params.get("state") ?? "";
  const domain = signInBrokerStateDomain(provider);
  const st = await readSigned(env.BROKER_STATE_KEY, raw, now, domain);
  const late = st
    ? null
    : await verifySigned(env.BROKER_STATE_KEY, raw, domain);
  const flow = st ?? late;
  if (!flow) return log(`signin_${provider}_callback`, "bad_state"), notFound();
  const entry = await lookupInstall(env.BROKER_REGISTRY, flow.i, now);
  if (!entry)
    return log(`signin_${provider}_callback`, "unknown_install"), notFound();
  const paths = signInBrokerPaths(provider);
  const to = new URL(paths.installCallback, entry.origin);
  const code = late ? null : params.get("code");
  const error = params.get("error");
  if (late) to.searchParams.set("error", "expired");
  else if (code) to.searchParams.set("code", code);
  else
    to.searchParams.set(
      "error",
      error && /^[a-z_]{1,64}$/.test(error) ? error : "access_denied",
    );
  to.searchParams.set("state", flow.s);
  if (!late) to.searchParams.set("bstate", raw);
  log(
    `signin_${provider}_callback`,
    late ? "expired" : code ? "ok" : "idp_error",
  );
  return noStoreRedirect(to.toString(), status);
}

async function signInCallback(
  req: Request,
  env: Env,
  provider: Exclude<BrokerSignInProvider, "apple">,
  now: number,
): Promise<Response> {
  return relaySignInCallback(
    new URL(req.url).searchParams,
    env,
    provider,
    302,
    now,
  );
}

async function appleCallback(
  req: Request,
  env: Env,
  now: number,
): Promise<Response> {
  const reqOrigin = req.headers.get("origin");
  if (reqOrigin !== null && reqOrigin !== APPLE_ISSUER) {
    await req.body?.cancel();
    return (
      log("signin_apple_callback", "bad_origin"),
      json({ error: "forbidden" }, 403)
    );
  }
  const ct = req.headers.get("content-type") ?? "";
  if (!/^application\/x-www-form-urlencoded(\s*;|$)/i.test(ct)) {
    await req.body?.cancel();
    return (
      log("signin_apple_callback", "bad_content_type"),
      json({ error: "bad_request" }, 400)
    );
  }
  let rawBody: string | null;
  try {
    rawBody = await boundedText(req, APPLE_CALLBACK_MAX_BODY);
  } catch {
    return (
      log("signin_apple_callback", "bad_body"),
      json({ error: "bad_request" }, 400)
    );
  }
  if (rawBody === null)
    return (
      log("signin_apple_callback", "too_large"),
      json({ error: "too_large" }, 413)
    );
  // Apple form_post carries code + state (and optional id_token / user). Only
  // code, state, and error are relayed; id_token is always fetched server-side
  // at APPLE_TOKEN_URL during /apple/redeem.
  return relaySignInCallback(
    new URLSearchParams(rawBody),
    env,
    "apple",
    303,
    now,
  );
}

const githubApiHeaders = (token: string) => ({
  authorization: `Bearer ${token}`,
  accept: "application/vnd.github+json",
  "user-agent": "open-artifacts",
  "x-github-api-version": "2022-11-28",
});

async function signInRedeem(
  req: Request,
  env: Env,
  provider: BrokerSignInProvider,
  now: number,
): Promise<Response> {
  const kid = req.headers.get("x-oa-kid") ?? "";
  const sig = req.headers.get("x-oa-sig") ?? "";
  const text = await readBoundedBody(req);
  if (text === null) return refused();
  let body: Redeem;
  try {
    body = JSON.parse(text) as Redeem;
  } catch {
    return refused();
  }
  if (
    typeof body?.install !== "string" ||
    typeof body.code !== "string" ||
    typeof body.verifier !== "string" ||
    typeof body.ts !== "number" ||
    typeof body.bstate !== "string" ||
    typeof body.h !== "string" ||
    isPlatformPrincipalId(body.install)
  )
    return refused();
  const origin = fixedOrigin(env);
  if (!origin)
    return (
      log(`signin_${provider}_redeem`, "misconfigured"),
      json({ error: "server_error" }, 500)
    );
  const limited = await ipLimited(env, req);
  if (limited) return limited;
  const entry = await lookupInstall(env.BROKER_REGISTRY, body.install, now);
  if (!entry)
    return log(`signin_${provider}_redeem`, "unknown_install"), refused();
  const paths = signInBrokerPaths(provider);
  if (!(await verifyAssertion(entry, paths.redeem, kid, text, sig)))
    return log(`signin_${provider}_redeem`, "bad_signature"), refused();
  if (Math.abs(now - body.ts) > ASSERTION_SKEW_MS)
    return log(`signin_${provider}_redeem`, "stale"), staleAssertion();
  const creds = signInCreds(env, provider);
  if (!creds)
    return (
      log(`signin_${provider}_redeem`, "not_configured"),
      json({ error: "not_configured" }, 503)
    );
  const domain = signInBrokerStateDomain(provider);
  const st = await readSigned(env.BROKER_STATE_KEY, body.bstate, now, domain);
  if (
    !st ||
    st.i !== body.install ||
    !st.c ||
    !same(enc.encode(st.h), enc.encode(body.h)) ||
    !same(enc.encode(st.c), enc.encode(await s256(body.verifier)))
  )
    return log(`signin_${provider}_redeem`, "bad_flow"), badFlow();
  const busy = await installLimited(
    env,
    body.install,
    `signin:${provider}:redeem`,
  );
  if (busy) return busy;

  const redirectUri = `${origin}${paths.callback}`;

  if (creds.provider === "github") {
    const tokenRes = await fetch(GITHUB_TOKEN_URL, {
      method: "POST",
      headers: {
        "content-type": "application/x-www-form-urlencoded",
        accept: "application/json",
      },
      body: new URLSearchParams({
        client_id: creds.clientId,
        client_secret: creds.clientSecret,
        code: body.code,
        redirect_uri: redirectUri,
        code_verifier: body.verifier,
      }),
      redirect: "manual",
      signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS),
    }).catch(() => null);
    if (!tokenRes?.ok) {
      await tokenRes?.body?.cancel();
      return (
        log("signin_github_redeem", "exchange_failed"),
        json({ error: "exchange_failed" }, 400)
      );
    }
    const tokenOut = (await tokenRes.json().catch(() => null)) as {
      access_token?: unknown;
      error?: unknown;
    } | null;
    if (
      tokenOut?.error ||
      typeof tokenOut?.access_token !== "string" ||
      !tokenOut.access_token
    )
      return (
        log("signin_github_redeem", "exchange_failed"),
        json({ error: "exchange_failed" }, 400)
      );
    const headers = githubApiHeaders(tokenOut.access_token);
    const [userResult, emailsResult] = await Promise.allSettled([
      fetch(GITHUB_USER_URL, {
        headers,
        redirect: "manual",
        signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS),
      }),
      fetch(GITHUB_EMAILS_URL, {
        headers,
        redirect: "manual",
        signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS),
      }),
    ]);
    if (
      userResult.status !== "fulfilled" ||
      emailsResult.status !== "fulfilled"
    ) {
      if (userResult.status === "fulfilled")
        await userResult.value.body?.cancel();
      if (emailsResult.status === "fulfilled")
        await emailsResult.value.body?.cancel();
      return (
        log("signin_github_redeem", "profile_fetch_failed"),
        json({ error: "exchange_failed" }, 400)
      );
    }
    const userRes = userResult.value;
    const emailsRes = emailsResult.value;
    if (!userRes.ok || !emailsRes.ok) {
      await userRes.body?.cancel();
      await emailsRes.body?.cancel();
      return (
        log("signin_github_redeem", "profile_http_error"),
        json({ error: "exchange_failed" }, 400)
      );
    }
    const [userJsonResult, emailsJsonResult] = await Promise.allSettled([
      userRes.json(),
      emailsRes.json(),
    ]);
    if (
      userJsonResult.status !== "fulfilled" ||
      emailsJsonResult.status !== "fulfilled"
    )
      return (
        log("signin_github_redeem", "profile_bad_json"),
        json({ error: "exchange_failed" }, 400)
      );
    const parsed = parseGithubProfile(
      userJsonResult.value,
      emailsJsonResult.value,
    );
    if (!parsed.ok) {
      log(
        "signin_github_redeem",
        parsed.reason === "email_unverified"
          ? "email_unverified"
          : "bad_profile",
      );
      return json(
        {
          error:
            parsed.reason === "email_unverified"
              ? "email_unverified"
              : "exchange_failed",
        },
        400,
      );
    }
    log("signin_github_redeem", "ok");
    return json(parsed.profile);
  }

  let tokenUrl: string;
  let clientSecret: string;
  if (creds.provider === "microsoft") {
    tokenUrl = MICROSOFT_TOKEN_URL;
    clientSecret = creds.clientSecret;
  } else {
    tokenUrl = APPLE_TOKEN_URL;
    try {
      clientSecret = await signAppleClientSecret(creds.clientId, creds.secret);
    } catch {
      return (
        log("signin_apple_redeem", "client_secret_error"),
        json({ error: "server_error" }, 500)
      );
    }
  }

  const res = await fetch(tokenUrl, {
    method: "POST",
    headers: {
      "content-type": "application/x-www-form-urlencoded",
      accept: "application/json",
    },
    body: new URLSearchParams({
      grant_type: "authorization_code",
      code: body.code,
      redirect_uri: redirectUri,
      client_id: creds.clientId,
      client_secret: clientSecret,
      code_verifier: body.verifier,
    }),
    redirect: "manual",
    signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS),
  }).catch(() => null);
  if (!res?.ok) {
    await res?.body?.cancel();
    return (
      log(`signin_${provider}_redeem`, "exchange_failed"),
      json({ error: "exchange_failed" }, 400)
    );
  }
  const out = (await res.json().catch(() => null)) as {
    id_token?: unknown;
  } | null;
  if (typeof out?.id_token !== "string" || !out.id_token)
    return (
      log(`signin_${provider}_redeem`, "no_id_token"),
      json({ error: "exchange_failed" }, 400)
    );
  log(`signin_${provider}_redeem`, "ok");
  return json({ id_token: out.id_token });
}

function connectorCreds(
  env: Env,
  preset: StaticOAuthConnectorPreset,
): { clientId: string; clientSecret: string } | null {
  const spec = CONNECTOR_OAUTH_SPECS[preset];
  const clientId = env[spec.clientIdVar];
  const clientSecret = env[spec.clientSecretVar];
  if (!nonEmpty(clientId) || !nonEmpty(clientSecret)) return null;
  return { clientId: clientId.trim(), clientSecret };
}

function sanitizeOAuthTokens(raw: unknown): Record<string, unknown> | null {
  if (!raw || typeof raw !== "object") return null;
  const o = raw as Record<string, unknown>;
  if (o.ok === false || typeof o.access_token !== "string" || !o.access_token)
    return null;
  const out: Record<string, unknown> = {
    access_token: o.access_token,
    token_type:
      typeof o.token_type === "string" && o.token_type
        ? o.token_type
        : "bearer",
  };
  if (typeof o.expires_in === "number" && Number.isFinite(o.expires_in))
    out.expires_in = o.expires_in;
  if (typeof o.refresh_token === "string" && o.refresh_token)
    out.refresh_token = o.refresh_token;
  if (typeof o.scope === "string" && o.scope) out.scope = o.scope;
  return out;
}

async function connectorAuthorize(
  req: Request,
  env: Env,
  preset: StaticOAuthConnectorPreset,
  now: number,
): Promise<Response> {
  const q = new URL(req.url).searchParams;
  const install = q.get("install") ?? "";
  const state = q.get("state") ?? "";
  const nonce = q.get("nonce") ?? "";
  const challenge = q.get("code_challenge") ?? "";
  if (
    !state ||
    !nonce ||
    !CHALLENGE_RE.test(challenge) ||
    state.length > 512 ||
    nonce.length > 512 ||
    isPlatformPrincipalId(install)
  )
    return notFound();
  const origin = fixedOrigin(env);
  if (!origin)
    return (
      log(`connector_${preset}_authorize`, "misconfigured"),
      json({ error: "server_error" }, 500)
    );
  const limited = await ipLimited(env, req);
  if (limited) return limited;
  const entry = await lookupInstall(env.BROKER_REGISTRY, install, now);
  if (!entry)
    return log(`connector_${preset}_authorize`, "unknown_install"), notFound();
  const creds = connectorCreds(env, preset);
  if (!creds) {
    const to = new URL(CONNECTOR_CALLBACK_PATH, entry.origin);
    to.searchParams.set("error", "not_configured");
    to.searchParams.set("state", state);
    log(`connector_${preset}_authorize`, "not_configured");
    return new Response(null, {
      status: 302,
      headers: {
        location: to.toString(),
        "cache-control": "no-store",
        "referrer-policy": "no-referrer",
      },
    });
  }
  const busy = await installLimited(
    env,
    install,
    `connector:${preset}:authorize`,
  );
  if (busy) return busy;
  const spec = CONNECTOR_OAUTH_SPECS[preset];
  const paths = connectorBrokerPaths(preset);
  const domain = connectorBrokerStateDomain(preset);
  const u = new URL(spec.authorizeUrl);
  u.search = new URLSearchParams({
    ...safeExtraAuthorizeParams(spec.extraAuthorizeParams),
    client_id: creds.clientId,
    redirect_uri: `${origin}${paths.callback}`,
    response_type: "code",
    scope: spec.scopes,
    state: await signSigned(
      env.BROKER_STATE_KEY,
      {
        i: install,
        s: state,
        h: await flowHash(nonce, challenge),
        c: challenge,
        exp: now + STATE_TTL_MS,
      },
      domain,
    ),
    code_challenge: challenge,
    code_challenge_method: "S256",
  }).toString();
  log(`connector_${preset}_authorize`, "ok");
  return Response.redirect(u.toString(), 302);
}

async function connectorCallback(
  req: Request,
  env: Env,
  preset: StaticOAuthConnectorPreset,
  now: number,
): Promise<Response> {
  const q = new URL(req.url).searchParams;
  const raw = q.get("state") ?? "";
  const domain = connectorBrokerStateDomain(preset);
  const st = await readSigned(env.BROKER_STATE_KEY, raw, now, domain);
  const late = st
    ? null
    : await verifySigned(env.BROKER_STATE_KEY, raw, domain);
  const flow = st ?? late;
  if (!flow)
    return log(`connector_${preset}_callback`, "bad_state"), notFound();
  const entry = await lookupInstall(env.BROKER_REGISTRY, flow.i, now);
  if (!entry)
    return log(`connector_${preset}_callback`, "unknown_install"), notFound();
  const to = new URL(CONNECTOR_CALLBACK_PATH, entry.origin);
  const code = late ? null : q.get("code");
  const error = q.get("error");
  if (late) to.searchParams.set("error", "expired");
  else if (code) to.searchParams.set("code", code);
  else
    to.searchParams.set(
      "error",
      error && /^[a-z_]{1,64}$/.test(error) ? error : "access_denied",
    );
  to.searchParams.set("state", flow.s);
  if (!late) to.searchParams.set("bstate", raw);
  log(
    `connector_${preset}_callback`,
    late ? "expired" : code ? "ok" : "idp_error",
  );
  return new Response(null, {
    status: 302,
    headers: {
      location: to.toString(),
      "cache-control": "no-store",
      "referrer-policy": "no-referrer",
    },
  });
}

type ConnectorRedeemBody = {
  install: string;
  code: string;
  verifier: string;
  ts: number;
  bstate: string;
  h: string;
};

async function connectorRedeem(
  req: Request,
  env: Env,
  preset: StaticOAuthConnectorPreset,
  now: number,
): Promise<Response> {
  const kid = req.headers.get("x-oa-kid") ?? "";
  const sig = req.headers.get("x-oa-sig") ?? "";
  const text = await req.text();
  if (text.length > MAX_BODY) return refused();
  let body: ConnectorRedeemBody;
  try {
    body = JSON.parse(text) as ConnectorRedeemBody;
  } catch {
    return refused();
  }
  if (
    typeof body?.install !== "string" ||
    typeof body.code !== "string" ||
    typeof body.verifier !== "string" ||
    typeof body.ts !== "number" ||
    typeof body.bstate !== "string" ||
    typeof body.h !== "string" ||
    isPlatformPrincipalId(body.install)
  )
    return refused();
  const origin = fixedOrigin(env);
  if (!origin)
    return (
      log(`connector_${preset}_redeem`, "misconfigured"),
      json({ error: "server_error" }, 500)
    );
  const creds = connectorCreds(env, preset);
  if (!creds)
    return (
      log(`connector_${preset}_redeem`, "not_configured"),
      json({ error: "not_configured" }, 503)
    );
  const limited = await ipLimited(env, req);
  if (limited) return limited;
  const entry = await lookupInstall(env.BROKER_REGISTRY, body.install, now);
  if (!entry)
    return log(`connector_${preset}_redeem`, "unknown_install"), refused();
  const paths = connectorBrokerPaths(preset);
  if (!(await verifyAssertion(entry, paths.redeem, kid, text, sig)))
    return log(`connector_${preset}_redeem`, "bad_signature"), refused();
  if (Math.abs(now - body.ts) > ASSERTION_SKEW_MS)
    return log(`connector_${preset}_redeem`, "stale"), staleAssertion();
  const domain = connectorBrokerStateDomain(preset);
  const st = await readSigned(env.BROKER_STATE_KEY, body.bstate, now, domain);
  if (
    !st ||
    st.i !== body.install ||
    !st.c ||
    !same(enc.encode(st.h), enc.encode(body.h)) ||
    !same(enc.encode(st.c), enc.encode(await s256(body.verifier)))
  )
    return log(`connector_${preset}_redeem`, "bad_flow"), badFlow();
  const busy = await installLimited(
    env,
    body.install,
    `connector:${preset}:redeem`,
  );
  if (busy) return busy;

  const spec = CONNECTOR_OAUTH_SPECS[preset];
  const res = await fetch(spec.tokenUrl, {
    method: "POST",
    headers: {
      "content-type": "application/x-www-form-urlencoded",
      accept: "application/json",
    },
    body: new URLSearchParams({
      grant_type: "authorization_code",
      code: body.code,
      redirect_uri: `${origin}${paths.callback}`,
      client_id: creds.clientId,
      client_secret: creds.clientSecret,
      code_verifier: body.verifier,
    }),
    redirect: "manual",
  }).catch(() => null);
  if (!res?.ok) {
    await res?.body?.cancel();
    return (
      log(`connector_${preset}_redeem`, "exchange_failed"),
      json({ error: "exchange_failed" }, 400)
    );
  }
  const tokens = sanitizeOAuthTokens(await res.json().catch(() => null));
  if (!tokens)
    return (
      log(`connector_${preset}_redeem`, "no_access_token"),
      json({ error: "exchange_failed" }, 400)
    );
  log(`connector_${preset}_redeem`, "ok");
  return json(tokens);
}

type ConnectorRefreshBody = {
  install: string;
  refresh_token: string;
  ts: number;
};

const OAUTH_REVOKED_ERRORS: ReadonlySet<string> = new Set([
  "invalid_grant",
  "invalid_token",
  "access_denied",
  "invalid_rapt",
]);

const SLACK_REVOKED_ERRORS: ReadonlySet<string> = new Set([
  "invalid_refresh_token",
  "token_revoked",
  "account_inactive",
]);

/**
 * Safely reads a bounded JSON error code from an upstream OAuth token response
 * (cancelling oversized bodies) so only explicit provider revocation errors
 * map to `invalid_grant`. Never returns raw body text or tokens.
 */
async function readBoundedOAuthError(res: Response): Promise<string | null> {
  const declared = res.headers.get("content-length");
  if (declared !== null && !(Number(declared) <= MAX_BODY)) {
    await res.body?.cancel();
    return null;
  }
  if (!res.body) return null;
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > MAX_BODY) {
        await reader.cancel();
        return null;
      }
      chunks.push(value);
    }
  } catch {
    return null;
  }
  const all = new Uint8Array(size);
  let at = 0;
  for (const c of chunks) {
    all.set(c, at);
    at += c.byteLength;
  }
  try {
    const parsed = JSON.parse(
      new TextDecoder("utf-8", { fatal: true }).decode(all),
    ) as { error?: unknown } | null;
    if (typeof parsed?.error === "string") {
      const code = parsed.error.trim().toLowerCase();
      return code || null;
    }
  } catch {
    return null;
  }
  return null;
}

async function connectorRefresh(
  req: Request,
  env: Env,
  preset: StaticOAuthConnectorPreset,
  now: number,
): Promise<Response> {
  const kid = req.headers.get("x-oa-kid") ?? "";
  const sig = req.headers.get("x-oa-sig") ?? "";
  const text = await req.text();
  if (text.length > MAX_BODY) return refused();
  let body: ConnectorRefreshBody;
  try {
    body = JSON.parse(text) as ConnectorRefreshBody;
  } catch {
    return refused();
  }
  if (
    typeof body?.install !== "string" ||
    typeof body.refresh_token !== "string" ||
    !body.refresh_token ||
    typeof body.ts !== "number" ||
    isPlatformPrincipalId(body.install)
  )
    return refused();
  const origin = fixedOrigin(env);
  if (!origin)
    return (
      log(`connector_${preset}_refresh`, "misconfigured"),
      json({ error: "server_error" }, 500)
    );
  const creds = connectorCreds(env, preset);
  if (!creds)
    return (
      log(`connector_${preset}_refresh`, "not_configured"),
      json({ error: "not_configured" }, 503)
    );
  const limited = await ipLimited(env, req);
  if (limited) return limited;
  const entry = await lookupInstall(env.BROKER_REGISTRY, body.install, now);
  if (!entry)
    return log(`connector_${preset}_refresh`, "unknown_install"), refused();
  const paths = connectorBrokerPaths(preset);
  if (!(await verifyAssertion(entry, paths.refresh, kid, text, sig)))
    return log(`connector_${preset}_refresh`, "bad_signature"), refused();
  if (Math.abs(now - body.ts) > ASSERTION_SKEW_MS)
    return log(`connector_${preset}_refresh`, "stale"), staleAssertion();
  const busy = await installLimited(
    env,
    body.install,
    `connector:${preset}:refresh`,
  );
  if (busy) return busy;

  const spec = CONNECTOR_OAUTH_SPECS[preset];
  const res = await fetch(spec.tokenUrl, {
    method: "POST",
    headers: {
      "content-type": "application/x-www-form-urlencoded",
      accept: "application/json",
    },
    body: new URLSearchParams({
      grant_type: "refresh_token",
      refresh_token: body.refresh_token,
      client_id: creds.clientId,
      client_secret: creds.clientSecret,
    }),
    redirect: "manual",
  }).catch(() => null);
  if (!res) {
    log(`connector_${preset}_refresh`, "upstream_network_error");
    return json({ error: "upstream_unavailable" }, 503);
  }
  if (res.status === 429) {
    await res.body?.cancel();
    log(`connector_${preset}_refresh`, "upstream_rate_limited");
    return json({ error: "upstream_unavailable" }, 429);
  }
  if (res.status >= 500) {
    await res.body?.cancel();
    log(`connector_${preset}_refresh`, "upstream_5xx");
    return json({ error: "upstream_unavailable" }, 503);
  }
  if (res.status === 400 || res.status === 401) {
    const errCode = await readBoundedOAuthError(res);
    if (errCode && OAUTH_REVOKED_ERRORS.has(errCode)) {
      log(`connector_${preset}_refresh`, "invalid_grant");
      return json({ error: "invalid_grant" }, 400);
    }
    log(`connector_${preset}_refresh`, "upstream_error");
    return json({ error: "upstream_unavailable" }, 503);
  }
  if (!res.ok) {
    await res.body?.cancel();
    log(`connector_${preset}_refresh`, "upstream_error");
    return json({ error: "upstream_unavailable" }, 503);
  }
  const raw = (await res.json().catch(() => null)) as {
    ok?: unknown;
    error?: unknown;
  } | null;
  const tokens = sanitizeOAuthTokens(raw);
  if (!tokens) {
    const errCode =
      typeof raw?.error === "string" ? raw.error.trim().toLowerCase() : "";
    if (
      errCode &&
      (OAUTH_REVOKED_ERRORS.has(errCode) ||
        (raw?.ok === false && SLACK_REVOKED_ERRORS.has(errCode)))
    ) {
      log(`connector_${preset}_refresh`, "invalid_grant");
      return json({ error: "invalid_grant" }, 400);
    }
    log(`connector_${preset}_refresh`, "no_access_token");
    return json({ error: "upstream_unavailable" }, 502);
  }
  log(`connector_${preset}_refresh`, "ok");
  return json(tokens);
}

type ConnectorStatusBody = { install: string; ts: number };

/**
 * Tells a signed install whether this relay holds the preset's app
 * credentials. Only a boolean leaves; the credentials never do.
 */
async function connectorStatus(
  req: Request,
  env: Env,
  preset: StaticOAuthConnectorPreset,
  now: number,
): Promise<Response> {
  const kid = req.headers.get("x-oa-kid") ?? "";
  const sig = req.headers.get("x-oa-sig") ?? "";
  const text = await req.text();
  if (text.length > MAX_BODY) return refused();
  let body: ConnectorStatusBody;
  try {
    body = JSON.parse(text) as ConnectorStatusBody;
  } catch {
    return refused();
  }
  if (
    typeof body?.install !== "string" ||
    typeof body.ts !== "number" ||
    isPlatformPrincipalId(body.install)
  )
    return refused();
  const limited = await ipLimited(env, req);
  if (limited) return limited;
  const entry = await lookupInstall(env.BROKER_REGISTRY, body.install, now);
  if (!entry)
    return log(`connector_${preset}_status`, "unknown_install"), refused();
  const paths = connectorBrokerPaths(preset);
  if (!(await verifyAssertion(entry, paths.status, kid, text, sig)))
    return log(`connector_${preset}_status`, "bad_signature"), refused();
  if (Math.abs(now - body.ts) > ASSERTION_SKEW_MS)
    return log(`connector_${preset}_status`, "stale"), staleAssertion();
  const configured = connectorCreds(env, preset) !== null;
  log(
    `connector_${preset}_status`,
    configured ? "configured" : "not_configured",
  );
  return json({ configured });
}

export default {
  async fetch(req, env): Promise<Response> {
    const { pathname } = new URL(req.url);
    const now = Date.now();
    if (req.method === "GET" && pathname === "/google/authorize")
      return authorize(req, env, now);
    if (req.method === "GET" && pathname === "/google/callback")
      return callback(req, env, now);
    if (req.method === "POST" && pathname === REDEEM_PATH)
      return redeem(req, env, now);
    const signInMatch =
      /^\/(github|microsoft|apple)\/(authorize|callback|redeem)$/.exec(
        pathname,
      );
    if (signInMatch && isBrokerSignInProvider(signInMatch[1])) {
      const provider = signInMatch[1];
      const action = signInMatch[2];
      if (req.method === "GET" && action === "authorize")
        return signInAuthorize(req, env, provider, now);
      if (action === "callback") {
        if (provider === "apple")
          return req.method === "POST"
            ? appleCallback(req, env, now)
            : notFound();
        if (req.method === "GET")
          return signInCallback(req, env, provider, now);
      }
      if (req.method === "POST" && action === "redeem")
        return signInRedeem(req, env, provider, now);
    }
    const match =
      /^\/connectors\/([^/]+)\/(authorize|callback|redeem|refresh|status)$/.exec(
        pathname,
      );
    if (match && isStaticOAuthConnectorPreset(match[1])) {
      const preset = match[1];
      const action = match[2];
      if (req.method === "GET" && action === "authorize")
        return connectorAuthorize(req, env, preset, now);
      if (req.method === "GET" && action === "callback")
        return connectorCallback(req, env, preset, now);
      if (req.method === "POST" && action === "redeem")
        return connectorRedeem(req, env, preset, now);
      if (req.method === "POST" && action === "refresh")
        return connectorRefresh(req, env, preset, now);
      if (req.method === "POST" && action === "status")
        return connectorStatus(req, env, preset, now);
    }
    return notFound();
  },
} satisfies ExportedHandler<Env>;
