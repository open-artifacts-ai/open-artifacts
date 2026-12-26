/**
 * Hosted M1 MSW mocks, opt-in via createHandlers({ hosted }). Off (the
 * default), nothing here runs and every existing response is unchanged.
 *
 * In-memory store: spaces (a personal space per member, id = user id, plus
 * shared "Engineering" (caller manager), "Exec" (caller viewer, publicLinks
 * off) and "Clients" (no role: admin view)); space members keyed by user id;
 * group mappings; restricted groups; directory status; audit; a suspended
 * member (Carol) with personal artifacts to transfer. Every-space (org)
 * mappings are one row per group, merged into each shared space's members at
 * read time (never written as per-space rows). Settings.spaceManagerMappings
 * (default on) lets space managers map groups to viewer/editor. Every artifact gets
 * `space` and `can` (artifactCan) on each request; "Meeting notes" lives in
 * Engineering, so its access is "manager".
 *
 * Sign-in: AUTH.providers per options; the code flow accepts
 * HOSTED_MOCK_CODE for the last requested address (5 tries, then expired;
 * 10 failures per address, then 429; 6+ requests per address, then 429).
 * A successful verify signs the mock in as that address: an existing member,
 * a new member for MOCK_DOMAIN, else a guest (readOnly).
 */
import { delay, type HttpHandler, HttpResponse, http } from "msw";
import type { z } from "zod";
import { type ErrorCode, INVITE_UNREACHABLE_MESSAGE } from "../errors.js";
import { GRANDFATHERED_PRICING_FLAG } from "../flags.js";
import {
  AiCreditsCheckoutInputSchema,
  type AiCreditsView,
} from "../hosted/ai-credits.js";
import {
  MembersQuerySchema,
  MoveArtifactInputSchema,
  TRANSFER_PAGE,
  TransferArtifactInputSchema,
  TransferInputSchema,
} from "../hosted/artifacts.js";
import {
  type AuthProviders,
  CODE_POLICY,
  CodeRequestSchema,
  CodeVerifySchema,
  normalizeCode,
} from "../hosted/auth.js";
import {
  BillingCheckoutInputSchema,
  type PlanRefusalDetails,
  type PlanView,
} from "../hosted/billing.js";
import {
  artifactCan,
  type CapReason,
  type DirectoryMode,
  type FeatureFlag,
  type GroupRef,
  GUEST_OWNERS_NOTICE_LIMIT,
  GUEST_SHARES_NOTICE_LIMIT,
  type GuestSharesNotice,
  type GuestSummaryNotice,
  type MySpace,
  orderSignInMethods,
  type SignInProviderId,
  type SpaceRef,
  type SpaceRole,
  type Tier,
} from "../hosted/core.js";
import {
  AUDIT_CSV_MAX_ROWS,
  type AuditAction,
  AuditCategorySchema,
  type AuditEvent,
  auditActionsForCategory,
  type DirectoryGroup,
  formatAuditCsvHeader,
  formatAuditCsvRow,
  HELD_SNOOZE_MS,
  HELD_SNOOZE_REASON_MAX,
  HeldSnoozeInputSchema,
  type HeldSweep,
  type SyncStatus,
} from "../hosted/index.js";
import {
  type GroupMapping,
  GroupMappingPutSchema,
  MANAGED_BY_ORG_MAPPING_MESSAGE,
  type RestrictedGroup,
  SPACE_MANAGER_FIELDS,
  SPACE_MANAGER_MAPPING_ROLES,
  type Space,
  type SpaceCandidate,
  SpaceCandidatesQuerySchema,
  SpaceCreateSchema,
  type SpaceMember,
  type SpaceMemberGroup,
  SpaceMemberPutSchema,
  SpaceMembersQuerySchema,
  SpacePatchSchema,
} from "../hosted/spaces.js";
import { OtpLatestInputSchema } from "../hosted/test-hooks.js";
import { newId } from "../ids.js";
import {
  ReferralCreateInputSchema,
  type ReferralInvite,
  ReferralRevokeInputSchema,
  type ReferralsView,
} from "../referrals.js";
import { AUDIT_TEAM_WINDOW_DAYS, AUDIT_WINDOW_HEADER } from "../routes.js";
import type {
  AccessLevel,
  ArtifactSummary,
  Me,
  Member,
  PublishInput,
  Share,
  ShareRecipient,
} from "../schemas.js";
import {
  MemberInviteSchema,
  OnboardingPatchSchema,
  SettingsPatchSchema,
} from "../schemas.js";
import { mockSetup } from "./fixtures.js";
import { createFolderMock } from "./folders.js";

/** The code the mock accepts (any address). */
export const HOSTED_MOCK_CODE = "24681357";
/** The mock's verified Workspace domain. */
export const MOCK_DOMAIN = "example.com";

export type HostedMockOptions = {
  /** Sign-in mode (default "direct"). "access" lists only Access. */
  mode?: "access" | "direct";
  /** A self-hosted install (AuthProviders.hosted and Me.instance.hosted false); default false (hosted). */
  selfHosted?: boolean;
  /** Direct-mode providers (default google + email). */
  providers?: ("google" | "microsoft" | "github" | "apple" | "email")[];
  /** Code requests need a Turnstile token (default false). Token "fail" is refused. */
  turnstile?: boolean;
  tier?: Tier | null;
  /** Directory binding mode (default "google"). */
  directory?: DirectoryMode;
  /** With directory "google": Business that hasn't connected Google Workspace yet (no binding, state never). */
  unbound?: boolean;
  /** The failing state when unhealthy (default "backoff"). */
  unhealthyState?:
    | "backoff"
    | "auth_failed"
    | "customer_mismatch"
    | "scope_missing";
  /** Sync unhealthy for 2 h: banner and tokensUnverified (default false). */
  unhealthy?: boolean;
  /**
   * With unhealthy: the outage began, and the last success was, 8 d ago, so
   * staleAt (lastSuccessAt + 7 d) has passed and is reported (default false).
   */
  stale?: boolean;
  /**
   * The caller is the org owner refused by a customer_mismatch: GET R.me
   * answers 401 break_glass_required with details { fresh } ("fresh": the
   * session meets break-glass; "stale": sign in again with reauth=1).
   */
  breakGlass?: "fresh" | "stale";
  /** Act as the owner (default) or as an admin, e.g. to test owner-only actions. */
  actAs?: "owner" | "admin";
  /**
   * Start in pending_confirm with SyncStatus.pendingCustomerChange set: a
   * consent for another Google Workspace than the one a disconnect during
   * customer_mismatch removed.
   */
  pendingCustomerChange?: NonNullable<SyncStatus["pendingCustomerChange"]>;
  /**
   * Me.instance.billing (self-serve billing). Default: business, active, not
   * read-only. Owner and admins see status, dates and creatorsThisMonth; the
   * mock nulls them for everyone else, as the server does. With readOnly, or
   * tier "free" and a trial already used (trialEndsAt set), POST members
   * answers 403 plan_read_only / plan_required (details PlanRefusalDetails).
   */
  billing?: PlanView;
  /** POST R.billingCheckout / R.billingPortal / R.billingUsage answer 503 billing_unavailable. */
  billingDown?: boolean;
  /** #5702: GET R.billingAiCredits answers this (default: no handler). */
  aiCredits?: AiCreditsView;
  /** #5702: Checkout refuses every quote with 409 quote_mismatch. */
  quotesExpired?: boolean;
  /** #5702: `/me?refreshPlan=1` never answers (the page keeps verifying). */
  planReadHangs?: boolean;
  /**
   * cloud#862 Slice 3: the owner's referral invites (R.referrals*). Unset,
   * the routes 404 as with `billing.referral_invites` off; "down" answers 503
   * referrals_unavailable. Creating and revoking change this copy in place.
   */
  referrals?: ReferralsView | "down";
  /**
   * Seed these emails as lapsed guests (removed when their last share went):
   * inviting or restoring one answers 409 guest_lapsed (default none).
   */
  lapsedGuests?: string[];
  /** Carol, who still has artifacts, is removed rather than suspended (#1222's erase refusal). */
  carolRemoved?: boolean;
  /**
   * Also hold an unreadable group (Contractors): a held entry that removes
   * nobody (wouldRemove 0), which can't be confirmed or snoozed.
   */
  heldUnreadable?: boolean;
  /**
   * Parity 2: seed this many guests, each holding an editor share on the
   * caller's "Landing page" (default 0). On an Access-only install where
   * guestsReadOnly is on (`mode` defaults to "access" when this or guestOwners
   * is set; omitted when `selfHosted` is true), the caller (any non-guest)
   * sees Me.notices.guestShares for artifacts they own (at most 50 items,
   * `more` past that) until POST R.noticeDismiss("guest_shares") (per user),
   * and the uncapped owner sees Me.notices.guestSummary (counts only) until
   * R.noticeDismiss("guest_summary").
   */
  guestShares?: number;
  /**
   * Parity 2: seed this many guests, each owning one live artifact in their
   * personal space (default 0). The uncapped owner sees them in
   * Me.notices.guestSummary.guestOwners (same conditions as guestShares), and
   * R.memberTransfer(guest id) moves them (a guest needs no suspension).
   */
  guestOwners?: number;
  /** With guestOwners: the last of them has left (status removed). */
  departedGuestOwner?: boolean;
  /**
   * The spaces feature. Default: on, off with selfHosted (an Access-only
   * install's default). Off, spaces routes are 404, as is R.memberTransfer's
   * `to: space` for any id; `to: user` still works.
   */
  spaces?: boolean;
  /** Seed one "Every space" org mapping (Exec as viewer), for shots of the Every space card. */
  everyExec?: boolean;
  /** No shared spaces at all: an install that hasn't set any up (#1190). */
  noSharedSpaces?: boolean;
  /** The caller is also an editor in Clients, so Engineering's artifact can move there (#1190). */
  moveTarget?: boolean;
  /**
   * #1499: grants that reach an artifact through a folder above it (the
   * share rows on live folders), by artifact id. The mock has no folder tree:
   * a caller reads them with the artifact's own shares, merged as the server
   * does (the highest word wins; a commenter reads as a viewer for the level).
   */
  folderShares?: Record<string, Share[]>;
  /** Extra FEATURES flags beyond the defaults (spaces, content_revocation, usage_off, plus the sync flag). guests_read_only is ignored: it is reported from the sign-in config (hosted installs only). */
  features?: FeatureFlag[];
};

type Body = <T extends z.ZodType>(
  req: Request,
  schema: T,
) => Promise<
  | { error: Response; data?: undefined }
  | { data: z.infer<T>; error?: undefined }
>;

export type HostedCtx = {
  me: Me;
  members: Member[];
  artifacts: ArtifactSummary[];
  shares: Record<string, Share[]>;
  err: (code: ErrorCode, message: string, details?: unknown) => Response;
  body: Body;
  isAnon: (req: Request) => boolean;
};

type SpaceRow = {
  id: string;
  kind: "personal" | "shared";
  name: string;
  ownerId: string | null;
  allMembersRole: SpaceRole | null;
  publicLinks: boolean;
  createdAt: string;
};
type MemberRow = {
  userId: string;
  manualRole: SpaceRole | null;
  syncRole: SpaceRole | null;
  groups: GroupRef[];
};

const T0 = "2026-01-01T00:00:00.000Z";

function filterMockAudit(
  all: AuditEvent[],
  q: URLSearchParams,
  since: number,
): AuditEvent[] {
  const actor = q.get("actor");
  const category = q.get("category");
  const via = q.get("via");
  const from = q.get("from");
  const to = q.get("to");
  const target = q.get("target");
  const fromMs = Math.max(from ? Date.parse(from) || 0 : 0, since);
  const toMs = to ? Date.parse(to) : Number.NaN;
  const catParsed = category ? AuditCategorySchema.safeParse(category) : null;
  const catActions = catParsed?.success
    ? new Set(auditActionsForCategory(catParsed.data))
    : null;
  return all.filter((e) => {
    const t = Date.parse(e.at);
    if (t < fromMs) return false;
    if (!Number.isNaN(toMs) && t > toMs) return false;
    if (actor) {
      if (actor === "sync" || actor === "system") {
        if (e.actor.kind !== actor) return false;
      } else if (e.actor.kind !== "user" || e.actor.id !== actor) {
        return false;
      }
    }
    if (catActions && !catActions.has(e.action)) return false;
    if (via === "hand") {
      const k = e.actor.cred?.kind;
      if (k !== "session" && !(e.actor.kind === "user" && !k)) return false;
    } else if (via === "agent") {
      if (e.actor.cred?.kind !== "oauth_grant") return false;
    } else if (via === "token") {
      if (e.actor.cred?.kind !== "pat") return false;
    }
    if (target) {
      const idx = target.indexOf(":");
      const kind = target.slice(0, idx);
      const id = target.slice(idx + 1);
      if (kind === "artifact") {
        if (
          !(e.target.type === "artifact" && e.target.id === id) &&
          e.detail?.artifactId !== id
        )
          return false;
      } else if (kind === "space") {
        if (
          !(e.target.type === "space" && e.target.id === id) &&
          e.spaceId !== id
        )
          return false;
      } else if (kind === "user") {
        if (
          !(
            (e.target.type === "user" || e.target.type === "invite") &&
            e.target.id === id
          )
        )
          return false;
      }
    }
    return true;
  });
}
const RANK: Record<SpaceRole, number> = { viewer: 1, editor: 2, manager: 3 };
const maxRole = (...r: (SpaceRole | null | undefined)[]): SpaceRole | null =>
  r.reduce<SpaceRole | null>(
    (a, b) => (b && (!a || RANK[b] > RANK[a]) ? b : a),
    null,
  );
const iso = () => new Date().toISOString();
const noContent = () => new HttpResponse(null, { status: 204 });
const page = <T>(all: T[], q: URLSearchParams, def = 50) => {
  const limit = Math.min(200, Math.max(1, Number(q.get("limit")) || def));
  const start = Number(q.get("cursor") ? atob(q.get("cursor") as string) : 0);
  const next = start + limit;
  return HttpResponse.json({
    items: all.slice(start, next),
    nextCursor: next < all.length ? btoa(String(next)) : null,
  });
};
const mask = (email: string) => {
  const [l = "", d = ""] = email.split("@");
  return `${l.slice(0, 1)}***@${d}`;
};

export type HostedMock = ReturnType<typeof createHostedMock>;

/** A snooze body's cap (server routes/directory.ts SNOOZE_BODY_MAX). */
const SNOOZE_BODY_MAX = 4096;

// server email/templates.ts UNSAFE
const UNSAFE =
  // biome-ignore lint/suspicious/noControlCharactersInRegex: stripping them is the point
  /[\u0000-\u001F\u007F-\u009F\u2028\u2029\u200B-\u200F\u202A-\u202E\u2060-\u2064\u2066-\u206F\uFEFF]+/g;

/**
 * One plain line, at most `max` code points (server email/templates.ts
 * oneLine): unsafe characters become a space, runs of spaces collapse, then
 * trim, then a longer line is cut to max - 1 code points plus "…".
 */
function oneLine(s: string, max: number): string {
  const t = s.replace(UNSAFE, " ").replace(/ {2,}/g, " ").trim();
  const cps = Array.from(t);
  return cps.length <= max ? t : `${cps.slice(0, max - 1).join("")}…`;
}

export function createHostedMock(o: HostedMockOptions, c: HostedCtx) {
  const { me, members, artifacts, shares, err } = c;
  const notFound = () => err("not_found", "Not found");
  const directoryMode: DirectoryMode = o.directory ?? "google";
  // Parity 2: guest notices exist only on Access-only installs.
  const mode = o.mode ?? (o.guestShares || o.guestOwners ? "access" : "direct");
  const providerIds = o.providers ?? ["google", "email"];

  // ---- members: status, identities, a departed member --------------------
  for (const m of members) {
    m.status = "active";
    // Owners and active members are Google-linked, so reset can be shown.
    m.identities = m.role === "guest" ? [] : ["google"];
    // A Google link means they have signed in (Bob: two days before Ada).
    if (m.identities.length && !m.lastSeenAt)
      m.lastSeenAt = "2026-01-01T10:00:00.000Z";
  }
  const erin: Member = {
    id: "Er9vQrStUv0wXyZa",
    email: "erin@example.com",
    name: "Erin Admin",
    role: "admin",
    lastSeenAt: "2026-01-02T09:00:00.000Z",
    status: "active",
    identities: ["google"],
  };
  const carol: Member = {
    id: "Cr7tNpQrSt8uVwXy",
    email: "carol@example.com",
    name: "Carol Departed",
    role: "member",
    lastSeenAt: "2025-12-01T10:00:00.000Z",
    status: o.carolRemoved ? "removed" : "suspended",
    identities: ["google"],
  };
  const dan: Member = {
    id: "Dn8uPqRsTu9vWxYz",
    email: "dan@example.com",
    name: "Dan Contractor",
    role: "member",
    lastSeenAt: null,
    status: "active",
    identities: [],
  };
  members.push(carol, dan, erin);
  /** Lapsed guests' ids: removed when their last share went (a share revives them). */
  const lapsed = new Set<string>();
  /** Erased people's ids (R.memberErase): never listed or restored again. */
  const erased = new Set<string>();
  for (const email of o.lapsedGuests ?? []) {
    const g: Member = {
      id: newId(),
      email: email.toLowerCase(),
      name: null,
      role: "guest",
      lastSeenAt: null,
      status: "removed",
      identities: [],
    };
    members.push(g);
    lapsed.add(g.id);
  }
  // Parity 2: guests holding editor shares (the owner notice's source).
  const landing = artifacts.find((a) => a.title === "Landing page");
  for (let i = 1; landing && i <= (o.guestShares ?? 0); i++) {
    const email = `guest${i}@outside.example`;
    members.push({
      id: `Gs${String(i).padStart(4, "0")}AbCdEfGhIj`,
      email,
      name: email,
      role: "guest",
      lastSeenAt: null,
      status: "active",
      identities: [],
    });
    const list = shares[landing.id] ?? [];
    shares[landing.id] = list;
    list.push({
      email,
      role: "editor",
      createdAt: new Date(Date.parse(T0) + i * 60_000).toISOString(),
    });
  }
  /** Users who dismissed guest_shares (R.noticeDismiss, per user). */
  const sharesDismissed = new Set<string>();
  /** guest_summary dismissed for the install. */
  let summaryDismissed = false;
  // R.onboarding: the caller's own (#2632: any non-guest member; a guest gets 403).
  const onboarding = { dismissed: false, completed: false };
  if (o.actAs === "admin") me.user.role = "admin";
  /**
   * Departed members' and guests' personal artifacts, counts only (admins
   * never see titles).
   */
  const departed = new Map([[carol.id, { live: 2, deleted: 1 }]]);
  // Parity 2: guests who own artifacts (the owner summary's guestOwners).
  for (let i = 1; i <= (o.guestOwners ?? 0); i++) {
    const email = `owner${i}@outside.example`;
    const id = `Go${String(i).padStart(4, "0")}AbCdEfGhIj`;
    members.push({
      id,
      email,
      name: email,
      role: "guest",
      lastSeenAt: null,
      status:
        o.departedGuestOwner && i === o.guestOwners ? "removed" : "active",
      identities: [],
    });
    departed.set(id, { live: 1, deleted: 0 });
  }

  // ---- spaces --------------------------------------------------------------
  const spaces: SpaceRow[] = members.map((m) => ({
    id: m.id,
    kind: "personal",
    name: m.name ?? m.email,
    ownerId: m.id,
    allMembersRole: null,
    publicLinks: true,
    createdAt: T0,
  }));
  const shared = (id: string, name: string, x: Partial<SpaceRow> = {}) =>
    spaces.push({
      id,
      kind: "shared",
      name,
      ownerId: null,
      allMembersRole: null,
      publicLinks: true,
      createdAt: T0,
      ...x,
    });
  const ENG = "SpEngNpQrSt2uVwX";
  const EXEC = "SpExcNpQrSt3uVwX";
  const CLIENTS = "SpCliNpQrSt4uVwX";
  shared(ENG, "Engineering", { allMembersRole: "viewer" });
  shared(EXEC, "Exec", { publicLinks: false });
  shared(CLIENTS, "Clients");
  if (o.noSharedSpaces)
    spaces.splice(
      0,
      spaces.length,
      ...spaces.filter((s) => s.kind !== "shared"),
    );
  const ada = members[0] as Member;
  const bob = members[1] as Member;
  const G = {
    eng: { groupId: "gEng01", email: "eng@example.com", name: "Engineering" },
    exec: { groupId: "gExec02", email: "exec@example.com", name: "Exec" },
    sales: { groupId: "gSales03", email: "sales@example.com", name: "Sales" },
    contractors: {
      groupId: "gCon04",
      email: "contractors@example.com",
      name: "Contractors",
    },
  } satisfies Record<string, GroupRef>;
  /** Directory group membership (user ids), as sync would see it. */
  const groupMembers = new Map<string, string[]>([
    [G.eng.groupId, [bob.id]],
    [G.exec.groupId, [ada.id]],
    [G.sales.groupId, []],
    [G.contractors.groupId, [dan.id]],
  ]);
  /** Manual restricted flags (R.memberRestricted). */
  const manualRestricted = new Set<string>();
  const rows = new Map<string, MemberRow[]>([
    [
      ENG,
      [
        { userId: ada.id, manualRole: "manager", syncRole: null, groups: [] },
        {
          userId: bob.id,
          manualRole: null,
          syncRole: "editor",
          groups: [G.eng],
        },
      ],
    ],
    [
      EXEC,
      [
        {
          userId: ada.id,
          manualRole: null,
          syncRole: "viewer",
          groups: [G.exec],
        },
      ],
    ],
    [
      CLIENTS,
      o.moveTarget
        ? [{ userId: ada.id, manualRole: "editor", syncRole: null, groups: [] }]
        : [],
    ],
  ]);
  const mappings = new Map<string, GroupMapping[]>([
    [
      ENG,
      [
        {
          ...G.eng,
          role: "editor",
          memberCount: 1,
          lastSyncedAt: T0,
        },
      ],
    ],
    [
      EXEC,
      [
        {
          ...G.exec,
          role: "viewer",
          memberCount: 1,
          lastSyncedAt: T0,
        },
      ],
    ],
  ]);
  /** "Every space" mappings: one row per group. */
  const orgMappings: GroupMapping[] = o.everyExec
    ? [
        {
          groupId: G.exec.groupId,
          email: G.exec.email,
          name: G.exec.name,
          role: "viewer",
          memberCount: 1,
          lastSyncedAt: null,
        },
      ]
    : [];
  /** Settings.spaceManagerMappings (hosted default on). */
  let spaceManagerMappings = true;
  const restricted: RestrictedGroup[] = [
    { ...G.contractors, memberCount: 1, createdAt: T0 },
  ];
  const groups: DirectoryGroup[] = [
    { ...G.eng, memberCount: 1 },
    { ...G.exec, memberCount: 1 },
    { ...G.sales, memberCount: 4 },
    { ...G.contractors, memberCount: 1 },
  ];
  const audit: AuditEvent[] = [];
  const log = (
    action: AuditAction,
    target: AuditEvent["target"],
    spaceId: string | null = null,
    detail: Record<string, unknown> | null = null,
  ) =>
    audit.unshift({
      id: newId(),
      at: iso(),
      actor: {
        kind: "user",
        id: me.user.id,
        email: me.user.email,
        cred: { kind: "session", id: "google:1700000000000" },
      },
      action,
      target,
      spaceId,
      reason: null,
      detail,
      display: {
        actorName: me.user.name,
      },
    });

  const unhealthySince = o.unhealthy
    ? new Date(Date.now() - (o.stale ? 8 * 24 : 2) * 3600_000).toISOString()
    : null;
  // Off has no binding; neither has Business before its first connect.
  const unbound = directoryMode === "off" || o.unbound === true;
  const sync: SyncStatus = {
    mode: directoryMode,
    binding: unbound
      ? null
      : {
          provider: "google",
          customerId: "C01mock",
          domain: MOCK_DOMAIN,
          connectedBy: ada.email,
          connectedAt: T0,
        },
    healthy: unbound ? null : !o.unhealthy,
    state: unbound
      ? "never"
      : o.unhealthy
        ? (o.unhealthyState ?? "backoff")
        : "ok",
    unhealthySince,
    lastSuccessAt: unbound ? null : (unhealthySince ?? iso()),
    lastError: o.unhealthy
      ? { at: iso(), message: "Google returned 503" }
      : null,
    nextRunAt: null,
    staleAt: null,
    alertedAt: null,
    customerMismatch: null,
    pendingCount: null,
    pendingCountCapped: false,
    pendingExpiresAt: null,
    pendingCustomerChange: null,
    liftsPaused: [],
    held:
      directoryMode === "google" && !unbound
        ? [
            {
              ...G.sales,
              wouldRemove: 4,
              members: 4,
              since: T0,
              snoozedUntil: null,
              snoozeReason: null,
            },
            ...(o.heldUnreadable
              ? [
                  {
                    ...G.contractors,
                    wouldRemove: 0,
                    members: 3,
                    since: T0,
                    snoozedUntil: null,
                    snoozeReason: null,
                  },
                ]
              : []),
          ]
        : [],
  };

  // A consent for another Workspace, after a disconnect during a mismatch:
  // the confirm step's "different Google Workspace" notice.
  if (o.pendingCustomerChange) {
    Object.assign(sync, {
      binding: null,
      healthy: false,
      state: "pending_confirm",
      lastSuccessAt: null,
      held: [],
      pendingCount: 12,
      pendingExpiresAt: new Date(Date.now() + 24 * 3600_000).toISOString(),
      pendingCustomerChange: o.pendingCustomerChange,
    } satisfies Partial<SyncStatus>);
  }

  // staleAt: lastSuccessAt + 7 d once that has passed, else null.
  if (sync.lastSuccessAt) {
    const at = Date.parse(sync.lastSuccessAt) + 7 * 24 * 3600_000;
    if (at <= Date.now()) sync.staleAt = new Date(at).toISOString();
  }

  // ---- derived views --------------------------------------------------------
  const isAdmin = () => me.user.role === "owner" || me.user.role === "admin";
  // cloud#862: a deep copy, so creating and revoking never touch the caller's.
  const refs: ReferralsView | "down" | undefined =
    o.referrals === undefined || o.referrals === "down"
      ? o.referrals
      : (JSON.parse(JSON.stringify(o.referrals)) as ReferralsView);
  const refOk = (request: Request) =>
    !o.selfHosted &&
    refs !== undefined &&
    !c.isAnon(request) &&
    me.user.role === "owner";
  const refDown = () =>
    err(
      "referrals_unavailable",
      "Invites aren't available right now. Try again in a minute.",
    );
  const billing: PlanView = o.billing ?? {
    tier: "business",
    status: "active",
    trialEndsAt: null,
    graceUntil: null,
    creatorsThisMonth: 1,
    readOnly: false,
  };
  /** Me.instance.billing: the details for the owner and admins only. */
  const billingView = (): PlanView | undefined => {
    if (o.selfHosted) return undefined;
    // The server's rule (#5702): pricing only with the flag on, admins only.
    const { subscriptionPrice, hasPaymentMethod, offers, ...base } = billing;
    if (isAdmin()) {
      if (!me.flags[GRANDFATHERED_PRICING_FLAG]) return base;
      return {
        ...base,
        ...(subscriptionPrice !== undefined ? { subscriptionPrice } : {}),
        ...(hasPaymentMethod !== undefined ? { hasPaymentMethod } : {}),
        ...(offers ? { offers } : {}),
      };
    }
    const {
      creatorsThisMonth: _,
      yearlyTeamBusiness: __,
      soloCheckedOut: ___,
      cancelsAt: ____,
      interval: _interval,
      renewsAt: _renewsAt,
      overageDue: _____,
      ...rest
    } = base;
    return {
      ...rest,
      status: null,
      trialEndsAt: null,
      ...("soloTrialEndsAt" in rest ? { soloTrialEndsAt: null } : {}),
      graceUntil: null,
    };
  };
  /** The server's plan refusal for an invite, or null. */
  const planRefusal = (): Response | null => {
    if (o.selfHosted) return null;
    if (billing.readOnly)
      return err("plan_read_only", "Team features are read-only", {
        tier: billing.tier,
        reason: billing.reason ?? "lapsed",
      } satisfies PlanRefusalDetails);
    if (billing.tier === "solo" && billing.trialEndsAt !== null)
      return err("plan_required", "Inviting people needs a team plan", {
        tier: "solo",
        reason: "solo",
      } satisfies PlanRefusalDetails);
    return null;
  };
  /**
   * The server's planGate on a team route other than an invite (TEAM_ROUTES):
   * a Solo instance is refused whether or not its trial ran.
   */
  const teamRefusal = (): Response | null => {
    if (!o.selfHosted && billing.tier === "solo" && !billing.readOnly)
      return err("plan_required", "This needs a team plan", {
        tier: "solo",
        reason: "solo",
      } satisfies PlanRefusalDetails);
    return planRefusal();
  };
  const billingUrl = (kind: "checkout" | "portal", suffix = "") =>
    HttpResponse.json({
      url: `https://checkout.stripe.com/c/pay/cs_test_mock_${kind}${suffix}`,
    });
  /** The server's answers to a Checkout quote (#5702), or null to go ahead. */
  const quoteRefusal = (quote: string | undefined): Response | null => {
    if (!me.flags[GRANDFATHERED_PRICING_FLAG])
      return quote === undefined
        ? null
        : err("bad_request", "Invalid request body");
    const sold = [
      ...(billing.offers?.plans ?? []),
      ...(billing.offers?.packs ?? []),
    ].some((x) => x.quote === quote);
    return o.quotesExpired || !sold
      ? err("quote_mismatch", "This offer expired. No charge was made.")
      : null;
  };
  /** Snoozed now (#412): until is still ahead (server health.ts snoozedAt). */
  const snoozedNow = (h: HeldSweep) =>
    !!h.snoozedUntil && Date.parse(h.snoozedUntil) > Date.now();
  /**
   * SyncStatus as readers see it (server health.ts heldAt): a snooze whose
   * until passed shows as none, even before the server's alarm ends it.
   */
  const syncView = (): SyncStatus => ({
    ...sync,
    held: sync.held.map((h) =>
      snoozedNow(h) ? h : { ...h, snoozedUntil: null, snoozeReason: null },
    ),
  });
  /**
   * R.directoryDisconnect / DELETE R.directory: the binding and health go,
   * memberships stay (frozen). Nothing connected: no change, no audit row.
   */
  const disconnect = () => {
    if (!sync.binding && sync.state !== "pending_confirm") return;
    Object.assign(sync, {
      binding: null,
      healthy: sync.mode === "off" ? null : false,
      // Disconnected during a mismatch: synced users stay denied.
      state: sync.state === "customer_mismatch" ? "customer_mismatch" : "never",
      unhealthySince: null,
      lastSuccessAt: null,
      lastError: null,
      nextRunAt: null,
      staleAt: null,
      alertedAt: null,
      customerMismatch: null,
      held: [],
      liftsPaused: [],
      pendingCount: null,
      pendingCountCapped: false,
      pendingExpiresAt: null,
      pendingCustomerChange: null,
    } satisfies Partial<SyncStatus>);
    log("directory.disconnect", { type: "directory", id: "google" });
  };
  /**
   * Changing an owner's or admin's role, removing them or resetting their
   * Google link needs the uncapped owner (#475): 403 owner_only otherwise.
   */
  const needsOwner = (m: Member) =>
    (m.role === "owner" || m.role === "admin") &&
    (me.user.role !== "owner" || cap() !== null);
  const findSpace = (id: unknown) => spaces.find((s) => s.id === id);
  const memberOf = (id: string) => members.find((m) => m.id === id);
  /** guests_read_only: authConfig.guestsReadOnly, true on hosted installs only (false self-hosted). */
  const guestsReadOnly = () => !o.selfHosted;
  const restrictionOf = (userId: string) => {
    const gs = restricted
      .filter((g) => groupMembers.get(g.groupId)?.includes(userId))
      .map((g) => ({ groupId: g.groupId, email: g.email, name: g.name }));
    const manual = manualRestricted.has(userId);
    return manual || gs.length > 0 ? { manual, groups: gs } : null;
  };
  const capOf = (u: Member | undefined): CapReason | null =>
    !u
      ? null
      : u.role === "guest" && guestsReadOnly()
        ? "guest"
        : restrictionOf(u.id)
          ? "restricted"
          : null;
  const cap = (): CapReason | null => capOf(me.user);
  /** A shared space's member rows plus org mappings, merged at read time (copies; personal: none). */
  const rowsOf = (s: SpaceRow): MemberRow[] => {
    const base = rows.get(s.id) ?? [];
    const live = (x: MemberRow) => !!(x.manualRole || x.syncRole);
    if (s.kind === "personal" || orgMappings.length === 0)
      return base.filter(live);
    const out = new Map(
      base.map((r) => [r.userId, { ...r, groups: [...r.groups] }]),
    );
    for (const m of orgMappings)
      for (const userId of groupMembers.get(m.groupId) ?? []) {
        // Every space roles are resolved at read time, as the server's
        // authz: no change to a space's rows (frozen included) drops them.
        const r = out.get(userId) ?? {
          userId,
          manualRole: null,
          syncRole: null,
          groups: [],
        };
        r.syncRole = maxRole(r.syncRole, m.role);
        if (!r.groups.some((g) => g.groupId === m.groupId))
          r.groups.push({ groupId: m.groupId, email: m.email, name: m.name });
        out.set(userId, r);
      }
    return [...out.values()].filter(live);
  };
  /** The stored (per-space) row for a user, created empty when missing. */
  const baseRow = (s: SpaceRow, userId: string): MemberRow => {
    const list = rows.get(s.id) ?? [];
    rows.set(s.id, list);
    let row = list.find((x) => x.userId === userId);
    if (!row) {
      row = { userId, manualRole: null, syncRole: null, groups: [] };
      list.push(row);
    }
    return row;
  };
  /** Frozen sync: drop the space's own rows (manual and synced) by hand; Every space roles stay. */
  const detach = (row: MemberRow) => {
    row.manualRole = null;
    row.syncRole = null;
    row.groups = [];
  };
  /** Their Every space role: the best org mapping role over their groups. */
  const everyRoleOf = (userId: string): SpaceRole | null =>
    maxRole(
      ...orgMappings
        .filter((m) => groupMembers.get(m.groupId)?.includes(userId))
        .map((m) => m.role),
    );
  /** 409 managed_by_org_mapping: an Every space group gives them everyRole here. */
  const managedByOrgMapping = (userId: string, everyRole: SpaceRole) =>
    err("managed_by_org_mapping", MANAGED_BY_ORG_MAPPING_MESSAGE, {
      userId,
      everyRole,
    });
  const roleIn = (s: SpaceRow, userId = me.user.id): SpaceRole | null => {
    if (s.kind === "personal") return s.ownerId === userId ? "manager" : null;
    const u = memberOf(userId);
    const r = rowsOf(s).find((x) => x.userId === userId);
    // allMembersRole never reaches guests or restricted members.
    const all =
      u && u.role !== "guest" && !restrictionOf(u.id) ? s.allMembersRole : null;
    return maxRole(r?.manualRole, r?.syncRole, all);
  };
  /** Shared-space artifacts the signed-in caller has no level on (refresh). */
  const hidden = new Set<string>();
  /**
   * decide() for a live artifact in shared space `s`, as the caller: a
   * manager role; else the better of their space role and share; else team
   * visibility for uncapped members; else public; else none. A cap lowers any
   * level to viewer.
   */
  const sharedLevel = (a: ArtifactSummary, s: SpaceRow): AccessLevel | null => {
    const capped = cap() !== null;
    const member = me.user.role !== "guest";
    const role = roleIn(s);
    // The page's own row and the rows on folders above it: the highest word.
    const mine = (x: { email: string }) =>
      x.email.toLowerCase() === me.user.email.toLowerCase();
    const rank: Record<string, number> = { editor: 3, commenter: 2, viewer: 1 };
    const share =
      [...(c.shares[a.id] ?? []), ...(o.folderShares?.[a.id] ?? [])]
        .filter(mine)
        .map((x) => x.role)
        .sort((x, y) => (rank[y] ?? 0) - (rank[x] ?? 0))[0] ?? null;
    let l: AccessLevel | null;
    if (role === "manager") l = "manager";
    else {
      const best = maxRole(role, share === "commenter" ? "viewer" : share);
      l =
        best === "editor" || best === "viewer"
          ? best
          : a.visibility === "team" && member && !capped
            ? "viewer"
            : a.visibility === "public"
              ? "viewer"
              : null;
    }
    return l && capped ? "viewer" : l;
  };
  const ref = (s: SpaceRow): SpaceRef => ({
    id: s.id,
    kind: s.kind,
    name: s.name,
    publicLinks: s.publicLinks,
  });
  const view = (s: SpaceRow): Space => ({
    ...ref(s),
    owner: (() => {
      const u = s.ownerId ? memberOf(s.ownerId) : undefined;
      return u ? { id: u.id, email: u.email, name: u.name } : null;
    })(),
    allMembersRole: s.allMembersRole,
    myRole: roleIn(s),
    memberCount: s.kind === "personal" ? 1 : rowsOf(s).length,
    artifactCount: artifacts.filter(
      (a) => a.space?.id === s.id && a.deletedAt === null,
    ).length,
    createdAt: s.createdAt,
    can: {
      manageMappings:
        s.kind === "shared" &&
        (isAdmin() || (roleIn(s) === "manager" && spaceManagerMappings)),
    },
  });
  /** groups[] with the role each mapping grants: the space's own (via "space") and Every space (via "every"). */
  const groupsView = (s: SpaceRow, r: MemberRow): SpaceMemberGroup[] =>
    r.groups.flatMap((g) => {
      const own = mappings.get(s.id)?.find((m) => m.groupId === g.groupId);
      const every = orgMappings.find((m) => m.groupId === g.groupId);
      const out: SpaceMemberGroup[] = [];
      if (own) out.push({ ...g, role: own.role, via: "space" });
      if (every) out.push({ ...g, role: every.role, via: "every" });
      return out.length > 0
        ? out
        : [{ ...g, role: r.syncRole ?? "viewer", via: "space" as const }];
    });
  const memberView = (s: SpaceRow, r: MemberRow): SpaceMember | null => {
    const u = memberOf(r.userId);
    if (!u) return null;
    const role = maxRole(r.manualRole, r.syncRole) as SpaceRole;
    return {
      userId: u.id,
      user: { id: u.id, email: u.email, name: u.name },
      status: u.status ?? "active",
      role,
      source:
        r.manualRole && RANK[r.manualRole] >= RANK[role] ? "manual" : "sync",
      manualRole: r.manualRole,
      syncRole: r.syncRole,
      groups: groupsView(s, r),
      cap: capOf(u),
      // As roleIn: allMembersRole never reaches guests or restricted members.
      allMembers:
        s.kind === "shared" && u.role !== "guest" && !restrictionOf(u.id)
          ? s.allMembersRole
          : null,
      // The detail only for a caller who can manage the space (cap still says restricted).
      restriction:
        cap() === null && (isAdmin() || roleIn(s) === "manager")
          ? restrictionOf(u.id)
          : null,
    };
  };
  /** Can the caller see this shared space (member or org admin)? */
  const visible = (s: SpaceRow) =>
    s.kind === "personal" ? s.ownerId === me.user.id : !!roleIn(s) || isAdmin();
  const levelIn = (s: SpaceRow): AccessLevel | null => {
    if (s.kind === "personal") return s.ownerId === me.user.id ? "owner" : null;
    const r = roleIn(s);
    return r === "manager" ? "manager" : r;
  };

  /**
   * The server's move source rule: the caller's own personal space, or a
   * shared space where they are an uncapped manager now (so an artifact they
   * lost their role on can't move, whatever its last can said).
   */
  const mayLeave = (a: ArtifactSummary) => {
    const s = findSpace(a.space?.id);
    if (!s) return false;
    if (s.kind === "personal") return s.id === me.user.id;
    return cap() === null && roleIn(s) === "manager";
  };

  const spacesOn = o.spaces ?? !o.selfHosted;
  const features = (): FeatureFlag[] => [
    ...new Set<FeatureFlag>([
      ...(spacesOn ? (["spaces"] as const) : []),
      ...(guestsReadOnly() ? (["guests_read_only"] as const) : []),
      "content_revocation",
      "usage_off",
      ...(directoryMode === "google"
        ? (["sync_google"] as const)
        : directoryMode === "frozen"
          ? (["sync_frozen"] as const)
          : []),
      // FEATURES can't set guests_read_only.
      ...(o.features ?? []).filter((f) => f !== "guests_read_only"),
    ]),
  ];
  const providers = (): AuthProviders =>
    mode === "access"
      ? {
          mode,
          providers: [{ id: "access", start: "/auth/login" }],
          hosted: !o.selfHosted,
        }
      : {
          mode,
          hosted: !o.selfHosted,
          providers: [
            ...(providerIds.includes("google")
              ? [
                  {
                    id: "google" as const,
                    start: "/auth/login/google",
                    domains: [MOCK_DOMAIN],
                  },
                ]
              : []),
            ...(providerIds.includes("microsoft")
              ? [
                  {
                    id: "microsoft" as const,
                    start: "/auth/login/microsoft",
                  },
                ]
              : []),
            ...(providerIds.includes("github")
              ? [
                  {
                    id: "github" as const,
                    start: "/auth/login/github",
                  },
                ]
              : []),
            ...(providerIds.includes("apple")
              ? [
                  {
                    id: "apple" as const,
                    start: "/auth/login/apple",
                  },
                ]
              : []),
            ...(providerIds.includes("email")
              ? [
                  {
                    id: "email" as const,
                    domainCodes: !providerIds.includes("google"),
                    guests: true,
                    ...(o.turnstile
                      ? { turnstileSiteKey: "1x00000000000000000000AA" }
                      : {}),
                  },
                ]
              : []),
          ],
        };

  /** Refresh Me's hosted fields and every artifact's space/can. Runs before each request. */
  /**
   * Shares above viewer on live artifacts to an active guest, or to an
   * address with no member yet (a guest at first Access sign-in), newest first.
   */
  const guestShareRows = () =>
    artifacts
      .filter((a) => a.deletedAt === null)
      .flatMap((a) =>
        [...(shares[a.id] ?? []), ...(o.folderShares?.[a.id] ?? [])]
          .filter((s) => {
            if (s.role !== "editor") return false;
            const m = members.find((x) => x.email === s.email);
            return (
              !m || (m.role === "guest" && (m.status ?? "active") === "active")
            );
          })
          .map((s) => ({ a, s })),
      )
      .sort((x, y) => y.s.createdAt.localeCompare(x.s.createdAt));
  /** The caller's own artifacts only. */
  const guestSharesNotice = (): GuestSharesNotice | null => {
    const rows = guestShareRows().filter(({ a }) => a.owner.id === me.user.id);
    if (rows.length === 0) return null;
    return {
      items: rows.slice(0, GUEST_SHARES_NOTICE_LIMIT).map(({ a, s }) => ({
        artifactId: a.id,
        title: a.title,
        guestEmail: s.email,
        role: "editor" as const,
      })),
      more: rows.length > GUEST_SHARES_NOTICE_LIMIT,
    };
  };
  /** The owner's install-wide summary: counts only, plus guest owners. */
  const guestSummaryNotice = (): GuestSummaryNotice | null => {
    const rows = guestShareRows();
    const owners = members
      .filter((m) => m.role === "guest" && (departed.get(m.id)?.live ?? 0) > 0)
      .map((m) => ({
        userId: m.id,
        email: m.email,
        artifacts: departed.get(m.id)?.live ?? 0,
        status: m.status ?? "active",
      }))
      .sort(
        (x, y) => y.artifacts - x.artifacts || x.email.localeCompare(y.email),
      );
    if (rows.length === 0 && owners.length === 0) return null;
    return {
      shares: rows.length,
      owners: new Set(rows.map(({ a }) => a.owner.id)).size,
      guestOwners: owners.slice(0, GUEST_OWNERS_NOTICE_LIMIT),
      more: owners.length > GUEST_OWNERS_NOTICE_LIMIT,
    };
  };
  const refresh = () => {
    me.instance.hosted = !o.selfHosted;
    me.instance.tier = o.tier === undefined ? "business" : o.tier;
    me.instance.billing = billingView();
    me.instance.signIn = {
      mode,
      providers: providers().providers.map((p) => p.id),
    };
    me.instance.features = features();
    const unhealthy = sync.healthy === false;
    me.instance.directory = {
      mode: directoryMode,
      healthy: sync.healthy,
      unhealthySince: sync.unhealthySince,
      banner: unhealthy && isAdmin(),
      tokensUnverified: unhealthy && isAdmin(),
      state: isAdmin() ? sync.state : null,
      // #2149: owners and admins learn whether a binding exists.
      ...(isAdmin() && directoryMode !== "off"
        ? { bound: sync.binding !== null }
        : {}),
      staleAt: isAdmin() ? sync.staleAt : null,
      heldSweeps: isAdmin()
        ? sync.held.filter((h) => !snoozedNow(h)).length
        : 0,
    };
    for (const m of members) m.restriction = restrictionOf(m.id);
    const myCap = cap();
    me.auth = {
      method: me.auth?.method ?? (mode === "access" ? "access" : "google"),
      readOnly: myCap !== null,
      cap: myCap,
      expiresAt: me.auth?.expiresAt ?? "2026-12-31T00:00:00.000Z",
    };
    // Parity 2: guest notices only emit when guests are read-only on an
    // Access-only install (never on self-hosted installs, where guests with
    // Editor access can edit directly).
    const accessOnly = guestsReadOnly() && mode === "access";
    const guestShares =
      accessOnly && me.user.role !== "guest" && !sharesDismissed.has(me.user.id)
        ? guestSharesNotice()
        : null;
    const guestSummary =
      accessOnly &&
      me.user.role === "owner" &&
      myCap === null &&
      !summaryDismissed
        ? guestSummaryNotice()
        : null;
    if (guestShares || guestSummary)
      me.notices = {
        ...(guestShares ? { guestShares } : {}),
        ...(guestSummary ? { guestSummary } : {}),
      };
    else delete me.notices;
    if (spacesOn) {
      me.personalSpaceId = me.user.id;
      me.spaces = spaces
        .filter((s) => s.kind === "shared" && roleIn(s))
        .map((s): MySpace => ({ ...ref(s), myRole: roleIn(s) as SpaceRole }))
        .sort((a, b) => a.name.localeCompare(b.name));
    }
    for (const a of artifacts) {
      const s =
        findSpace(a.space?.id) ??
        findSpace(a.owner.id) ??
        (spaces[0] as SpaceRow);
      // As the server (#1499 rule 11): a personal space is named only to its
      // owner (a former owner who is an Editor now gets no space reference).
      a.space =
        s.kind === "personal" && s.id !== me.user.id ? undefined : ref(s);
      // A shared space's live artifact: the caller's level, decide()'s order
      // (never a stale access); none hides it (404, unlisted).
      if (s.kind === "shared" && a.deletedAt === null) {
        const l = sharedLevel(a, s);
        if (l) {
          a.access = l;
          hidden.delete(a.id);
        } else hidden.add(a.id);
      }
      a.can = artifactCan(a.access, {
        personal: s.kind === "personal",
        cap: cap(),
        dataWriters: a.dataWriters,
      });
    }
  };

  // Seed: "Meeting notes" in Engineering, where the caller is manager.
  // (refresh recomputes every shared-space level per caller: sharedLevel.)
  const notes = artifacts.find((a) => a.title === "Meeting notes");
  if (notes && findSpace(ENG)) {
    notes.space = ref(findSpace(ENG) as SpaceRow);
    notes.access = "manager";
  }
  // Bob's "Onboarding guide" (the caller is a viewer): data writes are editors-only.
  const guide = artifacts.find((a) => a.title === "Onboarding guide");
  if (guide) guide.dataWriters = "editors";
  refresh();

  // ---- code flow state -----------------------------------------------------
  let pending: { email: string; attempts: number; next: string } | null = null;
  const requests = new Map<string, number>();
  const fails = new Map<string, number>();

  // ---- folders (#1499) ------------------------------------------------------
  const fm = createFolderMock({
    meId: () => me.user.id,
    err,
    body: c.body,
    isAnon: c.isAnon,
    cap,
    spacesOn,
    space: (id) => {
      const s = findSpace(id);
      return s ? { id: s.id, kind: s.kind, name: s.name } : undefined;
    },
    roleIn: (id) => {
      const s = findSpace(id);
      return s ? roleIn(s) : null;
    },
    artifacts,
    hidden: (id) => hidden.has(id),
  });

  // ---- publish hook (used by POST R.artifacts) -----------------------------
  /** Checks spaceId and folderId; returns a refusal, or the space (and folder) to place a new artifact in. */
  const checkPublish = (
    input: PublishInput & { spaceId?: string },
    existing: ArtifactSummary | undefined,
  ): Response | { space: SpaceRow | null; folderId?: string } => {
    if (input.folderId !== undefined) {
      if (existing && input.spaceId !== undefined)
        return err("use_move", "spaceId is only valid when creating; use move");
      if (existing)
        return err(
          "use_move",
          "folderId is only valid when creating; use move",
        );
      // A capped caller's create is refused before any folder is read.
      if (cap())
        return err("space_forbidden", "Read-only accounts can't publish");
      const t = fm.target(input.folderId, input.spaceId);
      if (t instanceof Response) return t;
      return { space: findSpace(t.spaceId) as SpaceRow, folderId: t.folderId };
    }
    if (input.spaceId === undefined)
      return {
        space: existing
          ? null
          : cap()
            ? null
            : (findSpace(me.user.id) as SpaceRow),
      };
    if (existing)
      return err("use_move", "spaceId is only valid when creating; use move");
    const s = findSpace(input.spaceId);
    if (!s || !visible(s)) return notFound();
    const r = roleIn(s);
    if (cap() || !r || r === "viewer")
      return err("space_forbidden", "You can't publish to this space");
    return { space: s };
  };
  const placeNew = (a: ArtifactSummary, s: SpaceRow | null) => {
    if (cap() && !s) return;
    const sp = s ?? (findSpace(me.user.id) as SpaceRow);
    a.space = ref(sp);
    a.access = levelIn(sp) ?? "owner";
    refresh();
  };
  /**
   * Making an artifact public in a space whose publicLinks is off: 403
   * public_links_off. Echoing "public" on an artifact that already is public
   * passes, as on the server.
   */
  const refusePublic = (
    space: { publicLinks: boolean } | null | undefined,
    visibility: string | undefined,
    current?: string,
  ) =>
    visibility === "public" &&
    current !== "public" &&
    space &&
    !space.publicLinks
      ? err("public_links_off", "Public links are off in this space")
      : null;
  /** A create by a capped caller (no spaceId) is refused too. */
  const refuseCappedCreate = () =>
    cap() ? err("space_forbidden", "Read-only accounts can't publish") : null;

  // ---- handlers --------------------------------------------------------------
  const authed =
    (
      fn: (ctx: {
        request: Request;
        params: Record<string, unknown>;
      }) => Response | Promise<Response>,
    ) =>
    (ctx: { request: Request; params: Record<string, unknown> }) =>
      c.isAnon(ctx.request)
        ? err("unauthorized", "Authentication required")
        : fn(ctx);
  const sharedSpace = (id: unknown): SpaceRow | Response => {
    const s = findSpace(id);
    if (!s || !visible(s)) return notFound();
    return s;
  };
  const syncOff = () =>
    directoryMode !== "google"
      ? err("directory_sync_off", "Directory sync is off or frozen")
      : null;
  /**
   * Space mapping gate: org admins pass; else the space's manager (no role:
   * 404). PUT (add or change) needs spaceManagerMappings on (403
   * directory_mapping_off); list and remove never do. Every role touched (PUT
   * body, the existing row) must be viewer|editor (403 space_forbidden).
   */
  const mappingGate = (
    s: SpaceRow,
    op: "list" | "put" | "remove",
    roles: (SpaceRole | undefined)[] = [],
  ): Response | null => {
    if (isAdmin()) return null;
    if (roleIn(s) !== "manager") return notFound();
    if (op === "put" && !spaceManagerMappings)
      return err(
        "directory_mapping_off",
        "Space managers can't change group mappings on this install",
      );
    if (
      roles.some(
        (r) =>
          r && !(SPACE_MANAGER_MAPPING_ROLES as readonly string[]).includes(r),
      )
    )
      return err(
        "space_forbidden",
        "Only an admin can change a manager mapping",
        { target: "mapping" },
      );
    return null;
  };
  let outsideSharing = !!o.selfHosted || billing.tier !== "business";
  const settingsView = () => ({
    outsideSharing,
    name: me.instance.name,
    defaultVisibility: me.instance.defaultVisibility,
    spaceManagerMappings,
  });
  const sp = "*/api/v1/spaces/:id";
  /**
   * R.memberTransfer's source rules: an owner or admin needs the owner
   * (#475, 403 owner_only); a departed member or any guest (parity 2)
   * qualifies; any other active member is 409 member_active.
   */
  const transferSourceError = (m: Member) => {
    if (needsOwner(m))
      return err("owner_only", "Only the owner can manage an owner or admin");
    if ((m.status ?? "active") === "active" && m.role !== "guest")
      return err("member_active", "Suspend or remove the member first");
    return null;
  };
  const validSuccessor = (u: Member | undefined): u is Member =>
    !!u &&
    u.role !== "guest" &&
    (u.status ?? "active") === "active" &&
    !restrictionOf(u.id);

  const handlers: HttpHandler[] = [
    http.all("*", () => {
      refresh();
      return undefined;
    }),
    // -- spaces off: requireSpaces, before any other rule
    ...(spacesOn
      ? []
      : [
          http.all("*/api/v1/spaces", () => notFound()),
          http.all("*/api/v1/spaces/*", () => notFound()),
        ]),
    // -- break-glass (P3 T18): the mismatch owner's Me
    ...(o.breakGlass
      ? [
          http.get("*/api/v1/me", () =>
            c.err(
              "break_glass_required",
              "Directory sync is blocked by a Google Workspace mismatch",
              { fresh: o.breakGlass === "fresh" },
            ),
          ),
        ]
      : []),
    // -- sign-in
    http.get("*/auth/providers", () => HttpResponse.json(providers())),
    http.get("*/auth/login/google", ({ request }) => {
      if (mode !== "direct" || !providerIds.includes("google"))
        return notFound();
      const next = new URL(request.url).searchParams.get("next") ?? "/";
      return new HttpResponse(null, {
        status: 302,
        headers: {
          location: `https://accounts.google.com/o/oauth2/v2/auth?mock=1&next=${encodeURIComponent(next)}`,
        },
      });
    }),
    // Mock only: the Google round trip, done. ?mock_email signs that active
    // member in (method google) and 302s to /; anyone else to SIGN_IN_PAGE.
    http.get("*/auth/callback/google", ({ request }) => {
      if (mode !== "direct" || !providerIds.includes("google"))
        return notFound();
      const email = new URL(request.url).searchParams
        .get("mock_email")
        ?.toLowerCase();
      const u = members.find(
        (m) => m.email === email && m.status === "active" && m.role !== "guest",
      );
      if (!u)
        return new HttpResponse(null, {
          status: 302,
          headers: { location: "/sign-in?error=no_access&via=google" },
        });
      me.user = u;
      me.auth = {
        method: "google",
        readOnly: false,
        cap: null,
        expiresAt: new Date(Date.now() + 168 * 3600_000).toISOString(),
      };
      refresh();
      return new HttpResponse(null, {
        status: 302,
        headers: { location: "/" },
      });
    }),
    http.post("*/auth/code/request", async ({ request }) => {
      if (mode !== "direct" || !providerIds.includes("email"))
        return notFound();
      const r = await c.body(request, CodeRequestSchema);
      if (r.error) return r.error;
      if (o.turnstile && !r.data.turnstileToken)
        return err("turnstile_required", "Complete the verification", {
          field: "turnstile",
          required: true,
        });
      if (o.turnstile && r.data.turnstileToken === "fail")
        return err("turnstile_failed", "Verification failed; try again");
      // { link: true } finishes a Google login; the mock has no such cookie.
      // { invite } needs a signed token; the mock has no invite emails.
      if ("link" in r.data || "invite" in r.data)
        return err("bad_request", "Invalid email", { field: "email" });
      const email = r.data.email.toLowerCase();
      const n = (requests.get(email) ?? 0) + 1;
      requests.set(email, n);
      if (n > 5)
        return err("rate_limited", "Too many codes requested", {
          retryAfter: 3600,
          scope: "email",
        });
      // A domain member with domainCodes off signs in with Google: the same
      // 202, but no code is sent (as the server).
      const domainCodes = !providerIds.includes("google");
      pending =
        !domainCodes && email.endsWith(`@${MOCK_DOMAIN}`)
          ? null
          : { email, attempts: 0, next: r.data.next ?? "/" };
      return HttpResponse.json(
        {
          maskedEmail: mask(email),
          expiresIn: CODE_POLICY.ttlSec,
          resendAfter: CODE_POLICY.resendAfterSec,
          codeLength: CODE_POLICY.length,
        },
        { status: 202 },
      );
    }),
    http.post("*/auth/code/verify", async ({ request }) => {
      const r = await c.body(request, CodeVerifySchema);
      if (r.error) return r.error;
      if (!pending)
        return err("unauthorized", "Start over", { reason: "no_pending" });
      const p = pending;
      if ((fails.get(p.email) ?? 0) >= 10)
        return err("rate_limited", "Too many attempts", {
          retryAfter: 3600,
          scope: "email",
        });
      if (normalizeCode(r.data.code) !== HOSTED_MOCK_CODE) {
        p.attempts++;
        fails.set(p.email, (fails.get(p.email) ?? 0) + 1);
        if (p.attempts >= CODE_POLICY.maxAttempts) {
          pending = null;
          return err("unauthorized", "Code expired", { reason: "expired" });
        }
        return err("unauthorized", "Wrong code", {
          reason: "invalid_code",
          attemptsLeft: CODE_POLICY.maxAttempts - p.attempts,
        });
      }
      pending = null;
      let u = members.find((m) => m.email === p.email);
      if (!u) {
        u = {
          id: newId(),
          email: p.email,
          name: null,
          role: p.email.endsWith(`@${MOCK_DOMAIN}`) ? "member" : "guest",
          lastSeenAt: null,
          status: "active",
          identities: [],
        };
        members.push(u);
        spaces.push({
          id: u.id,
          kind: "personal",
          name: u.email,
          ownerId: u.id,
          allMembersRole: null,
          publicLinks: true,
          createdAt: iso(),
        });
      }
      if (u.status !== "active")
        return err("unauthorized", "Wrong code", {
          reason: "invalid_code",
          attemptsLeft: 0,
        });
      me.user = u;
      me.auth = {
        method: "code",
        readOnly: false,
        cap: null,
        expiresAt: new Date(
          Date.now() + (u.role === "guest" ? 24 : 168) * 3600_000,
        ).toISOString(),
      };
      refresh();
      return HttpResponse.json({
        next: p.next,
        user: u,
        readOnly: me.auth.readOnly,
      });
    }),
    http.post("*/__test/otp/latest", async ({ request }) => {
      const r = await c.body(request, OtpLatestInputSchema);
      if (r.error) return r.error;
      return pending && pending.email === r.data.email.toLowerCase()
        ? HttpResponse.json({ code: HOSTED_MOCK_CODE })
        : notFound();
    }),
    // -- usage_off
    http.get("*/api/v1/usage", () =>
      features().includes("usage_off") ? notFound() : undefined,
    ),
    // -- members: acting on an owner or admin is owner-only (#475); anything
    // else falls through to the base handlers.
    ...(["patch", "delete"] as const).map((method) =>
      http[method]("*/api/v1/members/:id", ({ request, params }) => {
        const m = memberOf(params.id as string);
        if (c.isAnon(request) || !m || !isAdmin() || !needsOwner(m))
          return undefined;
        return err("owner_only", "Only the owner can manage an owner or admin");
      }),
    ),
    // -- invite reachability (review item 11), the server's rules for the
    // mock's providers: Google admits MOCK_DOMAIN (outside it, only maybe: a
    // Workspace secondary domain, so signIn "uncertain"); codes admit
    // MOCK_DOMAIN only while Google is off (domainCodes). Reachable invites
    // fall through to the base handler.
    // -- self-serve billing: Checkout, Portal and the usage report (owner
    // and admins; others 404), and the plan refusal on invites.
    // #5702: a forced plan read that never answers; otherwise the base /me.
    http.get("*/api/v1/me", async ({ request }) => {
      if (
        o.planReadHangs &&
        new URL(request.url).searchParams.has("refreshPlan")
      )
        await delay("infinite");
      return undefined;
    }),
    http.get("*/api/v1/billing/ai-credits", ({ request }) =>
      o.aiCredits && !c.isAnon(request) && isAdmin()
        ? HttpResponse.json(o.aiCredits)
        : undefined,
    ),
    http.post("*/api/v1/billing/ai-credits/checkout", async ({ request }) => {
      if (!o.aiCredits || c.isAnon(request) || !isAdmin()) return undefined;
      const r = await c.body(request, AiCreditsCheckoutInputSchema);
      if (r.error) return r.error;
      return (
        quoteRefusal(r.data.quote) ??
        billingUrl("checkout", `_ai_${r.data.packUsd}`)
      );
    }),
    http.post("*/api/v1/billing/checkout", async ({ request }) => {
      if (o.selfHosted || c.isAnon(request) || !isAdmin()) return notFound();
      const r = await c.body(request, BillingCheckoutInputSchema);
      if (r.error) return r.error;
      if (o.billingDown)
        return err("billing_unavailable", "Billing is unavailable");
      const refused = quoteRefusal(r.data.quote);
      if (refused) return refused;
      // Solo names its interval (the schema refuses a missing one); a yearly
      // Team or Business echoes its seats so the dashboard can show them.
      return billingUrl(
        "checkout",
        r.data.tier === "solo"
          ? `_solo_${r.data.interval}`
          : r.data.seats !== undefined
            ? `_${r.data.tier}_year_${r.data.seats}`
            : "",
      );
    }),
    http.post("*/api/v1/billing/portal", ({ request }) => {
      if (o.selfHosted || c.isAnon(request) || !isAdmin()) return notFound();
      if (o.billingDown)
        return err("billing_unavailable", "Billing is unavailable");
      // The server's answer when billing has no Stripe customer.
      if (billing.hasCustomer === false)
        return err("no_billing_customer", "No billing account");
      return billingUrl("portal");
    }),
    http.post("*/api/v1/billing/usage", ({ request }) => {
      if (o.selfHosted || c.isAnon(request) || !isAdmin()) return notFound();
      if (o.billingDown)
        return err("billing_unavailable", "Billing is unavailable");
      return HttpResponse.json({
        month: new Date().toISOString().slice(0, 7),
        count: billing.creatorsThisMonth ?? 0,
      });
    }),
    // -- referral invites (cloud#862 Slice 3): the owner only, on hosted.
    http.get("*/api/v1/referrals", ({ request }) => {
      if (!refOk(request)) return notFound();
      if (refs === "down") return refDown();
      return HttpResponse.json(refs);
    }),
    http.post("*/api/v1/referrals/invites", async ({ request }) => {
      if (!refOk(request)) return notFound();
      const r = await c.body(request, ReferralCreateInputSchema);
      if (r.error) return r.error;
      if (refs === "down" || !refs) return refDown();
      if (refs.quota.left <= 0)
        return err("invites_used", "All 6 invites are used.");
      const email = r.data.email?.trim().toLowerCase() || null;
      if (email && !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email))
        return err("bad_request", "That doesn't look like an email address.");
      if (email && email === me.user.email.toLowerCase())
        return err("self_invite", "You can't invite your own address.");
      if (
        email &&
        refs.invites.some((i) => i.sentTo === email && i.state !== "revoked")
      )
        return err("already_invited", "You already invited that address.");
      const code = `OA-${newId().slice(0, 4).toUpperCase()}-${newId().slice(0, 4).toUpperCase()}`;
      const made: ReferralInvite = {
        code,
        sentTo: email,
        joinedAs: null,
        state: "unused",
        event: null,
        createdAt: new Date().toISOString(),
        joinedAt: null,
        earnedAt: null,
        link: `https://open-artifacts.com/i/${code}`,
      };
      refs.invites.unshift(made);
      refs.quota = {
        ...refs.quota,
        used: refs.quota.used + 1,
        left: refs.quota.left - 1,
      };
      return HttpResponse.json(refs, { status: 201 });
    }),
    http.post("*/api/v1/referrals/revoke", async ({ request }) => {
      if (!refOk(request)) return notFound();
      const r = await c.body(request, ReferralRevokeInputSchema);
      if (r.error) return r.error;
      if (refs === "down" || !refs) return refDown();
      const inv = refs.invites.find((i) => i.code === r.data.code);
      if (!inv) return notFound();
      if (inv.state !== "unused")
        return err(
          "invite_not_pending",
          "Someone already signed up with that invite, or it was taken back.",
        );
      inv.state = "revoked";
      refs.quota = {
        ...refs.quota,
        used: refs.quota.used - 1,
        left: refs.quota.left + 1,
      };
      return HttpResponse.json(refs);
    }),
    // -- solo_unpaid (view-only, the owner included): publishing, restoring,
    // uploads, live-data and storage writes answer 403 plan_read_only. Reads,
    // sharing and visibility keep working, as on the server.
    // Data writes are refused for anonymous callers too; the rest need a
    // sign-in first (the base handlers answer their 401).
    ...(
      [
        ["post", "*/api/v1/artifacts", true],
        ["post", "*/api/v1/artifacts/:id/versions", true],
        ["post", "*/api/v1/artifacts/:id/versions/:v/restore", true],
        ["post", "*/api/v1/uploads", true],
        ["put", "*/api/v1/artifacts/:id/data", false],
        ["put", "*/api/v1/artifacts/:id/data/*", false],
        ["patch", "*/api/v1/artifacts/:id/data/*", false],
        ["delete", "*/api/v1/artifacts/:id/data/*", false],
        ["put", "*/api/v1/artifacts/:id/storage/*", true],
        ["delete", "*/api/v1/artifacts/:id/storage/*", true],
      ] as const
    ).map(([method, path, signedIn]) =>
      http[method](path, ({ request }) =>
        !o.selfHosted &&
        !(signedIn && c.isAnon(request)) &&
        billing.reason === "solo_unpaid" &&
        billing.readOnly
          ? err("plan_read_only", "Publishing is paused", {
              tier: billing.tier,
              reason: "solo_unpaid",
            } satisfies PlanRefusalDetails)
          : undefined,
      ),
    ),
    http.post("*/api/v1/members", async ({ request }) => {
      if (!c.isAnon(request) && isAdmin()) {
        const refused = planRefusal();
        if (refused) return refused;
      }
      if (mode === "access" || c.isAnon(request)) return undefined;
      const r = await c.body(request.clone(), MemberInviteSchema);
      if (r.error) return undefined;
      const email = r.data.email.toLowerCase();
      // An existing removed row is a 409 before reachability (as the server).
      const removed = members.find(
        (m) => m.email === email && m.status === "removed",
      );
      if (removed && lapsed.has(removed.id))
        return err(
          "guest_lapsed",
          "This guest left when their last share went; share an artifact with them to bring them back",
        );
      if (removed)
        return err(
          "member_removed",
          "This person was removed. Restore them instead.",
          { userId: removed.id },
        );
      const inDomain = email.endsWith(`@${MOCK_DOMAIN}`);
      const google = providerIds.includes("google");
      const codes = providerIds.includes("email");
      if (inDomain && (google || codes)) return undefined;
      // #3184: with codes on, any invited row signs in by code.
      if (!google && codes) return undefined;
      if (!google) {
        const reason = inDomain ? "no_sign_in_method" : "outside_domains";
        return err("invite_unreachable", INVITE_UNREACHABLE_MESSAGE[reason], {
          field: "email",
          reason,
        });
      }
      if (members.some((m) => m.email === email))
        return err("conflict", "Already a member");
      const m: Member = {
        id: newId(),
        email,
        name: r.data.name ?? null,
        role: r.data.role,
        lastSeenAt: null,
        status: "active",
      };
      members.push(m);
      return HttpResponse.json(
        {
          ...m,
          emailed: false,
          signIn: { status: "uncertain", reason: "outside_domains" },
          signInMethods: codes ? ["google", "email"] : ["google"],
        },
        { status: 201 },
      );
    }),
    // -- members (status filter), departed transfer, identity reset
    http.get(
      "*/api/v1/members",
      authed(({ request }) => {
        const q = new URL(request.url).searchParams;
        const r = MembersQuerySchema.safeParse(
          q.has("status") ? { status: q.get("status") } : {},
        );
        if (!r.success)
          return err("bad_request", "Invalid query", r.error.issues);
        // Org owners and admins only, as the server (members.manage): space
        // managers search R.spaceCandidates instead.
        if (!isAdmin()) return notFound();
        // directoryManaged (#1146), as the server: Google sync on and
        // connected, no Google link, an address in MOCK_DOMAIN, not the
        // owner, not removed (Dan by default).
        const managed = (m: Member) =>
          directoryMode === "google" &&
          !!sync.binding &&
          m.role !== "owner" &&
          (m.status ?? "active") !== "removed" &&
          m.email.endsWith(`@${MOCK_DOMAIN}`) &&
          !(m.identities ?? []).includes("google");
        return HttpResponse.json(
          members
            .filter(
              (m) =>
                r.data.status.includes(m.status ?? "active") &&
                !erased.has(m.id),
            )
            .map((m) => ({
              ...m,
              ...(mockSetup(m) ? { setup: mockSetup(m) } : {}),
              ...(m.role === "guest" && (departed.get(m.id)?.live ?? 0) > 0
                ? { personalArtifacts: true }
                : {}),
              // As the server: a departed member with artifacts, trash included.
              ...((m.status ?? "active") !== "active" &&
              (departed.get(m.id)?.live ?? 0) +
                (departed.get(m.id)?.deleted ?? 0) >
                0
                ? { transferable: true }
                : {}),
              ...(managed(m) ? { directoryManaged: true } : {}),
            })),
        );
      }),
    ),
    http.get(
      "*/api/v1/members/:id/transfer",
      authed(({ params }) => {
        const m = memberOf(params.id as string);
        if (!m || !isAdmin()) return notFound();
        const bad = transferSourceError(m);
        if (bad) return bad;
        return HttpResponse.json(departed.get(m.id) ?? { live: 0, deleted: 0 });
      }),
    ),
    http.post(
      "*/api/v1/members/:id/transfer",
      authed(async ({ request, params }) => {
        const m = memberOf(params.id as string);
        if (!m || !isAdmin()) return notFound();
        const r = await c.body(request, TransferInputSchema);
        if (r.error) return r.error;
        const bad = transferSourceError(m);
        if (bad) return bad;
        const to = r.data.to;
        if (to.kind === "user") {
          const u = memberOf(to.userId);
          if (!validSuccessor(u))
            return err("invalid_successor", "Pick an active member");
        } else {
          if (!spacesOn) return notFound();
          const s = findSpace(to.spaceId);
          if (!s) return notFound();
          if (s.kind === "personal")
            return err("space_personal", "Pick a shared space");
        }
        const left = departed.get(m.id) ?? { live: 0, deleted: 0 };
        const total = left.live + left.deleted;
        const moved = Math.min(TRANSFER_PAGE, total);
        const liveMoved = Math.min(moved, left.live);
        left.live -= liveMoved;
        left.deleted -= moved - liveMoved;
        departed.set(m.id, left);
        log("artifact.transfer", { type: "user", id: m.id }, null, {
          moved,
        });
        const remaining = left.live + left.deleted;
        return HttpResponse.json({
          moved,
          remaining,
          nextCursor: remaining > 0 ? btoa(String(moved)) : null,
        });
      }),
    ),
    // Parity 1: a removed member or admin comes back active as a member, a
    // removed guest as a guest, the manual restriction kept. A lapsed guest
    // is 409 guest_lapsed; directory removals aren't modelled here.
    http.post(
      "*/api/v1/members/:id/restore",
      authed(({ params }) => {
        const m = memberOf(params.id as string);
        if (!m || !isAdmin()) return notFound();
        if (needsOwner(m))
          return err(
            "owner_only",
            "Only the owner can manage an owner or admin",
          );
        if (m.status !== "removed")
          return err("member_active", "This member isn't removed");
        if (erased.has(m.id))
          return err(
            "member_erased",
            "This person was erased. Invite them instead.",
          );
        if (lapsed.has(m.id))
          return err(
            "guest_lapsed",
            "This guest left when their last share went; share an artifact with them to bring them back",
          );
        m.status = "active";
        if (m.role !== "guest") m.role = "member";
        log("user.status", { type: "user", id: m.id }, null, {
          status: "active",
          reason: "admin_restore",
        });
        return HttpResponse.json(m);
      }),
    ),
    // #1204: erase a removed person with nothing left in their personal
    // space. The address becomes the placeholder and the names go; the row
    // leaves the Departed list. Idempotent. The server's cookie-session-only
    // rule isn't modelled (the mock has no PATs on REST).
    http.post(
      "*/api/v1/members/:id/erase",
      authed(({ params }) => {
        const m = memberOf(params.id as string);
        if (!m || !isAdmin()) return notFound();
        if (needsOwner(m))
          return err(
            "owner_only",
            "Only the owner can manage an owner or admin",
          );
        if (m.status !== "removed" || m.role === "owner")
          return err("member_active", "This member isn't removed");
        if (erased.has(m.id)) return noContent();
        const left = departed.get(m.id) ?? { live: 0, deleted: 0 };
        if (left.live + left.deleted > 0)
          return err(
            "member_owns_artifacts",
            "Transfer their artifacts first",
            { live: left.live, deleted: left.deleted },
          );
        erased.add(m.id);
        lapsed.delete(m.id);
        m.email = `removed+${m.id}@invalid`;
        m.name = null;
        m.lastSeenAt = null;
        log("user.erased", { type: "user", id: m.id });
        return noContent();
      }),
    ),
    ...(["put", "delete"] as const).map((method) =>
      http[method](
        "*/api/v1/members/:id/restricted",
        authed(({ params }) => {
          const m = memberOf(params.id as string);
          if (!m || !isAdmin()) return notFound();
          const on = method === "put";
          if (on && (m.role === "owner" || m.role === "admin"))
            return err(
              "restrict_admin",
              "Owners and admins can't be restricted",
            );
          if (on !== manualRestricted.has(m.id)) {
            if (on) manualRestricted.add(m.id);
            else manualRestricted.delete(m.id);
            log(on ? "restricted.set" : "restricted.remove", {
              type: "user",
              id: m.id,
            });
          }
          refresh();
          return HttpResponse.json(m);
        }),
      ),
    ),
    http.delete(
      "*/api/v1/members/:id/identities/:provider",
      authed(({ params }) => {
        const m = memberOf(params.id as string);
        if (!m || !isAdmin() || params.provider !== "google") return notFound();
        // Resetting an admin's link signs a peer admin out: owner only. By
        // role, before the link, so a refusal never reveals one (#475).
        if (needsOwner(m))
          return err("owner_only", "Only the owner can reset an admin's link");
        if (m.role === "owner" || !m.identities?.includes("google"))
          return notFound();
        m.identities = (m.identities ?? []).filter((x) => x !== "google");
        log("identity.reset", { type: "user", id: m.id });
        return noContent();
      }),
    ),
    // -- move and transfer
    http.post(
      "*/api/v1/artifacts/:id/move",
      authed(async ({ request, params }) => {
        const a = artifacts.find(
          (x) => x.id === params.id && x.deletedAt === null,
        );
        // As the server: never a stale can (an artifact the caller no longer
        // reaches): a shared source needs the caller's manager role there now.
        if (!a?.can?.move || !mayLeave(a)) return notFound();
        const r = await c.body(request, MoveArtifactInputSchema);
        if (r.error) return r.error;
        const s = findSpace(r.data.spaceId);
        if (!s) return notFound();
        // Someone else's personal space is 404 (no user-id oracle); one's
        // own is 400 space_personal.
        if (s.kind === "personal" && s.id !== me.user.id) return notFound();
        if (s.kind === "personal")
          return err(
            "space_personal",
            "Artifacts move into shared spaces only",
          );
        if (!visible(s)) return notFound();
        const role = roleIn(s);
        if (!role || role === "viewer")
          return err("space_forbidden", "You can't publish to this space");
        a.space = ref(s);
        a.access = levelIn(s) as AccessLevel;
        // Public links off in the target: public becomes team in the same
        // batch (the server also closes its anonymous sockets).
        if (!s.publicLinks && a.visibility === "public") a.visibility = "team";
        log("artifact.move", { type: "artifact", id: a.id }, s.id);
        refresh();
        return HttpResponse.json(a);
      }),
    ),
    http.post(
      "*/api/v1/artifacts/:id/transfer",
      authed(async ({ request, params }) => {
        const a = artifacts.find(
          (x) => x.id === params.id && x.deletedAt === null,
        );
        // As the server: only the caller's own personal artifact, now.
        if (!a?.can?.transfer || a.space?.id !== me.user.id) return notFound();
        const r = await c.body(request, TransferArtifactInputSchema);
        if (r.error) return r.error;
        const u = memberOf(r.data.userId);
        if (!validSuccessor(u) || u.id === me.user.id)
          return err("invalid_successor", "Pick an active member");
        const s = findSpace(u.id) as SpaceRow;
        a.space = ref(s);
        a.owner = { id: u.id, email: u.email, name: u.name };
        a.access = "editor";
        const list = shares[a.id] ?? [];
        shares[a.id] = list;
        if (me.user.email && !list.some((x) => x.email === me.user.email))
          list.push({ email: me.user.email, role: "editor", createdAt: iso() });
        log("artifact.transfer", { type: "artifact", id: a.id }, s.id);
        refresh();
        return HttpResponse.json(a);
      }),
    ),
    // -- folders (#1499)
    ...fm.handlers,
    // -- spaces
    http.get(
      "*/api/v1/spaces",
      authed(({ request }) => {
        const q = new URL(request.url).searchParams;
        const kind = q.get("kind");
        const list = spaces
          .filter((s) => visible(s) && (!kind || s.kind === kind))
          .map(view)
          .sort((a, b) =>
            a.kind === b.kind
              ? a.name.localeCompare(b.name)
              : a.kind === "personal"
                ? -1
                : 1,
          );
        return page(list, q);
      }),
    ),
    http.post(
      "*/api/v1/spaces",
      authed(async ({ request }) => {
        if (!isAdmin()) return notFound();
        // A team route (server route-policy-table TEAM_ROUTES): Solo is refused.
        const refused = teamRefusal();
        if (refused) return refused;
        const r = await c.body(request, SpaceCreateSchema);
        if (r.error) return r.error;
        const { addMe, ...data } = r.data;
        const s: SpaceRow = {
          id: newId(),
          kind: "shared",
          ownerId: null,
          createdAt: iso(),
          ...data,
        };
        spaces.push(s);
        // addMe (the default): the creator is a manual manager; false: no row.
        rows.set(
          s.id,
          addMe
            ? [
                {
                  userId: me.user.id,
                  manualRole: "manager",
                  syncRole: null,
                  groups: [],
                },
              ]
            : [],
        );
        log("space.create", { type: "space", id: s.id }, s.id);
        if (addMe)
          log("space.member.add", { type: "user", id: me.user.id }, s.id, {
            role: "manager",
          });
        refresh();
        return HttpResponse.json(view(s), { status: 201 });
      }),
    ),
    http.get(
      sp,
      authed(({ params }) => {
        const s = sharedSpace(params.id);
        return s instanceof Response ? s : HttpResponse.json(view(s));
      }),
    ),
    http.patch(
      sp,
      authed(async ({ request, params }) => {
        const s = sharedSpace(params.id);
        if (s instanceof Response) return s;
        if (s.kind === "personal")
          return err("space_personal", "Personal spaces can't be changed");
        const r = await c.body(request, SpacePatchSchema);
        if (r.error) return r.error;
        const manager = roleIn(s) === "manager";
        const keys = Object.keys(r.data);
        const allowed = isAdmin()
          ? true
          : manager &&
            keys.every((k) =>
              (SPACE_MANAGER_FIELDS as readonly string[]).includes(k),
            );
        if (!allowed) return notFound();
        if (
          r.data.publicLinks !== undefined &&
          r.data.publicLinks !== s.publicLinks
        ) {
          // Off refuses NEW public links only (decided): existing public
          // artifacts, their links and sockets keep working; nothing is rewritten.
          log("space.public_links", { type: "space", id: s.id }, s.id, {
            publicLinks: r.data.publicLinks,
          });
        }
        // As the server: space.update only when name or allMembersRole
        // actually changes (publicLinks has its own space.public_links).
        const fields = [
          ...(r.data.name !== undefined && r.data.name !== s.name
            ? ["name"]
            : []),
          ...(r.data.allMembersRole !== undefined &&
          r.data.allMembersRole !== s.allMembersRole
            ? ["allMembersRole"]
            : []),
        ];
        Object.assign(s, r.data);
        if (fields.length)
          log("space.update", { type: "space", id: s.id }, s.id, {
            fields,
            ...(r.data.allMembersRole !== undefined
              ? { allMembersRole: r.data.allMembersRole }
              : {}),
          });
        refresh();
        return HttpResponse.json(view(s));
      }),
    ),
    http.delete(
      sp,
      authed(({ params }) => {
        const s = sharedSpace(params.id);
        if (s instanceof Response) return s;
        if (s.kind === "personal")
          return err("space_personal", "Personal spaces can't be deleted");
        if (!isAdmin()) return notFound();
        if (artifacts.some((a) => a.space?.id === s.id))
          return err(
            "space_not_empty",
            "Move or delete its artifacts first. Deleted artifacts count until the trash clears them, 30 days after deletion.",
          );
        spaces.splice(spaces.indexOf(s), 1);
        log("space.delete", { type: "space", id: s.id }, s.id);
        return noContent();
      }),
    ),
    http.get(
      `${sp}/members`,
      authed(async ({ request, params }) => {
        const s = sharedSpace(params.id);
        if (s instanceof Response) return s;
        if (s.kind === "personal")
          return err("space_personal", "Personal spaces have no members");
        const qs = new URL(request.url).searchParams;
        const raw: Record<string, string> = {};
        qs.forEach((v, k) => {
          raw[k] = v;
        });
        const q = SpaceMembersQuerySchema.safeParse(raw);
        if (!q.success)
          return err("bad_request", "Invalid query", q.error.issues);
        const needle = q.data.q?.toLowerCase();
        const list = rowsOf(s)
          .map((r) => memberView(s, r))
          .filter((x): x is SpaceMember => x !== null)
          .filter(
            (m) =>
              (!needle ||
                (m.user.email ?? "").toLowerCase().startsWith(needle) ||
                (m.user.name ?? "")
                  .toLowerCase()
                  .split(/\s+/)
                  .some((w) => w.startsWith(needle))) &&
              (!q.data.group ||
                m.groups.some((g) => g.groupId === q.data.group)),
          );
        const res = page(list, qs);
        // Page<SpaceMember> plus the filtered total.
        return HttpResponse.json({ ...(await res.json()), total: list.length });
      }),
    ),
    http.get(
      `${sp}/candidates`,
      authed(({ request, params }) => {
        const s = sharedSpace(params.id);
        if (s instanceof Response) return s;
        if (s.kind === "personal")
          return err("space_personal", "Personal spaces have no members");
        // An uncapped org admin or an uncapped manager of this space.
        if (!isAdmin() && (roleIn(s) !== "manager" || cap() !== null))
          return notFound();
        const qs = new URL(request.url).searchParams;
        const raw: Record<string, string> = {};
        qs.forEach((v, k) => {
          raw[k] = v;
        });
        const q = SpaceCandidatesQuerySchema.safeParse(raw);
        if (!q.success)
          return err("bad_request", "Invalid query", q.error.issues);
        const needle = q.data.q?.toLowerCase();
        const here = rowsOf(s);
        const list = members
          .filter(
            (m) =>
              m.role !== "guest" &&
              (m.status ?? "active") === "active" &&
              (!needle ||
                m.email.toLowerCase().startsWith(needle) ||
                (m.name ?? "")
                  .toLowerCase()
                  .split(/\s+/)
                  .some((w) => w.startsWith(needle))),
          )
          .sort((a, b) =>
            a.email === b.email
              ? a.id < b.id
                ? -1
                : 1
              : a.email < b.email
                ? -1
                : 1,
          )
          .map((m): SpaceCandidate => {
            const r = here.find((x) => x.userId === m.id);
            return {
              id: m.id,
              email: m.email,
              name: m.name,
              role: m.role,
              restriction: restrictionOf(m.id),
              spaceRole: r ? maxRole(r.manualRole, r.syncRole) : null,
            };
          });
        return page(list, qs, 20);
      }),
    ),
    http.post(
      `${sp}/members/self`,
      authed(async ({ request, params }) => {
        const s = findSpace(params.id);
        if (!s || !isAdmin()) return notFound();
        if (s.kind === "personal")
          return err(
            "space_personal",
            "Admins can add themselves to shared spaces only",
          );
        const r = await c.body(request, SpaceMemberPutSchema);
        if (r.error) return r.error;
        const list = rows.get(s.id) ?? [];
        rows.set(s.id, list);
        let row = list.find((x) => x.userId === me.user.id);
        if (!row) {
          row = {
            userId: me.user.id,
            manualRole: null,
            syncRole: null,
            groups: [],
          };
          list.push(row);
        }
        row.manualRole = r.data.role;
        // The server also notifies the space's managers.
        log("space.admin_self_add", { type: "user", id: me.user.id }, s.id, {
          role: r.data.role,
        });
        refresh();
        return HttpResponse.json(memberView(s, row), { status: 201 });
      }),
    ),
    http.put(
      `${sp}/members/:userId`,
      authed(async ({ request, params }) => {
        const s = sharedSpace(params.id);
        if (s instanceof Response) return s;
        if (s.kind === "personal")
          return err("space_personal", "Personal spaces have no members");
        if (!isAdmin() && roleIn(s) !== "manager") return notFound();
        // The body first, then an existing, active member (as the server): else 404.
        const r = await c.body(request, SpaceMemberPutSchema);
        if (r.error) return r.error;
        const u = memberOf(params.userId as string);
        if (!u || (u.status ?? "active") !== "active") return notFound();
        const cur = rowsOf(s).find((x) => x.userId === u.id);
        // Only an org admin grants Manager or changes a peer manager (a
        // manager row by hand or synced; the frozen override included).
        if (
          !isAdmin() &&
          (r.data.role === "manager" ||
            cur?.manualRole === "manager" ||
            cur?.syncRole === "manager")
        )
          return err(
            "space_forbidden",
            "Only an admin can grant or change the Manager role",
            { target: "member" },
          );
        // The space's own rows (manual, synced), without Every space roles.
        const own = rows.get(s.id)?.find((x) => x.userId === u.id);
        // An Every space group's role is a floor (sync live or frozen):
        // below it 409; equal to it with no row here, a no-op.
        const every = everyRoleOf(u.id);
        if (every && RANK[r.data.role] < RANK[every])
          return managedByOrgMapping(u.id, every);
        if (cur && r.data.role === every && !own?.manualRole && !own?.syncRole)
          return HttpResponse.json(memberView(s, cur));
        // Frozen, synced row: any role (raise or lower, manual rules above) is a manual override.
        const frozenSynced = directoryMode === "frozen" && !!own?.syncRole;
        const row = baseRow(s, u.id);
        if (frozenSynced) {
          // Manual override; the next reconcile after unfreezing replaces it.
          detach(row);
          row.manualRole = r.data.role;
          log("space.member.role", { type: "user", id: u.id }, s.id, {
            syncFrozen: true,
            role: r.data.role,
          });
        } else {
          log(
            cur ? "space.member.role" : "space.member.add",
            { type: "user", id: u.id },
            s.id,
          );
          row.manualRole = r.data.role;
        }
        refresh();
        const out = rowsOf(s).find((x) => x.userId === u.id) ?? row;
        return HttpResponse.json(memberView(s, out));
      }),
    ),
    http.delete(
      `${sp}/members/:userId`,
      authed(({ params }) => {
        const s = sharedSpace(params.id);
        if (s instanceof Response) return s;
        if (!isAdmin() && roleIn(s) !== "manager") return notFound();
        const userId = params.userId as string;
        const cur = rowsOf(s).find((x) => x.userId === userId);
        if (!cur) return notFound();
        // A peer manager (by hand or synced) is an org admin's to remove.
        if (
          !isAdmin() &&
          (cur.manualRole === "manager" || cur.syncRole === "manager")
        )
          return err("space_forbidden", "Only an admin can remove a manager", {
            target: "member",
          });
        // The space's own rows (manual, synced), without Every space roles.
        const own = rows.get(s.id)?.find((x) => x.userId === userId);
        const every = everyRoleOf(userId);
        // Only an Every space group puts them here: nothing to remove.
        if (every && !own?.manualRole && !own?.syncRole)
          return managedByOrgMapping(userId, every);
        // Still here after the removal (Every space, or a live synced row):
        // 200 with the role they keep; else 204.
        const kept = () => {
          const k = rowsOf(s).find((x) => x.userId === userId);
          return k ? HttpResponse.json(memberView(s, k)) : noContent();
        };
        if (directoryMode === "frozen" && own?.syncRole) {
          // Removing access is always allowed, synced rows included.
          detach(baseRow(s, userId));
          log("space.member.remove", { type: "user", id: userId }, s.id, {
            syncFrozen: true,
          });
          refresh();
          return kept();
        }
        if (!own?.manualRole)
          return own?.syncRole && directoryMode === "google"
            ? err(
                "member_synced",
                "This person comes from a Google group. Remove them from the group in Google, or change their role here.",
              )
            : notFound();
        const row = baseRow(s, userId);
        row.manualRole = null;
        log("space.member.remove", { type: "user", id: userId }, s.id);
        refresh();
        return kept();
      }),
    ),
    http.get(
      `${sp}/mappings`,
      authed(({ params }) => {
        const s = sharedSpace(params.id);
        if (s instanceof Response) return s;
        if (s.kind === "personal")
          return err("space_personal", "Personal spaces have no mappings");
        const denied = mappingGate(s, "list");
        if (denied) return denied;
        return HttpResponse.json(mappings.get(s.id) ?? []);
      }),
    ),
    http.put(
      `${sp}/mappings/:groupId`,
      authed(async ({ request, params }) => {
        const s = sharedSpace(params.id);
        if (s instanceof Response) return s;
        if (s.kind === "personal")
          return err("space_personal", "Personal spaces have no mappings");
        const denied = mappingGate(s, "put");
        if (denied) return denied;
        const r = await c.body(request, GroupMappingPutSchema);
        if (r.error) return r.error;
        const existing = mappings
          .get(s.id)
          ?.find((x) => x.groupId === params.groupId);
        const forbidden = mappingGate(s, "put", [r.data.role, existing?.role]);
        if (forbidden) return forbidden;
        const off = syncOff();
        if (off) return off;
        const g = groups.find((x) => x.groupId === params.groupId);
        if (!g) return notFound();
        const list = mappings.get(s.id) ?? [];
        mappings.set(s.id, list);
        let m = list.find((x) => x.groupId === g.groupId);
        if (!m) {
          m = {
            groupId: g.groupId,
            email: g.email,
            name: g.name,
            role: r.data.role,
            memberCount: g.memberCount,
            lastSyncedAt: null,
          };
          list.push(m);
        }
        m.role = r.data.role;
        log("mapping.set", { type: "mapping", id: m.groupId }, s.id);
        return HttpResponse.json(m);
      }),
    ),
    http.delete(
      `${sp}/mappings/:groupId`,
      authed(({ params }) => {
        const s = sharedSpace(params.id);
        if (s instanceof Response) return s;
        if (s.kind === "personal")
          return err("space_personal", "Personal spaces have no mappings");
        const denied = mappingGate(s, "remove");
        if (denied) return denied;
        const list = mappings.get(s.id) ?? [];
        const i = list.findIndex((x) => x.groupId === params.groupId);
        if (i < 0) return notFound();
        const forbidden = mappingGate(s, "remove", [list[i]?.role]);
        if (forbidden) return forbidden;
        const off = syncOff();
        if (off) return off;
        list.splice(i, 1);
        log(
          "mapping.remove",
          { type: "mapping", id: params.groupId as string },
          s.id,
        );
        return noContent();
      }),
    ),
    http.get(
      "*/api/v1/onboarding",
      authed(() =>
        me.user.role !== "guest"
          ? HttpResponse.json(onboarding)
          : err("members_only", "The checklist is for members"),
      ),
    ),
    http.put(
      "*/api/v1/onboarding",
      authed(async ({ request }) => {
        if (me.user.role === "guest")
          return err("members_only", "The checklist is for members");
        const r = await c.body(request, OnboardingPatchSchema);
        if (r.error) return r.error;
        Object.assign(onboarding, r.data);
        return HttpResponse.json(onboarding);
      }),
    ),
    http.post(
      "*/api/v1/desktop/handoff",
      authed(() => {
        if (!me.flags["desktop.app"] || !me.flags["onboarding.desktop_first"])
          return notFound();
        if (me.user.role === "guest")
          return HttpResponse.json({ error: "access_denied" }, { status: 403 });
        return HttpResponse.json({
          code: "handoff_mock_code_0123456789abcdefghijklmnopqrstuvwxyz",
          origin:
            typeof location !== "undefined"
              ? location.origin
              : "https://acme.open-artifacts.app",
          expiresAt: new Date(Date.now() + 60_000).toISOString(),
        });
      }),
    ),
    // -- settings (hosted adds spaceManagerMappings; settings.manage = org owner, admin)
    http.get(
      "*/api/v1/settings",
      authed(() => HttpResponse.json(settingsView())),
    ),
    http.patch(
      "*/api/v1/settings",
      authed(async ({ request }) => {
        if (!isAdmin()) return notFound();
        const r = await c.body(request, SettingsPatchSchema);
        if (r.error) return r.error;
        const {
          spaceManagerMappings: next,
          outsideSharing: outside,
          ...rest
        } = r.data;
        if (outside !== undefined) {
          if (me.user.role !== "owner" || cap() !== null)
            return err("owner_only", "Only the owner can change this");
          outsideSharing = outside;
        }
        Object.assign(me.instance, rest);
        if (next !== undefined && next !== spaceManagerMappings) {
          spaceManagerMappings = next;
          log(
            "settings.space_manager_mappings",
            { type: "directory", id: "settings" },
            null,
            { spaceManagerMappings: next },
          );
        }
        return HttpResponse.json(settingsView());
      }),
    ),
    // -- "Every space" mappings (org admin; never personal spaces)
    http.get(
      "*/api/v1/directory/org-mappings",
      authed(({ request }) =>
        isAdmin()
          ? page(orgMappings, new URL(request.url).searchParams)
          : notFound(),
      ),
    ),
    http.put(
      "*/api/v1/directory/org-mappings/:groupId",
      authed(async ({ request, params }) => {
        if (!isAdmin()) return notFound();
        const r = await c.body(request, GroupMappingPutSchema);
        if (r.error) return r.error;
        const off = syncOff();
        if (off) return off;
        const g = groups.find((x) => x.groupId === params.groupId);
        if (!g) return notFound();
        let m = orgMappings.find((x) => x.groupId === g.groupId);
        if (!m) {
          m = {
            groupId: g.groupId,
            email: g.email,
            name: g.name,
            role: r.data.role,
            memberCount: g.memberCount,
            lastSyncedAt: null,
          };
          orgMappings.push(m);
        }
        m.role = r.data.role;
        log("mapping.set", { type: "mapping", id: m.groupId }, null, {
          scope: "org",
          role: m.role,
        });
        refresh();
        return HttpResponse.json(m);
      }),
    ),
    http.delete(
      "*/api/v1/directory/org-mappings/:groupId",
      authed(({ params }) => {
        if (!isAdmin()) return notFound();
        const off = syncOff();
        if (off) return off;
        const i = orgMappings.findIndex((x) => x.groupId === params.groupId);
        if (i < 0) return notFound();
        orgMappings.splice(i, 1);
        log(
          "mapping.remove",
          { type: "mapping", id: params.groupId as string },
          null,
          { scope: "org" },
        );
        refresh();
        return noContent();
      }),
    ),
    // -- directory
    http.get(
      "*/api/v1/directory/restricted-groups",
      authed(() => (isAdmin() ? HttpResponse.json(restricted) : notFound())),
    ),
    http.put(
      "*/api/v1/directory/restricted-groups/:groupId",
      authed(({ params }) => {
        if (!isAdmin()) return notFound();
        const off = syncOff();
        if (off) return off;
        const d = groups.find((x) => x.groupId === params.groupId);
        if (!d) return notFound();
        let g = restricted.find((x) => x.groupId === d.groupId);
        if (!g) {
          g = {
            groupId: d.groupId,
            email: d.email,
            name: d.name,
            memberCount: d.memberCount,
            createdAt: iso(),
          };
          restricted.push(g);
          log("restricted.set", { type: "group", id: g.groupId });
        }
        refresh();
        return HttpResponse.json(g);
      }),
    ),
    http.delete(
      "*/api/v1/directory/restricted-groups/:groupId",
      authed(({ params }) => {
        if (!isAdmin()) return notFound();
        // Any mode: frozen restrictions stay in force until an admin lifts them.
        const i = restricted.findIndex((x) => x.groupId === params.groupId);
        if (i < 0) return notFound();
        restricted.splice(i, 1);
        log("restricted.remove", {
          type: "group",
          id: params.groupId as string,
        });
        refresh();
        return noContent();
      }),
    ),
    http.get(
      "*/api/v1/directory/groups",
      authed(({ request }) => {
        if (!isAdmin()) return notFound();
        const q = new URL(request.url).searchParams;
        const needle = (q.get("q") ?? "").toLowerCase();
        return page(
          groups.filter(
            (g) =>
              !needle ||
              g.email.includes(needle) ||
              g.name.toLowerCase().includes(needle),
          ),
          q,
          30,
        );
      }),
    ),
    http.get(
      "*/api/v1/directory/connect",
      authed(() =>
        me.user.role === "owner"
          ? new HttpResponse(null, {
              status: 302,
              headers: {
                location:
                  "https://accounts.google.com/o/oauth2/v2/auth?mock=directory",
              },
            })
          : notFound(),
      ),
    ),
    http.post(
      "*/api/v1/directory/sync",
      authed(() => {
        if (me.user.role !== "owner") return notFound();
        if (directoryMode !== "google")
          return err("directory_sync_off", "Directory sync is off or frozen");
        sync.nextRunAt = iso();
        return HttpResponse.json(syncView(), { status: 202 });
      }),
    ),
    http.post(
      "*/api/v1/directory/confirm",
      authed(() => {
        if (me.user.role !== "owner" || sync.state !== "pending_confirm")
          return notFound();
        Object.assign(sync, {
          state: "never",
          pendingCount: null,
          pendingCountCapped: false,
          pendingExpiresAt: null,
          pendingCustomerChange: null,
        });
        log("directory.connect", { type: "directory", id: "google" });
        return HttpResponse.json(syncView());
      }),
    ),
    http.post(
      "*/api/v1/directory/cancel",
      authed(() => {
        if (me.user.role !== "owner" || sync.state !== "pending_confirm")
          return notFound();
        Object.assign(sync, {
          state: "never",
          binding: null,
          pendingCount: null,
          pendingCountCapped: false,
          pendingExpiresAt: null,
          pendingCustomerChange: null,
        });
        log("directory.disconnect", { type: "directory", id: "google" });
        return noContent();
      }),
    ),
    // Server: routes/directory.ts (held/:groupId/confirm), sync.ts confirmHeld.
    http.post(
      "*/api/v1/directory/held/:groupId/confirm",
      authed(({ params }) => {
        if (me.user.role !== "owner") return notFound();
        const off = syncOff();
        if (off) return off;
        // Only a 'sweep' hold (an unreadable one removes nobody) confirms.
        const i = sync.held.findIndex(
          (h) => h.groupId === params.groupId && h.wouldRemove > 0,
        );
        if (i < 0)
          return err(
            "conflict",
            "This group has no held sweep to confirm; it can't be read from Google",
          );
        // The server applies it on the confirm's sweep; the mock at once.
        const [h] = sync.held.splice(i, 1);
        // The snooze row stays until the alarm ends it, expired or not.
        if (h?.snoozedUntil)
          log(
            "directory.sweep.unsnoozed",
            { type: "group", id: params.groupId as string },
            null,
            { why: "applied" },
          );
        log("directory.sweep.confirmed", {
          type: "group",
          id: params.groupId as string,
        });
        return HttpResponse.json(syncView(), { status: 202 });
      }),
    ),
    // Server: routes/directory.ts (held/:groupId/snooze), sync.ts snoozeHeld.
    http.post(
      "*/api/v1/directory/held/:groupId/snooze",
      authed(async ({ params, request }) => {
        if (me.user.role !== "owner") return notFound();
        const refused = teamRefusal();
        if (refused) return refused;
        const off = syncOff();
        if (off) return off;
        // The body is optional: none means no reason.
        const raw = await request.clone().text();
        if (new TextEncoder().encode(raw).byteLength > SNOOZE_BODY_MAX)
          return err(
            "too_large",
            `Request body exceeds ${SNOOZE_BODY_MAX} bytes`,
          );
        let body: unknown = {};
        if (raw) {
          try {
            body = JSON.parse(raw);
          } catch {
            return err("bad_request", "Invalid JSON body");
          }
        }
        const input = HeldSnoozeInputSchema.safeParse(body);
        if (!input.success)
          return err("bad_request", "Invalid request body", input.error.issues);
        const reason =
          oneLine(input.data.reason ?? "", HELD_SNOOZE_REASON_MAX) || null;
        // Only a 'sweep' hold (an unreadable one removes nobody) snoozes.
        const h = sync.held.find(
          (x) => x.groupId === params.groupId && x.wouldRemove > 0,
        );
        if (!h)
          return err(
            "conflict",
            "This group has no held sweep to snooze, or it is being re-checked; try again after the next sync",
          );
        // A snooze row (expired or not) is renewed.
        const renewed = h.snoozedUntil !== null;
        h.snoozedUntil = new Date(Date.now() + HELD_SNOOZE_MS).toISOString();
        h.snoozeReason = reason;
        log(
          "directory.sweep.snoozed",
          { type: "group", id: params.groupId as string },
          null,
          { until: h.snoozedUntil, renewed },
        );
        return HttpResponse.json(syncView());
      }),
    ),
    // Server: sync.ts unsnoozeHeld. Any mode; no snooze row: no change.
    http.delete(
      "*/api/v1/directory/held/:groupId/snooze",
      authed(({ params }) => {
        if (me.user.role !== "owner") return notFound();
        const h = sync.held.find((x) => x.groupId === params.groupId);
        if (h?.snoozedUntil) {
          h.snoozedUntil = null;
          h.snoozeReason = null;
          log(
            "directory.sweep.unsnoozed",
            { type: "group", id: params.groupId as string },
            null,
            { why: "owner_cancel" },
          );
        }
        return HttpResponse.json(syncView());
      }),
    ),
    http.post(
      "*/api/v1/directory/held/:groupId/snooze",
      authed(async ({ params, request }) => {
        if (me.user.role !== "owner") return notFound();
        const h = sync.held.find((x) => x.groupId === params.groupId);
        if (!h || h.wouldRemove === 0)
          return err("conflict", "This group has no held sweep to snooze");
        // The body is optional: none means no reason.
        const empty = !(await request.clone().text());
        let reason: string | null = null;
        if (!empty) {
          const r = await c.body(request, HeldSnoozeInputSchema);
          if (r.error) return r.error;
          reason = r.data.reason?.trim().slice(0, 200) || null;
        }
        h.snoozedUntil = new Date(Date.now() + HELD_SNOOZE_MS).toISOString();
        h.snoozeReason = reason;
        log(
          "directory.sweep.snoozed",
          { type: "group", id: params.groupId as string },
          null,
          { until: h.snoozedUntil },
        );
        return HttpResponse.json(sync);
      }),
    ),
    http.delete(
      "*/api/v1/directory/held/:groupId/snooze",
      authed(({ params }) => {
        if (me.user.role !== "owner") return notFound();
        const h = sync.held.find((x) => x.groupId === params.groupId);
        if (h?.snoozedUntil) {
          h.snoozedUntil = null;
          h.snoozeReason = null;
          log(
            "directory.sweep.unsnoozed",
            { type: "group", id: params.groupId as string },
            null,
            { why: "owner_cancel" },
          );
        }
        return HttpResponse.json(sync);
      }),
    ),
    http.get(
      "*/api/v1/directory",
      authed(() =>
        !isAdmin()
          ? notFound()
          : // A snooze's note is the owner's (#412).
            HttpResponse.json(
              me.user.role === "owner"
                ? syncView()
                : {
                    ...syncView(),
                    held: syncView().held.map((h) => ({
                      ...h,
                      snoozeReason: null,
                    })),
                  },
            ),
      ),
    ),
    http.post(
      "*/api/v1/directory/disconnect",
      authed(() => {
        if (me.user.role !== "owner") return notFound();
        disconnect();
        return HttpResponse.json(syncView());
      }),
    ),
    http.delete(
      "*/api/v1/directory",
      authed(() => {
        if (me.user.role !== "owner") return notFound();
        disconnect();
        return noContent();
      }),
    ),
    // Parity 2: dismiss a notice. guest_shares: per user, any non-guest;
    // guest_summary: install-wide, the uncapped owner. Else 404.
    http.post(
      "*/api/v1/notices/:notice/dismiss",
      authed(({ params }) => {
        if (params.notice === "guest_shares" && me.user.role !== "guest")
          sharesDismissed.add(me.user.id);
        else if (
          params.notice === "guest_summary" &&
          me.user.role === "owner" &&
          cap() === null
        )
          summaryDismissed = true;
        else return notFound();
        refresh();
        return noContent();
      }),
    ),
    http.get(
      "*/api/v1/audit",
      authed(({ request }) => {
        if (!isAdmin()) return notFound();
        const plan = me.instance.billing;
        if (
          !o.selfHosted &&
          plan &&
          (plan.tier === "solo" || plan.tier === "free")
        )
          return err(
            "plan_required",
            "The audit log is on the Business plan.",
            {
              requires: "business",
              tier: plan.tier,
            },
          );
        const windowDays =
          !o.selfHosted &&
          plan &&
          (plan.tier === "team" || plan.tier === "trial")
            ? AUDIT_TEAM_WINDOW_DAYS
            : null;
        const since = windowDays ? Date.now() - windowDays * 86_400_000 : 0;
        const q = new URL(request.url).searchParams;
        const filtered = filterMockAudit(audit, q, since);
        const limit = Math.min(100, Math.max(1, Number(q.get("limit")) || 50));
        const hasCursor = Boolean(q.get("cursor"));
        const start = Number(hasCursor ? atob(q.get("cursor") as string) : 0);
        const next = start + limit;
        const hasAny = audit.some((e) => Date.parse(e.at) >= since);
        return HttpResponse.json(
          {
            items: filtered.slice(start, next),
            nextCursor: next < filtered.length ? btoa(String(next)) : null,
            ...(hasCursor
              ? {}
              : {
                  total: Math.min(filtered.length, AUDIT_CSV_MAX_ROWS),
                  totalCapped: filtered.length > AUDIT_CSV_MAX_ROWS,
                  hasAny,
                }),
          },
          windowDays
            ? { headers: { [AUDIT_WINDOW_HEADER]: String(windowDays) } }
            : undefined,
        );
      }),
    ),
    http.get(
      "*/api/v1/audit/export",
      authed(({ request }) => {
        if (!isAdmin()) return notFound();
        const plan = me.instance.billing;
        if (
          !o.selfHosted &&
          plan &&
          (plan.tier === "solo" || plan.tier === "free")
        )
          return err(
            "plan_required",
            "The audit log is on the Business plan.",
            {
              requires: "business",
              tier: plan.tier,
            },
          );
        const windowDays =
          !o.selfHosted &&
          plan &&
          (plan.tier === "team" || plan.tier === "trial")
            ? AUDIT_TEAM_WINDOW_DAYS
            : null;
        const since = windowDays ? Date.now() - windowDays * 86_400_000 : 0;
        const q = new URL(request.url).searchParams;
        const format = q.get("format") ?? "ndjson";
        const filtered = filterMockAudit(audit, q, since);
        const headers: Record<string, string> = {
          "cache-control": "no-store",
        };
        if (windowDays) headers[AUDIT_WINDOW_HEADER] = String(windowDays);
        if (format === "csv") {
          log("audit.export", { type: "audit", id: "log" }, null, {
            rows: filtered.length,
            format: "csv",
          });
          const body =
            formatAuditCsvHeader() +
            filtered.map((e) => formatAuditCsvRow(e)).join("");
          return new HttpResponse(body, {
            headers: {
              ...headers,
              "content-type": "text/csv; charset=utf-8",
              "content-disposition": 'attachment; filename="audit-log.csv"',
            },
          });
        }
        log("audit.export", { type: "audit", id: "log" }, null, {
          rows: filtered.length,
        });
        const body = filtered.map((e) => `${JSON.stringify(e)}\n`).join("");
        return new HttpResponse(body, {
          headers: {
            ...headers,
            "content-type": "application/x-ndjson; charset=utf-8",
          },
        });
      }),
    ),
  ];

  /**
   * The hosted list scopes (ListQuerySchema): "space" lists one shared
   * space, or the caller's own personal space; "spaces" lists every shared
   * space. Another user's personal space is refused (400 space_personal); an
   * unknown one, or a shared one where the caller has no role, is 404.
   */
  const listScope = (
    scope: string,
    spaceId: string | undefined,
  ):
    | Response
    | ((space: { id: string; kind: string } | null | undefined) => boolean)
    | null => {
    if (scope === "spaces") return (sp) => sp?.kind === "shared";
    if (scope === "mine" && spaceId !== undefined) {
      const sp = findSpace(spaceId);
      if (!sp) return notFound();
      if (sp.kind === "personal" && sp.id !== me.user.id)
        return err("space_personal", "Pick a shared space");
      if (sp.kind === "shared" && !roleIn(sp)) return notFound();
      if (sp.id !== me.user.id)
        return err(
          "bad_request",
          'scope "mine" is the personal space; use owner=me',
          { path: "spaceId", reason: "invalid" },
        );
      return null;
    }
    if (scope !== "space") return null;
    const sp = findSpace(spaceId);
    if (!sp) return notFound();
    if (sp.kind === "personal" && sp.id !== me.user.id)
      return err("space_personal", "Pick a shared space");
    // No role there: 404, as an unknown id (no existence oracle).
    if (sp.kind === "shared" && !roleIn(sp)) return notFound();
    return (a) => a?.id === spaceId;
  };

  /**
   * R.trash's shared part: a refusal for `spaceId`, or which artifacts'
   * spaces the caller manages (uncapped manager or org admin), as the row's
   * `space` (null: not a managed shared space; the caller's personal trash is
   * the core handler's).
   */
  const trashScope = (
    spaceId: string | undefined,
  ):
    | Response
    | ((a: ArtifactSummary) => {
        id: string;
        name: string;
        personal: false;
      } | null) => {
    const manages = (s: SpaceRow | undefined) =>
      !!s && s.kind === "shared" && cap() === null && roleIn(s) === "manager";
    if (spaceId !== undefined && spaceId !== me.user.id) {
      if (!manages(findSpace(spaceId))) return notFound();
    }
    return (a) => {
      const s = findSpace(a.space?.id);
      if (!s || !manages(s)) return null;
      if (spaceId !== undefined && s.id !== spaceId) return null;
      return { id: s.id, name: s.name, personal: false };
    };
  };

  /**
   * ShareResult.recipient (review item 37), the server's rules for the mock's
   * providers (invite-only): an in-domain non-member needs an invite; outside
   * the domain, guests sign in with codes, so only a Google-only mock flags.
   */
  const shareRecipient = (email: string): ShareRecipient | undefined => {
    if (mode === "access") return undefined;
    if (members.some((m) => m.email === email)) return undefined;
    if (email.endsWith(`@${MOCK_DOMAIN}`))
      return { canSignIn: false, reason: "needs_invite" };
    return providerIds.includes("email")
      ? undefined
      : { canSignIn: false, reason: "outside_domains" };
  };

  /** Share.guest (GET R.shares): the server's guestRecipients for the mock's providers. */
  const shareGuest = (email: string): boolean => {
    const row = members.find((m) => m.email === email);
    if (row) return row.role === "guest";
    if (mode === "access") return true;
    return !email.endsWith(`@${MOCK_DOMAIN}`) && providerIds.includes("email");
  };

  /** Share.viewOnly (GET R.shares): a user row with a cap, as the server's capOf. */
  const shareViewOnly = (email: string): boolean => {
    const row = members.find((m) => m.email === email);
    return !!row && capOf(row) !== null;
  };

  /**
   * signInMethods (#799) for an invite (a member row about to exist) or a
   * share, the server's reach rules for the mock's providers, in
   * SIGN_IN_METHOD_ORDER; [] when they can't sign in. An uncertain Google
   * invite (outside the domain) names Google.
   */
  const signInMethods = (
    email: string,
    kind: "invite" | "share",
  ): SignInProviderId[] => {
    if (mode === "access") return ["access"];
    const google = providerIds.includes("google");
    const codes = providerIds.includes("email");
    const inDomain = email.endsWith(`@${MOCK_DOMAIN}`);
    const member =
      kind === "invite" ||
      members.some((m) => m.email === email && m.role !== "guest");
    const out: SignInProviderId[] = [];
    if (google && (inDomain ? member : kind === "invite")) out.push("google");
    // Codes (#3184): any member row or invite, at its exact address, Google
    // on or off; guests outside the domain.
    if (codes && (member || !inDomain)) out.push("email");
    return orderSignInMethods(out);
  };

  return {
    handlers,
    refresh,
    trashScope,
    /** No level for the signed-in caller: 404 and unlisted (sharedLevel). */
    hidden: (id: string) => hidden.has(id),
    /** The caller's role in the artifact's shared space, or null (the server's spaceRank > 0). */
    callerSpaceRole: (a: ArtifactSummary): SpaceRole | null => {
      const s = findSpace(a.space?.id);
      return s?.kind === "shared" ? roleIn(s) : null;
    },
    shareRecipient,
    shareGuest,
    shareViewOnly,
    signInMethods,
    checkPublish,
    folders: fm,
    placeNew,
    refuseCappedCreate,
    refusePublic,
    listScope,
  };
}
