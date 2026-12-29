import {
  APPLE_AUTHORIZE_URL,
  APPLE_ISSUER,
  APPLE_JWKS_URL,
  APPLE_RELAY_DOMAIN,
  APPLE_TOKEN_URL,
  brokerNonce,
  brokerSignInRedeemRequest,
  normalizeEmail,
  signAppleClientSecret,
} from "@oa/auth-core";
import { AUTH } from "@oa/shared";
import { type JWTPayload, jwtVerify } from "jose";
import type { Env } from "../../env.js";
import { ApiError, appOrigin } from "../../http/errors.js";
import {
  BrokerGateRefusedError,
  BrokerGateStaleError,
  BrokerUnavailableError,
  brokerFetch,
} from "../broker-transport.js";
import { type AppleConfig, authConfig } from "../config.js";
import { providerKeys } from "../jwks.js";
import { cookieKeys } from "../keys.js";
import { fail, safeEqual } from "../oidc.js";
import type { OidcProvider, VerifiedIdentity } from "./types.js";

// Sign in with Apple (OIDC with response_mode=form_post, #3087).
// Client secret is a short-lived ES256 JWT signed with the Apple Sign-in key
// (or a pre-configured static JWT). On hosted installs the broker receives
// Apple's form_post, relays via 303 GET to /auth/callback/apple, and exchanges
// the code for Apple's raw ID token; the install still verifies the ID token
// itself (signature, iss, aud, install-bound brokerNonce).
// "Hide my email" relay addresses (@privaterelay.appleid.com / is_private_email)
// are flagged so the browser can confirm the real invited address with an
// emailed code and link Apple to that account.

export {
  APPLE_AUTHORIZE_URL,
  APPLE_ISSUER,
  APPLE_JWKS_URL,
  APPLE_RELAY_DOMAIN,
  APPLE_TOKEN_URL,
};

const CLOCK_TOLERANCE_S = 60;
const MAX_TOKEN_AGE = "1h";
const FETCH_TIMEOUT_MS = 10_000;

const redirectUri = (env: Env) => `${appOrigin(env)}${AUTH.callbackApple}`;

function appleConfig(env: Env): AppleConfig {
  const cfg = authConfig(env);
  if (!cfg.apple) throw new ApiError("not_found", "Not found");
  return cfg.apple;
}

/** Signs a short-lived ES256 client_secret JWT for Apple, or returns the static secret. */
export async function appleClientSecret(cfg: AppleConfig): Promise<string> {
  if (cfg.transport.kind !== "direct")
    throw new Error("appleClientSecret is only for direct Apple transport");
  return signAppleClientSecret(cfg.clientId, cfg.transport.secret);
}

const isTrue = (v: unknown) => v === true || v === "true";

export const appleProvider: OidcProvider = {
  id: "apple",
  callbackPath: AUTH.callbackApple,
  responseMode: (env) =>
    authConfig(env).apple?.transport.kind === "broker" ? "query" : "form_post",

  authorizeUrl(env, a) {
    const apple = appleConfig(env);
    if (apple.transport.kind === "broker") {
      const u = new URL(`${apple.transport.url}/apple/authorize`);
      u.search = new URLSearchParams({
        install: apple.transport.installId,
        state: a.state,
        nonce: a.nonce,
        code_challenge: a.challenge,
        ...(a.reauth ? { reauth: "1" } : {}),
      }).toString();
      return u.toString();
    }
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
    let idToken: unknown;
    try {
      let res: Response;
      if (apple.transport.kind === "direct") {
        let clientSecret: string;
        try {
          clientSecret = await appleClientSecret(apple);
        } catch {
          return fail("token_fetch");
        }
        res = await fetch(APPLE_TOKEN_URL, {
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
      } else {
        const req = await brokerSignInRedeemRequest(
          apple.transport,
          "apple",
          a,
        );
        try {
          res = await brokerFetch(env, "auth", req);
        } catch (e) {
          if (
            e instanceof BrokerUnavailableError ||
            e instanceof BrokerGateStaleError
          )
            return fail("broker_unavailable");
          if (e instanceof BrokerGateRefusedError)
            return fail("broker_gate_refused");
          throw e;
        }
      }
      if (!res.ok) {
        await res.body?.cancel();
        return fail(
          `${apple.transport.kind === "direct" ? "token" : "broker"}_http_${res.status}`,
        );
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
      ({ payload: claims } = await jwtVerify(
        idToken,
        providerKeys(env, APPLE_JWKS_URL),
        {
          algorithms: ["RS256"],
          issuer: APPLE_ISSUER,
          audience: apple.clientId,
          clockTolerance: CLOCK_TOLERANCE_S,
          maxTokenAge: MAX_TOKEN_AGE,
          requiredClaims: ["sub", "exp", "iat", "nonce"],
        },
      ));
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

    const expectNonce =
      apple.transport.kind === "broker"
        ? await brokerNonce(apple.transport.installId, a.nonce)
        : a.nonce;
    if (
      typeof claims.nonce !== "string" ||
      !(await safeEqual(
        (
          await cookieKeys(env, "oa:oidc-state")
        ).key,
        claims.nonce,
        expectNonce,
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
