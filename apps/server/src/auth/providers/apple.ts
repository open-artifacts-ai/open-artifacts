import { normalizeEmail } from "@oa/auth-core";
import { AUTH } from "@oa/shared";
import {
  createRemoteJWKSet,
  importPKCS8,
  type JWTPayload,
  jwtVerify,
  SignJWT,
} from "jose";
import type { Env } from "../../env.js";
import { ApiError, appOrigin } from "../../http/errors.js";
import { type AppleConfig, authConfig } from "../config.js";
import { cookieKeys } from "../keys.js";
import { fail, safeEqual } from "../oidc.js";
import type { OidcProvider, VerifiedIdentity } from "./types.js";

// Sign in with Apple (OIDC with response_mode=form_post, #3087).
// Client secret is a short-lived ES256 JWT signed with the Apple Sign-in key
// (or a pre-configured static JWT). Subject is Apple's stable `sub`.
// "Hide my email" relay addresses (@privaterelay.appleid.com / is_private_email)
// are flagged so the browser can confirm the real invited address with an
// emailed code and link Apple to that account.

export const APPLE_AUTHORIZE_URL = "https://appleid.apple.com/auth/authorize";
export const APPLE_TOKEN_URL = "https://appleid.apple.com/auth/token";
export const APPLE_JWKS_URL = "https://appleid.apple.com/auth/keys";
export const APPLE_ISSUER = "https://appleid.apple.com";
export const APPLE_RELAY_DOMAIN = "privaterelay.appleid.com";

const CLOCK_TOLERANCE_S = 60;
const MAX_TOKEN_AGE = "1h";
/** Short-lived ES256 client secret lifetime (5 minutes, well under Apple's 6-month cap). */
const CLIENT_SECRET_TTL_S = 300;
const FETCH_TIMEOUT_MS = 10_000;

const redirectUri = (env: Env) => `${appOrigin(env)}${AUTH.callbackApple}`;

function appleConfig(env: Env): AppleConfig {
  const cfg = authConfig(env);
  if (!cfg.apple) throw new ApiError("not_found", "Not found");
  return cfg.apple;
}

let appleJwks: ReturnType<typeof createRemoteJWKSet> | undefined;
function jwks() {
  appleJwks ??= createRemoteJWKSet(new URL(APPLE_JWKS_URL));
  return appleJwks;
}

/** Signs a short-lived ES256 client_secret JWT for Apple, or returns the static secret. */
export async function appleClientSecret(cfg: AppleConfig): Promise<string> {
  if (cfg.secret.kind === "static") return cfg.secret.value;
  const key = await importPKCS8(cfg.secret.privateKey, "ES256");
  const now = Math.floor(Date.now() / 1000);
  return new SignJWT({})
    .setProtectedHeader({ alg: "ES256", kid: cfg.secret.keyId })
    .setIssuer(cfg.secret.teamId)
    .setSubject(cfg.clientId)
    .setAudience(APPLE_ISSUER)
    .setIssuedAt(now)
    .setExpirationTime(now + CLIENT_SECRET_TTL_S)
    .sign(key);
}

const isTrue = (v: unknown) => v === true || v === "true";

export const appleProvider: OidcProvider = {
  id: "apple",
  callbackPath: AUTH.callbackApple,
  responseMode: "form_post",

  authorizeUrl(env, a) {
    const apple = appleConfig(env);
    const u = new URL(APPLE_AUTHORIZE_URL);
    u.search = new URLSearchParams({
      client_id: apple.clientId,
      redirect_uri: redirectUri(env),
      response_type: "code",
      response_mode: "form_post",
      scope: "name email",
      state: a.state,
      nonce: a.nonce,
      code_challenge: a.challenge,
      code_challenge_method: "S256",
      ...(a.reauth ? { max_age: "0" } : {}),
    }).toString();
    return u.toString();
  },

  async redeem(env, a): Promise<VerifiedIdentity> {
    const apple = appleConfig(env);
    let clientSecret: string;
    try {
      clientSecret = await appleClientSecret(apple);
    } catch {
      return fail("token_fetch");
    }

    let idToken: unknown;
    try {
      const res = await fetch(APPLE_TOKEN_URL, {
        method: "POST",
        headers: {
          "content-type": "application/x-www-form-urlencoded",
          accept: "application/json",
        },
        body: new URLSearchParams({
          grant_type: "authorization_code",
          code: a.code,
          redirect_uri: redirectUri(env),
          client_id: apple.clientId,
          client_secret: clientSecret,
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
        issuer: APPLE_ISSUER,
        audience: apple.clientId,
        clockTolerance: CLOCK_TOLERANCE_S,
        maxTokenAge: MAX_TOKEN_AGE,
        requiredClaims: ["sub", "exp", "iat", "nonce"],
      }));
    } catch {
      return fail("jwt_verify");
    }

    const aud = claims.aud;
    if (
      !(
        aud === apple.clientId ||
        (Array.isArray(aud) && aud.length === 1 && aud[0] === apple.clientId)
      )
    )
      return fail("aud");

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

    const sub = claims.sub;
    if (typeof sub !== "string" || !sub.trim() || sub.length > 256)
      return fail("claims");

    const email =
      typeof claims.email === "string" ? normalizeEmail(claims.email) : null;
    if (!email) return fail("email");
    if (!isTrue(claims.email_verified)) return fail("email_unverified");

    const privateEmail =
      isTrue(claims.is_private_email) ||
      email.endsWith(`@${APPLE_RELAY_DOMAIN}`);

    const authTime =
      typeof claims.auth_time === "number" && Number.isFinite(claims.auth_time)
        ? claims.auth_time * 1000
        : null;

    return {
      provider: "apple",
      subject: sub.trim(),
      email,
      emailVerified: true,
      name: null,
      tenant: null,
      authTime,
      ...(privateEmail ? { privateEmail: true as const } : {}),
    };
  },
};
