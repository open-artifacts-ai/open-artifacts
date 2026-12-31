import type { SignInMethodProvider } from "./hosted/auth.js";
import type { IdentityProvider, NoticeId } from "./hosted/core.js";

const A = "/api/v1/artifacts";
// "." and ".." segments (even percent-encoded) are collapsed by URL parsers, so they cannot be
// represented safely; refuse them rather than emit a URL that resolves elsewhere.
const seg = (s: string): string => {
  if (s === "." || s === "..")
    throw new RangeError(`Unsafe path segment: ${JSON.stringify(s)}`);
  return encodeURIComponent(s);
};

export const R = {
  /** GET -> Me; PATCH MePatch (`{ displayName }`) -> Me. Any signed-in user, guests included. GET `?refreshPlan=1` (hosted billing managers in a browser session, else ignored): reads the plan from billing first, at most every 2 s. */
  me: "/api/v1/me",
  /** GET -> SignInMethods (#3087 slice 7): the caller's linked identities plus "email" when eligible. Any signed-in user, guests included. */
  meSignInMethods: "/api/v1/me/sign-in-methods",
  /** DELETE -> SignInMethodRemoved (`{ signedOut }`) (#3087 slice 7): removes one linked identity for the caller (409 conflict `{ reason: "last_method" }` if no other way in remains; 404 for unknown/unlinked provider or non-interactive token). Audited auth.method_removed. */
  meSignInMethod: (provider: SignInMethodProvider) =>
    `/api/v1/me/sign-in-methods/${seg(provider)}`,
  /** GET -> SupportAccessStatus; POST -> SupportAccessStatus (24h one-time grant); DELETE -> SupportAccessStatus (revoke unused grant or end live impersonation). Hosted only, gated on admin.support_access (cloud #1132). */
  meSupportAccess: "/api/v1/me/support-access",
  /** POST -> { ok: true }: ends an active read-only support impersonation session and clears its cookie (cloud #1132). */
  supportAccessExit: "/api/v1/support-access/exit",
  /** GET (?cursor) -> Inbox: needs-you, later and update items for the caller. */
  meHandle: "/api/v1/me/handle",
  meInbox: "/api/v1/me/inbox",
  /** Interactive sessions only. Pending system cards are listed in meInbox. */
  systemAsk: (id: string) => `/api/v1/me/system-asks/${seg(id)}`,
  systemAskAnswer: (id: string) => `/api/v1/me/system-asks/${seg(id)}/answer`,
  systemAskChallenge: (id: string) =>
    `/api/v1/me/system-asks/${seg(id)}/challenge`,
  /** GET (InboxSearchQuery) -> InboxSearchResponse (#4145): ACL-scoped GitHub-style inbox search. */
  inboxSearch: "/api/v1/inbox/search",
  /** GET (InboxFacetsQuery) -> InboxFacetsResponse (#4145): top 10 ACL-filtered inbox facet matches with live counts. */
  inboxFacets: "/api/v1/inbox/facets",
  /** GET -> InboxSavedFiltersResponse; POST InboxSavedFilterCreateBody -> 201 InboxSavedFilter (#4145 Slice 2). */
  inboxFilters: "/api/v1/me/inbox/filters",
  /** PATCH InboxSavedFilterPatchBody -> 200 InboxSavedFilter; DELETE -> 204 (#4145 Slice 2). */
  inboxFilter: (id: string) => `/api/v1/me/inbox/filters/${seg(id)}`,
  /** POST InboxBulkBody -> 200 InboxBulkResponse (#4145 Slice 2). */
  inboxBulk: "/api/v1/me/inbox/bulk",
  /** GET -> DecisionsList (#2456 Phase 2): the caller's decisions and open asks across pages. */
  meDecisions: "/api/v1/me/decisions",
  /** GET (?since) -> DesktopFeed (#4270): the caller's open asks and unread agent replies and mentions, for the desktop app's notifications and tray; `since` (the last answer's `cursor`) returns only newer items. Gated behind `desktop.app` (404 when off). */
  desktopEnrollMachine: "/api/v1/desktop/enroll-machine",
  desktopConnections: "/api/v1/desktop/connections",
  desktopFeed: "/api/v1/desktop/feed",
  /** POST -> DesktopHandoffResponse (#5851): mints a short-lived single-use handoff code for `open-artifacts://handoff`. Gated behind `desktop.app` and `onboarding.desktop_first` (404 when off). */
  desktopHandoff: "/api/v1/desktop/handoff",
  /** POST InboxReadBody (`{ ids }`, at most 200) -> 204. Marks those items read. */
  meInboxRead: "/api/v1/me/inbox/read",
  /** POST -> 204. Marks every update read. */
  meInboxReadAll: "/api/v1/me/inbox/read-all",
  /** POST InboxLaterBody (`{ until: "hour" | "morning" }`) -> 200 InboxItem (the deferred item). Sets or replaces a Needs-you wake time. */
  meInboxLater: (id: string) => `/api/v1/me/inbox/${seg(id)}/later`,
  /** GET -> InboxMutes; POST InboxMuteBody (`{ kind, id }`, or #2921's `{ kind: "agent", artifactId, threadId, agentKey }` and `{ kind: "agent", grantId }` for the caller's own agents and connections) -> 200 InboxMute (404 for what the caller can't see or doesn't own: a page they can't read, an agent on none of their items, another member's agent, a grant not theirs; 409 mutes_full past 200; a person in a browser, a token gets 404). A mute stops push only: a muted agent's or page's items (asks and updates) stay in the inbox list. */
  /** DELETE InboxMuteBody (#2921: a thread agent's `{ kind: "agent", artifactId, threadId, agentKey }`, resolved as POST does) -> 204: unmutes one without its id. */
  meInboxMutes: "/api/v1/me/inbox/mutes",
  /** DELETE -> 204. Unmutes one agent or page. */
  meInboxMute: (kind: "agent" | "page", id: string) =>
    `/api/v1/me/inbox/mutes/${seg(kind)}/${seg(id)}`,
  /** GET -> NotificationPrefs; PUT NotificationPrefs -> NotificationPrefs. */
  meNotificationPrefs: "/api/v1/me/notification-prefs",
  /** #5725 (404 while `capture.email` is off). GET -> EmailCaptureConfig (side-effect-free); PUT EmailCapturePutInput -> EmailCaptureConfig. Interactive browser member session only. */
  captureEmail: "/api/v1/capture/email",
  /** #5725 (404 while `capture.email` is off). POST -> EmailCaptureConfig: atomically rotates the personal capture token, immediately invalidating the previous address. Interactive browser member session only. */
  captureEmailRotate: "/api/v1/capture/email/rotate",
  /** #5722 (404 while `capture.url` is off). POST UrlCaptureInput -> UrlCaptureResult: fetches a public http/https URL safely, converts it to clean reader-mode Markdown with frontmatter (or stores a public PDF), and saves it privately. Interactive browser member session only. */
  captureUrl: "/api/v1/capture/url",
  /** #5722 (404 while `capture.url` is off). POST UrlCapturePreviewInput -> UrlCapturePreview: fetches lightweight metadata (title, site, author, kind) for the URL preview card without writing to DB or R2. Interactive browser member session only. */
  captureUrlPreview: "/api/v1/capture/url/preview",
  /** #5723 (404 while `capture.meetings` is off). POST MeetingCaptureInput -> 201 MeetingCaptureResult: deterministically parses a transcript into a private structured Meeting Markdown artifact with zero automatic LLM calls. Interactive browser member session only. */
  captureMeeting: "/api/v1/capture/meeting",
  /** #6011 (404 while `capture.chrome_extension` is off). GET -> ChromeExtensionStatus (side-effect-free); PUT ChromeExtensionStatusPutInput -> ChromeExtensionStatus (account-level "Don't show again" dismissal). Interactive browser member session only. */
  captureChromeExtension: "/api/v1/capture/chrome-extension",
  /** GET -> Teammates (#2577): the other team members, id, name and initials only (never an email). Members only; a guest gets 403. */
  meTeammates: "/api/v1/me/teammates",
  /** POST -> Onboarding (#2577): the caller was asked about "listens to" (once; idempotent). A person in a browser only. */
  meOnboardingListensAsked: "/api/v1/me/onboarding/listens-asked",
  /** GET -> PushKey (`{ publicKey }`); 404 push_unavailable when the server has no push key. */
  mePushKey: "/api/v1/me/push/key",
  /** POST -> PushTestResult (`{ sent, devices }`): one test notification to every enrolled device of the caller. A person in a browser only. */
  mePushTest: "/api/v1/me/push/test",
  /** GET -> PushSubscriptions; POST PushSubscribeBody -> 201 `{ id }`. */
  mePushSubscriptions: "/api/v1/me/push/subscriptions",
  /** PATCH PushSubscriptionPatchBody (`{ needsYou?, updates? }`) -> 200 { needsYou, updates }: this browser's switches. DELETE -> 204: removes it. The caller's own subscription only (404 otherwise); a person in a browser (a token gets 404). */
  mePushSubscription: (id: string) =>
    `/api/v1/me/push/subscriptions/${seg(id)}`,
  /** #4453 Slice 2 (404 while `mobile.apns_push` is off or APNs is not configured). GET -> ApnsDevices: the caller's own iPhones. POST ApnsRegisterBody -> 201 `{ id }`: registers one (upsert on the device token; the token moves from another member; 10 per member, the oldest dropped). A signed-in browser session or a full-access personal token; a read-only token is refused. */
  meApnsDevices: "/api/v1/me/push/apns",
  /** DELETE -> 204: removes the caller's own iPhone (404 otherwise). Same callers as R.meApnsDevices. */
  meApnsDevice: (id: string) => `/api/v1/me/push/apns/${seg(id)}`,
  /** GET (ListQuery) -> Page<ArtifactSummary>; POST PublishInput (JSON) -> PublishResult. Inline content (content, text files and base64 together) is limited to LIMITS.inlineBytes (128 KB): over it, or a body over twice that plus 64 KB, 413 too_large (INLINE_TOO_LARGE_MESSAGE); larger files go through R.uploads then files: { path: { uploadId } }. Publishing to an uploaded/reserved id with no existing artifact requires title; the server returns 400 without it. Create only: an existing artifact's id is 400 bad_request (details { path: "id", reason: "not_reserved" }); publish a new version with POST R.versions(id). (MCP publish_artifact with an id does publish a new version.) */
  artifacts: A,
  /** GET -> ArtifactSummary; PATCH ArtifactPatch -> ArtifactPatchResult; DELETE soft-delete -> 204 */
  artifact: (id: string) => `${A}/${seg(id)}`,
  /** GET -> ResolveSlugResult (#3997, #4296): `/@<handle>/<slug>` to its artifact, only with artifacts.slug_urls on and view access; every refusal is the same 404. */
  resolveSlug: (handle: string, slug: string) =>
    `/api/v1/resolve-slug/${seg(handle)}/${seg(slug)}`,
  /** POST CopyArtifactInput -> 201 ArtifactSummary (#3461). Any uncapped signed-in viewer+ can copy to a space they can publish to. */
  copyArtifact: (id: string) => `${A}/${seg(id)}/copy`,
  /** POST InlineEditInput -> 200/201 InlineEditResult (#4143). Surgical inline text editing (owner/editor only). */
  inlineEdit: (id: string) => `${A}/${seg(id)}/inline-edit`,
  /** POST InlineEditSourceInput -> 200/201 InlineEditSourceResult (#4143 Slice 4). Raw source editing for HTML/bundles, Markdown, and code (interactive owner/editor only). */
  inlineEditSource: (id: string) => `${A}/${seg(id)}/inline-edit/source`,
  /** GET Upgrade: websocket (#4143 Slice 3). Real-time multi-editor sync & live presence room (interactive owner/editor only). */
  inlineEditWs: (id: string) => `${A}/${seg(id)}/inline-edit/ws`,
  /** POST SlidesEditInput -> 200/201 SlidesEditResult (#4232). Manual editing for native Slides behind `slides.manual_edit` (interactive owner/editor only). */
  slidesEdit: (id: string) => `${A}/${seg(id)}/slides/edit`,
  /** POST LivePresentationAction -> 200 LivePresentationResponse (#5256). Real-time Live Presentation control (owner/editor only). */
  presentation: (id: string) => `${A}/${seg(id)}/presentation`,
  /** POST -> ArtifactSummary. The personal owner, or (shared space) an uncapped manager of that space by space role (an org admin only after self-adding as manager), within LIMITS.softDeleteDays. A shared space's trash restores only while the space is live and spaces are on. Anyone else, or otherwise, 404. */
  restoreDeleted: (id: string) => `${A}/${seg(id)}/undelete`,
  /** GET (?spaceId=&cursor=&limit=) -> Page of Folder: the top-level folders of My Artifacts (default) or a shared space; POST MakeFolderInput -> 201 Folder (#1499). No plan gate in My Artifacts; shared spaces keep the spaces feature. 404 for a folder or space the caller cannot open; 403 folder_add_owner_only / space_forbidden for someone who can open it but may not make. */
  folders: "/api/v1/folders",
  /**
   * #4591, behind `folders.project_links` (404 off; fail closed). Owner-scoped, cookie session only for writes.
   * GET -> { items: FolderProjectLink[] }; PUT FolderProjectLinkInput -> FolderProjectLink (link or relink a namespace; N namespaces may share one folder); DELETE ?namespace= -> 204 (unlink).
   */
  folderProjectLinks: "/api/v1/folder-project-links",
  /** POST FolderProjectBackfillInput -> { moved, remaining }: files only the owner's UNFILED pages from that namespace into its linked folder; never moves a filed page (#4591). */
  folderProjectBackfill: "/api/v1/folder-project-links/backfill",
  /** POST SuggestFolderInput -> SuggestFolderResult: smart non-sealed folder suggestions and contextual new-folder name (#1499 Slice 2A). */
  suggestFolder: "/api/v1/folders/suggest",
  /** POST UndoMergeFolderInput -> UndoMergeFolderResult: undo a recent folder merge using its bounded signed undoToken (#1499 Slice 2A). */
  undoMergeFolder: "/api/v1/folders/merge/undo",
  /** GET -> FolderDetail (the folder, the caller's level, the visible breadcrumb); PATCH RenameFolderInput -> Folder. 404 when the caller has no level on it. */
  folder: (id: string) => `/api/v1/folders/${seg(id)}`,
  /** GET (FolderChildrenQuery) -> FolderChildren: direct children, folders then pages. */
  folderChildren: (id: string) => `/api/v1/folders/${seg(id)}/children`,
  /** POST -> 200 { pages }: trashes the folder and everything live in it, in one batch. Manager of a shared space, or the owner of My Artifacts. */
  trashFolder: (id: string) => `/api/v1/folders/${seg(id)}/trash`,
  /** POST -> Folder: brings back what that trash took, together. 409 parent_in_trash / folder_name_taken. */
  restoreFolder: (id: string) => `/api/v1/folders/${seg(id)}/restore`,
  /** POST MoveFolderInput -> AccessChangePreview (without confirmToken) or Folder (with confirmToken, browser session only). Same-space folder move (#1499). */
  moveFolder: (id: string) => `/api/v1/folders/${seg(id)}/move`,
  /** POST MergeFolderInput -> AccessChangePreview (without confirmToken) or MergeFolderResult (with confirmToken, browser session only). Same-space normal-folder merge with bounded undo token (#1499 Slice 2A). */
  mergeFolder: (id: string) => `/api/v1/folders/${seg(id)}/merge`,
  /** GET -> Share[] (direct shares on the folder; ?inherited=1 -> InheritedShares); PUT FolderShareInput -> AccessChangePreview (widening without token) or Share (committed). (#1499) */
  folderShares: (id: string) => `/api/v1/folders/${seg(id)}/shares`,
  /** DELETE -> 204: removes a direct folder share row (narrowing; no token or size bound). (#1499) */
  folderShare: (id: string, email: string) =>
    `/api/v1/folders/${seg(id)}/shares/${seg(email)}`,
  /**
   * GET TrashQuery (?spaceId=&cursor=&limit=) -> Page<TrashItem>, newest
   * deletedAt first. The caller's personal trash plus, with spaces on, the
   * trash of every shared space where their space role is manager (uncapped;
   * no org-admin shortcut). spaceId narrows it: a shared space the caller doesn't manage,
   * or can't see, is 404; another person's personal space is 404. With
   * spaces off, any spaceId but the caller's own id is 400. Capped callers
   * get an empty page (they can't restore).
   */
  trash: "/api/v1/trash",
  /**
   * GET -> VersionInfo[]: newest first with version < `before` (all versions when omitted).
   * A page holds at most VERSIONS_PAGE_SIZE (20) and stops early once its manifests pass
   * ~1 MiB (always at least one), so pages may be shorter than 20: page on with
   * `before` = the last version; only an empty array means the end.
   * `wait` (ms, a safe integer >= 0, at most 16 digits; the server clamps it to LIMITS.indexWaitMaxMs):
   * on the first page (no `before`), while the newest version's search index
   * is still pending (`textIndexed` false), the request is held and answers the
   * moment that index job settles, or at the cap with the then-current list; it
   * never blocks anything else and changes nothing. Absent or 0: answers at
   * once. Same access as the plain read.
   * POST PublishInput (new version) -> PublishResult
   */
  versions: (id: string, before?: number, wait?: number) => {
    if (before !== undefined && !(Number.isInteger(before) && before >= 1))
      throw new RangeError(`before must be an integer >= 1: ${before}`);
    if (wait !== undefined && !(Number.isSafeInteger(wait) && wait >= 0))
      throw new RangeError(`wait must be an integer >= 0: ${wait}`);
    const q = [
      before === undefined ? "" : `before=${before}`,
      wait === undefined ? "" : `wait=${wait}`,
    ].filter(Boolean);
    return `${A}/${seg(id)}/versions${q.length === 0 ? "" : `?${q.join("&")}`}`;
  },
  /** GET raw file bytes (auth), for diff */
  versionFile: (id: string, v: number, path: string) =>
    `${A}/${seg(id)}/versions/${v}/files/${path.split("/").map(seg).join("/")}`,
  /** GET ZIP archive of every file in a version (#6162, gated on docs.unify_markdown). */
  versionArchive: (id: string, v: number) =>
    `${A}/${seg(id)}/versions/${v}/archive`,
  /** GET editor-only, versioned speaker notes. Never part of bundle files. */
  presenterNotes: (id: string, v: number) =>
    `${A}/${seg(id)}/versions/${v}/presenter-notes`,
  /** POST -> PublishResult */
  restoreVersion: (id: string, v: number) =>
    `${A}/${seg(id)}/versions/${v}/restore`,
  /**
   * POST DocSaveVersionBody -> DocVersionResult (#1100, #2496). "Save version"
   * on a doc: the room saves its current state as a named version ("Version
   * {n}" without a name). Needs edit access.
   */
  docSaveVersion: (id: string) => `${A}/${seg(id)}/doc/versions`,
  /**
   * POST -> DocVersionResult (#1100, #2140). Restore a doc version through its
   * room: unsaved edits are saved as an automatic version first, then version
   * `v` is applied as one edit everyone sees live, then saved as "Restored
   * v{v}". Needs edit access.
   */
  docRestore: (id: string, v: number) =>
    `${A}/${seg(id)}/doc/versions/${v}/restore`,
  /** PUT text/plain (PDF extraction) -> 204 */
  versionText: (id: string, v: number) => `${A}/${seg(id)}/versions/${v}/text`,
  /** GET -> image/webp; PUT image/webp -> 204 */
  thumbnail: (id: string) => `${A}/${seg(id)}/thumbnail`,
  /** GET -> ContentUrl */
  contentUrl: (id: string, v?: number) =>
    `${A}/${seg(id)}/content-url${v !== undefined ? `?v=${v}` : ""}`,
  /** POST PdfExportInput -> PdfExportResult (#3996): mint a short-lived capability-scoped PDF download URL. */
  artifactPdf: (id: string) => `${A}/${seg(id)}/pdf`,
  /** GET (?token=&v=&format=&landscape=) -> application/pdf (#3996): capability-scoped PDF download (503 `not_configured` when browser rendering is unconfigured). */
  artifactPdfDownload: (id: string) => `${A}/${seg(id)}/pdf/download`,
  /**
   * #3929 Library pins (404 while `library.pins` is off). POST -> ArtifactPin:
   * pins a page the caller can read for the caller only; idempotent (a page
   * already pinned answers its pin, never the cap). 404 for a page the caller
   * cannot read or one in the trash; 409 conflict `{ reason: "archived" }` for
   * an archived page; 409 pin_limit_reached past MAX_PINS_PER_FOLDER pins in
   * the page's folder (or the Library root). DELETE -> ArtifactPin `{ pinned:
   * false, pinnedAt: null }`: unpins, idempotent, even after access is gone.
   * Both need a person in a browser: 403 human_session_required for a PAT, an
   * OAuth grant or any Authorization header (agents never change pins).
   */
  artifactPin: (id: string) => `${A}/${seg(id)}/pin`,
  /**
   * #4363 attachments. GET ->
   * AttachmentList: the page's attachments, for anyone who can read the page
   * (an attachment the caller cannot open is a stub with no title or format).
   * POST AttachArtifactInput -> AttachmentItem (201 new, 200 already
   * attached: the label is updated): needs edit on the page and read on the
   * attached one; 400 `{ reason: "self_attach" }`; 403 sealed_folder for a
   * memory page; 404 for a page the caller cannot see or one in the trash.
   */
  artifactAttachments: (id: string) => `${A}/${seg(id)}/attachments`,
  /** #4363 DELETE -> 204: detaches (the link only; the attached page stays). Idempotent; needs edit on the page. */
  artifactAttachment: (id: string, attachedId: string) =>
    `${A}/${seg(id)}/attachments/${seg(attachedId)}`,
  /**
   * #4286: PUT { agentKey: string | null } -> 204: relink (or unlink) the
   * page's linked agent without publishing a new version. 404 while
   * `artifacts.relink_agent` is off. Owner or editor only (403); the agent
   * must belong to the caller's own hub (400).
   */
  artifactLinkedAgent: (id: string) => `${A}/${seg(id)}/linked-agent`,
  /** GET -> AskSlot[]; the asks this viewer may see in the page's slots (#2426 B, #2536). */
  askSlots: (id: string) => `${A}/${seg(id)}/ask-slots`,
  /** PUT PlaceAskBody / DELETE (#2536): place or remove an ask in a page's [data-oa-ask] slot. */
  askSlot: (id: string, key: string) => `${A}/${seg(id)}/ask-slots/${seg(key)}`,
  /** GET -> Share[]; PUT ShareInput -> Share */
  shares: (id: string) => `${A}/${seg(id)}/shares`,
  /** DELETE -> 204 */
  share: (id: string, email: string) => `${A}/${seg(id)}/shares/${seg(email)}`,
  /** POST UploadCreateInput -> UploadCreated */
  uploads: "/api/v1/uploads",
  /** PUT raw body (signed: ?sig=...&exp=...) -> 204 */
  upload: (uploadId: string) => `/api/v1/uploads/${seg(uploadId)}`,
  /**
   * GET ?q=&cursor=&limit= -> Page<SearchHit>
   *
   * Body text is indexed asynchronously after publish, restore and undelete
   * (C3), within ~10 s (LIMITS.indexDebounceMs; a burst of versions indexes
   * only the newest; longer while retrying). Until then a new or undeleted
   * artifact matches on title/description only. New versions can still match
   * the previous version's body until re-indexed. A version change involving
   * Slides clears the old body immediately. Title/description changes (PATCH)
   * apply immediately. Entry-based indexing reads the first 64 KiB
   * (LIMITS.indexTextBytes). Slides index the current version's slides.json.
   */
  search: "/api/v1/search",
  searchOwners: "/api/v1/search/owners",
  /** GET -> Member[]; POST MemberInvite -> Member. Uncapped org owner or admin only (anyone else 404); space managers use spaceCandidates. */
  members: "/api/v1/members",
  /** GET ?email= -> InviteReach (#2520): the ways in for one address, for the invite box. Owner or admin. */
  memberReach: "/api/v1/members/reach",
  /** PATCH MemberPatch -> Member; DELETE -> 204 */
  member: (id: string) => `/api/v1/members/${seg(id)}`,
  /** GET -> Passkey[] (#2263): the caller's passkeys, session only. */
  passkeys: "/api/v1/passkeys",
  /** POST -> { options, expiresAt }: assertion options for approving a new passkey with one the member already has (fresh re-auth too). 409 when no existing passkey needs to approve. Send the assertion to R.passkeyRegisterBegin. */
  passkeyRegisterChallenge: "/api/v1/passkeys/register/challenge",
  /** POST { assertion? } -> { options, expiresAt }: WebAuthn creation options. 403 passkey_required without `assertion` when the member has a usable passkey (past 24 h, not pending removal); R.passkeyRegisterFinish then needs no second assertion. Needs a fresh re-auth (401 reauth_required); session only. */
  passkeyRegisterBegin: "/api/v1/passkeys/register/begin",
  /** POST PasskeyRegisterBody { credential, label? } -> 201 Passkey. A passkey approves only 24 hours after it is added; the member gets an email. */
  passkeyRegisterFinish: "/api/v1/passkeys/register/finish",
  /** POST -> { options, expiresAt }: an assertion challenge bound to removing this passkey. */
  passkeyChallenge: (id: string) => `/api/v1/passkeys/${seg(id)}/challenge`,
  /** POST -> 204: cancels a pending removal (session only; 409 when none is pending). */
  passkeyCancelRemoval: (id: string) =>
    `/api/v1/passkeys/${seg(id)}/cancel-removal`,
  /** DELETE { assertion? } -> 204 (removed now: an assertion for R.passkeyChallenge) or 202 { removesAt } (a fresh re-auth alone only schedules it 24 h out; the passkey counts until then, the member is emailed and can cancel). Own passkeys only (else 404). */
  passkey: (id: string) => `/api/v1/passkeys/${seg(id)}`,
  /** GET -> PasskeySettings; PATCH PasskeySettingsPatch -> PasskeySettings. Turning a switch off needs `assertion` for R.passkeySettingsChallenge of the same body (400 passkey_failed, 403 passkey_required); turning one on needs nothing; `command` can not be turned off (400). */
  passkeySettings: "/api/v1/passkeys/settings",
  /** POST PasskeySettingsPatch -> { options, expiresAt }: a challenge bound to exactly that settings change. */
  passkeySettingsChallenge: "/api/v1/passkeys/settings/challenge",
  /** #2577: GET -> HeldList: the requests to the caller's agents that wait for them, with the current words. Browser session only. */
  agentAskHeld: "/api/v1/me/agent-asks/held",
  /** POST AllowBody -> AllowResult: passes exactly the listed held comments (at the words shown) to the caller's agents; "page" and "all" also add a "listens to" entry ("all" needs a passkey). 409 `changed` is never sent: edited comments stay held and count in `changed`. */
  agentAskHeldAllow: (id: string) =>
    `/api/v1/me/agent-asks/held/${seg(id)}/allow`,
  /** POST AllowChallengeBody -> PasskeyChallenge: the passkey prompt for an "all pages" entry ending at `until`. */
  agentAskHeldAllowChallenge: (id: string) =>
    `/api/v1/me/agent-asks/held/${seg(id)}/allow/challenge`,
  /** POST -> 204: quiet this sender's requests for a day; they stay held, and the asker sees nothing different. */
  agentAskHeldNotNow: (id: string) =>
    `/api/v1/me/agent-asks/held/${seg(id)}/not-now`,
  /** #2577 S2: GET -> AgentRequestsSwitch; PUT AgentRequestsSwitch -> AgentRequestsSwitch. Off: the caller's agents hear nobody outside (nothing is held; a mention or ask of them is refused at post with "Only answers <name>"). Reading is any signed-in person's; saving is a browser session only. Default on. */
  agentRequests: "/api/v1/me/agent-requests",
  /** #2577 S2: GET -> ListensList: the caller's live "listens to" entries (people whose requests their agents take without holding). Browser session only. */
  agentListens: "/api/v1/me/agent-listens",
  /** #2577: POST ListenAddBody -> ListenAddResult on R.agentListens: adds teammates to the list directly ({ memberId } or { memberIds }, at most 50, all-or-nothing). A live entry is extended, not duplicated. Browser session only, no passkey. 400 for an outsider, a non-member, yourself, a page open to guests or the link, a space you are not in. */
  /** #2577: GET -> AskHistory: "Who asked what", the last 30 days, newest first, for the caller as receiver. No words. Browser session only. */
  agentAskHistory: "/api/v1/me/agent-asks/history",
  /** PATCH ListenShortenBody { until } -> ListenEntry: ends the entry sooner (never later: a longer one is a new allow). DELETE -> 204: removes it. Both affect future requests only; what was delivered or is held stays. Own entries only (else 404); browser session only. */
  agentListen: (id: string) => `/api/v1/me/agent-listens/${seg(id)}`,
  /** GET -> Token[]; POST TokenCreateInput -> TokenCreated */
  tokens: "/api/v1/tokens",
  /** PATCH TokenPatch -> Token; DELETE -> 204. Own tokens only (else 404). */
  token: (id: string) => `/api/v1/tokens/${seg(id)}`,
  /** GET -> OAuthClient[] */
  oauthClients: "/api/v1/oauth-clients",
  /** PATCH OAuthClientPatch -> OAuthClient; DELETE -> 204. Own grants only (else 404). */
  oauthClient: (grantId: string) => `/api/v1/oauth-clients/${seg(grantId)}`,
  /**
   * GET -> BusMachines: the caller's own bus machines (#1291). Never a token.
   * Send BUS_MACHINES_PAUSED_HEADER: 1 (#2552) to also receive `updatesPaused`;
   * without it the answer is exactly `{ machines }`.
   */
  /**
   * GET -> Site[] (#3313): the hostnames this install serves as sites, their
   * artifact and mode. PUT SitePutSchema on R.site(host) -> Site; DELETE -> 204.
   * Org owner/admin only (an org policy, `sites.manage`); a write needs an
   * interactive cookie session, never a PAT. Audited site.upsert / site.delete.
   */
  sites: "/api/v1/sites",
  /** PUT SitePutSchema { artifactId, mode } -> Site; DELETE -> 204, idempotent. */
  site: (host: string) => `/api/v1/sites/${seg(host)}`,
  busMachines: "/api/v1/bus/machines",
  busPing: "/api/v1/bus/ping",
  /**
   * PUT { version: "x.y.z" | null } -> 204 (#2552): the version the instance
   * tells its machines to run; null names none (the default). Owner only, in
   * an interactive cookie session (a PAT, OAuth grant or machine token gets
   * 404); audited bus.run_version.set (with `stepBack`). Only a strict x.y.z
   * is accepted. 409 conflict with details `{ reason }`: `older_version` (lower
   * than the one named, without `stepBack: true`) or `ahead_of_server` (newer
   * than this server).
   */
  busRunVersion: "/api/v1/bus/run-version",
  /**
   * PUT { paused: boolean } -> 204 (#2552): pause (or resume) every
   * instance-driven machine update, the named version and the default alike.
   * Owner only, in an interactive cookie session (a PAT, OAuth grant or
   * machine token gets 404); audited bus.updates_paused.set. A person's own
   * `oa-bus update` is not affected.
   */
  busUpdatesPaused: "/api/v1/bus/updates-paused",
  /**
   * POST -> 204 (#2552): "Install now" for one of the caller's own machines.
   * No body: it names no version. The machine installs only the version it
   * already staged and the instance names. An interactive cookie session of
   * the machine's own member (else 404); 409 `machine_offline` when no socket
   * took it; audited bus.install_now.
   */
  busMachineInstallNow: (id: string) =>
    `/api/v1/bus/machines/${seg(id)}/install-now`,
  /** DELETE -> 204: revoke one of the caller's machines (idempotent; another member's or unknown: 404). */
  busMachine: (id: string) => `/api/v1/bus/machines/${seg(id)}`,
  /** GET -> BusAgents: the caller's open bus agents (canConnect; else 404). Empty when the bus is off. */
  busAgentProfile: "/api/v1/bus/agent-profile",
  busAgents: "/api/v1/bus/agents",
  /**
   * GET -> BusRoles: the caller's role addresses (#1296), with `live` false
   * when the bus could not be asked. POST AwayRoleAction -> 204: move an away-held
   * name to a live session or free it. A changed holder or destination returns 409.
   * PUT BusRolePut -> `{ role: BusRole }`:
   * sets, re-points or (agentId null) vacates the role (namespace, name),
   * creating it if needed; 400 bad_request (invalid body, name or
   * namespace), 409 conflict with details `{ reason }`: `name_taken` (a live
   * agent or a reserved former name there), `agent_not_open` (no open agent
   * with that id visible in the namespace), `role_limit` (BUS_ROLE_MAX), or
   * `no_bus` (no machine has connected yet). mcp.connect; PUT takes an
   * interactive cookie session (a PAT or OAuth grant gets 404), so no AI
   * agent can set or claim a role. An agent can only propose a change (MCP
   * bus_role_propose, #1372), which the member confirms on its link; GET's
   * `proposals` lists the newest (BusRoleProposal, no link).
   */
  busRoles: "/api/v1/bus/roles",
  /** DELETE -> 204: removes the caller's role (idempotent: unknown is 204 too). Same rules as PUT R.busRoles. */
  busRole: (id: string) => `/api/v1/bus/roles/${seg(id)}`,
  /**
   * POST BusRoleProposalDecide { decision: "confirm" | "reject" } ->
   * BusRoleProposalDecided (#3132): the member answers the handover card for
   * role proposal `id` (For you, Agents > Roles). Confirm moves the role (the
   * hub checks again that it is still as proposed); reject refuses it. 404
   * unknown proposal; 409 conflict with details `{ reason }` when it can't
   * apply: `used` (decided already), `expired` (a day after it was made),
   * `changed` (the role moved since), or a PUT R.busRoles refusal. Takes an
   * interactive cookie session only (a PAT, OAuth grant or machine token gets
   * 404), so no AI agent can answer for the member.
   */
  busRoleProposal: (id: string) => `/api/v1/bus/roles/proposals/${seg(id)}`,
  /** GET -> BusRolesCleared: the roles the #3933 migration cleared from session names. */
  busRolesCleared: "/api/v1/bus/roles/cleared",
  /** POST BusRolesClearedAcknowledge -> 204: dismiss or restore the cleared-roles notice. */
  busRolesClearedAcknowledge: "/api/v1/bus/roles/cleared/acknowledge",
  /** POST -> BusClearedRole: restore one cleared role. DELETE -> 204: dismiss it. */
  busRoleCleared: (id: string) => `/api/v1/bus/roles/cleared/${seg(id)}`,
  /**
   * GET -> BusLinks: the member's links between namespaces (#1567). PUT
   * BusLinkPut -> { link: BusLink }: links two namespaces (idempotent: an
   * existing link is returned); 400 bad_request (invalid or equal
   * namespaces), 409 conflict with details `{ reason }`: `link_limit`
   * (BUS_LINK_MAX) or `no_bus` (no machine has connected yet). mcp.connect;
   * PUT and DELETE take an interactive cookie session (a PAT, OAuth grant or
   * machine token gets 404), so no AI agent can link namespaces.
   */
  busLinks: "/api/v1/bus/links",
  /**
   * POST BusLinkPropose -> BusLinkProposed (#1567): the CLI's `oa-bus link`.
   * Authenticated by a bus machine token only (never a session, PAT or OAuth
   * grant). It records a proposal and links nothing: the member confirms on
   * the returned one-time URL, in a browser. 409 { reason: rate_limited |
   * proposal_limit | no_bus }.
   */
  busLinkProposals: "/api/v1/bus/links/proposals",
  /** DELETE -> 204: removes the caller's link (idempotent: unknown is 204 too). Same rules as PUT R.busLinks. */
  busLink: (id: string) => `/api/v1/bus/links/${seg(id)}`,
  /**
   * GET -> BusReachList: the member's role reach grants (#1346), with `live`
   * false when the bus could not be asked. PUT BusReachPut -> `{ reach:
   * BusReach }`: lets the role (namespace, name) reach one more namespace
   * (idempotent: an existing grant is returned); 400 bad_request (invalid
   * body, role name, or a target that is not canonical or is the role's own
   * namespace), 409 conflict with details `{ reason }`: `role_unknown` (the
   * role must exist first), `reach_limit` (BUS_REACH_MAX or
   * BUS_REACH_PER_ROLE), or `no_bus` (no machine has connected yet); 403
   * plan_read_only under a plan cap (new configuration, #1299). mcp.connect;
   * PUT and DELETE take an interactive cookie session (a PAT, OAuth grant or
   * machine token gets 404), so no AI agent grants reach: the member does,
   * in a browser. GET and DELETE stay open under a plan cap.
   */
  busReach: "/api/v1/bus/reach",
  /** DELETE -> 204: removes one reach grant (idempotent: unknown is 204 too). Same rules as PUT R.busReach, but open under a plan cap. */
  busReachGrant: (id: string) => `/api/v1/bus/reach/${seg(id)}`,
  /** POST (a bus machine token only) -> { confirmUrl, expiresAt }: an agent asks that its role reach namespaces (#1346). Grants nothing until the member confirms the URL in a browser. 409 details.reason: no_role, ambiguous, rate_limited, proposal_limit, no_bus. */
  busReachProposals: "/api/v1/bus/reach/proposals",
  /** GET (a bus machine token only) -> { creds: { cred, first_linked_at, last_linked_at, last_ref }[], misses: { at, cred, why }[] }: the member's hub link report (#3593), for `oa-bus doctor`. 404 while the bus is off. */
  busLinkReport: "/api/v1/bus/link-report",
  /** POST StreamKeyRequestInput (a bus machine token only) -> StreamKeyRequestCreated (#3998 Slice 3b): opens a pending, single-use request, about 10 minutes, for a write-only stream key. It mints nothing: a person approves it at `approveUrl` in a browser. 404 while the bus or `artifacts.streams` is off; 429 rate_limited / pending_limit. */
  busStreamKeyRequests: "/api/v1/bus/stream-keys/requests",
  /** POST StreamKeyPollInput (a bus machine token and the request's polling secret) -> StreamKeyPollResult: the key is returned once, on the first poll after approval. */
  busStreamKeyPoll: "/api/v1/bus/stream-keys/requests/poll",
  /** GET -> Settings; PATCH SettingsPatch -> Settings (hosted: spaceManagerMappings, settings.manage, audited settings.space_manager_mappings) */
  settings: "/api/v1/settings",
  /** GET -> LoginSettings (owner or admin); PUT LoginProviderPut { provider, enabled } updates one link-only provider and returns LoginSettings. PUT LoginSettingsPut -> LoginSettings with applying: true (owner only, needs a fresh login; 403 domain_unproven, 409 apply_pending when nothing can apply it or an earlier change is still applying; hosted with the platform gate: the platform applies it and redeploys in about a minute; 403 forbidden { reason: plan_required | google_required | email_codes_on | install_not_serving }, 400 bad_request { reason }, 429 rate_limited, 503 login_unavailable: the change may still take effect, check back before trying again; only a request that never left says nothing changed). #2520 */
  loginSettings: "/api/v1/settings/login",
  /** POST -> 204: marks the first-invite question answered for the caller. #2520 */
  loginFirstInviteSeen: "/api/v1/settings/login/first-invite-seen",
  /** PUT LoginSeatLimitPut -> LoginSettings: the domain join's seat limit (owner only; audited settings.change). #2580 */
  loginSeatLimit: "/api/v1/settings/login/seat-limit",
  /** #4308: GET -> EarlyAccessView; PATCH EarlyAccessPatch -> EarlyAccessView. Owner/Admin (403 admins_only otherwise); Audited settings.early_access_updated; #4336 `memoryAlwaysOnLimit` audited settings.memory_always_on_limit_updated. */
  settingsEarlyAccess: "/api/v1/settings/early-access",
  /**
   * GET -> Usage: today's (UTC) free-plan counts. Also `cpu_limit_hits`
   * (invocations ending exceededCpu or exceededResources; limit 0) and
   * `cpu_p99_ms` (p99 CPU time in ms; limit 10 on Free, 0 when not applicable),
   * both for this Worker's script, and `kv_writes` (OAUTH_KV write operations;
   * limit 1000). Each is omitted when unavailable.
   */
  usage: "/api/v1/usage",
  /** Hosted billing. POST BillingCheckoutInput -> BillingUrl (the Stripe Checkout page). Org owner or admin in an interactive cookie session only (a PAT, OAuth grant or MCP agent is 404; else 404); 404 off hosted; 503 billing_unavailable; 409 subscription_exists when billing already holds a live subscription; 409 quote_mismatch when the offer quote expired or changed. */
  billingCheckout: "/api/v1/billing/checkout",
  /** POST, no body (an older client's {} is read and ignored) -> BillingUrl (the Stripe Customer Portal). Same rules as billingCheckout. */
  billingPortal: "/api/v1/billing/portal",
  /** POST {} -> BillingUsage: this month's creator count, sent to billing now. Same rules as billingCheckout. */
  billingUsage: "/api/v1/billing/usage",
  /** Hosted Built-in Agents AI credits (#5212). GET -> AiCreditsView. Gated behind `agents.hosted_ai` (404 when off or off hosted). */
  billingAiCredits: "/api/v1/billing/ai-credits",
  billingAiAllocations: "/api/v1/billing/ai-credits/allocations",
  myAiCredits: "/api/v1/me/ai-credits",
  /** POST AiCreditsCheckoutInput -> AiCreditsCheckoutResponse (prepaid $10 / $24 credit pack via BillingGate). Gated behind `agents.hosted_ai`. */
  billingAiCreditsCheckout: "/api/v1/billing/ai-credits/checkout",
  /** POST {} -> AiCreditsSyncResponse (idempotently ingests confirmed top-up grants from BillingGate GET /ai/topups). Gated behind `agents.hosted_ai`. */
  billingAiCreditsSync: "/api/v1/billing/ai-credits/sync",
  /** PATCH AiCreditsAutoReloadPatch -> AiCreditsAutoReloadView (auto-reload toggle, threshold, pack, mandatory monthly cap synced via BillingGate). Gated behind `agents.hosted_ai`. */
  billingAiCreditsAutoReload: "/api/v1/billing/ai-credits/auto-reload",
  /** cloud#862: GET -> ReferralsView. Hosted, the instance owner in an interactive cookie session, `billing.referral_invites` on; else 404. 503 referrals_unavailable when the platform can't answer. */
  referrals: "/api/v1/referrals",
  /** POST ReferralCreateInput -> ReferralsView (201): a new invite (emailed when `email` is set). 409 invites_used, 400 self_invite / bad_request, 409 already_invited. Same rules as referrals. */
  referralInvites: "/api/v1/referrals/invites",
  /** POST ReferralRevokeInput -> ReferralsView: takes back an unused invite. 404, 409 invite_not_pending. Same rules as referrals. */
  referralRevoke: "/api/v1/referrals/revoke",
  /** GET -> Page<DataDoc> */
  dataCollection: (id: string, col: string) =>
    `${A}/${seg(id)}/data/${seg(col)}`,
  /**
   * GET -> DataCount { count }: docs in the collection. Same access, "db"
   * capability and anonymous-read rules as dataCollection. A sibling of
   * /data (like data-subscribe) because any [A-Za-z0-9_-] segment under
   * /data/:col is a doc id.
   */
  dataCount: (id: string, col: string) =>
    `${A}/${seg(id)}/data-count/${seg(col)}`,
  /** POST DataQuery -> Page<DataDoc> */
  dataQuery: (id: string, col: string) =>
    `${A}/${seg(id)}/data/${seg(col)}/query`,
  /** GET -> DataDoc; PUT DataSetBody (raw JSON doc) -> DataDoc; PATCH DataPatchBody (merge) -> DataDoc; DELETE -> 204. A doc (after a merge too) is ≤ dataDocLimit(plan): 256 KB on Workers Free, 1 MB on Paid (env PLAN), counting the body's bytes as sent (whitespace included; a merge counts the merged doc serialized). Over it, 413 too_large with dataDocTooLargeMessage(plan), from Content-Length before the body is read when declared. */
  dataDoc: (id: string, col: string, doc: string) =>
    `${A}/${seg(id)}/data/${seg(col)}/${seg(doc)}`,
  /**
   * PUT DataResetBody -> DataResetResult. Owner only (404 otherwise, as for
   * other owner routes; 403 capability_denied without "db"). Atomically
   * replaces ALL of the artifact's data docs with the snapshot (collections
   * absent from it are emptied; per-viewer storage is untouched), in one DO
   * transaction: on any error the old data stays. Every doc gets updatedBy the
   * caller and one updatedAt. Live subscribers are then reconnected, so each
   * viewer gets db.resync and refetches. Body ≤ dataResetLimit(plan) (1 MB Free,
   * 8 MB Paid; 413 too_large, from Content-Length before the body is read);
   * ≤ LIMITS.dataResetCollections collections and dataResetDocLimit(plan)
   * docs (500 Free, 5000 Paid; 400); each doc ≤ dataDocLimit(plan) serialized (413). Idempotent.
   */
  dataReset: (id: string) => `${A}/${seg(id)}/data`,
  /**
   * GET Upgrade: websocket; frames are ArtifactEvent (hello, version, gone).
   * Live version updates for any artifact (no capability needed). Access as
   * for reading the artifact (404 otherwise), checked on every connect; a
   * browser Origin other than the app's is refused (403 csrf); `?embed=1`
   * (or X-OA-Embed: 1) connects anonymously. `gone` is followed by close 4403.
   */
  events: (id: string) => `${A}/${seg(id)}/events`,
  /** GET by viewer key or comment reference. Interactive members only. */
  agentProfile: (id: string) => `${A}/${seg(id)}/agent-profile`,
  /** GET AgentActionsSchema, POST AgentActionPost -> AgentRun. Interactive shell only. */
  agentActions: (id: string) => `${A}/${seg(id)}/agent-actions`,
  agentAction: (id: string, runId: string) =>
    `${A}/${seg(id)}/agent-actions/${seg(runId)}`,
  agentActionCancel: (id: string, runId: string) =>
    `${A}/${seg(id)}/agent-actions/${seg(runId)}/cancel`,
  /**
   * GET Upgrade: websocket (#1100). The collaborative doc's room: y-protocols
   * sync and awareness binary frames, plus JSON text frames (hello first). Doc
   * artifacts only (400 otherwise); 404 for no access; 403 csrf for a foreign
   * browser Origin; 503 docs_unavailable while docs are off. Everyone who can
   * read connects: owners and editors get role "edit" in the hello frame
   * (until 25 edit sockets, then "read" with reason "room_full"), others
   * "read". Closes: 4401 auth_expired (TTL; reconnect), 4403 access_removed,
   * 4404 not_found (deleted).
   */
  doc: (id: string) => `${A}/${seg(id)}/doc`,
  /**
   * GET ?sv=<base64url Yjs state vector> (#4270) -> 200
   * application/octet-stream: the doc's live state as one Yjs update, edits
   * not yet saved as a version included. For a client that keeps its own Yjs
   * replica (the desktop app's folder sync) and reads without holding
   * R.doc's socket; writes still go through that socket. Without `sv` the
   * whole state; with it only the structs the caller lacks, plus the delete
   * set (no state vector covers deletions, so the body is never empty: apply
   * it and compare). `sv` holds at most DOC_STATE_SV_MAX_BYTES; over that,
   * leave it out. Headers: DOC_STATE_HEADERS. Any signed-in reader of the doc
   * (401 anonymous, 404 no access); 400 for a non-doc (details.reason
   * not_a_doc) or a bad `sv` (bad_state_vector, state_vector_too_large); 429
   * rate_limited with Retry-After past six reads a minute per person and doc.
   * 404 for everyone while the desktop.local_sync flag is off.
   */
  docState: (id: string) => `${A}/${seg(id)}/doc/state`,
  /** POST EditDocBody { ops, expectedVersion? } -> EditDocResult (#1100): the REST twin of the edit_doc tool. Needs edit access (as publish: the plan lock and token caps apply). 400 for a non-doc or any doc-ops refusal (details.reason: quote_not_found, quote_ambiguous, too_many_ops, invalid_op, ...) with nothing applied; 413 too_large (details.reason doc_too_large) past the 2 MB cap; 409 version_conflict for a stale expectedVersion. */
  docOps: (id: string) => `${A}/${seg(id)}/doc/ops`,
  /** GET ?status=open|resolved|all (default all) -> CommentList; POST NewThreadBody -> 201 CommentThread (#682). */
  comments: (id: string) => `${A}/${seg(id)}/comments`,
  /** POST CommentPictureReserve -> 201 CommentPictureReserved (#2508): reserves one comment picture. Comment rights on the page, signed in, never a guest (403). */
  commentPictures: (id: string) => `${A}/${seg(id)}/pictures`,
  /** GET -> the picture's bytes (access as reading the page's comments, on every request; 404 for an unknown or foreign one). PUT raw bytes (signed: ?exp=&sig=, from CommentPictureReserved.url) -> 200 CommentPicture. */
  commentPicture: (id: string, pictureId: string) =>
    `${A}/${seg(id)}/pictures/${seg(pictureId)}`,
  /** PATCH { status } -> CommentThread. */
  commentThread: (id: string, thread: string) =>
    `${A}/${seg(id)}/comments/${seg(thread)}`,
  /** DELETE -> 204: stop replies in the thread reaching this agent; PUT -> 204: undo (#2035). The agent's person or the artifact's owner (403). */
  commentThreadAgent: (id: string, thread: string, key: string) =>
    `${A}/${seg(id)}/comments/${seg(thread)}/agents/${seg(key)}`,
  /** POST ReplyBody -> 201 Comment (does not reopen). */
  commentReplies: (id: string, thread: string) =>
    `${A}/${seg(id)}/comments/${seg(thread)}/replies`,
  /** PATCH { body } -> Comment; DELETE -> 204. Authors keep replies, moderators may remove another author's thread. */
  comment: (id: string, thread: string, comment: string) =>
    `${A}/${seg(id)}/comments/${seg(thread)}/comments/${seg(comment)}`,
  /** POST AnswerBody { optionId } or { ownWords: { text } } (#2895: 1 to 1,000 characters after trimming; both -> 400 bad_request with details { path: "ownWords.text", reason: "empty" | "too_long" }; stored as answer.ownWords with no optionId, never a yes), assertion? -> Comment (#1535). A `confirm: "passkey"` ask needs the assertion (#2263): 400 passkey_failed, 410 challenge_expired, 403 passkey_required. Addressees only (403 forbidden); 409 conflict once the ask is closed (thread resolved); the answer may change before that; 400 bad_request for an unknown optionId. */
  commentAnswer: (id: string, thread: string, comment: string) =>
    `${A}/${seg(id)}/comments/${seg(thread)}/comments/${seg(comment)}/answer`,
  /**
   * POST { optionId } -> 200 { options, expiresAt } (#2263): a WebAuthn
   * PublicKeyCredentialRequestOptions JSON for the pick, valid 2 minutes, single use,
   * bound to (artifact, comment, option, you). 409 no_passkey, 409
   * passkey_cooling (every passkey is under 24 hours old), 409 already_answered,
   * 429 (a small budget). A new challenge voids your previous one for the ask.
   * Then POST R.commentAnswer { optionId, assertion }.
   */
  commentAnswerChallenge: (id: string, thread: string, comment: string) =>
    `${A}/${seg(id)}/comments/${seg(thread)}/comments/${seg(comment)}/answer/challenge`,
  /** POST TakeBackBody, PassAskBody, or { reaskTo: editorId } on a split sign-off -> Comment. The current decider can pass an open work ask to an eligible editor. expectedMoves is the length of the card's handoffs array (zero when absent). */
  commentAskDecider: (id: string, thread: string, comment: string) =>
    `${A}/${seg(id)}/comments/${seg(thread)}/comments/${seg(comment)}/ask/decider`,
  /** POST WithdrawBody { replacedBy? } -> Comment (#2511). The ask's own asker (the asking agent, or the person it acts for) while it has no decision; 409 already_answered once decided; 409 already_replaced when another card replaced it. Idempotent; a retry with replacedBy finishes a cross-page replace. */
  commentWithdraw: (id: string, thread: string, comment: string) =>
    `${A}/${seg(id)}/comments/${seg(thread)}/comments/${seg(comment)}/withdraw`,
  /** POST ToggleReactionBody { emoji } -> Comment (#3999). Toggles the caller's reaction on a comment. */
  commentReactions: (id: string, thread: string, comment: string) =>
    `${A}/${seg(id)}/comments/${seg(thread)}/${seg(comment)}/reactions`,
  /** GET -> ArtifactAgent[] (followers and publishers) (#1535). */
  artifactAgents: (id: string) => `${A}/${seg(id)}/agents`,
  /**
   * POST MentionCandidatesBody (`{ q }`) -> MentionCandidates (#2770; a POST so a typed address stays out of URLs and logs): the people who can read this artifact and can be @mentioned,
   * for the owner and editors (everyone else gets none). `q` (1 to 40 characters) matches the start of
   * the start of a name or of any word in it (an email only when typed in full and exactly); at most 8, a face only, never an email. Rate limited (429).
   */
  artifactMentionCandidates: (id: string) =>
    `${A}/${seg(id)}/mention-candidates`,
  /** GET Upgrade: websocket; frames are DataChange */
  dataSubscribe: (id: string, col: string) =>
    `${A}/${seg(id)}/data-subscribe?collection=${seg(col)}`,
  /** GET -> AnonViewer ({ anonId }): an anonymous viewer's public id (runtime viewer.anonId()); artifacts with dataWriters "viewers" and the viewer capability only (401 signed in or otherwise). Verifies the ANON_ID_HEADER token or mints one (returned in that header), like anonymous writes; RL_ANON per IP. The id is per artifact. */
  anonId: (id: string) => `${A}/${seg(id)}/anon-id`,
  /** GET -> Page<StorageKey> */
  storage: (id: string) => `${A}/${seg(id)}/storage`,
  /** GET -> StorageEntry; PUT StorageSetBody { value } (strict; StorageSetBodySchema) -> StorageEntry; DELETE -> 204. `value` has the data-doc limit (dataDocLimit(plan), 413 too_large). */
  storageKey: (id: string, key: string) =>
    `${A}/${seg(id)}/storage/${seg(key)}`,

  // Hosted M1 (packages/shared/HOSTED_CONTRACT.md). No access is 404.
  /** POST MoveArtifactInput -> ArtifactSummary (shared target only: 400 space_personal; 403 space_forbidden). */
  moveArtifact: (id: string) => `${A}/${seg(id)}/move`,
  /** POST MoveArtifactFolderInput -> AccessChangePreview (without confirmToken) or ArtifactSummary (with confirmToken, browser session only). Same-space page filing into/out of a folder (#1499). */
  moveArtifactFolder: (id: string) => `${A}/${seg(id)}/folder`,
  /** POST MemoryAlwaysOnToggleInput -> MemoryAlwaysOnToggleOutput. Owner row menu (#4478), browser session only: `alwaysOn: true` opens the Always-on Ask card (rule stays off until the owner confirms there), `false` demotes at once. 404 for anyone but the owner. */
  memoryAlwaysOn: (id: string) => `${A}/${seg(id)}/memory-always-on`,
  /** POST TransferArtifactInput -> ArtifactSummary (personal owner only; 400 invalid_successor). */
  transferArtifact: (id: string) => `${A}/${seg(id)}/transfer`,
  /** GET SpacesQuery -> Page<Space>; POST SpaceCreate -> 201 Space (org owner, admin). */
  spaces: "/api/v1/spaces",
  /** GET -> Space; PATCH SpacePatch -> Space; DELETE -> 204 (409 space_not_empty). Personal: 400 space_personal. */
  space: (id: string) => `/api/v1/spaces/${seg(id)}`,
  /** GET ?cursor&limit -> Page<SpaceMember>. */
  spaceMembers: (id: string) => `/api/v1/spaces/${seg(id)}/members`,
  /** PUT SpaceMemberPut -> SpaceMember; DELETE -> 204 (manual row only). Manager or org admin. */
  spaceMember: (id: string, userId: string) =>
    `/api/v1/spaces/${seg(id)}/members/${seg(userId)}`,
  /**
   * POST SpaceMemberPut -> 201 SpaceMember: an org admin adds themselves to a
   * shared space (personal: 400 space_personal). Audited space.admin_self_add;
   * the space's managers are notified.
   */
  spaceMemberSelf: (id: string) => `/api/v1/spaces/${seg(id)}/members/self`,
  /**
   * GET SpaceCandidatesQuery -> Page<SpaceCandidate>: the people a caller
   * who can manage this space may add (active org members, never guests).
   * Uncapped org admin or uncapped space manager; anyone else 404.
   * Personal: 400 space_personal.
   */
  spaceCandidates: (id: string) => `/api/v1/spaces/${seg(id)}/candidates`,
  /** GET -> GroupMapping[] (org admin, space manager; personal: 400 space_personal). Manager access pending server implementation (P3 T9/T14). */
  spaceMappings: (id: string) => `/api/v1/spaces/${seg(id)}/mappings`,
  /** PUT GroupMappingPut -> GroupMapping; DELETE -> 204. 409 directory_sync_off when sync is off or frozen. Keyed by Google group id. Org admin: any role; space manager: viewer|editor rows only (a manager role in the body or the existing row: 403 space_forbidden); manager PUT while Settings.spaceManagerMappings is off: 403 directory_mapping_off (DELETE always allowed). Manager access pending server implementation (P3 T9/T14). */
  spaceMapping: (id: string, groupId: string) =>
    `/api/v1/spaces/${seg(id)}/mappings/${seg(groupId)}`,
  /** GET -> RestrictedGroup[] (org admin). */
  restrictedGroups: "/api/v1/directory/restricted-groups",
  /**
   * PUT (no body) -> RestrictedGroup (409 directory_sync_off when sync is off
   * or frozen); DELETE -> 204 in any mode (frozen restrictions stay in force
   * until lifted). Keyed by Google group id. Audited restricted.set/remove.
   */
  restrictedGroup: (groupId: string) =>
    `/api/v1/directory/restricted-groups/${seg(groupId)}`,
  /** GET ?cursor&limit -> Page<GroupMapping> (org admin): "Every space" mappings, one row per group, never expanded into per-space rows. Pending server implementation (P3 T9/T14). */
  orgMappings: "/api/v1/directory/org-mappings",
  /** PUT GroupMappingPut -> GroupMapping (upsert); DELETE -> 204 (org admin). 409 directory_sync_off when sync is off or frozen. Keyed by Google group id. Never applies to personal spaces. */
  orgMapping: (groupId: string) =>
    `/api/v1/directory/org-mappings/${seg(groupId)}`,
  /** GET -> SyncStatus (org owner, admin); DELETE -> 204, the same disconnect as directoryDisconnect (org owner, cookie session). */
  directory: "/api/v1/directory",
  /**
   * POST -> 200 SyncStatus (state never; customer_mismatch when disconnected
   * during one): revokes the Google grant (best effort), deletes the binding,
   * tokens and any pending consent, and stops sync. Synced memberships stay
   * as they are (frozen). Nothing connected: 200, no change. The org owner
   * in a cookie session only (a PAT or grant: 404). Every owner is emailed.
   * Audited directory.disconnect.
   */
  directoryDisconnect: "/api/v1/directory/disconnect",
  /** GET DirectoryGroupsQuery -> Page<DirectoryGroup> (org admin; group picker). */
  directoryGroups: "/api/v1/directory/groups",
  /** GET -> 302 to Google consent (org owner). */
  directoryConnect: "/api/v1/directory/connect",
  /**
   * GET (OAuth) -> 302 /settings/directory (consent stored, SyncStatus.state
   * pending_confirm) or /settings/directory?error=DirectoryConnectError.
   */
  directoryCallback: "/api/v1/directory/callback",
  /**
   * POST -> 200 SyncStatus: runs the binding pass for the pending connection.
   * Only the owner who connected (still the org owner); anyone else 404; no
   * pending connection 404; expired (24 h) 409 conflict, and it is dropped.
   * A tenant change (SyncStatus.pendingCustomerChange) confirms the same
   * way; directory.connect records customerId and previousCustomerId.
   */
  directoryConfirm: "/api/v1/directory/confirm",
  /** POST -> 204: drops the pending connection (token and binding). Same callers as directoryConfirm. */
  directoryCancel: "/api/v1/directory/cancel",
  /** POST -> 202 SyncStatus (org owner; "Sync now"). */
  directorySync: "/api/v1/directory/sync",
  /** POST -> 202 SyncStatus (org owner; apply a held sweep). */
  directoryHeldConfirm: (groupId: string) =>
    `/api/v1/directory/held/${seg(groupId)}/confirm`,
  /**
   * POST HeldSnoozeInput -> 200 SyncStatus: snooze a held sweep for
   * HELD_SNOOZE_MS (visibility only; nothing is applied or reverted). DELETE
   * -> 200 SyncStatus: cancel the snooze (none: no change). Org owner (a cap
   * drops it), anyone else 404; frozen or off 409 directory_sync_off; no
   * snoozable hold for the group 409 conflict.
   */
  directoryHeldSnooze: (groupId: string) =>
    `/api/v1/directory/held/${seg(groupId)}/snooze`,
  /** GET -> TransferSummary; POST TransferInput -> TransferResult (409 member_active). Org owner, admin, on every install; a space target needs the spaces feature (404 without it). */
  memberTransfer: (id: string) => `/api/v1/members/${seg(id)}/transfer`,
  /**
   * POST (no body) -> 200 Member: a removed member or admin comes back
   * active as a member (never an admin), a removed guest as a guest (manual
   * restriction kept). Org owner, admin; an admin
   * target needs the owner (403 owner_only). Their old PATs and agent
   * connections stay revoked; they sign in again. Audited user.status
   * (reason admin_restore). 404 unknown; 409 member_active (not removed),
   * directory_managed (removed by directory sync while Google sync is on and
   * a Workspace is connected), conflict (their Workspace account was deleted,
   * so their address is gone), guest_lapsed (a lapsed guest: a new share
   * brings them back). Their space roles come back with them. Directory
   * sync revives a member it removed by itself (reason sync_revive) when
   * Google lists the same directory user active again. An erased person:
   * 409 member_erased (invite them instead).
   */
  memberRestore: (id: string) => `/api/v1/members/${seg(id)}/restore`,
  /**
   * POST (no body) -> 204: erase a removed person (#1204). Their address
   * becomes the placeholder, their names, last seen and personal space name
   * are cleared, and their sessions, PATs, agent connections, shares to
   * their address, space roles and directory rows are deleted. The row id
   * (authorship) and their Google link stay, so the same Google account is
   * blocked on sync and Google sign-in until an admin resets the Google link
   * (R.memberIdentity); then it comes back as a new, empty person. The
   * erased row stays erased. Org owner, admin, from a
   * signed-in browser session only (a PAT or an agent's token: 404); an
   * admin target needs the owner (403 owner_only). 404 unknown; 409
   * member_active (not removed, the owner, or the owner's address); 409
   * member_owns_artifacts (details MemberOwnsArtifactsDetails: transfer
   * them first); 409 erase_in_progress (a bounded batch of their Memory was
   * purged and more is left: call again until 204; restore is refused
   * meanwhile). Idempotent: an erased row is 204 again, audited once
   * (user.erased). Erased rows leave GET R.members?status=removed.
   */
  memberErase: (id: string) => `/api/v1/members/${seg(id)}/erase`,
  /**
   * PUT (no body) -> Member; DELETE -> Member: set or clear the MANUAL
   * restricted flag (org owner, admin; any sync mode). Audited
   * restricted.set / restricted.remove. DELETE never lifts a group restriction.
   * Org owners and admins can't be restricted: PUT on one is 400 restrict_admin.
   */
  memberRestricted: (id: string) => `/api/v1/members/${seg(id)}/restricted`,
  /** DELETE -> 204: reset a member's provider link (owner, admin; never the owner's link). */
  memberIdentity: (id: string, provider: IdentityProvider) =>
    `/api/v1/members/${seg(id)}/identities/${seg(provider)}`,
  /**
   * POST -> 200 { auth, directory }, each { ok, reached, status, ms,
   * transport, skipped?, error?, cached? }: the install's transport reached
   * broker-core and was refused as expected (a signed junk request; the
   * 401 doesn't prove the signing key is registered). The org owner only
   * (anyone else 404). Within 30 s of the last check its result again
   * (cached); else 2 a minute (429). Audited auth.broker_check.
   */
  adminBrokerCheck: "/api/v1/admin/broker-check",
  /**
   * POST (no body) -> 204: dismiss a notice (Me.notices) for good, by any
   * /api/v1 credential. Idempotent. "guest_shares": the caller's own list,
   * per user, any non-guest member. "guest_summary": install-wide, the
   * uncapped org owner only. Anyone else, and an unknown notice, 404.
   */
  noticeDismiss: (notice: NoticeId) => `/api/v1/notices/${seg(notice)}/dismiss`,
  /** GET -> GithubAppView (org owner or admin). DELETE -> 204 disconnects App & clears read cache. */
  githubApp: "/api/v1/integrations/github/app",
  /** POST GithubAppManifestInput -> GithubManifestStartView (interactive browser session owner/admin). */
  githubAppManifest: "/api/v1/integrations/github/app/manifest",
  /** GET ?code&state -> 302 Settings Integrations after converting manifest & verifying read-only permissions. */
  githubAppCallback: "/api/v1/integrations/github/app/callback",
  /** POST -> GithubAppView (org owner or admin): live-verifies App & installation read-only permissions with GitHub. */
  githubAppVerify: "/api/v1/integrations/github/app/verify",
  /** GET -> GithubRepoView[] (org owner or admin). PUT GithubRepoPut -> 200 GithubRepoView. */
  githubRepos: "/api/v1/integrations/github/repos",
  /** GET -> GithubRepoView; PATCH GithubRepoPatch -> GithubRepoView; DELETE -> 204 (org owner or admin). */
  githubRepo: (owner: string, name: string) =>
    `/api/v1/integrations/github/repos/${seg(owner)}/${seg(name)}`,
  /** PUT GithubRepoAccessPut -> 200 GithubRepoView (org owner or admin). Sets private-repo followers and drops revoked follows. */
  githubRepoAccess: (owner: string, name: string) =>
    `/api/v1/integrations/github/repos/${seg(owner)}/${seg(name)}/access`,
  /** GET -> GithubPrStatusView (active permitted non-guest member). */
  githubRepoPull: (owner: string, name: string, number: number | string) =>
    `/api/v1/integrations/github/repos/${seg(owner)}/${seg(name)}/pulls/${seg(String(number))}`,
  /** GET (?prNumber=&sha=&ref=&runId=) -> GithubChecksView. */
  githubRepoChecks: (owner: string, name: string) =>
    `/api/v1/integrations/github/repos/${seg(owner)}/${seg(name)}/checks`,
  /** GET (?kind=releases|tags&limit=) -> GithubReleasesView. */
  githubRepoReleases: (owner: string, name: string) =>
    `/api/v1/integrations/github/repos/${seg(owner)}/${seg(name)}/releases`,
  /** GET (?sha=&path=) -> GithubFileView. */
  githubRepoContents: (owner: string, name: string) =>
    `/api/v1/integrations/github/repos/${seg(owner)}/${seg(name)}/contents`,
  /** GET (?prNumber=&sha=) -> GithubDiffView. */
  githubRepoDiff: (owner: string, name: string) =>
    `/api/v1/integrations/github/repos/${seg(owner)}/${seg(name)}/diff`,
  /** GET (?repo=&limit=) -> GithubEventView[] (active non-guest members, filtered to repos they may access). */
  githubEvents: "/api/v1/integrations/github/events",
  /**
   * GET -> Onboarding; PUT OnboardingPatch -> Onboarding: the first-run
   * "Get started" checklist's install-wide state, kept on the server. Both
   * only for the uncapped org owner (anyone else 404). PUT { dismissed: true }
   * hides the checklist for good; { completed: true } records that every step
   * was done. Idempotent; neither can be undone through the API.
   */
  onboarding: "/api/v1/onboarding",
  /** GET -> OnboardingWizardState (#6109). Gated behind onboarding.wizard_v1 (404 when off). */
  onboardingWizard: "/api/v1/onboarding/wizard",
  /** POST OnboardingStarterCreate -> OnboardingStarterResponse (#6109). Gated behind onboarding.wizard_v1 (404 when off). */
  onboardingStarter: "/api/v1/onboarding/starter",
  /** POST OnboardingEvent -> 204. Hosted member setup telemetry (#5032). */
  onboardingEvents: "/api/v1/onboarding/events",
  /**
   * GET ?cursor&limit&actor&category&action&via&from&to&target -> AuditPage
   * (org owner or admin in an interactive browser session only; members,
   * guests, PATs and OAuth grants get 404). `total`, `totalCapped` and `hasAny`
   * are returned on the first page (when `cursor` is omitted).
   */
  audit: "/api/v1/audit",
  /**
   * GET ?cursor&format=ndjson|csv&actor&category&action&via&from&to&target
   * (org owner or admin in an interactive browser session only; 404 otherwise).
   * - `format=ndjson` (default): NDJSON of AuditEvent, newest first, up to
   *   5000 events (10 pages of 500) per request; AUDIT_NEXT_CURSOR_HEADER
   *   continues it.
   * - `format=csv`: UTC RFC 4180 CSV with spreadsheet formula neutralization,
   *   up to AUDIT_CSV_MAX_ROWS (10,000) matching rows (400 too_many_rows past
   *   that).
   */
  auditExport: "/api/v1/audit/export",
  /** GET (WebSocket) -> live telemetry stream frames for a declared stream capability (#3998). Gated behind artifacts.streams. */
  artifactStream: (id: string, name: string) =>
    `${A}/${seg(id)}/streams/${seg(name)}`,
  /** POST StreamActionBody -> 200 { ok: true }. Editors-only allowlisted action callback to the stream producer (#3998). */
  artifactStreamAction: (id: string, name: string) =>
    `${A}/${seg(id)}/streams/${seg(name)}/action`,
  /** GET (WebSocket) -> producer ingest socket for the caller's own named stream (#3998). */
  /** GET -> StreamListItem[]: the caller's streams (live keys) with health (#3998). Session only. */
  streams: "/api/v1/streams",
  streamProducer: (name: string) => `/api/v1/streams/${seg(name)}/producer`,
  /** GET -> StreamHealth for the caller's own named stream (#3998). */
  streamHealth: (name: string) => `/api/v1/streams/${seg(name)}/health`,
  aiConnectors: "/api/v1/ai/connectors",
  aiConnectorsTest: "/api/v1/ai/connectors/test",
  aiConnectorsOAuthStart: "/api/v1/ai/connectors/oauth/start",
  aiConnectorsOAuthCallback: "/api/v1/ai/connectors/oauth/callback",
  /** #5309, behind ai.connectors + ai.local_stdio_connectors (404 when either is off). Interactive workspace member browser session only. */
  aiLocalStdioConnectors: "/api/v1/ai/connectors/local",
  aiLocalStdioConnectorTools: (id: string) =>
    `/api/v1/ai/connectors/local/${seg(id)}/tools`,
  aiLocalStdioConnectorCall: (id: string) =>
    `/api/v1/ai/connectors/local/${seg(id)}/call`,
  aiConnectorHandoff: (token: string) =>
    `/api/v1/ai/connectors/handoffs/${seg(token)}`,
  aiConnectorHandoffComplete: (token: string) =>
    `/api/v1/ai/connectors/handoffs/${seg(token)}/complete`,
  aiConnector: (id: string) => `/api/v1/ai/connectors/${seg(id)}`,
  aiConnectorAssistant: (id: string, assistantKey: string) =>
    `/api/v1/ai/connectors/${seg(id)}/assistants/${seg(assistantKey)}`,
  aiConnectorRefresh: (id: string) =>
    `/api/v1/ai/connectors/${seg(id)}/refresh`,
  aiGithubReads: "/api/v1/ai/github-reads",
  /** #5711, behind ai.byok (404 off); owner or admin, browser session only. GET -> ByokSettings (never the key); PUT ByokPutInput and DELETE ByokDeleteInput -> ByokSettings, each with a passkey. */
  aiByok: "/api/v1/ai/byok",
  /** POST ByokChallengeInput -> PasskeyChallenge for that exact save or removal (#5711). */
  aiByokChallenge: "/api/v1/ai/byok/challenge",
  /** POST ByokTestInput -> ByokTestResult: one small billed request to the provider (#5711). */
  aiByokTest: "/api/v1/ai/byok/test",
  /** #5643, behind onboarding.context_bootstrap (404 off). GET -> MemoryProposalsOutput: the caller's own waiting proposals, browser session only. POST StageMemoryProposalsInput -> StageMemoryProposalsOutput (201 when anything was staged): never saves a memory. */
  memoryProposals: "/api/v1/memory/proposals",
  /** PATCH MemoryProposalEdit -> MemoryProposal: the owner edits a waiting proposal (browser session only; 404 for anyone else, 409 once decided). */
  memoryProposal: (id: string) => `/api/v1/memory/proposals/${seg(id)}`,
  /** POST ReviewMemoryProposalsInput -> ReviewMemoryProposalsOutput: approve, dismiss or dismiss_all (browser session only). Repeats are safe. */
  memoryProposalsReview: "/api/v1/memory/proposals/review",
  /** POST MemoryDistillPacket (<= 64 KiB, redacted) -> StageMemoryProposalsOutput: the built-in agent drafts proposals and stages them (needs agents.hosted_ai too). Supports Idempotency-Key. */
  memoryProposalsDistill: "/api/v1/memory/proposals/distill",
  /** GET -> MemoryDistillReceipt: check the outcome of a distill request on reconnect (caller's own receipts only; never re-runs the model). */
  memoryProposalsDistillReceipt: (receiptId: string) =>
    `/api/v1/memory/proposals/distill/${seg(receiptId)}`,
  aiPdf: (receipt: string) => `/api/v1/ai/pdf/${seg(receipt)}`,
  /** POST HostedAiDraftInput -> 201 HostedAiDraftResult (#5211): draft a v1 artifact via the hosted built-in agent (gated behind agents.hosted_ai). */
  aiDraft: "/api/v1/ai/draft",
  /** #5425 Library Assistant. GET -> LibraryAvailability; POST LibraryAskInput -> LibraryAskResult (gated behind agents.hosted_ai). */
  aiLibrary: "/api/v1/ai/library",
  /** GET ?spaceId&folderId -> who can open a page created there (#5425). */
  aiLibraryAudience: "/api/v1/ai/library/audience",
  /** POST LibraryCreateInput -> 201 {id} (#5425): save a preview. Repeating it returns the same page. */
  aiLibraryCreate: "/api/v1/ai/library/create",
  /** #5948: the lasting Library conversation (404 while `ai.library_thread` is off). */
  assistantThread: "/api/v1/assistant/thread",
  assistantThreadMessages: "/api/v1/assistant/thread/messages",
  /** #6022: private pictures attached to Library @Assistant thread messages. */
  assistantThreadPictures: "/api/v1/assistant/thread/pictures",
  assistantThreadPicture: (pictureId: string) =>
    `/api/v1/assistant/thread/pictures/${seg(pictureId)}`,
  assistantThreadStop: "/api/v1/assistant/thread/stop",
  assistantThreadPromote: "/api/v1/assistant/thread/promote",
  assistantThreadDraft: "/api/v1/assistant/thread/draft",
  assistantThreadRead: "/api/v1/assistant/thread/read",
  /** #6139: inline personal connector elicitation & write approvals in Library thread. */
  assistantThreadApprovals: "/api/v1/assistant/thread/approvals",
  /** #6108: per-member Assistant personalization (404 while `ai.assistant_personalization` or `agents.hosted_ai` is off). */
  assistantIdentity: "/api/v1/assistant/identity",
  assistantIdentityHandle: "/api/v1/assistant/identity/handle",
  assistantIdentityAvatar: "/api/v1/assistant/identity/avatar",
  /** #6142: per-member default hosted Assistant model preference (404 while `ai.frontier_models` or `agents.hosted_ai` is off). */
  assistantModel: "/api/v1/assistant/model",
  assistantAvatar: (userId: string, version?: number) => {
    if (
      version !== undefined &&
      !(Number.isSafeInteger(version) && version >= 1)
    )
      throw new RangeError(`version must be a positive integer: ${version}`);
    return `/api/v1/assistant/avatars/${seg(userId)}${version !== undefined ? `?v=${version}` : ""}`;
  },
  /** POST HostedAiAskInput -> 200 HostedAiAskResult (#5211): invoke the hosted built-in agent on an artifact or Live Doc (gated behind agents.hosted_ai). */
  artifactAiAsk: (id: string) => `${A}/${seg(id)}/ai/ask`,
} as const;

/** R.auditExport response header naming the cursor of the next request (absent when done). */
export const AUDIT_NEXT_CURSOR_HEADER = "X-OA-Next-Cursor";

/** Hosted Team (and its trial) read only the last AUDIT_TEAM_WINDOW_DAYS days of the log. */
export const AUDIT_TEAM_WINDOW_DAYS = 30;
/** R.audit and R.auditExport response header: the window in days, present only when the plan limits it (Team). */
export const AUDIT_WINDOW_HEADER = "X-OA-Audit-Window-Days";

/**
 * R.busMachines request header (#2552). A client that understands
 * `updatesPaused` sends `1` and gets it; a build from before #2552 parses this
 * read with a strict schema, so the field must stay absent from its answer.
 */
export const BUS_MACHINES_VERSIONS_HEADER = "X-OA-Wants-Bus-Versions";
export const BUS_MACHINES_PAUSED_HEADER = "X-OA-Wants-Updates-Paused";

export const AUTH = {
  login: "/auth/login",
  /** GET (Access OIDC) -> 302 next; a refusal goes to PAGES.noAccess on Access-only installs, else (direct mode) SIGN_IN_PAGE?error=no_access&next&via=access. */
  callback: "/auth/callback",
  logout: "/auth/logout",
  devLogin: "/auth/dev-login",
  // Hosted M1 (P2). JSON only; the SPA at SIGN_IN_PAGE renders sign-in.
  /** GET -> AuthProviders (public, no-store). */
  providers: "/auth/providers",
  /** GET ?next -> 302 to Google (404 when Google is off). */
  loginGoogle: "/auth/login/google",
  /** GET (OAuth) -> 302 next, or (any refusal) SIGN_IN_PAGE?error=SignInError&next; no_access adds &via=google (SignInVia). */
  callbackGoogle: "/auth/callback/google",
  /** GET ?next -> 302 to Microsoft (404 when Microsoft is off; #3087). */
  loginMicrosoft: "/auth/login/microsoft",
  /** GET (OIDC) -> 302 next, or SIGN_IN_PAGE?error=SignInError&next (#3087). */
  callbackMicrosoft: "/auth/callback/microsoft",
  /** GET ?next -> 302 to GitHub (404 when GitHub is off; #3087). */
  loginGithub: "/auth/login/github",
  /** GET (OAuth2) -> 302 next, or SIGN_IN_PAGE?error=SignInError&next (#3087). */
  callbackGithub: "/auth/callback/github",
  /** GET ?next -> 302 to Apple (404 when Apple is off; #3087). */
  loginApple: "/auth/login/apple",
  /** POST (OIDC form_post) -> 302 next, or SIGN_IN_PAGE?error=SignInError&next (#3087). */
  callbackApple: "/auth/callback/apple",
  /** POST CodeRequest -> 202 CodeRequested. */
  codeRequest: "/auth/code/request",
  /** POST CodeVerify -> 200 CodeVerified. */
  codeVerify: "/auth/code/verify",
  /**
   * GET -> 200 { maskedEmail } for the Google account this browser is waiting
   * to link with a code (after the callback's SIGN_IN_PAGE?error=needs_code),
   * 404 with no such account. Then POST codeRequest { link: true } (no email:
   * the address comes from the browser's own cookie) and CodeVerify as usual.
   */
  codeLink: "/auth/code/link",
  /** GET ?t= -> 200 InviteInfo for a signed invite-email token (#5958). 404 unless the token names a pending invite and `auth.v10_screens` is on. */
  inviteInfo: "/auth/invite",
  /** GET -> 200 RefusedAccount from this browser's own sealed cookie (#5958). 404 unless `auth.v10_screens` is on. */
  refused: "/auth/refused",
  /** GET -> HTML sign-in form; POST -> sign-in for dedicated directory reviewer sandbox (#5661). 404 unless configured. */
  reviewerLogin: "/auth/reviewer",
  /** GET ?code=... -> 302 /: consumes a 60s single-use support impersonation handoff code and sets the read-only support session cookie (hosted only, gated on admin.support_access; cloud #1132). */
  supportAccessRedeem: "/auth/support-access/redeem",
} as const;

export const MCP_PATH = "/mcp";

/** The memory connection: a second MCP endpoint with its own OAuth resource (#1217). */
export const MEMORY_MCP_PATH = "/memory/mcp";

export const diffPath = (id: string, from: number, to: number) =>
  `/a/${seg(id)}/diff/${from}/${to}`;

export const PAGES = { noAccess: "/no-access", search: "/search" } as const;
/** Hosted M1: the SPA sign-in page (?next=&error=SignInError). Kept out of PAGES, whose shape is pinned. */
export const SIGN_IN_PAGE = "/sign-in";

export const viewerPath = (id: string, v?: number) =>
  v !== undefined ? `/a/${seg(id)}/v/${v}` : `/a/${seg(id)}`;

/** The same viewer path and stable IDs for the Inbox, timestamps and clipboard. */
export function commentHref(
  path: string,
  threadId: string | null,
  commentId?: string | null,
): string {
  const query = new URLSearchParams();
  if (threadId) query.set("thread", threadId);
  if (commentId) query.set("comment", commentId);
  return query.size ? `${path}?${query}` : path;
}
