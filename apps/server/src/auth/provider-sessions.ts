import { stmt } from "../db/stmt.js";
import type { Env } from "../env.js";
import { type AuditActor, audit } from "../services/audit.js";

export type LinkOnlyProvider = "github" | "microsoft" | "apple";

export function isLinkOnlyProvider(p: string): p is LinkOnlyProvider {
  return p === "github" || p === "microsoft" || p === "apple";
}

export const providerGenerationKey = (provider: LinkOnlyProvider) =>
  `auth.provider-generation.${provider}`;

/** Absence or an empty generation means the method is off. */
export async function providerGeneration(env: Env, provider: LinkOnlyProvider) {
  return (
    (await stmt(env.DB, "select value from settings where key = ?1")
      .bind(providerGenerationKey(provider))
      .first<string>("value")) || null
  );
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
        "update settings set value = '' where key = ?1 and value <> ''",
      ).bind(providerGenerationKey(provider));
  await env.DB.batch([
    change,
    audit(env, "settings.change", { type: "settings", id: "instance" }, actor, {
      detail: { provider, enabled },
      when: { sql: "changes() > 0", args: [] },
    }),
  ]);
}
