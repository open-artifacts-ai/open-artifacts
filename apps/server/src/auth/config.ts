import {
  CONNECTOR_OAUTH_SPECS,
  parseDomains,
  type StaticOAuthConnectorPreset,
} from "@oa/auth-core";
import { type FeatureFlag, parseFeatures } from "@oa/shared";
import type { Env } from "../env.js";
import { isEd25519Pkcs8 } from "./ed25519-pkcs8.js";

export { isEd25519Pkcs8 };

/** Redirect (OIDC/OAuth2) sign-in providers. Codes ("email") aren't one. */
export type ProviderId = "access" | "google" | "microsoft" | "github" | "apple";
/** Every provider an identities row may name (#3087). */
export type IdentityProvider = ProviderId;
export type SignInProvider = ProviderId | "email";

export type BrokerTransport = {
  kind: "broker";
  url: string;
  installId: string;
  signingKey: string;
};

export type GoogleTransport =
  | { kind: "direct"; secret: string }
  | BrokerTransport;

export type OAuthProviderConfig =
  | { clientId: string; transport: { kind: "direct"; secret: string } }
  | { clientId: string; transport: BrokerTransport };

export type GithubConfig = {
  clientId: string | null;
  transport:
    | { kind: "direct"; clientId: string; secret: string }
    | BrokerTransport;
};

export type AppleClientSecret =
  | { kind: "static"; value: string }
  | { kind: "jwt"; teamId: string; keyId: string; privateKey: string };

export type AppleConfig =
  | {
      clientId: string;
      transport: { kind: "direct"; secret: AppleClientSecret };
    }
  | { clientId: string; transport: BrokerTransport };

export type AuthConfig = {
  /** Enabled sign-in methods. Unset AUTH_PROVIDERS: access only. */
  providers: ReadonlySet<SignInProvider>;
  /** Verified domains (lowercase): the Google `hd` allow-list and code domains. */
  domains: readonly string[];
  domainJoin: "member" | "invite";
  /** Domain members may use emailed codes (trial): needs email, no google, Turnstile, domains. */
  domainCodes: boolean;
  /**
   * Email sign-in codes are offered: email is in AUTH_PROVIDERS and the install
   * can send email (EMAIL and EMAIL_FROM). Email on without them is a problem,
   * never a code request that silently sends nothing.
   */
  emailCodes: boolean;
  /**
   * Guests capped at viewer on every install (parity 2): Access-only too,
   * whatever share role they hold. Share rows are never rewritten. Not
   * configurable.
   */
  guestsReadOnly: boolean;
  features: FeatureFlag[];
  /** Null unless google is enabled and fully configured (fail closed). */
  google: { clientId: string; transport: GoogleTransport } | null;
  /** Null unless Microsoft credentials or broker transport are configured (fail closed). */
  microsoft: OAuthProviderConfig | null;
  /** Null unless GitHub credentials or broker transport are configured (fail closed). */
  github: GithubConfig | null;
  /** Null unless Apple credentials or broker transport are configured (fail closed). */
  apple: AppleConfig | null;
  turnstile: { siteKey: string; secret: string } | null;
  codeEmailsPerDay: number;
  /** INSTALL_ID, else APP_HOST: the install part of rate-limit keys. */
  installKey: string;
  /**
   * Why something configured is off: full sentences saying what to do (shown
   * verbatim to owners, Me.instance.signIn.problems). Never secret values.
   */
  problems: string[];
};

/** Me.instance.signIn.problems when email codes run with no Turnstile keys (self-host). */
export const NO_BOT_CHECK =
  "Login codes are on without a bot check. Add a Turnstile key so bots can't use your email quota.";

const PROVIDERS: readonly SignInProvider[] = [
  "access",
  "google",
  "microsoft",
  "github",
  "apple",
  "email",
];
const CODE_EMAILS_DEFAULT = 200;
const CODE_EMAILS_MAX = 10_000;

const nonEmpty = (v: string | undefined): v is string =>
  typeof v === "string" && v.trim() !== "";

function intIn(v: string | undefined, min: number, max: number): number | null {
  if (!v || !/^[1-9]\d*$/.test(v)) return null;
  const n = Number(v);
  return n >= min && n <= max ? n : null;
}

function parseProviders(
  raw: string | undefined,
  problems: string[],
): Set<SignInProvider> {
  if (raw === undefined) return new Set(["access"]);
  const out = new Set<SignInProvider>();
  for (const part of raw.split(",")) {
    const p = part.trim();
    if (!p) continue;
    if ((PROVIDERS as readonly string[]).includes(p))
      out.add(p as SignInProvider);
    else
      problems.push(
        `AUTH_PROVIDERS lists "${p}", which isn't a login method, so it's ignored. Use access, google, microsoft, github, apple or email.`,
      );
  }
  return out;
}

function resolveBrokerTransport(
  env: Env,
  fail: (why: string, todo: string) => null,
): BrokerTransport | null {
  let url: URL;
  try {
    url = new URL(env.AUTH_BROKER_URL ?? "");
  } catch {
    return fail(
      "AUTH_BROKER_URL isn't a URL",
      "Set it to the broker's https address",
    );
  }
  if (url.protocol !== "https:")
    return fail(
      "AUTH_BROKER_URL isn't https",
      "Use the broker's https address",
    );
  if (!nonEmpty(env.INSTALL_ID))
    return fail(
      "INSTALL_ID isn't set and the broker needs it",
      "Set INSTALL_ID to this install's id",
    );
  if (
    !nonEmpty(env.BROKER_SIGNING_KEY) ||
    !isEd25519Pkcs8(env.BROKER_SIGNING_KEY)
  )
    return fail(
      "BROKER_SIGNING_KEY isn't a PKCS#8 Ed25519 key",
      "Set the key the broker registered for this install",
    );
  return {
    kind: "broker",
    url: url.origin,
    installId: env.INSTALL_ID.trim(),
    signingKey: env.BROKER_SIGNING_KEY,
  };
}

function googleConfig(
  env: Env,
  domains: readonly string[],
  problems: string[],
): AuthConfig["google"] {
  // "Google sign-in is on, but <why>, so Google isn't offered. <todo>."
  const fail = (why: string, todo: string) => {
    problems.push(
      `Google login is on, but ${why}, so Google isn't offered. ${todo}.`,
    );
    return null;
  };
  if (!nonEmpty(env.GOOGLE_CLIENT_ID))
    return fail(
      "GOOGLE_CLIENT_ID isn't set",
      "Set it, or turn Google login off",
    );
  // An empty AUTH_DOMAINS is valid: admission is then by OWNER_EMAIL and
  // invites only (domainJoin is forced to "invite" below). It never means
  // "any Google account may join".
  const clientId = env.GOOGLE_CLIENT_ID.trim();
  // Hosted installs never hold the shared Google client secret: the broker
  // alone does the code exchange. Fail closed, and never fall back to direct
  // or honour a tenant-supplied GOOGLE_CLIENT_SECRET.
  if (env.HOSTED === "1" && !nonEmpty(env.AUTH_BROKER_URL))
    return fail(
      "a hosted install needs the broker transport and AUTH_BROKER_URL isn't set",
      "Set AUTH_BROKER_URL to the login broker",
    );
  if (nonEmpty(env.AUTH_BROKER_URL)) {
    const transport = resolveBrokerTransport(env, fail);
    return transport ? { clientId, transport } : null;
  }
  if (!nonEmpty(env.GOOGLE_CLIENT_SECRET))
    return fail(
      "GOOGLE_CLIENT_SECRET isn't set",
      "Set it, or turn Google login off",
    );
  return {
    clientId,
    transport: { kind: "direct", secret: env.GOOGLE_CLIENT_SECRET },
  };
}

function microsoftConfig(
  env: Env,
  required: boolean,
  problems: string[],
): OAuthProviderConfig | null {
  const fail = (why: string, todo: string) => {
    if (required)
      problems.push(
        `Microsoft login is on, but ${why}, so Microsoft isn't offered. ${todo}.`,
      );
    return null;
  };
  if (!nonEmpty(env.MICROSOFT_CLIENT_ID))
    return fail(
      "MICROSOFT_CLIENT_ID isn't set",
      "Set it, or turn Microsoft login off",
    );
  const clientId = env.MICROSOFT_CLIENT_ID.trim();
  // Hosted installs never hold Microsoft client secrets directly: the broker
  // alone performs the code exchange and never falls back to direct (#3087).
  if (env.HOSTED === "1" && !nonEmpty(env.AUTH_BROKER_URL))
    return fail(
      "a hosted install needs the broker transport and AUTH_BROKER_URL isn't set",
      "Set AUTH_BROKER_URL to the login broker",
    );
  if (nonEmpty(env.AUTH_BROKER_URL)) {
    const transport = resolveBrokerTransport(env, fail);
    return transport ? { clientId, transport } : null;
  }
  if (!nonEmpty(env.MICROSOFT_CLIENT_SECRET))
    return fail(
      "MICROSOFT_CLIENT_SECRET isn't set",
      "Set it, or turn Microsoft login off",
    );
  return {
    clientId,
    transport: { kind: "direct", secret: env.MICROSOFT_CLIENT_SECRET },
  };
}

function githubConfig(
  env: Env,
  required: boolean,
  problems: string[],
): GithubConfig | null {
  const fail = (why: string, todo: string) => {
    if (required)
      problems.push(
        `GitHub login is on, but ${why}, so GitHub isn't offered. ${todo}.`,
      );
    return null;
  };
  // Hosted installs never hold GitHub client secrets directly: the broker
  // alone performs the code exchange and profile fetch (#3087).
  if (env.HOSTED === "1" && !nonEmpty(env.AUTH_BROKER_URL))
    return fail(
      "a hosted install needs the broker transport and AUTH_BROKER_URL isn't set",
      "Set AUTH_BROKER_URL to the login broker",
    );
  if (nonEmpty(env.AUTH_BROKER_URL)) {
    // Only advertise GitHub as configured on a brokered install when either
    // GITHUB_CLIENT_ID is set or AUTH_PROVIDERS enables github, so installs
    // without GitHub stay zero-D1 and fail closed.
    if (!nonEmpty(env.GITHUB_CLIENT_ID) && !required) return null;
    const transport = resolveBrokerTransport(env, fail);
    return transport
      ? {
          clientId: nonEmpty(env.GITHUB_CLIENT_ID)
            ? env.GITHUB_CLIENT_ID.trim()
            : null,
          transport,
        }
      : null;
  }
  if (!nonEmpty(env.GITHUB_CLIENT_ID))
    return fail(
      "GITHUB_CLIENT_ID isn't set",
      "Set it, or turn GitHub login off",
    );
  if (!nonEmpty(env.GITHUB_CLIENT_SECRET))
    return fail(
      "GITHUB_CLIENT_SECRET isn't set",
      "Set it, or turn GitHub login off",
    );
  const clientId = env.GITHUB_CLIENT_ID.trim();
  return {
    clientId,
    transport: { kind: "direct", clientId, secret: env.GITHUB_CLIENT_SECRET },
  };
}

function appleConfig(
  env: Env,
  required: boolean,
  problems: string[],
): AppleConfig | null {
  const fail = (why: string, todo: string) => {
    if (required)
      problems.push(
        `Apple login is on, but ${why}, so Apple isn't offered. ${todo}.`,
      );
    return null;
  };
  if (!nonEmpty(env.APPLE_CLIENT_ID))
    return fail("APPLE_CLIENT_ID isn't set", "Set it, or turn Apple login off");
  const clientId = env.APPLE_CLIENT_ID.trim();
  // Hosted installs never hold Apple signing keys directly: the broker alone
  // signs the ES256 client_secret and exchanges the code (#3087).
  if (env.HOSTED === "1" && !nonEmpty(env.AUTH_BROKER_URL))
    return fail(
      "a hosted install needs the broker transport and AUTH_BROKER_URL isn't set",
      "Set AUTH_BROKER_URL to the login broker",
    );
  if (nonEmpty(env.AUTH_BROKER_URL)) {
    const transport = resolveBrokerTransport(env, fail);
    return transport ? { clientId, transport } : null;
  }
  if (
    nonEmpty(env.APPLE_TEAM_ID) &&
    nonEmpty(env.APPLE_KEY_ID) &&
    nonEmpty(env.APPLE_PRIVATE_KEY)
  ) {
    return {
      clientId,
      transport: {
        kind: "direct",
        secret: {
          kind: "jwt",
          teamId: env.APPLE_TEAM_ID.trim(),
          keyId: env.APPLE_KEY_ID.trim(),
          privateKey: env.APPLE_PRIVATE_KEY,
        },
      },
    };
  }
  if (nonEmpty(env.APPLE_CLIENT_SECRET)) {
    return {
      clientId,
      transport: {
        kind: "direct",
        secret: { kind: "static", value: env.APPLE_CLIENT_SECRET },
      },
    };
  }
  return fail(
    "neither APPLE_CLIENT_SECRET nor APPLE_TEAM_ID/APPLE_KEY_ID/APPLE_PRIVATE_KEY is set",
    "Set Apple signing credentials, or turn Apple login off",
  );
}

/**
 * Hosted installs never admit by domain: their AUTH_DOMAINS aren't proven owned
 * (M1). Except when AUTH_DOMAIN_JOIN_SOURCE is "owner" and there is exactly
 * one domain: the platform sets it after the owner proved that domain with a
 * fresh Google login (#2520).
 */
function domainJoin(
  env: Env,
  domains: readonly string[],
  problems: string[],
): AuthConfig["domainJoin"] {
  const join = env.AUTH_DOMAIN_JOIN === "member" ? "member" : "invite";
  if (domains.length === 0 && join === "member") {
    problems.push(
      'AUTH_DOMAIN_JOIN is "member", but AUTH_DOMAINS is empty, so there is no domain to join and invites apply.',
    );
    return "invite";
  }
  // Hosted honours "member" only for the owner's proven change (source
  // "owner") and exactly one domain: the one they proved (#2520).
  if (
    env.HOSTED === "1" &&
    join === "member" &&
    !(env.AUTH_DOMAIN_JOIN_SOURCE === "owner" && domains.length === 1)
  ) {
    problems.push(
      'AUTH_DOMAIN_JOIN is "member", but a hosted install admits people by invite only, so invites apply.',
    );
    return "invite";
  }
  return join;
}

function build(env: Env): AuthConfig {
  const problems: string[] = [];
  const providers = parseProviders(env.AUTH_PROVIDERS, problems);
  const parsed = parseDomains(env.AUTH_DOMAINS ?? "");
  for (const d of parsed.invalid)
    problems.push(
      `AUTH_DOMAINS has "${d}", which isn't a valid domain, so it's ignored. Fix or remove it.`,
    );
  const domains = parsed.domains;
  // Set but nothing usable: a typo must not quietly become owner+invite-only.
  const domainsSet = nonEmpty(env.AUTH_DOMAINS);
  if (domainsSet && domains.length === 0)
    problems.push(
      "AUTH_DOMAINS is set but has no valid domain, so no domain is admitted (owner and invites only). Fix it, or clear it on purpose.",
    );

  let turnstile: AuthConfig["turnstile"] = null;
  if (nonEmpty(env.TURNSTILE_SITE_KEY) && nonEmpty(env.TURNSTILE_SECRET))
    turnstile = {
      siteKey: env.TURNSTILE_SITE_KEY.trim(),
      secret: env.TURNSTILE_SECRET,
    };
  else if (nonEmpty(env.TURNSTILE_SITE_KEY) || nonEmpty(env.TURNSTILE_SECRET))
    problems.push(
      "Only one of TURNSTILE_SITE_KEY and TURNSTILE_SECRET is set, so the bot check is off. Set both, or neither.",
    );

  const google = providers.has("google")
    ? googleConfig(env, domains, problems)
    : null;
  const microsoft = microsoftConfig(env, providers.has("microsoft"), problems);
  const github = githubConfig(env, providers.has("github"), problems);
  const apple = appleConfig(env, providers.has("apple"), problems);
  // Same rule as email/send.ts emailEnabled (not imported: it pulls in services).
  const canSend = !!env.EMAIL && !!env.EMAIL_FROM;
  if (providers.has("email") && !canSend)
    problems.push(
      "Email login is on, but sending email isn't set up (EMAIL and EMAIL_FROM), so login codes aren't offered. Set up email sending, or turn email login off.",
    );

  // A4: Turnstile stays optional on self-host, but codes without it let bots
  // spend the install's email quota, so owners hear about it. Hosted already
  // refuses codes without Turnstile (routes/codes.ts): no warning there.
  if (
    providers.has("email") &&
    canSend &&
    env.HOSTED !== "1" &&
    !nonEmpty(env.TURNSTILE_SITE_KEY) &&
    !nonEmpty(env.TURNSTILE_SECRET)
  )
    problems.push(NO_BOT_CHECK);

  return {
    providers,
    domains,
    domainJoin: domainJoin(env, domains, problems),
    emailCodes: providers.has("email") && canSend,
    domainCodes:
      env.EMAIL_CODE_DOMAIN === "on" &&
      providers.has("email") &&
      canSend &&
      !providers.has("google") &&
      turnstile !== null &&
      domains.length > 0,
    guestsReadOnly: env.HOSTED === "1",
    features: parseFeatures(env.FEATURES),
    google,
    microsoft,
    github,
    apple,
    turnstile,
    codeEmailsPerDay:
      intIn(env.CODE_EMAILS_PER_DAY, 1, CODE_EMAILS_MAX) ?? CODE_EMAILS_DEFAULT,
    installKey: nonEmpty(env.INSTALL_ID) ? env.INSTALL_ID.trim() : env.APP_HOST,
    problems,
  };
}

const memo = new WeakMap<Env, AuthConfig>();

/** The sign-in configuration for this env, computed once per env object. */
export function authConfig(env: Env): AuthConfig {
  let c = memo.get(env);
  if (!c) {
    c = build(env);
    memo.set(env, c);
    // Once per env object (an isolate's): the operator sees why a configured
    // sign-in method is off without asking an owner to look.
    if (c.problems.length > 0)
      console.log(
        JSON.stringify({ evt: "auth_config_problems", problems: c.problems }),
      );
  }
  return c;
}

/** Whether this install can send a sign-in code at all (the code request's own rule). */
export function codesAvailable(env: Env, cfg: AuthConfig): boolean {
  if (!cfg.emailCodes) return false;
  return !(env.HOSTED === "1" && !cfg.turnstile);
}

export type ConnectorOAuthConfig =
  | { kind: "direct"; clientId: string; clientSecret: string }
  | { kind: "broker"; url: string; installId: string; signingKey: string }
  | { kind: "unavailable"; reason: string };

/**
 * Resolves OAuth client transport for non-DCR MCP connector presets (#5474).
 * Hosted installs never use tenant-supplied static secrets and fail closed
 * unless AUTH_BROKER_URL, INSTALL_ID, and a valid BROKER_SIGNING_KEY are set.
 */
export function connectorOAuthConfig(
  env: Env,
  preset: StaticOAuthConnectorPreset,
): ConnectorOAuthConfig {
  const spec = CONNECTOR_OAUTH_SPECS[preset];
  const hostedUnavailable = (): ConnectorOAuthConfig => ({
    kind: "unavailable",
    reason: `${spec.name} connector authorization is not available for this hosted workspace right now.`,
  });
  if (nonEmpty(env.AUTH_BROKER_URL)) {
    let url: URL;
    try {
      url = new URL(env.AUTH_BROKER_URL);
    } catch {
      return env.HOSTED === "1"
        ? hostedUnavailable()
        : {
            kind: "unavailable",
            reason: `${spec.name} connector authorization is misconfigured (AUTH_BROKER_URL is not a valid URL).`,
          };
    }
    if (url.protocol !== "https:")
      return env.HOSTED === "1"
        ? hostedUnavailable()
        : {
            kind: "unavailable",
            reason: `${spec.name} connector authorization requires an HTTPS AUTH_BROKER_URL.`,
          };
    if (!nonEmpty(env.INSTALL_ID))
      return env.HOSTED === "1"
        ? hostedUnavailable()
        : {
            kind: "unavailable",
            reason: `${spec.name} connector authorization requires INSTALL_ID for the broker relay.`,
          };
    if (
      !nonEmpty(env.BROKER_SIGNING_KEY) ||
      !isEd25519Pkcs8(env.BROKER_SIGNING_KEY)
    )
      return env.HOSTED === "1"
        ? hostedUnavailable()
        : {
            kind: "unavailable",
            reason: `${spec.name} connector authorization requires a valid Ed25519 BROKER_SIGNING_KEY.`,
          };
    return {
      kind: "broker",
      url: url.origin,
      installId: env.INSTALL_ID.trim(),
      signingKey: env.BROKER_SIGNING_KEY,
    };
  }
  if (env.HOSTED === "1") return hostedUnavailable();
  const clientId = env[spec.clientIdVar];
  const clientSecret = env[spec.clientSecretVar];
  if (nonEmpty(clientId) && nonEmpty(clientSecret)) {
    return {
      kind: "direct",
      clientId: clientId.trim(),
      clientSecret,
    };
  }
  return {
    kind: "unavailable",
    reason: `${spec.name} requires pre-registered OAuth credentials. Set ${spec.clientIdVar} and ${spec.clientSecretVar} to enable this connector.`,
  };
}
