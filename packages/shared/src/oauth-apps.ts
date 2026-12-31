import { isMemoryResource } from "./memory.js";

/**
 * Internal OA bridge / legacy generic Memory grants hidden from Connected apps
 * (#6135): Desktop sign-in helpers and legacy pre-fix "Open Artifacts Memory"
 * bridge grants.
 */
const INTERNAL_OR_LEGACY_BRIDGE_RE =
  /^open\s+artifacts(?:\s+desktop)?(?:\s+memory)?(?:\s+v?\d[\w.-]*)?$/i;

/** Server fallback name for gateway grants recorded before clientName propagation (#6048). */
export const GATEWAY_SERVER_FALLBACK_NAME = "MCP gateway";

/** User-facing fallback display name for unnamed legacy gateway grants (cloud#869). */
export const FALLBACK_GATEWAY_APP_NAME = "Connected app";

export type ConnectedAppGrantLike = {
  grantId: string;
  clientName: string;
  resource?: string | null;
  source?: "oauth" | "gateway";
};

/**
 * True for internal Open Artifacts Desktop / legacy generic Memory bridge
 * grants that should not appear as user-facing AI app rows (#6135).
 */
export function isExcludedBridgeGrant(
  c: Pick<ConnectedAppGrantLike, "clientName" | "resource">,
): boolean {
  const name = c.clientName.trim();
  if (!name) return isMemoryResource(c.resource);
  return INTERNAL_OR_LEGACY_BRIDGE_RE.test(name);
}

/** True for an unnamed legacy gateway grant (empty, "MCP gateway", or "Connected app"). */
export function isFallbackGatewayGrant(
  c: Pick<ConnectedAppGrantLike, "clientName" | "source">,
): boolean {
  if (c.source !== "gateway") return false;
  const trimmed = c.clientName.trim();
  return (
    !trimmed ||
    trimmed === GATEWAY_SERVER_FALLBACK_NAME ||
    trimmed === FALLBACK_GATEWAY_APP_NAME
  );
}

/** Strips trailing version suffixes (e.g. "Google Antigravity 0.1.0" -> "Google Antigravity"). */
export function shortAppDisplayName(raw: string): string {
  return (
    raw
      .replace(/\s+memory$/i, "")
      .replace(/\s+v?\d+(?:\.\d+)+(?:-[\w.-]+)?$/i, "")
      .trim() || raw.trim()
  );
}

/**
 * Canonical AI app key shared between Settings › Connected apps and
 * `PATCH /api/v1/oauth-clients` so every direct OAuth + gateway grant for the
 * same AI app collapses into one row and toggles atomically server-side (#6135).
 */
export function canonicalAppKey(clientName: string): string {
  const base = shortAppDisplayName(clientName).toLowerCase();
  if (/antigravity|\bagy\b/.test(base)) return "antigravity";
  if (/claude\s+code/.test(base)) return "claude-code";
  if (/claude\s+desktop/.test(base)) return "claude-desktop";
  if (/claude\s+web/.test(base)) return "claude-web";
  if (/^claude$/.test(base)) return "claude";
  if (/chatgpt/.test(base)) return "chatgpt";
  if (/codex/.test(base)) return "codex";
  if (/cursor/.test(base)) return "cursor";
  if (/opencode/.test(base)) return "opencode";
  if (/orca/.test(base)) return "orca";
  return base;
}

/**
 * Grouping bucket key for a Connected apps grant, or `null` when excluded as
 * an internal/legacy bridge grant:
 * - Unnamed legacy gateway grants stay distinct (`fallback:<grantId>`).
 * - All named grants for the same canonical AI app share `app:<canonicalKey>`.
 */
export function connectedAppBucketKey(c: ConnectedAppGrantLike): string | null {
  if (isExcludedBridgeGrant(c)) return null;
  if (isFallbackGatewayGrant(c)) return `fallback:${c.grantId}`;
  return `app:${canonicalAppKey(c.clientName)}`;
}
