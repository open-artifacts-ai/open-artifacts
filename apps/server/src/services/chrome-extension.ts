import type { Grant, GrantSummary } from "@cloudflare/workers-oauth-provider";
import {
  CHROME_EXTENSION_OAUTH_CLIENT_NAME,
  type ChromeExtensionStatus,
  type ChromeExtensionStatusPutInput,
} from "@oa/shared";
import { stmt } from "../db/stmt.js";
import type { Env } from "../env.js";
import { listAllUserGrants } from "../mcp/oauth-api.js";
import { OAuthStoreConfigError, oauthEnv } from "../mcp/oauth-store.js";

// #6011: Chrome extension account status (connected via OAuth + account-level
// Save-from-URL offer dismissal), behind Quonfig flag `capture.chrome_extension`.

type PrefsRow = {
  offer_dismissed_at: number | null;
};

type GrantMetadataLike = {
  clientName?: unknown;
  redirectKind?: unknown;
  redirectHost?: unknown;
  redirectPath?: unknown;
};

/** Exact 32 lowercase [a-p] Chrome extension ID. */
const CHROME_EXT_ID_RE = /^[a-p]{32}$/;

/** Exact Chrome extension OAuth redirect host: 32 lowercase [a-p] extension ID + `.chromiumapp.org`. */
const CHROME_EXT_HOST_RE = /^([a-p]{32})\.chromiumapp\.org$/;

/** Exact OAuth callback path registered by `@oa/chrome-extension` (`identity.getRedirectURL("oauth-callback")`). */
export const CHROME_EXTENSION_OAUTH_CALLBACK_PATH = "/oauth-callback" as const;

/**
 * Parses `env.CHROME_EXTENSION_IDS` (comma-separated list of 32-char `[a-p]`
 * Chrome extension IDs) into a normalized Set. Empty or invalid tokens are
 * ignored; an unset/empty value returns an empty Set (fail closed).
 */
export function parseTrustedChromeExtensionIds(
  raw: string | undefined,
): Set<string> {
  const ids = new Set<string>();
  if (!raw) return ids;
  for (const token of raw.split(",")) {
    const id = token.trim().toLowerCase();
    if (CHROME_EXT_ID_RE.test(id)) {
      ids.add(id);
    }
  }
  return ids;
}

/**
 * True only when an OAuth grant's server-recorded metadata matches a
 * configured trusted Open Artifacts Chrome extension across all four checks:
 * 1. `allowedIds` is non-empty and contains the redirect host's extension ID,
 * 2. Validated hosted redirect host matching `^[a-p]{32}\.chromiumapp\.org$`
 *    (matching `CHROME_EXTENSION_ORIGIN`),
 * 3. Exact callback path `/oauth-callback`, and
 * 4. Exact `clientName === "Open Artifacts Chrome Extension"`.
 *
 * Fails closed whenever `allowedIds` is empty and never matches on `clientName`
 * alone or arbitrary `*.chromiumapp.org` clients.
 */
export function isChromeExtensionGrant(
  grant: Pick<GrantSummary, "metadata">,
  allowedIds: ReadonlySet<string>,
): boolean {
  if (allowedIds.size === 0) return false;
  const m = (grant.metadata ?? {}) as GrantMetadataLike;
  if (m.redirectKind !== undefined && m.redirectKind !== "hosted") {
    return false;
  }
  if (typeof m.redirectHost !== "string") {
    return false;
  }
  const hostMatch = CHROME_EXT_HOST_RE.exec(
    m.redirectHost.trim().toLowerCase(),
  );
  const extId = hostMatch?.[1];
  if (!extId || !allowedIds.has(extId)) {
    return false;
  }
  if (
    typeof m.redirectPath !== "string" ||
    m.redirectPath !== CHROME_EXTENSION_OAUTH_CALLBACK_PATH
  ) {
    return false;
  }
  if (
    typeof m.clientName !== "string" ||
    m.clientName.trim() !== CHROME_EXTENSION_OAUTH_CLIENT_NAME
  ) {
    return false;
  }
  return true;
}

/**
 * True only for a live, post-exchange OAuth grant belonging to
 * `(expectedUserId, expectedGrantId)`:
 * - Rejects pending authorization grants whose `authCodeWrappedKey` has not
 *   yet been cleared by `/oauth/token` exchange.
 * - Requires a live `refreshTokenId` issued by token exchange.
 * - Rejects grants whose `expiresAt` (Unix seconds) is at or before `nowMs`.
 */
export function isLiveExchangedGrant(
  grant: Pick<
    Grant,
    "id" | "userId" | "authCodeWrappedKey" | "refreshTokenId" | "expiresAt"
  >,
  expectedUserId: string,
  expectedGrantId: string,
  nowMs = Date.now(),
): boolean {
  if (grant.id !== expectedGrantId || grant.userId !== expectedUserId) {
    return false;
  }
  if (grant.authCodeWrappedKey != null) return false;
  if (
    typeof grant.refreshTokenId !== "string" ||
    grant.refreshTokenId.length === 0
  ) {
    return false;
  }
  if (typeof grant.expiresAt === "number" && grant.expiresAt * 1000 <= nowMs) {
    return false;
  }
  return true;
}

/**
 * True while `userId` holds at least one live, exchanged Chrome extension
 * OAuth grant matching `env.CHROME_EXTENSION_IDS`. Fails closed immediately
 * (without scanning OAuth KV) when `CHROME_EXTENSION_IDS` is unset/empty.
 * Pending consent approvals (before `/oauth/token`), expired grants, and
 * revoked grants all return `false`.
 */
export async function hasChromeExtensionGrant(
  env: Env,
  userId: string,
  nowMs = Date.now(),
): Promise<boolean> {
  const allowedIds = parseTrustedChromeExtensionIds(env.CHROME_EXTENSION_IDS);
  if (allowedIds.size === 0) return false;
  try {
    const storeEnv = oauthEnv(env);
    const { items } = await listAllUserGrants(storeEnv, userId);
    const candidates = items.filter((g) =>
      isChromeExtensionGrant(g, allowedIds),
    );
    if (candidates.length === 0) return false;
    for (const candidate of candidates) {
      const full = await storeEnv.OAUTH_KV.get<Grant>(
        `grant:${userId}:${candidate.id}`,
        "json",
      );
      if (full && isLiveExchangedGrant(full, userId, candidate.id, nowMs)) {
        return true;
      }
    }
    return false;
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
  nowMs = Date.now(),
): Promise<ChromeExtensionStatus> {
  const [connected, offerDismissed] = await Promise.all([
    hasChromeExtensionGrant(env, userId, nowMs),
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
  return getChromeExtensionStatus(env, userId, now);
}
