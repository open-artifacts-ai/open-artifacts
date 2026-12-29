import {
  brokerNonce,
  brokerSignInRedeemRequest,
  MICROSOFT_AUTHORIZE_URL,
  MICROSOFT_JWKS_URL,
  MICROSOFT_TOKEN_URL,
  normalizeEmail,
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
import { authConfig } from "../config.js";
import { providerKeys } from "../jwks.js";
import { cookieKeys } from "../keys.js";
import { fail, safeEqual } from "../oidc.js";
import type { OidcProvider, VerifiedIdentity } from "./types.js";

// Sign in with Microsoft (multi-tenant Entra ID OIDC v2.0, #3087).
// Subject is `${tid}:${oid}` (never mutable `sub` alone across tenants).
// Email is never trusted for automatic admission or linking: first sign-in
// always requires an emailed code, and unverified provider emails never link.
// Whichever transport fetched the raw ID token (direct or hosted broker), the
// install verifies its signature, issuer, audience, and nonce itself.

export { MICROSOFT_AUTHORIZE_URL, MICROSOFT_JWKS_URL, MICROSOFT_TOKEN_URL };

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

export const microsoftProvider: OidcProvider = {
  id: "microsoft",
  callbackPath: AUTH.callbackMicrosoft,

  authorizeUrl(env, a) {
    const ms = microsoftConfig(env);
    if (ms.transport.kind === "broker") {
      const u = new URL(`${ms.transport.url}/microsoft/authorize`);
      u.search = new URLSearchParams({
        install: ms.transport.installId,
        state: a.state,
        nonce: a.nonce,
        code_challenge: a.challenge,
        ...(a.reauth ? { reauth: "1" } : {}),
      }).toString();
      return u.toString();
    }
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
      let res: Response;
      if (ms.transport.kind === "direct") {
        res = await fetch(MICROSOFT_TOKEN_URL, {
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
            client_secret: ms.transport.secret,
            code_verifier: a.verifier,
          }),
          redirect: "manual",
          signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
        });
      } else {
        const req = await brokerSignInRedeemRequest(
          ms.transport,
          "microsoft",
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
          `${ms.transport.kind === "direct" ? "token" : "broker"}_http_${res.status}`,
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
        providerKeys(env, MICROSOFT_JWKS_URL),
        {
          algorithms: ["RS256"],
          audience: ms.clientId,
          clockTolerance: CLOCK_TOLERANCE_S,
          maxTokenAge: MAX_TOKEN_AGE,
          requiredClaims: ["sub", "exp", "iat", "nonce", "tid", "oid"],
        },
      ));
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

    const expectNonce =
      ms.transport.kind === "broker"
        ? await brokerNonce(ms.transport.installId, a.nonce)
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
