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
 * `docs.enabled`: Workers Free self-hosted Docs creation plus inline comment/Ask anchors (#2535) and direct agent edit highlights (#2118); hosted and Workers Paid Docs creation remains GA (#4843) and existing docs remain usable.
 * `design.enabled`: Collaborative Design artifacts and native canvas (#3488).
 * `slides.manual_edit`: Manual editing for Slide artifacts with Docs-consistent chrome and visual canvas (#4232).
 * `comments.permalinks`: link to individual comments and Inbox replies (#4790).
 * `comments.freehand_drawings`: freehand drawing comment anchors on images and PDFs (#1468). Off, drawing anchors fail closed (400 invalid_anchor) with zero DB or R2 reads.
 * `agents.consolidated_view`: the consolidated Agents view (#3933 PR 2).
 * `auth.readonly_tokens`: scoped read-only personal access tokens (#3997).
 * `auth.scoped_pats`: fine-grained scoped personal access tokens (#5782). Off, creating tokens with scopes, busRecipient, or expiresAt 404s and Settings > Connections > Tokens renders the existing UI (fail closed).
 * `auth.dafny_policy`: Z3-verified Dafny 4.11 ESM kernel for `auth/policy.ts` (`decide`, `can`, `planRefuses`, `liftsPlanCap`, `canSuggestAsCommenter`) with dual-run mismatch logging and fail-closed guard (#6209). Off, the existing pure TypeScript `policy.ts` path runs unchanged.
 * `artifacts.streams`: live telemetry streams (M4, #3998).
 * `asks.system`: standalone workspace confirmations and their interactive API (#4730).
 * `artifacts.slug_urls`: optional human-readable slugged artifact URLs
 * `/@<handle>/<slug>` with permanent 308 redirects (#3997 Slice 2). Slug rule
 * (#4296), the same for PATCH and publish_artifact: a page gets its slug from
 * its title once (at creation, or at its first title change if it has none);
 * later title changes keep it. Only PATCH `{ slug }` moves it, and the old
 * slug 308s. A changed `@handle` 308s too (`user_handle_redirects`).
 * `artifacts.esigning`: legal e-signing on artifacts (#4005).
 * `inbox.slide_over_tray`: review artifacts over the mounted Inbox on wide screens (#4788).
 * `memory.semantic_recall`: hosted embedding and vector lookup for memory and decisions (#4992).
 * `analytics.mcp_tracking`: privacy-safe server-side PostHog MCP usage tracking across `/mcp` and `/memory/mcp` (#4251).
 * `app.command_palette`: the global command palette, Cmd+K / Ctrl+K, and its
 * SearchBox hint (#4513). Off, no hint and no shortcut listener mount.
 * `dashboard.auto_reload`: silently auto-reload stale dashboard tabs when safe (#5739).
 * `dashboard.sticky_top_bar`: one top bar on the Library and folders that
 * takes the page name and controls once scrolled, search shrinking to a button
 * (#4812 Slice 1, DoR A5ZTAxjtCUSB6zHg v5). Off, the header and pages render
 * exactly as before (fail closed).
 * `auth.v10_screens`: the named workspace invite page and the full no-access
 * page (#5958, DoR dq3Yp4PywsnN2wrB v8). Off, `/auth/invite` and
 * `/auth/refused` 404, invite emails link to the plain sign-in page, and both
 * screens render as before (fail closed).
 * `desktop.app`: Desktop app OAuth/PKCE sign-in endpoints (`/auth/desktop/*`, #4270)
 * and the app's feed of open asks and agent replies (`GET /api/v1/desktop/feed`).
 * Off, both 404 (fail closed).
 * `desktop.local_sync`: Local folder sync & offline Yjs Doc persistence (#4270).
 * `library.pins`: per-user pinned artifacts at the top of each folder and the
 * Library root, plus the `?pinned=true` list (#3929). Off, the pin routes and
 * `?pinned=true` 404 and listings carry no pin fields (fail closed).
 * `docs.images`: inline images in Docs backed by R2 (#4400). Off, the
 * doc image upload and fetch routes 404, the Image trigger is omitted from
 * the floating bottom bar, and paste/drop ignores images (fail closed).
 * `docs.unify_markdown`: retire Markdown as a separate format in human UI,
 * transparently alias `format: "markdown"` and `.md` uploads to Collaborative
 * Docs, route `publish_artifact` revisions on Docs through DocRoom, serve
 * oversized (>1.5 MB) or non-image multi-file legacy Markdown in read-only
 * backup mode, and auto-migrate eligible existing Markdown pages with lazy
 * DocRoom seeding (#6162). Off, all existing server, MCP, upload, skill, and
 * UI behavior remains unchanged (fail closed).
 * `viewer.permission_requests`: the interactive page permission prompt below
 * the viewer toolbar and the gold dot on Share when a page calls a runtime
 * capability that is not enabled (#5710, DoR KM84VGVaxBGjbJgC v3). Off, the
 * toolbar and Share render exactly as before (fail closed).
 * `artifacts.relink_agent`: click-to-relink the page's linked agent from the
 * TitleBar publisher chip without republishing (#4286). Off, the PUT
 * R.artifactLinkedAgent route 404s and the UI shows the existing read-only
 * PublisherLine popover.
 * `onboarding.inspiration_v1`: first-run Inspiration Shelf with interactive
 * examples, copy prompts, role-tailored pills, and a 3-step First-Run Quest
 * on the empty Library (#4424). Off, the existing empty Library and
 * GetStarted checklist render identically with zero changes.
 * `onboarding.context_bootstrap`: Day-One Context Bootstrap (#5643): batched
 * private memory proposals, distillation of a locally redacted scan packet and
 * the bootstrap steps in the served skill. Off, the
 * `/api/v1/memory/proposals` routes 404, the staging tool is not offered and
 * the skill is unchanged (fail closed).
 * `onboarding.desktop_first`: Desktop-first onboarding across Landing, post-signup
 * GetStarted/MemberGetStarted hero + collapsible browser fallback, quiet returning
 * web user nudge, Web -> Desktop single-use handoff (`POST /api/v1/desktop/handoff`),
 * and 3-step Desktop first-run flow (#5851). Off, every surface renders unchanged
 * and `/api/v1/desktop/handoff` 404s (fail closed).
 * `onboarding.wizard_v1`: 5-screen server-persisted new-user onboarding wizard
 * with Identity, Background chips, Assistant personalization, AI Apps + background
 * memory opt-in, and role-matched starter artifact with live Ask reply (#6109).
 * Off, `/api/v1/onboarding/wizard`, `PATCH /api/v1/onboarding`, and
 * `POST /api/v1/onboarding/starter` 404 and `GET /api/v1/onboarding` returns the
 * existing checklist with zero wizard state (fail closed).
 *
 * `artifacts.react_runtime`: the first-party `/_oa/react-v1/` React runtime
 * on the content host, chunked MCP upload, and the import skill v2 runtime
 * recipe (#4263). Off, `/_oa/react-v1/*` and the chunked upload tools fail
 * closed and `/skill/import.md` does not advertise the runtime.
 * `mobile.apns_push`: Apple Push (APNs) delivery to the member's iPhones, next
 * to Web Push (#4453 Slice 2). Off, the `/api/v1/me/push/apns` routes 404, no
 * APNs request is ever sent, and Settings > Notifications lists no iPhones
 * (fail closed). It also needs the four APNS_* secrets.
 * `billing.referral_invites`: Settings > Plan & Invites and the Library invite
 * strip (open-artifacts-cloud#862 Slice 3): six invites per owner that earn
 * free months. Hosted only, owner only. Off, the `/api/v1/referrals` routes
 * 404 and neither surface renders (fail closed).
 * `billing.grandfathered_pricing`: the verified subscription rate, current
 * offers and quote-bound Checkout on Settings > Plan and billing (#5702).
 * Hosted only. Off, `/me` carries no pricing, a Checkout body with a quote is
 * refused and the list-price UI is unchanged (fail closed).
 * `settings.directory`: Settings > Directory tab, `/settings/directory` route,
 * Google Workspace disconnect row, and directory sync/thaw banners (Refs #4838).
 * Off by default (fail closed) until `/api/v1/directory/connect` is fixed.
 * `ai.byok`: a workspace's own model provider key (#5711), set by owners and
 * admins. Off, the `/api/v1/ai/byok` routes 404 (fail closed).
 * `search.semantic_library`: Library search by meaning next to keywords (#5705).
 * Off, no page is embedded, no vector is queried and search is keyword only
 * (fail closed). It also needs the AI and RECALL_INDEX bindings.
 * `capture.email`: Email-to-Artifact personal capture address (#5725). Off,
 * the `/api/v1/capture/email*` routes 404 and inbound emails are rejected
 * with zero DB or R2 writes (fail closed).
 * `capture.url`: URL Quick Capture (+ New -> From URL and Cmd+K) into clean
 * reader-mode Markdown artifacts (#5722). Off, `/api/v1/capture/url` 404s and
 * no UI entry points render (fail closed).
 * `capture.meetings`: Zero-bot meeting transcript capture into structured
 * private Meeting artifacts (#5723). Off, `/api/v1/capture/meeting` returns
 * 404 and dashboard capture entry points stay hidden (fail closed).
 * `capture.chrome_extension`: Chrome extension offers in Save from URL (when a
 * link needs sign-in, also requires `capture.url`), Settings > Connections
 * (Browser clip card), `+ New` menu, and Cmd+K search (#6011). Off,
 * `/api/v1/capture/chrome-extension` returns 404 and all UI spots stay hidden
 * (fail closed).
 * `knowledge.graph`: Cross-artifact backlinks, decision lineage (`supersedes`),
 * deterministic entity tagging, and permission-filtered entity timelines (#5718).
 * Off, all graph routes 404, graph MCP tools are omitted and fail closed, and
 * zero graph DB queries run.
 * `ai.local_stdio_connectors`: Local stdio MCP connectors relayed through the
 * authenticated Desktop / oa-bus helper (#5309). Off, all local stdio relay
 * routes 404 and no relay RPCs are dispatched (fail closed).
 * `ai.assistant_personalization`: Per-member Assistant @handle and avatar
 * personalization (#6108). Off, `/api/v1/assistant/identity*` and
 * `/api/v1/assistant/avatars/*` 404 and all surfaces fail closed to
 * `@Assistant` and the default mark.
 * `ai.frontier_models`: Unlock non-default hosted Assistant frontier models
 * (`gpt-6-luna`, `gpt-6.1-terra`, `claude-sonnet-5-5`) alongside `deepseek`,
 * plus member default model persistence (#6142). Off, `/api/v1/assistant/model`
 * 404s, explicit non-default hosted model requests fail closed, saved defaults
 * safely fall back to `deepseek`, and all UI surfaces keep the existing
 * DeepSeek-only / Coming soon layout.
 */
export const FLAG_SLUG_URLS = "artifacts.slug_urls" as const;
/** Runtime flag key for legal e-signing (#4005). */
export const ESIGNING_FLAG = "artifacts.esigning" as const;
/** Standalone confirmations in Needs you and the interactive system Ask API. */
export const SYSTEM_ASKS_FLAG = "asks.system" as const;
export const INBOX_SLIDE_OVER_TRAY_FLAG = "inbox.slide_over_tray" as const;
/** Host-confirmed interactive artifact requests to the linked agent (#5034). */
export const AGENT_ACTIONS_FLAG = "artifacts.agent_actions" as const;
/** Viewer rosters on the artifact events socket and agent presence. */
export const VIEWER_PRESENCE_FLAG = "artifacts.viewer_presence" as const;
/** Internal install rollout, independent of the Memory connection. */
export const SEMANTIC_RECALL_FLAG = "memory.semantic_recall" as const;
/** Runtime flag key for manual editing on Slide artifacts (#4232). */
export const SLIDES_MANUAL_EDIT_FLAG = "slides.manual_edit" as const;
/** Runtime flag key for privacy-safe PostHog MCP tracking across /mcp and /memory/mcp (#4251). */
export const ANALYTICS_MCP_TRACKING_FLAG = "analytics.mcp_tracking" as const;
/** Runtime flag key for Desktop app OAuth/PKCE sign-in endpoints (/auth/desktop/*) and the app's feed (GET /api/v1/desktop/feed), #4270. */
export const DESKTOP_APP_FLAG = "desktop.app" as const;
/** Runtime flag key for Local folder sync & offline Yjs Doc persistence (#4270). */
export const DESKTOP_LOCAL_SYNC_FLAG = "desktop.local_sync" as const;
/** Runtime flag key for per-user Library pins (#3929). */
export const LIBRARY_PINS_FLAG = "library.pins" as const;
export const CROSS_INSTANCE_SHARING_FLAG = "sharing.cross_instance" as const;
/** Runtime flag key for click-to-relink agent on published pages (#4286). */
export const RELINK_AGENT_FLAG = "artifacts.relink_agent" as const;
/** Runtime flag key for inline images in Docs (#4400). */
export const DOCS_IMAGES_FLAG = "docs.images" as const;
/** Runtime flag key for unifying Markdown into Collaborative Docs (#6162). */
export const DOCS_UNIFY_MARKDOWN_FLAG = "docs.unify_markdown" as const;
/** Runtime flag key for first-run Inspiration Shelf & activation (#4424). */
export const ONBOARDING_INSPIRATION_FLAG = "onboarding.inspiration_v1" as const;
/** Runtime flag key for Day-One Context Bootstrap (#5643). */
export const CONTEXT_BOOTSTRAP_FLAG = "onboarding.context_bootstrap" as const;
/** Runtime flag key for Desktop-first onboarding across Landing, GetStarted, and Desktop first-run (#5851). */
export const ONBOARDING_DESKTOP_FIRST_FLAG =
  "onboarding.desktop_first" as const;
/** Runtime flag key for the 5-screen server-persisted onboarding wizard (#6109). */
export const ONBOARDING_WIZARD_V1_FLAG = "onboarding.wizard_v1" as const;
/** Runtime flag key for the first-party React runtime, chunked MCP upload and import skill v2 (#4263). */
export const REACT_RUNTIME_FLAG = "artifacts.react_runtime" as const;
/** Runtime flag key for APNs push to the member's iPhones (#4453). */
export const MOBILE_APNS_PUSH_FLAG = "mobile.apns_push" as const;
/** #4650: native iPhone reader comments and isolated text selection. */
export const MOBILE_NATIVE_COMMENTS_FLAG = "mobile.native_comments" as const;
/** #4650 M2: iPhone Inbox triage, Library filters and Agents. */
export const MOBILE_NATIVE_TRIAGE_FLAG = "mobile.native_triage" as const;
/** Runtime flag key for the interactive page permission prompt and Share dot (#5710). */
export const VIEWER_PERMISSION_REQUESTS_FLAG =
  "viewer.permission_requests" as const;
/** Runtime flag key for the global command palette, Cmd+K / Ctrl+K (#4513). Off by default; off, nothing mounts. */
export const APP_COMMAND_PALETTE_FLAG = "app.command_palette" as const;
/** Runtime flag key for silently auto-reloading stale dashboard tabs (#5739). */
export const DASHBOARD_AUTO_RELOAD_FLAG = "dashboard.auto_reload" as const;
/** Runtime flag key for the Library and folder sticky top bar (#4812). */
export const DASHBOARD_STICKY_TOP_BAR_FLAG =
  "dashboard.sticky_top_bar" as const;
/** Runtime flag key for the named invite and full no-access pages (#5958). */
export const AUTH_V10_SCREENS_FLAG = "auth.v10_screens" as const;
/** Runtime flag key for referral invites that earn free months (cloud#862). */
export const REFERRAL_INVITES_FLAG = "billing.referral_invites" as const;
/** Runtime flag key for verified subscription rates and quote-bound Checkout (#5702). */
export const GRANDFATHERED_PRICING_FLAG =
  "billing.grandfathered_pricing" as const;
/**
 * Runtime flag key for linking folders to agent projects (bus namespaces) so
 * new pages file automatically (#4591). Off, filing is unchanged and the
 * `/api/v1/folder-project-links` routes 404 (fail closed).
 */
export const FOLDER_PROJECT_LINKS_FLAG = "folders.project_links" as const;
/** Browser-confirmed bulk MCP filing. */
export const BULK_MCP_MOVE_FLAG = "folders.bulk_mcp_move" as const;

/** Settings > Directory UI and Google Workspace directory surfaces (Refs #4838). */
export const SETTINGS_DIRECTORY_FLAG = "settings.directory" as const;
/** Grouped left vertical Settings sidebar and strict Account/Workspace/Desktop scope IA (#6175, DoR widakdCKUc6oJrxy v8). */
export const SETTINGS_REDESIGN_FLAG = "settings.redesign" as const;

/** Runtime flag key for HTML Artboards in Design (#4246). Needs `design.enabled` too. */
export const DESIGN_HTML_ARTBOARDS_FLAG = "design.html_artboards" as const;

/** Runtime flag key for Hosted Built-in Agents via Workers AI and credit metering (#5211, #5212). */
export const HOSTED_AI_FLAG = "agents.hosted_ai" as const;
/** #5948: one lasting Library @Assistant conversation per member. Needs `agents.hosted_ai` too. */
export const LIBRARY_THREAD_FLAG = "ai.library_thread" as const;
/** #6108: per-member Assistant custom @handle and avatar (animal mark or uploaded photo). Needs `agents.hosted_ai` too. */
export const AI_ASSISTANT_PERSONALIZATION_FLAG =
  "ai.assistant_personalization" as const;
/** #6142: unlock hosted Assistant frontier models (gpt-6-luna, gpt-6.1-terra, claude-sonnet-5-5) and default model persistence. Needs `agents.hosted_ai` too. */
export const AI_FRONTIER_MODELS_FLAG = "ai.frontier_models" as const;
export const AI_CONNECTORS_FLAG = "ai.connectors" as const;
/** Runtime flag key for local stdio MCP connectors via Desktop helper relay (#5309). */
export const AI_LOCAL_STDIO_CONNECTORS_FLAG =
  "ai.local_stdio_connectors" as const;
export const AI_ASK_RESUME_FLAG = "ai.ask_resume" as const;
export const AI_WORKSPACE_READS_FLAG = "ai.workspace_reads" as const;
export const AI_GUARDED_AUTHORING_FLAG = "ai.guarded_authoring" as const;
export const AI_TOOL_SEARCH_FLAG = "ai.tool_search" as const;
export const AI_MEMBER_CREDITS_FLAG = "ai.member_credits" as const;
/** Runtime flag key for bringing your own model provider key (#5711). */
export const AI_BYOK_FLAG = "ai.byok" as const;
/** Runtime flag key for OA Instance Config MCP with default @Assistant access (#5431). */
export const MCP_INSTANCE_CONFIG_FLAG = "mcp.instance_config" as const;
/** Runtime flag key for unified Private Memory on /mcp and single ON/OFF switch per AI app (#6135). */
export const MCP_UNIFIED_MEMORY_FLAG = "mcp.unified_memory" as const;
/** Runtime flag key for Library search by meaning, fused with keywords (#5705). */
export const SEMANTIC_LIBRARY_FLAG = "search.semantic_library" as const;
/** Runtime flag key for Email-to-Artifact personal capture address (#5725). */
export const CAPTURE_EMAIL_FLAG = "capture.email" as const;
/** Runtime flag key for URL Quick Capture into clean reader-mode Markdown (#5722). */
export const CAPTURE_URL_FLAG = "capture.url" as const;
/** Runtime flag key for fine-grained scoped personal access tokens (#5782). */
export const SCOPED_PATS_FLAG = "auth.scoped_pats" as const;
/** Runtime flag key for the Z3-verified Dafny 4.11 ESM auth policy kernel (#6209). */
export const AUTH_DAFNY_POLICY_FLAG = "auth.dafny_policy" as const;
/** Runtime flag key for zero-bot meeting transcript capture (#5723). */
export const CAPTURE_MEETINGS_FLAG = "capture.meetings" as const;
/** Runtime flag key for Chrome extension offers in Save from URL, Settings, + New, and Cmd+K (#6011). */
export const CAPTURE_CHROME_EXTENSION_FLAG =
  "capture.chrome_extension" as const;
/** Runtime flag key for Knowledge Graph: backlinks, decision lineage, entities & timelines (#5718). */
export const KNOWLEDGE_GRAPH_FLAG = "knowledge.graph" as const;
/** Runtime flag key for freehand drawing comment anchors on images and PDFs (#1468). */
export const COMMENTS_FREEHAND_DRAWINGS_FLAG =
  "comments.freehand_drawings" as const;
/** Runtime flag key for hosted customer-consented support access and read-only impersonation (open-artifacts-cloud#1132). */
export const ADMIN_SUPPORT_ACCESS_FLAG = "admin.support_access" as const;

export const RUNTIME_FLAGS = [
  "docs.enabled",
  "design.enabled",
  DESIGN_HTML_ARTBOARDS_FLAG,
  SLIDES_MANUAL_EDIT_FLAG,
  "comments.permalinks",
  COMMENTS_FREEHAND_DRAWINGS_FLAG,
  "agents.consolidated_view",
  "auth.readonly_tokens",
  SCOPED_PATS_FLAG,
  AUTH_DAFNY_POLICY_FLAG,
  "artifacts.streams",
  FLAG_SLUG_URLS,
  ESIGNING_FLAG,
  SYSTEM_ASKS_FLAG,
  INBOX_SLIDE_OVER_TRAY_FLAG,
  AGENT_ACTIONS_FLAG,
  VIEWER_PRESENCE_FLAG,
  SEMANTIC_RECALL_FLAG,
  ANALYTICS_MCP_TRACKING_FLAG,
  DESKTOP_APP_FLAG,
  DESKTOP_LOCAL_SYNC_FLAG,
  LIBRARY_PINS_FLAG,
  CROSS_INSTANCE_SHARING_FLAG,
  RELINK_AGENT_FLAG,
  DOCS_IMAGES_FLAG,
  DOCS_UNIFY_MARKDOWN_FLAG,
  ONBOARDING_INSPIRATION_FLAG,
  REACT_RUNTIME_FLAG,
  MOBILE_APNS_PUSH_FLAG,
  MOBILE_NATIVE_COMMENTS_FLAG,
  MOBILE_NATIVE_TRIAGE_FLAG,
  VIEWER_PERMISSION_REQUESTS_FLAG,
  APP_COMMAND_PALETTE_FLAG,
  DASHBOARD_AUTO_RELOAD_FLAG,
  DASHBOARD_STICKY_TOP_BAR_FLAG,
  AUTH_V10_SCREENS_FLAG,
  REFERRAL_INVITES_FLAG,
  GRANDFATHERED_PRICING_FLAG,
  FOLDER_PROJECT_LINKS_FLAG,
  BULK_MCP_MOVE_FLAG,
  "asks.decision_subscriptions",
  SETTINGS_DIRECTORY_FLAG,
  SETTINGS_REDESIGN_FLAG,
  HOSTED_AI_FLAG,
  AI_CONNECTORS_FLAG,
  AI_LOCAL_STDIO_CONNECTORS_FLAG,
  AI_ASK_RESUME_FLAG,
  AI_WORKSPACE_READS_FLAG,
  AI_GUARDED_AUTHORING_FLAG,
  AI_TOOL_SEARCH_FLAG,
  AI_MEMBER_CREDITS_FLAG,
  AI_BYOK_FLAG,
  LIBRARY_THREAD_FLAG,
  AI_ASSISTANT_PERSONALIZATION_FLAG,
  AI_FRONTIER_MODELS_FLAG,
  MCP_INSTANCE_CONFIG_FLAG,
  MCP_UNIFIED_MEMORY_FLAG,
  CONTEXT_BOOTSTRAP_FLAG,
  ONBOARDING_DESKTOP_FIRST_FLAG,
  ONBOARDING_WIZARD_V1_FLAG,
  SEMANTIC_LIBRARY_FLAG,
  CAPTURE_EMAIL_FLAG,
  CAPTURE_URL_FLAG,
  CAPTURE_MEETINGS_FLAG,
  CAPTURE_CHROME_EXTENSION_FLAG,
  KNOWLEDGE_GRAPH_FLAG,
  ADMIN_SUPPORT_ACCESS_FLAG,
] as const;

export type RuntimeFlagKey = (typeof RUNTIME_FLAGS)[number];

/**
 * Generally available flags: compiled default `true`, the Quonfig key kept as
 * a kill-switch until its cleanup PR (Leo's pick, 2026-12-11).
 */
export const GA_RUNTIME_FLAGS = [] as const satisfies readonly RuntimeFlagKey[];

/** Live telemetry streams runtime flag key (#3998). */
export const STREAMS_FLAG: RuntimeFlagKey = "artifacts.streams";

/** The full evaluated flag set, one boolean per runtime flag. */
export type RuntimeFlags = Record<RuntimeFlagKey, boolean>;

/**
 * Every runtime flag's compiled default: GA flags on, everything else off.
 * Quonfig can still set a GA flag to `false` as a kill-switch.
 */
export const DEFAULT_RUNTIME_FLAGS: RuntimeFlags = {
  "docs.enabled": false,
  "design.enabled": false,
  [DESIGN_HTML_ARTBOARDS_FLAG]: false,
  [SLIDES_MANUAL_EDIT_FLAG]: false,
  "comments.permalinks": false,
  [COMMENTS_FREEHAND_DRAWINGS_FLAG]: false,
  "agents.consolidated_view": false,
  "auth.readonly_tokens": false,
  [SCOPED_PATS_FLAG]: false,
  [AUTH_DAFNY_POLICY_FLAG]: false,
  "artifacts.streams": false,
  "artifacts.slug_urls": false,
  [ESIGNING_FLAG]: false,
  [SYSTEM_ASKS_FLAG]: false,
  [INBOX_SLIDE_OVER_TRAY_FLAG]: false,
  [AGENT_ACTIONS_FLAG]: false,
  [VIEWER_PRESENCE_FLAG]: false,
  [SEMANTIC_RECALL_FLAG]: false,
  [ANALYTICS_MCP_TRACKING_FLAG]: false,
  [DESKTOP_APP_FLAG]: false,
  [DESKTOP_LOCAL_SYNC_FLAG]: false,
  [LIBRARY_PINS_FLAG]: false,
  [CROSS_INSTANCE_SHARING_FLAG]: false,
  [RELINK_AGENT_FLAG]: false,
  [DOCS_IMAGES_FLAG]: false,
  [DOCS_UNIFY_MARKDOWN_FLAG]: false,
  [ONBOARDING_INSPIRATION_FLAG]: false,
  [REACT_RUNTIME_FLAG]: false,
  [MOBILE_APNS_PUSH_FLAG]: false,
  [MOBILE_NATIVE_COMMENTS_FLAG]: false,
  [MOBILE_NATIVE_TRIAGE_FLAG]: false,
  [VIEWER_PERMISSION_REQUESTS_FLAG]: false,
  [APP_COMMAND_PALETTE_FLAG]: false,
  [DASHBOARD_AUTO_RELOAD_FLAG]: false,
  [DASHBOARD_STICKY_TOP_BAR_FLAG]: false,
  [AUTH_V10_SCREENS_FLAG]: false,
  [REFERRAL_INVITES_FLAG]: false,
  [GRANDFATHERED_PRICING_FLAG]: false,
  [FOLDER_PROJECT_LINKS_FLAG]: false,
  [BULK_MCP_MOVE_FLAG]: false,
  "asks.decision_subscriptions": false,
  [SETTINGS_DIRECTORY_FLAG]: false,
  [SETTINGS_REDESIGN_FLAG]: false,
  [HOSTED_AI_FLAG]: false,
  [AI_CONNECTORS_FLAG]: false,
  [AI_LOCAL_STDIO_CONNECTORS_FLAG]: false,
  [AI_ASK_RESUME_FLAG]: false,
  [AI_WORKSPACE_READS_FLAG]: false,
  [AI_GUARDED_AUTHORING_FLAG]: false,
  [AI_TOOL_SEARCH_FLAG]: false,
  [AI_MEMBER_CREDITS_FLAG]: false,
  [AI_BYOK_FLAG]: false,
  [LIBRARY_THREAD_FLAG]: false,
  [AI_ASSISTANT_PERSONALIZATION_FLAG]: false,
  [AI_FRONTIER_MODELS_FLAG]: false,
  [MCP_INSTANCE_CONFIG_FLAG]: false,
  [MCP_UNIFIED_MEMORY_FLAG]: false,
  [CONTEXT_BOOTSTRAP_FLAG]: false,
  [ONBOARDING_DESKTOP_FIRST_FLAG]: false,
  [ONBOARDING_WIZARD_V1_FLAG]: false,
  [SEMANTIC_LIBRARY_FLAG]: false,
  [CAPTURE_EMAIL_FLAG]: false,
  [CAPTURE_URL_FLAG]: false,
  [CAPTURE_MEETINGS_FLAG]: false,
  [CAPTURE_CHROME_EXTENSION_FLAG]: false,
  [KNOWLEDGE_GRAPH_FLAG]: false,
  [ADMIN_SUPPORT_ACCESS_FLAG]: false,
};

/**
 * Me.flags: every runtime flag, present in full (no secret or rule leaks).
 * Newly added flags default to `false` so a newer dashboard talking to the
 * previous server during deploy skew never rejects `/me`. That holds for GA
 * flags too: a server that omits a key predates the feature, so it reads off.
 */
export const RuntimeFlagsSchema = z.object({
  "docs.enabled": z.boolean().default(false),
  "design.enabled": z.boolean().default(false),
  [DESIGN_HTML_ARTBOARDS_FLAG]: z.boolean().default(false),
  [SLIDES_MANUAL_EDIT_FLAG]: z.boolean().default(false),
  "comments.permalinks": z.boolean().default(false),
  [COMMENTS_FREEHAND_DRAWINGS_FLAG]: z.boolean().default(false),
  "agents.consolidated_view": z.boolean(),
  "auth.readonly_tokens": z.boolean(),
  [SCOPED_PATS_FLAG]: z.boolean().default(false),
  [AUTH_DAFNY_POLICY_FLAG]: z.boolean().default(false),
  "artifacts.streams": z.boolean(),
  "artifacts.slug_urls": z.boolean(),
  [ESIGNING_FLAG]: z.boolean(),
  [SYSTEM_ASKS_FLAG]: z.boolean().default(false),
  [INBOX_SLIDE_OVER_TRAY_FLAG]: z.boolean().default(false),
  [AGENT_ACTIONS_FLAG]: z.boolean().default(false),
  [VIEWER_PRESENCE_FLAG]: z.boolean().default(false),
  [SEMANTIC_RECALL_FLAG]: z.boolean().default(false),
  [ANALYTICS_MCP_TRACKING_FLAG]: z.boolean().default(false),
  [DESKTOP_APP_FLAG]: z.boolean().default(false),
  [DESKTOP_LOCAL_SYNC_FLAG]: z.boolean().default(false),
  [LIBRARY_PINS_FLAG]: z.boolean().default(false),
  [CROSS_INSTANCE_SHARING_FLAG]: z.boolean().default(false),
  [RELINK_AGENT_FLAG]: z.boolean().default(false),
  [DOCS_IMAGES_FLAG]: z.boolean().default(false),
  [DOCS_UNIFY_MARKDOWN_FLAG]: z.boolean().default(false),
  [ONBOARDING_INSPIRATION_FLAG]: z.boolean().default(false),
  [REACT_RUNTIME_FLAG]: z.boolean().default(false),
  [MOBILE_APNS_PUSH_FLAG]: z.boolean().default(false),
  [MOBILE_NATIVE_COMMENTS_FLAG]: z.boolean().default(false),
  [MOBILE_NATIVE_TRIAGE_FLAG]: z.boolean().default(false),
  [VIEWER_PERMISSION_REQUESTS_FLAG]: z.boolean().default(false),
  [APP_COMMAND_PALETTE_FLAG]: z.boolean().default(false),
  [DASHBOARD_AUTO_RELOAD_FLAG]: z.boolean().default(false),
  [DASHBOARD_STICKY_TOP_BAR_FLAG]: z.boolean().default(false),
  [AUTH_V10_SCREENS_FLAG]: z.boolean().default(false),
  [REFERRAL_INVITES_FLAG]: z.boolean().default(false),
  [GRANDFATHERED_PRICING_FLAG]: z.boolean().default(false),
  [FOLDER_PROJECT_LINKS_FLAG]: z.boolean().default(false),
  [BULK_MCP_MOVE_FLAG]: z.boolean().default(false),
  "asks.decision_subscriptions": z.boolean().default(false),
  [SETTINGS_DIRECTORY_FLAG]: z.boolean().default(false),
  [SETTINGS_REDESIGN_FLAG]: z.boolean().default(false),
  [HOSTED_AI_FLAG]: z.boolean().default(false),
  [AI_CONNECTORS_FLAG]: z.boolean().default(false),
  [AI_LOCAL_STDIO_CONNECTORS_FLAG]: z.boolean().default(false),
  [AI_ASK_RESUME_FLAG]: z.boolean().default(false),
  [AI_WORKSPACE_READS_FLAG]: z.boolean().default(false),
  [AI_GUARDED_AUTHORING_FLAG]: z.boolean().default(false),
  [AI_TOOL_SEARCH_FLAG]: z.boolean().default(false),
  [AI_MEMBER_CREDITS_FLAG]: z.boolean().default(false),
  [AI_BYOK_FLAG]: z.boolean().default(false),
  [LIBRARY_THREAD_FLAG]: z.boolean().default(false),
  [AI_ASSISTANT_PERSONALIZATION_FLAG]: z.boolean().default(false),
  [AI_FRONTIER_MODELS_FLAG]: z.boolean().default(false),
  [MCP_INSTANCE_CONFIG_FLAG]: z.boolean().default(false),
  [MCP_UNIFIED_MEMORY_FLAG]: z.boolean().default(false),
  [CONTEXT_BOOTSTRAP_FLAG]: z.boolean().default(false),
  [ONBOARDING_DESKTOP_FIRST_FLAG]: z.boolean().default(false),
  [ONBOARDING_WIZARD_V1_FLAG]: z.boolean().default(false),
  [SEMANTIC_LIBRARY_FLAG]: z.boolean().default(false),
  [CAPTURE_EMAIL_FLAG]: z.boolean().default(false),
  [CAPTURE_URL_FLAG]: z.boolean().default(false),
  [CAPTURE_MEETINGS_FLAG]: z.boolean().default(false),
  [CAPTURE_CHROME_EXTENSION_FLAG]: z.boolean().default(false),
  [KNOWLEDGE_GRAPH_FLAG]: z.boolean().default(false),
  [ADMIN_SUPPORT_ACCESS_FLAG]: z.boolean().default(false),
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

// --- Early Access catalog (#4308) ---

/**
 * Where a runtime flag sits in the Early Access program:
 * - `internal`: never offered to workspaces (rollout plumbing, retired or
 *   work-in-progress switches). Only Quonfig or FLAG_OVERRIDES turn it on.
 * - `beta`: a curated, user-facing feature a workspace Owner or Admin may
 *   turn on from Settings -> Early Access.
 * - `ga`: on for everyone (`DEFAULT_RUNTIME_FLAGS[k] === true`). A `beta`
 *   flag whose compiled default becomes `true` graduates automatically.
 */
export type RuntimeFlagTier = "internal" | "beta" | "ga";

/** How finished a beta feature is: `beta` is close to done, `preview` is early. */
export type EarlyAccessStage = "beta" | "preview";

export type RuntimeFlagCatalogEntry =
  | { tier: "internal" | "ga" }
  | {
      tier: "beta";
      /** Plain-English name shown in Settings -> Early Access. */
      title: string;
      /** One sentence on what turning it on does. */
      description: string;
      stage: EarlyAccessStage;
      /** Flags that must also be on; a dependent resolves off without them. */
      requires?: readonly RuntimeFlagKey[];
    };

export type BetaFlagCatalogEntry = Extract<
  RuntimeFlagCatalogEntry,
  { tier: "beta" }
>;

/**
 * Every runtime flag's Early Access tier. Typed over RuntimeFlagKey, so a new
 * flag fails to compile until it is placed here; new flags start `internal`
 * and move to `beta` only once the feature is ready for workspaces to try.
 */
export const RUNTIME_FLAG_CATALOG: {
  readonly [K in RuntimeFlagKey]: RuntimeFlagCatalogEntry;
} = {
  "docs.enabled": { tier: "internal" },
  "design.enabled": {
    tier: "beta",
    title: "Design canvas",
    description:
      "Create collaborative Design artifacts on a native canvas your team and agents edit together.",
    stage: "preview",
  },
  [DESIGN_HTML_ARTBOARDS_FLAG]: { tier: "internal" },
  [SLIDES_MANUAL_EDIT_FLAG]: {
    tier: "beta",
    title: "Edit slides by hand",
    description:
      "Edit slide text and layout yourself on a visual canvas, with the same controls as Docs.",
    stage: "preview",
  },
  "comments.permalinks": { tier: "internal" },
  [COMMENTS_FREEHAND_DRAWINGS_FLAG]: { tier: "internal" },
  "agents.consolidated_view": { tier: "internal" },
  "auth.readonly_tokens": { tier: "internal" },
  [SCOPED_PATS_FLAG]: { tier: "internal" },
  [AUTH_DAFNY_POLICY_FLAG]: { tier: "internal" },
  "artifacts.streams": {
    tier: "beta",
    title: "Live streams",
    description:
      "Let agents push live telemetry into artifacts that update in place as data arrives.",
    stage: "preview",
  },
  [FLAG_SLUG_URLS]: {
    tier: "beta",
    title: "Readable links",
    description:
      "Give artifacts human-readable links like /@you/launch-plan that keep working when renamed.",
    stage: "beta",
  },
  [ESIGNING_FLAG]: {
    tier: "beta",
    title: "E-signatures",
    description: "Request and collect legally binding signatures on artifacts.",
    stage: "preview",
  },
  [SYSTEM_ASKS_FLAG]: { tier: "internal" },
  [INBOX_SLIDE_OVER_TRAY_FLAG]: { tier: "internal" },
  [AGENT_ACTIONS_FLAG]: { tier: "internal" },
  [VIEWER_PRESENCE_FLAG]: { tier: "internal" },
  [SEMANTIC_RECALL_FLAG]: { tier: "internal" },
  [ANALYTICS_MCP_TRACKING_FLAG]: { tier: "internal" },
  [DESKTOP_APP_FLAG]: { tier: "internal" },
  [DESKTOP_LOCAL_SYNC_FLAG]: { tier: "internal" },
  [LIBRARY_PINS_FLAG]: { tier: "internal" },
  [CROSS_INSTANCE_SHARING_FLAG]: { tier: "internal" },
  [RELINK_AGENT_FLAG]: { tier: "internal" },
  [DOCS_IMAGES_FLAG]: { tier: "internal" },
  [DOCS_UNIFY_MARKDOWN_FLAG]: { tier: "internal" },
  [ONBOARDING_INSPIRATION_FLAG]: { tier: "internal" },
  [REACT_RUNTIME_FLAG]: { tier: "internal" },
  [MOBILE_APNS_PUSH_FLAG]: { tier: "internal" },
  [MOBILE_NATIVE_COMMENTS_FLAG]: { tier: "internal" },
  [MOBILE_NATIVE_TRIAGE_FLAG]: { tier: "internal" },
  [VIEWER_PERMISSION_REQUESTS_FLAG]: { tier: "internal" },
  [APP_COMMAND_PALETTE_FLAG]: { tier: "internal" },
  [DASHBOARD_AUTO_RELOAD_FLAG]: { tier: "internal" },
  [DASHBOARD_STICKY_TOP_BAR_FLAG]: { tier: "internal" },
  [AUTH_V10_SCREENS_FLAG]: { tier: "internal" },
  [REFERRAL_INVITES_FLAG]: { tier: "internal" },
  [GRANDFATHERED_PRICING_FLAG]: { tier: "internal" },
  [FOLDER_PROJECT_LINKS_FLAG]: { tier: "internal" },
  [BULK_MCP_MOVE_FLAG]: { tier: "internal" },
  "asks.decision_subscriptions": { tier: "internal" },
  [SETTINGS_DIRECTORY_FLAG]: { tier: "internal" },
  [SETTINGS_REDESIGN_FLAG]: { tier: "internal" },
  [HOSTED_AI_FLAG]: { tier: "internal" },
  [AI_CONNECTORS_FLAG]: { tier: "internal" },
  [AI_LOCAL_STDIO_CONNECTORS_FLAG]: { tier: "internal" },
  [AI_ASK_RESUME_FLAG]: { tier: "internal" },
  [AI_WORKSPACE_READS_FLAG]: { tier: "internal" },
  [AI_GUARDED_AUTHORING_FLAG]: { tier: "internal" },
  [AI_TOOL_SEARCH_FLAG]: { tier: "internal" },
  [AI_MEMBER_CREDITS_FLAG]: { tier: "internal" },
  [AI_BYOK_FLAG]: { tier: "internal" },
  [LIBRARY_THREAD_FLAG]: { tier: "internal" },
  [AI_ASSISTANT_PERSONALIZATION_FLAG]: { tier: "internal" },
  [AI_FRONTIER_MODELS_FLAG]: { tier: "internal" },
  [MCP_INSTANCE_CONFIG_FLAG]: { tier: "internal" },
  [MCP_UNIFIED_MEMORY_FLAG]: { tier: "internal" },
  [CONTEXT_BOOTSTRAP_FLAG]: { tier: "internal" },
  [ONBOARDING_DESKTOP_FIRST_FLAG]: { tier: "internal" },
  [ONBOARDING_WIZARD_V1_FLAG]: { tier: "internal" },
  [SEMANTIC_LIBRARY_FLAG]: { tier: "internal" },
  [CAPTURE_EMAIL_FLAG]: { tier: "internal" },
  [CAPTURE_URL_FLAG]: { tier: "internal" },
  [CAPTURE_MEETINGS_FLAG]: { tier: "internal" },
  [CAPTURE_CHROME_EXTENSION_FLAG]: { tier: "internal" },
  [KNOWLEDGE_GRAPH_FLAG]: { tier: "internal" },
  [ADMIN_SUPPORT_ACCESS_FLAG]: { tier: "internal" },
};

/** The flag's tier, after graduation: a beta flag compiled on is `ga`. */
export function runtimeFlagTier(key: RuntimeFlagKey): RuntimeFlagTier {
  const tier = RUNTIME_FLAG_CATALOG[key].tier;
  return tier === "beta" && DEFAULT_RUNTIME_FLAGS[key] === true ? "ga" : tier;
}

/** The catalog entry when the flag is offered in Early Access now, else null. */
export function betaCatalogEntry(
  key: RuntimeFlagKey,
): BetaFlagCatalogEntry | null {
  const entry = RUNTIME_FLAG_CATALOG[key];
  return entry.tier === "beta" && runtimeFlagTier(key) === "beta"
    ? entry
    : null;
}

/** Every flag currently offered in Early Access, in RUNTIME_FLAGS order. */
export const earlyAccessFlagKeys = (): RuntimeFlagKey[] =>
  RUNTIME_FLAGS.filter((k) => betaCatalogEntry(k) !== null);

/** The flags `key` requires (direct parents only). */
export const flagRequires = (
  key: RuntimeFlagKey,
): readonly RuntimeFlagKey[] => {
  const entry = RUNTIME_FLAG_CATALOG[key];
  return entry.tier === "beta" ? (entry.requires ?? []) : [];
};

/**
 * Workspace Early Access preferences, stored in the tenant D1 `settings` row
 * `labs_flags` (#4308). `enabled` turns a beta flag on; with `autoEnroll`,
 * every beta flag is on except those in `disabled`.
 */
export const LabsPrefsSchema = z.object({
  autoEnroll: z.boolean(),
  enabled: z.array(z.string()),
  disabled: z.array(z.string()),
});
export type LabsPrefs = {
  autoEnroll: boolean;
  enabled: RuntimeFlagKey[];
  disabled: RuntimeFlagKey[];
};

/** One beta feature as GET/PATCH R.settingsEarlyAccess shows it. */
export const EarlyAccessFeatureSchema = z.object({
  key: z.string(),
  title: z.string(),
  description: z.string(),
  stage: z.enum(["beta", "preview"]),
  requires: z.array(z.string()),
  /** Effective for this workspace now (every layer applied). */
  enabled: z.boolean(),
  /** The workspace's own stored choice; null when it follows autoEnroll. */
  choice: z.enum(["on", "off"]).nullable(),
  /**
   * Set when something above the workspace decides it, so the toggle is
   * informational: `operator` (FLAG_OVERRIDES) or `rollout` (on for this
   * install via Quonfig).
   */
  lockedBy: z.enum(["operator", "rollout"]).nullable(),
});
export type EarlyAccessFeature = z.infer<typeof EarlyAccessFeatureSchema>;

/**
 * Settings > Experimental's Always-on limit panel (GET/PATCH
 * R.settingsEarlyAccess, #4336).
 * `defaultLimit` is the install ceiling (Quonfig, else compiled); `usageChars`
 * and `usageCount` are the caller's live per-session Always-on usage: Global plus the largest project (#4446).
 */
export const MemoryAlwaysOnLimitViewSchema = z.object({
  limit: z.number().int().min(1),
  defaultLimit: z.number().int().min(1),
  min: z.number().int().min(1),
  max: z.number().int().min(1),
  override: z.number().int().nullable(),
  usageChars: z.number().int().min(0),
  usageCount: z.number().int().min(0),
});
export type MemoryAlwaysOnLimitView = z.infer<
  typeof MemoryAlwaysOnLimitViewSchema
>;

/** GET R.settingsEarlyAccess (Owner/Admin). */
export const EarlyAccessViewSchema = z.object({
  autoEnroll: z.boolean(),
  features: z.array(EarlyAccessFeatureSchema),
  /**
   * #4336: the Memory Always-on character limit panel.
   */
  memoryAlwaysOn: MemoryAlwaysOnLimitViewSchema.optional(),
});
export type EarlyAccessView = z.infer<typeof EarlyAccessViewSchema>;

/**
 * PATCH R.settingsEarlyAccess. `flags` maps a beta flag key to on/off; any
 * other key (internal, ga, unknown) is a 400. Turning a flag on also turns on
 * what it requires; turning one off also turns off what requires it.
 */
export const EarlyAccessPatchSchema = z
  .object({
    autoEnroll: z.boolean().optional(),
    flags: z.record(z.string(), z.boolean()).optional(),
    /**
     * #4336: the workspace's Always-on character limit, a whole number in
     * `[MEMORY_ALWAYS_ON_LIMIT_BOUNDS.min, install ceiling]` (400 otherwise);
     * `null` resets it to the install default.
     */
    memoryAlwaysOnLimit: z.number().int().nullable().optional(),
  })
  .strict();
export type EarlyAccessPatch = z.infer<typeof EarlyAccessPatchSchema>;

/**
 * Wire-only compatibility shim for recently removed GA flags (#5464), spread
 * into `GET`/`PATCH /api/v1/me` responses. Pre-change browser/Electron tabs
 * require removed keys without defaults in older `RuntimeFlagsSchema`
 * (`artifacts.pdf_export`, `comments.ask_cards_v2`, `asks.phase2`,
 * `folders.enabled`) as booleans, and shipped iOS builds read legacy GA keys.
 * The keys retired for #5334 default to `false` in older schemas, so a
 * tab left open across the deploy would hide the feature without them.
 * Strictly excluded from `RUNTIME_FLAGS`, `DEFAULT_RUNTIME_FLAGS`,
 * `RuntimeFlagsSchema`, `RUNTIME_FLAG_CATALOG`, and Quonfig evaluation; remove
 * once old clients have aged out.
 */
export const LEGACY_GA_WIRE_FLAGS = {
  "artifacts.pdf_export": true,
  "library.dnd_context_menu": true,
  "comments.ask_cards_v2": true,
  "asks.phase2": true,
  "docs.suggesting_and_ask_bar": true,
  "library.header_v2": true,
  "inbox.search_v2": true,
  "folders.enabled": true,
  "asks.undo_send": true,
  "settings.theme_picker": true,
  "labs.early_access": true,
  "artifacts.attachments": true,
  "slides.enabled": true,
  "artifacts.inline_edit": true,
  "viewer.top_nav_v2": true,
  "share.panel_v2": true,
  "analytics.onboarding": true,
  "memory.enabled": true,
  "comments.reaction_cards": true,
  "slides.live_present": true,
  "mobile.native_actions": true,
} as const;
