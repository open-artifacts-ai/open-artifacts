// The reserved signup host starts first run. It is never a token endpoint.
export type DesktopSignupEnv = "production" | "staging";

export interface DesktopSignupTarget {
  readonly env: DesktopSignupEnv;
  readonly signupOrigin: string;
  readonly signupHost: string;
  readonly hostedBaseDomain: string;
}

export const PROD_SIGNUP_HOST = "signup.open-artifacts.app";
export const STAGING_SIGNUP_HOST = "signup.open-artifacts-staging.app";
export const PROD_HOSTED_DOMAIN = "open-artifacts.app";
export const STAGING_HOSTED_DOMAIN = "open-artifacts-staging.app";

export type DesktopHostedDomain =
  | typeof PROD_HOSTED_DOMAIN
  | typeof STAGING_HOSTED_DOMAIN;

export const PROD_SIGNUP_ORIGIN = `https://${PROD_SIGNUP_HOST}`;
export const STAGING_SIGNUP_ORIGIN = `https://${STAGING_SIGNUP_HOST}`;

/** Default production signup origin. */
export const SIGNUP_ORIGIN = PROD_SIGNUP_ORIGIN;

const PROD_SIGNUP_TARGET: DesktopSignupTarget = Object.freeze({
  env: "production",
  signupOrigin: PROD_SIGNUP_ORIGIN,
  signupHost: PROD_SIGNUP_HOST,
  hostedBaseDomain: PROD_HOSTED_DOMAIN,
});

const STAGING_SIGNUP_TARGET: DesktopSignupTarget = Object.freeze({
  env: "staging",
  signupOrigin: STAGING_SIGNUP_ORIGIN,
  signupHost: STAGING_SIGNUP_HOST,
  hostedBaseDomain: STAGING_HOSTED_DOMAIN,
});

const PROVISIONED_SLUG_RE = /^[a-z0-9](?:[a-z0-9-]{0,30}[a-z0-9])?$/;

/**
 * Resolves the Desktop signup environment strictly from `OA_DESKTOP_ENV`.
 * Only the exact trimmed string `"staging"` opts into staging; every other
 * value (unset, empty, `"production"`, arbitrary URLs/hosts) defaults strictly
 * to `"production"`.
 */
export function resolveDesktopSignupEnv(raw?: string | null): DesktopSignupEnv {
  return typeof raw === "string" && raw.trim() === "staging"
    ? "staging"
    : "production";
}

function readProcessDesktopEnv(): string | undefined {
  if (typeof process === "undefined" || !process?.env) return undefined;
  return process.env.OA_DESKTOP_ENV;
}

/**
 * Returns the single authoritative signup/provisioning target for the active
 * Desktop environment. Never accepts arbitrary hosts or URLs.
 */
export function getDesktopSignupTarget(
  envOrRaw?:
    | DesktopSignupEnv
    | Readonly<Record<string, string | undefined>>
    | string
    | null,
): DesktopSignupTarget {
  const raw =
    envOrRaw === undefined
      ? readProcessDesktopEnv()
      : typeof envOrRaw === "string" || envOrRaw === null
        ? envOrRaw
        : envOrRaw.OA_DESKTOP_ENV;
  return resolveDesktopSignupEnv(raw) === "staging"
    ? STAGING_SIGNUP_TARGET
    : PROD_SIGNUP_TARGET;
}

/**
 * Returns the exact allowlisted signup origin when `raw` matches either the
 * production or staging signup origin, otherwise `undefined`.
 */
export function parseKnownSignupOrigin(raw: unknown): string | undefined {
  if (raw === PROD_SIGNUP_ORIGIN || raw === STAGING_SIGNUP_ORIGIN) {
    return raw;
  }
  return undefined;
}

/**
 * Returns the exact allowlisted hosted workspace base domain when `raw` matches
 * either the production or staging hosted domain, otherwise `undefined`.
 */
export function parseKnownHostedDomain(
  raw: unknown,
): DesktopHostedDomain | undefined {
  if (raw === PROD_HOSTED_DOMAIN || raw === STAGING_HOSTED_DOMAIN) {
    return raw;
  }
  return undefined;
}

/**
 * Returns the hosted workspace base domain corresponding to an allowlisted
 * signup origin, defaulting strictly to production.
 */
export function hostedBaseDomainForSignupOrigin(
  signupOrigin: string | null | undefined,
): DesktopHostedDomain {
  return signupOrigin === STAGING_SIGNUP_ORIGIN
    ? STAGING_HOSTED_DOMAIN
    : PROD_HOSTED_DOMAIN;
}

export function isAnySignupOrigin(origin: string | null | undefined): boolean {
  return origin === PROD_SIGNUP_ORIGIN || origin === STAGING_SIGNUP_ORIGIN;
}

export function isSignupOrigin(
  origin: string | null | undefined,
  target: DesktopSignupTarget = getDesktopSignupTarget(),
): boolean {
  return origin === target.signupOrigin;
}

/**
 * Builds the canonical HTTPS origin for a newly provisioned hosted workspace
 * under the active target domain.
 */
export function buildProvisionedInstanceOrigin(
  slug: string,
  target: DesktopSignupTarget = getDesktopSignupTarget(),
): string {
  if (!PROVISIONED_SLUG_RE.test(slug) || slug === "signup") {
    throw new Error(`Invalid provisioned workspace slug: ${slug}`);
  }
  return `https://${slug}.${target.hostedBaseDomain}`;
}

/**
 * Verifies that an origin is a canonical HTTPS provisioned workspace host for
 * the active target environment (rejecting cross-env prod/staging hosts,
 * lookalikes, ports, credentials, paths, queries, or fragments).
 */
export function isTrustedProvisionedInstanceOrigin(
  rawOrigin: string,
  target: DesktopSignupTarget = getDesktopSignupTarget(),
): boolean {
  try {
    const parsed = new URL(rawOrigin);
    if (
      rawOrigin !== parsed.origin ||
      parsed.protocol !== "https:" ||
      parsed.port !== "" ||
      parsed.pathname !== "/" ||
      parsed.search !== "" ||
      parsed.hash !== "" ||
      parsed.username !== "" ||
      parsed.password !== ""
    ) {
      return false;
    }
    const suffix = `.${target.hostedBaseDomain}`;
    const host = parsed.hostname.toLowerCase();
    if (!host.endsWith(suffix)) return false;
    const slug = host.slice(0, -suffix.length);
    return PROVISIONED_SLUG_RE.test(slug) && slug !== "signup";
  } catch {
    return false;
  }
}

/**
 * Verifies that a chrome external link targets the exact HTTPS signup origin
 * for the active environment, with no path, query, fragment, port, or userinfo.
 */
export function isAllowedSignupExternalUrl(
  rawUrl: string,
  target: DesktopSignupTarget = getDesktopSignupTarget(),
): boolean {
  try {
    const parsed = new URL(rawUrl);
    return (
      parsed.protocol === "https:" &&
      parsed.hostname === target.signupHost &&
      parsed.port === "" &&
      (parsed.pathname === "" || parsed.pathname === "/") &&
      parsed.search === "" &&
      parsed.hash === "" &&
      parsed.username === "" &&
      parsed.password === ""
    );
  } catch {
    return false;
  }
}
