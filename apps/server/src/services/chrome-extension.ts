import type { GrantSummary } from "@cloudflare/workers-oauth-provider";
import {
  CHROME_EXTENSION_OAUTH_CLIENT_NAME,
  type ChromeExtensionStatus,
  type ChromeExtensionStatusPutInput,
} from "@oa/shared";
import { stmt } from "../db/stmt.js";
import type { Env } from "../env.js";
import { listAllUserGrants } from "../mcp/oauth-api.js";
import { OAuthStoreConfigError } from "../mcp/oauth-store.js";

// #6011: Chrome extension account status (connected via OAuth + account-level
// Save-from-URL offer dismissal), behind Quonfig flag `capture.chrome_extension`.

type PrefsRow = {
  offer_dismissed_at: number | null;
};

type GrantMetadataLike = {
  clientName?: unknown;
  redirectHost?: unknown;
};

const CHROME_EXT_HOST_RE =
  /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.chromiumapp\.org$/;

/**
 * True when an OAuth grant belongs to the Open Artifacts Chrome extension:
 * either its validated redirect host is a Chrome extension OAuth domain
 * (`<id>.chromiumapp.org`), or its client name matches the extension's
 * registered `OAUTH_CLIENT_NAME`.
 */
export function isChromeExtensionGrant(
  grant: Pick<GrantSummary, "metadata">,
): boolean {
  const m = (grant.metadata ?? {}) as GrantMetadataLike;
  if (
    typeof m.redirectHost === "string" &&
    CHROME_EXT_HOST_RE.test(m.redirectHost.trim().toLowerCase())
  ) {
    return true;
  }
  if (
    typeof m.clientName === "string" &&
    m.clientName.trim() === CHROME_EXTENSION_OAUTH_CLIENT_NAME
  ) {
    return true;
  }
  return false;
}

/** True while `userId` holds at least one live Chrome extension OAuth grant. */
export async function hasChromeExtensionGrant(
  env: Env,
  userId: string,
): Promise<boolean> {
  try {
    const { items } = await listAllUserGrants(env, userId);
    return items.some((g) => isChromeExtensionGrant(g));
  } catch (err) {
    if (err instanceof OAuthStoreConfigError) return false;
    throw err;
  }
}

async function readOfferDismissed(env: Env, userId: string): Promise<boolean> {
  const row = await stmt(
    env.DB,
    `select offer_dismissed_at from chrome_extension_prefs where user_id = ?1`,
  )
    .bind(userId)
    .first<PrefsRow>();
  return row?.offer_dismissed_at != null;
}

/** GET /api/v1/capture/chrome-extension — strictly side-effect-free. */
export async function getChromeExtensionStatus(
  env: Env,
  userId: string,
): Promise<ChromeExtensionStatus> {
  const [connected, offerDismissed] = await Promise.all([
    hasChromeExtensionGrant(env, userId),
    readOfferDismissed(env, userId),
  ]);
  return { connected, offerDismissed };
}

/** PUT /api/v1/capture/chrome-extension — persist account-level offer dismissal. */
export async function updateChromeExtensionStatus(
  env: Env,
  userId: string,
  input: ChromeExtensionStatusPutInput,
  now = Date.now(),
): Promise<ChromeExtensionStatus> {
  const dismissedAt = input.offerDismissed ? now : null;
  await stmt(
    env.DB,
    `insert into chrome_extension_prefs (user_id, offer_dismissed_at, updated_at)
     values (?1, ?2, ?3)
     on conflict (user_id) do update set
       offer_dismissed_at = case
         when ?2 is null then null
         else coalesce(chrome_extension_prefs.offer_dismissed_at, ?2)
       end,
       updated_at = ?3`,
  )
    .bind(userId, dismissedAt, now)
    .run();
  return getChromeExtensionStatus(env, userId);
}
