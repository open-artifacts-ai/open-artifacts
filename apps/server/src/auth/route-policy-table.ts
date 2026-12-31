import {
  ADMIN_SUPPORT_ACCESS_FLAG,
  AGENT_ACTIONS_FLAG,
  AI_ASSISTANT_PERSONALIZATION_FLAG,
  AI_BYOK_FLAG,
  AI_CONNECTORS_FLAG,
  AI_FRONTIER_MODELS_FLAG,
  AI_LOCAL_STDIO_CONNECTORS_FLAG,
  AI_MEMBER_CREDITS_FLAG,
  AI_TOOL_SEARCH_FLAG,
  AI_WORKSPACE_READS_FLAG,
  CAPTURE_CHROME_EXTENSION_FLAG,
  CAPTURE_EMAIL_FLAG,
  CAPTURE_MEETINGS_FLAG,
  CAPTURE_URL_FLAG,
  CONTEXT_BOOTSTRAP_FLAG,
  DESKTOP_APP_FLAG,
  DESKTOP_LOCAL_SYNC_FLAG,
  DOCS_IMAGES_FLAG,
  DOCS_UNIFY_MARKDOWN_FLAG,
  type ENV_FEATURE_FLAGS,
  FOLDER_PROJECT_LINKS_FLAG,
  HOSTED_AI_FLAG,
  KNOWLEDGE_GRAPH_FLAG,
  LIBRARY_PINS_FLAG,
  LIBRARY_THREAD_FLAG,
  MCP_INSTANCE_CONFIG_FLAG,
  MOBILE_APNS_PUSH_FLAG,
  ONBOARDING_DESKTOP_FIRST_FLAG,
  ONBOARDING_WIZARD_V1_FLAG,
  REACT_RUNTIME_FLAG,
  REFERRAL_INVITES_FLAG,
  RELINK_AGENT_FLAG,
  type RuntimeFlagKey,
  SLIDES_MANUAL_EDIT_FLAG,
  SYSTEM_ASKS_FLAG,
  VIEWER_PRESENCE_FLAG,
} from "@oa/shared";
import type { OrgAction, PolicyAction } from "./policy.js";

// The route, content and tool policy tables. No runtime imports, so Node
// (the P5 red-line suite) can load them; route-policy.ts enforces them.

/** A flag the FEATURES env may set (@oa/shared ENV_FEATURE_FLAGS). */
type EnvFlag = (typeof ENV_FEATURE_FLAGS)[number];

/**
 * Every route's access rule, enforced by `enforcePolicy` before its handler
 * runs (P3 T5). A route with no entry answers 404, so a new route can't ship
 * unguarded. Handlers keep their finer checks (thumbnail first-write, runtime
 * gate kinds, anonymous writes); the gate is the floor they can't skip.
 *
 * - `artifact`: authorize(caller, :id, action) (404 otherwise); `signedIn`
 *   answers 401 first for anonymous callers, as the handler would.
 * - `org`: a signed-in user (401) allowed `orgCan(user, org)` (404).
 *   `offWhen`: 404 for everyone while FEATURES has that flag (a feature
 *   switched off; it can only narrow).
 * - `user`: any signed-in user (401); the handler scopes to the caller's own rows.
 * - `public` / `signed`: no session needed (signed: verified by the handler).
 */
/** One or more Quonfig runtime flags that must all be enabled for a route (404 when any is off). */
export type RequiredRuntimeFlags = RuntimeFlagKey | readonly RuntimeFlagKey[];

export type Policy =
  | {
      artifact: PolicyAction;
      /** Alternate floor for guest-capped callers. */
      guestArtifact?: PolicyAction;
      signedIn?: true;
      allowDeleted?: true;
      /** Anonymous callers who can view get this 401 instead of 404 (the handler's order). */
      anon401?: string;
      /** Floor context for viewer thumbnails (the handler applies the exact rule). */
      ctx?: { firstThumbnail?: boolean };
      /** Sharing is free: the billing plan cap doesn't stop this route at the gate (the handler decides). */
      planSharing?: true;
      /** Quonfig runtime flag(s) required for this route (404 when any is off, before authz). */
      runtimeFlag?: RequiredRuntimeFlags;
    }
  | {
      org: OrgAction;
      offWhen?: EnvFlag;
      runtimeFlag?: RequiredRuntimeFlags;
      /**
       * A signed-in caller the org rule refuses gets this 403 instead of 404:
       * for a settings page every member knows exists but only Owners and
       * Admins may use (Settings -> Early Access, #4308).
       */
      refuse?: "admins_only";
    }
  | { user: string; runtimeFlag?: RequiredRuntimeFlags }
  | { public: string; runtimeFlag?: RequiredRuntimeFlags }
  | { signed: string; runtimeFlag?: RequiredRuntimeFlags };

const art = (
  action: PolicyAction,
  extra: Omit<Extract<Policy, { artifact: PolicyAction }>, "artifact"> = {},
): Policy => ({ artifact: action, ...extra });
const SAVE = "Log in to save changes";
const COMMENT = "Log in to comment";
const ARTS = "/api/v1/artifacts/:id";
const SPACES = "/api/v1/spaces/:id";
const FOLDERS = "/api/v1/folders/:id";
const FOLDERS_ROOT = FOLDERS.slice(0, -4);
const signedIn = { signedIn: true } as const;

const BYOK: Policy = {
  org: "settings.manage",
  runtimeFlag: AI_BYOK_FLAG,
  refuse: "admins_only",
};
/** Seeing the settings and taking the key back: also under the plan cap. */
const BYOK_REMOVE: Policy = { ...BYOK, org: "byok.remove" };

/** App host routes, keyed `${method} ${path}` as Hono registers them. */
export const ROUTE_POLICY: Readonly<Record<string, Policy>> = {
  "GET /healthz": { public: "health probe" },
  "GET /robots.txt": { public: "robots" },
  "GET /.well-known/apple-app-site-association": {
    public: "iOS Universal Links association",
  },
  "GET /skill.md": { public: "agent skill" },
  "GET /skill/:part": { public: "agent skill part" },
  "GET /upgrade.md": { public: "upgrade guide" },
  "GET /llms.txt": { public: "AI agent setup guide" },
  // #4005: Ed25519 public signing keys (JWKS), gated behind artifacts.esigning.
  "GET /.well-known/oa-signing.json": {
    public: "Ed25519 public signing keys (JWKS)",
    runtimeFlag: "artifacts.esigning",
  },
  "ALL /healthz": { public: "405" },
  "ALL /robots.txt": { public: "405" },
  "ALL /.well-known/apple-app-site-association": { public: "405" },
  "ALL /skill.md": { public: "405" },
  "ALL /skill/:part": { public: "405" },
  "ALL /upgrade.md": { public: "405" },
  "ALL /llms.txt": { public: "405" },
  "GET /auth/providers": {
    public:
      "sign-in offering; config only unless Microsoft/GitHub/Apple configured (reads D1 provider-generation settings)",
  },
  "GET /auth/login": { public: "sign-in start" },
  "GET /auth/callback": { public: "sign-in callback" },
  "GET /auth/login/google": { public: "sign-in start (Google)" },
  "GET /auth/callback/google": { public: "sign-in callback (Google)" },
  "GET /auth/login/microsoft": { public: "sign-in start (Microsoft)" },
  "GET /auth/callback/microsoft": { public: "sign-in callback (Microsoft)" },
  "GET /auth/login/github": { public: "sign-in start (GitHub)" },
  "GET /auth/callback/github": { public: "sign-in callback (GitHub)" },
  "GET /auth/login/apple": { public: "sign-in start (Apple)" },
  "GET /auth/callback/apple": {
    public: "sign-in callback (Apple broker relay)",
  },
  "POST /auth/callback/apple": { public: "sign-in callback (Apple form_post)" },
  // #4270: Open Artifacts Desktop system-browser OAuth/PKCE sign-in (gated behind Quonfig desktop.app).
  "GET /auth/desktop/authorize": {
    public:
      "desktop OAuth/PKCE consent page; redirects to sign-in, checks session",
    runtimeFlag: DESKTOP_APP_FLAG,
  },
  "POST /auth/desktop/authorize": {
    public: "desktop OAuth/PKCE consent decision; checks session and CSRF",
    runtimeFlag: DESKTOP_APP_FLAG,
  },
  "POST /auth/desktop/token": {
    public: "desktop OAuth/PKCE single-use code exchange; PKCE S256 verified",
    runtimeFlag: DESKTOP_APP_FLAG,
  },
  // Emailed codes: no session yet; the login guard (X-OA-Request, JSON,
  // same-origin) and the pending code cookie carry the protection.
  "POST /auth/code/request": { public: "code request; login guard, Turnstile" },
  "POST /auth/code/verify": { public: "code verify; login guard" },
  // #2590 G2: the masked address of the Google account waiting for a code,
  // read from this browser's own link cookie; nothing without it.
  "GET /auth/code/link": {
    public: "masked address from this browser's link cookie",
  },
  // #5958: the named invite page and the no-access page, both 404 while
  // `auth.v10_screens` is off (checked in the handler).
  "GET /auth/invite": {
    public: "pending invite display; signed token from the invite email",
  },
  "GET /auth/refused": {
    public: "refused address from this browser's sealed cookie",
  },
  // #1467 comment-email unsubscribe: a signed token (one person, one flag)
  // is the only credential; GET changes nothing.
  "GET /auth/unsubscribe/comments": {
    public: "comment email unsubscribe confirm; signed token",
  },
  "POST /auth/unsubscribe/comments": {
    public: "comment email unsubscribe (RFC 8058 one-click); signed token",
  },
  // #2632 "Don't remind me" in the setup reminder: same shape, one flag.
  "GET /auth/unsubscribe/setup-reminder": {
    public: "setup reminder opt-out confirm; signed token",
  },
  "POST /auth/unsubscribe/setup-reminder": {
    public: "setup reminder opt-out (RFC 8058 one-click); signed token",
  },
  // #2590 "Don't email me again" in outside share emails: a signed token (one
  // address, one purpose) is the only credential; GET changes nothing.
  "GET /auth/unsubscribe/shares": {
    public: "share email opt-out confirm; signed token",
  },
  "POST /auth/unsubscribe/shares": {
    public: "share email opt-out (RFC 8058 one-click); signed token",
  },
  "POST /auth/logout": { public: "sign-out (same-origin, CSRF)" },
  "GET /auth/dev-login": { public: "dev only; refused outside dev" },
  // #5661 Deliverable 3: dedicated store-reviewer sandbox sign-in; 404 unless configured.
  "GET /auth/reviewer": {
    public: "reviewer sandbox sign-in form; 404 unless configured",
  },
  "POST /auth/reviewer": {
    public: "reviewer sandbox sign-in submit; 404 unless configured",
  },
  // P2 test hooks: 404 unless TEST_HOOKS is on (test-hooks/index.ts decides).
  "ALL /__test/*": { public: "test hooks; 404 unless TEST_HOOKS is on" },
  // #1008 the OAuth KV -> D1 copy: 404 unless OAUTH_COPY_KEY is set
  // (mcp/oauth-copy.ts decides; its bearer key is the gate).
  "POST /__oa/oauth-store/copy": {
    public: "OAuth store copy; 404 unless OAUTH_COPY_KEY is set",
  },
  // open-artifacts-cloud#1132: internal platform observability & support-access redeem
  // (routes/admin-observability.ts enforces HOSTED=1 + ctx.props.ADMIN_OBSERVABILITY or ADMIN_TELEMETRY_KEY).
  "GET /__oa/admin/telemetry": {
    public:
      "internal metadata-only telemetry snapshot; 404 unless HOSTED=1 and platform observability auth",
  },
  "POST /__oa/admin/support-access/redeem": {
    public:
      "internal support access grant redeem; 404 unless HOSTED=1, platform observability auth and admin.support_access",
  },
  "GET /auth/support-access/redeem": {
    public:
      "single-use support access handoff; 404 unless HOSTED=1 and admin.support_access",
    runtimeFlag: ADMIN_SUPPORT_ACCESS_FLAG,
  },
  "GET /api/v1/me/support-access": {
    user: "the caller's own support access grant; hosted interactive browser session only",
    runtimeFlag: ADMIN_SUPPORT_ACCESS_FLAG,
  },
  "POST /api/v1/me/support-access": {
    user: "create one-time 24h support access grant; hosted interactive browser session only",
    runtimeFlag: ADMIN_SUPPORT_ACCESS_FLAG,
  },
  "DELETE /api/v1/me/support-access": {
    user: "revoke unused grant or end live support viewing; hosted interactive browser session only",
    runtimeFlag: ADMIN_SUPPORT_ACCESS_FLAG,
  },
  "POST /api/v1/support-access/exit": {
    user: "end active read-only support impersonation session",
    runtimeFlag: ADMIN_SUPPORT_ACCESS_FLAG,
  },
  "GET /api/v1/me/handle": { user: "the caller" },
  "GET /api/v1/me": { user: "the caller" },
  // #3087 slice 7: the caller's own sign-in methods; DELETE browser sessions only (handler).
  "GET /api/v1/me/sign-in-methods": { user: "the caller" },
  "DELETE /api/v1/me/sign-in-methods/:provider": { user: "the caller" },
  "POST /api/v1/xshare/home/confirm": {
    user: "fresh interactive session on old home",
    runtimeFlag: "sharing.cross_instance",
  },
  "GET /api/v1/xshare/inbox": {
    user: "interactive session, own remote grants only",
    runtimeFlag: "sharing.cross_instance",
  },
  "GET /api/v1/xshare/network": {
    user: "interactive session, own remote grants only",
    runtimeFlag: "sharing.cross_instance",
  },
  "DELETE /api/v1/xshare/network/:id": {
    user: "interactive session, own remote grants only",
    runtimeFlag: "sharing.cross_instance",
  },
  "PUT /api/v1/xshare/inbox/:id/network": {
    user: "interactive session, own remote grants only",
    runtimeFlag: "sharing.cross_instance",
  },
  "POST /api/v1/xshare/inbox/:id/accept": {
    user: "interactive session, own remote grants only",
    runtimeFlag: "sharing.cross_instance",
  },
  "POST /api/v1/xshare/inbox/:id/block": {
    user: "interactive session, own remote grants only",
    runtimeFlag: "sharing.cross_instance",
  },
  "POST /api/v1/xshare/inbox/:id/hide": {
    user: "interactive session, own remote grants only",
    runtimeFlag: "sharing.cross_instance",
  },
  "POST /api/v1/xshare/inbox/:id/open": {
    user: "interactive session, own remote grants only",
    runtimeFlag: "sharing.cross_instance",
  },
  // #2512: the caller's own For you inbox (their open asks).
  "GET /api/v1/me/inbox": { user: "the caller" },
  // #4145: ACL-scoped GitHub-style inbox search & facets.
  "GET /api/v1/inbox/search": { user: "the caller" },
  "GET /api/v1/inbox/facets": { user: "the caller" },
  // #4145 Slice 2: per-user saved inbox filters and bulk triage (mutations require browser session).
  "GET /api/v1/me/inbox/filters": { user: "the caller" },
  "POST /api/v1/me/inbox/filters": { user: "the caller" },
  "PATCH /api/v1/me/inbox/filters/:id": { user: "the caller" },
  "DELETE /api/v1/me/inbox/filters/:id": { user: "the caller" },
  "POST /api/v1/me/inbox/bulk": { user: "the caller" },
  // #2456 Phase 2: the caller's own decisions and open asks across pages.
  "GET /api/v1/me/decisions": { user: "the caller" },
  // #4270: the desktop app's feed: the caller's own open asks and unread agent replies and mentions (desktop.app gated).
  "POST /api/v1/desktop/enroll-machine": {
    user: "the caller's Desktop sign-in only",
    runtimeFlag: DESKTOP_APP_FLAG,
  },
  "POST /api/v1/desktop/connections": {
    user: "the caller",
    runtimeFlag: DESKTOP_APP_FLAG,
  },
  "GET /api/v1/desktop/feed": {
    user: "the caller",
    runtimeFlag: DESKTOP_APP_FLAG,
  },
  // #5851: short-lived single-use handoff code for Open in Desktop (members, uncapped, browser session only).
  "POST /api/v1/desktop/handoff": {
    org: "onboarding.own",
    runtimeFlag: [DESKTOP_APP_FLAG, ONBOARDING_DESKTOP_FIRST_FLAG],
  },
  "POST /api/v1/me/inbox/read": { user: "the caller" },
  "POST /api/v1/me/inbox/read-all": { user: "the caller" },
  // #2762: put one of the caller's own Needs-you items off (browser sessions only, handler).
  "POST /api/v1/me/inbox/:id/later": { user: "the caller" },
  "PATCH /api/v1/me": { user: "the caller" },
  // #2512 S4: the caller's own notification choices; PUT browser sessions only (handler).
  "GET /api/v1/me/notification-prefs": { user: "the caller" },
  // #2512 S4: the caller's own mutes (push only); changes take a browser session (handler).
  "GET /api/v1/me/inbox/mutes": { user: "the caller" },
  "POST /api/v1/me/inbox/mutes": { user: "the caller" },
  "DELETE /api/v1/me/inbox/mutes": { user: "the caller" },
  "DELETE /api/v1/me/inbox/mutes/:kind/:id": { user: "the caller" },
  "PUT /api/v1/me/notification-prefs": { user: "the caller" },
  // #5725: the caller's own personal inbound email capture address. 404 while capture.email is off.
  "GET /api/v1/capture/email": {
    user: "the caller",
    runtimeFlag: CAPTURE_EMAIL_FLAG,
  },
  "PUT /api/v1/capture/email": {
    user: "the caller",
    runtimeFlag: CAPTURE_EMAIL_FLAG,
  },
  "POST /api/v1/capture/email/rotate": {
    user: "the caller",
    runtimeFlag: CAPTURE_EMAIL_FLAG,
  },
  // #5722: URL Quick Capture into clean reader-mode Markdown or PDF. 404 while capture.url is off.
  "POST /api/v1/capture/url": {
    user: "the caller",
    runtimeFlag: CAPTURE_URL_FLAG,
  },
  "POST /api/v1/capture/url/preview": {
    user: "the caller",
    runtimeFlag: CAPTURE_URL_FLAG,
  },
  // #5723: zero-bot meeting transcript capture into private Meeting artifacts. 404 while capture.meetings is off.
  "POST /api/v1/capture/meeting": {
    user: "the caller",
    runtimeFlag: CAPTURE_MEETINGS_FLAG,
  },
  // #6011: Chrome extension account status & Save-from-URL offer dismissal. 404 while capture.chrome_extension is off.
  "GET /api/v1/capture/chrome-extension": {
    user: "the caller",
    runtimeFlag: CAPTURE_CHROME_EXTENSION_FLAG,
  },
  "PUT /api/v1/capture/chrome-extension": {
    user: "the caller",
    runtimeFlag: CAPTURE_CHROME_EXTENSION_FLAG,
  },
  // #2512 S5: the caller's own browsers; 404 push_unavailable with no VAPID key; changes need a browser session (handler).
  "GET /api/v1/me/push/key": { user: "the caller" },
  "POST /api/v1/me/push/test": { user: "the caller" },
  "GET /api/v1/me/push/subscriptions": { user: "the caller" },
  "POST /api/v1/me/push/subscriptions": { user: "the caller" },
  "PATCH /api/v1/me/push/subscriptions/:id": { user: "the caller" },
  "DELETE /api/v1/me/push/subscriptions/:id": { user: "the caller" },
  // #4453 Slice 2: the caller's own iPhones (Apple Push). 404 while mobile.apns_push is off.
  // The handler also answers 404 without the APNS_* secrets, and takes only a
  // signed-in browser session or a full-access personal token (never a
  // read-only token, which the gate above refuses first).
  "GET /api/v1/me/push/apns": {
    user: "the caller",
    runtimeFlag: MOBILE_APNS_PUSH_FLAG,
  },
  "POST /api/v1/me/push/apns": {
    user: "the caller",
    runtimeFlag: MOBILE_APNS_PUSH_FLAG,
  },
  "DELETE /api/v1/me/push/apns/:id": {
    user: "the caller",
    runtimeFlag: MOBILE_APNS_PUSH_FLAG,
  },
  "GET /api/v1/members": { org: "members.manage" },
  "POST /api/v1/members": { org: "members.manage" },
  "PATCH /api/v1/members/:id": { org: "members.manage" },
  "DELETE /api/v1/members/:id": { org: "members.manage" },
  "POST /api/v1/members/:id/restore": { org: "members.manage" },
  // #1204: the handler also requires an interactive cookie session.
  "POST /api/v1/members/:id/erase": { org: "members.manage" },
  // P3 T10: a departed member's artifacts (every install, parity 1).
  "GET /api/v1/members/:id/transfer": { org: "transfer.departed" },
  "POST /api/v1/members/:id/transfer": { org: "transfer.departed" },
  // The handler requires a manager and 404s for the owner's own link.
  "DELETE /api/v1/members/:id/identities/:provider": { org: "members.manage" },
  "GET /api/v1/settings": { org: "settings.read" },
  // #2520: login for invited people. Reach and login settings: owner or admin;
  // changing them: the owner, and the handler needs a fresh login.
  "GET /api/v1/members/reach": { org: "members.manage" },
  "GET /api/v1/settings/login": { org: "members.manage" },
  "POST /api/v1/settings/login/first-invite-seen": { org: "members.manage" },
  "PUT /api/v1/settings/login": { org: "login.manage" },
  "PUT /api/v1/settings/login/seat-limit": { org: "login.manage" },
  // P3 T9 spaces API: 404 without the spaces feature. Space routes admit any
  // signed-in caller; the service applies the per-space rule (member, the
  // space's manager, or an org admin; 404 otherwise, never 403 except the
  // contract's space_forbidden and directory_mapping_off).
  "GET /api/v1/spaces": { user: "spaces the caller can see" },
  "POST /api/v1/spaces": { org: "space.create" },
  // #1499: the services decide with the folder level (rule 9): 404 for a
  // folder the caller cannot open, then the right the action needs.
  "GET /api/v1/folders": { user: "top folders of a space the caller can open" },
  "POST /api/v1/folders": {
    user: "owner of My Artifacts, or Editor or Manager of the space (the service)",
  },
  // #4591: owner-scoped (the caller's own links and folders; the service),
  // 404 while folders.project_links is off; writes need a browser session.
  "GET /api/v1/folder-project-links": {
    user: "the caller's own project links",
    runtimeFlag: FOLDER_PROJECT_LINKS_FLAG,
  },
  "PUT /api/v1/folder-project-links": {
    user: "owner of the folder (the service); browser session (the handler)",
    runtimeFlag: FOLDER_PROJECT_LINKS_FLAG,
  },
  "DELETE /api/v1/folder-project-links": {
    user: "the caller's own link; browser session (the handler)",
    runtimeFlag: FOLDER_PROJECT_LINKS_FLAG,
  },
  "POST /api/v1/folder-project-links/backfill": {
    user: "owner of the folder and pages (the service); browser session (the handler)",
    runtimeFlag: FOLDER_PROJECT_LINKS_FLAG,
  },
  [`POST ${FOLDERS_ROOT}/suggest`]: {
    user: "smart non-sealed folder suggestions (the service)",
  },
  [`POST ${FOLDERS_ROOT}/merge/undo`]: {
    user: "signed undo token actor with merge authority (the service)",
  },
  [`GET ${FOLDERS}`]: { user: "folder level, row-only callers included" },
  [`PATCH ${FOLDERS}`]: {
    user: "owner of My Artifacts, or Editor or Manager of the space (the service)",
  },
  [`GET ${FOLDERS}/children`]: {
    user: "folder level; pages keep their own level",
  },
  [`POST ${FOLDERS}/trash`]: {
    user: "owner of My Artifacts, or Manager of the space (the service)",
  },
  [`POST ${FOLDERS}/restore`]: {
    user: "owner of My Artifacts, or Manager of the space (the service)",
  },
  [`POST ${FOLDERS}/move`]: {
    user: "owner of My Artifacts, or Manager of the space (the service)",
  },
  [`POST ${FOLDERS}/merge`]: {
    user: "personal owner, or Manager of the space (the service)",
  },
  [`GET ${FOLDERS}/shares`]: {
    user: "owner of My Artifacts, or Manager of the space (the service)",
  },
  [`PUT ${FOLDERS}/shares`]: {
    user: "owner of My Artifacts, or Manager of the space (the service)",
  },
  [`DELETE ${FOLDERS}/shares/:email`]: {
    user: "owner of My Artifacts, or Manager of the space (the service)",
  },
  [`GET ${SPACES}`]: { user: "member or org admin (the service)" },
  [`PATCH ${SPACES}`]: { user: "space manager or org admin (the service)" },
  [`DELETE ${SPACES}`]: { user: "org admin; personal 400 first (the service)" },
  [`GET ${SPACES}/members`]: { user: "member or org admin (the service)" },
  [`POST ${SPACES}/members/self`]: { org: "space.adminSelfAdd" },
  [`GET ${SPACES}/candidates`]: {
    user: "space manager or org admin, uncapped (the service)",
  },
  [`PUT ${SPACES}/members/:userId`]: {
    user: "space manager or org admin (the service)",
  },
  [`DELETE ${SPACES}/members/:userId`]: {
    user: "space manager or org admin (the service)",
  },
  [`GET ${SPACES}/mappings`]: {
    user: "space manager or org admin (the service)",
  },
  [`PUT ${SPACES}/mappings/:groupId`]: {
    user: "space manager (viewer, editor) or org admin (the service)",
  },
  [`DELETE ${SPACES}/mappings/:groupId`]: {
    user: "space manager (viewer, editor) or org admin (the service)",
  },
  "GET /api/v1/directory/org-mappings": { org: "org.mappings" },
  "PUT /api/v1/directory/org-mappings/:groupId": { org: "org.mappings" },
  "DELETE /api/v1/directory/org-mappings/:groupId": { org: "org.mappings" },
  "GET /api/v1/directory/restricted-groups": { org: "restricted.groups" },
  "PUT /api/v1/directory/restricted-groups/:groupId": {
    org: "restricted.groups",
  },
  "DELETE /api/v1/directory/restricted-groups/:groupId": {
    org: "restricted.groups",
  },
  // P3 T12: the directory connection. GET status: owners and admins (the
  // problem string for owners only). The callback admits any signed-in
  // caller so a refusal still redirects with ?error= and an audit row; the
  // handler refuses all but the org owner (directory.manage).
  "GET /api/v1/directory": { org: "members.manage" },
  "GET /api/v1/directory/connect": { org: "directory.manage" },
  "GET /api/v1/directory/callback": {
    user: "org owner (the handler); refusals redirect with ?error=",
  },
  // The service also requires the owner who started the connect (404).
  "POST /api/v1/directory/confirm": { org: "directory.manage" },
  "POST /api/v1/directory/cancel": { org: "directory.manage" },
  // P3 T13: the live group lookup (owners and admins, RL_DIRECTORY), "Sync
  // now" and a held sweep's confirmation (org owner).
  "GET /api/v1/directory/groups": { org: "org.mappings" },
  "POST /api/v1/directory/sync": { org: "directory.manage" },
  "POST /api/v1/directory/held/:groupId/confirm": { org: "directory.manage" },
  // #412: snooze a held sweep, and cancel the snooze (org owner).
  "POST /api/v1/directory/held/:groupId/snooze": { org: "directory.manage" },
  "DELETE /api/v1/directory/held/:groupId/snooze": { org: "directory.manage" },
  // Disconnect: the org owner; the handler also refuses bearer auth (an
  // interactive cookie session only). DELETE R.directory is the same,
  // answering 204. The platform's install delete never uses these: it runs
  // the same operation through scheduled() (cron.ts DIRECTORY_DISCONNECT_CRON).
  "POST /api/v1/directory/disconnect": { org: "directory.disconnect" },
  "DELETE /api/v1/directory": { org: "directory.disconnect" },
  // Probes the auth and directory brokers through the real transport: the
  // org owner only (admins too get 404).
  "POST /api/v1/admin/broker-check": { org: "broker.check" },
  // #2619 GitHub events integration: signed HMAC webhook (no session), owner/admin
  // repo management, and active non-guest member scoped event read.
  "POST /webhooks/github": {
    signed: "GitHub X-Hub-Signature-256 HMAC-SHA256 over raw body",
  },
  "GET /api/v1/integrations/github/app": { org: "github.manage" },
  "POST /api/v1/integrations/github/app/manifest": { org: "github.manage" },
  "GET /api/v1/integrations/github/app/callback": {
    user: "owner/admin interactive browser session (the handler); refusals redirect cleanly",
  },
  "POST /api/v1/integrations/github/app/verify": { org: "github.manage" },
  "DELETE /api/v1/integrations/github/app": { org: "github.manage" },
  "GET /api/v1/integrations/github/repos": { org: "github.manage" },
  "PUT /api/v1/integrations/github/repos": { org: "github.manage" },
  "GET /api/v1/integrations/github/repos/:owner/:name": {
    org: "github.manage",
  },
  "PATCH /api/v1/integrations/github/repos/:owner/:name": {
    org: "github.manage",
  },
  "PUT /api/v1/integrations/github/repos/:owner/:name/access": {
    org: "github.manage",
  },
  "DELETE /api/v1/integrations/github/repos/:owner/:name": {
    org: "github.manage",
  },
  "GET /api/v1/integrations/github/repos/:owner/:name/pulls/:number": {
    org: "github.read",
  },
  "GET /api/v1/integrations/github/repos/:owner/:name/checks": {
    org: "github.read",
  },
  "GET /api/v1/integrations/github/repos/:owner/:name/releases": {
    org: "github.read",
  },
  "GET /api/v1/integrations/github/repos/:owner/:name/contents": {
    org: "github.read",
  },
  "GET /api/v1/integrations/github/repos/:owner/:name/diff": {
    org: "github.read",
  },
  "GET /api/v1/integrations/github/events": { org: "github.read" },
  // Parity 2: dismiss a notice (R.noticeDismiss). guest_shares: one's own,
  // any non-guest member; guest_summary: install-wide, the org owner only.
  "POST /api/v1/notices/guest_shares/dismiss": { org: "notices.own" },
  "POST /api/v1/notices/guest_summary/dismiss": { org: "notices.manage" },
  // The caller's own first-run checklist and optional setup telemetry.
  "GET /api/v1/onboarding": { org: "onboarding.own" },
  "PUT /api/v1/onboarding": { org: "onboarding.own" },
  // #6109: 5-screen onboarding wizard (404 when onboarding.wizard_v1 is off).
  "GET /api/v1/onboarding/wizard": {
    org: "onboarding.own",
    runtimeFlag: [ONBOARDING_WIZARD_V1_FLAG],
  },
  "PATCH /api/v1/onboarding": {
    org: "onboarding.own",
    runtimeFlag: [ONBOARDING_WIZARD_V1_FLAG],
  },
  "POST /api/v1/onboarding/starter": {
    org: "onboarding.own",
    runtimeFlag: [ONBOARDING_WIZARD_V1_FLAG],
  },
  // The handler checks the rollout after the analytics-off 204 (#5032).
  "POST /api/v1/onboarding/events": { org: "onboarding.own" },
  // #2577: the team picker and the "listens to" asked flag: members, uncapped; the flag also a browser session.
  "GET /api/v1/me/teammates": { org: "teammates.read" },
  "POST /api/v1/me/onboarding/listens-asked": { org: "onboarding.own" },
  "PUT /api/v1/members/:id/restricted": { org: "restricted.member" },
  "DELETE /api/v1/members/:id/restricted": { org: "restricted.member" },
  "PATCH /api/v1/settings": { org: "settings.manage" },
  // #4308: Settings -> Early Access. Owner or admin (403 admins_only for
  // members and guests).
  "GET /api/v1/settings/early-access": {
    org: "settings.manage",
    refuse: "admins_only",
  },
  "PATCH /api/v1/settings/early-access": {
    org: "settings.manage",
    refuse: "admins_only",
  },
  "GET /api/v1/artifacts": { user: "list, filtered by listFilterSql" },
  "GET /api/v1/trash": {
    user: "trash, filtered by listTrash: own personal plus managed shared spaces",
  },
  "POST /api/v1/artifacts": {
    org: "artifact.create",
  },
  "GET /api/v1/ai/github-reads": {
    org: "github.read",
    runtimeFlag: [HOSTED_AI_FLAG, AI_TOOL_SEARCH_FLAG, AI_WORKSPACE_READS_FLAG],
  },
  "PATCH /api/v1/ai/github-reads": {
    org: "github.read",
    runtimeFlag: [HOSTED_AI_FLAG, AI_TOOL_SEARCH_FLAG, AI_WORKSPACE_READS_FLAG],
  },
  // #5711: the workspace's own model key. Owner or admin in a browser session.
  "GET /api/v1/ai/byok": BYOK_REMOVE,
  "PUT /api/v1/ai/byok": BYOK,
  "DELETE /api/v1/ai/byok": BYOK_REMOVE,
  "POST /api/v1/ai/byok/challenge": BYOK_REMOVE,
  "POST /api/v1/ai/byok/test": BYOK,
  "GET /api/v1/ai/pdf/:id": {
    org: "mcp.connect",
    runtimeFlag: [HOSTED_AI_FLAG, AI_TOOL_SEARCH_FLAG, AI_WORKSPACE_READS_FLAG],
  },
  "GET /api/v1/ai/connectors": {
    org: "mcp.connect",
    runtimeFlag: AI_CONNECTORS_FLAG,
  },
  "POST /api/v1/ai/connectors": {
    org: "mcp.connect",
    runtimeFlag: AI_CONNECTORS_FLAG,
  },
  "POST /api/v1/ai/connectors/test": {
    org: "mcp.connect",
    runtimeFlag: AI_CONNECTORS_FLAG,
  },
  "POST /api/v1/ai/connectors/oauth/start": {
    org: "mcp.connect",
    runtimeFlag: AI_CONNECTORS_FLAG,
  },
  "GET /api/v1/ai/connectors/oauth/callback": {
    org: "mcp.connect",
    runtimeFlag: AI_CONNECTORS_FLAG,
  },
  "PATCH /api/v1/ai/connectors/:id": {
    org: "mcp.connect",
    runtimeFlag: AI_CONNECTORS_FLAG,
  },
  "PUT /api/v1/ai/connectors/:id/assistants/:assistantKey": {
    org: "mcp.connect",
    runtimeFlag: AI_CONNECTORS_FLAG,
  },
  "POST /api/v1/ai/connectors/:id/refresh": {
    org: "mcp.connect",
    runtimeFlag: AI_CONNECTORS_FLAG,
  },
  "DELETE /api/v1/ai/connectors/:id": {
    org: "mcp.connect",
    runtimeFlag: AI_CONNECTORS_FLAG,
  },
  // #5431: zero-secret browser handoffs for staged custom connectors.
  "GET /api/v1/ai/connectors/handoffs/:token": {
    org: "mcp.connect",
    runtimeFlag: [MCP_INSTANCE_CONFIG_FLAG, AI_CONNECTORS_FLAG],
  },
  "POST /api/v1/ai/connectors/handoffs/:token/complete": {
    org: "mcp.connect",
    runtimeFlag: [MCP_INSTANCE_CONFIG_FLAG, AI_CONNECTORS_FLAG],
  },
  "DELETE /api/v1/ai/connectors/handoffs/:token": {
    org: "mcp.connect",
    runtimeFlag: [MCP_INSTANCE_CONFIG_FLAG, AI_CONNECTORS_FLAG],
  },
  // #5309: local stdio MCP connectors relayed through the authenticated Desktop/bus helper.
  "GET /api/v1/ai/connectors/local": {
    org: "mcp.connect",
    runtimeFlag: [AI_CONNECTORS_FLAG, AI_LOCAL_STDIO_CONNECTORS_FLAG],
  },
  "GET /api/v1/ai/connectors/local/:id/tools": {
    org: "mcp.connect",
    runtimeFlag: [AI_CONNECTORS_FLAG, AI_LOCAL_STDIO_CONNECTORS_FLAG],
  },
  "POST /api/v1/ai/connectors/local/:id/call": {
    org: "mcp.connect",
    runtimeFlag: [AI_CONNECTORS_FLAG, AI_LOCAL_STDIO_CONNECTORS_FLAG],
  },
  // #5211: Hosted built-in agent "Draft with AI" (fail-closed 404 when agents.hosted_ai is off).
  "POST /api/v1/ai/draft": {
    org: "artifact.create",
    runtimeFlag: HOSTED_AI_FLAG,
  },
  // #5643: private memory proposals (fail-closed 404 while context bootstrap is off).
  // A token may stage; reading and deciding need the owner's browser (INTERACTIVE_ROUTES).
  "GET /api/v1/memory/proposals": {
    org: "mcp.connect",
    runtimeFlag: CONTEXT_BOOTSTRAP_FLAG,
  },
  "POST /api/v1/memory/proposals": {
    org: "mcp.connect",
    runtimeFlag: CONTEXT_BOOTSTRAP_FLAG,
  },
  "POST /api/v1/memory/proposals/review": {
    org: "mcp.connect",
    runtimeFlag: CONTEXT_BOOTSTRAP_FLAG,
  },
  "POST /api/v1/memory/proposals/distill": {
    org: "mcp.connect",
    runtimeFlag: [CONTEXT_BOOTSTRAP_FLAG, HOSTED_AI_FLAG],
  },
  "GET /api/v1/memory/proposals/distill/:receiptId": {
    org: "mcp.connect",
    runtimeFlag: [CONTEXT_BOOTSTRAP_FLAG, HOSTED_AI_FLAG],
  },
  "PATCH /api/v1/memory/proposals/:id": {
    org: "mcp.connect",
    runtimeFlag: CONTEXT_BOOTSTRAP_FLAG,
  },
  // #5425: the Library Assistant. Reading is open to any member who may
  // connect (guests never); only Create needs the right to make pages.
  "GET /api/v1/ai/library": { org: "mcp.connect", runtimeFlag: HOSTED_AI_FLAG },
  "POST /api/v1/ai/library": {
    org: "mcp.connect",
    runtimeFlag: HOSTED_AI_FLAG,
  },
  "GET /api/v1/ai/library/audience": {
    org: "mcp.connect",
    runtimeFlag: HOSTED_AI_FLAG,
  },
  "POST /api/v1/ai/library/create": {
    org: "artifact.create",
    runtimeFlag: HOSTED_AI_FLAG,
  },
  // #5948: the lasting Library conversation (404 while ai.library_thread is off).
  "GET /api/v1/assistant/thread": {
    org: "mcp.connect",
    runtimeFlag: [LIBRARY_THREAD_FLAG, HOSTED_AI_FLAG],
  },
  "DELETE /api/v1/assistant/thread": {
    org: "mcp.connect",
    runtimeFlag: [LIBRARY_THREAD_FLAG, HOSTED_AI_FLAG],
  },
  "POST /api/v1/assistant/thread/messages": {
    org: "mcp.connect",
    runtimeFlag: [LIBRARY_THREAD_FLAG, HOSTED_AI_FLAG],
  },
  "POST /api/v1/assistant/thread/stop": {
    org: "mcp.connect",
    runtimeFlag: [LIBRARY_THREAD_FLAG, HOSTED_AI_FLAG],
  },
  "POST /api/v1/assistant/thread/promote": {
    org: "artifact.create",
    runtimeFlag: [LIBRARY_THREAD_FLAG, HOSTED_AI_FLAG],
  },
  "DELETE /api/v1/assistant/thread/draft": {
    org: "mcp.connect",
    runtimeFlag: [LIBRARY_THREAD_FLAG, HOSTED_AI_FLAG],
  },
  "POST /api/v1/assistant/thread/read": {
    org: "mcp.connect",
    runtimeFlag: [LIBRARY_THREAD_FLAG, HOSTED_AI_FLAG],
  },
  // #6139: inline personal connector elicitation & write approvals in Library thread.
  "POST /api/v1/assistant/thread/approvals": {
    org: "mcp.connect",
    runtimeFlag: [LIBRARY_THREAD_FLAG, HOSTED_AI_FLAG],
  },
  // #6022: private pictures attached to Library @Assistant thread messages.
  "POST /api/v1/assistant/thread/pictures": {
    org: "mcp.connect",
    runtimeFlag: [LIBRARY_THREAD_FLAG, HOSTED_AI_FLAG],
  },
  "PUT /api/v1/assistant/thread/pictures/:pictureId": {
    org: "mcp.connect",
    runtimeFlag: [LIBRARY_THREAD_FLAG, HOSTED_AI_FLAG],
  },
  "GET /api/v1/assistant/thread/pictures/:pictureId": {
    org: "mcp.connect",
    runtimeFlag: [LIBRARY_THREAD_FLAG, HOSTED_AI_FLAG],
  },
  // #6108: per-member Assistant personalization (404 while ai.assistant_personalization or agents.hosted_ai is off).
  "GET /api/v1/assistant/identity": {
    org: "mcp.connect",
    runtimeFlag: [AI_ASSISTANT_PERSONALIZATION_FLAG, HOSTED_AI_FLAG],
  },
  "PATCH /api/v1/assistant/identity": {
    org: "mcp.connect",
    runtimeFlag: [AI_ASSISTANT_PERSONALIZATION_FLAG, HOSTED_AI_FLAG],
  },
  "GET /api/v1/assistant/identity/handle": {
    org: "mcp.connect",
    runtimeFlag: [AI_ASSISTANT_PERSONALIZATION_FLAG, HOSTED_AI_FLAG],
  },
  "PUT /api/v1/assistant/identity/avatar": {
    org: "mcp.connect",
    runtimeFlag: [AI_ASSISTANT_PERSONALIZATION_FLAG, HOSTED_AI_FLAG],
  },
  "DELETE /api/v1/assistant/identity/avatar": {
    org: "mcp.connect",
    runtimeFlag: [AI_ASSISTANT_PERSONALIZATION_FLAG, HOSTED_AI_FLAG],
  },
  "GET /api/v1/assistant/avatars/:userId": {
    org: "mcp.connect",
    runtimeFlag: [AI_ASSISTANT_PERSONALIZATION_FLAG, HOSTED_AI_FLAG],
  },
  // #6142: per-member default hosted Assistant model preference (404 while ai.frontier_models or agents.hosted_ai is off).
  "GET /api/v1/assistant/model": {
    org: "mcp.connect",
    runtimeFlag: [AI_FRONTIER_MODELS_FLAG, HOSTED_AI_FLAG],
  },
  "PATCH /api/v1/assistant/model": {
    org: "mcp.connect",
    runtimeFlag: [AI_FRONTIER_MODELS_FLAG, HOSTED_AI_FLAG],
  },
  "POST /api/v1/design": { org: "artifact.create" },
  [`GET ${ARTS}/design`]: art("version.file"),
  [`POST ${ARTS}/design`]: art("publish", signedIn),
  [`POST ${ARTS}/design/undo`]: art("publish", signedIn),
  [`GET ${ARTS}`]: art("view"),
  // A plan-capped member may change visibility only (patch applies it).
  [`PATCH ${ARTS}`]: art("publish", { signedIn: true, planSharing: true }),
  [`DELETE ${ARTS}`]: art("delete", signedIn),
  [`POST ${ARTS}/undelete`]: art("undelete", {
    signedIn: true,
    allowDeleted: true,
  }),
  // P3 T10 (404 without the spaces feature); the service checks the target
  // space (publishTarget).
  [`POST ${ARTS}/move`]: art("move", signedIn),
  // #4478: the owner's Always-on toggle on a memory row (service: the caller's own memory only).
  [`POST ${ARTS}/memory-always-on`]: {
    user: "owner of the memory (the service reads only the caller's own memory)",
  },
  // #1499: same-space page filing into/out of a folder (no plan/spaces gate in My Artifacts).
  [`POST ${ARTS}/folder`]: {
    user: "owner of My Artifacts, or Manager of the space (the service)",
  },
  // #3929 Library pins (404 while library.pins is off). Pinning: a page the
  // caller can view, signed in; the handler then needs a person in a browser
  // (403 human_session_required for any token) and a page in their lists.
  [`POST ${ARTS}/pin`]: art("view", {
    ...signedIn,
    runtimeFlag: LIBRARY_PINS_FLAG,
  }),
  // Unpinning drops the caller's own row only, so it needs no page access (a
  // pin can always go, even after the page did); a browser session as above.
  [`DELETE ${ARTS}/pin`]: {
    user: "the caller's own pin row; interactive browser session (the handler)",
    runtimeFlag: LIBRARY_PINS_FLAG,
  },
  // #4363 attachments. Listing: any
  // reader of the page (the handler shows only what each caller may open).
  // Attaching and detaching: edit on the page; attaching also needs read on
  // the attached page (share on an attachment-only one: the handler).
  [`GET ${ARTS}/attachments`]: art("view"),
  [`POST ${ARTS}/attachments`]: art("publish", {
    ...signedIn,
  }),
  [`DELETE ${ARTS}/attachments/:attachedId`]: art("publish", {
    ...signedIn,
  }),
  // #5718 Knowledge Graph Slice 1 (404 while knowledge.graph is off).
  [`GET ${ARTS}/backlinks`]: art("view", {
    runtimeFlag: KNOWLEDGE_GRAPH_FLAG,
  }),
  [`POST ${ARTS}/links`]: art("publish", {
    ...signedIn,
    runtimeFlag: KNOWLEDGE_GRAPH_FLAG,
  }),
  [`DELETE ${ARTS}/links/:targetId`]: art("publish", {
    ...signedIn,
    runtimeFlag: KNOWLEDGE_GRAPH_FLAG,
  }),
  [`GET ${ARTS}/entities`]: art("view", {
    ...signedIn,
    runtimeFlag: KNOWLEDGE_GRAPH_FLAG,
  }),
  [`POST ${ARTS}/entities`]: art("publish", {
    ...signedIn,
    runtimeFlag: KNOWLEDGE_GRAPH_FLAG,
  }),
  [`PATCH ${ARTS}/entities/:entityId`]: art("publish", {
    ...signedIn,
    runtimeFlag: KNOWLEDGE_GRAPH_FLAG,
  }),
  [`DELETE ${ARTS}/entities/:entityId`]: art("publish", {
    ...signedIn,
    runtimeFlag: KNOWLEDGE_GRAPH_FLAG,
  }),
  "GET /api/v1/entities": {
    user: "entities filtered strictly by readableSql and notSealedPageSql (#5718)",
    runtimeFlag: KNOWLEDGE_GRAPH_FLAG,
  },
  "GET /api/v1/entities/:id/timeline": {
    user: "entity timeline filtered strictly by readableSql and notSealedPageSql (#5718)",
    runtimeFlag: KNOWLEDGE_GRAPH_FLAG,
  },
  "GET /api/v1/graph/rules/:scopeKind/:scopeId": {
    user: "folder or channel read access checked by the service (#5718)",
    runtimeFlag: KNOWLEDGE_GRAPH_FLAG,
  },
  "PUT /api/v1/graph/rules/:scopeKind/:scopeId": {
    user: "folder edit or workspace admin/owner access checked by the service (#5718)",
    runtimeFlag: KNOWLEDGE_GRAPH_FLAG,
  },
  // #5034: the handler additionally requires an interactive, non-embed session,
  // explicit opt-in, an owner-authored current version and a verified recipient.
  [`GET ${ARTS}/agent-actions`]: art("publish", {
    ...signedIn,
    runtimeFlag: AGENT_ACTIONS_FLAG,
  }),
  [`POST ${ARTS}/agent-actions`]: art("publish", {
    ...signedIn,
    runtimeFlag: AGENT_ACTIONS_FLAG,
  }),
  [`GET ${ARTS}/agent-actions/:runId`]: art("publish", {
    ...signedIn,
    runtimeFlag: AGENT_ACTIONS_FLAG,
  }),
  [`POST ${ARTS}/agent-actions/:runId/cancel`]: art("publish", {
    ...signedIn,
    runtimeFlag: AGENT_ACTIONS_FLAG,
  }),
  // #4286 Relink agent (404 while artifacts.relink_agent is off; owner/editor only).
  [`PUT ${ARTS}/linked-agent`]: art("publish", {
    ...signedIn,
    runtimeFlag: RELINK_AGENT_FLAG,
  }),
  // #4400: doc images (gated by docs.images). Upload: editor/owner (publish),
  // or an explicit Commenter proposing an image with Suggesting on; the floor
  // is view+signedIn and the handler runs authorizeDocEdit like doc/ops.
  // Read: any reader of the page (view).
  [`POST ${ARTS}/doc/images`]: art("view", {
    ...signedIn,
    runtimeFlag: DOCS_IMAGES_FLAG,
  }),
  [`GET ${ARTS}/doc/images/:imageId`]: art("view", {
    runtimeFlag: DOCS_IMAGES_FLAG,
  }),
  [`POST ${ARTS}/transfer`]: art("transfer", signedIn),
  // #3461: any uncapped signed-in viewer+ may copy into a space they can publish to.
  [`POST ${ARTS}/copy`]: art("copy", signedIn),
  [`GET ${ARTS}/content-url`]: art("content.mint"),
  // #3996: server-side PDF export.
  [`POST ${ARTS}/pdf`]: art("view"),
  [`GET ${ARTS}/pdf/download`]: { signed: "PDF export capability token" },
  [`GET ${ARTS}/versions`]: art("versions"),
  [`POST ${ARTS}/versions`]: art("publish", signedIn),
  [`GET ${ARTS}/versions/:v/files/*`]: art("version.file"),
  [`GET ${ARTS}/versions/:v/archive`]: {
    ...art("version.file"),
    runtimeFlag: DOCS_UNIFY_MARKDOWN_FLAG,
  },
  [`GET ${ARTS}/versions/:v/presenter-notes`]: art("presenter.notes"),
  [`POST ${ARTS}/versions/:v/restore`]: art("restore", signedIn),
  [`PUT ${ARTS}/versions/:v/text`]: art("version.text", signedIn),
  [`GET ${ARTS}/thumbnail`]: art("thumbnail.read"),
  // Viewers may set only the first thumbnail: the floor lets an eligible
  // viewer through and putThumbnail applies the exact rule.
  [`PUT ${ARTS}/thumbnail`]: art("thumbnail.write", {
    signedIn: true,
    ctx: { firstThumbnail: true },
  }),
  [`GET ${ARTS}/shares`]: art("share", signedIn),
  [`PUT ${ARTS}/shares`]: art("share", signedIn),
  [`DELETE ${ARTS}/shares/:email`]: art("unshare", signedIn),
  // #2508 comment pictures: reserve like writing a comment (the handler adds
  // signed-in and never a guest); the PUT is signed; the GET reads like the
  // page's comments, on every request.
  [`POST ${ARTS}/pictures`]: art("comments.write"),
  [`PUT ${ARTS}/pictures/:pictureId`]: {
    signed: "picture reservation signature",
  },
  [`GET ${ARTS}/pictures/:pictureId`]: art("comments.read"),
  "POST /api/v1/uploads": { user: "authorizes the target artifact itself" },
  "PUT /api/v1/uploads/:uploadId": { signed: "upload URL signature" },
  "GET /api/v1/search/owners": {
    user: "owners of artifacts visible through listFilterSql",
  },
  "GET /api/v1/search": { user: "search, filtered by listFilterSql" },
  // Runtime: the floor is read access; gate() applies the write, storage and
  // anonymous rules (401s and capability_denied) on top.
  [`GET ${ARTS}/anon-id`]: art("view"),
  [`GET ${ARTS}/data/:col`]: art("data.read"),
  [`GET ${ARTS}/data-count/:col`]: art("data.read"),
  [`POST ${ARTS}/data/:col/query`]: art("data.read"),
  [`GET ${ARTS}/data/:col/:doc`]: art("data.read"),
  [`PUT ${ARTS}/data/:col/:doc`]: art("data.write", { anon401: SAVE }),
  [`PATCH ${ARTS}/data/:col/:doc`]: art("data.write", { anon401: SAVE }),
  [`DELETE ${ARTS}/data/:col/:doc`]: art("data.write", { anon401: SAVE }),
  [`PUT ${ARTS}/data`]: art("data.reset"),
  [`GET ${ARTS}/data-subscribe`]: art("subscribe"),
  [`GET ${ARTS}/events`]: art("events"),
  [`GET ${ARTS}/agent-profile`]: art("view", {
    runtimeFlag: VIEWER_PRESENCE_FLAG,
  }),
  // #3998: live telemetry streams (gated behind Quonfig artifacts.streams).
  [`GET ${ARTS}/streams/:name`]: art("subscribe"),
  // Floor is read access; handler strictly enforces editor/owner only (403 for viewer & anon).
  [`POST ${ARTS}/streams/:name/action`]: art("view"),
  "GET /api/v1/streams/:name/producer": {
    public:
      "flag-gated (#3998); handler checks streams flag (404) then requireUser (401)",
  },
  // Settings list of the caller's own streams: flag 404, then session-only.
  "GET /api/v1/streams": { user: "the caller's own streams (#3998)" },
  "GET /api/v1/streams/:name/health": {
    public:
      "flag-gated (#3998); handler checks streams flag (404) then requireUser (401)",
  },
  // #4143: surgical inline text editing.
  // Floor is view+signedIn so strangers get 404 (no oracle) while signed-in
  // viewers/commenters/guests get 403 forbidden in authorizeInlineEdit.
  [`POST ${ARTS}/inline-edit`]: art("view", {
    ...signedIn,
  }),
  [`POST ${ARTS}/inline-edit/source`]: art("view", {
    ...signedIn,
  }),
  [`GET ${ARTS}/inline-edit/ws`]: art("view", {
    ...signedIn,
  }),
  // #4232: manual Slides editing (gated behind slides.manual_edit).
  // The flag is checked before signedIn (401) and authz so signed-out callers
  // get 404 fail-closed when it is off. Floor is view+signedIn so strangers
  // get 404 (no oracle) while signed-in viewers/commenters/guests get 403 forbidden
  // in authorizeSlidesEdit.
  [`POST ${ARTS}/slides/edit`]: art("view", {
    ...signedIn,
    runtimeFlag: SLIDES_MANUAL_EDIT_FLAG,
  }),
  // #5256: real-time Live Presentation control.
  // Floor is view+signedIn so strangers get 404 (no oracle) while signed-in
  // viewers/commenters/guests get 403 forbidden in the handler.
  [`POST ${ARTS}/presentation`]: art("view", {
    ...signedIn,
  }),
  // #1100: the doc room socket; the handler grants role edit by "publish".
  [`GET ${ARTS}/doc`]: art("events"),
  // #4270: the doc's live Yjs state over REST, for a client that keeps its own
  // replica (the desktop app's folder sync). Whoever may read the doc through
  // its socket and is signed in; 404 while desktop.local_sync is off.
  [`GET ${ARTS}/doc/state`]: art("view", {
    ...signedIn,
    runtimeFlag: DESKTOP_LOCAL_SYNC_FLAG,
  }),
  // #1100, #4142: edit_doc over REST; floor is view+signedIn so explicit
  // Commenters can reach suggest: true.
  // The handler runs authorizeDocEdit BEFORE Zod body validation, enforcing
  // publish for direct edits and publish or explicit Commenter for suggest.
  [`POST ${ARTS}/doc/ops`]: art("view", signedIn),
  // #1100: save a named doc version and restore one, through the room.
  [`POST ${ARTS}/doc/versions`]: art("publish", signedIn),
  [`POST ${ARTS}/doc/versions/:v/restore`]: art("publish", signedIn),
  [`GET ${ARTS}/storage`]: art("storage", { anon401: SAVE }),
  [`GET ${ARTS}/storage/:key`]: art("storage", { anon401: SAVE }),
  [`PUT ${ARTS}/storage/:key`]: art("storage", { anon401: SAVE }),
  [`DELETE ${ARTS}/storage/:key`]: art("storage", { anon401: SAVE }),
  // #2426 B, #2536: the asks a viewer may see in a page's slots. Read access to
  // the page is the floor; the handler filters by access to each ask's home.
  [`GET ${ARTS}/ask-slots`]: art("comments.read"),
  // #2536: placing or removing an ask slot on a page: editor or owner only;
  // placing also checks comments.read on the ask's home artifact.
  [`PUT ${ARTS}/ask-slots/:key`]: art("publish", signedIn),
  [`DELETE ${ARTS}/ask-slots/:key`]: art("publish", signedIn),
  // #682 comments: the floor is read access; the handler applies comments_off,
  // the embed refusal and who may edit or delete (the author, or an editor).
  [`GET ${ARTS}/comments`]: art("comments.read"),
  [`POST ${ARTS}/comments`]: art("comments.write", { anon401: COMMENT }),
  // #4005: Legal E-Signing on Open Artifacts (gated behind artifacts.esigning).
  [`GET ${ARTS}/signatures`]: art("view", {
    runtimeFlag: "artifacts.esigning",
  }),
  [`POST ${ARTS}/signatures`]: art("publish", {
    ...signedIn,
    runtimeFlag: "artifacts.esigning",
  }),
  [`GET ${ARTS}/signatures/:requestId/certificate`]: art("view", {
    runtimeFlag: "artifacts.esigning",
  }),
  [`POST ${ARTS}/signatures/:requestId/sign`]: art("view", {
    ...signedIn,
    runtimeFlag: "artifacts.esigning",
  }),
  [`POST ${ARTS}/signatures/:requestId/decline`]: art("view", {
    ...signedIn,
    runtimeFlag: "artifacts.esigning",
  }),
  [`POST ${ARTS}/signatures/:requestId/withdraw`]: art("publish", {
    ...signedIn,
    runtimeFlag: "artifacts.esigning",
  }),
  [`PATCH ${ARTS}/comments/:threadId`]: art("comments.write", {
    anon401: COMMENT,
  }),
  [`POST ${ARTS}/comments/:threadId/replies`]: art("comments.write", {
    anon401: COMMENT,
  }),
  [`PATCH ${ARTS}/comments/:threadId/comments/:commentId`]: art(
    "comments.write",
    { anon401: COMMENT },
  ),
  // #1535: answering is for the people asked (the handler); the agents list
  // is for the owner and editors (others get none).
  [`POST ${ARTS}/comments/:threadId/comments/:commentId/answer`]: art(
    "comments.write",
    { anon401: COMMENT },
  ),
  [`DELETE ${ARTS}/comments/:threadId/comments/:commentId/answer`]: art(
    "comments.write",
    { anon401: COMMENT },
  ),
  // #2263: the passkey challenge for a pick; the same rule as the answer.
  [`POST ${ARTS}/comments/:threadId/comments/:commentId/answer/challenge`]: art(
    "comments.write",
    { anon401: COMMENT },
  ),
  // #2381: the asker's own user takes the decision back (the service).
  [`POST ${ARTS}/comments/:threadId/comments/:commentId/ask/decider`]: art(
    "comments.write",
    { anon401: COMMENT },
  ),
  // #2511: the asker (the asking agent, or the person it acts for) withdraws its ask.
  [`POST ${ARTS}/comments/:threadId/comments/:commentId/withdraw`]: art(
    "comments.write",
    { anon401: COMMENT },
  ),
  // #3999: toggle a curated emoji reaction on a comment (signed-in non-guest).
  [`POST ${ARTS}/comments/:threadId/:commentId/reactions`]: art(
    "comments.write",
    { anon401: COMMENT },
  ),
  // #5211: Live Docs / artifact "Ask Agent" invocation targeting @Assistant (fail-closed 404 when off).
  [`POST ${ARTS}/ai/ask`]: art("comments.write", {
    ...signedIn,
    runtimeFlag: HOSTED_AI_FLAG,
  }),
  [`GET ${ARTS}/agents`]: art("comments.read"),
  // #2770: the people an owner or editor may @mention; everyone else gets none (handler).
  [`POST ${ARTS}/mention-candidates`]: art("comments.write"),
  // #2035: stop (or undo) a thread's reply notices to one agent. The floor is
  // comments.write (never a guest or restricted cap); the service allows only
  // the agent's person and the owner.
  [`DELETE ${ARTS}/comments/:threadId/agents/:key`]: art("comments.write", {
    anon401: COMMENT,
  }),
  [`PUT ${ARTS}/comments/:threadId/agents/:key`]: art("comments.write", {
    anon401: COMMENT,
  }),
  [`DELETE ${ARTS}/comments/:threadId/comments/:commentId`]: art(
    "comments.read",
    { guestArtifact: "comments.write" },
  ),
  // #2263: passkeys; the handlers refuse anything but a browser session.
  "GET /api/v1/passkeys": { user: "the caller's passkeys" },
  "POST /api/v1/passkeys/register/begin": { user: "the caller's passkeys" },
  "POST /api/v1/passkeys/register/challenge": { user: "the caller's passkeys" },
  "POST /api/v1/passkeys/register/finish": { user: "the caller's passkeys" },
  "POST /api/v1/passkeys/:id/challenge": { user: "the caller's passkeys" },
  "DELETE /api/v1/passkeys/:id": { user: "the caller's passkeys" },
  "POST /api/v1/passkeys/:id/cancel-removal": { user: "the caller's passkeys" },
  "GET /api/v1/passkeys/settings": { user: "the caller's passkey settings" },
  "PATCH /api/v1/passkeys/settings": { user: "the caller's passkey settings" },
  "POST /api/v1/passkeys/settings/challenge": {
    user: "the caller's passkey settings",
  },
  "GET /api/v1/me/system-asks/:id": {
    org: "mcp.connect",
    runtimeFlag: SYSTEM_ASKS_FLAG,
  },
  "POST /api/v1/me/system-asks/:id/answer": {
    org: "mcp.connect",
    runtimeFlag: SYSTEM_ASKS_FLAG,
  },
  "POST /api/v1/me/system-asks/:id/challenge": {
    org: "mcp.connect",
    // Each card checks its domain flags in authorize() before a challenge.
    runtimeFlag: SYSTEM_ASKS_FLAG,
  },
  // #2577: the receiver's side of asking someone else's agent; the handlers refuse anything but a browser session.
  "GET /api/v1/me/agent-asks/held": { user: "the caller's held requests" },
  "POST /api/v1/me/agent-asks/held/:id/allow": {
    user: "the caller's held requests",
  },
  "POST /api/v1/me/agent-asks/held/:id/allow/challenge": {
    user: "the caller's held requests",
  },
  "POST /api/v1/me/agent-asks/held/:id/not-now": {
    user: "the caller's held requests",
  },
  // #2577 S2: the switch and the "listens to" list; the handlers refuse anything but a browser session (the switch can be read by any signed-in person).
  "GET /api/v1/me/agent-requests": { user: "the caller's own switch" },
  "PUT /api/v1/me/agent-requests": { user: "the caller's own switch" },
  "GET /api/v1/me/agent-listens": { user: "the caller's listens-to list" },
  "POST /api/v1/me/agent-listens": { user: "the caller's listens-to list" },
  "GET /api/v1/me/agent-asks/history": { user: "the caller's request history" },
  "PATCH /api/v1/me/agent-listens/:id": {
    user: "the caller's listens-to list",
  },
  "DELETE /api/v1/me/agent-listens/:id": {
    user: "the caller's listens-to list",
  },
  "GET /api/v1/tokens": { user: "the caller's tokens" },
  "POST /api/v1/tokens": { org: "tokens.create" },
  "PATCH /api/v1/tokens/:id": { user: "the caller's tokens" },
  "DELETE /api/v1/tokens/:id": { user: "the caller's tokens" },
  // P3 T19: hosted sets usage_off (no ANALYTICS_TOKEN there).
  "GET /api/v1/usage": { org: "usage.read", offWhen: "usage_off" },
  // Self-serve billing: the uncapped org owner or admin (404 off hosted, the
  // handler). Each answers only a Stripe URL or this month's count.
  "POST /api/v1/billing/checkout": { org: "billing.manage" },
  "POST /api/v1/billing/portal": { org: "billing.manage" },
  "POST /api/v1/billing/usage": { org: "billing.manage" },
  // #5212: Hosted AI credit ledger, balance, Stripe prepaid top-ups ($5/$20),
  // and auto-reload preferences (404 while agents.hosted_ai is off or off hosted).
  "GET /api/v1/me/ai-credits": {
    org: "mcp.connect",
    runtimeFlag: [HOSTED_AI_FLAG, AI_MEMBER_CREDITS_FLAG],
  },
  "GET /api/v1/billing/ai-credits/allocations": {
    org: "billing.allocate",
    runtimeFlag: [HOSTED_AI_FLAG, AI_MEMBER_CREDITS_FLAG],
  },
  "POST /api/v1/billing/ai-credits/allocations": {
    org: "billing.allocate",
    runtimeFlag: [HOSTED_AI_FLAG, AI_MEMBER_CREDITS_FLAG],
  },
  "GET /api/v1/billing/ai-credits": {
    org: "billing.manage",
    runtimeFlag: HOSTED_AI_FLAG,
  },
  "POST /api/v1/billing/ai-credits/checkout": {
    org: "billing.manage",
    runtimeFlag: HOSTED_AI_FLAG,
  },
  "POST /api/v1/billing/ai-credits/sync": {
    org: "billing.manage",
    runtimeFlag: HOSTED_AI_FLAG,
  },
  "PATCH /api/v1/billing/ai-credits/auto-reload": {
    org: "billing.manage",
    runtimeFlag: HOSTED_AI_FLAG,
  },
  // cloud#862 Slice 3: the instance owner's referral invites (404 for anyone
  // else and off hosted, the handler). The platform answers through LoginGate.
  "GET /api/v1/referrals": {
    org: "referrals.manage",
    runtimeFlag: REFERRAL_INVITES_FLAG,
  },
  "POST /api/v1/referrals/invites": {
    org: "referrals.manage",
    runtimeFlag: REFERRAL_INVITES_FLAG,
  },
  "POST /api/v1/referrals/revoke": {
    org: "referrals.manage",
    runtimeFlag: REFERRAL_INVITES_FLAG,
  },
  "GET /api/v1/audit": { org: "audit.read" },
  "GET /api/v1/audit/export": { org: "audit.read" },
  "GET /oauth/authorize": {
    public: "consent page; redirects to sign-in, checks mcp.connect",
  },
  "POST /oauth/authorize": {
    public: "consent decision; checks session and mcp.connect",
  },
  // #1291 the bus. Device flow and the approval page: no session needed or
  // checked by the handler (session, canConnect, the form token); every one
  // 404s while the bus is off. connect: the handler verifies the bus-only
  // machine token (a PAT, an OAuth token or a cookie is 401).
  "POST /bus/device": { public: "bus device flow start; RL_ANON per IP" },
  "POST /bus/device/token": {
    public: "bus device poll; RL_ANON per IP and per code",
  },
  "GET /bus/approve": {
    public:
      "bus code entry (RFC 8628 5.4); redirects to sign-in, checks mcp.connect",
  },
  // #1299: the decide step is new configuration, so a plan cap (a hosted
  // non-owner under a billing lock or suspension) refuses it (bus/cap.ts).
  "POST /bus/approve": {
    public:
      "bus code check and decision; session, form token, mcp.connect, plan cap refuses the decide, RL per member and IP",
  },
  "GET /bus/connect": { signed: "bus machine token (oa_machine_), D1" },
  // #1300 the member's server-rendered /bus page (bus/page.ts): the handler
  // reads the cookie session (a token is 401, no session redirects to
  // sign-in), checks canConnect or revoke-only, and every POST checks its
  // form token. 404 while the bus is off (busOn false), as the routes above.
  "GET /bus": {
    public:
      "the member's bus page; redirects to sign-in, checks canConnect or revoke-only",
  },
  "GET /bus/machines/:id/revoke": {
    public: "revoke confirm; the caller's own machine only",
  },
  // A capped caller can revoke their own machine (as DELETE R.busMachines).
  "POST /bus/machines/:id/revoke": {
    public: "revoke; form CSRF, the caller's own machine only",
  },
  "GET /api/v1/bus/machines": { user: "the caller's bus machines" },
  // #2552 the version the instance names: owner only, cookie session only (handler).
  "GET /api/v1/sites": { org: "sites.manage" },
  "PUT /api/v1/sites/:host": { org: "sites.manage" },
  "DELETE /api/v1/sites/:host": { org: "sites.manage" },
  "PUT /api/v1/bus/run-version": { org: "bus.run_version" },
  "PUT /api/v1/bus/updates-paused": { org: "bus.updates_paused" },
  // #2552 "Install now" for the caller's own machine: browser session only (handler).
  "POST /api/v1/bus/machines/:id/install-now": { org: "mcp.connect" },
  // In CAPPED_ALLOWED: a capped caller can always revoke.
  "DELETE /api/v1/bus/machines/:id": { user: "the caller's bus machines" },
  // #1299: the hosted canary's probe of the reserved ping hub; a read, so a
  // plan cap never blocks it. 404 while the bus is off.
  "GET /api/v1/bus/ping": { user: "the bus hub's liveness; no member data" },
  "GET /api/v1/bus/agents": { org: "mcp.connect" },
  "GET /api/v1/bus/agent-profile": {
    org: "mcp.connect",
    runtimeFlag: "agents.consolidated_view",
  },
  // #1296 role addresses; PUT and DELETE browser sessions only (handler).
  "GET /api/v1/bus/roles": { org: "mcp.connect" },
  "POST /api/v1/bus/roles": { org: "mcp.connect" },
  "PUT /api/v1/bus/roles": { org: "mcp.connect" },
  "DELETE /api/v1/bus/roles/:id": { org: "mcp.connect" },
  "POST /api/v1/bus/roles/proposals/:id": { org: "mcp.connect" },
  // #3933: the roles cleared from session names (GET browser session; writes
  // are the roleWriter gate in the handler).
  "GET /api/v1/bus/roles/cleared": { org: "mcp.connect" },
  "POST /api/v1/bus/roles/cleared/acknowledge": { org: "mcp.connect" },
  "POST /api/v1/bus/roles/cleared/:id": { org: "mcp.connect" },
  "DELETE /api/v1/bus/roles/cleared/:id": { org: "mcp.connect" },
  // #1567 project links; PUT and DELETE browser sessions only (handler).
  "GET /api/v1/bus/links": { org: "mcp.connect" },
  "PUT /api/v1/bus/links": { org: "mcp.connect" },
  "DELETE /api/v1/bus/links/:id": { org: "mcp.connect" },
  // #1346: role reach grants; writes also need a cookie session (the handler).
  "GET /api/v1/bus/reach": { org: "mcp.connect" },
  "PUT /api/v1/bus/reach": { org: "mcp.connect" },
  "DELETE /api/v1/bus/reach/:id": { org: "mcp.connect" },
  // #1372: the role proposal confirm page (bus/role-confirm.ts). The handler
  // takes only an interactive cookie session of the hub's own member (a
  // PAT, an OAuth grant or a machine token is refused) and a POST its form
  // token; the link's secret finds the proposal in that member's hub only.
  // #1426: the secret is in the URL fragment; the page loads without it and
  // its script posts the secret in a body.
  "GET /bus/roles/confirm": {
    public:
      "role proposal confirm page, no secret in the request; hops to sign-in, interactive session",
  },
  "GET /bus/roles/confirm/:token": {
    public:
      "notice for the old path-style link; reads nothing, changes nothing",
  },
  "POST /bus/roles/confirm/view": {
    public:
      "role proposal details; interactive session, page CSRF, the caller's own hub",
  },
  "POST /bus/roles/confirm": {
    public:
      "role proposal decision; interactive session, form CSRF, plan cap refuses (#1299), the caller's own hub, single use",
  },
  // #1567: `oa-bus link` records a proposal with a bus machine token (the
  // handler verifies it: a PAT, an OAuth token or a cookie is 401); the
  // member confirms on the one-time page below, the role confirm's rules.
  "POST /api/v1/bus/links/proposals": {
    signed:
      "bus machine token (oa_machine_), D1; records a proposal only; its member under a plan cap is refused (#1299)",
  },
  // #3998 Slice 3b: `oa-bus keys create --scope stream`. A bus machine token
  // may only open a pending request and poll it with its secret; it never
  // mints. A person approves on the page below (cookie session of the
  // machine's own user, form CSRF); 404 while the bus or the streams flag is off.
  "POST /api/v1/bus/stream-keys/requests": {
    signed:
      "bus machine token (oa_machine_), D1; records a pending request only, never mints; the streams flag, rate limited per user and machine",
  },
  "POST /api/v1/bus/stream-keys/requests/poll": {
    signed:
      "bus machine token (oa_machine_) and the request's polling secret, D1; returns the key once after a person approved",
  },
  "GET /bus/stream-keys/approve/:id": {
    public:
      "stream key approval page; hops to sign-in, interactive session of the machine's own user, the streams flag",
  },
  "POST /bus/stream-keys/approve/:id": {
    public:
      "stream key decision; interactive session of the machine's own user, form CSRF, the mint goes through the stream_keys service (cap, audit, epoch), single use",
  },
  // #1346: an agent's reach proposal, the link rules above: a bus machine
  // token records it, the member confirms on the one-time page below.
  "POST /api/v1/bus/reach/proposals": {
    signed:
      "bus machine token (oa_machine_), D1; records a proposal only; its member under a plan cap is refused (#1299)",
  },
  // #3593: `oa-bus doctor` reads the member's own hub link report.
  "GET /api/v1/bus/link-report": {
    signed:
      "bus machine token (oa_machine_), D1; reads the member's own hub link report",
  },
  "GET /bus/reach/confirm": {
    public:
      "reach confirm page, no secret in the request; hops to sign-in, interactive session",
  },
  "GET /bus/reach/confirm/:token": {
    public:
      "notice for the old path-style link; reads nothing, changes nothing",
  },
  "POST /bus/reach/confirm/view": {
    public:
      "reach proposal details; interactive session, page CSRF, the caller's own hub",
  },
  "POST /bus/reach/confirm": {
    public:
      "reach proposal decision; interactive session, form CSRF, plan cap refuses (#1299), the caller's own hub, single use",
  },
  "GET /bus/links/confirm": {
    public:
      "link confirm page, no secret in the request; hops to sign-in, interactive session",
  },
  "GET /bus/links/confirm/:token": {
    public:
      "notice for the old path-style link; reads nothing, changes nothing",
  },
  "POST /bus/links/confirm/view": {
    public:
      "link details; interactive session, page CSRF, the caller's own hub",
  },
  "POST /bus/links/confirm": {
    public:
      "link decision; interactive session, form CSRF, plan cap refuses (#1299), the caller's own hub, single use",
  },
  "GET /api/v1/oauth-clients": { user: "the caller's grants" },
  "PATCH /api/v1/oauth-clients": { user: "the caller's grants" },
  "PATCH /api/v1/oauth-clients/:grantId": { user: "the caller's grants" },
  "DELETE /api/v1/oauth-clients/:grantId": { user: "the caller's grants" },
  "GET /a/:id": { public: "SPA shell; OG metadata only for public artifacts" },
  "GET /a/:id/full": { public: "SPA shell" },
  "GET /a/:id/v/:v": { public: "SPA shell" },
  // #3997 Slice 2: flag-gated slugged artifact URLs; handler enforces view authz before 308 or shell.
  "GET /:atHandle{@[^/]+}/:slug": {
    public: "slugged artifact URL; flag-gated, handler enforces view authz",
  },
  "GET /api/v1/resolve-slug/:handle/:slug": {
    public: "slug resolver; flag-gated, handler enforces view authz",
  },
  "GET /*": { public: "SPA and assets" },
  "HEAD /*": { public: "SPA and assets" },
};

/**
 * Handlers that additionally require an interactive session for the entire
 * operation. A conditional check on one field or query parameter does not
 * make the route browser-only. Keep the existing Policy shape for readers
 * that compare the route gate's exact fields.
 */
export const INTERACTIVE_ROUTES: ReadonlySet<string> = /* @__PURE__ */ new Set([
  "GET /api/v1/assistant/thread",
  "DELETE /api/v1/assistant/thread",
  "POST /api/v1/assistant/thread/messages",
  "POST /api/v1/assistant/thread/stop",
  "POST /api/v1/assistant/thread/promote",
  "DELETE /api/v1/assistant/thread/draft",
  "POST /api/v1/assistant/thread/read",
  "POST /api/v1/assistant/thread/approvals",
  "POST /api/v1/assistant/thread/pictures",
  "PUT /api/v1/assistant/thread/pictures/:pictureId",
  "GET /api/v1/assistant/thread/pictures/:pictureId",
  "GET /api/v1/assistant/identity",
  "PATCH /api/v1/assistant/identity",
  "GET /api/v1/assistant/identity/handle",
  "PUT /api/v1/assistant/identity/avatar",
  "DELETE /api/v1/assistant/identity/avatar",
  "GET /api/v1/assistant/avatars/:userId",
  "GET /api/v1/assistant/model",
  "PATCH /api/v1/assistant/model",
  "GET /api/v1/ai/github-reads",
  "PATCH /api/v1/ai/github-reads",
  "GET /api/v1/ai/byok",
  "PUT /api/v1/ai/byok",
  "DELETE /api/v1/ai/byok",
  "POST /api/v1/ai/byok/challenge",
  "POST /api/v1/ai/byok/test",
  "GET /api/v1/ai/pdf/:id",
  "GET /api/v1/ai/connectors",
  "POST /api/v1/ai/connectors",
  "POST /api/v1/ai/connectors/test",
  "POST /api/v1/ai/connectors/oauth/start",
  "GET /api/v1/ai/connectors/oauth/callback",
  "PATCH /api/v1/ai/connectors/:id",
  "PUT /api/v1/ai/connectors/:id/assistants/:assistantKey",
  "POST /api/v1/ai/connectors/:id/refresh",
  "DELETE /api/v1/ai/connectors/:id",
  "GET /api/v1/ai/connectors/handoffs/:token",
  "POST /api/v1/ai/connectors/handoffs/:token/complete",
  "DELETE /api/v1/ai/connectors/handoffs/:token",
  "GET /api/v1/ai/connectors/local",
  "GET /api/v1/ai/connectors/local/:id/tools",
  "POST /api/v1/ai/connectors/local/:id/call",
  "GET /api/v1/memory/proposals",
  "PATCH /api/v1/memory/proposals/:id",
  "POST /api/v1/memory/proposals/review",
  "GET /api/v1/capture/email",
  "PUT /api/v1/capture/email",
  "POST /api/v1/capture/email/rotate",
  "POST /api/v1/capture/url",
  "POST /api/v1/capture/url/preview",
  "POST /api/v1/capture/meeting",
  "GET /api/v1/capture/chrome-extension",
  "PUT /api/v1/capture/chrome-extension",
  "DELETE /api/v1/me/sign-in-methods/:provider",
  "GET /api/v1/me/support-access",
  "POST /api/v1/me/support-access",
  "DELETE /api/v1/me/support-access",
  "POST /api/v1/xshare/home/confirm",
  "GET /api/v1/xshare/inbox",
  "GET /api/v1/xshare/network",
  "DELETE /api/v1/xshare/network/:id",
  "PUT /api/v1/xshare/inbox/:id/network",
  "POST /api/v1/xshare/inbox/:id/accept",
  "POST /api/v1/xshare/inbox/:id/block",
  "POST /api/v1/xshare/inbox/:id/hide",
  "POST /api/v1/xshare/inbox/:id/open",
  "POST /api/v1/me/inbox/filters",
  "PATCH /api/v1/me/inbox/filters/:id",
  "DELETE /api/v1/me/inbox/filters/:id",
  "POST /api/v1/me/inbox/bulk",
  "POST /api/v1/me/inbox/read",
  "POST /api/v1/me/inbox/read-all",
  "POST /api/v1/me/inbox/:id/later",
  "POST /api/v1/me/inbox/mutes",
  "DELETE /api/v1/me/inbox/mutes",
  "DELETE /api/v1/me/inbox/mutes/:kind/:id",
  "PUT /api/v1/me/notification-prefs",
  "POST /api/v1/me/push/test",
  "POST /api/v1/me/push/subscriptions",
  "PATCH /api/v1/me/push/subscriptions/:id",
  "DELETE /api/v1/me/push/subscriptions/:id",
  "POST /api/v1/members/:id/erase",
  "PUT /api/v1/folder-project-links",
  "DELETE /api/v1/folder-project-links",
  "POST /api/v1/folder-project-links/backfill",
  "POST /api/v1/directory/disconnect",
  "DELETE /api/v1/directory",
  "POST /api/v1/integrations/github/app/manifest",
  "GET /api/v1/integrations/github/app/callback",
  "POST /api/v1/integrations/github/app/verify",
  "DELETE /api/v1/integrations/github/app",
  "GET /api/v1/me/teammates",
  "POST /api/v1/me/onboarding/listens-asked",
  "POST /api/v1/desktop/handoff",
  `POST ${ARTS}/memory-always-on`,
  `POST ${ARTS}/pin`,
  `DELETE ${ARTS}/pin`,
  `GET ${ARTS}/agent-profile`,
  `POST ${ARTS}/agent-actions`,
  `GET ${ARTS}/agent-actions`,
  `GET ${ARTS}/agent-actions/:runId`,
  `POST ${ARTS}/agent-actions/:runId/cancel`,
  `POST ${ARTS}/inline-edit`,
  `POST ${ARTS}/inline-edit/source`,
  `GET ${ARTS}/inline-edit/ws`,
  `POST ${ARTS}/slides/edit`,
  `POST ${ARTS}/signatures/:requestId/sign`,
  `POST ${ARTS}/signatures/:requestId/decline`,
  `DELETE ${ARTS}/comments/:threadId/comments/:commentId/answer`,
  "GET /api/v1/streams",
  "GET /api/v1/passkeys",
  "POST /api/v1/passkeys/register/begin",
  "POST /api/v1/passkeys/register/challenge",
  "POST /api/v1/passkeys/register/finish",
  "POST /api/v1/passkeys/:id/challenge",
  "DELETE /api/v1/passkeys/:id",
  "POST /api/v1/passkeys/:id/cancel-removal",
  "GET /api/v1/passkeys/settings",
  "PATCH /api/v1/passkeys/settings",
  "POST /api/v1/passkeys/settings/challenge",
  "GET /api/v1/me/system-asks/:id",
  "POST /api/v1/me/system-asks/:id/answer",
  "POST /api/v1/me/system-asks/:id/challenge",
  "GET /api/v1/me/agent-asks/held",
  "POST /api/v1/me/agent-asks/held/:id/allow",
  "POST /api/v1/me/agent-asks/held/:id/allow/challenge",
  "POST /api/v1/me/agent-asks/held/:id/not-now",
  "PUT /api/v1/me/agent-requests",
  "GET /api/v1/me/agent-listens",
  "POST /api/v1/me/agent-listens",
  "GET /api/v1/me/agent-asks/history",
  "PATCH /api/v1/me/agent-listens/:id",
  "DELETE /api/v1/me/agent-listens/:id",
  "POST /api/v1/billing/checkout",
  "POST /api/v1/billing/portal",
  "POST /api/v1/billing/usage",
  "GET /api/v1/billing/ai-credits",
  "GET /api/v1/me/ai-credits",
  "GET /api/v1/billing/ai-credits/allocations",
  "POST /api/v1/billing/ai-credits/allocations",
  "POST /api/v1/billing/ai-credits/checkout",
  "POST /api/v1/billing/ai-credits/sync",
  "PATCH /api/v1/billing/ai-credits/auto-reload",
  "GET /api/v1/referrals",
  "POST /api/v1/referrals/invites",
  "POST /api/v1/referrals/revoke",
  "GET /api/v1/audit",
  "GET /api/v1/audit/export",
  "PUT /api/v1/sites/:host",
  "DELETE /api/v1/sites/:host",
  "PUT /api/v1/bus/run-version",
  "PUT /api/v1/bus/updates-paused",
  "POST /api/v1/bus/machines/:id/install-now",
  "GET /api/v1/bus/agent-profile",
  "POST /api/v1/bus/roles",
  "PUT /api/v1/bus/roles",
  "DELETE /api/v1/bus/roles/:id",
  "POST /api/v1/bus/roles/proposals/:id",
  "POST /api/v1/bus/roles/cleared/acknowledge",
  "POST /api/v1/bus/roles/cleared/:id",
  "DELETE /api/v1/bus/roles/cleared/:id",
  "PUT /api/v1/bus/links",
  "DELETE /api/v1/bus/links/:id",
  "PUT /api/v1/bus/reach",
  "DELETE /api/v1/bus/reach/:id",
  "POST /bus/stream-keys/approve/:id",
  "POST /bus/roles/confirm/view",
  "POST /bus/roles/confirm",
  "POST /bus/reach/confirm/view",
  "POST /bus/reach/confirm",
  "POST /bus/links/confirm/view",
  "POST /bus/links/confirm",
]);

/**
 * #3997 Slice 1: explicit allowlist of authenticated REST routes permitted for
 * a read-only PAT (`scope: "read"`). Fails closed: any route not listed here
 * (mutations, token/settings/admin/passkey/bus/github/share/storage routes,
 * and any newly added route) is refused with `403 insufficient_scope`.
 */
export const READONLY_TOKEN_ROUTES: ReadonlySet<string> = new Set([
  "GET /api/v1/me",
  "GET /api/v1/artifacts",
  `GET ${ARTS}`,
  `GET ${ARTS}/content-url`,
  `GET ${ARTS}/versions`,
  `GET ${ARTS}/versions/:v/files/*`,
  `GET ${ARTS}/versions/:v/archive`,
  `GET ${ARTS}/thumbnail`,
  `GET ${ARTS}/comments`,
  `GET ${ARTS}/pictures/:pictureId`,
  `GET ${ARTS}/ask-slots`,
  `GET ${ARTS}/data/:col`,
  `GET ${ARTS}/data-count/:col`,
  `GET ${ARTS}/data/:col/:doc`,
  `POST ${ARTS}/data/:col/query`,
  `GET ${ARTS}/events`,
  `GET ${ARTS}/data-subscribe`,
  "GET /api/v1/search",
  "GET /api/v1/search/owners",
  "GET /api/v1/spaces",
  `GET ${SPACES}`,
  "GET /api/v1/folders",
  `GET ${FOLDERS}`,
  `GET ${FOLDERS}/children`,
]);

/**
 * Hosted billing: the org-level team-feature writes. Under a plan lock
 * (billing/plan.ts) the gate refuses them, after the route's own rule, with
 * 403 plan_required (a free, solo instance) or plan_read_only (team
 * features read-only). Removals (DELETE, a suspension or demotion through
 * PATCH members) are never listed: removing people is how a team drops back
 * to free (under any lock PATCH members refuses only a promotion or a
 * reactivation: services/members.ts patchMember). The first invite on a
 * free instance whose trial never ran passes
 * and starts the trial. Artifact writes in shared spaces, moves and
 * transfers are refused per artifact (policy can). Sharing (share, unshare,
 * visibility) is free on every plan and is never listed or refused.
 */
export const TEAM_ROUTES: ReadonlySet<string> = new Set([
  "POST /api/v1/members",
  "POST /api/v1/members/:id/transfer",
  // Bringing a removed member back adds a person: a team feature (also
  // checked in restoreMember for callers outside the route). Lifting a
  // manual restriction widens access.
  "POST /api/v1/members/:id/restore",
  "DELETE /api/v1/members/:id/restricted",
  "POST /api/v1/spaces",
  `PATCH ${SPACES}`,
  `POST ${SPACES}/members/self`,
  `PUT ${SPACES}/members/:userId`,
  `PUT ${SPACES}/mappings/:groupId`,
  "PUT /api/v1/directory/org-mappings/:groupId",
  "GET /api/v1/directory/connect",
  "POST /api/v1/directory/confirm",
  // Sync now, a held group's confirm or snooze, a restricted group: directory
  // sync is a team feature (the cron feed is skipped too: cron.ts). Cancelling
  // a snooze is a removal, so it isn't listed.
  "POST /api/v1/directory/sync",
  "POST /api/v1/directory/held/:groupId/confirm",
  "POST /api/v1/directory/held/:groupId/snooze",
  "PUT /api/v1/directory/restricted-groups/:groupId",
]);

/** Content host routes: the handlers verify signed tokens or public visibility. */
export const CONTENT_POLICY: Readonly<Record<string, Policy>> = {
  "GET /robots.txt": { public: "robots" },
  "ALL /robots.txt": { public: "405" },
  "GET /_oa/*": { public: "render bundles" },
  "GET /*": {
    signed:
      "/c/ signed token, /xv1/ signed remote frame or /p/ public visibility",
  },
};

/**
 * Served by the OAuth provider before the app sees the request (index.ts
 * serveAppHost): listed for the record, public by protocol.
 */
export const OAUTH_PROVIDER_ROUTES: readonly string[] = [
  "POST /oauth/token",
  "POST /oauth/register",
  "GET /.well-known/oauth-authorization-server",
  "GET /.well-known/oauth-protected-resource",
  "GET /.well-known/oauth-protected-resource/memory/mcp",
  "POST /mcp",
  "POST /memory/mcp",
];

/** MCP tools: `artifact` policies check the tool's `id` input first. */
export const TOOL_POLICY: Readonly<Record<string, Policy>> = {
  design_create: { org: "artifact.create" },
  design_inspect: art("version.file"),
  design_apply: art("publish"),
  design_undo: art("publish"),
  publish_artifact: { org: "artifact.create" },
  create_upload: { user: "authorizes the target artifact itself" },
  // #4263: only the upload's creator (the service); 404 while artifacts.react_runtime is off.
  append_upload_chunk: {
    user: "the upload's creator only (the service)",
    runtimeFlag: REACT_RUNTIME_FLAG,
  },
  get_artifact: art("view"),
  // #4363: the service authorizes edit on parentId and read on artifactId
  // (share on an attachment-only one); off, a clean disabled error.
  attach_artifact: {
    user: "edit on parentId and read on artifactId (the service)",
  },
  detach_artifact: {
    user: "edit on parentId (the service)",
  },
  download_pdf: art("view"),
  request_signatures: art("publish", { runtimeFlag: "artifacts.esigning" }),
  signing_status: art("view", { runtimeFlag: "artifacts.esigning" }),
  withdraw_signature_request: art("publish", {
    runtimeFlag: "artifacts.esigning",
  }),
  list_artifacts: { user: "filtered by listFilterSql" },
  search_artifacts: { user: "filtered by listFilterSql" },
  // #1499: the services decide with the folder level (rule 9).
  create_folder: {
    user: "owner of My Artifacts, or Editor or Manager of the space (the service)",
  },
  get_folder: { user: "folder level, row-only callers included" },
  rename_folder: {
    user: "owner of My Artifacts, or Editor or Manager of the space (the service)",
  },
  trash_folder: {
    user: "owner of My Artifacts, or Manager of the space (the service)",
  },
  restore_folder: {
    user: "owner of My Artifacts, or Manager of the space (the service)",
  },
  move_artifact_folder: {
    user: "owner of My Artifacts, or Manager of the space (the service)",
  },
  move_artifacts_folder: {
    user: "owner of My Artifacts, or Manager of the space (the service)",
  },
  move_folder: {
    user: "owner of My Artifacts, or Manager of the space (the service)",
  },
  suggest_folder: {
    user: "smart non-sealed folder suggestions (the service)",
  },
  list_versions: art("versions"),
  restore_version: art("restore"),
  // #1100, #4142: offered only while docs are available; floor is view so
  // Commenters can submit suggest: true,
  // while editDoc enforces publish for direct edits.
  edit_doc: art("view"),
  share_artifact: art("share"),
  unshare_artifact: art("unshare"),
  set_visibility: art("visibility"),
  delete_artifact: art("delete"),
  undelete_artifact: art("undelete", { allowDeleted: true }),
  artifact_data_get: art("data.read"),
  artifact_data_list: art("data.read"),
  artifact_data_query: art("data.read"),
  artifact_data_set: art("data.write"),
  artifact_data_update: art("data.write"),
  artifact_data_delete: art("data.write"),
  list_user_decisions: {
    user: "filtered by user ID and current comment access",
  },
  list_comments: art("comments.read"),
  create_comment_picture: art("comments.write"),
  get_comment_picture: art("comments.read"),
  add_comment: art("comments.write"),
  resolve_comment: art("comments.write"),
  withdraw_ask: art("comments.write"),
  edit_comment: art("comments.write"),
  react_to_comment: art("comments.write"),
  place_ask: art("publish"),
  remove_ask_slot: art("publish"),
  list_spaces: { user: "the caller's own publishable spaces" },
  // #1372: proposes only (the caller's own hub); offered while the bus is on.
  bus_role_propose: { org: "mcp.connect" },
  // #2619 Step 2: shared read-only GitHub App tools (repo access checked per call).
  github_get_pr: { org: "github.read" },
  github_get_checks: { org: "github.read" },
  github_list_releases: { org: "github.read" },
  github_get_file: { org: "github.read" },
  github_get_diff: { org: "github.read" },
  // #1218 / #6135: unified Private Memory + workspace L2 memory tools on main /mcp.
  load_memory: {
    user: "caller's own sealed private memory notes (#6135)",
  },
  save_memory: {
    user: "caller's own sealed private memory notes (#6135)",
  },
  forget_memory: {
    user: "caller's own sealed private memory notes (#6135)",
  },
  stage_memory_proposals: {
    user: "caller's own private memory review queue (#5643, #6135)",
    runtimeFlag: CONTEXT_BOOTSTRAP_FLAG,
  },
  memory_search: {
    user: "caller's own sealed memory and readable L2 records (#1218)",
  },
  memory_read: {
    user: "caller's own sealed memory and readable L2 records (#1218)",
  },
  // #3998: live telemetry stream health for the caller's own named stream.
  stream_health: {
    user: "stream health for the caller's own named stream (#3998)",
  },
  // #5431: OA Instance Config MCP (gated behind mcp.instance_config; fail closed).
  inspect_instance_config: {
    user: "caller's own orgCan-scoped instance configuration (#5431)",
    runtimeFlag: MCP_INSTANCE_CONFIG_FLAG,
  },
  manage_connectors: {
    org: "mcp.connect",
    runtimeFlag: MCP_INSTANCE_CONFIG_FLAG,
  },
  propose_instance_change: {
    user: "caller's own prefs or passkey-confirmed SystemAsk for workspace config (#5431)",
    runtimeFlag: MCP_INSTANCE_CONFIG_FLAG,
  },
  // #5718 Knowledge Graph Slice 1 MCP tools (404 while knowledge.graph is off).
  get_backlinks: {
    user: "read on artifactId (the service, #5718)",
    runtimeFlag: KNOWLEDGE_GRAPH_FLAG,
  },
  list_entities: {
    user: "entities filtered strictly by readableSql and notSealedPageSql (#5718)",
    runtimeFlag: KNOWLEDGE_GRAPH_FLAG,
  },
  get_entity_timeline: {
    user: "entity timeline filtered strictly by readableSql and notSealedPageSql (#5718)",
    runtimeFlag: KNOWLEDGE_GRAPH_FLAG,
  },
  link_artifacts: {
    user: "edit on sourceArtifactId and read on targetArtifactId (the service, #5718)",
    runtimeFlag: KNOWLEDGE_GRAPH_FLAG,
  },
  tag_entity: {
    user: "edit on artifactId (the service, #5718)",
    runtimeFlag: KNOWLEDGE_GRAPH_FLAG,
  },
};
