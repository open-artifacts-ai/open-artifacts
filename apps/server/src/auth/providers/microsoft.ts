import { normalizeEmail } from "@oa/auth-core";
import { AUTH } from "@oa/shared";
import { createRemoteJWKSet, type JWTPayload, jwtVerify } from "jose";
import type { Env } from "../../env.js";
import { ApiError, appOrigin } from "../../http/errors.js";
import { authConfig } from "../config.js";
import { cookieKeys } from "../keys.js";
import { fail, safeEqual } from "../oidc.js";
import type { OidcProvider, VerifiedIdentity } from "./types.js";

// Sign in with Microsoft (multi-tenant Entra ID OIDC v2.0, #3087).
// Subject is `${tid}:${oid}` (never mutable `sub` alone across tenants).
// Email is never trusted for automatic admission or linking: first sign-in
// always requires an emailed code, and unverified provider emails never link.

export const MICROSOFT_AUTHORIZE_URL =
  "https://login.microsoftonline.com/common/oauth2/v2.0/authorize";
export const MICROSOFT_TOKEN_URL =
  "https://login.microsoftonline.com/common/oauth2/v2.0/token";
export const MICROSOFT_JWKS_URL =
  "https://login.microsoftonline.com/common/discovery/v2.0/keys";

const CLOCK_TOLERANCE_S = 60;
const MAX_TOKEN_AGE = "1h";
const MAX_NAME = 200;
const FETCH_TIMEOUT_MS = 10_000;
const GUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const redirectUri = (env: Env) => `${appOrigin(env)}${AUTH.callbackMicrosoft}`;

function microsoftConfig(env: Env) {
  const cfg = authConfig(env);
  if (!cfg.microsoft) throw new ApiError("not_found", "Not found");
  return cfg.microsoft;
}

let msJwks: ReturnType<typeof createRemoteJWKSet> | undefined;
function jwks() {
  msJwks ??= createRemoteJWKSet(new URL(MICROSOFT_JWKS_URL));
  return msJwks;
}

export const microsoftProvider: OidcProvider = {
  id: "microsoft",
  callbackPath: AUTH.callbackMicrosoft,

  authorizeUrl(env, a) {
    const ms = microsoftConfig(env);
    const u = new URL(MICROSOFT_AUTHORIZE_URL);
    u.search = new URLSearchParams({
      client_id: ms.clientId,
      redirect_uri: redirectUri(env),
      response_type: "code",
      scope: "openid email profile",
      state: a.state,
      nonce: a.nonce,
      code_challenge: a.challenge,
      code_challenge_method: "S256",
      prompt: a.reauth ? "login" : "select_account",
      ...(a.reauth ? { max_age: "0" } : {}),
    }).toString();
    return u.toString();
  },

  async redeem(env, a): Promise<VerifiedIdentity> {
    const ms = microsoftConfig(env);
    let idToken: unknown;
    try {
      const res = await fetch(MICROSOFT_TOKEN_URL, {
        method: "POST",
        headers: {
          "content-type": "application/x-www-form-urlencoded",
          accept: "application/json",
        },
        body: new URLSearchParams({
          grant_type: "authorization_code",
          code: a.code,
          redirect_uri: redirectUri(env),
          client_id: ms.clientId,
          client_secret: ms.secret,
          code_verifier: a.verifier,
        }),
        redirect: "manual",
        signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
      });
      if (!res.ok) {
        await res.body?.cancel();
        return fail(`token_http_${res.status}`);
      }
      let body: unknown;
      try {
        body = await res.json();
      } catch {
        return fail("token_bad_json");
      }
      idToken = (body as { id_token?: unknown } | null)?.id_token;
    } catch (e) {
      if (e instanceof ApiError) throw e;
      return fail("token_fetch");
    }
    if (typeof idToken !== "string") return fail("no_id_token");

    let claims: JWTPayload & Record<string, unknown>;
    try {
      ({ payload: claims } = await jwtVerify(idToken, jwks(), {
        algorithms: ["RS256"],
        audience: ms.clientId,
        clockTolerance: CLOCK_TOLERANCE_S,
        maxTokenAge: MAX_TOKEN_AGE,
        requiredClaims: ["sub", "exp", "iat", "nonce", "tid", "oid"],
      }));
    } catch {
      return fail("jwt_verify");
    }

    const aud = claims.aud;
    if (
      !(
        aud === ms.clientId ||
        (Array.isArray(aud) && aud.length === 1 && aud[0] === ms.clientId)
      )
    )
      return fail("aud");

    // Multi-tenant /common/v2.0: issuer must match the token's own tenant GUID.
    const tid = claims.tid;
    if (typeof tid !== "string" || !GUID_RE.test(tid)) return fail("claims");
    const expectedIss = `https://login.microsoftonline.com/${tid}/v2.0`;
    if (claims.iss !== expectedIss) return fail("jwt_verify");

    const oid = claims.oid;
    if (typeof oid !== "string" || !oid.trim() || oid.length > 128)
      return fail("claims");

    if (
      typeof claims.nonce !== "string" ||
      !(await safeEqual(
        (
          await cookieKeys(env, "oa:oidc-state")
        ).key,
        claims.nonce,
        a.nonce,
      ))
    )
      return fail("nonce");

    const emailClaim =
      typeof claims.email === "string" ? normalizeEmail(claims.email) : null;
    const fallbackEmail =
      !emailClaim &&
      typeof claims.preferred_username === "string" &&
      claims.preferred_username.includes("@")
        ? normalizeEmail(claims.preferred_username)
        : null;
    const email = emailClaim ?? fallbackEmail;
    // Microsoft Entra ID emails are unverified unless Microsoft vouches for
    // them (xms_edov: 1/true or email_verified: true), and ONLY when the
    // address came from `claims.email` itself (never `preferred_username`).
    // Even when verified, admitLinkOnly requires an emailed code for every
    // first-time link.
    const explicitUnverified =
      claims.email_verified === false ||
      claims.xms_edov === 0 ||
      claims.xms_edov === false;
    const verifiedClaim =
      claims.xms_edov === 1 ||
      claims.xms_edov === true ||
      claims.email_verified === true;
    const emailVerified = Boolean(
      emailClaim && !explicitUnverified && verifiedClaim,
    );

    const authTime =
      typeof claims.auth_time === "number" && Number.isFinite(claims.auth_time)
        ? claims.auth_time * 1000
        : null;

    const name =
      typeof claims.name === "string" && claims.name.trim()
        ? claims.name.trim().slice(0, MAX_NAME)
        : null;

    return {
      provider: "microsoft",
      subject: `${tid.toLowerCase()}:${oid.trim()}`,
      email: email ?? "",
      emailVerified,
      name,
      tenant: null,
      authTime,
    };
  },
};
