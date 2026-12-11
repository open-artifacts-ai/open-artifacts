import { z } from "zod";

/**
 * Runtime rollout flags, owned by Quonfig (#3947). Compiled defaults
 * (DEFAULT_RUNTIME_FLAGS) are what an install without Quonfig (self-host,
 * local dev, tests) gets, and what any key absent from a Quonfig snapshot
 * keeps:
 *
 * - GA flags (`GA_RUNTIME_FLAGS`) default to `true`. The key stays a
 *   kill-switch: Quonfig or FLAG_OVERRIDES=<key>=false still turns it off,
 *   until a cleanup PR removes the flag and its off path.
 * - Experimental and rollout flags default to `false`: one turns on only when
 *   Quonfig (or FLAG_OVERRIDES, or the legacy FEATURES env) says so.
 *
 * Strict separation: billing/entitlements (TIER_FEATURES, PLAN) and security
 * authz stay authoritative and are never overridden by a runtime flag. These
 * keys are rollout & visibility switches only.
 *
 * `design.enabled`: Collaborative Design artifacts and native canvas (#3488).
 * `slides.enabled`: Native Slides format and two-window presentation (#3526).
 * `slides.manual_edit`: Manual editing for Slide artifacts with Docs-consistent chrome and visual canvas (#4232, requires `slides.enabled`).
 * `folders.enabled`: the Folders surface (#1499) is on.
 * `comments.page_chat`: page chat is on for the install (off everywhere by
 * default; the legacy FEATURES=page_chat fallback still turns it on, #3910).
 * `comments.ask_cards_v2`: the v2 ask-card UI (#3835 and siblings).
 * `agents.consolidated_view`: the consolidated Agents view (#3933 PR 2).
 * `auth.readonly_tokens`: scoped read-only personal access tokens (#3997).
 * `artifacts.pdf_export`: server-side PDF export (`download_pdf` MCP tool + Viewer menu, #3996).
 * `artifacts.streams`: live telemetry streams (M4, #3998).
 * `asks.phase2`: One Ask, Many Pages Phase 2 — answer-in-place on placed ask
 * cards and the dedicated Decisions sidebar view (#2456).
 * `artifacts.slug_urls`: optional human-readable slugged artifact URLs
 * `/@<handle>/<slug>` with permanent 308 redirects (#3997 Slice 2). Slug rule
 * (#4296), the same for PATCH and publish_artifact: a page gets its slug from
 * its title once (at creation, or at its first title change if it has none);
 * later title changes keep it. Only PATCH `{ slug }` moves it, and the old
 * slug 308s. A changed `@handle` 308s too (`user_handle_redirects`).
 * `artifacts.esigning`: legal e-signing on artifacts (#4005).
 * `docs.suggesting_and_ask_bar`: Docs Suggesting mode, Comments sidebar
 * suggestion cards, floating bottom bar, Ask Agent, and in-doc @-mentions (#4142).
 * `inbox.search_v2`: GitHub-style inbox query parser and ACL-scoped inbox search/facets API (#4145).
 * `artifacts.inline_edit`: surgical inline text editing on HTML & Markdown
 * artifacts with session-coalesced versioning (#4143).
 * `library.header_v2`: Simplified 1-row Library toolbar, single Filter popover, unified Agent picker, and compact Upload dropzone (#4163).
 * `library.dnd_context_menu`: Drag-and-drop artifacts onto folders and Google Drive-style custom right-click context menu (#4194).
 * `memory.enabled`: Shared Memory connection (`/memory/mcp`) and its OAuth resource (#1217).
 * `analytics.mcp_tracking`: privacy-safe server-side PostHog MCP usage tracking across `/mcp` and `/memory/mcp` (#4251).
 * `desktop.app`: Desktop app OAuth/PKCE sign-in endpoints (`/auth/desktop/*`, #4270).
 */
export const FLAG_SLUG_URLS = "artifacts.slug_urls" as const;
/** Runtime flag key for legal e-signing (#4005). */
export const ESIGNING_FLAG = "artifacts.esigning" as const;
/** Runtime flag key for server-side PDF export (#3996). */
export const PDF_EXPORT_FLAG = "artifacts.pdf_export" as const;
/** Runtime flag key for Docs Suggesting mode & Ask Bar upgrades (#4142). */
export const DOCS_SUGGESTING_FLAG = "docs.suggesting_and_ask_bar" as const;
/** Runtime flag key for Inbox search & facets v2 (#4145). */
export const INBOX_SEARCH_V2_FLAG = "inbox.search_v2" as const;
/** Runtime flag key for surgical inline editing (#4143). */
export const INLINE_EDIT_FLAG = "artifacts.inline_edit" as const;
/** Runtime flag key for Library header & filters simplification v2 (#4163). */
export const LIBRARY_HEADER_V2_FLAG = "library.header_v2" as const;
/** Runtime flag key for Library drag-and-drop and right-click context menu (#4194). */
export const LIBRARY_DND_CONTEXT_MENU_FLAG =
  "library.dnd_context_menu" as const;
/** Runtime flag key for Shared Memory (/memory/mcp, #1217). */
export const MEMORY_FLAG = "memory.enabled" as const;
/** Runtime flag key for manual editing on Slide artifacts (#4232, requires `slides.enabled`). */
export const SLIDES_MANUAL_EDIT_FLAG = "slides.manual_edit" as const;
/** Runtime flag key for privacy-safe PostHog MCP tracking across /mcp and /memory/mcp (#4251). */
export const ANALYTICS_MCP_TRACKING_FLAG = "analytics.mcp_tracking" as const;
/** Runtime flag key for Desktop app OAuth/PKCE sign-in endpoints (/auth/desktop/*, #4270). */
export const DESKTOP_APP_FLAG = "desktop.app" as const;

export const RUNTIME_FLAGS = [
  "design.enabled",
  "slides.enabled",
  SLIDES_MANUAL_EDIT_FLAG,
  "folders.enabled",
  "comments.page_chat",
  "comments.ask_cards_v2",
  "agents.consolidated_view",
  "auth.readonly_tokens",
  PDF_EXPORT_FLAG,
  "artifacts.streams",
  "asks.phase2",
  FLAG_SLUG_URLS,
  ESIGNING_FLAG,
  DOCS_SUGGESTING_FLAG,
  INBOX_SEARCH_V2_FLAG,
  INLINE_EDIT_FLAG,
  LIBRARY_HEADER_V2_FLAG,
  LIBRARY_DND_CONTEXT_MENU_FLAG,
  MEMORY_FLAG,
  ANALYTICS_MCP_TRACKING_FLAG,
  DESKTOP_APP_FLAG,
] as const;

export type RuntimeFlagKey = (typeof RUNTIME_FLAGS)[number];

/**
 * Generally available flags: compiled default `true`, the Quonfig key kept as
 * a kill-switch until its cleanup PR (Leo's pick, 2026-12-11).
 */
export const GA_RUNTIME_FLAGS = [
  "folders.enabled",
  "comments.ask_cards_v2",
  "asks.phase2",
  LIBRARY_HEADER_V2_FLAG,
  INBOX_SEARCH_V2_FLAG,
  DOCS_SUGGESTING_FLAG,
  PDF_EXPORT_FLAG,
] as const satisfies readonly RuntimeFlagKey[];

/** Live telemetry streams runtime flag key (#3998). */
export const STREAMS_FLAG: RuntimeFlagKey = "artifacts.streams";

/** The full evaluated flag set, one boolean per runtime flag. */
export type RuntimeFlags = Record<RuntimeFlagKey, boolean>;

/**
 * Every runtime flag's compiled default: GA flags on, everything else off.
 * Quonfig can still set a GA flag to `false` as a kill-switch.
 */
export const DEFAULT_RUNTIME_FLAGS: RuntimeFlags = {
  "design.enabled": false,
  "slides.enabled": false,
  [SLIDES_MANUAL_EDIT_FLAG]: false,
  "folders.enabled": true,
  "comments.page_chat": false,
  "comments.ask_cards_v2": true,
  "agents.consolidated_view": false,
  "auth.readonly_tokens": false,
  "artifacts.pdf_export": true,
  "artifacts.streams": false,
  "asks.phase2": true,
  "artifacts.slug_urls": false,
  [ESIGNING_FLAG]: false,
  [DOCS_SUGGESTING_FLAG]: true,
  [INBOX_SEARCH_V2_FLAG]: true,
  [INLINE_EDIT_FLAG]: false,
  [LIBRARY_HEADER_V2_FLAG]: true,
  [LIBRARY_DND_CONTEXT_MENU_FLAG]: false,
  [MEMORY_FLAG]: false,
  [ANALYTICS_MCP_TRACKING_FLAG]: false,
  [DESKTOP_APP_FLAG]: false,
};

/**
 * Me.flags: every runtime flag, present in full (no secret or rule leaks).
 * Newly added flags default to `false` so a newer dashboard talking to the
 * previous server during deploy skew never rejects `/me`. That holds for GA
 * flags too: a server that omits a key predates the feature, so it reads off.
 */
export const RuntimeFlagsSchema = z.object({
  "design.enabled": z.boolean().default(false),
  "slides.enabled": z.boolean().default(false),
  [SLIDES_MANUAL_EDIT_FLAG]: z.boolean().default(false),
  "folders.enabled": z.boolean(),
  "comments.page_chat": z.boolean(),
  "comments.ask_cards_v2": z.boolean(),
  "agents.consolidated_view": z.boolean(),
  "auth.readonly_tokens": z.boolean(),
  "artifacts.pdf_export": z.boolean(),
  "artifacts.streams": z.boolean(),
  "asks.phase2": z.boolean(),
  "artifacts.slug_urls": z.boolean(),
  [ESIGNING_FLAG]: z.boolean(),
  [DOCS_SUGGESTING_FLAG]: z.boolean().default(false),
  [INBOX_SEARCH_V2_FLAG]: z.boolean().default(false),
  [INLINE_EDIT_FLAG]: z.boolean().default(false),
  [LIBRARY_HEADER_V2_FLAG]: z.boolean().default(false),
  [LIBRARY_DND_CONTEXT_MENU_FLAG]: z.boolean().default(false),
  [MEMORY_FLAG]: z.boolean().default(false),
  [ANALYTICS_MCP_TRACKING_FLAG]: z.boolean().default(false),
  [DESKTOP_APP_FLAG]: z.boolean().default(false),
});

/** `key` names a runtime flag. */
export const isRuntimeFlagKey = (key: string): key is RuntimeFlagKey =>
  (RUNTIME_FLAGS as readonly string[]).includes(key);

/**
 * Parse a FLAG_OVERRIDES env value: a comma list of `key` or `key=value`.
 * A bare `key` turns the flag on; a value of `true`/`false`/`1`/`0`/`on`/
 * `off`/`yes`/`no` (any case) sets it, anything else is read as `false`.
 * Unknown keys and empty entries are dropped. The only parser: import it from
 * here. Returns only the overridden keys, so it composes over
 * DEFAULT_RUNTIME_FLAGS.
 */
export function parseFlagOverrides(
  raw: string | undefined,
): Partial<RuntimeFlags> {
  const out: Partial<RuntimeFlags> = {};
  if (!raw) return out;
  for (const part of raw.split(",")) {
    const item = part.trim();
    if (!item) continue;
    const eq = item.indexOf("=");
    const key = (eq === -1 ? item : item.slice(0, eq)).trim();
    if (!isRuntimeFlagKey(key)) continue;
    const val = eq === -1 ? "true" : item.slice(eq + 1).trim();
    out[key] = val === "" ? true : /^(1|true|on|yes)$/i.test(val);
  }
  return out;
}
