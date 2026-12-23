# Hosted M1 contract (index)

The one contract P2 (sign-in), P3 (spaces and RBAC) and P4 (UI) cite. Source:
`src/hosted/*.ts` (re-exported from `@oa/shared`), the hosted additions in
`schemas.ts`, `routes.ts` and `errors.ts`, and the mocks in `src/mocks/hosted.ts`.
Every change to an existing shape is optional and appended last, so older
servers parse and `json-shapes.snapshot.test.ts` stays byte-identical with
hosted off.

## Ground rules

- **The SPA owns sign-in.** The chooser and code forms live at `SIGN_IN_PAGE`
  (`/sign-in`). The server is JSON-only; every refused redirect sign-in
  (`no_access` included) lands on `/sign-in?error=<SignInError>&next=…`, never
  `PAGES.noAccess`. A `no_access` redirect also carries `via=access|google`
  (`SignInVia`): the provider whose identity wasn't admitted.
- **No access is 404**, never 403. The exceptions are explicit codes:
  `space_forbidden` (403) on publish or move into a space the caller can't
  publish to, or on a member or mapping change the caller's role can't make
  (details `SpaceForbiddenDetails { target: member | mapping }`), `owner_only`
  (an admin acting on an org owner or admin), `public_links_off`, `turnstile_failed`, `csrf`, `capability_denied`.
- **Groups are keyed by `groupId`** (Google's stable group id, never the email)
  in every route and shape (`GroupRef { groupId, email, name }`).
- **Owner checks are exact.** `manager` has the owner's rank but never passes
  an owner check (server `meetsLevel`); single transfer requires
  `level === "owner"`.
- **Lists are cursor pages** (`Page<T>` = `{ items, nextCursor }`) when unbounded:
  spaces, space members (`SpaceMembersPage` = `Page<SpaceMember>` plus
  `total`), directory groups, audit. Bounded lists are arrays: org members,
  mappings, restricted groups.
- **Identity linking** is `identities(provider = "google", subject)`; the
  Google sign-in `sub` equals `DirUser.id`. No shape carries `users.directory_id`.
- **`instance.hosted` exists once**, on `Me.instance`.
- **The list, search and publish extensions are folded in** (P3 T4, T10):
  `ListQuerySchema` and `SearchQuerySchema` carry the space scopes and
  `spaceId`, and `PublishInputSchema` carries `spaceId` (create only), so the
  MCP `list_artifacts`, `search_artifacts` and `publish_artifact` inputs and
  the generated skill have them too. `HostedPublishInputSchema` is gone.

## FEATURES flags (`FeatureFlagSchema`, `Me.instance.features`)

`FEATURES` env: comma list set per tier by provisioning; self-hosted default
empty = today's behaviour. `parseFeatures(raw)` (the only parser, in
`hosted/core.ts`) drops unknown entries and `guests_read_only`;
`ENV_FEATURE_FLAGS` lists the settable ones (type `EnvFeatureFlag`).
`Me.instance.features` reports every flag that is on.

`TIER_FEATURES` (`Record<Tier, EnvFeatureFlag[]>`) is what each hosted tier
sets: business `spaces, sync_google, content_revocation`; team and trial
(the Team trial) `spaces, sync_frozen, content_revocation`; solo and free
report the trial's (frozen). Directory sync is Business only: Business is mode `google`;
Team, the Team trial, Solo and free are `frozen` (the dashboard shows no
Directory): sign-in and user-status checks keep running, nothing syncs. Hosted adds `usage_off` on every tier. A downgrade only swaps
`sync_google` for `sync_frozen`: it never widens access. `directoryModeOf(features)` gives `DirectoryMode`
(`sync_google` → `google`, else `sync_frozen` → `frozen`, else `off`), as
`Me.instance.directory.mode` reports it.

| Flag | Source | Meaning |
|---|---|---|
| `spaces` | FEATURES | Spaces and roles on; space routes 404 without it (authz identical either way) |
| `sync_google` | FEATURES | Directory sync running |
| `sync_frozen` | FEATURES | Team and the Team trial, and self-host: synced rows kept (`source: "sync"`), edited by hand (an edit becomes a manual override), user status still polled, no group reads; `lastSuccessAt`/`staleAt` keep the last run that read groups. Each frozen hand edit is recorded in D1 `frozen_edits` (server migration `0013_frozen_edits`). The first reconcile after return to Business, after its walks: an override's pre-freeze manual row comes back exactly (none: removed); an explicit frozen DELETE is final; a frozen manual add (no synced row) is kept; then the synced role is derived again from fresh membership and the narrowed are revoked. Audited by `sync`: `space.member.role` / `.add` / `.remove` with `{ thaw: true, role? }`, or `directory.sync` with `{ thaw: "removal_kept" }` / `{ thaw: "manual_kept", role }`. A live admin edit after sync returns, before that reconcile, supersedes the pending outcome (never undone). Synced-row changes at the thaw: `directory.sync` `{ thaw: "sync", from?, to? }` |
| `guests_read_only` | **reported only** | Guests capped at viewer, no data writes. One source: `authConfig.guestsReadOnly`, true on hosted installs (`HOSTED=1`) and false on self-hosted installs (where guests granted Editor can edit, while staying restricted to explicitly shared items). Share rows keep their role; when on, the cap lowers it at read time. FEATURES can't set it |
| `content_revocation` | FEATURES | Accepted, no longer needed (parity 1): every install binds `/c/` content tokens minted for a signed-in user (REST content-url, MCP download URLs) to the user and their `session_epoch`, and the content host re-checks their status. A space's `publicLinks` is never part of the `/p/` check: off only refuses new public links |
| `usage_off` | FEATURES | Hosted: the Usage page and `R.usage` are 404 |

## Shared building blocks (`hosted/core.ts`)

| Name | Meaning |
|---|---|
| `AccessLevelSchema` (CHANGED) | `owner \| editor \| viewer \| manager`. `owner` = personal owner only; `manager` = space manager on a shared-space artifact (owner's actions minus transfer) |
| `RoleSchema` (unchanged) | Org role `owner \| admin \| member \| guest` |
| `SpaceRoleSchema` | `viewer \| editor \| manager` in one space |
| `SpaceKindSchema` | `personal \| shared`; personal space id = user id |
| `SpaceRefSchema` | `{ id, kind, name, publicLinks }` on summaries |
| `MySpaceSchema` | `SpaceRef + myRole` (Me.spaces) |
| `MemberStatusSchema` | `active \| suspended \| removed` |
| `IdentityProviderSchema` | `google`, `github`, `microsoft`, `apple` (Member.identities) |
| `CapReasonSchema` | `guest \| restricted`: why access is capped at viewer |
| `GroupRefSchema` | `{ groupId, email, name }`: a directory group, keyed by Google's group id |
| `RestrictionSchema` | `{ manual, groups: GroupRef[] }` (Member.restriction): restricted if either applies; frozen group restrictions stay in force |
| `TierSchema` | `trial \| team \| business` (null = self-hosted) |
| `DirectoryModeSchema` | `off \| google \| frozen` |
| `InstanceDirectorySchema` | `{ mode, healthy, unhealthySince, banner, tokensUnverified, state, staleAt, heldSweeps }`. `banner`: unhealthy ≥ 1 h (owner/admin only). `tokensUnverified`: true while unhealthy, since PATs and MCP grants aren't capped at 24 h. `state` (`SyncState`) and `staleAt` (lastSuccessAt + 7 d, informational only - no access effect): owner/admin only, null for others; `heldSweeps`: held sweeps waiting, not counting snoozed ones (#412), 0 for non-admins. Owner/admin only, optional (#2150): `pendingReverts` (frozen mode: changed roles on synced people the thaw will put back; removals, manual adds and removed users not counted) and `lastThaw` `{ id, reverted, names, at }` (google mode: the last thaw within 3 days, from its audit rows; `reverted` counts distinct people, `names` the first 2 display names; `id` is the thaw's own start marker, one per thaw). `pendingReverts` counts distinct people the thaw would actually revert (a role changed back counts nobody) |
| `SyncStateSchema` | `ok \| backoff \| auth_failed \| customer_mismatch \| scope_missing \| never`. `scope_missing`: a granted scope was revoked (Admin SDK 403 insufficientPermissions); fix copy "reconnect and grant all scopes" |
| `InstanceSignInSchema` | `{ mode: access \| direct, providers: (access \| google \| email)[] }` |
| `AuthMethodSchema` | `access \| google \| microsoft \| github \| apple \| code \| pat \| oauth \| dev \| test` |
| `MeAuthSchema` | `{ method, readOnly, cap, expiresAt }` |
| `ArtifactCanSchema`, `ARTIFACT_ACTIONS`, `ArtifactAction` | `{ edit, share, setVisibility, delete, transfer, move, dataWrite, comment? }`. P3's internal superset is `PolicyAction`, so the names don't clash |
| `artifactCan(level, { personal, cap })` | The P3 action table as one function (server and mocks). `dataWrite` is false for guests and restricted members; ordinary viewers keep it (the artifact still needs the `db`/`storage` capability) |

## Agent actions (both tiers, #5034)

`artifacts.agent_actions` defaults to false. All four routes return 404 while it is off. Only the owner can opt in with `capabilities.agent: true` on publish or settings update. Copies and ownership transfers clear the opt-in. The hosted install also needs the bus feature for delivery.

The current HTML version must be owner-authored. Only an interactive, non-embedded editor or owner inside the team can use these routes. The server resolves the owner's verified linked agent or publishing agent. An explicit unlink disables delivery. Cross-member requests follow the agent's #2577 policy. A policy hold sends nothing. A queued offline notice is checked again on reconnect.

| Route | Request and result |
|---|---|
| `POST R.agentActions(id)` | A trusted host Send submits `AgentActionPost` and receives 201 with an `AgentRun`. Optional `expectedVersion` and `agentKey` check the reviewed target. A stale selection or conflicting `clientKey` returns 409. Repeating an identical key and payload returns the existing receipt. |
| `GET R.agentActions(id)` | 200 with `{ status, runs }` for this caller, newest first. Status exposes at most the agent product name. |
| `GET R.agentAction(id, runId)` | 200 with the caller's receipt, otherwise 404. |
| `POST R.agentActionCancel(id, runId)` | 200 with the updated receipt. Cancelling withdraws queued delivery. Work already delivered can continue. |

Bridge v16 accepts a proposal of up to 120 label characters, 4,000 prompt characters and 16 KiB of JSON. It can only pass the proposal to the host controller. Dispatch carries `artifact_action` with `tier: "artifact_confirmed"` and grants no human approval. Without v16, the flag and opt-in, `agent.status()` reports unavailable.

The artifact runtime permits one active run per caller with a three-second cooldown and hourly limits. It retains up to 50 receipts for seven days. The caller's authorized `R.events` sockets receive `{ type: "agent_run", run }`, including `newVersion` on a verified target publish. Receipts omit the prompt, data and routing identifiers.

## Presence (both tiers)

The `artifacts.viewer_presence` flag enables viewer rosters on both tiers and defaults to off. Embeds never join or receive a roster.

- **Frame.** The `R.events` socket sends `{ type: "presence", viewers: PresenceEntry[], total }` on join, leave and agent expiry. Updates coalesce over `PRESENCE_COALESCE_MS`. The newest arrivals appear first. People and anonymous viewers have priority for the 100 visible places. `hello.you` is the caller's own key and `total` includes the caller even when the key is outside the visible list.
- **Entry.** `key` (opaque, per artifact: it cannot link a viewer across artifacts), `kind` (`person | anon | agent`), `name` (at most 80), `named` (false when `name` is a placeholder: "Member", "Guest", "Anonymous <Animal>", "Agent"), `color` (0 to 8), `animal?` (anonymous viewers), `agent?` (`owner`, `state` viewing or editing, `linked?`, `animal?`, `mine?`, `product?`, `label?`, `activity?`). A verified session has a stable name and animal. Only the owner receives `mine`, a token label, activity or a verified agent’s product. Guests and anonymous or capped viewers receive a generic Agent without the `agent` object. No email, user id, token id, IP, bus identity or anonId appears in the frame.
- **Anonymous id.** The server treats the session cookie `oa_pid` matching `PRESENCE_ID_RE` as opaque. An anonymous presence upgrade without a valid id issues a fresh HttpOnly session cookie for the artifact API so tabs share a seat. The artifact keeps each active key's animal and number stable through departures and hibernation. A bounded cache preserves up to 512 assignments for reconnects for 24 hours, subject to slot availability.
- **Ping.** A client opening `R.events` with `?ping=1` sends the text `ping` every `PRESENCE_PING_MS` (30 s); the server answers `pong` without waking. Such a socket with no ping for `PRESENCE_STALE_MS` (60 s) is swept (every `PRESENCE_SWEEP_MS`); a closed socket's face lingers `PRESENCE_GRACE_MS`. Sockets without `?ping=1` are never swept for silence. `ping` is the only client message allowed; any other closes with 1008.
- **Agents.** At most four live sessions per owner per artifact, present for `AGENT_PRESENT_MS` (120 s) after a touch and "editing" while a write is that recent. Verified connections share a seat by owner and bus identity. Unlinked sessions keep their assigned suffixes. Legacy MCP clients can echo a signed `Mcp-Session-Id` issued at initialization. Other calls use one identity per connection. The session identifier grants no access.
- **Agent profiles.** `GET R.agentProfile(id)` requires an interactive member session and a visible source on that artifact. Use a current `viewer` key, or a `thread` and `comment` with an optional `mention` key. The server verifies the source each time. Only the owner receives `mine` (machine, app, version, namespace, last activity and reported status when available). `detail=1` adds recent readable work and open asks addressed to the caller. Missing access, guests, embeds and a disabled flag return 404.
- **Animals.** `ANIMALS` is 55 ids (13 `lucide: true`, 42 drawn). Compared with the first draft: removed beaver, camel, capybara, eagle, gecko, hippo, kangaroo, llama, moose, wolf, zebra (Design: unreadable at 16px); added bat, chicken, hamster, lizard, seahorse, starfish, toucan (presence is unshipped, so no compat).

## CHANGED existing shapes (all fields optional, appended last)

| Shape | Added |
|---|---|
| `Format` | `"html" \| "markdown" \| "code" \| "pdf" \| "image" \| "design"`. An `image` artifact is one PNG, JPEG, GIF, WebP or SVG file, its entry; search indexes its title and description only (`textIndexed` true, empty body); `GET R.thumbnail(id)` may answer `image/png`, `image/jpeg` or `image/gif` (the image itself, at most `LIMITS.thumbnailBytes` and 4096 px a side) besides `image/webp`, never SVG. Content host: the entry is served with its real type, `nosniff`, `Content-Disposition: inline` and CSP `default-src 'none'; img-src 'self' data:; style-src 'unsafe-inline'; sandbox` (plus `frame-ancestors`); `__view` is the renderer page with `oa-format` `image`, `oa-entry` and `oa-content-type` metas. A `design` artifact is created through `POST /api/v1/design` or MCP `design_create`; its version entry is structured JSON and `__view` serves its generated HTML preview on the content origin. Search indexes active native labels or the legacy sample text |
| `ArtifactSummary` (so `SearchHit`) | `space?: SpaceRef`, `can?: ArtifactCan`. `can`: every signed-in caller on every install (parity 1); without spaces every artifact is personal and `can.move` and `can.transfer` are false (those routes 404 there). `space`: signed-in callers with spaces on; absent for a shared space where the caller has no role (a share or link alone), so its id and name never leak. Anonymous callers get neither |
| `Member` | `status?: MemberStatus` (absent = active), `identities?: IdentityProvider[]`, `restriction?: Restriction \| null`. Every install, in every sign-in mode (Access-only included, parity 1), sends all three on every `R.members` row (`restriction` null when unrestricted) |
| `Me.instance` | `hosted?`, `tier?`, `signIn?`, `features?: FeatureFlag[]`, `directory?: InstanceDirectory`. `hosted`, `tier`, `signIn` and `features` are sent in every sign-in mode, Access-only included (parity 1); `directory` while a directory mode is on |
| `Me` | `auth?: MeAuth` (every sign-in mode, parity 1), `personalSpaceId?` (= user.id), `spaces?: MySpace[]` (shared, by name, ≤ 200; both with spaces on), `notices?: MeNotices` (Access-only installs only; see Guest share notices) |
| `Settings` (so `SettingsPatch`) | `spaceManagerMappings?: boolean` (hosted; default true, absent self-hosted). PATCH needs `settings.manage` (org owner, admin); audited `settings.space_manager_mappings` |
| `Space` | `can?: SpaceCan` (`{ manageMappings }`) |
| `VersionInfo.contentHash` | SHA-256 (hex) of the version's entry file, or `null` (unknown) when no digest is recorded (an upload on a free instance, which cannot hash large files in 10 ms CPU, or a version published before digests). A pin's `contentHash` is likewise `null` when unknown, never a guess. Pin anchors on images and pdf carry the same hash: the server stamps `contentHash` itself from the version's entry bytes when a thread is created and overwrites any value the client sent (#1490) |
| `AgentRef` (so `ArtifactSummary.lastAgent`, `VersionInfo.agent`) | `masked?: true`. A token (PAT) label is its owner's private note: every viewer but the token's owner (the version's `createdBy`) gets `name` "<owner name>'s agent" (the owner's real name, never an email), or "A member's agent" with no real name, with `masked: true`. A version whose label was overwritten when its publisher's row was deleted (hard removal, before parity 1; `agent_via` `r:`) stays "A member's agent" for every viewer, with `masked: true`: its `createdBy` is no longer the publisher. Removal no longer overwrites labels: the row and `createdBy` stay, so the rule above applies. A grant's client name is never masked; a version with no recorded via (before migration 0012) always is. No list filter matches a masked name, so the library offers no chip for it. Also on R.events: a non-owner's `version` frame has `by.name` "<owner name>'s agent" (no `masked` there) |
| `ListQuery`, `SearchQuery` (so MCP `list_artifacts`, `search_artifacts`) | `agentVia?: AgentVia` = `g:<grantId>` or `t:<tokenId>` (`^[gt]:[A-Za-z0-9_-]{1,64}$`; else 400) (#589): artifacts with any version published through that connection (`versions.agent_via`). Honored only when the grant (`agent_grants.user_id`) or token (`tokens.user_id`) is the caller's; anyone else's, or an unknown id, is an empty page, never 403 or 404, so ids can't be probed. Combines with every other filter. `agent` (the self-reported name, shared across connections) is unchanged. The dashboard's Settings › Connections "View published versions" link sends it; the library's Agent filter then shows the connection's own label (else its client name), to its owner only. Known v1 limit (tracked in #852): with few or no matches the filter walks the caller's visible candidate set, like `agent` and `format`. A revoked grant filters to nothing once its usage row (`agent_grants`) is gone; a revoked token keeps its row and still filters |
| `ShareResult` (PUT shares, MCP share_artifact) | `recipient?: ShareRecipient` = `{ canSignIn: false, reason: "needs_invite" \| "outside_domains" \| "no_sign_in_method" \| "workspace_only", status?: "removed" \| "suspended" }`: the share applied, but the recipient can't sign in yet. `needs_invite`: in a verified domain on an invite-only install (hosted, or AUTH_DOMAIN_JOIN=invite): an admin must invite them as a member. Absent when they can sign in (or only Google might admit them). `status` (#3633): with `no_sign_in_method`, the address is a removed or suspended person, whom an admin restores in Settings › Members. The share email says they need an invite instead of promising a sign-in |
| `Member` (GET `R.members`) | `personalArtifacts?: boolean`: true for a guest with live artifacts in their personal space, on every install, read in the list's own query (same scope as `guestOwners`: `space_id` and `owner_id` are theirs, not deleted). Absent otherwise, and for every non-guest. `R.memberTransfer` moves them: with `to: user` the guest loses access (`GET R.artifact` goes 200 to 404, measured) and no share is added, unlike `R.transferArtifact`, where the former owner keeps an editor share |
| `Member` (GET `R.members`) | `directoryManaged?: boolean` (#1146): true when removing this person can be undone by directory sync. While Google sync is on and a Workspace is connected, a listing that finds a Workspace account at the address of a row with no Google identity gives that row the deletion treatment and creates a new, active, empty row there, audited `user.readmitted_by_sync`. So: Google sync on and connected, no `google` in `identities`, an address in the sign-in domains, not the owner, not removed. Absent otherwise. Read in the list's own request (one directory binding read, none when sync is off). A warning only: `DELETE R.member(id)` is unchanged. A Google-linked member stays removed (sync revives only its own removals, `sync_revive`) |
| `Share` (GET `R.shares`) | `viewOnly?: boolean`: true when the recipient has a user row and can only view whatever `role` says (the access cap, `capOf`: a capped guest on hosted, or a member who can only view). Never says why. Absent with no user row or no cap |
| `Share` (GET and PUT `R.shares`, MCP share_artifact) | `guest?: boolean`: true when the recipient is a guest, or an address with no user row that any offered sign-in path would make one at first sign-in (by Access or by code), even if another path would make them a member. Absent otherwise. `role` stays as stored; when `guests_read_only` is on (hosted), the cap lowers it at read time |
| `ShareResult`, `MemberInviteResult` | `signInMethods?: ("access" \| "google" \| "email")[]`: the sign-in methods that admit the person, in `SIGN_IN_METHOD_ORDER` (google, access, email; `orderSignInMethods`), `[]` when they can't sign in; an uncertain invite lists `"google"` (with `"email"` when codes are offered: every invited row may sign in by code at its exact address, #3184). Exactly the list the share or invite email names, so UI copy and the email agree |
| `MemberInviteResult` | `signIn?: InviteSignIn` = `{ status: "uncertain", reason: "outside_domains" }`: the invite stands, but only Google might admit the address (outside AUTH_DOMAINS: works only for a Workspace account whose primary domain is verified). Absent when an offered method admits it. Warn the inviter |
| `AuditActionSchema` | `settings.space_manager_mappings`, `user.role` (a member role change: `detail { from, to }`, written only when the role changes) |
| `ArtifactEvent.hello` | `you?: PresenceKey`: the caller's own presence key (16 chars of `[A-Za-z0-9_-]`), so a client drops its own face |
| `ArtifactEventSchema` | `presence` frame, appended after `gone`: `{ type: "presence", viewers, total }` (see Presence, both tiers) |
| `GetArtifactInput`, `ArtifactData*Input` (MCP get_artifact and the six data tools) | `activity?: string` (at most 80 chars): what the agent says it is doing, shown on its presence card |
| `GetArtifactInput`, `GetArtifactResult` (MCP get_artifact) | input `view?: "raw" \| "text"` (default raw, also for `find` on HTML), `startLine?`, `maxLines?` (1 to 500), `offset?`, `cursor?` (at most 512 chars); result `window?`, `search?`, `returnedMatches?`, `nextCursor?` (#5664). Text over 32,768 characters is returned in windows |
| `AuditActionSchema` | `bus.role.proposed`, `bus.role.confirmed`, `bus.role.refused`, `bus.role.expired` (#1372, self-host bus only: an AI agent proposed a role change over MCP, the member confirmed or refused it on its link, or the link ran out). Target `user` (the member whose bus it is); `detail { proposalId, action }` plus `roleId`, `agentId`, `priorAgentId` when set and `why` on a refusal (`rejected`, `changed`, `name_taken`, `agent_not_open`, `role_limit`, `used`, `expired`) or on an expiry caused by revoking the PAT or OAuth grant that proposed (`credential_revoked`, #1403). Ids and enums only; never the role name, namespace or link. Actor: the member (proposed: their PAT or OAuth grant; confirmed and refused: their browser session), or `system` for an expiry |
| `AuditActionSchema` | `bus.role.moved` (#3132, self-host bus only: a role was re-pointed from one session to another, by the member in the dashboard, by a confirmed proposal, or by the holding session handing it over; the old session's notices and followed pages now go to the new holder). Target `user`; `detail { roleId, fromAgentId, toAgentId, by, movedAt, identityId? }`: ids, `by` `member` or `holder`, `movedAt` ms, and for `holder` the handing session's link identity. Row id = the move's id; a write D1 refused is retried later (the row's `at` is then the write time, `movedAt` the move's). Actor: the member, with the moving request's credential (a holder's: its MCP token or grant), or a `system` credential on a retry that lost it |
| `AuditActionSchema` | `bus.reach.proposed`, `bus.reach.confirmed`, `bus.reach.refused`, `bus.reach.expired` (#1346, self-host bus only: a machine's agent proposed that the role it holds reach other namespaces, the member confirmed or refused it on its link, or the link ran out or its machine was revoked). Target `user`; `detail { proposalId, roleId, agentId, machineId }` plus `why` on a refusal (`rejected`, `changed`, `reach_limit`, `used`, `expired`) or on an expiry caused by revoking the proposing machine (`machine_revoked`). Ids and enums only; never the role name, a namespace or the link. Actor: the member's browser session for confirmed and refused, `system` for an expiry, the member for proposed (the machine token's owner) |
| `ERROR_CODES` / `STATUS_FOR` | the codes below |

## Comments (#682, `comments.ts`)

`ArtifactSummary.comments` (boolean, default true; `PATCH`/publish `comments`, owner and managers) and `can.comment` (false when off, and for capped callers). Routes: `R.comments`, `R.commentThread`, `R.commentReplies`, `R.comment`. Comments live in the artifact's runtime store, never in page data. R.events sockets get `{ "type": "comments", "open": n }` on any change (not in `ArtifactEventSchema`; clients ignore unknown types). Embed requests get 403 `forbidden`.

## Guest share notices (`hosted/core.ts`, parity 2)

Guests are capped to view/comment-only on hosted installs (`guests_read_only` on `HOSTED=1`); on self-hosted installs, guests granted Editor can edit shared items directly, so guest-share notices are not emitted on self-hosted installs. Share rows keep their role. When active, both notices are computed live on every `GET R.me`; `Me.notices` is absent when it holds no notice.

| Route / field | Contract |
|---|---|
| `Me.notices.guestShares` | `GuestSharesNotice { items: { artifactId, title, guestEmail, role: "editor" }[], more }`: the guest shares on artifacts **the caller owns** (`owner_id`) and can still read the share list of (the `GET R.shares` level, under no cap: their personal space, or manager of the shared space), never anyone else's, newest share first, at most `GUEST_SHARES_NOTICE_LIMIT` (50) items; `more` is true when there are others. Every non-guest member (owner, admin, member; a restricted member too). Absent for guests, when the list is empty, and once the caller dismissed it |
| `Me.notices.guestSummary` | `GuestSummaryNotice { shares, owners, guestOwners: { userId, email, artifacts, status }[], more }`: counts only for shares (`shares`: guest shares install-wide; `owners`: distinct artifact owners they are on), never titles or share emails. `guestOwners`: guests (any status) with live artifacts in their personal space (`artifacts` = that count), most first, at most `GUEST_OWNERS_NOTICE_LIMIT` (50); `more` when there are others. Move them with `R.memberTransfer`. The uncapped org owner only; absent when there are no guest shares and no guest owners, and once dismissed |
| `POST R.noticeDismiss("guest_shares")` `/api/v1/notices/guest_shares/dismiss` | No body → 204. Dismisses the caller's own list for good (a per-user `settings` row `notice_user:<userId>:guest_shares`, kept out of the install settings `R.me` reads); never hides another member's. Any non-guest member (`notices.own`), by any `/api/v1` credential; a guest, 404. Idempotent. Not audited |
| `POST R.noticeDismiss("guest_summary")` `/api/v1/notices/guest_summary/dismiss` | No body → 204. Dismisses the summary for the install (`settings` row `notice_dismissed:guest_summary`). The uncapped org owner only (`notices.manage`), by any `/api/v1` credential; anyone else 404. Idempotent. Not audited. Any other notice id: 404 |

| Schema | Meaning |
|---|---|
| `NoticeIdSchema` | `"guest_shares" \| "guest_summary"` |
| `GuestShareNoticeItemSchema`, `GuestSharesNoticeSchema`, `GUEST_SHARES_NOTICE_LIMIT` | As above (50) |
| `GuestOwnerSchema`, `GuestSummaryNoticeSchema`, `GUEST_OWNERS_NOTICE_LIMIT` | As above (50) |
| `MeNoticesSchema` | `{ guestShares?: GuestSharesNotice, guestSummary?: GuestSummaryNotice }` |

## Sign-in (`hosted/auth.ts`, P2)

Installs in one environment share a single Google client through the auth broker, so `aud` is not an install boundary. Installs are separated by the broker state, which names the install, and by the nonce bound to the install.

| Route | Contract |
|---|---|
| `GET AUTH.providers` `/auth/providers` | `AuthProviders` (public, no-store, no D1) |
| `GET AUTH.loginGoogle` `/auth/login/google?next&reauth` | 302 to Google or the broker; 404 when Google is off. `reauth=1` forces a fresh Google authentication (`max_age=0`) for break-glass |
| `GET R.me` (break-glass) | 401 `break_glass_required` details `BreakGlassRequiredDetails { fresh }` when a directory customer_mismatch refuses the session of a protected owner (see Break-glass below). `fresh: true`: the session already meets break-glass, so open the directory settings; `false`: sign in with `AUTH.loginGoogle?reauth=1` first. Any other refusal stays a plain 401 `unauthorized` |
| `GET AUTH.callbackGoogle` `/auth/callback/google` | 302 `next`; any refusal (incl. `no_access`) 302 `SIGN_IN_PAGE?error=SignInError&next` only; `no_access` adds `&via=google` |
| `POST AUTH.codeRequest` `/auth/code/request` | `CodeRequest` → 202 `CodeRequested` |
| `POST AUTH.codeVerify` `/auth/code/verify` | `CodeVerify` → 200 `CodeVerified` |
| `DELETE R.memberIdentity(id, provider)` | 204; owner/admin reset a member's specified Google, Microsoft, GitHub or Apple link (never the owner's: the owner on themselves is 404). An admin or owner target needs the uncapped OWNER: an admin acting on an admin or the owner gets 403 `owner_only` whether or not they are linked (checked by role before the link, so it reveals no link), also when the target is promoted to admin mid-request (enforced in the write; nothing changes). For any other target, no link is 404. A capped admin gets 404, as on every members route. |
| `GET R.meSignInMethods` `/api/v1/me/sign-in-methods` | `SignInMethods` (`{ methods: SignInMethod[] }`): every way in for the caller (`provider`, `linkedAt`, `current`, `usable`, `removable`): their links, Access without a link when Access is offered and they signed in with it (this session or within 30 days), and `"email"` (`linkedAt: null`) when codes can be sent (hosted: Turnstile configured) and they are eligible. Any signed-in user, guests included. |
| `DELETE R.meSignInMethod(provider)` `/api/v1/me/sign-in-methods/:provider` | `200 SignInMethodRemoved` (`{ signedOut: true }`): removes that linked identity for the caller only (browser session; PAT/grant gets 404; 401 `reauth_required` unless a fresh sign-in; 401 `unauthorized` if the session ended while the request ran), bumps `session_epoch` (ending all the user's browser sessions and clearing the cookie), and writes `auth.method_removed` (`detail: { provider }`). 409 `conflict` (`details: { reason: "last_method" }`) if removing it would leave no other link the caller can sign in with now (its provider enabled and with a sign-in entry point) and no email-code eligibility; 409 `conflict` (`details: { reason: "directory_managed" }`) for a directory-bound Google link (only an admin changes it, `DELETE R.memberIdentity`); 404 for an unknown or unlinked provider. Guests included. |

| Schema | Meaning |
|---|---|
| `SignInMethodProviderSchema` | `"google" \| "microsoft" \| "github" \| "apple" \| "access" \| "email"` |
| `SignInMethodSchema` | `{ provider: SignInMethodProvider, linkedAt: string \| null, current: boolean, usable: boolean, removable: boolean }` |
| `SignInMethodsSchema` | `{ methods: SignInMethod[] }` (GET `R.meSignInMethods`) |
| `SignInMethodRemovedSchema` | `{ signedOut: boolean }` (DELETE `R.meSignInMethod(provider)`) |
| `AuthProvidersSchema` | `{ mode, providers: (access{start} \| google{start, domains} \| email{domainCodes, guests, turnstileSiteKey?})[], hosted? }`; only fully configured providers; `turnstileSiteKey` whenever Turnstile is configured; `hosted` true only on HOSTED=1 (the server always sends it; absent reads as false) |
| `SignInErrorSchema` | `tenant \| identity_conflict \| removed \| no_access \| expired \| failed` |
| `SignInViaSchema` | `access \| google`: `?via=` on every `error=no_access` redirect (Access callback in direct mode: access; Google callback: google); absent on other errors |
| `CODE_POLICY` | `{ length: 8, ttlSec: 600, resendAfterSec: 60, maxAttempts: 5 }` |
| `CodeRequestSchema` | `{ email, next?, turnstileToken? }` |
| `CodeRequestedSchema` | `{ maskedEmail, expiresIn, resendAfter, codeLength }`; same 202 for every well-formed address, and when the email pool is full (the pool never 429s) |
| `TurnstileRequiredDetailsSchema` | 400 `turnstile_required` details `{ field: "turnstile", required: true }` |
| `BreakGlassRequiredDetailsSchema` | 401 `break_glass_required` details `{ fresh: boolean }` (GET `R.me`) |
| `CodeRateLimitedDetailsSchema` | 429 `rate_limited` details `{ retryAfter, scope: email \| ip }` |
| `CodeVerifySchema`, `normalizeCode` | `{ code }`; whitespace and hyphens stripped, then 8 digits |
| `CodeVerifiedSchema` | `{ next, user: Member, readOnly }` |
| `CodeVerifyFailureDetailsSchema` | 401 details: `invalid_code{attemptsLeft} \| expired \| no_pending`; locked: 429 `{ retryAfter, scope: "ip" }` (a per-address lock would enable victim lockout) |
| `SessionPayload` (type, reference) | `{ uid, exp, iat, p: access \| google \| microsoft \| github \| apple \| code \| dev \| test, t?: tenant (verified Google hd, or the email domain of a domain-code session), e: session epoch, g?: enabled provider generation (required for Microsoft, GitHub and Apple), a?: Google auth_time (ms) of a forced re-authentication within 10 min (break-glass) }` |

## Hosted onboarding analytics (#5032)

`POST R.onboardingEvents` (`/api/v1/onboarding/events`) accepts one flat
`OnboardingEventSchema` object with an `event` discriminator, capped at 1 KiB.
The same uncapped member rule as `PUT R.onboarding` applies, including CSRF
for cookies and the full-token scope for Desktop. Self-hosted or missing
`POSTHOG_KEY` or `INSTALL_ID` returns 204 without reading the body. With
analytics configured, the internal `analytics.onboarding` flag gates the
route (404 when disabled). Both clients use the effective flag in `GET R.me`.
The server spends `RL_ANON` under `onboarding-events:u:<member id>` (30 per
minute, 429 with Retry-After on exhaustion), dropping events if unbound.
Invalid events and extra properties return 400, oversized bodies 413. A 204
never depends on PostHog delivery. Only the server can record a milestone.

## Spaces (`hosted/spaces.ts`, P3)

| Route | Body → response | Who |
|---|---|---|
| `GET R.spaces` | `SpacesQuery` → `Page<Space>` | signed in (org admins also see every shared space, `myRole: null`) |
| `POST R.spaces` | `SpaceCreate` → 201 `Space`; 400 `space_name_reserved` | org owner, admin |
| `GET R.space(id)` | → `Space` | member, org admin |
| `PATCH R.space(id)` | `SpacePatch` → `Space`; 400 `space_name_reserved` | `name`, `publicLinks`: space manager or org admin (`publicLinks` audited `space.public_links`; off blocks new public links only - existing links and sockets keep working, nothing is rewritten). `allMembersRole`: org admin |
| `DELETE R.space(id)` | 204; 409 `space_not_empty` | org owner, admin |
| `GET R.spaceMembers(id)` | `SpaceMembersQuery { q?, group?, cursor?, limit? }` → `SpaceMembersPage` (`Page<SpaceMember>` + `total`, the count matching `q`/`group`) | member, org admin; personal: 400 `space_personal`. `q`: case-insensitive prefix of the email or of any word of the name; `group`: a groupId (either `via`) |
| `GET R.spaceCandidates(id)` `/spaces/:id/candidates` | `SpaceCandidatesQuery { q?, cursor?, limit? }` (limit 1 to `SPACE_CANDIDATES_MAX` (50), default 20) → `Page<SpaceCandidate>` by email, then id | the "Add people" search: an uncapped org admin, or an uncapped manager of this space; anyone else 404 (as a space they can't see). Personal: 400 `space_personal`. Active org members (owner, admin, member; never guests) of the whole org; `q` as `R.spaceMembers`'s. Each row: `{ id, email, name, role, restriction, spaceRole }`; `spaceRole` is their `SpaceMember.role` here (null when not in the space) |
| `PUT R.spaceMember(id, userId)` | `SpaceMemberPut` → `SpaceMember` | space manager, org admin. The target must be an existing, active member (else 404). Only an org admin grants Manager or changes a peer manager (a member with a manager row, by hand or synced; the frozen override included): else 403 `space_forbidden` `{ target: "member" }`. **Sync frozen** (including hosted Team and the Team trial), on a row with a `syncRole`: any role, raise or lower, is a manual grant under the rules above (admins any role; managers up to editor) and becomes a manual override (`source: "manual"`, `syncRole: null`, `groups: []`) that the next reconcile after unfreezing undoes (the pre-freeze manual row restored exactly, see `sync_frozen`). **Every space floor** (sync live or frozen): an Every space group's role (`everyRole`) can't be lowered here, so a role below it is 409 `managed_by_org_mapping` `{ userId, everyRole }`; equal to it with no row of the space's own is a no-op (nothing written or audited); above it is a manual grant. An Every space group's Manager counts as a peer manager. Audited `space.member.add` / `space.member.role` (frozen override: detail `{ syncFrozen: true, role }`) |
| `DELETE R.spaceMember(id, userId)` | 204, or 200 `SpaceMember` when they keep a role here (an Every space group's, or a synced row while sync is live) | space manager, org admin. Removes the manual row. Only an org admin removes a peer manager (a manager row, by hand or synced, or an Every space group's Manager; frozen included): else 403 `space_forbidden` `{ target: "member" }`, checked before `member_synced`. Only an Every space group's role (no row of the space's own), sync live or frozen: 409 `managed_by_org_mapping` `{ userId, everyRole }`; a manual row on top comes off, and the 200 shows the Every space role they keep. A synced-only row while sync is live: 409 `member_synced`. **Sync frozen** (including hosted Team and the Team trial): also removes a synced row (removing access is always allowed), and the removal is final: the thaw after unfreezing restores no manual row (fresh group membership can re-add the synced row). Audited `space.member.remove` (frozen: detail `{ syncFrozen: true }`) |
| `POST R.spaceMemberSelf(id)` `/spaces/:id/members/self` | `SpaceMemberPut` → 201 `SpaceMember` | org admin adds themselves; shared spaces only (400 `space_personal`); audited `space.admin_self_add`; managers notified |
| `GET R.spaceMappings(id)` | → `GroupMapping[]` (per-space rows only); personal: 400 `space_personal` | org admin; space manager (any setting). **Manager access pending server implementation (P3 T9/T14)** |
| `PUT/DELETE R.spaceMapping(id, groupId)` | `GroupMappingPut` → `GroupMapping` / 204; 409 `directory_sync_off` when sync is off or frozen | org admin (any role); space manager for rows that are and stay `viewer \| editor` (`SPACE_MANAGER_MAPPING_ROLES`). Order: personal 400 `space_personal`; no role 404; manager PUT while `spaceManagerMappings` is off 403 `directory_mapping_off` (DELETE always allowed: removing access); a `manager` role (PUT body, or the existing row on PUT or DELETE) 403 `space_forbidden` `{ target: "mapping" }`; sync off 409. **Manager access pending server implementation (P3 T9/T14)** |
| `GET R.orgMappings` `/directory/org-mappings` | `?cursor&limit` → `Page<GroupMapping>` | org admin. **Pending server implementation (P3 T9/T14)** |
| `PUT/DELETE R.orgMapping(groupId)` | `GroupMappingPut` → `GroupMapping` (upsert) / 204; 409 `directory_sync_off` when off or frozen (DELETE of an org mapping also passes while frozen on hosted billing only, since an Every space mapping no longer refreshes; DELETE of a space mapping stays refused while frozen, its resync ignores frozen edits: 409 on self-host, 403 `plan_required` on hosted billing off Business); hosted billing answers `plan_required` on the creates | org admin; audited `mapping.set` / `mapping.remove` with `spaceId: null`. **Pending server implementation (P3 T9/T14)** |
| `GET R.restrictedGroups` | → `RestrictedGroup[]` | org admin |
| `PUT R.restrictedGroup(groupId)` | (no body) → `RestrictedGroup`; 409 `directory_sync_off` when off or frozen | org admin; audited `restricted.set` |
| `DELETE R.restrictedGroup(groupId)` | 204, in any mode (lifts a frozen restriction) | org admin; audited `restricted.remove` |
| `PUT/DELETE R.memberRestricted(id)` `/members/:id/restricted` | (no body) → `Member` | org owner, admin; every install, spaces or not (parity 1); the MANUAL restricted flag, any sync mode (Team, manual and frozen installs); audited `restricted.set` / `restricted.remove`; never lifts a group restriction. Org owners and admins can't be restricted: PUT on one is 400 `restrict_admin` |

Personal spaces are never created, patched, deleted or given members here: 400 `space_personal`.

**"Every space" mappings** (`GroupMapping` rows under `R.orgMappings`): one row per group, applied to every
shared space (including ones created later) and NEVER to a personal space. They
are never expanded into per-space rows: a member's effective role in a shared
space is the read-time max of the space's own rows (manual, sync,
`allMembersRole`) and the org mappings of their groups, surfaced as
`SpaceMember.syncRole` / `groups` and `Space.myRole`. `R.spaceMappings` lists
only per-space rows.

| Schema | Meaning |
|---|---|
| `SpaceSchema` | `SpaceRef + { owner, allMembersRole, myRole, memberCount, artifactCount, createdAt }` (`outsideSharing` dropped until M4) |
| `SpacesQuerySchema` | `{ kind?, cursor?, limit? }` |
| `SpaceCreateSchema` / `SpacePatchSchema` | `{ name, allMembersRole, publicLinks, addMe }` (patch: partial, no addMe; addMe defaults to true: the creator becomes a manual manager, audited `space.member.add` { role: manager }; false adds no row); `SPACE_MANAGER_FIELDS` = name, publicLinks. `name` is `SpaceNameSchema`: C0 controls, DEL, bidi controls (U+061C, U+200E/F, U+202A-U+202E, U+2066-U+2069) and zero-width characters (U+200B-U+200D, U+FEFF) are stripped, then trimmed, 1-80 characters (only such characters: 400), and not "Personal" (trimmed, any case: 400 `space_name_reserved`; `isReservedSpaceName`, `spaceNameReserved(issues)`); `stripNameControls` is the same rule |
| `SpaceMemberSchema` | userId-keyed: `{ userId, user, status, role, source: manual \| sync, manualRole, syncRole, groups: SpaceMemberGroup[], cap, allMembers, restriction }` (`restriction` as `Member.restriction`, null when unrestricted; the detail only for a caller who can manage the space, an uncapped manager or org admin: anyone else gets null and reads `cap`). `allMembers`: the space's `allMembersRole` when it applies to this person, null for guests and capped users (or when none is set) |
| `SpaceMemberGroupSchema` | `GroupRef + { role, via: space \| every }`: one entry per mapping granting `syncRole` (`every` = an Every-space org mapping); a group mapped both ways appears twice |
| `SpaceMembersQuerySchema` / `SpaceMembersPageSchema` | `{ q?, group?, cursor?, limit? }` (strict) / `Page<SpaceMember> + { total }` |
| `SpaceCandidatesQuerySchema` / `SpaceCandidateSchema` | `{ q?, cursor?, limit? }` (strict) / `{ id, email, name, role, restriction: Restriction \| null, spaceRole: SpaceRole \| null }` |
| `SpaceForbiddenDetailsSchema` | `{ target: member \| mapping }` on `space_forbidden` from `R.spaceMember` PUT and `R.spaceMapping` PUT/DELETE (publish/move carry none) |

**Per-row reason line** (UI): built from `manualRole`, `groups[].role`/`via` and
`allMembers`, strongest first, e.g. "Manager by hand, Editor via eng@",
"Viewer via All members"; via `every`: "Editor via eng@ (every space)". A group
mapped both per-space and every space shows only its stronger entry in the
line, never twice. A non-null `cap` still limits access to viewer.
| `SpaceMemberPutSchema` | `{ role }` |
| `GroupMappingSchema` / `GroupMappingPutSchema` | `GroupRef + { role, memberCount, lastSyncedAt }` / `{ role }` |
| `SpaceCanSchema` | `{ manageMappings }`: may add or change mappings. True for org admins, and for the space's managers while `spaceManagerMappings` is on; false on personal spaces. Managers can always list and remove `viewer`/`editor` rows |
| `SPACE_MANAGER_MAPPING_ROLES` | `viewer`, `editor`: the roles a space manager may map |
| `RestrictedGroupSchema` | `GroupRef + { memberCount, createdAt }`. Restricted members (a restricted group or the manual flag) are viewer everywhere: no `allMembersRole`, no create (personal space included), no data writes, on REST, MCP and the data API |

## Artifacts, move and transfer (`hosted/artifacts.ts`, P3)

| Route | Body → response | Rules |
|---|---|---|
| `GET R.artifacts` | `ListQuery` | `scope` adds `space` (needs `spaceId`) and `spaces`; `mine` = personal space; `spaceId` narrows any scope (another user's personal space: 400 `space_personal`; unknown, or a shared space where the caller has no role: 404, never an empty page) |
| `GET R.search` | `SearchQuery` | optional `spaceId`, as the list's |
| `POST R.artifacts` | `PublishInput` (`spaceId?`) | `spaceId` on create only (existing id: 400 `use_move`); default personal space; unknown, another user's personal space, or a shared space the caller can't see: 404; seen but not allowed: 403 `space_forbidden` (also any create by a capped caller); `visibility: "public"` where the space's publicLinks is off: 403 `public_links_off` (echoing it on an already public artifact passes). A visibility change is compare-and-set: a concurrent change or move is 409 `conflict` |
| `GET R.versions(id, before?, wait?)` | | `wait` (ms, a nonnegative integer of at most 16 digits, clamped to the cap, never refused for being large; absent or 0 answers at once; invalid: 400 `bad_request`, path `wait`, reason `invalid`): on the first page (no `before`), while the newest version's body-text search index is still pending (`textIndexed` false), the request is held and answers when that index job settles (indexed, replaced by a newer version, or given up) or after `min(wait, LIMITS.indexWaitMaxMs = 30000)` ms with the then-current list. The access check is the plain read's, run before any hold and again on the read that answers, whether the hold ended or failed; a hold changes nothing |
| `POST R.versions(id)` | `PublishInput` (`expectedVersion?`, `edits?`) | `expectedVersion`: refused with 409 `version_conflict` unless it is the current version (compare-and-set in the version allocation, so of two concurrent publishes with the same value one wins). `edits` (1 to 64 `{old, new}`, with the id, not with content, files, entry, format or language): applied in order to the current version's entry file (html, markdown or code; a pdf or image: 400), other files reused unchanged; a miss or double match: 400 `edit_failed`; always checks the version it read. A settings-only MCP publish with `expectedVersion`: 400 `bad_request` (no version to guard) |
| `PATCH R.artifact(id)` | `ArtifactPatch` | `visibility: "public"` where publicLinks is off: 403 `public_links_off` |
| `POST R.moveArtifact(id)` | `MoveArtifactInput {spaceId}` → `ArtifactSummary` | manager/owner on the artifact (else 404); shared target only (the caller's own personal space: 400 `space_personal`; anyone else's: 404); editor+ in target (else 403 `space_forbidden`). A public artifact moved into a space with publicLinks off becomes `team` in the same batch and its anonymous sockets close (the toggle itself never rewrites or revokes); the returned summary shows `visibility: "team"`. Compare-and-set on the space and visibility read: a concurrent change is 409 `conflict`. Audited `artifact.move` |
| `POST R.transferArtifact(id)` | `TransferArtifactInput {userId}` → `ArtifactSummary` | `level === "owner"` only, personal (else 404; a manager can't); successor active, non-guest, non-restricted (400 `invalid_successor`); former owner keeps an editor share; audited `artifact.transfer` |
| `GET R.members?status=` | `MembersQuery` → `Member[]` | uncapped org owner, admin only, any status (anyone else 404, `active` included; space managers search `R.spaceCandidates`). Comma list, default `active` |
| `PATCH R.member(id)` | `MemberPatch` → `Member` | uncapped org owner, admin (else 404; a capped admin, e.g. a code session outside the verified domains, is 404 on every members route). An org owner or admin target needs the uncapped owner: an admin gets 403 `owner_only` (#475). Ownership changes require an interactive browser session. Only an owner can grant ownership to an active member or admin. An owner may demote a different owner when another active owner remains and the target has no billing responsibility. Enforced in the write: a target promoted to admin mid-request is 403 `owner_only`, nothing changes or is audited |
| `POST R.members` | `MemberInvite` → 201 `MemberInviteResult` | an address whose member was removed: 409 `member_removed` with details `MemberRemovedDetails { userId }` (offer `R.memberRestore(userId)`); a lapsed guest's address (removed when their last share went): 409 `guest_lapsed` (no Restore: a new share brings them back); a member directory sync removed while Google sync is on and a Workspace is connected: 409 `directory_managed` (no Restore: they come back when their Workspace account is restored); nothing is created. Any other existing row: 409 `conflict` |
| `DELETE R.member(id)` | 204 | uncapped org owner, admin (else 404); every install (parity 1): status `removed`, the row stays (authorship, identities, the audit target and personal artifacts too; no hard delete). PATs and agent connections are revoked, sessions end, live sockets close. The removed row refuses every sign-in (Access, Google, email and domain codes) even while shares to the address remain; only a lapsed guest is revived, by a new share (suspension and removal share this rule). On a member directory sync removed, while Google sync is on and a Workspace is connected, it's a 204 that changes nothing, audited `user.sync_managed`. An org owner or admin target needs the uncapped owner: an admin gets 403 `owner_only` (#475). Owners may leave from an interactive browser session when another active owner remains and they do not hold billing. The hosted billing contact must stay an owner. The write checks both |
| `DELETE R.busMachine(id)` | 204; idempotent, also on an already revoked machine of the caller's | the caller's own machine (the uncapped or capped member whose bus it is), any role but guest and only with the bus on: another member's or an unknown id is 404. The row is revoked in D1 first, so its token is refused at once, then its sockets close on their BusHub; if that close fails, 503 `revoke_not_closed` and the machine stays revoked, so a retry is safe (#1291, #1453) |
| `POST R.memberRestore(id)` | (no body) → 200 `Member` | uncapped org owner, admin (else 404), every install (parity 1). An org owner or admin target needs the uncapped owner: an admin gets 403 `owner_only` (#475). A removed member or admin comes back `active` with role `member` (never `admin`), a removed guest as `guest`, the manual restriction kept and the group restriction recomputed for the role they come back with; sessions minted before end, and their old PATs and agent connections stay revoked (they sign in again). Their space roles come back with them: a removal leaves them in place (accepted). A directory deletion is different: it drops their memberships and their address. Personal artifacts not yet transferred come back with them; transfers aren't undone. 404 unknown; 409 `member_active` (not removed); 409 `directory_managed` (directory sync removed them, Google sync is on and a Workspace is connected; stored on the row, so it holds after audit retention sweeps the removal's audit row; with nothing connected nothing syncs, so an admin can restore them); 409 `conflict` (a directory deletion released their address: invite them instead); 409 `guest_lapsed` (a lapsed guest: a new share brings them back). Audited `user.status` (`detail { status: "active" }`, reason `admin_restore`). **Sync revive**: a member directory sync removed comes back by themselves when Google lists the same directory user (same id, never a new account reusing the address: that one gets a new row) active again, under the same rules, their address restored, the group restriction recomputed; audited `user.status` by `sync` (`detail { status: "active" }`, reason `sync_revive`). Only a directory removal is revived, never an admin's; an erased person: 409 `member_erased` (invite them instead) |
| `POST R.memberErase(id)` | (no body) → 204 | uncapped org owner, admin, from an interactive cookie session only (Access, Google or an email code): a PAT or any bearer token is 404 (#1204). An org owner or admin target needs the uncapped owner: an admin gets 403 `owner_only`. Only a removed person with nothing left in their personal space: 409 `member_active` (not removed, so never the caller; the owner; or the row at `OWNER_EMAIL`), 409 `member_owns_artifacts` with `MemberOwnsArtifactsDetails { live, deleted }` (transfer first, trash included). 404 unknown. One guarded batch, every statement re-checking the rules: the address becomes `removed+<id>@invalid`, the name `""`, display name and last seen null, the personal space name `""`, the sync, lapsed, relink and manual restriction flags 0; PATs, agent connection rows, shares to their address, space roles, frozen edits, directory group rows, reserved artifact ids and non-Google identities are deleted, and sessions end. Kept: the row id (authorship), role and dates, the Google identity (so that Google account is blocked on Google sign-in and on sync until an admin resets the Google link with `DELETE R.memberIdentity(id, "google")`, the same caller rules as any reset; then its next Google sign-in or sync makes a new, empty person, and the erased row stays erased with no relink flag; a new Google id at the address is a new person), shares they created, audit rows. Idempotent: an erased row is 204 again with no second audit row. Audited `user.erased` (no detail). Erased rows leave `GET R.members?status=removed`. After erase the address is free: an invite or any email-keyed sign-in the install admits makes a new, empty person; a share created to the address later belongs to whoever holds it next |
| `GET R.memberTransfer(id)` | → `TransferSummary {live, deleted}` | counts only; org owner, admin, on every install (spaces off too); the source rules below (403 `owner_only`, 409 `member_active`) |
| `POST R.memberTransfer(id)` | `TransferInput {to: user\|space, cursor?}` → `TransferResult {moved, remaining, nextCursor}` | On every install; `to.kind: "space"` needs the `spaces` feature (404 without it). Source: a departed (suspended or removed) member, or a guest, active or not (parity 2; moves only that guest's personal artifacts, the guest keeps their role and status). Moves only the artifacts in the person's personal space; ones they made in a shared space stay there. An org owner or admin source needs the owner (#475): an admin gets 403 `owner_only`. Any other active member: 409 `member_active`. The source rules are re-checked in the write: a guest promoted mid-call moves nothing (403 `owner_only` or 409 `member_active`). User target active, non-guest, non-restricted (400 `invalid_successor`); ≤ `TRANSFER_PAGE` (100) per call; repeat with `cursor` until `nextCursor` is null (each call moves the next page still in the departed person's space; the cursor is a continuation marker only, so a forged one moves no more). Into a space with publicLinks off, public artifacts become `team` and their sockets close, and a page is at most 50 so the closes fit one request. The target (and a user target's eligibility) is re-checked in the write: if it changed, nothing moves and the call is 409 `conflict`. One `artifact.transfer` audit row per call (`detail: { moved, teamed, to }`) |
| MCP `list_spaces` | → `{ items: MySpace[] }` | spaces on only (parity 1: without spaces the tool isn't offered, and the MCP instructions and tool descriptions name no spaces, `list_spaces` or `spaceId`). The spaces the caller can publish into: their personal space first, then shared spaces where they are editor or manager; empty for a capped caller |

Accepted disclosure: `scope=space` (or any `spaceId`) naming another user's personal space returns 400 `space_personal`, not 404, so it reveals that the id is a user's. Accepted because ids are random and already visible to members on Members (a personal space's id is its owner's user id).

## Directory and audit (`hosted/directory.ts`, P3)

| Route | Response | Who |
|---|---|---|
| `GET R.directory` | `SyncStatus` | org owner, admin |
| `POST R.directoryDisconnect` `/directory/disconnect` | 200 `SyncStatus` (`binding` null, `state` `never`): revokes the Google grant (best effort; a failure is audited `revoke_failed` and the disconnect still completes), deletes the binding, tokens and any pending consent, and stops sync. Synced memberships stay exactly as they are (`directory_members`, `source: "sync"` space rows, `restricted_sync`, Every-space roles), as in frozen mode: nobody loses access. During a `customer_mismatch`, `state` stays `customer_mismatch` and synced users stay denied until an owner reconnects and confirms. Nothing connected: 200, no change (idempotent). Each active owner with a current address is emailed | the org owner in an interactive cookie session (CSRF): Cloudflare Access, Google or an email code; a member, an admin, any PAT or grant: 404. Late tokens (committed after the reads) are revoked too, audited `{ outcome: "revoke_late", token: "live" \| "pending", revoke }`. Audited `directory.disconnect` `{ outcome: "disconnected", revoke, pendingRevoke?, mismatchKept?, notified }` |
| `DELETE R.directory` | 204: the same disconnect as `POST R.directoryDisconnect` | same |
| `GET R.directoryGroups` | `DirectoryGroupsQuery` → `Page<DirectoryGroup>` (group picker) | org admin |
| `GET R.directoryConnect` | 302 to Google consent | org owner |
| `GET R.directoryCallback` | 302 `/settings/directory` (consent and binding stored, `SyncStatus.state` `pending_confirm`; nothing linked yet) or `?error=DirectoryConnectError` | OAuth |
| `POST R.directoryConfirm` `/directory/confirm` | 200 `SyncStatus`: runs the binding pass (links and creates members). 404 when nothing is pending; 409 `conflict` when the confirmation expired (24 h after consent; the token and binding are then dropped) | the owner who connected, still org owner; anyone else 404. Audited `directory.connect` |
| `POST R.directoryCancel` `/directory/cancel` | 204: drops the pending token and binding | same as confirm. Audited `directory.disconnect` |
| `POST R.directorySync` | 202 `SyncStatus` ("Sync now") | org owner |
| `POST R.directoryHeldConfirm(groupId)` | 202 `SyncStatus` | org owner |
| `POST R.directoryHeldSnooze(groupId)` `/directory/held/:groupId/snooze` | Body `HeldSnoozeInput` `{ reason?: string }` (optional; no body is `{}`; at most 1000 characters raw, cleaned to one plain line of at most `HELD_SNOOZE_REASON_MAX` (200) code points, empty: none). 200 `SyncStatus`: that group's `HeldSweep` carries `snoozedUntil` (now + `HELD_SNOOZE_MS`, 30 days) and `snoozeReason`, and stops counting in `Me.instance.directory.heldSweeps`. Visibility only: the held removals stay held (never applied, never reverted) until the owner applies them (`R.directoryHeldConfirm`, which ends the snooze), the group's member list changes or the same list is held for another reason (the next whole read ends the snooze at once and judges the sweep afresh: still over the line, it is held again, unsnoozed), or `snoozedUntil` passes (shown unsnoozed from that instant; the next alarm ends it). Other groups' sweeps are untouched. Snoozing a snoozed hold renews it. A disconnect drops every snooze. 400 `bad_request` (body); 403 `plan_required` / `plan_read_only` (hosted, a plan lock, as for a confirm; a cancel is a removal and passes); 409 `directory_sync_off` (frozen or off); 409 `conflict` (no sweep hold for the group, an unreadable group, or a hold not re-read since #412 shipped) | org owner (a capped session is refused); anyone else 404. Audited `directory.sweep.snoozed` `{ until, renewed }` (the reason text is not audited) |
| `DELETE R.directoryHeldSnooze(groupId)` | 200 `SyncStatus`: cancels the snooze ("Cancel snooze"); no snooze: no change, no audit row. Any mode | same. Audited `directory.sweep.unsnoozed` `{ why: "owner_cancel" }` |
| snooze ends (#412) | `directory.sweep.unsnoozed` `{ why }`, `HeldSnoozeEndSchema`: `group_changed`, `expired` and `released` (the hold itself ended, or the group became unreadable) by the `system` actor; `applied` and `owner_cancel` by the owner | |
| `GET R.audit` / `R.auditExport` | `Page<AuditEvent>` / NDJSON | org owner, admin. Export takes `?cursor` and returns at most 5000 events (10 pages of 500) per request, newest first; when more remain, header `X-OA-Next-Cursor` (`AUDIT_NEXT_CURSOR_HEADER`) holds the cursor for the next request |

Audit retention: events are kept 400 days (`AUDIT_RETENTION_MS`), hosted and
self-hosted alike. The daily cron deletes older rows, oldest first, at most
5000 per run (5 statements of 1000 through `audit_events_at_idx`); a larger
backlog finishes on later days, so an event can outlive 400 days until it
does. `GET R.audit` and the export never return what was deleted; an export
cursor stays valid (rows past it may be gone). The deletion itself is not
audited; the cron logs `audit_swept` with the count only.

**Break-glass.** During `customer_mismatch`, only a directory-bound owner
protected from offboarding can use recovery. This is the last active owner
or, on hosted, the resolved billing contact while still an active owner.
An unresolved contact grants no extra exemption. The server rechecks each
request. A forced Google sign-in with a verified domain and both issuance
and authentication within 10 minutes allows only `GET R.directory`,
`GET R.directoryConnect`, `GET R.directoryCallback`, `POST R.directoryConfirm`,
`POST R.directoryCancel` and `POST R.directorySync`. A protected owner with
a valid session that lacks that fresh proof gets 401 `reauth_required`.
Other synced users stay signed out, including other co-owners.

| Schema | Meaning |
|---|---|
| `SyncStatusSchema` | `{ mode, binding, healthy, state, unhealthySince, lastSuccessAt, lastError, nextRunAt, staleAt, alertedAt, customerMismatch, held }` |
| `DirectoryBindingSchema` | `{ provider, customerId, domain, connectedBy, connectedAt }` |
| `SyncStatusSchema` pending fields | `pendingCount: number \| null` (active in-domain users the pass would link or create, over at most one page of 500), `pendingCountCapped: boolean` (true: show "500+"), `pendingExpiresAt: string \| null` (ISO, consent + 24 h). Set only while `state` is `pending_confirm` (`SyncState` gains `pending_confirm`). Defaults `null` / `false` / `null` when absent, so a payload from before the confirm step still parses |
| `SyncStatusSchema.pendingCustomerChange` | `{ previous: { customerId, domain: string \| null }, next: { customerId, domain } } \| null`, optional (absent from older servers). Set only while `state` is `pending_confirm` and the consent is for a different Google Workspace than the one a disconnect during `customer_mismatch` removed (a tenant change). Show "This connects a different Google Workspace than before"; `previous.domain` null: say "the previous Workspace". Users bound to the previous Workspace don't carry over: confirm suspends them and unbinds their Google identity (sessions, PATs and grants end), so they stay refused at Google sign-in and stay signed out after the new binding lifts the customer_mismatch state. Protected owners (see Break-glass) keep their status, sessions and PATs. Their Google identities are unbound too, so the new directory never checks them. Confirm audits `directory.connect` `{ outcome: "confirmed", customerId, previousCustomerId? }` |
| `HeldSweepSchema` | `GroupRef + { wouldRemove, members, since, snoozedUntil, snoozeReason }`; `snoozedUntil` and `snoozeReason` are null unless snoozed (defaulted: absent from older servers); `snoozeReason` is the org owner's only: null in an admin's `GET R.directory` |
| `DirUserSchema` | `{ id (= Google sub), primaryEmail, suspended, deleted }` |
| `DirectoryGroupSchema` | `{ groupId, email, name, memberCount }` |
| `DirectoryConnectErrorSchema` | `not_super_admin \| domain_mismatch \| customer_mismatch \| scopes \| denied \| expired \| failed` |
| `AuditReasonSchema` | why a status changed: `directory_suspend \| directory_unsuspend \| directory_delete \| directory_new_id \| directory_stale \| admin_suspend \| admin_remove \| owner_leave \| admin_restore \| sync_revive` |
| `AuditActionSchema`, `AuditEventSchema` | audited actions (incl. `auth.signin`, `auth.method_removed` (`detail { provider }`, never the subject), `artifact.share`/`unshare`/`visibility`, `artifact.delete`/`undelete` (only when the row changed) and `artifact.purge` (system actor, by the trash sweep), `space.public_links`, `space.admin_self_add`, `restricted.set`/`restricted.remove`, `directory.break_glass`, `directory.sweep.snoozed`/`directory.sweep.unsnoozed` (#412), `user.status` with `reason` and `detail { status }`, written only when the status changes, `user.role`, `user.sync_managed` (`detail { status }`: an admin's `DELETE R.member(id)` on a member directory sync removed, while sync manages the install; nothing changes), `user.erased` (an admin's `POST R.memberErase(id)`; no detail), `user.readmitted_by_sync` (#1146: actor sync, target the new row, `detail { previousUserId }`, ids only: directory sync created a new row at the address of a removed person it could not match by Google id; written in the batch that creates the row, only when it does), `user.revive_blocked` (#1145: actor sync, target the row sync removed, `detail { holderUserId }`, ids only: Google lists that directory user active again but another row holds the address, so sync can't revive them; written once per holder. To bring them back, an admin removes, then erases the holder, and the next sync revives them)) and the event row (target types add `group`, a Google group id) |

## Error codes (appended to `ERROR_CODES`)

These are the names P2 and P3 use; the contract wins. There is no
`space_publish_forbidden` (it is `space_forbidden`) and no `forbidden_identity`
(identity conflicts are the `identity_conflict` sign-in redirect error).

| Code | Status | Meaning |
|---|---|---|
| `space_forbidden` | 403 | publish or move into a space you can't publish to; any create by a capped caller; a member or mapping change your role can't make (details `{ target: member \| mapping }`). UI copy (space managers only; admins are never refused this): `member` "Only an admin can make someone a manager." (also when a manager tries to change or remove another manager); `mapping` "Only an admin can make a group a manager." |
| `space_personal` | 400 | a personal space as a move/transfer target or a spaces-route target |
| `space_not_empty` | 409 | delete a space that still holds artifacts (trash counts) |
| `public_links_off` | 403 | make an artifact public in a space whose publicLinks is off |
| `use_move` | 400 | `spaceId` on publish to an existing artifact |
| `version_conflict` | 409 | publish with `expectedVersion` (or `edits`, which takes the version it read) when the artifact's current version differs; details `{ currentVersion }`; nothing is published (#1216, #1540) |
| `edit_failed` | 400 | publish with `edits` where an `old` is not found or found more than once in the text at its step; details `{ index, reason: "not_found" \| "ambiguous", count }`; nothing is published (#1540) |
| `stale_cursor` | 409 | get_artifact with a `cursor` whose page, version, path, view, find or content is no longer the one it was issued for, including unsaved edits in a live doc (#5664): read again without the cursor |
| `revoke_not_closed` | 503 | `DELETE R.busMachine(id)` where the revoke landed in D1 but the bus hub could not close the machine's open connection: the machine is already revoked and cannot reconnect, and a repeat closes the connection (#1453). Nothing else answers it |
| `use_edit_doc` | 400 | publish with content, files or edits to an existing doc (#1100): a doc changes through `edit_doc`, never a whole rewrite; nothing is published |
| `docs_need_paid` | 400 | legacy error code retained for compatibility with older clients; current instances offer Docs on every plan and do not emit this error |
| `docs_unavailable` | 400 | creating or changing a doc (publish with format `doc`, `edit_doc`, save or restore a doc version) while docs are not available on the instance (#1100): the message names the next step; nothing is changed |
| `invalid_successor` | 400 | transfer target isn't an active, non-guest, non-restricted member |
| `member_active` | 409 | member transfer on an active non-guest member |
| `directory_sync_off` | 409 | mapping or restricted-group change while sync is off or frozen (also Sync now); hosted billing answers `plan_required` instead |
| `turnstile_required` | 400 | code request with no Turnstile token while Turnstile is configured |
| `turnstile_failed` | 403 | Turnstile token rejected |
| `code_unavailable` | 503 | code sign-in can't run: `SESSION_SECRET` is under 32 characters, so the code keys can't be derived, or the `RL_AUTH` rate-limit binding is missing |
| `storage_unavailable` | 503 | Cloudflare D1 or KV failed on this request, with `Retry-After`. Not a bug in the request: try again. Any other unexpected failure stays `internal`. The server has already retried reads (a few tries, bounded in time); it never retries a write. A 503 on a write doesn't say whether the write applied: clients, AI agents through MCP included, should only auto-retry a write that carries a request id, so a repeat is a no-op. A write without one may have happened: read before retrying |
| `reauth_required` | 401 | break-glass routes need a fresh Google sign-in |
| `break_glass_required` | 401 | `GET R.me` for a protected owner refused by a directory customer_mismatch; details `{ fresh }` (see Sign-in) |
| `space_name_reserved` | 400 | `POST R.spaces` or a `PATCH R.space(id)` rename to "Personal" (trimmed, any case); details `{ field: "name" }`, message `SPACE_NAME_RESERVED_MESSAGE`. Existing spaces with that name are left alone |
| `invite_unreachable` | 400 | `POST R.members` for an address no offered sign-in method could ever admit (e.g. outside AUTH_DOMAINS with email codes only, or Google off and codes off); nothing is created. Details `InviteUnreachableDetails` `{ field: "email", reason: "outside_domains" \| "no_sign_in_method" }`, message `INVITE_UNREACHABLE_MESSAGE[reason]` (outside_domains: "This address can't sign in to this workspace. Share artifacts with them as a guest instead."). An existing row is still 409. Access installs never refuse |
| `restrict_admin` | 400 | `PUT R.memberRestricted(id)` on an org owner or admin |
| `member_removed` | 409 | `POST R.members` for an address whose member was removed; details `MemberRemovedDetails { userId }`: offer `R.memberRestore(userId)` |
| `directory_managed` | 409 | `POST R.memberRestore(id)` on a member directory sync removed while Google sync is on and a Workspace is connected (the next sync would remove them again), or `POST R.members` for that member's address. UI copy: "Removed by your Google Workspace. They come back if their Workspace account is restored." |
| `guest_lapsed` | 409 | `POST R.memberRestore(id)` on a lapsed guest, or `POST R.members` for a lapsed guest's address (removed when their last share went): a new share brings them back instead |
| `member_owns_artifacts` | 409 | `POST R.memberErase(id)` while anything is left in their personal space, trash included; details `MemberOwnsArtifactsDetails { live, deleted }`: transfer first |
| `member_erased` | 409 | `POST R.memberRestore(id)` on an erased person: invite them instead |
| `erase_in_progress` | 409 | `POST R.memberErase(id)` purged one bounded batch of a removed person's Memory and more is left: call it again until 204. Also `POST R.memberRestore(id)` once their erase has begun |
| `owner_only` | 403 | an admin (or a capped owner) acting on an org owner or admin: `PATCH`/`DELETE R.member(id)`, `DELETE R.memberIdentity(id, "google")` (#475). Admins keep managing members and guests |
| `directory_mapping_off` | 403 | a space manager (not an org admin) adds or changes a space mapping (PUT) while `Settings.spaceManagerMappings` is off; list and DELETE stay allowed |
| `managed_by_org_mapping` | 409 | `DELETE R.spaceMember` on a member whose only role here is an Every space group's, or a `PUT R.spaceMember` below that role (sync live or frozen). Details `ManagedByOrgMappingDetails { userId, everyRole }`. Message: "This role comes from an Every space group. Change it in Settings › Spaces › Every space." |
| `member_synced` | 409 | `DELETE R.spaceMember` on a synced-only row while sync is live. UI copy: "This person comes from a Google group. Remove them from the group in Google, or change their role here." |
| `unsupported_format` | 400 | publish (`R.artifacts`, `R.versions`, MCP `publish_artifact`) with no `format` whose entry name implies none (`inferFormat` returns `image` for `.png`, `.jpg`, `.jpeg`, `.gif`, `.webp`, `.svg`, and `code` only for known text: the `LANGUAGES` keys, `PLAIN_TEXT_EXTENSIONS`, Makefile, Dockerfile; else null) and whose bytes aren't UTF-8 text. When the name implies none but the bytes are text (a `LICENSE`, `.gitignore`), the publish goes ahead as `code`, language `"text"`. Details `{ path, reason: "no_viewer" }`; message `UNSUPPORTED_FORMAT_MESSAGE`. A HEIC/HEIF entry (named `.heic`/`.heif`, or an ISO BMFF `ftyp` at byte 4 with brand `heic`, `heix`, `hevc`, `heim`, `heis`, `mif1` or `msf1`) is refused whatever the `format`: details `{ path, reason: "heic" }`, message `HEIC_MESSAGE`. Nothing is written or consumed |
| `invalid_anchor` | 400 | `POST R.comments` with an anchor that fails its schema (or a pin `contentHash` outside `[A-Za-z0-9_-]{1,128}`); details: the issues (#682) |
| `invalid_body` | 400 | a comment body empty after trim, or over 2,000 characters (#682) |
| `anchor_not_in_version` | 422 | a version that does not exist, or an html version with no entry file (#682); a quote the html does not show is accepted with its prefix and suffix kept from the live page, at most 32 characters each side; no block hint (#1735) |
| `comments_off` | 403 | any comments route on an artifact whose `comments` setting is off (#682) |
| `forbidden` | 403 | a comment route the caller may open but not take: editing another's comment, deleting without being the author or an editor, any comments route from an embed (#682) |
| `binary_entry` | 400 | the entry's content doesn't fit its format (`sniff.ts` `checkEntry`, first 8 KB): for `code`, `markdown` and `html` the bytes decide: UTF-8 text (no NUL, valid UTF-8) passes whatever its first bytes or declared upload type. Bytes that fail are refused with reason `binary` (a known signature), else `content_type` (an upload declared `image/*` other than svg, `audio/*` or `video/*`; `application/octet-stream` claims nothing), else `not_text`. A `pdf` must start with `%PDF` (`not_pdf`). An `image` must carry its extension's signature (JPEG `FF D8 FF`, PNG, `GIF87a`/`GIF89a`, WebP `RIFF....WEBP`; else `not_image`, also for an entry with no image extension), an `.svg` must be UTF-8 text with an `<svg>` root (`not_svg`), and an upload's declared type must be the extension's (`content_type`; `application/octet-stream` claims nothing). An `image` publish with more than one file is 400 `bad_request` `{ path: "files", reason: "image_single_file" }`. Details `{ path, reason }`. An uploaded entry costs one R2 range read. Nothing is written or consumed |

## Self-serve billing (`hosted/billing.ts`, post-M1)

Hosted only (`HOSTED=1`). Self-hosted installs keep `TIER`/`FEATURES` and
never carry a plan. The install reads its tier from oa-<p>-billing through
the platform's BillingGate (`ctx.props.BILLING`) on the scheduler's 2-min
tick and on demand (an owner's or admin's `GET R.me`, at most once a minute),
and caches the last good answer (never an older `version`).

Which tier applies (in this order):
1. The BillingGate is present: the billing tier (the cached answer). The last
   good read holds for 7 days (`PLAN_STALE_MS`; a good read of an older
   version counts as reachable but never applies its tier), then read-only.
   Nothing read yet: the provisioned `TIER`, else free.
2. No BillingGate (before Platform's #849 is deployed, or a context without
   it): no billing enforcement from billing itself: never
   `billing_unreachable`, no 7-day clock, nothing recorded. The cached answer
   when there is one (never upward to the provisioned `TIER`), else the
   provisioned `TIER`.
3. Hosted with no `TIER` and nothing cached, gate or not: free (solo, the
   trial allowed) until the first good read, never unenforced.

Features (`Me.instance.features` and every check) follow that tier at read
time through `TIER_FEATURES` (the trial, solo and free report the trial's, Team's; hosted
adds `usage_off`), not the provisioned `FEATURES`. `Me.instance.tier` is the
same tier (null for solo and free). Business to Team swaps `sync_google` for
`sync_frozen`: the binding and synced rows stay, sync stops (hand edits and
removals apply under sync frozen, which includes hosted Team). On a hosted
plan other than Business, the routes that read or create sync (status read,
connect, callback, confirm, Sync now, groups, held confirm and snooze, and
mapping or restricted-group creates) answer 403 `plan_required` "Directory
sync is on the Business plan."; removals pass (disconnect, cancel a pending
connect, cancel a snooze, delete an org mapping or a restriction). Self-host is
unchanged. The dashboard hides Directory for frozen hosted plans (OA
Frontend's #2134); `Me.instance.directory` still reports `state` for owners.
Every kick,
feed and RPC hands DirectorySync the effective directory mode (frozen while
locked too), so its alarm calls nothing and fails nothing (no
`transport_no_feed`, no session cap, no alert) until the tier brings
`sync_google` back. No transition deletes anything.

`Me.instance.billing` (`PlanView`; not `plan`, which is the Workers plan):
`{ tier, status, trialEndsAt, soloTrialEndsAt?, graceUntil, hasCustomer?, creatorsThisMonth?, readOnly, reason? }`.
`tier` solo | free | trial | team | business (free is the pre-Solo value: hosted billing that predates Solo still answers it, with today's rules, and the hosted half moves billing to answer solo); `status` active | past_due | lapsed |
suspended. Everyone gets `tier`, `readOnly`, `reason`. `status`,
`trialEndsAt`, `soloTrialEndsAt`, `graceUntil` (ISO) and `creatorsThisMonth`
go to the org owner and admins only, the plan cap included; everyone else gets
null and no count. `trialEndsAt` is the Team trial's alone (a Solo row
with one is a used Team trial); `soloTrialEndsAt` is the Solo 30-day
trial's end, optional, absent when billing's answer predates it.
`hasCustomer` (boolean, optional) says whether billing has a Stripe customer
for the instance (a provisioned or comped plan has none, so no portal): owner
and admins only, the plan cap included; absent for everyone else and when
billing's answer predates it (unknown: the dashboard keeps Manage billing).
`yearlyTeamBusiness` (boolean, optional): billing sets it true when yearly Team
and Business prices are configured in this environment; absent or false hides
yearly Team and Business in the dashboard. Owner and admins only, like
`hasCustomer`; billing's `GET /tier` answer carries it and the server passes it on.
`soloCheckedOut` (boolean, optional): billing sets it true once a Checkout has put
a card on file for a Solo still in its free days (D1 `solo_checked_out`); the
dashboard then shows Manage billing and the first charge date instead of Pay.
Absent or false: Pay stays. Owner and admins only, like `hasCustomer`.
`cancelsAt` (ISO string or null, optional): when a scheduled cancel (cancel at
period end) takes effect, from billing's `cancelsAt` (ms). null or absent: none.
Owner and admins only. While it is in the future the dashboard shows an "Ends <date>"
pill and a warning, and keeps Manage billing so the plan can be resumed.
`interval` ("month" | "year" | null) and `renewsAt` (ISO string or null), optional:
the interval a paying subscription bills on and when the current period ends and
the next charge is due; from billing's `interval` and `renewsAt` (ms), `renewsAt`
null while a cancel is scheduled. The Price row shows "$50 a year, renews Dec 1,
2027" for a paid plan, or a Solo with `soloCheckedOut`, when both are set. Owner
and admins only.
`overageDue` (`{ amountCents, months }`, optional): the extra-creator charges
that failed and are unpaid (#2246), total in cents and months as `YYYY-MM`,
oldest first. Billing sends null for none; the server passes it on only when
present, owner and admins only. A notice only: it never moves tier or access.

| State | What it does | `reason` |
|---|---|---|
| solo or free, active, or past_due within `graceUntil` | one person and their agents ($5/month or $50/year after a 30-day no-card trial). Team features answer `plan_required`; the first invite passes while the Team trial never ran and starts the 30-day trial. Billing MUST report a Solo whose 30-day trial ended with no card as status `lapsed` | `solo` |
| solo lapsed, or solo past_due past grace | **view-only** for everyone, the org owner included (lock mode `viewOnly`, `readOnly: true`): publishing (a new artifact or version, REST and MCP) and live-data writes (artifact data set, update, delete, anonymous visitors too), uploads for a new artifact, restoring a version, and runtime storage writes (PUT and DELETE) answer 403 `plan_read_only`; team features answer `plan_read_only` too, and the Team trial does not start. Every read, sharing and visibility, the owner's and admins' billing POSTs, revoking tokens and machines, and profile edits keep working. Non-owners carry the `plan` cap as under solo (so a member's other writes, comments included, are refused); the owner has no cap, and the lock binds them for publishing and live-data writes | `solo_unpaid` |
| trial (until `trialEndsAt`), team, business, past_due within `graceUntil` | today's behaviour | none |
| trial ended, lapsed, past_due past grace, suspended | read-only (`readOnly: true`): team features answer `plan_read_only` | `trial_ended`, `lapsed`, `payment_failed`, `suspended` |
| billing unreachable over 7 days (`PLAN_STALE_MS`) | read-only; never falls back upward | `billing_unreachable` |

Under free or read-only: everyone but the org owner is read-only (`Me.auth.cap`
`"plan"`, `readOnly: true`; reads are kept; an agent can connect, with the same rules: reads plus sharing, every other write refused); the owner
keeps their personal artifacts and loses the team features: invites, shared spaces (create, settings, members, mappings, publishing and
writing in them), moves and transfers, directory connect, sync now, a held
group's confirm and restricted groups, and (free only) a promotion or a
reactivation through `PATCH R.member` (a demotion passes). While
read-only, anonymous live-data writes stop too. Sharing is free on every plan
and under every payment lock (not `suspended`, an operator's stop: there new
shares, visibility changes and a capped member's agent are refused, and only
removing a share passes): sharing an artifact, unsharing it and changing its
visibility pass, for the owner and for a plan-capped member on their
own artifacts (a mechanism to make OA viral). Removals (a member, a
demotion while read-only) always pass. Nothing is ever deleted. The plan
cap hides the trash (as any cap does).

The owner and admins can always pay and see their instance: the billing
routes, Me's billing details, and the admin reads (`GET R.members`,
`GET R.directory`, `GET R.audit`, `GET R.auditExport`) pass under the plan
cap (`GET R.settings` is open to every member, capped or not).
Their writes stay capped. A member of a locked team is read-only and has no
billing access.

Free-tier caps (configuration; each OFF until set, positive integers):
`FREE_STORAGE_BYTES` (stored content per instance: every version of every
live artifact, history included, each distinct blob once (an inline file by
its content digest, an upload by its key), trashed artifacts excluded),
`FREE_DATA_DOCS` (live-data docs per artifact), `FREE_DATA_DAILY_WRITES`
(live-data writes per artifact per UTC day), `FREE_DATA_DAILY_WRITES_TOTAL`
(live-data writes per install per UTC day, across all artifacts: data
writes, per-viewer storage writes and the owner's data reset; a single D1
counter row, read and bumped only while the cap is on. Viewer-level and
anonymous writes are refused once today's total reaches 80% of the cap;
editor level and above may write up to the full cap; `max` in the error is
the bound that applied. A write refused after it is counted (429,
too_large, a bad body) still counts.) On the free tier only, past one:
403 `plan_limit`, details `PlanLimitDetails { tier: "solo", limit, max }` (a server from before Solo sent tier "free", still accepted)
(`limit` storage_bytes | data_docs | data_daily_writes | data_daily_writes_total).

A creator (the bill) is a user who published a version, or wrote live data
at editor level or above, in the UTC month, by any credential (an agent
counts for its owner). Restores, moves, transfers, renames, storage, viewer
and anonymous writes never count.

Routes, the org owner or an admin only (the plan cap included; else 404; 404
off hosted):
`POST R.billingCheckout` `BillingCheckoutInput { tier: solo | team | business, interval?: month | year, seats?: integer 1..10000 }` (interval required for solo, optional for team and business, where absent means monthly; seats required with interval year; refused (400) with month, with no interval, and for solo) →
`BillingUrl { url }` (Stripe Checkout); `POST R.billingPortal` → `BillingUrl`
(Customer Portal); `POST R.billingUsage` → `BillingUsage { month, count }`.
503 `billing_unavailable` when billing can't be reached. `POST R.billingPortal`
answers 409 `no_billing_customer` when billing has no Stripe customer for the
instance (billing's 409 `no_customer`; no other route or status maps to it). Billing's 503
`{ error: "retry" }` (Stripe still running the same idempotent request) is
retried once, with the same signed body, after a short backoff. Checkout
sends billing `{ install, ts, plan }`, plus `interval` and `seats` when the body had them, unchanged, and, for monthly Team and Business (no interval, or month), `creators`: the instance's own creator count for the current UTC month (0 or more), counted by the server and never taken from the body (a body with `creators` is 400). Monthly Team and Business bill per creator (#2123): the subscription starts at that count (billing bills at least 1), and each closed month's usage report sets the quantity to that month's count, with no proration, so each invoice bills the previous month's creators. The billing service maps solo+month and solo+year to the Solo prices (hosted half, #1568). A yearly Team or Business plan prepays `seats` creators; extra creators bill as overage at the monthly price ($10 per creator for Team, $25 for Business; Team and Business prices are per creator) (decided 2026-11-11). Checkout and Portal
depend on Platform's billing routes (#849 gate allowlist for `POST /checkout`
and `/portal`); until those ship they answer 503 `billing_unavailable`.

Errors: `plan_required` (403) and `plan_read_only` (403), details
`PlanRefusalDetails { tier, reason }`; `plan_limit` (403), details
`PlanLimitDetails`; `billing_unavailable` (503); `no_billing_customer` (409). Mocks:
`createHostedMock({ billing, billingDown })`.

## Test hooks (`hosted/test-hooks.ts`, types only)

| Name | Meaning |
|---|---|
| `TEST_HOOKS` | paths `/__test/session`, `/__test/otp/latest`, `/__test/oauth-client`, `/__test/audit` |
| `TestSessionInputSchema` / `TestSessionResultSchema` | `{ email, role, spaces?: {spaceId, role}[] }` → `{ cookie }` (a real session, `p: "test"`). `spaces`: at most 20, each `spaceId` matching `test-[A-Za-z0-9_-]{1,59}`; a missing space is created (shared). Refused (404, nothing written): any other id, a personal or deleted space, or a space with a member outside `TEST_DOMAIN` |
| `OtpLatestInputSchema` / `OtpLatestResultSchema` | `{ email, wait?: ms }` → `{ code }` (404 when none). `wait` (0 to 60000, server-capped at 8000) holds the request while the send is `pending` and answers the moment its outcome is final, or at the bound with the then-current answer; absent or 0 answers at once |
| `OAuthClientHookResultSchema` | `{ clientId, accessToken }` |
| `TestAuditInputSchema` / `TestAuditResultSchema` | `{ since }` (ms epoch, integer ≥ 0) → `{ events: { action, at, actorId, targetId, detail }[] }`: `test_hook.*` audit rows only (enforced in SQL: `actor_kind = 'test_hook'` and the `test_hook.` action prefix), `at >= since`, newest first, at most `TEST_AUDIT_LIMIT` (200). Read-only; the call is audited `test_hook.audit` after the read, so it appears in the next read. `GET R.audit` is unchanged and still lists no `test_hook` row |
| `HealthzSchema` | `/healthz` `{ ok, plan, version, testHooks?, installId?, recall? }`: `recall` is `hybrid` when meaning matching for `list_user_decisions` q searches is available, else `keyword` (older servers omit it). `installId` only when the hosted install has a non-empty trimmed `INSTALL_ID` (opaque, non-secret, last key; self-host omits it). It proves routing, not authenticity: never use it as an authorization signal. `testHooks`: true only on staging installs. Prod is built separately (the staging bundle is never promoted) and the release asserts `testHooks: false` |
| `TEST_HOOKS_ALLOWED` | **build-time guard**: false unless the bundler defines `__OA_TEST_HOOKS_ALLOWED__` as true (test and staging wrangler `define` only). The release template defines it as `false` explicitly, so hooks need this AND `TEST_HOOKS=1` with a 32+ char key. The release check is behavioural: the release bundle with `TEST_HOOKS=1` plus a key answers 404 on every hook path |

## Mocks (`@oa/shared/mocks`)

`createHandlers({ hosted: true | HostedMockOptions })`, off by default (existing
FE tests unchanged). Options: `mode`, `providers`, `turnstile`, `tier`,
`directory`, `unhealthy`, `unhealthyState`, `breakGlass` (`"fresh" | "stale"`: `GET R.me` answers 401 `break_glass_required`), `features` (`guests_read_only` ignored), `guestShares` (parity 2: that many guests `guestN@outside.example`, each an editor share on the caller's "Landing page"), `guestOwners` (parity 2: that many guests `ownerN@outside.example`, each owning one live personal artifact; `R.memberTransfer` moves it with no suspension). With either set, `mode` defaults to `"access"`; on an Access-only mock where `guests_read_only` is on (not `selfHosted`), any non-guest caller sees `Me.notices.guestShares` (their own artifacts) until `POST R.noticeDismiss("guest_shares")` (per user; 404 for a guest), and the uncapped owner sees `Me.notices.guestSummary` until `R.noticeDismiss("guest_summary")` (404 for anyone else). On a `selfHosted` mock, `Me.notices` is absent. `R.memberTransfer` follows the server's source rules (403 `owner_only`, 409 `member_active`). Store:
personal space per member, Engineering (caller manager, allMembersRole viewer,
"Meeting notes" lives there), Exec (caller viewer, publicLinks off), Clients
(admin view); groups `gEng01`, `gExec02`, `gSales03`, `gCon04` (restricted
"Contractors", member Dan: `cap: "restricted"`, no allMembersRole); a suspended
member Carol with `{ live: 2, deleted: 1 }` to transfer; a held sweep
(`gSales03`); `can` from `artifactCan` on every request; `public_links_off`
on PATCH and publish; the publish format guard (`unsupported_format`, `binary_entry` for inline entries; uploaded entries pass); `owner_only` when an admin changes, removes or resets
the Google link of the owner or an admin (`actAs: "admin"`; Erin is the seeded
admin); `Settings.spaceManagerMappings` (default on, PATCH
admin-only and audited); space managers map `viewer`/`editor` only (never over a manager row); org
mappings (none seeded) merge into shared spaces at read time, never personal. Code flow: `HOSTED_MOCK_CODE` (`24681357`) verifies the last
requested address; 5 wrong tries expire it; 6+ requests per address 429.
Verify signs the mock in as that address (member for `MOCK_DOMAIN`, else a
read-only guest).
