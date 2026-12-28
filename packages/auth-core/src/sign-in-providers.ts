// Shared sign-in provider specs, paths, state domains, Apple ES256 client-secret
// signing, GitHub profile/email parsing, and Ed25519-signed broker redeem
// requests for GitHub, Microsoft, and Apple (#3087). Shared by apps/auth-broker
// and apps/server so endpoints, crypto, and domain separation never drift.
import { importPKCS8, SignJWT } from "jose";
import type { BrokerSigner } from "./broker-redeem.js";
import { pkceChallenge } from "./broker-redeem.js";
import { flowHash, keyId, publicFromPkcs8, signRequest } from "./ed25519.js";
import { normalizeEmail } from "./email.js";

export const BROKER_SIGN_IN_PROVIDERS = [
  "github",
  "microsoft",
  "apple",
] as const;
export type BrokerSignInProvider = (typeof BROKER_SIGN_IN_PROVIDERS)[number];

export function isBrokerSignInProvider(
  id: string | null | undefined,
): id is BrokerSignInProvider {
  return id === "github" || id === "microsoft" || id === "apple";
}

// GitHub OAuth2 endpoints
export const GITHUB_AUTHORIZE_URL = "https://github.com/login/oauth/authorize";
export const GITHUB_TOKEN_URL = "https://github.com/login/oauth/access_token";
export const GITHUB_USER_URL = "https://api.github.com/user";
export const GITHUB_EMAILS_URL = "https://api.github.com/user/emails";

// Microsoft Entra ID multi-tenant OIDC v2.0 endpoints
export const MICROSOFT_AUTHORIZE_URL =
  "https://login.microsoftonline.com/common/oauth2/v2.0/authorize";
export const MICROSOFT_TOKEN_URL =
  "https://login.microsoftonline.com/common/oauth2/v2.0/token";
export const MICROSOFT_JWKS_URL =
  "https://login.microsoftonline.com/common/discovery/v2.0/keys";

// Apple Sign-in OIDC endpoints
export const APPLE_AUTHORIZE_URL = "https://appleid.apple.com/auth/authorize";
export const APPLE_TOKEN_URL = "https://appleid.apple.com/auth/token";
export const APPLE_JWKS_URL = "https://appleid.apple.com/auth/keys";
export const APPLE_ISSUER = "https://appleid.apple.com";
export const APPLE_RELAY_DOMAIN = "privaterelay.appleid.com";

/** Short-lived ES256 client secret lifetime (5 minutes, well under Apple's 6-month cap). */
export const APPLE_CLIENT_SECRET_TTL_S = 300;

export type AppleClientSecretSpec =
  | { kind: "static"; value: string }
  | { kind: "jwt"; teamId: string; keyId: string; privateKey: string };

/** Signs a short-lived ES256 client_secret JWT for Apple, or returns the static secret. */
export async function signAppleClientSecret(
  clientId: string,
  secret: AppleClientSecretSpec,
  nowSec: number = Math.floor(Date.now() / 1000),
): Promise<string> {
  if (secret.kind === "static") return secret.value;
  const key = await importPKCS8(secret.privateKey, "ES256");
  return new SignJWT({})
    .setProtectedHeader({ alg: "ES256", kid: secret.keyId })
    .setIssuer(secret.teamId)
    .setSubject(clientId)
    .setAudience(APPLE_ISSUER)
    .setIssuedAt(nowSec)
    .setExpirationTime(nowSec + APPLE_CLIENT_SECRET_TTL_S)
    .sign(key);
}

export function signInBrokerPaths(provider: BrokerSignInProvider) {
  return {
    authorize: `/${provider}/authorize`,
    callback: `/${provider}/callback`,
    redeem: `/${provider}/redeem`,
    installCallback: `/auth/callback/${provider}`,
  } as const;
}

/**
 * HMAC domain separating each sign-in provider's broker state from Google
 * (undomained P2 format), from connectors, and from each other.
 */
export function signInBrokerStateDomain(
  provider: BrokerSignInProvider,
): string {
  return `oa-signin-${provider}-v1`;
}

const kids = new Map<string, string>();
const kidOf = async (signingKey: string): Promise<string> => {
  const hit = kids.get(signingKey);
  if (hit !== undefined) return hit;
  const k = await keyId(await publicFromPkcs8(signingKey));
  kids.set(signingKey, k);
  return k;
};

/**
 * Builds an Ed25519-signed POST /<provider>/redeem request for the auth broker.
 * The signature covers the exact route path so a signature for one provider
 * can never verify on another.
 */
export async function brokerSignInRedeemRequest(
  t: BrokerSigner,
  provider: BrokerSignInProvider,
  a: { code: string; verifier: string; nonce: string; bstate?: string },
  now: number = Date.now(),
): Promise<Request> {
  const { redeem } = signInBrokerPaths(provider);
  const body = JSON.stringify({
    install: t.installId,
    code: a.code,
    verifier: a.verifier,
    ts: now,
    bstate: a.bstate ?? "",
    h: await flowHash(a.nonce, await pkceChallenge(a.verifier)),
  });
  const kid = await kidOf(t.signingKey);
  return new Request(`${t.url}${redeem}`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-oa-kid": kid,
      "x-oa-sig": await signRequest(t.signingKey, redeem, kid, body),
    },
    body,
    redirect: "manual",
  });
}

const MAX_GITHUB_NAME = 200;

type GithubEmailEntry = {
  email?: unknown;
  primary?: unknown;
  verified?: unknown;
};

export type GithubVerifiedProfile = {
  /** Numeric GitHub user id (stringified; never mutable `login`). */
  subject: string;
  /** Normalized primary + verified email from GET /user/emails only. */
  email: string;
  name: string | null;
};

/**
 * Extracts a GitHub identity from GET /user and GET /user/emails responses.
 * Subject is the positive safe integer user.id; email is taken ONLY from the
 * /user/emails entry with primary === true && verified === true (never
 * /user.email, secondary emails, or unverified emails).
 */
export function parseGithubProfile(
  userJson: unknown,
  emailsJson: unknown,
):
  | { ok: true; profile: GithubVerifiedProfile }
  | { ok: false; reason: "claims" | "email_unverified" } {
  const user = userJson as { id?: unknown; name?: unknown } | null;
  if (
    typeof user?.id !== "number" ||
    !Number.isSafeInteger(user.id) ||
    user.id <= 0
  )
    return { ok: false, reason: "claims" };
  if (!Array.isArray(emailsJson)) return { ok: false, reason: "claims" };
  const primary = (emailsJson as GithubEmailEntry[]).find(
    (e) =>
      e &&
      typeof e === "object" &&
      e.primary === true &&
      e.verified === true &&
      typeof e.email === "string",
  );
  const email =
    primary && typeof primary.email === "string"
      ? normalizeEmail(primary.email)
      : null;
  if (!email) return { ok: false, reason: "email_unverified" };
  const name =
    typeof user.name === "string" && user.name.trim()
      ? user.name.trim().slice(0, MAX_GITHUB_NAME)
      : null;
  return {
    ok: true,
    profile: {
      subject: String(user.id),
      email,
      name,
    },
  };
}
