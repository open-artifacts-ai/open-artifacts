import {
  AUTH,
  type AuthProviders,
  type FeatureFlag,
  type InstanceSignIn,
} from "@oa/shared";
import { featuresOf } from "../billing/features.js";
import type { Env } from "../env.js";
import { type AuthConfig, authConfig } from "./config.js";
import { providerGenerations } from "./provider-sessions.js";

// What sign-in this install offers, for GET AUTH.providers and Me.instance.
// Config only for authProviders(); authProvidersLive() adds per-instance
// enabled Microsoft/GitHub/Apple providers when any of them are configured.

/** Starts Access sign-in from the SPA chooser in direct mode (AUTH.login otherwise goes to the chooser). */
export const ACCESS_START = `${AUTH.login}?via=access`;

export const signInMode = (cfg: AuthConfig): "access" | "direct" =>
  cfg.providers.has("google") ||
  cfg.providers.has("email") ||
  cfg.providers.has("microsoft") ||
  cfg.providers.has("github") ||
  cfg.providers.has("apple")
    ? "direct"
    : "access";

/**
 * Google is offered only on a complete transport: direct with its client
 * secret, or the broker with its URL, install id and signing key. (config.ts
 * already fails closed; this keeps a half-configured Google off the list.)
 */
export function googleOffered(cfg: AuthConfig): boolean {
  const t = cfg.google?.transport;
  if (!t) return false;
  if (t.kind === "direct") return t.secret.length > 0;
  return t.url.length > 0 && t.installId.length > 0 && t.signingKey.length > 0;
}

/** #359 AuthProvidersSchema: only enabled, fully configured providers (config only, zero D1). */
export function authProviders(env: Env): AuthProviders {
  const cfg = authConfig(env);
  const mode = signInMode(cfg);
  const providers: AuthProviders["providers"] = [];
  if (cfg.providers.has("access"))
    providers.push({
      id: "access",
      start: mode === "access" ? AUTH.login : ACCESS_START,
    });
  if (googleOffered(cfg))
    providers.push({
      id: "google",
      start: AUTH.loginGoogle,
      domains: [...cfg.domains],
    });
  if (cfg.providers.has("microsoft") && cfg.microsoft)
    providers.push({ id: "microsoft", start: AUTH.loginMicrosoft });
  if (cfg.providers.has("github") && cfg.github)
    providers.push({ id: "github", start: AUTH.loginGithub });
  if (cfg.providers.has("apple") && cfg.apple)
    providers.push({ id: "apple", start: AUTH.loginApple });
  // Only when codes can be sent (cfg.emailCodes): email on without email
  // sending is a problem the owner sees, not a code that never arrives.
  if (cfg.emailCodes)
    providers.push({
      id: "email",
      domainCodes: cfg.domainCodes,
      guests: true,
      ...(cfg.turnstile ? { turnstileSiteKey: cfg.turnstile.siteKey } : {}),
    });
  return { mode, providers, hosted: env.HOSTED === "1" };
}

/**
 * Live AuthProviders for GET /auth/providers (#3087): fast-paths with zero D1
 * when none of Microsoft/GitHub/Apple are configured; otherwise honors
 * per-instance settings overrides (enabled/disabled).
 */
export async function authProvidersLive(env: Env): Promise<AuthProviders> {
  const cfg = authConfig(env);
  if (!cfg.microsoft && !cfg.github && !cfg.apple) return authProviders(env);
  const gens = await providerGenerations(env);
  const msOn = Boolean(cfg.microsoft && gens.microsoft);
  const ghOn = Boolean(cfg.github && gens.github);
  const appleOn = Boolean(cfg.apple && gens.apple);
  const mode =
    signInMode(cfg) === "direct" || msOn || ghOn || appleOn
      ? "direct"
      : "access";
  const providers: AuthProviders["providers"] = [];
  if (cfg.providers.has("access"))
    providers.push({
      id: "access",
      start: mode === "access" ? AUTH.login : ACCESS_START,
    });
  if (googleOffered(cfg))
    providers.push({
      id: "google",
      start: AUTH.loginGoogle,
      domains: [...cfg.domains],
    });
  if (msOn) providers.push({ id: "microsoft", start: AUTH.loginMicrosoft });
  if (ghOn) providers.push({ id: "github", start: AUTH.loginGithub });
  if (appleOn) providers.push({ id: "apple", start: AUTH.loginApple });
  if (cfg.emailCodes)
    providers.push({
      id: "email",
      domainCodes: cfg.domainCodes,
      guests: true,
      ...(cfg.turnstile ? { turnstileSiteKey: cfg.turnstile.siteKey } : {}),
    });
  return { mode, providers, hosted: env.HOSTED === "1" };
}

/** Me.instance.signIn; with `owner`, also why configured sign-in is off (problems). */
export async function instanceSignIn(
  env: Env,
  owner = false,
): Promise<InstanceSignIn> {
  const p = await authProvidersLive(env);
  const out: InstanceSignIn = {
    mode: p.mode,
    providers: p.providers.map((x) => x.id),
  };
  if (owner) out.problems = [...authConfig(env).problems];
  return out;
}

/** Me.instance.features: FEATURES plus guests_read_only (reported only; on for every install since parity 2). */
export function instanceFeatures(env: Env): FeatureFlag[] {
  const cfg = authConfig(env);
  const features = featuresOf(env);
  return cfg.guestsReadOnly ? [...features, "guests_read_only"] : [...features];
}
