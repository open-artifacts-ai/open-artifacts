import { z } from "zod";

export const ERROR_CODES = [
  "bad_request",
  "validation_error",
  "unauthorized",
  "insufficient_scope",
  "csrf",
  "not_found",
  "conflict",
  "too_large",
  "rate_limited",
  "quota_exceeded",
  "storage_unavailable",
  "capability_denied",
  "data_editors_only",
  "read_only_impersonation",
  "no_support_access_grant",
  "internal",
  // Hosted M1 (packages/shared/HOSTED_CONTRACT.md).
  "space_forbidden",
  "space_personal",
  "space_not_empty",
  "sealed_folder",
  "folder_name_taken",
  "folder_add_owner_only",
  "folder_too_deep",
  "folder_cycle",
  "folder_too_large",
  "preview_stale",
  "confirm_in_app",
  "move_needs_share_right",
  "parent_in_trash",
  "in_folder",
  "public_links_off",
  "use_move",
  "invalid_successor",
  "member_active",
  "directory_sync_off",
  "turnstile_failed",
  "turnstile_required",
  "code_unavailable",
  "reauth_required",
  "restrict_admin",
  "directory_mapping_off",
  "member_synced",
  "managed_by_org_mapping",
  "owner_only",
  "members_only",
  "admins_only",
  "break_glass_required",
  // Publish format guard.
  "unsupported_format",
  "binary_entry",
  "space_name_reserved",
  "invite_unreachable",
  // Member restore (parity 1).
  "member_removed",
  // Sharing outside the instance (#2590).
  "outside_sharing_off",
  "directory_managed",
  "guest_lapsed",
  // Member erase (#1204).
  "member_owns_artifacts",
  "member_erased",
  "erase_in_progress",
  // Runtime data query.
  "cursor_stale",
  "query_too_large",
  // Collaboration suite: follows (#1292).
  "follow_limit",
  // Notifications v1 (#2512).
  "later_used",
  "push_unavailable",
  "login_unavailable",
  "mutes_full",
  // A must-link agent session sent a write with no link proof (#3593): retry.
  "not_linked",
  // Self-serve billing (hosted/billing.ts).
  "plan_required",
  "plan_read_only",
  "plan_limit",
  "billing_unavailable",
  "no_billing_customer",
  "subscription_exists",
  "quote_mismatch",
  // Hosted Built-in Agents credit metering (#5212).
  "hosted_ai_credits_exhausted",
  // Referral invites (open-artifacts-cloud#862 Slice 3).
  "referrals_unavailable",
  "invites_used",
  "self_invite",
  "already_invited",
  "invite_not_pending",
  // Comments (#682).
  "invalid_anchor",
  "invalid_body",
  "anchor_not_in_version",
  "comments_off",
  "comments_signed_in_only",
  "forbidden",
  "business_contact_only",
  // Passkey-confirmed picks (#2263).
  "no_passkey",
  "passkey_cooling",
  "already_answered",
  "passkey_failed",
  "challenge_expired",
  "passkey_required",
  // Ask deciders (#2381).
  "not_decider",
  "already_decided",
  "already_replaced",
  "replaced",
  "withdrawn",
  "retract_window_expired",
  "slot_taken",
  // Publish with expectedVersion or edits (#1216, #1540).
  "version_conflict",
  "edit_failed",
  // Windowed reads and paginated find (#5664).
  "stale_cursor",
  // Bus machine revoke (#1453).
  "revoke_not_closed",
  // Collaborative docs (#1100): a whole-content publish to a doc.
  "use_edit_doc",
  // Legacy Docs plan refusal, retained for older-client compatibility only.
  "docs_need_paid",
  // Collaborative docs (#1100): docs are not available on this instance yet.
  "docs_unavailable",
  // Login settings (#2520): PUT R.settings/login.
  "domain_unproven",
  "apply_pending",
  // GitHub integration (#2619).
  "github_unavailable",
  // Memory tools (#1218).
  "memory_folder",
  "similar_exists",
  "project_unbound",
  "memory_full",
  // Server-side PDF export (#3996).
  "not_configured",
  // E-signing (#4005).
  "human_session_required",
  "esigning_unavailable",
  // Library pins (#3929).
  "pin_limit_reached",
  // Hosted built-in AI runtime (#5211).
  "invalid_connector_url",
  "ssrf_blocked",
  "connector_exists",
  "ai_unavailable",
  "insufficient_credits",
  // Personal connector transport failures (#5304).
  "connector_unreachable",
  "connector_oauth_unavailable",
] as const;
export type ErrorCode = (typeof ERROR_CODES)[number];

export const ApiErrorSchema = z.object({
  error: z.object({
    code: z.enum(ERROR_CODES),
    message: z.string(),
    details: z.unknown().optional(),
  }),
});
export type ApiError = z.infer<typeof ApiErrorSchema>;

export const STATUS_FOR: Record<ErrorCode, number> = {
  bad_request: 400,
  validation_error: 400,
  unauthorized: 401,
  /** A scoped API key (e.g. read-only PAT) attempted an operation outside its allowed scope (#3997). */
  insufficient_scope: 403,
  csrf: 403,
  not_found: 404,
  conflict: 409,
  too_large: 413,
  rate_limited: 429,
  quota_exceeded: 503,
  storage_unavailable: 503,
  capability_denied: 403,
  /** A data write by a caller below editor on an artifact whose dataWriters is "editors" (#681). */
  data_editors_only: 403,
  /** A mutation or sensitive route blocked during read-only support impersonation (open-artifacts-cloud#1132). */
  read_only_impersonation: 403,
  /** No active unconsumed customer support-access grant exists for redemption (open-artifacts-cloud#1132). */
  no_support_access_grant: 403,
  internal: 500,
  /** #3593: a write by a session that linked before but sent no valid proof this time; nothing was written, retry. */
  not_linked: 503,
  /** Publish or move into a space the caller may not publish to (also capped callers creating). */
  space_forbidden: 403,
  /** A personal space as a move or bulk-transfer target, or as a spaces-route target. */
  space_personal: 400,
  /** DELETE a space that still holds artifacts (trash included). */
  space_not_empty: 409,
  /** #1499: a share, visibility change, move out, copy out or transfer of a sealed folder's page (memory, #1218). Sent only after the caller is shown to hold access. */
  sealed_folder: 403,
  /** #1499: a make, rename or restore of a folder whose name a live sibling already holds. */
  folder_name_taken: 409,
  /** #1499: a row-only caller who can open a My Artifacts folder may not change or add to it. */
  folder_add_owner_only: 403,
  /** #1499: a make or move that would put a folder more than 20 levels deep. */
  folder_too_deep: 400,
  /** #1499: a folder move into itself or one of its descendants. */
  folder_cycle: 400,
  /** A widening folder change exceeds its exact preview limit, including Trash. */
  folder_too_large: 409,
  /** #1499: state changed between preview and commit, or a concurrent write changed/removed a share row. */
  preview_stale: 409,
  /** #1499: a widening folder share or move commit requires an interactive browser session, not a PAT or OAuth token. */
  confirm_in_app: 403,
  /** #1499: moving a folder or a page into/out of a folder requires share authority (owner or space Manager) at both ends. */
  move_needs_share_right: 403,
  /** #1499: a restore or an undelete into a folder that is in the trash. */
  parent_in_trash: 409,
  /** #1499: the legacy page move (POST R.moveArtifact) of a page that sits in a folder. Moving out of a folder needs the folder move's destination authority and confirmation; until that move exists the page stays where it is. */
  in_folder: 409,
  /** Make an artifact public (publish or PATCH visibility) in a space whose publicLinks is off. */
  public_links_off: 403,
  /** PublishInput.spaceId given with the id of an existing artifact: use R.moveArtifact. */
  use_move: 400,
  /** Transfer successor is not an active, non-guest, non-restricted member. */
  invalid_successor: 400,
  /** Departed-person transfer on a member who is still active. */
  member_active: 409,
  /** Group mapping or restricted-group change while directory sync is off or frozen. */
  directory_sync_off: 409,
  /** POST AUTH.codeRequest with a missing or rejected Turnstile token. */
  turnstile_failed: 403,
  /** POST AUTH.codeRequest without a token while Turnstile is configured; details { field: "turnstile", required: true }. */
  turnstile_required: 400,
  /** Code sign-in can't run on this install: SESSION_SECRET is under 32 characters, so the code keys can't be derived. */
  code_unavailable: 503,
  /** Break-glass directory routes: the stale org owner needs a fresh Google sign-in (10 min). */
  reauth_required: 401,
  /** PUT R.memberRestricted(id) on an org owner or admin: they can't be restricted. */
  restrict_admin: 400,
  /** A space manager (not an org admin) adds or changes a space's group mapping (PUT) while Settings.spaceManagerMappings is off. Listing and removing stay allowed. */
  directory_mapping_off: 403,
  /** DELETE R.spaceMember on a synced-only row while directory sync is live: remove them from the Google group, or change their role. */
  member_synced: 409,
  /** DELETE R.spaceMember on a member whose only role here comes from an Every space group, or a PUT below that role; details ManagedByOrgMappingDetails { userId, everyRole }. */
  managed_by_org_mapping: 409,
  /** Resetting or unlinking an org admin's Google identity: only the org owner may (it signs a peer admin out). */
  owner_only: 403,
  /** GET or PUT R.onboarding by a guest: the first-run checklist is for members (#2632). */
  members_only: 403,
  /** A member or guest on an Owner/Admin-only settings route they may know exists (Settings -> Early Access, #4308). */
  admins_only: 403,
  /** GET R.me for the org owner refused by a directory customer_mismatch; details BreakGlassRequiredDetails { fresh }. */
  break_glass_required: 401,
  /** Publish with no `format` whose entry name implies none and whose bytes aren't text (details { path, reason: "no_viewer" }), or any HEIC/HEIF entry (details { path, reason: "heic" }, HEIC_MESSAGE). */
  unsupported_format: 400,
  /** The entry's content doesn't fit its format (binary as code, markdown or html; a pdf without %PDF; an image without its extension's signature, an .svg without an <svg> root, or an image upload declared as another type); details { path, reason } (sniff.ts EntryRefusal). */
  binary_entry: 400,
  /** POST R.spaces or a PATCH R.space rename to "Personal" (trimmed, any case); details { field: "name" }, message SPACE_NAME_RESERVED_MESSAGE. */
  space_name_reserved: 400,
  /** POST R.members (invite) for an address no sign-in method this install offers could ever admit; details InviteUnreachableDetails, message INVITE_UNREACHABLE_MESSAGE[reason]. Nothing is created. */
  invite_unreachable: 400,
  /** POST R.members (invite) for an address whose member was removed; details MemberRemovedDetails { userId }: offer R.memberRestore(userId). Nothing is created. */
  member_removed: 409,
  /** PUT R.shares with an address outside the instance while Settings.outsideSharing is off (#2590). Nothing is shared. */
  outside_sharing_off: 403,
  /** POST R.memberRestore(id) on a member the directory removed while Google sync is on (sync would remove them again), or POST R.members (invite) for that member's address: sync revives them when their Workspace account is restored. Nothing is created. */
  directory_managed: 409,
  /** POST R.memberRestore(id) on a lapsed guest, or POST R.members (invite) for a lapsed guest's address (removed when their last share went): a new share brings them back instead. */
  guest_lapsed: 409,
  /** POST R.memberErase(id) while anything is left in their personal space, trash included; details MemberOwnsArtifactsDetails { live, deleted }: transfer them first (R.memberTransfer). Nothing is changed. */
  member_owns_artifacts: 409,
  /** POST R.memberRestore(id) on an erased person (R.memberErase): invite them instead. */
  member_erased: 409,
  /** POST R.memberErase(id) that purged a bounded batch of a removed person's Memory and has more to purge: call it again until 204. Also POST R.memberRestore(id) on a person whose erase has begun. Nothing recoverable is left to restore once it has. */
  erase_in_progress: 409,
  /** db.query cursor whose anchor doc changed since the page was read (long sort values only): restart without a cursor. */
  cursor_stale: 409,
  /** db query() with where/orderBy on a collection over LIMITS.queryCollectionBytes; message QUERY_TOO_LARGE_MESSAGE. */
  query_too_large: 400,
  /** A bus follow() past FOLLOW_LIMIT follows for one member (#1292): unfollow first. */
  follow_limit: 409,
  /** Older servers refused a second deferral. */
  later_used: 409,
  /** GET R.mePushKey on a server with no push key configured. */
  push_unavailable: 404,
  /** PUT R.loginSettings when the platform can't be reached or answers something unknown (#2520): the change may still take effect (unless the request never left), so check back before trying again. */
  login_unavailable: 503,
  /** POST R.meInboxMutes with 200 mutes already: unmute one first (#2512). */
  mutes_full: 409,
  /** A team feature on a free (solo) instance whose trial was already used: an invite, a shared space (sharing an artifact is free on every plan); details PlanRefusalDetails. */
  plan_required: 403,
  /** A write refused because team features are read-only (trial ended, lapsed, payment failed past grace, suspended, or billing unreachable past 7 days); details PlanRefusalDetails. Nothing was deleted. */
  plan_read_only: 403,
  /** A free instance at one of its configured caps (storage, live-data docs or daily writes; unset caps never refuse); details PlanLimitDetails. */
  plan_limit: 403,
  /** R.billingCheckout / R.billingPortal / R.billingUsage while billing can't be reached. */
  billing_unavailable: 503,
  /** R.billingPortal on a plan with no Stripe customer (provisioned or comped): there is no portal to open. */
  no_billing_customer: 409,
  /** R.billingCheckout when billing already holds a live subscription; the server has re-read the plan. */
  subscription_exists: 409,
  /** R.billingCheckout / R.billingAiCreditsCheckout when the offer's quote expired or no longer matches (#5702): nothing was charged; the server has re-read the offers. */
  quote_mismatch: 409,
  /** Hosted Built-in Agents (#5212): monthly allowance + prepaid credits exhausted; details HostedAiCreditsExhaustedDetails. */
  hosted_ai_credits_exhausted: 402,
  /** R.referrals* while the platform can't be reached, answers something unknown, or has no invites for this instance. */
  referrals_unavailable: 503,
  /** POST R.referralInvites with all six invites used. */
  invites_used: 409,
  /** POST R.referralInvites to the owner's own address. */
  self_invite: 400,
  /** POST R.referralInvites to an address with a live invite already. */
  already_invited: 409,
  /** POST R.referralRevoke on an invite someone already signed up with, or one already revoked. */
  invite_not_pending: 409,
  /** Comments (#682). */
  invalid_anchor: 400,
  invalid_body: 400,
  anchor_not_in_version: 422,
  comments_off: 403,
  /** #2080: a signed-out caller wrote a comment where only signed-in people may. */
  comments_signed_in_only: 403,
  forbidden: 403,
  /** #2404: Business has no self-serve checkout; a new Business checkout is refused. Contact us instead. */
  business_contact_only: 409,
  /** #2263: the caller has no passkey registered (a challenge cannot be issued). */
  no_passkey: 409,
  /** #2263: every passkey the caller has is younger than 24 hours. */
  passkey_cooling: 409,
  /** #2263: the passkey-confirmed ask already has an answer. */
  already_answered: 409,
  /** #2263: the assertion or attestation did not verify. */
  passkey_failed: 400,
  /** #2263: the challenge is missing, used, voided or older than its TTL; ask for a new one. */
  challenge_expired: 410,
  /** #2263: a passkey assertion is required (always so through MCP or an API token). */
  passkey_required: 403,
  /** #2381: the picker is the ask's decider but can no longer edit the page; the asker's own user takes it back. */
  not_decider: 403,
  /** #2381: the decider already picked, so the decision cannot be taken back. */
  already_decided: 409,
  /** #2323: another ask already replaces that ask. */
  already_replaced: 409,
  /** #2323: the ask was replaced by a newer one, so it takes no more picks. */
  replaced: 409,
  /** #2511: the ask was withdrawn, so it takes no more picks. */
  withdrawn: 409,
  retract_window_expired: 409,
  /** #2536: the requested ask slot key is already occupied on this page. */
  slot_taken: 409,
  /** Publish with an expectedVersion that is no longer current, or an edits publish whose base version was replaced first (#1216, #1540); details { currentVersion }. Nothing is published. */
  version_conflict: 409,
  /** Publish with edits where an edit's `old` is not found or found more than once; details { index, reason: "not_found" | "ambiguous", count }. Nothing is published. */
  edit_failed: 400,
  /** A get_artifact cursor whose page, version, path, view, find or content is no longer the one it was issued for (#5664). Read again without the cursor. */
  stale_cursor: 409,
  /** DELETE R.busMachine(id) where the revoke landed but the hub could not close the machine's open connection (#1453): the machine is revoked and cannot reconnect; retrying closes the connection. */
  revoke_not_closed: 503,
  /** A whole-content publish (content, files or edits) to an existing doc (#1100): docs change through edit_doc, so a rewrite never erases people's edits. Nothing is published. */
  use_edit_doc: 400,
  /** Publishing format "doc" on a self-host whose PLAN is not paid (#1100). Nothing is published. */
  docs_need_paid: 400,
  /** Docs are not available on this instance yet (#1100): creating or changing one is refused with the next step. Nothing is published. */
  docs_unavailable: 400,
  /** PUT settings/login (#2520): the owner's login doesn't prove that domain is their Google Workspace's; details DomainUnprovenDetails. */
  domain_unproven: 403,
  /** PUT settings/login (#2520): refused, an earlier change is still being applied (a hosted redeploy, about a minute). */
  apply_pending: 409,
  /** GitHub shared reads or App setup unavailable (credentials unset, permissions invalid/missing, or GitHub API unreachable; #2619). */
  github_unavailable: 503,
  /** Memory (#1218): a memory item may not be moved or shared out of its memory folder. */
  memory_folder: 403,
  /** Memory (#1218): a close match already exists; update it or save with a different title. */
  similar_exists: 409,
  /** Memory (#1218): a project item with no project given or bound for this connection. */
  project_unbound: 400,
  /** Memory (#1218): the scope is at its size cap; merge or forget the items named. */
  memory_full: 409,
  /** Server-side PDF export (#3996): headless browser rendering is not configured on this instance. */
  not_configured: 503,
  /** E-signing (#4005): signing or declining requires an interactive human browser session, never a PAT, OAuth token, or agent. */
  human_session_required: 403,
  /** E-signing (#4005): signing keys are not configured for this environment. */
  esigning_unavailable: 503,
  /** Library pins (#3929): MAX_PINS_PER_FOLDER pins already in this folder (or the Library root); details PinLimitDetails. */
  pin_limit_reached: 409,
  invalid_connector_url: 400,
  ssrf_blocked: 400,
  connector_exists: 409,
  /** Hosted built-in agent runtime is unavailable (unbound env.AI or provider outage, #5211). */
  ai_unavailable: 503,
  /** Hosted built-in agent credits exhausted or meter declined turn (#5211). */
  insufficient_credits: 402,
  connector_unreachable: 502,
  connector_oauth_unavailable: 502,
};

/**
 * Why an invite is refused (400 invite_unreachable), or why a share's
 * recipient can't sign in (ShareResult.recipient):
 * - outside_domains: the address is outside AUTH_DOMAINS and no offered
 *   method admits it there (Google needs a verified domain; codes outside it
 *   are for guests only);
 * - no_sign_in_method: inside the domains, but no offered method admits it
 *   (e.g. email codes only, with domain codes off);
 * - needs_invite: (shares only) inside the domains on an invite-only
 *   install: an admin must invite them as a member before they can sign in.
 */
export const InviteUnreachableReasonSchema = z.enum([
  "outside_domains",
  "no_sign_in_method",
]);
export type InviteUnreachableReason = z.infer<
  typeof InviteUnreachableReasonSchema
>;

/** 400 invite_unreachable details. */
export const InviteUnreachableDetailsSchema = z.object({
  field: z.literal("email"),
  reason: InviteUnreachableReasonSchema,
});
export type InviteUnreachableDetails = z.infer<
  typeof InviteUnreachableDetailsSchema
>;

/** 409 member_removed details: the removed member's id, for R.memberRestore. */
export const MemberRemovedDetailsSchema = z.object({ userId: z.string() });
export type MemberRemovedDetails = z.infer<typeof MemberRemovedDetailsSchema>;

/** 409 member_owns_artifacts details: what is left in their personal space (live, and in the trash). */
export const MemberOwnsArtifactsDetailsSchema = z.object({
  live: z.number().int().nonnegative(),
  deleted: z.number().int().nonnegative(),
});
export type MemberOwnsArtifactsDetails = z.infer<
  typeof MemberOwnsArtifactsDetailsSchema
>;

/** 400 invite_unreachable message, per reason. */
export const INVITE_UNREACHABLE_MESSAGE: Record<
  InviteUnreachableReason,
  string
> = {
  outside_domains:
    "This address can't log in to this workspace. Share artifacts with them as a guest instead.",
  no_sign_in_method:
    "This address can't log in to this workspace with the login methods it offers. Ask the owner to turn on one that admits it.",
};

/** 400 unsupported_format message. */
export const UNSUPPORTED_FORMAT_MESSAGE =
  "This file type can't be shown yet. Publish HTML, Markdown, code, PDF or an image (PNG, JPEG, GIF, WebP, SVG).";

/**
 * #681: the one sentence MCP instructions and the publish_artifact /
 * set_visibility descriptions use for who can change live data.
 */
export const DATA_WRITERS_NOTE =
  'Anyone who can view an artifact can change its live data; on a public artifact that includes anonymous visitors. Set dataWriters: "editors" to limit writes to editors (refusals get data_editors_only).';

/** #681: publish / set_visibility / PATCH result `warning`; the change still applies. */
export const DATA_WRITERS_WARNING =
  'This page is public and lets anyone change its data. Set dataWriters to "editors" to limit that.';

/** DATA_WRITERS_WARNING when the artifact is public, declares db and lets viewers write. */
export const dataWritersWarning = (a: {
  visibility: string;
  capabilities: { db: boolean };
  dataWriters: string;
}): string | undefined =>
  a.visibility === "public" && a.capabilities.db && a.dataWriters === "viewers"
    ? DATA_WRITERS_WARNING
    : undefined;

/** 403 data_editors_only message (#681). */
export const DATA_EDITORS_ONLY_MESSAGE =
  "Only this artifact's editors can change its data";

export const QUOTA_MESSAGE =
  "Daily free-plan limit reached; resets at 00:00 UTC";

/** 403 domain_unproven details (#2520): the domain the owner's login didn't prove. */
export const DomainUnprovenDetailsSchema = z.object({ domain: z.string() });
export type DomainUnprovenDetails = z.infer<typeof DomainUnprovenDetailsSchema>;
