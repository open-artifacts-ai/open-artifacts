import { stmt } from "../db/stmt.js";
import type { Env } from "../env.js";
import { type AuditActor, audit } from "../services/audit.js";
import { authConfig } from "./config.js";

export type LinkOnlyProvider = "github" | "microsoft" | "apple";

export const LINK_ONLY_PROVIDERS: readonly LinkOnlyProvider[] = [
  "microsoft",
  "github",
  "apple",
];

export function isLinkOnlyProvider(p: string): p is LinkOnlyProvider {
  return p === "github" || p === "microsoft" || p === "apple";
}

export const providerGenerationKey = (provider: LinkOnlyProvider) =>
  `auth.provider-generation.${provider}`;

/**
 * Current generation for a link-only provider, or null when disabled.
 * A stored per-instance setting always wins ("" = explicitly off, UUID = on);
 * when absent, AUTH_PROVIDERS stays the self-host default (#3087).
 */
export async function providerGeneration(env: Env, provider: LinkOnlyProvider) {
  const row = await stmt(env.DB, "select value from settings where key = ?1")
    .bind(providerGenerationKey(provider))
    .first<{ value: string }>();
  if (row) return row.value || null;
  return authConfig(env).providers.has(provider) ? "env" : null;
}

/** Reads generations for all link-only providers in one D1 query. */
export async function providerGenerations(
  env: Env,
): Promise<Record<LinkOnlyProvider, string | null>> {
  const keys = LINK_ONLY_PROVIDERS.map(providerGenerationKey);
  const { results } = await stmt(
    env.DB,
    "select key, value from settings where key in (?1, ?2, ?3)",
  )
    .bind(keys[0], keys[1], keys[2])
    .all<{ key: string; value: string }>();
  const map = new Map(results.map((r) => [r.key, r.value]));
  const cfg = authConfig(env);
  const gen = (p: LinkOnlyProvider): string | null => {
    const k = providerGenerationKey(p);
    if (map.has(k)) return map.get(k) || null;
    return cfg.providers.has(p) ? "env" : null;
  };
  return {
    microsoft: gen("microsoft"),
    github: gen("github"),
    apple: gen("apple"),
  };
}

/** Idempotent under retries. Each off-to-on transition gets a new generation. */
export async function setProviderEnabled(
  env: Env,
  provider: LinkOnlyProvider,
  enabled: boolean,
  actor: AuditActor,
) {
  const change = enabled
    ? stmt(
        env.DB,
        "insert into settings (key, value) values (?1, ?2) on conflict(key) do update set value = excluded.value where settings.value = ''",
      ).bind(providerGenerationKey(provider), crypto.randomUUID())
    : stmt(
        env.DB,
        "insert into settings (key, value) values (?1, '') on conflict(key) do update set value = '' where settings.value <> ''",
      ).bind(providerGenerationKey(provider));
  await env.DB.batch([
    change,
    audit(env, "settings.change", { type: "settings", id: "instance" }, actor, {
      detail: { provider, enabled },
      when: { sql: "changes() > 0", args: [] },
    }),
  ]);
}
