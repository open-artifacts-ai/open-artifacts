import {
  brokerConnectorStatusRequest,
  CONNECTOR_OAUTH_SPECS,
  isStaticOAuthConnectorPreset,
  STATIC_OAUTH_CONNECTOR_PRESETS,
  type StaticOAuthConnectorPreset,
} from "@oa/auth-core";
import type { ConnectorCatalogItem } from "@oa/shared";
import { brokerFetch } from "../auth/broker-transport.js";
import { connectorOAuthConfig } from "../auth/config.js";
import type { Env } from "../env.js";
import { catalogFor } from "./connector-tools.js";

/** How long a relay's answer is trusted, so a page load costs at most one probe per preset. */
const TTL_MS = 30_000;
const answers = new Map<string, { configured: boolean | null; at: number }>();
/** A relay that doesn't answer must not hold a page load. */
const PROBE_MS = 3_000;

/** Drops every remembered answer. Tests use it; production lets answers expire. */
export function clearConnectorAvailabilityCache() {
  answers.clear();
}

/** What a person is told when the relay holds no app for the preset. Never names infrastructure. */
export function notSetUpReason(preset: StaticOAuthConnectorPreset) {
  return `${CONNECTOR_OAUTH_SPECS[preset].name} sign-in isn't set up for this workspace yet. Try again later.`;
}

/**
 * Whether the relay behind a brokered preset holds the app credentials for it.
 * `null` when it can't be told (an older relay, a refused gate, a network
 * error): the flow then runs, and a `not_configured` callback is handled
 * cleanly instead.
 */
async function relayConfigured(
  env: Env,
  preset: StaticOAuthConnectorPreset,
  cfg: { url: string; installId: string; signingKey: string },
): Promise<boolean | null> {
  const key = `${cfg.url}|${cfg.installId}|${preset}`;
  const hit = answers.get(key);
  if (hit && Date.now() - hit.at < TTL_MS) return hit.configured;
  const configured = await ask(env, preset, cfg);
  answers.set(key, { configured, at: Date.now() });
  return configured;
}

async function ask(
  env: Env,
  preset: StaticOAuthConnectorPreset,
  cfg: { url: string; installId: string; signingKey: string },
): Promise<boolean | null> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const res = await Promise.race([
      brokerConnectorStatusRequest(cfg, preset).then((req) =>
        brokerFetch(env, "auth", req),
      ),
      new Promise<null>((resolve) => {
        timer = setTimeout(resolve, PROBE_MS, null);
      }),
    ]);
    if (!res?.ok) {
      await res?.body?.cancel();
      return null;
    }
    const body = (await res.json().catch(() => null)) as {
      configured?: unknown;
    } | null;
    return typeof body?.configured === "boolean" ? body.configured : null;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Why a preset can't be connected right now, or null when it can (or when that
 * can't be told). Checks static catalog availability, this install's own
 * configuration, and for a brokered install, the relay.
 */
export async function presetUnavailableReason(
  env: Env,
  presetId: string | null | undefined,
): Promise<string | null> {
  if (!presetId) return null;
  const item = catalogFor(env).find((p) => p.presetId === presetId);
  if (item?.available === false) {
    return item.unavailableReason ?? `${item.name} isn't available right now.`;
  }
  if (!isStaticOAuthConnectorPreset(presetId)) return null;
  const cfg = connectorOAuthConfig(env, presetId);
  if (cfg.kind === "unavailable") return cfg.reason;
  if (cfg.kind === "direct") return null;
  return (await relayConfigured(env, presetId, cfg)) === false
    ? notSetUpReason(presetId)
    : null;
}

/** Every preset this install can't connect right now (static or catalog-blocked), by preset id. */
export async function unavailablePresets(
  env: Env,
): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  for (const item of catalogFor(env)) {
    if (item.available === false) {
      out[item.presetId] =
        item.unavailableReason ?? `${item.name} isn't available right now.`;
    }
  }
  await Promise.all(
    STATIC_OAUTH_CONNECTOR_PRESETS.map(async (preset) => {
      const reason = await presetUnavailableReason(env, preset);
      if (reason) out[preset] = reason;
    }),
  );
  return out;
}

/** The directory with each preset's real availability, relay included. */
export async function catalogWithAvailability(
  env: Env,
): Promise<ConnectorCatalogItem[]> {
  const unavailable = await unavailablePresets(env);
  return catalogFor(env).map((item) => {
    const reason = unavailable[item.presetId];
    if (!reason) return item;
    return { ...item, available: false, unavailableReason: reason };
  });
}
