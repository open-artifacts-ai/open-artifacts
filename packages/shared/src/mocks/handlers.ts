/**
 * MSW v2 handlers mirroring the R.* contract (see the JSDoc on each key in routes.ts).
 *
 * - Stateful: every createHandlers() call deep-copies the fixtures, and mutations are
 *   reflected by later reads. Ids and timestamps are stable within an instance.
 * - Relative patterns (`*` + path), so any origin works.
 * - Access: owner/editor may publish, patch and restore; only the owner may share, change
 *   visibility, delete or undelete. A caller without the needed access gets 404, never 403.
 * - CSRF (test convenience): a mutating request carrying a `cookie` header but no
 *   `X-OA-Request: 1` gets 403 csrf; Bearer requests are exempt.
 * - Auth: a request with no cookie and no Bearer gets 401 on every authed route (all mutations
 *   except signed-URL upload PUT, plus me/members/tokens/oauth-clients/settings/usage/list/search);
 *   public-artifact reads stay anonymous-OK, and so do data doc writes on a public artifact
 *   with allowAnonymousWrites (updatedBy "anon"), as on the server (B13). An anonymous read
 *   of a non-public artifact (GET, content-url, versions, data list/query/doc) gets 404, and
 *   so does an anonymous data/storage write to one (the server checks access first).
 *   `X-OA-Embed: 1` (or `?embed=1`) counts as anonymous even with a cookie or Bearer.
 * - quotaExceeded: every /api/v1 route answers 503 quota_exceeded.
 * - emailEnabled: sets Me.instance.emailEnabled (default false, from the fixtures).
 * - update: sets Me.instance.update (default null, from the fixtures).
 * - hosted: opt-in hosted M1 mocks (./hosted.ts): sign-in, spaces, roles, `can`,
 *   directory, transfer. Off by default, so every existing response is unchanged.
 */
import { delay, type HttpHandler, HttpResponse, http } from "msw";
import type { z } from "zod";
import {
  AwayRoleActionSchema,
  BUS_LINK_MAX,
  BUS_LINKS_PER_NAMESPACE,
  type BusClearedRole,
  type BusLink,
  BusLinkPutSchema,
  type BusRole,
  type BusRoleProposal,
  BusRoleProposalDecideSchema,
  BusRolePutSchema,
  BusRolesClearedAcknowledgeSchema,
  BusUpdatesPausedPutSchema,
} from "../bus-notices.js";
import {
  CHAT_MAX_BYTES,
  type ChatMessage,
  ChatPostBodySchema,
  UNREAD_AFTER_MS,
} from "../chat.js";
import { CommentPictureTypeSchema } from "../comments.js";
import {
  type ErrorCode,
  QUOTA_MESSAGE,
  STATUS_FOR,
  UNSUPPORTED_FORMAT_MESSAGE,
} from "../errors.js";
import {
  betaCatalogEntry,
  type EarlyAccessFeature,
  EarlyAccessPatchSchema,
  earlyAccessFlagKeys,
  FLAG_SLUG_URLS,
  flagRequires,
  INBOX_SEARCH_V2_FLAG,
  isRuntimeFlagKey,
  LABS_EARLY_ACCESS_FLAG,
  type LabsPrefs,
  MEMORY_FLAG,
  type MemoryAlwaysOnLimitView,
  type RuntimeFlagKey,
  type RuntimeFlags,
} from "../flags.js";
import { type Format, inferFormat } from "../formats.js";
import { formatAuditCsvHeader } from "../hosted/audit-format.js";
import type { SignInMethod } from "../hosted/auth.js";
import { artifactCan } from "../hosted/core.js";
import {
  SPACE_NAME_RESERVED_MESSAGE,
  spaceNameReserved,
} from "../hosted/spaces.js";
import { newId, newPat } from "../ids.js";
import {
  InboxFacetsQuerySchema,
  type InboxFacetsResponse,
  InboxSearchQuerySchema,
  type InboxSearchResponse,
  parseInboxQuery,
} from "../inbox-query.js";
import {
  INBOX_SAVED_FILTER_POSITION_MAX,
  INBOX_SAVED_FILTERS_MAX,
  InboxBulkBodySchema,
  type InboxSavedFilter,
  InboxSavedFilterCreateBodySchema,
  InboxSavedFilterPatchBodySchema,
} from "../inbox-triage.js";
import {
  INLINE_TOO_LARGE_MESSAGE,
  LIMITS,
  type Plan,
  usageLimit,
  VERSIONS_PAGE_SIZE,
} from "../limits.js";
import {
  clampAlwaysOnCeiling,
  effectiveAlwaysOnLimit,
  MEMORY_ALWAYS_ON_LIMIT_BOUNDS,
  MEMORY_LIMITS,
} from "../memory.js";
import { BUS_MACHINES_PAUSED_HEADER, R, viewerPath } from "../routes.js";
import {
  ArtifactPatchSchema,
  type ArtifactSummary,
  type BusAgent,
  type BusMachine,
  CopyArtifactInputSchema,
  commentsSettingOf,
  type DataDoc,
  DataNameSchema,
  DataPatchBodySchema,
  DataQuerySchema,
  DataSetBodySchema,
  DocSaveVersionBodySchema,
  defaultCopyTitle,
  type FileEntry,
  type InstanceUpdate,
  ListQuerySchema,
  type Member,
  MemberInviteSchema,
  MemberPatchSchema,
  MePatchSchema,
  OAuthClientPatchSchema,
  type Onboarding,
  OnboardingPatchSchema,
  OwnerCandidateQuerySchema,
  PublishInputSchema,
  resolveDataWriters,
  type SearchHit,
  SearchQuerySchema,
  SettingsPatchSchema,
  type Share,
  ShareInputSchema,
  SNIPPET_MARK,
  type StorageEntry,
  StorageSetBodySchema,
  TokenCreateInputSchema,
  TokenPatchSchema,
  type TrashItem,
  TrashQuerySchema,
  UploadCreateInputSchema,
  type UserRef,
  type VersionInfo,
} from "../schemas.js";
import {
  type PresenterNotes,
  SLIDES_LIMITS,
  SLIDES_MANIFEST_PATH,
  SlidesManifestSchema,
} from "../slides.js";
import { slugify } from "../slug.js";
import {
  bytesHead,
  checkEntry,
  HEIC_MESSAGE,
  isHeic,
  textHead,
} from "../sniff.js";
import { createAgentAsksMock } from "./agent-asks.js";
import { createCommentMock } from "./comments.js";
import { createEsigningMock, type EsigningMockOptions } from "./esigning.js";
import type { ArtifactEventsMock } from "./events.js";
import {
  BUS_FIXTURE_NOW,
  fakeHash,
  fixtures,
  welcomeFixture,
} from "./fixtures.js";
import { createFolderMock } from "./folders.js";
import { createForYouMock, type ForYouVariant } from "./for-you.js";
import { createGithubMock, type GithubMockOptions } from "./github.js";
import { createHostedMock, type HostedMockOptions } from "./hosted.js";
import {
  createInboxDecisionsMock,
  type InboxDecisionsMockMode,
} from "./inbox-decisions.js";
import { createPasskeyMock, type PasskeyMockState } from "./passkeys.js";

export type MockOptions = {
  latencyMs?: number;
  quotaExceeded?: boolean;
  emailEnabled?: boolean;
  /** Me.instance.plan, and GET /usage `plan` and its limits (default "free"). */
  plan?: Plan;
  /** Me.instance.docs (#1100): New doc, or the note that docs need Workers Paid. */
  docs?: "on" | "needs_paid";
  update?: InstanceUpdate | null;
  /** Comments writes answer 429 with this Retry-After, in seconds (#682). */
  commentsRateLimit?: number;
  commentGuestShare?: "viewer" | "commenter";
  /** Seed an open ask for the caller on "Landing page" (#1535). */
  commentAsks?: boolean;
  optionPicture?: boolean;
  /** #3804: seed the pictured ask cards of the Pictures in Comments mock. */
  picturedAsks?: boolean;
  picturedViewer?: string;
  /** #2381: seed asks in each decider state on "Landing page". */
  commentDeciders?: boolean;
  commentPass?: "overflow" | "short";
  commentMatrix?: boolean;
  /** #3800: with commentDeciders, the 4+ people card as one viewer sees it (e.g. "reader-open"). */
  commentBarsAs?: string;
  /** #3798: with `commentDeciders`, also seed the "everyone signs off: waiting" card. */
  commentSignoffWaiting?: boolean;
  commentSignoffViewers?: boolean;
  /** #2511: seed asks in each withdrawn state on "Landing page". */
  commentWithdrawn?: boolean;
  /** #2381 S2: seed decided asks on "Landing page": resolved, replaced, passkey-verified, changed. */
  commentDecisions?: boolean;
  /** #4358: seed Inbox > Decisions (`seed`), or fail its list call with a 503 (`fail`). */
  inboxDecisions?: InboxDecisionsMockMode;
  /** #2263: with commentAsks, also seed a passkey-confirm ask; the mode is what the server answers. */
  commentPasskey?: "ok" | "none" | "cooling" | "expired" | "many";
  /** #1822: the "Landing page" artifact carries agent-authored comments. */
  commentAgents?: boolean;
  /** #2019: the "Landing page" artifact is an image (or a pdf) with pins on it. */
  commentPins?: "image" | "pdf";
  /** #2426 B: ?mock=askslots (with commentAsks): GET ask-slots for "Landing page", one own ask and one placed from "Meeting notes". */
  askSlots?: boolean;
  /** #2338: agent comments with markdown, a hostile body and a markdown ask. */
  commentMarkdown?: boolean;
  /** #2512: For you's inbox (R.meInbox) with Design's examples, and Me.inbox counts; unset, no inbox (no bell). */
  forYou?: ForYouVariant;
  /** #2577: asking someone else's agent: a held request, the switch and the "listens to" list (R.agentAskHeld, R.agentRequests, R.agentListens). */
  agentAsks?: boolean;
  /** #2080: the "Landing page" artifact is public and only signed-in people may comment. */
  commentersSignedIn?: boolean;
  /**
   * The R.events mock (createArtifactEvents()): hello reports the store's
   * currentVersion; publish/restore emit `version`, delete and
   * visibility/capabilities changes emit `gone`.
   */
  events?: ArtifactEventsMock;
  /** Hosted M1 mocks (true = defaults). Off by default. */
  hosted?: boolean | HostedMockOptions;
  /**
   * #1293: the bus is on and the caller may connect (Me.busOn and
   * Me.canConnect true), with fixtures.busMachines, busAgents, busRoles and
   * busRoleProposals. Off by
   * default: no machines, and GET R.busAgents answers `live: false`.
   */
  bus?: boolean;
  awayName?: boolean;
  /**
   * #3829, with `bus`: every agent is linked, a live session also has its
   * auto-name role, one session has exited (away, its auto-name role vacant),
   * so the page chat's agent picker has gone sessions to leave out.
   */
  chatPicker?: boolean;
  /**
   * #3910: false answers like a server whose install has page chat off (the
   * default is on): every artifact reports chat false and can.chat false, and
   * the chat routes refuse as chat_off.
   */
  pageChat?: boolean;
  /** #3252: Agents after a confirmed handover, with another session waiting. */
  handoverAfter?: boolean;
  /**
   * #2287: the Welcome artifact is seeded for the owner, first in the
   * Library, and R.onboarding names it. The flags set how far the checklist
   * is; `opened` marks the first open as done (default false: the Library
   * redirects to it once).
   */
  welcome?:
    | boolean
    | {
        agentConnected?: boolean;
        published?: boolean;
        commented?: boolean;
        /** #2478 */
        named?: boolean;
        agentName?: string;
        mentionReplied?: boolean;
        mentionStalled?: boolean;
        askAnswered?: boolean;
        opened?: boolean;
        /** #2632: the optional sixth step, and who added the caller. */
        teamStep?: boolean;
        invitedBy?: string;
        /** #2953 (PROVISIONAL): the server sends `firstComment`, so the comment step shows. Done with `commented`. */
        commentStep?: boolean;
        /** #2890: false is a chat-only person who never connected the bus: three steps. Default true. */
        bus?: boolean;
        awayName?: boolean;
      };
  /** #2263: the caller's passkeys (default "none"; see ./passkeys.ts). */
  passkeys?: PasskeyMockState;
  /** #2619: initial GitHub App and connected repositories state. */
  github?: GithubMockOptions;
  /** #3947: runtime flag overrides merged onto Me.flags (default: DEFAULT_RUNTIME_FLAGS). */
  flags?: Partial<RuntimeFlags> & Record<string, boolean>;
  /** #1499: seed demo folders (defaults to true when flags["folders.enabled"] is passed true; folders are GA, but demo data stays opt-in). */
  seedFolders?: boolean;
  /**
   * #4372: file the first two personal pages into the demo folders (default
   * true). False keeps them at the Library root (which lists unfiled pages).
   */
  fileDemoPages?: boolean;
  /** #4005: Legal E-Signing mock state (sets Me.flags["artifacts.esigning"] = true when truthy). */
  esigning?: boolean | EsigningMockOptions;
  /**
   * #4308: the workspace's stored Early Access prefs (R.settingsEarlyAccess,
   * served while flags["labs.early_access"] is on). A beta flag `flags` sets
   * true shows as locked by rollout. Each PATCH also updates Me.flags.
   */
  earlyAccess?: Partial<LabsPrefs>;
  /**
   * #4336: the Memory Always-on limit panel on R.settingsEarlyAccess (shown
   * while memory.enabled is on): the install ceiling (default
   * MEMORY_LIMITS.alwaysOnChars), the stored override, and the caller's
   * Global Always-on usage. `failPatch` makes a limit PATCH answer 500;
   * `holdPatch` never answers one (the Saving state, for shots).
   */
  memoryAlwaysOn?: {
    ceiling?: number;
    override?: number | null;
    usageChars?: number;
    usageCount?: number;
    failPatch?: boolean;
    holdPatch?: boolean;
  };
};

const err = (code: ErrorCode, message: string, details?: unknown) =>
  HttpResponse.json(
    { error: { code, message, ...(details === undefined ? {} : { details }) } },
    { status: STATUS_FOR[code] },
  );
const notFound = () => err("not_found", "Not found");
const badRequest = (m: string) => err("bad_request", m);
/** A request's query string as a plain object (the last value wins). */
const searchParamsOf = (request: Request): Record<string, string> => {
  const out: Record<string, string> = {};
  new URL(request.url).searchParams.forEach((v, k) => {
    out[k] = v;
  });
  return out;
};
const noContent = () => new HttpResponse(null, { status: 204 });
const iso = () => new Date().toISOString();

// 1x1 lossless WebP.
const WEBP = Uint8Array.from(
  atob("UklGRhoAAABXRUJQVlA4TA4AAAAvAAAAAAfQ//73v/+BiOh/AAA="),
  (c) => c.charCodeAt(0),
);
const TYPES: Record<string, string> = {
  html: "text/html",
  css: "text/css",
  js: "text/javascript",
  json: "application/json",
  md: "text/markdown",
  pdf: "application/pdf",
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  gif: "image/gif",
  webp: "image/webp",
  svg: "image/svg+xml",
};
const typeOf = (path: string) =>
  TYPES[path.split(".").pop()?.toLowerCase() ?? ""] ?? "text/plain";
const DEFAULT_ENTRY = {
  html: "index.html",
  slides: "index.html",
  markdown: "document.md",
  code: "file.txt",
  pdf: "document.pdf",
  image: "image.svg",
  doc: "doc.md",
  design: "design/project.json",
} as const;

/**
 * The server's format guard (manifest.ts): with no `format` and a name that
 * implies none, inline text publishes as code and anything else is 400
 * unsupported_format; an inline entry whose content doesn't fit its format is
 * 400 binary_entry. A HEIC/HEIF entry (name or bytes) is unsupported_format
 * (reason heic) whatever the format; an image publish has one file. Uploaded
 * entries pass the byte checks (the mock keeps no upload bytes).
 * Null when the publish may go ahead.
 */
function formatRefusal(
  input: z.infer<typeof PublishInputSchema>,
): Response | null {
  if (
    input.format === "slides" &&
    (input.files || input.content !== undefined)
  ) {
    if (!input.files || input.entry === undefined)
      return err(
        "bad_request",
        "Slides require files and an explicit .html entry.",
        {
          path: "entry",
          reason: "slides_entry_required",
        },
      );
    const manifest = input.files[SLIDES_MANIFEST_PATH];
    if (manifest === undefined)
      return err("bad_request", "Include slides.json at the bundle root.", {
        path: SLIDES_MANIFEST_PATH,
        reason: "missing_slides_manifest",
      });
    // The mock retains only inline bytes, so staged manifests pass through.
    if (typeof manifest === "string") {
      if (
        new TextEncoder().encode(manifest).length > SLIDES_LIMITS.manifestBytes
      )
        return err("too_large", "slides.json exceeds 64 KiB.", {
          path: SLIDES_MANIFEST_PATH,
          reason: "too_large",
        });
      let value: unknown;
      try {
        value = JSON.parse(manifest);
      } catch {
        /* schema handles missing data */
      }
      const parsed = SlidesManifestSchema.safeParse(value);
      if (!parsed.success)
        return err("bad_request", "Fix slides.json and publish again.", {
          path: SLIDES_MANIFEST_PATH,
          reason: "invalid_slides_manifest",
        });
      const slideIds = new Set(parsed.data.slides.map((slide) => slide.id));
      for (const id of Object.keys(input.presenterNotes ?? {}))
        if (!slideIds.has(id))
          return err(
            "bad_request",
            `Speaker note "${id}" has no matching slide ID in slides.json.`,
            { path: "presenterNotes", reason: "unknown_slide" },
          );
      for (const path of parsed.data.assets)
        if (!Object.hasOwn(input.files, path))
          return err(
            "bad_request",
            `slides.json lists a missing asset "${path}".`,
            {
              path,
              reason: "missing_slides_asset",
            },
          );
    }
  }
  let entry: string;
  let src: string | { base64: string } | { uploadId: string } | undefined;
  if (input.content !== undefined) {
    if (!input.format && input.entry === undefined) return null;
    entry =
      input.entry ??
      DEFAULT_ENTRY[input.format as keyof typeof DEFAULT_ENTRY] ??
      "index.html";
    src = input.content;
  } else if (input.files) {
    const keys = Object.keys(input.files);
    entry =
      input.entry ??
      (keys.includes("index.html")
        ? "index.html"
        : keys.includes("README.md")
          ? "README.md"
          : (keys[0] ?? ""));
    src = input.files[entry];
  } else return null;
  const heic = () =>
    err("unsupported_format", HEIC_MESSAGE, { path: entry, reason: "heic" });
  if (isHeic(entry)) return heic();
  const inferred = input.format ?? inferFormat(entry);
  if (
    (inferred ?? "code") === "image" &&
    input.files &&
    Object.keys(input.files).length > 1
  )
    return err(
      "bad_request",
      "An image artifact has one file, the image. Publish it alone, or publish an HTML page that shows it.",
      { path: "files", reason: "image_single_file" },
    );
  if (src === undefined || (typeof src === "object" && "uploadId" in src))
    return null;
  const { head, truncated } =
    typeof src === "string"
      ? textHead(src)
      : bytesHead(Uint8Array.from(atob(src.base64), (c) => c.charCodeAt(0)));
  if (isHeic(entry, head)) return heic();
  // No format implied by the name: the bytes decide (text is code).
  const r = checkEntry(entry, inferred ?? "code", head, truncated);
  if (!r) return null;
  return inferred
    ? err("binary_entry", r.message, { path: entry, reason: r.reason })
    : err("unsupported_format", UNSUPPORTED_FORMAT_MESSAGE, {
        path: entry,
        reason: "no_viewer",
      });
}

/**
 * Anonymous = no cookie and no Bearer token, or the embed-mode hint
 * (`X-OA-Embed: 1`, or `?embed=1` on the data-subscribe socket), which drops
 * both, as on the server.
 */
// The dashboard's mock service worker represents its browser cookie as "Bearer mock".
const tokenRequest = (req: Request) =>
  req.headers.has("authorization") &&
  req.headers.get("authorization") !== "Bearer mock";

const isAnon = (req: Request) =>
  req.headers.get("x-oa-embed") === "1" ||
  new URL(req.url).searchParams.get("embed") === "1" ||
  (!req.headers.has("cookie") &&
    !/^bearer\s/i.test(req.headers.get("authorization") ?? ""));
const hideEmail = (u: UserRef): UserRef => ({ ...u, email: null });
/** #2080: an anonymous caller may not comment where commenters is "signed-in". */
const guestBarred = (a: ArtifactSummary, req: Request) =>
  a.visibility === "public" && a.commenters === "signed-in" && isAnon(req);
const redactArt = (a: ArtifactSummary, req: Request): ArtifactSummary =>
  a.visibility === "public" && isAnon(req)
    ? {
        ...a,
        owner: hideEmail(a.owner),
        ...(a.can && guestBarred(a, req)
          ? { can: { ...a.can, comment: false } }
          : {}),
      }
    : a;

const userRef = (u: UserRef): UserRef => ({
  id: u.id,
  email: u.email,
  name: u.name,
});

async function body<T extends z.ZodType>(
  req: Request,
  schema: T,
  /** Fields set from the path, over the body's (the server's publishInput id). */
  fromPath?: Record<string, unknown>,
) {
  let raw: unknown;
  try {
    raw = await req.json();
  } catch {
    return { error: badRequest("Body must be valid JSON") };
  }
  if (fromPath && raw && typeof raw === "object" && !Array.isArray(raw))
    raw = { ...raw, ...fromPath };
  const r = schema.safeParse(raw);
  // Oversize inline content is 413, as on the server.
  if (
    !r.success &&
    r.error.issues.some((i) => i.message === INLINE_TOO_LARGE_MESSAGE)
  )
    return { error: err("too_large", INLINE_TOO_LARGE_MESSAGE) };
  // A space named "Personal" (create or rename), as on the server.
  if (!r.success && spaceNameReserved(r.error.issues))
    return {
      error: err("space_name_reserved", SPACE_NAME_RESERVED_MESSAGE, {
        field: "name",
      }),
    };
  if (!r.success)
    return {
      error: err("bad_request", "Invalid request body", r.error.issues),
    };
  return { data: r.data as z.infer<T> };
}

const params = (q: URLSearchParams) => {
  const o: Record<string, string> = {};
  q.forEach((v, k) => {
    o[k] = v;
  });
  return o;
};
const encodeCursor = (n: number) => btoa(String(n));
function decodeCursor(c: string | null | undefined): number {
  if (!c) return 0;
  try {
    const n = Number(atob(c));
    return Number.isInteger(n) && n >= 0 ? n : 0;
  } catch {
    return 0;
  }
}
function paginate<T>(all: T[], q: URLSearchParams, defLimit = 25) {
  const limit = Math.min(
    500,
    Math.max(1, Math.trunc(Number(q.get("limit"))) || defLimit),
  );
  const start = decodeCursor(q.get("cursor"));
  const next = start + limit;
  return HttpResponse.json({
    items: all.slice(start, next),
    nextCursor: next < all.length ? encodeCursor(next) : null,
  });
}

type Params = Record<string, string | readonly string[] | undefined>;
type Ctx = { request: Request; params: Params };
type Need = "read" | "write" | "owner";
const A = "*/api/v1/artifacts/:id";

export function createHandlers(opts: MockOptions = {}): HttpHandler[] {
  const { latencyMs = 0, quotaExceeded = false, plan = "free" } = opts;
  const f = structuredClone(fixtures);
  const me = f.me;
  let signInMethods: SignInMethod[] = [
    {
      provider: "google",
      linkedAt: "2026-10-01T12:00:00.000Z",
      current: true,
      usable: true,
      removable: true,
    },
    ...(opts.emailEnabled === false
      ? []
      : [
          {
            provider: "email" as const,
            linkedAt: null,
            current: false,
            usable: true,
            removable: false,
          },
        ]),
  ];
  if (opts.emailEnabled !== undefined)
    me.instance.emailEnabled = opts.emailEnabled;
  me.instance.plan = plan;
  if (opts.docs) me.instance.docs = opts.docs;
  if (opts.update !== undefined) me.instance.update = opts.update;
  if (opts.flags) me.flags = { ...me.flags, ...opts.flags };
  const esigningFlagOn = Boolean(
    opts.esigning ||
      (me.flags as Record<string, boolean> | undefined)?.["artifacts.esigning"],
  );
  if (esigningFlagOn) {
    (me.flags as Record<string, boolean>)["artifacts.esigning"] = true;
  }
  const inboxSearchV2On = () =>
    Boolean(
      (me.flags as Record<string, boolean> | undefined)?.[INBOX_SEARCH_V2_FLAG],
    );
  const inboxDecisions = opts.inboxDecisions
    ? createInboxDecisionsMock(opts.inboxDecisions)
    : null;
  // #4308: Early Access prefs, and the beta flags turned on above the workspace.
  let labs: LabsPrefs = {
    autoEnroll: opts.earlyAccess?.autoEnroll ?? false,
    enabled: [...(opts.earlyAccess?.enabled ?? [])],
    disabled: [...(opts.earlyAccess?.disabled ?? [])],
  };
  const rolledOut = new Set(
    earlyAccessFlagKeys().filter((k) => opts.flags?.[k] === true),
  );
  const labsOn = (key: RuntimeFlagKey): boolean => {
    if (rolledOut.has(key)) return true;
    if (!betaCatalogEntry(key)) return Boolean(me.flags[key]);
    if (!flagRequires(key).every(labsOn)) return false;
    if (labs.enabled.includes(key)) return true;
    if (labs.disabled.includes(key)) return false;
    return labs.autoEnroll;
  };
  const syncLabsFlags = () => {
    for (const k of earlyAccessFlagKeys()) me.flags[k] = labsOn(k);
  };
  if (opts.earlyAccess) syncLabsFlags();
  const withParents = (key: RuntimeFlagKey): RuntimeFlagKey[] => [
    ...flagRequires(key).flatMap(withParents),
    key,
  ];
  const withDependents = (key: RuntimeFlagKey): RuntimeFlagKey[] => [
    key,
    ...earlyAccessFlagKeys()
      .filter((k) => flagRequires(k).includes(key))
      .flatMap(withDependents),
  ];
  const earlyAccessGate = () => {
    if (!me.flags[LABS_EARLY_ACCESS_FLAG]) return notFound();
    if (me.user.role !== "owner" && me.user.role !== "admin")
      return err(
        "admins_only",
        "Only workspace owners and admins can change this",
      );
    return null;
  };
  // #4336: the Always-on limit, as services/early-access.ts serves it.
  const memLimit = {
    ceiling: clampAlwaysOnCeiling(
      opts.memoryAlwaysOn?.ceiling ?? MEMORY_LIMITS.alwaysOnChars,
    ),
    override: opts.memoryAlwaysOn?.override ?? null,
    usageChars: opts.memoryAlwaysOn?.usageChars ?? 771,
    usageCount: opts.memoryAlwaysOn?.usageCount ?? 3,
  };
  const memoryAlwaysOnView = (): MemoryAlwaysOnLimitView | undefined => {
    if (!me.flags[LABS_EARLY_ACCESS_FLAG] || !me.flags[MEMORY_FLAG])
      return undefined;
    const limit = effectiveAlwaysOnLimit(memLimit.ceiling, memLimit.override);
    return {
      limit,
      defaultLimit: memLimit.ceiling,
      min: MEMORY_ALWAYS_ON_LIMIT_BOUNDS.min,
      max: memLimit.ceiling,
      override: memLimit.override === null ? null : limit,
      usageChars: memLimit.usageChars,
      usageCount: memLimit.usageCount,
    };
  };
  const earlyAccessView = () => ({
    ...(memoryAlwaysOnView() ? { memoryAlwaysOn: memoryAlwaysOnView() } : {}),
    autoEnroll: labs.autoEnroll,
    features: earlyAccessFlagKeys().map((key): EarlyAccessFeature => {
      const entry = betaCatalogEntry(key);
      return {
        key,
        title: entry?.title ?? key,
        description: entry?.description ?? "",
        stage: entry?.stage ?? "beta",
        requires: [...flagRequires(key)],
        enabled: labsOn(key),
        choice: labs.enabled.includes(key)
          ? "on"
          : labs.disabled.includes(key)
            ? "off"
            : null,
        lockedBy: rolledOut.has(key) ? "rollout" : null,
      };
    }),
  });
  let inboxSavedFilters: InboxSavedFilter[] = [];
  const artifacts: ArtifactSummary[] = f.artifacts;
  const chatPhotos = new Map<string, { page: string; blob?: Blob }>();
  const chatMessages = new Map<string, ChatMessage[]>();
  const chatBindings = new Map<string, string>();
  /**
   * #3825: the caller may write in the page's chat. Mirrors the server's
   * mayWriteComments (services/artifacts.ts: policy.ts comments.write with
   * authz.ts inheritedCommentAccess): a viewer-level caller on an explicit
   * "viewer" share is refused unless the page also gives them inherited access:
   * a role in the page's shared space (spaceRank > 0), a public page, or a team
   * page for a team member (guests are refused above).
   */
  /** #4201: mirrors policy.ts comments.read. */
  const mayReadComments = (a: ArtifactSummary) => {
    if (a.access !== "viewer" || a.shareRole !== "viewer") return true;
    return (
      !!h?.callerSpaceRole(a) ||
      a.visibility === "public" ||
      (a.visibility === "team" &&
        me.user.role !== "guest" &&
        !me.auth?.readOnly)
    );
  };
  const mayChat = (a: ArtifactSummary, req: Request) => {
    if (opts.pageChat === false) return false;
    if (isAnon(req) || me.user.role === "guest" || me.auth?.readOnly)
      return false;
    if (a.access !== "viewer" || a.shareRole !== "viewer") return true;
    return (
      !!h?.callerSpaceRole(a) ||
      a.visibility === "public" ||
      a.visibility === "team"
    );
  };

  const chatOn = (a: ArtifactSummary) =>
    opts.pageChat !== false && (a.chat ?? a.comments === true);
  if (opts.events)
    opts.events.currentVersion = (id) =>
      artifacts.find((x) => x.id === id && x.deletedAt === null)
        ?.currentVersion;
  if (opts.commentersSignedIn)
    for (const a of artifacts)
      if (a.title === "Landing page") {
        a.visibility = "public";
        a.commenters = "signed-in";
      }
  const versions = f.versions;
  if (opts.commentPins)
    for (const a of artifacts)
      if (a.title === "Landing page") {
        a.format = opts.commentPins;
        for (const v of versions[a.id] ?? []) v.format = opts.commentPins;
      }
  const files = new Map(Object.entries(f.files));
  const presenterNotes = new Map<string, PresenterNotes>();
  const shares = f.shares;
  // ?mock=welcome is a fresh instance: nobody invited yet, and no agent token
  // until the connect tick is on (#2478).
  const fresh = opts.welcome
    ? opts.welcome === true
      ? {}
      : opts.welcome
    : null;
  const members: Member[] = fresh
    ? f.members.filter((m) => m.role === "owner")
    : f.members;
  if (opts.hosted) {
    const contact = members.find((m) => m.role === "owner");
    if (contact) contact.billingContact = true;
  }
  const tokens = fresh && !fresh.agentConnected ? [] : f.tokens;
  const clients = fresh ? [] : f.oauthClients;
  // R.onboarding: the caller's own (#2632: any non-guest member; a guest gets 403).
  const onboarding: Onboarding = {
    dismissed: false,
    completed: false,
    welcomeId: null,
    welcomeOpened: false,
    agentConnected: false,
    firstArtifact: null,
    commented: false,
    // #2478: without ?mock=welcome the instance is established: the three new steps are done.
    agentNamed: !opts.welcome,
    agentName: opts.welcome ? null : "Atlas",
    mentionReplied: !opts.welcome,
    mentionStalled: false,
    askAnswered: !opts.welcome,
    busConnected: true,
  };
  if (opts.welcome) {
    const w = opts.welcome === true ? {} : opts.welcome;
    const wf = welcomeFixture();
    artifacts.unshift(wf.artifact);
    versions[wf.artifact.id] = [wf.version];
    files.set(`${wf.artifact.id}/1/index.html`, wf.html);
    const first = artifacts.find((x) => x.title === "Landing page");
    Object.assign(onboarding, {
      welcomeId: wf.artifact.id,
      welcomeOpened: w.opened ?? false,
      agentConnected: w.agentConnected ?? false,
      firstArtifact:
        w.published && first ? { id: first.id, title: first.title } : null,
      commented: w.commented ?? false,
      agentNamed: w.named ?? false,
      agentName: w.named ? (w.agentName ?? "Atlas") : null,
      mentionReplied: w.mentionReplied ?? false,
      mentionStalled: w.mentionStalled ?? false,
      askAnswered: w.askAnswered ?? false,
      teamStep: w.teamStep ?? false,
      invitedBy: w.invitedBy ? { name: w.invitedBy } : null,
      busConnected: w.bus ?? true,
      ...(w.commentStep
        ? {
            firstComment: w.commented
              ? { artifactId: wf.artifact.id, title: "Landing page" }
              : null,
          }
        : {}),
    });
  }
  if (opts.bus) {
    me.canConnect = true;
    me.busOn = true;
  }
  // The bus fixtures are written as of BUS_FIXTURE_NOW; served as of now, so
  // "just now", Live and an unexpired proposal stay true on any day.
  const shift = Date.now() - Date.parse(BUS_FIXTURE_NOW);
  const at = <T extends object>(o: T): T =>
    Object.fromEntries(
      Object.entries(o).map(([k, v]) => [
        k,
        typeof v === "string" && /At$/.test(k)
          ? new Date(Date.parse(v) + shift).toISOString()
          : v,
      ]),
    ) as T;
  const busMachines: BusMachine[] = opts.bus ? f.busMachines.map(at) : [];
  let busUpdatesPaused = false;
  let busAgents: BusAgent[] = opts.bus ? f.busAgents.map(at) : [];
  if (opts.forYou === "handover")
    busAgents = busAgents.map((a) =>
      a.id === f.busRoleProposals[0]?.priorAgentId
        ? {
            ...a,
            state: "away",
            since: new Date(Date.now() - 40 * 60_000).toISOString(),
          }
        : a,
    );
  let busRoles: BusRole[] = opts.bus ? f.busRoles.map(at) : [];
  const busClearedRoles: BusClearedRole[] = opts.bus
    ? f.busClearedRoles.map(at)
    : [];
  let busClearedAcknowledged = false;
  let busLinks: BusLink[] = opts.bus ? f.busLinks.map(at) : [];
  let busRoleProposals: BusRoleProposal[] = opts.bus
    ? f.busRoleProposals.map((p) => ({
        ...at(p),
        ...(opts.forYou === "handover"
          ? {
              targetMachine: "workstation",
              priorMachine: "laptop",
              awaySince: new Date(Date.now() - 40 * 60_000).toISOString(),
            }
          : {}),
      }))
    : [];
  if (opts.bus && opts.chatPicker) {
    const base = busAgents[0];
    if (base) {
      const session = (id: string, name: string, state: BusAgent["state"]) => ({
        ...base,
        id,
        name,
        state,
        status: undefined,
        statusLabel: undefined,
        statusAt: undefined,
      });
      busAgents = [
        ...busAgents,
        session("BaP1nPqRsTu4vWxY", "M2PW Chat 3810", "live"),
        session("BaP2nPqRsTu4vWxY", "M2PW Old 3810", "away"),
      ].map((a) => ({ ...a, linked: true }));
      const auto = (agent: BusAgent, gone: boolean): BusRole => ({
        id: `Br${agent.id.slice(2)}`,
        namespace: agent.namespace,
        name: agent.name,
        agentId: agent.id,
        holderName: agent.name,
        holderLinked: Boolean(agent.linked),
        autoName: true,
        vacant: gone,
        lastHolderName: null,
        freedAt: null,
        ...(gone ? { awayHolder: true as const } : {}),
        setAt: agent.updatedAt,
      });
      busRoles = [
        ...busRoles,
        ...busAgents
          .filter((a) => a.id.startsWith("BaP"))
          .map((a) => auto(a, a.state === "away")),
      ];
    }
  }
  if (opts.awayName && busRoles[0]) {
    const role = busRoles[0];
    busRoles[0] = {
      ...role,
      vacant: true,
      awayHolder: true,
      awayMachine: "laptop",
      awaySince: new Date(Date.now() - 19 * 3600000).toISOString(),
    };
    const waiting = busRoleProposals.find((p) => p.roleId === role.id);
    busAgents = busAgents
      .filter((a) => a.id !== role.agentId)
      .map((a) =>
        a.id === waiting?.agentId
          ? {
              ...a,
              name: `${role.name}-2`,
              pendingRole: role.name,
              privateSessionName: true,
            }
          : a,
      );
    // #3823: a page shared with the signed-in person, and the first page they
    // own, are already bound to the away role, so Chat shows the stopped line
    // (an away role is no longer offered by the picker, and only the owner can
    // bind a page, so neither state is reachable by clicking).
    const shared = artifacts.find((x) => x.access !== "owner");
    if (shared) chatBindings.set(shared.id, `role:${role.id}`);
    const owned = artifacts.find((x) => x.access === "owner");
    if (owned) chatBindings.set(owned.id, `role:${role.id}`);
  }

  if (opts.handoverAfter && busRoleProposals[0]) {
    const proposal = busRoleProposals[0];
    const role = busRoles.find((r) => r.id === proposal.roleId);
    const successor = busAgents.find((a) => a.id === proposal.agentId);
    const previous = busAgents.find((a) => a.id === proposal.priorAgentId);
    const waiting = busAgents.find(
      (a) =>
        a.namespace === role?.namespace && a !== successor && a !== previous,
    );
    if (role && successor && previous && waiting) {
      const route = `${role.name}-2`;
      busAgents = [
        {
          ...successor,
          name: route,
          role: role.name,
          roleId: role.id,
          privateSessionName: true,
        },
        { ...previous, handedOver: true },
        {
          ...waiting,
          name: `${role.name}-3`,
          state: "live",
          pendingRole: role.name,
          privateSessionName: true,
        },
      ];
      busRoles = [
        {
          ...role,
          agentId: successor.id,
          holderName: route,
          privateSessionName: true,
          vacant: false,
        },
      ];
      busRoleProposals = [
        {
          ...proposal,
          priorAgentId: successor.id,
          priorHolderName: route,
          agentId: waiting.id,
          agentName: `${role.name}-3`,
        },
      ];
    }
  }
  const data = new Map<string, Map<string, Map<string, DataDoc>>>();
  const storage = new Map<string, Map<string, StorageEntry>>();
  for (const d of f.data) {
    const cols = data.get(d.artifactId) ?? new Map();
    const col = cols.get(d.collection) ?? new Map();
    col.set(d.doc.id, d.doc);
    cols.set(d.collection, col);
    data.set(d.artifactId, cols);
  }
  for (const s of f.storage) {
    const m = storage.get(s.artifactId) ?? new Map();
    m.set(s.entry.key, s.entry);
    storage.set(s.artifactId, m);
  }
  const docs = (id: string, col: string) => {
    const cols = data.get(id) ?? new Map<string, Map<string, DataDoc>>();
    data.set(id, cols);
    const c = cols.get(col) ?? new Map<string, DataDoc>();
    cols.set(col, c);
    return c;
  };
  const store = (id: string) => {
    const m = storage.get(id) ?? new Map<string, StorageEntry>();
    storage.set(id, m);
    return m;
  };
  const fileBody = (id: string, v: number, path: string) =>
    files.get(`${id}/${v}/${path}`) ?? `mock ${path} (v${v})`;

  /** Owner-level actions; a hosted space manager has them too (not transfer). */
  /** Ids R.uploads reserved for a create (the server's reserved_artifacts). */
  const reserved = new Set<string>();
  const full = (a: ArtifactSummary) =>
    a.access === "owner" || a.access === "manager";
  /** Resolve a live artifact the caller may use at the given level, else 404. */
  const withArt =
    (
      fn: (a: ArtifactSummary, ctx: Ctx) => Response | Promise<Response>,
      need: Need = "read",
    ) =>
    (ctx: Ctx) => {
      const a = artifacts.find((x) => x.id === ctx.params.id);
      if (!a || a.deletedAt !== null || h?.hidden(a.id)) return notFound();
      // Anonymous callers see only public artifacts; anything else is 404.
      if (a.visibility !== "public" && isAnon(ctx.request)) return notFound();
      if (need === "owner" && !full(a)) return notFound();
      if (need === "write" && a.access === "viewer") return notFound();
      return fn(a, ctx);
    };
  const names = (...v: unknown[]) =>
    v.every((x) => DataNameSchema.safeParse(x).success)
      ? undefined
      : badRequest("Invalid collection, document or key name");

  const addVersion = (
    a: ArtifactSummary,
    v: {
      message: string | null;
      entry: string;
      language: string | null;
      format: Format;
      list: FileEntry[];
      bodies: Map<string, string>;
      restoredFrom?: number;
      /** #1100: how a doc version was saved. */
      docSave?: VersionInfo["docSave"];
      notes?: PresenterNotes;
    },
  ): Response => {
    const list = versions[a.id] ?? [];
    versions[a.id] = list;
    const version = Math.max(0, ...list.map((x) => x.version)) + 1;
    const createdAt = iso();
    list.unshift({
      version,
      message: v.message,
      agent: null,
      createdBy: userRef(me.user),
      createdAt,
      entry: v.entry,
      files: v.list,
      language: v.language,
      textIndexed: !v.list.some((x) => x.contentType === "application/pdf"),
      format: v.format,
      contentHash: fakeHash(version, v.entry),
      ...(v.docSave ? { docSave: v.docSave } : {}),
    });
    if (v.format === "slides")
      presenterNotes.set(`${a.id}/${version}`, v.notes ?? {});
    a.format = v.format;
    for (const [p, b] of v.bodies) files.set(`${a.id}/${version}/${p}`, b);
    a.currentVersion = version;
    a.updatedAt = createdAt;
    opts.events?.emitVersion(a.id, {
      version,
      at: createdAt,
      by: { kind: "user", name: me.user.name ?? me.user.email ?? undefined },
      ...(v.restoredFrom === undefined ? {} : { restoredFrom: v.restoredFrom }),
    });
    return HttpResponse.json(
      { id: a.id, version, url: me.instance.appUrl + viewerPath(a.id) },
      { status: 201 },
    );
  };
  const publishTo = (
    a: ArtifactSummary,
    input: z.infer<typeof PublishInputSchema>,
    creating = false,
  ): Response => {
    const bodies = new Map<string, string>();
    let entry: string;
    if (input.content !== undefined) {
      entry =
        input.entry ?? DEFAULT_ENTRY[input.format ?? a.format] ?? "index.html";
      bodies.set(entry, input.content);
    } else {
      for (const [p, c] of Object.entries(input.files ?? {})) {
        bodies.set(
          p,
          typeof c === "string" ? c : "base64" in c ? atob(c.base64) : "",
        );
      }
      entry = input.entry ?? [...bodies.keys()][0] ?? "index.html";
    }
    if (input.title) a.title = input.title;
    if (input.description !== undefined) a.description = input.description;
    // #3828: comments and the page's own chat switch, as the server does.
    const cs = commentsSettingOf(input.comments);
    // The pin is for turning comments off on an existing page; a new page
    // with chat unset follows its comments setting.
    // Only on an on-to-off change: an off-to-off update keeps following.
    if (
      !creating &&
      cs.comments === false &&
      input.chat === undefined &&
      a.comments !== false
    )
      a.chat ??= true;
    if (cs.comments !== undefined) a.comments = cs.comments;
    if (input.chat !== undefined) a.chat = input.chat;
    // As the server: the given format, else the entry's (formatRefusal ran).
    a.format = input.format ?? inferFormat(entry) ?? "code";
    a.lastAgent = null;
    return addVersion(a, {
      message: input.message ?? null,
      entry,
      language: input.language ?? null,
      format: a.format,
      notes: input.presenterNotes,
      bodies,
      list: [...bodies].map(([path, b]) => ({
        path,
        size: new TextEncoder().encode(b).length,
        contentType: typeOf(path),
      })),
    });
  };

  const withScope = (q: URLSearchParams, scope: string) => {
    const c = new URLSearchParams(q);
    c.set("scope", scope);
    return c;
  };
  /**
   * The server's agentViaSql. Every seeded via is the caller's, so anyone
   * else's or an unknown one matches nothing. A revoked grant loses its usage
   * row and stops matching; a revoked token keeps its row and still matches.
   */
  const fromConnection = (a: ArtifactSummary, via: string) =>
    f.agentVias[a.id]?.includes(via) === true &&
    (via.startsWith("t:") || clients.some((c) => `g:${c.grantId}` === via));
  const matches = (a: ArtifactSummary, q: URLSearchParams) => {
    const needle = (q.get("q") ?? "").trim().toLowerCase();
    const scope = q.get("scope") ?? "all";
    const owner = q.get("owner");
    const via = q.get("agentVia");
    const audience = q.get("audience");
    const isSharedSpace = a.space?.kind === "shared";
    const hasShares =
      (shares[a.id]?.length ?? 0) > 0 ||
      (a.visibility === "private" &&
        !isSharedSpace &&
        a.owner.id !== me.user.id);
    const matchesAudience =
      !audience ||
      (audience === "public" && a.visibility === "public") ||
      (audience === "team" && a.visibility === "team") ||
      (audience === "only_me" &&
        a.visibility === "private" &&
        !isSharedSpace &&
        a.owner.id === me.user.id &&
        !hasShares) ||
      (audience === "shared" &&
        a.visibility === "private" &&
        (isSharedSpace || hasShares));
    return (
      Boolean(a.archived) === (q.get("archived") === "true") &&
      (q.get("includeDeleted") === "true" || a.deletedAt === null) &&
      (scope === "all" ||
        (scope === "mine" && a.owner.id === me.user.id) ||
        (scope === "shared" && a.access !== "owner") ||
        (scope === "team" && a.visibility === "team")) &&
      (!q.get("format") || a.format === q.get("format")) &&
      (!q.get("visibility") || a.visibility === q.get("visibility")) &&
      matchesAudience &&
      (!owner ||
        (owner.trim().toLowerCase() === "me"
          ? a.owner.id === me.user.id
          : a.owner.id === owner || a.owner.email === owner)) &&
      (!q.get("owners") || q.get("owners")?.split(",").includes(a.owner.id)) &&
      (!q.get("updatedSince") ||
        Date.parse(a.updatedAt) >= Date.parse(q.get("updatedSince") ?? "")) &&
      (!q.get("updatedBefore") ||
        Date.parse(a.updatedAt) < Date.parse(q.get("updatedBefore") ?? "")) &&
      (q.get("madeByAgent") !== "true" || !!a.lastAgent) &&
      (!q.get("agent") || a.lastAgent?.name === q.get("agent")) &&
      (!via || fromConnection(a, via)) &&
      // #1535 / #4339: open asks addressed to the caller.
      ((q.get("asks") !== "for_me" && q.get("filter") !== "needs_answer") ||
        commentMock.asksForYou(a.id) > 0) &&
      // #4372: unfiled=true is the Library root: pages in no folder.
      (q.get("unfiled") !== "true" ||
        q.get("folderId") !== null ||
        folders.folderIdOf(a.id) === null) &&
      (!needle ||
        a.title.toLowerCase().includes(needle) ||
        (a.description ?? "").toLowerCase().includes(needle))
    );
  };
  /** #3292 S4: expose shareCount only when the caller can share this page. */
  const withShareCount = (
    a: ArtifactSummary,
    req: Request,
  ): ArtifactSummary => {
    const out = redactArt(a, req);
    const canShare = !isAnon(req) && (out.can ? out.can.share : full(out));
    if (!canShare) {
      if (out.shareCount === undefined) return out;
      const { shareCount: _, ...rest } = out;
      return rest;
    }
    return { ...out, shareCount: shares[a.id]?.length ?? 0 };
  };
  /** The list's `asksForYou` count, on folder children and search hits too. */
  const withAsks = <T extends ArtifactSummary>(a: T): T => {
    const asksForYou = commentMock.asksForYou(a.id);
    return asksForYou > 0 ? { ...a, asksForYou } : a;
  };
  const mark = (text: string, needle: string) => {
    const i = text.toLowerCase().indexOf(needle.toLowerCase());
    return i < 0
      ? null
      : `${text.slice(0, i)}${SNIPPET_MARK.open}${text.slice(i, i + needle.length)}${SNIPPET_MARK.close}${text.slice(i + needle.length)}`;
  };
  const toSearchHit = (
    a: ArtifactSummary,
    req: Request,
    needle: string,
  ): SearchHit => {
    const base = withAsks(withShareCount(a, req));
    const refs = me.flags["folders.enabled"]
      ? folders.folderRefsFor(a.id)
      : null;
    return {
      ...base,
      ...(refs ? { folder: refs.ref, folderBreadcrumb: refs.trail } : {}),
      snippet: !needle
        ? ""
        : (mark(a.description ?? "", needle) ??
          mark(a.title, needle) ??
          a.title),
    };
  };
  const byId = <T>(list: T[], key: (x: T) => string, id: unknown): number =>
    list.findIndex((x) => key(x) === id);
  let outsideSharing = true;
  const settings = () => ({
    outsideSharing,
    name: me.instance.name,
    defaultVisibility: me.instance.defaultVisibility,
  });

  /** A data doc write on a public artifact that allows anonymous writes (B13). */
  const anonDataWrite = (path: string): boolean => {
    const m = /^\/artifacts\/([^/]+)\/data\/[^/]+\/[^/]+$/.exec(path);
    const a = m && artifacts.find((x) => x.id === m[1]);
    return !!a && a.visibility === "public" && a.allowAnonymousWrites === true;
  };
  /** updatedBy for a data write: "anon" for anonymous callers. */
  const writer = (request: Request) => (isAnon(request) ? "anon" : me.user.id);

  const h = opts.hosted
    ? createHostedMock(opts.hosted === true ? {} : opts.hosted, {
        me,
        members,
        artifacts,
        shares,
        err,
        body,
        isAnon,
      })
    : null;
  const folders =
    h?.folders ??
    createFolderMock({
      meId: () => me.user.id,
      err,
      body,
      isAnon,
      cap: () => me.auth?.cap ?? null,
      spacesOn: false,
      space: (id) =>
        id === me.user.id
          ? { id: me.user.id, kind: "personal", name: "Personal" }
          : undefined,
      roleIn: () => null,
      artifacts,
      hidden: () => false,
    });
  // #1499: a folder's pages are filtered and decorated as the flat list's items.
  folders.bind({
    decorate: (a, req) => withAsks(withShareCount(a, req)),
    filter: (a, q) => Boolean(matches(a, withScope(q, "all"))),
  });
  if (opts.seedFolders ?? Boolean(opts.flags?.["folders.enabled"])) {
    folders.seedDemo(
      (me.spaces ?? []).filter((s) => s.kind === "shared").map((s) => s.id),
      { filePages: opts.fileDemoPages ?? true },
    );
  }

  const pre: HttpHandler[] = [
    http.all("*/api/v1/*", async ({ request }) => {
      if (latencyMs) await delay(latencyMs);
      if (quotaExceeded) return err("quota_exceeded", QUOTA_MESSAGE);
      {
        const m = /\/artifacts\/([^/]+)\/comments(?:\/|$)/.exec(
          new URL(request.url).pathname,
        );
        const target = m && artifacts.find((x) => x.id === m[1]);
        if (
          m &&
          target &&
          !["GET", "HEAD", "OPTIONS"].includes(request.method) &&
          guestBarred(target, request)
        )
          return err("comments_signed_in_only", "Log in to comment.");
      }
      const mutating = !["GET", "HEAD", "OPTIONS"].includes(request.method);
      const path = new URL(request.url).pathname.replace(/^.*\/api\/v1/, "");
      // Signed-URL uploads carry no session; public artifact reads are anonymous-OK.
      const needsAuth = mutating
        ? !/^\/uploads\/[^/]+$/.test(path)
        : /^\/(me|members|tokens|oauth-clients|settings|onboarding|usage|artifacts|search|bus\/(machines|agents|roles|links))\/?$/.test(
            path,
          );
      // Runtime routes (data/storage) check access first, as on the server:
      // an anonymous caller gets 404 on a non-public artifact, then 401 for a
      // write it may not make; a data query is a read.
      const rt = /^\/artifacts\/([^/]+)\/(data|storage)(?:\/|$)/.exec(path);
      if (needsAuth && isAnon(request) && rt) {
        const a = artifacts.find((x) => x.id === rt[1]);
        if (!a || a.deletedAt !== null || a.visibility !== "public")
          return notFound();
        const query = rt[2] === "data" && /\/query$/.test(path);
        if (!query && !anonDataWrite(path))
          return err("unauthorized", "Authentication required");
      } else if (needsAuth && isAnon(request) && !anonDataWrite(path))
        return err("unauthorized", "Authentication required");
      if (
        mutating &&
        request.headers.has("cookie") &&
        request.headers.get("x-oa-request") !== "1"
      )
        return err("csrf", "Missing X-OA-Request header");
      return undefined; // fall through to the route handlers
    }),
  ];

  const commentMock = createCommentMock({
    artifacts,
    me,
    err,
    emit: (id, open) => opts.events?.emitComments(id, open),
    rateLimit: opts.commentsRateLimit,
    guestShare: opts.commentGuestShare,
    mayRead: mayReadComments,
    seedAsk: opts.commentAsks,
    seedOptionPicture: opts.optionPicture,
    seedPicturedAsks: opts.picturedAsks,
    seedPicturedViewer: opts.picturedViewer,
    seedDeciders: opts.commentDeciders,
    seedPass: opts.commentPass,
    seedMatrix: opts.commentMatrix,
    seedBarsAs: opts.commentBarsAs,
    seedSignoffWaiting: opts.commentSignoffWaiting,
    seedSignoffViewers: opts.commentSignoffViewers,
    seedDecisions: opts.commentDecisions,
    seedWithdrawn: opts.commentWithdrawn,
    passkeyMode: opts.commentPasskey,
    seedAgents: opts.commentAgents,
    seedMarkdown: opts.commentMarkdown,
    seedPins: opts.commentPins,
    seedSlots: opts.askSlots,
    seedForYou: opts.forYou === "mixed" || opts.forYou === "error",
    contentHash: (id, v) =>
      versions[id]?.find((x) => x.version === v)?.contentHash,
  });
  const passkeyMock = createPasskeyMock(opts.passkeys ?? "none", { err, body });
  const githubMock = createGithubMock(opts.github, {
    hosted: Boolean(opts.hosted),
    getRole: () => me.user.role,
    getMembers: () => members,
    err,
    body,
  });
  const landingId = artifacts.find((a) => a.title === "Landing page")?.id ?? "";
  const agentAsksMock = opts.agentAsks
    ? createAgentAsksMock({
        landingId,
        err,
        memberName: (id) => members.find((m) => m.id === id)?.name ?? undefined,
      })
    : undefined;
  const forYouMock = createForYouMock({
    variant: opts.forYou,
    landingId: artifacts.find((a) => a.title === "Landing page")?.id ?? "",
    otherId: artifacts.find((a) => a.title === "Meeting notes")?.id ?? "",
    err,
    askOpen: commentMock.askOpen,
  });
  const esigningMock = createEsigningMock({
    enabled: esigningFlagOn,
    options: typeof opts.esigning === "object" ? opts.esigning : undefined,
    getCaller: () => ({
      id: me.user.id,
      email: me.user.email,
      name: me.user.name ?? me.user.email,
      authMethod: "magic_link",
    }),
    getArtifact: (id) => {
      const a = artifacts.find((x) => x.id === id);
      return a
        ? { id: a.id, title: a.title, currentVersion: a.currentVersion }
        : undefined;
    },
  });
  return [
    ...pre,
    ...forYouMock.handlers,
    ...(agentAsksMock?.handlers ?? []),
    ...(h?.handlers ?? folders.handlers),
    ...passkeyMock.handlers,
    ...githubMock.handlers,
    ...esigningMock.handlers,
    ...commentMock.handlers,
    // #2512: with a For you variant, Me carries the inbox counts for the bell.
    http.get("*/api/v1/me", () => {
      const inbox = forYouMock.counts();
      return HttpResponse.json(inbox ? { ...me, inbox } : me);
    }),
    http.get(`*${R.meHandle}`, () =>
      HttpResponse.json({ available: true, suggestion: null }),
    ),
    // #4296: readable links, as the server answers them: only with
    // artifacts.slug_urls on and view access; every refusal is one 404. Any
    // handle names the mock's artifacts; the slug is the title's.
    http.get("*/api/v1/resolve-slug/:handle/:slug", ({ params, request }) => {
      if (!me.flags[FLAG_SLUG_URLS]) return notFound();
      const handle = String(params.handle).toLowerCase();
      const slug = String(params.slug).toLowerCase();
      const a = artifacts.find(
        (x) =>
          x.deletedAt === null &&
          !h?.hidden(x.id) &&
          (x.slug ?? slugify(x.title)) === slug,
      );
      if (!a || (a.visibility !== "public" && isAnon(request)))
        return notFound();
      return HttpResponse.json({
        id: a.id,
        handle,
        slug,
        canonicalPath: viewerPath(a.id),
        slugPath: `/@${handle}/${slug}`,
        redirect: false,
      });
    }),
    // #4145: inbox search and facets (gated behind inbox.search_v2, GA since
    // #4323), so VITE_MOCK=1 renders /inbox without unhandled 502s. The mock
    // holds no search index: every query answers an empty, well-formed page.
    http.get(`*${R.inboxSearch}`, ({ request }) => {
      if (!inboxSearchV2On()) return notFound();
      const parsed = InboxSearchQuerySchema.safeParse(searchParamsOf(request));
      if (!parsed.success) return badRequest("Invalid inbox search");
      const q = parsed.data;
      const seeded = inboxDecisions?.search(q);
      if (seeded === "fail") {
        return err("storage_unavailable", "Inbox search is unavailable");
      }
      if (seeded) return HttpResponse.json(seeded);
      const res: InboxSearchResponse = {
        items: [],
        ...(q.group === "page" ? { groups: [] } : {}),
        total: 0,
        page: q.page,
        pageSize: q.limit,
        hasMore: false,
        scope: q.scope,
        group: q.group,
        parsed: parseInboxQuery(q.q),
      };
      return HttpResponse.json(res);
    }),
    http.get(`*${R.inboxFacets}`, ({ request }) => {
      if (!inboxSearchV2On()) return notFound();
      const parsed = InboxFacetsQuerySchema.safeParse(searchParamsOf(request));
      if (!parsed.success) return badRequest("Invalid inbox facets");
      const seeded = inboxDecisions?.facets(parsed.data);
      if (seeded) return HttpResponse.json(seeded);
      const res: InboxFacetsResponse = {
        kind: parsed.data.kind,
        q: parsed.data.q,
        facets: [],
      };
      return HttpResponse.json(res);
    }),
    // #4145 Slice 2/3B: Saved inbox filters CRUD + bulk triage (gated behind inbox.search_v2).
    http.get(`*${R.inboxFilters}`, () => {
      if (!inboxSearchV2On()) return notFound();
      const sorted = [...inboxSavedFilters].sort((a, b) =>
        a.position !== b.position
          ? a.position - b.position
          : a.createdAt !== b.createdAt
            ? a.createdAt < b.createdAt
              ? -1
              : 1
            : a.id.localeCompare(b.id),
      );
      return HttpResponse.json({ filters: sorted });
    }),
    http.post(`*${R.inboxFilters}`, async ({ request }) => {
      if (!inboxSearchV2On()) return notFound();
      const r = await body(request, InboxSavedFilterCreateBodySchema);
      if (r.error) return r.error;
      if (inboxSavedFilters.length >= INBOX_SAVED_FILTERS_MAX) {
        return err(
          "conflict",
          `Maximum of ${INBOX_SAVED_FILTERS_MAX} saved filters reached`,
          { reason: "filter_limit", limit: INBOX_SAVED_FILTERS_MAX },
        );
      }
      const nowIso = new Date().toISOString();
      const maxPos = inboxSavedFilters.reduce(
        (m, f) => Math.max(m, f.position),
        -1,
      );
      const created: InboxSavedFilter = {
        id: newId(),
        name: r.data.name,
        query: r.data.query,
        position:
          r.data.position ??
          Math.min(maxPos + 1, INBOX_SAVED_FILTER_POSITION_MAX),
        createdAt: nowIso,
        updatedAt: nowIso,
      };
      inboxSavedFilters.push(created);
      return HttpResponse.json(created, { status: 201 });
    }),
    http.patch("*/api/v1/me/inbox/filters/:id", async ({ params, request }) => {
      if (!inboxSearchV2On()) return notFound();
      const id = String(params.id);
      const idx = inboxSavedFilters.findIndex((f) => f.id === id);
      if (idx === -1) return notFound();
      const r = await body(request, InboxSavedFilterPatchBodySchema);
      if (r.error) return r.error;
      const cur = inboxSavedFilters[idx] as InboxSavedFilter;
      const updated: InboxSavedFilter = {
        ...cur,
        ...(r.data.name !== undefined ? { name: r.data.name } : {}),
        ...(r.data.query !== undefined ? { query: r.data.query } : {}),
        ...(r.data.position !== undefined ? { position: r.data.position } : {}),
        updatedAt: new Date().toISOString(),
      };
      inboxSavedFilters[idx] = updated;
      return HttpResponse.json(updated);
    }),
    http.delete("*/api/v1/me/inbox/filters/:id", ({ params }) => {
      if (!inboxSearchV2On()) return notFound();
      const id = String(params.id);
      const prevLen = inboxSavedFilters.length;
      inboxSavedFilters = inboxSavedFilters.filter((f) => f.id !== id);
      if (inboxSavedFilters.length === prevLen) return notFound();
      return new HttpResponse(null, { status: 204 });
    }),
    http.post(`*${R.inboxBulk}`, async ({ request }) => {
      if (!inboxSearchV2On()) return notFound();
      const r = await body(request, InboxBulkBodySchema);
      if (r.error) return r.error;
      const count = r.data.itemIds?.length ?? 1;
      return HttpResponse.json({
        ok: true,
        action: r.data.action,
        updated: count,
        skipped: 0,
      });
    }),
    // #3087 slice 7: the caller's own sign-in methods.
    http.get(`*${R.meSignInMethods}`, () =>
      HttpResponse.json({ methods: signInMethods }),
    ),
    http.delete("*/api/v1/me/sign-in-methods/:provider", ({ params }) => {
      const provider = String(params.provider);
      const target = signInMethods.find(
        (m) => m.provider === provider && m.linkedAt !== null,
      );
      if (!target) return notFound();
      if (!target.removable)
        return err(
          "conflict",
          "Your organization manages this Google sign-in. Ask an admin to change it.",
          { reason: "directory_managed" },
        );
      const remainingUsable = signInMethods.filter(
        (m) => m.provider !== provider && m.usable,
      );
      if (remainingUsable.length === 0)
        return err("conflict", "You cannot remove your only sign-in method", {
          reason: "last_method",
        });
      signInMethods = signInMethods.filter((m) => m.provider !== provider);
      return HttpResponse.json({ signedOut: true });
    }),
    http.patch("*/api/v1/me", async ({ request }) => {
      const r = await body(request, MePatchSchema);
      if (r.error) return r.error;
      if (r.data.handle !== undefined) me.handle = r.data.handle;
      if (r.data.displayName !== undefined) {
        me.displayName = r.data.displayName;
        me.needsDisplayName = false;
        me.user.name = r.data.displayName;
        // #2277: the mock's stand-in for the server's agent-name check.
        me.nameHiddenAs = /\bagent\b/i.test(r.data.displayName)
          ? "email"
          : null;
      }
      if (r.data.commentEmail !== undefined)
        me.commentEmail = r.data.commentEmail;
      return HttpResponse.json(me);
    }),
    // #1291/#1293: the caller's bus machines; active newest first, then revoked.
    http.get(`*${R.busMachines}`, ({ request }) =>
      HttpResponse.json({
        // #2552: the mock caller is the owner, who is told the pause state when
        // the client asks for it (as the server's route does).
        ...(request.headers.get(BUS_MACHINES_PAUSED_HEADER) === "1"
          ? { updatesPaused: busUpdatesPaused }
          : {}),
        machines: [...busMachines].sort(
          (a, b) =>
            Number(a.revokedAt !== null) - Number(b.revokedAt !== null) ||
            (a.revokedAt !== null && b.revokedAt !== null
              ? b.revokedAt.localeCompare(a.revokedAt)
              : b.createdAt.localeCompare(a.createdAt)),
        ),
      }),
    ),
    // #2552: the owner's pause switch.
    http.put(`*${R.busUpdatesPaused}`, async ({ request }) => {
      const r = await body(request, BusUpdatesPausedPutSchema);
      if (r.error) return r.error;
      busUpdatesPaused = r.data.paused;
      return new HttpResponse(null, { status: 204 });
    }),
    // Idempotent: a second revoke is 204 too; an unknown id is 404. Its agents close.
    http.delete(`*${R.busMachines}/:id`, ({ params: p }) => {
      const m = busMachines.find((x) => x.id === p.id);
      if (!m) return notFound();
      if (m.revokedAt === null) {
        m.revokedAt = iso();
        m.connected = false;
        busAgents = busAgents.filter((a) => a.machineId !== m.id);
      }
      return noContent();
    }),
    // `live: false` while the bus is off. (The server's canConnect 404 isn't mocked.)
    http.get(`*${R.busAgents}`, () =>
      HttpResponse.json({
        agents: busAgents,
        live: opts.bus === true,
        droppedNotices: opts.bus ? f.busDroppedNotices : 0,
      }),
    ),
    // #1296: role addresses, ordered by namespace then name.
    http.get(`*${R.busRoles}`, ({ request }) => {
      const name = new URL(request.url).searchParams.get("reservedName");
      if (name !== null)
        return HttpResponse.json({
          reservations: busAgents
            .filter(
              (a) => a.running && a.name.toLowerCase() === name.toLowerCase(),
            )
            .map((a) => ({
              name: a.name,
              namespace: a.global ? null : a.namespace,
              holder: a.name,
              machine: a.machineLabel,
              kind: "live",
              expiresAt: null,
            })),
        });
      return HttpResponse.json({
        roles: [...busRoles].sort(
          (a, b) =>
            a.namespace.localeCompare(b.namespace) ||
            a.name.localeCompare(b.name),
        ),
        proposals: busRoleProposals.filter(
          (p) =>
            p.status !== "pending" ||
            p.action !== "repoint" ||
            !busAgents.some(
              (a) => a.id === p.priorAgentId && a.state === "live",
            ),
        ),
        live: opts.bus === true,
      });
    }),
    http.post(`*${R.busRoles}`, async ({ request }) => {
      const parsed = await body(request, AwayRoleActionSchema);
      if (parsed.error) return parsed.error;
      const { roleId, holderId, targetId } = parsed.data;
      const role = busRoles.find(
        (r) => r.id === roleId && r.agentId === holderId && r.awayHolder,
      );
      if (!role) return err("conflict", "The holder has changed.");
      if (targetId === null) {
        busRoles = busRoles.filter((r) => r !== role);
        busRoleProposals = busRoleProposals.filter((p) => p.roleId !== role.id);
        busAgents = busAgents.map((a) =>
          a.namespace === role.namespace && a.pendingRole === role.name
            ? { ...a, pendingRole: undefined }
            : a,
        );
      } else {
        const target = busAgents.find(
          (a) =>
            a.id === targetId &&
            a.state === "live" &&
            (a.global || a.namespace === role.namespace),
        );
        if (!target) return err("conflict", "The destination has changed.");
        busRoles = busRoles.map((r) =>
          r === role
            ? {
                ...r,
                agentId: target.id,
                holderName: target.name,
                vacant: false,
                awayHolder: undefined,
                awayMachine: undefined,
                awaySince: undefined,
              }
            : r,
        );
        busAgents = busAgents.map((a) =>
          a.id === target.id
            ? { ...a, role: role.name, roleId: role.id, pendingRole: undefined }
            : a,
        );
      }
      return noContent();
    }),
    // Set, re-point or vacate; the holder must be an open agent there (else 409 agent_not_open).
    http.put(`*${R.busRoles}`, async ({ request }) => {
      const r = await body(request, BusRolePutSchema);
      if (r.error) return r.error;
      const { namespace, name, agentId } = r.data;
      const holder =
        agentId === null
          ? null
          : busAgents.find(
              (a) =>
                a.id === agentId && (a.namespace === namespace || a.global),
            );
      if (holder === undefined)
        return err("conflict", "Agent not open", { reason: "agent_not_open" });
      const was = busRoles.find(
        (x) => x.namespace === namespace && x.name === name,
      );
      const conflict =
        agentId === null
          ? undefined
          : busRoles.find(
              (x) => x.agentId === agentId && !x.autoName && x !== was,
            );
      const role: BusRole = {
        id: was?.id ?? newId(),
        namespace,
        name,
        agentId,
        holderName: holder?.name ?? null,
        vacant: holder === null,
        lastHolderName: holder === null ? (was?.holderName ?? null) : null,
        freedAt: holder === null ? iso() : null,
        setAt: iso(),
      };
      busRoles = [
        ...busRoles
          .filter((x) => x !== was)
          .map((x) =>
            x === conflict
              ? {
                  ...x,
                  agentId: null,
                  holderName: null,
                  vacant: true,
                  lastHolderName: conflict.holderName,
                  freedAt: iso(),
                  setAt: iso(),
                }
              : x,
          ),
        role,
      ];
      return HttpResponse.json({ role });
    }),
    // #3933: cleared auto-name roles banner — list, acknowledge, restore, dismiss.
    http.get(`*${R.busRolesCleared}`, () =>
      HttpResponse.json({
        cleared: busClearedRoles.filter(
          (c) => c.restoredAt === null && c.dismissedAt === null,
        ),
        acknowledged: busClearedAcknowledged,
        live: opts.bus === true,
      }),
    ),
    http.post(`*${R.busRolesClearedAcknowledge}`, async ({ request }) => {
      const r = await body(request, BusRolesClearedAcknowledgeSchema);
      if (r.error) return r.error;
      busClearedAcknowledged = r.data.acknowledged;
      return noContent();
    }),
    http.post(`*${R.busRolesCleared}/:id`, ({ params: p }) => {
      const c = busClearedRoles.find((x) => x.id === p.id);
      if (!c || c.restoredAt !== null) return err("not_found", "Not found");
      c.restoredAt = iso();
      const holder = c.holderId
        ? busAgents.find(
            (a) =>
              a.id === c.holderId &&
              a.state === "live" &&
              (a.namespace === c.namespace || a.global),
          )
        : undefined;
      const role: BusRole = {
        id: newId(),
        namespace: c.namespace,
        name: c.name,
        agentId: holder?.id ?? null,
        holderName: holder?.name ?? null,
        vacant: !holder,
        lastHolderName: holder ? null : c.holderName,
        freedAt: holder ? null : c.clearedAt,
        setAt: iso(),
      };
      busRoles = [...busRoles, role];
      return HttpResponse.json({ role });
    }),
    http.delete(`*${R.busRolesCleared}/:id`, ({ params: p }) => {
      const c = busClearedRoles.find((x) => x.id === p.id);
      if (c) c.dismissedAt = iso();
      return noContent();
    }),
    // #3132: the handover card's answer. Yes re-points the role, No refuses; either way the card leaves.
    http.post(
      `*${R.busRoles}/proposals/:id`,
      async ({ request, params: p }) => {
        const r = await body(request, BusRoleProposalDecideSchema);
        if (r.error) return r.error;
        const prop = busRoleProposals.find((x) => x.id === p.id);
        const card = forYouMock.answerRole(String(p.id));
        if (!prop && !card) return err("not_found", "Not found");
        if (prop && prop.status !== "pending")
          return err("conflict", "Already decided", { reason: "used" });
        let role: BusRole | null = null;
        if (prop && r.data.decision === "confirm") {
          const was = busRoles.find((x) => x.id === prop.roleId);
          const holder = busAgents.find((a) => a.id === prop.agentId);
          if (was && holder) {
            role = {
              ...was,
              agentId: holder.id,
              holderName: holder.name,
              vacant: false,
              setAt: iso(),
            };
            busRoles = busRoles.map((x) => (x === was ? (role as BusRole) : x));
          }
        }
        const decided: BusRoleProposal = {
          ...(prop as BusRoleProposal),
          status: r.data.decision === "confirm" ? "applied" : "refused",
          reason: r.data.decision === "confirm" ? null : "rejected",
          decidedAt: iso(),
        };
        if (prop)
          busRoleProposals = busRoleProposals.map((x) =>
            x === prop ? decided : x,
          );
        return HttpResponse.json({ proposal: decided, role });
      },
    ),
    http.delete(`*${R.busRoles}/:id`, ({ params: p }) => {
      busRoles = busRoles.filter((x) => x.id !== p.id);
      return noContent();
    }),
    // #1567: links, ordered by a then b.
    http.get(`*${R.busLinks}`, () =>
      HttpResponse.json({ links: busLinks, live: opts.bus === true }),
    ),
    // Idempotent; equal namespaces are 400; past the caps (total, or per namespace) 409 link_limit.
    http.put(`*${R.busLinks}`, async ({ request }) => {
      const r = await body(request, BusLinkPutSchema);
      if (r.error) return r.error;
      if (r.data.a === r.data.b)
        return err("bad_request", "Invalid namespaces", {
          field: "namespaces",
        });
      const [a, b] =
        r.data.a < r.data.b ? [r.data.a, r.data.b] : [r.data.b, r.data.a];
      const had = busLinks.find((l) => l.a === a && l.b === b);
      if (had) return HttpResponse.json({ link: had });
      const per = (ns: string) =>
        busLinks.filter((l) => l.a === ns || l.b === ns).length;
      if (
        busLinks.length >= BUS_LINK_MAX ||
        per(a) >= BUS_LINKS_PER_NAMESPACE ||
        per(b) >= BUS_LINKS_PER_NAMESPACE
      )
        return err("conflict", "Too many links", { reason: "link_limit" });
      const link: BusLink = { id: newId(), a, b, createdAt: iso() };
      busLinks = [...busLinks, link].sort((x, y) =>
        x.a < y.a ? -1 : x.a > y.a ? 1 : x.b < y.b ? -1 : x.b > y.b ? 1 : 0,
      );
      return HttpResponse.json({ link });
    }),
    http.delete(`*${R.busLinks}/:id`, ({ params: p }) => {
      busLinks = busLinks.filter((x) => x.id !== p.id);
      return noContent();
    }),
    http.get("*/api/v1/artifacts", ({ request }) => {
      if (isAnon(request))
        return err("unauthorized", "Authentication required");
      const q = new URL(request.url).searchParams;
      // Hosted mocks narrow the space scopes ("space", "spaces") like the server.
      const p = ListQuerySchema.safeParse(params(q));
      if (!p.success)
        return err("bad_request", "Invalid query", p.error.issues);
      // #1499, #4198: with non-empty `q`, search the folder's whole live subtree;
      // without `q`, list the folder's direct children (folders then pages).
      if (p.data.folderId !== undefined) {
        const needle = p.data.q?.trim() ?? "";
        if (needle) {
          const inFolder = folders.subtreePages(
            p.data.folderId,
            q.get("spaceId") ?? undefined,
          );
          if (inFolder instanceof Response) return inFolder;
          const criteria = withScope(q, "all");
          const rows = artifacts
            .filter(
              (a) =>
                !h?.hidden(a.id) && inFolder.has(a.id) && matches(a, criteria),
            )
            .map((a) => toSearchHit(a, request, needle));
          return paginate(rows, q);
        }
        return folders.list(
          p.data.folderId,
          request,
          q.get("spaceId") ?? undefined,
        );
      }
      const inSpace = h?.listScope(p.data.scope, q.get("spaceId") ?? undefined);
      if (inSpace instanceof Response) return inSpace;
      const rows = artifacts
        .filter((a) => !h?.hidden(a.id))
        .filter((a) => (inSpace ? inSpace(a.space) : matches(a, q)))
        .filter((a) => !inSpace || matches(a, withScope(q, "all")))
        .map((a) => withAsks(withShareCount(a, request)));
      if (p.data.sort === "created") {
        rows.sort(
          (a, b) =>
            Date.parse(b.createdAt) - Date.parse(a.createdAt) ||
            (b.id < a.id ? -1 : b.id > a.id ? 1 : 0),
        );
      } else if (p.data.sort === "title") {
        const low = (s: string) => s.replace(/[A-Z]/g, (c) => c.toLowerCase());
        rows.sort((a, b) => {
          const al = low(a.title);
          const bl = low(b.title);
          if (al !== bl) return al < bl ? -1 : 1;
          return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
        });
      }
      return paginate(rows, q);
    }),
    http.post("*/api/v1/artifacts", async ({ request }) => {
      const r = await body(request, PublishInputSchema);
      if (r.error) return r.error;
      const refused = formatRefusal(r.data);
      if (refused) return refused;
      // A page the caller cannot see answers like a missing id (the server's
      // create mode: no oracle for ids, with or without a spaceId or folderId).
      const existing = r.data.id
        ? artifacts.find((a) => a.id === r.data.id && !h?.hidden(a.id))
        : undefined;
      const placed = h?.checkPublish(r.data, existing);
      if (placed instanceof Response) return placed;
      if (h && !existing) {
        const refused = h.refuseCappedCreate();
        if (refused) return refused;
      }
      const noPublic = h?.refusePublic(
        existing ? existing.space : placed?.space,
        r.data.visibility,
        existing?.visibility,
      );
      if (noPublic) return noPublic;
      // An id that is neither an artifact nor reserved by R.uploads: 400
      // not_reserved, as on the server (a new version is POST /versions).
      if (!existing && r.data.id && !reserved.has(r.data.id))
        return err(
          "bad_request",
          "No artifact you can publish to has this id, and it was not reserved for you. Leave id out to create a new artifact, or call create_upload without artifactId to reserve one.",
          { path: "id", reason: "not_reserved" },
        );
      if (!existing && r.data.id && r.data.title === undefined)
        return badRequest(
          "title is required when creating an artifact. Add a title and publish again.",
        );
      // REST create never upserts, as on the server: a new version is
      // POST /versions.
      if (existing)
        return err(
          "bad_request",
          "This id already has an artifact. Publish a new version with POST /versions, or leave id out to create a new artifact.",
          { path: "id", reason: "not_reserved" },
        );
      const now = iso();
      const a: ArtifactSummary = {
        id: r.data.id ?? newId(),
        title: r.data.title ?? "Untitled",
        description: r.data.description ?? null,
        format: r.data.format ?? "html",
        visibility: r.data.visibility ?? me.instance.defaultVisibility,
        owner: userRef(me.user),
        currentVersion: 0,
        createdAt: now,
        updatedAt: now,
        deletedAt: null,
        lastAgent: null,
        thumbnailUrl: null,
        thumbnailVersion: null,
        access: "owner",
        capabilities: {
          db: false,
          viewer: false,
          storage: false,
          ...r.data.capabilities,
        },
        allowAnonymousWrites: r.data.allowAnonymousWrites ?? false,
        dataWriters:
          resolveDataWriters(
            r.data,
            r.data.visibility ?? me.instance.defaultVisibility,
          ) ?? "viewers",
      };
      artifacts.unshift(a);
      reserved.delete(a.id);
      h?.placeNew(a, placed?.space ?? null);
      if (placed?.folderId) folders.file(a.id, placed.folderId);
      else if (!h && r.data.folderId) folders.file(a.id, r.data.folderId);
      versions[a.id] = [];
      return publishTo(a, r.data, true);
    }),
    http.get(
      A,
      withArt((a, { request }) => {
        const out = withShareCount(a, request);
        // The server always sends `can` to a signed-in caller; chat rides in it (#3825).
        const can =
          out.can ??
          artifactCan(a.access, {
            personal: true,
            dataWriters: a.dataWriters,
          });
        const refs =
          !isAnon(request) && me.flags["folders.enabled"]
            ? folders.folderRefsFor(a.id)
            : null;
        return HttpResponse.json({
          ...out,
          ...(refs ? { folder: refs.ref, folderBreadcrumb: refs.trail } : {}),
          ...(isAnon(request)
            ? {}
            : {
                can: {
                  ...can,
                  readComments: can.readComments ?? mayReadComments(a),
                  chat: mayChat(a, request),
                },
              }),
          chat: chatOn(a),
        });
      }),
    ),
    http.post(`${A}/copy`, async (ctx) => {
      if (isAnon(ctx.request))
        return err("unauthorized", "Authentication required");
      return withArt(async (src) => {
        const r = await body(ctx.request, CopyArtifactInputSchema);
        if (r.error) return r.error;
        if (h) {
          const refused = h.refuseCappedCreate();
          if (refused) return refused;
        }
        const canShare = src.can ? src.can.share : full(src);
        if (r.data.copyShares && !canShare)
          return err(
            "forbidden",
            "Only people who can share this page can copy its shares",
          );
        const vNum = r.data.version ?? src.currentVersion;
        const srcVer = (versions[src.id] ?? []).find((x) => x.version === vNum);
        if (!srcVer) return notFound();
        const placed = h?.checkPublish(
          { spaceId: r.data.spaceId, folderId: r.data.folderId } as z.infer<
            typeof PublishInputSchema
          >,
          undefined,
        );
        if (placed instanceof Response) return placed;
        let visibility = r.data.copyShares ? src.visibility : "private";
        if (
          visibility === "public" &&
          placed?.space &&
          placed.space.kind === "shared" &&
          !placed.space.publicLinks
        )
          visibility = "team";
        const id = newId();
        const now = iso();
        const origin = new URL(ctx.request.url).origin;
        const copy: ArtifactSummary = {
          id,
          title: r.data.title ?? defaultCopyTitle(src.title),
          description: `Copied from "${src.title}" (${origin}${viewerPath(src.id)})`,
          format: srcVer.format,
          visibility,
          owner: userRef(me.user),
          currentVersion: 1,
          createdAt: now,
          updatedAt: now,
          deletedAt: null,
          lastAgent: null,
          thumbnailUrl: null,
          thumbnailVersion: null,
          access: "owner",
          capabilities: { ...src.capabilities },
          dataWriters: src.dataWriters,
          allowAnonymousWrites: src.allowAnonymousWrites,
          comments: src.comments,
          commenters: src.commenters,
        };
        artifacts.unshift(copy);
        h?.placeNew(copy, placed?.space ?? null);
        if (h && placed?.folderId) h.folders.file(id, placed.folderId);
        versions[id] = [
          {
            ...srcVer,
            version: 1,
            message: null,
            agent: null,
            createdBy: userRef(me.user),
            createdAt: now,
            files: srcVer.files.map((x) => ({ ...x })),
          },
        ];
        for (const file of srcVer.files) {
          const content = files.get(`${src.id}/${vNum}/${file.path}`);
          if (content !== undefined) files.set(`${id}/1/${file.path}`, content);
        }
        if (r.data.copyShares) {
          const mine = me.user.email.toLowerCase();
          shares[id] = (shares[src.id] ?? [])
            .filter((s) => s.email.toLowerCase() !== mine)
            .map((s) => ({ ...s, createdAt: now }));
        }
        if (r.data.copyComments && src.comments !== false) {
          commentMock.copyThreads(src.id, id);
        }
        return HttpResponse.json(copy, { status: 201 });
      }, "read")(ctx);
    }),
    http.post(
      `${A}/chat/pictures`,
      withArt((a, ctx) => {
        if (!chatOn(a)) return err("chat_off", "Chat is off for this page");
        if (!mayChat(a, ctx.request)) return notFound();
        const pictureId = newId();
        chatPhotos.set(pictureId, { page: a.id });
        return HttpResponse.json(
          {
            pictureId,
            url: new URL(
              `/__mock-chat-upload/${a.id}/${pictureId}`,
              ctx.request.url,
            ).href,
            expiresAt: iso(),
          },
          { status: 201 },
        );
      }),
    ),
    http.put("*/__mock-chat-upload/:id/:pid", async ({ params, request }) => {
      const p = chatPhotos.get(String(params.pid));
      if (!p || p.page !== params.id) return notFound();
      p.blob = await request.blob();
      return HttpResponse.json({});
    }),
    http.get(`${A}/chat/pictures/:pid`, ({ params }) => {
      const p = chatPhotos.get(String(params.pid));
      return p?.page === params.id && p?.blob
        ? new HttpResponse(p.blob)
        : notFound();
    }),
    http.get(
      `${A}/chat`,
      withArt((a) => {
        if (!chatOn(a)) return err("chat_off", "Chat is off for this page");
        if (!mayReadComments(a)) return notFound();
        const ref = chatBindings.get(a.id);
        const role = busRoles.find((r) => `role:${r.id}` === ref);
        const target = busAgents.find(
          (agent) => agent.id === (role?.agentId ?? ref),
        );
        const messages = chatMessages.get(a.id) ?? [];
        const answering = target?.state === "live";
        // As the server does (unreadOf): the newest owner message, older than
        // UNREAD_AFTER_MS, that no agent message answers. An answer replies to
        // it, or replies to nothing in particular after it; a reply to another
        // message (a page event) or another member's message does not clear it.
        const answered = (m: ChatMessage, i: number) =>
          messages.some(
            (r, j) =>
              r.author.kind === "agent" &&
              (r.inReplyTo === m.id || (r.inReplyTo == null && j > i)),
          );
        let last: ChatMessage | undefined;
        messages.forEach((m, i) => {
          if (
            m.author.kind === "user" &&
            m.author.id === a.owner.id &&
            !answered(m, i)
          )
            last = m;
        });
        const unread =
          answering &&
          last &&
          Date.now() - Date.parse(last.createdAt) >= UNREAD_AFTER_MS
            ? { messageId: last.id, since: last.createdAt }
            : null;
        return HttpResponse.json({
          messages,
          agent: role?.name ?? target?.name ?? null,
          answering,
          unread,
        });
      }),
    ),
    http.post(
      `${A}/chat`,
      withArt(async (a, ctx) => {
        if (!chatOn(a)) return err("chat_off", "Chat is off for this page");
        if (!mayChat(a, ctx.request)) return notFound();
        const r = await body(ctx.request, ChatPostBodySchema);
        if (r.error) return r.error;
        const text = r.data.text.trim();
        if (
          r.data.pictures?.some(({ pictureId }) => {
            const reservation = chatPhotos.get(pictureId);
            return !reservation?.blob || reservation.page !== a.id;
          })
        )
          return badRequest("Choose photos uploaded to this chat.");
        const pictures = r.data.pictures?.map(({ pictureId }) => {
          const blob = chatPhotos.get(pictureId)?.blob;
          return {
            id: pictureId,
            type: CommentPictureTypeSchema.parse(blob?.type),
            bytes: blob?.size ?? 0,
            w: 1,
            h: 1,
          };
        });
        if (!text && !pictures?.length)
          return badRequest("A message needs text");
        if (new TextEncoder().encode(text).length > CHAT_MAX_BYTES)
          return err("too_large", "A message holds at most 8 KB");
        const message: ChatMessage = {
          pictures,
          id: newId(),
          text,
          author: {
            kind: "user",
            id: me.user.id,
            name: me.user.name ?? me.user.email,
          },
          createdAt: iso(),
          inReplyTo: null,
          done: false,
          suggestedByPage: r.data.text === r.data.suggested,
        };
        chatMessages.set(a.id, [...(chatMessages.get(a.id) ?? []), message]);
        return HttpResponse.json(message, { status: 201 });
      }),
    ),
    // Mock only (#3821): a stand-in for the page's agent calling post_chat, so
    // a spec can have an agent reply arrive while a person has Chat open.
    http.post(
      `${A}/chat/__mock-agent`,
      withArt(async (a, ctx) => {
        const r = await body(ctx.request, ChatPostBodySchema);
        if (r.error) return r.error;
        const message: ChatMessage = {
          id: newId(),
          text: r.data.text,
          author: { kind: "agent", id: "mock-agent", name: "manager" },
          createdAt: iso(),
          inReplyTo: null,
          done: true,
          suggestedByPage: false,
        };
        chatMessages.set(a.id, [...(chatMessages.get(a.id) ?? []), message]);
        return HttpResponse.json(message, { status: 201 });
      }),
    ),
    http.patch(A, async (ctx) => {
      return withArt(async (a) => {
        const r = await body(ctx.request, ArtifactPatchSchema);
        if (r.error) return r.error;
        if (
          (r.data.archived !== undefined || r.data.visibility !== undefined) &&
          !full(a)
        )
          return notFound();
        const noPublic = h?.refusePublic(
          a.space,
          r.data.visibility,
          a.visibility,
        );
        if (noPublic) return noPublic;
        const {
          capabilities,
          comments: setting,
          chatAgent,
          ...patchRest
        } = r.data;
        if (chatAgent !== undefined) {
          if (a.owner.id !== me.user.id || a.access !== "owner")
            return notFound();
          if (chatAgent === null) chatBindings.delete(a.id);
          else {
            if (chatAgent.startsWith("role:")) {
              const role = busRoles.find((r) => `role:${r.id}` === chatAgent);
              if (!role)
                return badRequest("Choose one of your agents or roles");
              const holder = role.agentId
                ? busAgents.find((agent) => agent.id === role.agentId)
                : undefined;
              const holderLinked =
                role.holderLinked !== undefined
                  ? role.holderLinked
                  : holder
                    ? Boolean(holder.linked)
                    : true;
              if (role.agentId && !holderLinked)
                return badRequest(
                  "This session isn't linked to Open Artifacts, so it can't answer chat. Run /mcp and choose Reconnect, or start the session linked to the bus.",
                );
            } else {
              const agent = busAgents.find((x) => x.id === chatAgent);
              if (!agent)
                return badRequest("Choose one of your agents or roles");
              if (!agent.linked)
                return badRequest(
                  "This session isn't linked to Open Artifacts, so it can't answer chat. Run /mcp and choose Reconnect, or start the session linked to the bus.",
                );
            }
            chatBindings.set(a.id, chatAgent);
          }
        }
        const rest = { ...patchRest, ...commentsSettingOf(setting) };
        // #3828: turning comments off keeps a following chat (and its history) on.
        // Only on an on-to-off change: an off-to-off update keeps following.
        if (
          rest.comments === false &&
          rest.chat === undefined &&
          a.comments !== false
        )
          rest.chat = a.chat ?? true;
        const gone =
          (rest.visibility !== undefined && rest.visibility !== a.visibility) ||
          capabilities !== undefined;
        const dataWriters = resolveDataWriters(
          rest,
          rest.visibility ?? a.visibility,
        );
        Object.assign(a, rest, { updatedAt: iso() });
        if (dataWriters) a.dataWriters = dataWriters;
        if (capabilities) Object.assign(a.capabilities, capabilities);
        if (gone) opts.events?.emitGone(a.id, "changed");
        return HttpResponse.json({ ...a, chat: chatOn(a) });
      }, "write")(ctx);
    }),
    http.delete(
      A,
      withArt((a) => {
        a.deletedAt = iso();
        opts.events?.emitGone(a.id, "deleted");
        return noContent();
      }, "owner"),
    ),
    // R.trash: what the caller may restore, newest deletedAt first.
    http.get("*/api/v1/trash", async ({ request }) => {
      if (isAnon(request))
        return err("unauthorized", "Authentication required");
      const q = new URL(request.url).searchParams;
      const p = TrashQuerySchema.safeParse(params(q));
      if (!p.success)
        return err("bad_request", "Invalid query", p.error.issues);
      const spaceId = p.data.spaceId;
      const personalId = me.user.id;
      // Hosted: managed shared spaces too; else personal only.
      const scope = h?.trashScope(spaceId);
      if (scope instanceof Response) return scope;
      if (!h && spaceId !== undefined && spaceId !== personalId)
        return err("bad_request", "Spaces are off: only your own trash", {
          path: "spaceId",
          reason: "invalid",
        });
      const cutoff = Date.now() - LIMITS.softDeleteDays * 86_400_000;
      const items = artifacts
        .filter(
          (a) => a.deletedAt !== null && Date.parse(a.deletedAt) >= cutoff,
        )
        .map((a): TrashItem | null => {
          const sp = scope ? scope(a) : null;
          const own =
            !sp &&
            a.owner.id === me.user.id &&
            (a.space === undefined || a.space.id === personalId) &&
            (spaceId === undefined || spaceId === personalId);
          if (!own && !sp) return null;
          const deletedAt = a.deletedAt as string;
          const { can: _can, ...summary } = redactArt(a, request);
          return {
            ...summary,
            access: own ? "owner" : "manager",
            deletedAt,
            purgeAt: new Date(
              Date.parse(deletedAt) + LIMITS.softDeleteDays * 86_400_000,
            ).toISOString(),
            space: sp ?? { id: personalId, name: "Personal", personal: true },
          };
        })
        .filter((x): x is TrashItem => x !== null)
        .sort(
          (x, y) =>
            y.deletedAt.localeCompare(x.deletedAt) || y.id.localeCompare(x.id),
        );
      const foldersOn = Boolean(me.flags["folders.enabled"]);
      const trashedFolders = foldersOn
        ? folders.trashedFolders(spaceId)
        : undefined;
      const folderCursor = q.get("folderCursor");
      const artifactCursor = q.get("cursor");
      const pageJson =
        foldersOn && folderCursor && !artifactCursor
          ? { items: [] as TrashItem[], nextCursor: null as string | null }
          : ((await paginate(items, q).json()) as {
              items: TrashItem[];
              nextCursor: string | null;
            });
      if (!foldersOn) return HttpResponse.json(pageJson);
      const limit = p.data.limit;
      const allFolders = trashedFolders ?? [];
      if (artifactCursor && !folderCursor) {
        return HttpResponse.json({
          ...pageJson,
          folders: [],
          nextFolderCursor: null,
        });
      }
      const startIdx = folderCursor
        ? Math.max(0, Number.parseInt(folderCursor, 10) || 0)
        : 0;
      const folderPage = allFolders.slice(startIdx, startIdx + limit);
      const nextFolderCursor =
        startIdx + limit < allFolders.length ? String(startIdx + limit) : null;
      return HttpResponse.json({
        ...pageJson,
        folders: folderPage,
        nextFolderCursor,
      });
    }),
    http.post(`${A}/undelete`, ({ params }) => {
      const a = artifacts.find((x) => x.id === params.id);
      if (!a) return notFound();
      // Hosted: a shared space's trash is its managers' by space role (R.trash's rule).
      const scope = h?.trashScope(undefined);
      const managed = typeof scope === "function" ? scope(a) : null;
      const sharedSpace = a.space !== undefined && a.space.kind === "shared";
      if (h && sharedSpace ? !managed : !full(a)) return notFound();
      // #1499: a page in a trashed folder comes back with the folder, never alone.
      if (a.deletedAt !== null) {
        const refused = folders.undeleteRefusal(a.id);
        if (refused) return refused;
      }
      a.deletedAt = null;
      (a as { deletedVia?: string }).deletedVia = undefined;
      return HttpResponse.json(a);
    }),
    http.get(
      `${A}/versions`,
      withArt((a, { request }) => {
        const raw = new URL(request.url).searchParams.get("before");
        if (raw !== null && !/^[1-9]\d*$/.test(raw))
          return badRequest("before must be a positive integer");
        const before = raw === null ? Infinity : Number(raw);
        const anon = a.visibility === "public" && isAnon(request);
        return HttpResponse.json(
          (versions[a.id] ?? [])
            .filter((v) => v.version < before)
            .sort((x, y) => y.version - x.version)
            .slice(0, VERSIONS_PAGE_SIZE)
            .map((v) =>
              anon ? { ...v, createdBy: hideEmail(v.createdBy) } : v,
            )
            // ?mock=agents (#2118): by version % 4, 0 linked agent, 1 unlinked
            // agent, 2 a person, 3 an outsider's view (masked, no face fields).
            .map((v) => {
              if (!opts.commentAgents || anon || !v.agent) return v;
              const k = v.version % 4;
              if (k === 2) return { ...v, agent: null };
              if (k === 3)
                return {
                  ...v,
                  agent: { name: "Ada's agent", version: null, masked: true },
                };
              return {
                ...v,
                agent:
                  k === 0
                    ? {
                        ...v.agent,
                        linked: true,
                        product: "Claude Code",
                        animal: { id: "fox", color: 2 },
                      }
                    : { ...v.agent, linked: false },
              };
            }),
        );
      }),
    ),
    http.post(
      `${A}/versions`,
      withArt(async (a, { request }) => {
        const r = await body(request, PublishInputSchema, { id: a.id });
        if (r.error) return r.error;
        const badFormat = formatRefusal(r.data);
        if (badFormat) return badFormat;
        const placed = h?.checkPublish(r.data, a);
        if (placed instanceof Response) return placed;
        const noPublic = h?.refusePublic(
          a.space,
          r.data.visibility,
          a.visibility,
        );
        return noPublic ?? publishTo(a, r.data);
      }, "write"),
    ),
    http.get(
      `${A}/versions/:v/files/:path+`,
      withArt((a, { params }) => {
        const v = Number(params.v);
        const path = ([] as string[]).concat(params.path ?? []).join("/");
        const info = (versions[a.id] ?? []).find((x) => x.version === v);
        const file = info?.files.find((x) => x.path === path);
        return file
          ? new HttpResponse(fileBody(a.id, v, path), {
              headers: { "content-type": file.contentType },
            })
          : notFound();
      }),
    ),
    http.get(
      `${A}/versions/:v/presenter-notes`,
      withArt((a, { params, request }) => {
        if (isAnon(request)) return notFound();
        const version = Number(params.v);
        if (
          !(versions[a.id] ?? []).some(
            (entry) => entry.version === version && entry.format === "slides",
          )
        )
          return notFound();
        return HttpResponse.json({
          notes: presenterNotes.get(`${a.id}/${version}`) ?? {},
        });
      }, "write"),
    ),
    http.post(
      `${A}/versions/:v/restore`,
      withArt((a, { params }) => {
        const src = (versions[a.id] ?? []).find(
          (x) => x.version === Number(params.v),
        );
        if (!src) return notFound();
        const bodies = new Map(
          src.files.map((x) => [x.path, fileBody(a.id, src.version, x.path)]),
        );
        return addVersion(a, {
          message: `Restored v${src.version}`,
          entry: src.entry,
          language: src.language,
          format: src.format,
          list: structuredClone(src.files),
          bodies,
          restoredFrom: src.version,
          notes: presenterNotes.get(`${a.id}/${src.version}`),
        });
      }, "write"),
    ),
    // #4400 S3: an image upload (Suggesting mode uploads first, then inserts a
    // tracked image); the mock hands back a fixed id the GET below serves.
    http.post(`${A}/doc/images`, () =>
      HttpResponse.json({
        imageId: "img_e2e_suggested",
        mime: "image/png",
        size: 68,
      }),
    ),
    // #4400: a doc's inline image bytes (the real route 404s with docs.images
    // off; the mock always serves, the dashboard hides the UI by the flag).
    http.get(`${A}/doc/images/:imageId`, () =>
      HttpResponse.text(
        '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 640 360"><defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#2a5bd7"/><stop offset="1" stop-color="#7c3aed"/></linearGradient></defs><rect width="640" height="360" fill="url(#g)"/><polyline fill="none" stroke="#fff" stroke-width="6" points="40,300 140,240 240,260 340,160 440,180 540,70 600,90"/></svg>',
        { headers: { "content-type": "image/svg+xml" } },
      ),
    ),
    // #1100 (#2496, #2140): a doc's Save version and restore. The mock
    // has no room: both add a version as the room would.
    http.post(
      `${A}/doc/versions`,
      withArt(async (a, { request }) => {
        const parsed = DocSaveVersionBodySchema.safeParse(
          await request.json().catch(() => ({})),
        );
        if (!parsed.success)
          return err(
            "bad_request",
            "Invalid version name",
            parsed.error.issues,
          );
        const list = versions[a.id] ?? [];
        const latest = list[0];
        if (!latest) return notFound();
        const n = Math.max(0, ...list.map((x) => x.version)) + 1;
        const res = addVersion(a, {
          message: parsed.data.name ?? `Version ${n}`,
          entry: latest.entry,
          language: latest.language,
          format: latest.format,
          list: structuredClone(latest.files),
          bodies: new Map(
            latest.files.map((x) => [
              x.path,
              fileBody(a.id, latest.version, x.path),
            ]),
          ),
          docSave: { kind: "named", by: userRef(me.user) },
        });
        return HttpResponse.json({ version: n }, { status: res.status });
      }, "write"),
    ),
    http.post(
      `${A}/doc/versions/:v/restore`,
      withArt((a, { params }) => {
        const src = (versions[a.id] ?? []).find(
          (x) => x.version === Number(params.v),
        );
        if (!src) return notFound();
        const n =
          Math.max(0, ...(versions[a.id] ?? []).map((x) => x.version)) + 1;
        const res = addVersion(a, {
          message: `Restored v${src.version}`,
          entry: src.entry,
          language: src.language,
          format: src.format,
          list: structuredClone(src.files),
          bodies: new Map(
            src.files.map((x) => [x.path, fileBody(a.id, src.version, x.path)]),
          ),
          restoredFrom: src.version,
          docSave: { kind: "restore", by: userRef(me.user) },
        });
        return HttpResponse.json({ version: n }, { status: res.status });
      }, "write"),
    ),
    http.put(
      `${A}/versions/:v/text`,
      withArt((a, { params }) => {
        return (versions[a.id] ?? []).some(
          (x) => x.version === Number(params.v),
        )
          ? noContent()
          : notFound();
      }, "write"),
    ),
    http.get(
      `${A}/thumbnail`,
      withArt((a) =>
        a.thumbnailUrl
          ? new HttpResponse(WEBP, {
              headers: { "content-type": "image/webp" },
            })
          : notFound(),
      ),
    ),
    http.put(
      `${A}/thumbnail`,
      withArt((a) => {
        a.thumbnailVersion = a.currentVersion;
        a.thumbnailUrl = `/api/v1/artifacts/${a.id}/thumbnail?v=${a.currentVersion}`;
        return noContent();
      }, "write"),
    ),
    http.get(
      `${A}/content-url`,
      withArt((a, { request }) =>
        HttpResponse.json({
          url: `https://content.example.com/c/${a.id}/index.html?sig=mock`,
          version:
            Number(new URL(request.url).searchParams.get("v")) ||
            a.currentVersion,
          expiresAt:
            a.visibility === "public"
              ? null
              : new Date(
                  Date.now() + LIMITS.signedUrlTtlSec * 1000,
                ).toISOString(),
        }),
      ),
    ),
    http.get(
      `${A}/shares`,
      withArt((a, { request }) => {
        if (new URL(request.url).searchParams.get("inherited") === "1")
          return folders.artifactInheritedShares(a.id, request);
        return HttpResponse.json(
          (shares[a.id] ?? []).map((s) =>
            h
              ? {
                  ...s,
                  ...(h.shareGuest(s.email) ? { guest: true } : {}),
                  ...(h.shareViewOnly(s.email) ? { viewOnly: true } : {}),
                }
              : s,
          ),
        );
      }),
    ),
    http.put(
      `${A}/shares`,
      withArt(async (a, { request }) => {
        const r = await body(request, ShareInputSchema);
        if (r.error) return r.error;
        const email = r.data.email.toLowerCase();
        if (email === a.owner.email?.toLowerCase())
          return badRequest("Cannot share with the owner");
        const list = shares[a.id] ?? [];
        shares[a.id] = list;
        const i = byId(list, (s) => s.email, email);
        const share: Share = {
          email,
          role: r.data.role ?? "editor",
          createdAt: list[i]?.createdAt ?? iso(),
        };
        if (i >= 0) list[i] = share;
        else list.push(share);
        const recipient = h?.shareRecipient(email);
        return HttpResponse.json({
          ...share,
          ...(h?.shareGuest(email) ? { guest: true } : {}),
          emailed: false,
          ...(recipient ? { recipient } : {}),
          ...(h ? { signInMethods: h.signInMethods(email, "share") } : {}),
        });
      }, "owner"),
    ),
    http.delete(
      `${A}/shares/:email`,
      withArt((a, { params }) => {
        const list = shares[a.id] ?? [];
        const i = byId(
          list,
          (s) => s.email,
          String(params.email).toLowerCase(),
        );
        if (i < 0) return notFound();
        list.splice(i, 1);
        return noContent();
      }, "owner"),
    ),
    http.post("*/api/v1/uploads", async ({ request }) => {
      const r = await body(request, UploadCreateInputSchema);
      if (r.error) return r.error;
      const uploadId = newId();
      const artifactId = r.data.artifactId ?? newId();
      // A new artifact's id is reserved for a later create, as on the server.
      if (!artifacts.some((a) => a.id === artifactId)) reserved.add(artifactId);
      return HttpResponse.json(
        {
          uploadId,
          artifactId,
          url: `${me.instance.appUrl}/api/v1/uploads/${uploadId}?sig=mock&exp=0`,
          expiresAt: new Date(
            Date.now() + LIMITS.uploadUrlTtlSec * 1000,
          ).toISOString(),
        },
        { status: 201 },
      );
    }),
    http.put("*/api/v1/uploads/:uploadId", () => noContent()),
    http.get(`*${R.searchOwners}`, ({ request }) => {
      if (isAnon(request))
        return err("unauthorized", "Authentication required");
      const parsed = OwnerCandidateQuerySchema.safeParse(
        params(new URL(request.url).searchParams),
      );
      if (!parsed.success) return badRequest("Invalid owner query");
      const needle = (parsed.data.q ?? "").replace(/^@/, "").toLowerCase();
      const selected = parsed.data.owners?.split(",");
      const visible = new Map(
        artifacts
          .filter((a) => !h?.hidden(a.id) && !a.deletedAt && !a.archived)
          .map((a) => [a.owner.id, a.owner]),
      );
      const items = [...visible.values()]
        .map((o) => ({
          id: o.id,
          name: o.name ?? "Member",
          handle: members.find((m) => m.id === o.id)?.handle ?? null,
        }))
        .filter(
          (o) =>
            (!selected || selected.includes(o.id)) &&
            (o.name.toLowerCase().includes(needle) ||
              o.handle?.startsWith(needle)),
        )
        .sort(
          (a, b) =>
            Number(b.id === me.user.id) - Number(a.id === me.user.id) ||
            a.name.localeCompare(b.name),
        )
        .slice(0, 16);
      return HttpResponse.json({ items });
    }),
    http.get("*/api/v1/search", ({ request }) => {
      if (isAnon(request))
        return err("unauthorized", "Authentication required");
      const q = new URL(request.url).searchParams;
      const needle = (q.get("q") ?? "").trim();
      const parsed = SearchQuerySchema.safeParse(params(q));
      if (!parsed.success)
        return err("bad_request", "Invalid query", parsed.error.issues);
      const filters = parsed.data;
      // #1499: the folder's whole subtree (404 for a folder the caller cannot
      // open, 400 for another space). The folder fixes the space and the
      // scope is all, as on the server: no space or scope filter then.
      const inFolder =
        filters.folderId !== undefined
          ? folders.subtreePages(filters.folderId, filters.spaceId)
          : null;
      if (inFolder instanceof Response) return inFolder;
      const inSpace =
        filters.spaceId && !inFolder
          ? h?.listScope("space", filters.spaceId)
          : null;
      if (inSpace instanceof Response) return inSpace;
      const scope = filters.scope ?? "all";
      const inScope = inFolder ? null : h?.listScope(scope, filters.spaceId);
      if (inScope instanceof Response) return inScope;
      const criteria = inScope || inFolder ? withScope(q, "all") : q;
      const hits = artifacts
        .filter(
          (a) =>
            !h?.hidden(a.id) &&
            (!inFolder || inFolder.has(a.id)) &&
            (!inSpace || inSpace(a.space)) &&
            (!inScope || inScope(a.space)) &&
            matches(a, criteria),
        )
        .map((a) => toSearchHit(a, request, needle));
      if (!needle || filters.sort === "updated")
        hits.sort(
          (a, b) =>
            b.updatedAt.localeCompare(a.updatedAt) || a.id.localeCompare(b.id),
        );
      return paginate(hits, q);
    }),
    http.get("*/api/v1/members", () => HttpResponse.json(members)),
    http.post("*/api/v1/members", async ({ request }) => {
      const r = await body(request, MemberInviteSchema);
      if (r.error) return r.error;
      const email = r.data.email.toLowerCase();
      if (members.some((m) => m.email === email))
        return err("conflict", "Already a member");
      const m: Member = {
        id: newId(),
        email,
        name: r.data.name ?? null,
        role: r.data.role,
        lastSeenAt: null,
      };
      members.push(m);
      return HttpResponse.json(
        {
          ...m,
          emailed: false,
          ...(h ? { signInMethods: h.signInMethods(email, "invite") } : {}),
        },
        { status: 201 },
      );
    }),
    http.patch("*/api/v1/members/:id", async ({ request, params }) => {
      const m = members.find((x) => x.id === params.id);
      if (!m) return notFound();
      const r = await body(request, MemberPatchSchema);
      if (r.error) return r.error;
      if (
        (m.role === "owner" || r.data.role === "owner") &&
        tokenRequest(request)
      )
        return notFound();
      if (r.data.role === "owner") {
        if (me.user.role !== "owner" || me.auth?.cap != null)
          return err("owner_only", "Only an owner can grant ownership");
        if ((m.status ?? "active") !== "active" || m.role === "guest")
          return err("conflict", "Only an active member can become an owner");
      }
      if (
        m.role === "owner" &&
        (me.user.role !== "owner" ||
          m.billingContact ||
          me.user.id === m.id ||
          !members.some((other) => other.id !== m.id && other.role === "owner"))
      )
        return badRequest("This owner cannot be demoted");
      m.role = r.data.role;
      return HttpResponse.json(m);
    }),
    http.delete("*/api/v1/members/:id", ({ params, request }) => {
      const i = byId(members, (m) => m.id, params.id);
      if (i < 0 || (me.user.id === params.id && tokenRequest(request)))
        return notFound();
      if (members[i]?.billingContact && me.user.id === params.id)
        return err("conflict", "You hold billing, so you can't leave yet.");
      if (
        members[i]?.role === "owner" &&
        (me.user.id !== params.id ||
          members[i]?.billingContact ||
          !members.some(
            (other) => other.id !== params.id && other.role === "owner",
          ))
      )
        return badRequest("The owner cannot be removed");
      members.splice(i, 1);
      return noContent();
    }),
    http.get("*/api/v1/tokens", () => HttpResponse.json(tokens)),
    http.post("*/api/v1/tokens", async ({ request }) => {
      const r = await body(request, TokenCreateInputSchema);
      if (r.error) return r.error;
      const t = {
        id: newId(),
        label: r.data.label,
        createdAt: iso(),
        lastUsedAt: null,
        versionsPublished: 0,
        scope: r.data.scope ?? "full",
        ...(r.data.streamName ? { streamName: r.data.streamName } : {}),
      };
      tokens.push(t);
      return HttpResponse.json({ ...t, token: newPat() }, { status: 201 });
    }),
    // #3998: no streams until a test or ?mock=streams adds some.
    http.get("*/api/v1/streams", () => HttpResponse.json([])),
    http.patch("*/api/v1/tokens/:id", async ({ request, params }) => {
      const t = tokens.find((x) => x.id === params.id);
      if (!t) return notFound();
      const r = await body(request, TokenPatchSchema);
      if (r.error) return r.error;
      if (r.data.label !== undefined) t.label = r.data.label;
      if (r.data.githubReads !== undefined) {
        if (r.data.githubReads) t.githubReads = true;
        else delete t.githubReads;
      }
      return HttpResponse.json(t);
    }),
    http.delete("*/api/v1/tokens/:id", ({ params }) => {
      const i = byId(tokens, (t) => t.id, params.id);
      if (i < 0) return notFound();
      tokens.splice(i, 1);
      return noContent();
    }),
    http.get("*/api/v1/oauth-clients", () => HttpResponse.json(clients)),
    http.patch(
      "*/api/v1/oauth-clients/:grantId",
      async ({ request, params }) => {
        const c = clients.find((x) => x.grantId === params.grantId);
        if (!c) return notFound();
        const r = await body(request, OAuthClientPatchSchema);
        if (r.error) return r.error;
        if (r.data.label !== undefined) {
          if (r.data.label === null) delete c.label;
          else c.label = r.data.label;
        }
        if (r.data.githubReads !== undefined) {
          if (r.data.githubReads) c.githubReads = true;
          else delete c.githubReads;
        }
        return HttpResponse.json(c);
      },
    ),
    http.delete("*/api/v1/oauth-clients/:grantId", ({ params }) => {
      const i = byId(clients, (c) => c.grantId, params.grantId);
      if (i < 0) return notFound();
      clients.splice(i, 1);
      return noContent();
    }),
    // #4308: Settings > Experimental. 404 while labs.early_access is off,
    // 403 admins_only for members and guests, as on the server.
    http.get(
      "*/api/v1/settings/early-access",
      () => earlyAccessGate() ?? HttpResponse.json(earlyAccessView()),
    ),
    http.patch("*/api/v1/settings/early-access", async ({ request }) => {
      const refused = earlyAccessGate();
      if (refused) return refused;
      const r = await body(request, EarlyAccessPatchSchema);
      if (r.error) return r.error;
      const nextLimit = r.data.memoryAlwaysOnLimit;
      if (nextLimit !== undefined) {
        if (!memoryAlwaysOnView())
          return badRequest("Shared memory is not enabled on this workspace");
        const { min } = MEMORY_ALWAYS_ON_LIMIT_BOUNDS;
        if (
          nextLimit !== null &&
          (nextLimit < min || nextLimit > memLimit.ceiling)
        )
          return badRequest(
            `Enter a whole number between ${min.toLocaleString("en-US")} and ${memLimit.ceiling.toLocaleString("en-US")} characters.`,
          );
        if (opts.memoryAlwaysOn?.holdPatch) await new Promise(() => {});
        if (opts.memoryAlwaysOn?.failPatch)
          return err("internal", "Internal error");
        memLimit.override =
          nextLimit === null || nextLimit === memLimit.ceiling
            ? null
            : nextLimit;
      }
      const changes = Object.entries(r.data.flags ?? {});
      for (const [key] of changes)
        if (!isRuntimeFlagKey(key) || !betaCatalogEntry(key))
          return badRequest(`${key} is not an Early Access feature`);
      const enabled = new Set(labs.enabled);
      const disabled = new Set(labs.disabled);
      for (const [key, on] of changes) {
        const k = key as RuntimeFlagKey;
        for (const x of on ? withParents(k) : withDependents(k)) {
          if (!betaCatalogEntry(x)) continue;
          (on ? enabled : disabled).add(x);
          (on ? disabled : enabled).delete(x);
        }
      }
      labs = {
        autoEnroll: r.data.autoEnroll ?? labs.autoEnroll,
        enabled: [...enabled],
        disabled: [...disabled],
      };
      syncLabsFlags();
      return HttpResponse.json(earlyAccessView());
    }),
    http.get("*/api/v1/settings", () => HttpResponse.json(settings())),
    http.patch("*/api/v1/settings", async ({ request }) => {
      const r = await body(request, SettingsPatchSchema);
      if (r.error) return r.error;
      const { outsideSharing: next, ...rest } = r.data;
      if (next !== undefined) {
        if (me.user.role !== "owner" || me.auth?.cap != null)
          return err("owner_only", "Only the owner can change this");
        outsideSharing = next;
      }
      Object.assign(me.instance, rest);
      return HttpResponse.json(settings());
    }),
    http.get("*/api/v1/onboarding", () =>
      me.user.role !== "guest"
        ? HttpResponse.json({
            ...onboarding,
            // As the server answers: the caller's oldest artifact that is not
            // the Welcome. With `welcome` set the option decides.
            firstArtifact: opts.welcome
              ? onboarding.firstArtifact
              : (() => {
                  const x = artifacts
                    .filter(
                      (a) =>
                        a.owner.id === me.user.id &&
                        a.deletedAt === null &&
                        a.id !== onboarding.welcomeId,
                    )
                    .sort((p, q) => p.createdAt.localeCompare(q.createdAt))[0];
                  return x ? { id: x.id, title: x.title } : null;
                })(),
          })
        : err("members_only", "The checklist is for members"),
    ),
    http.put("*/api/v1/onboarding", async ({ request }) => {
      if (me.user.role === "guest")
        return err("members_only", "The checklist is for members");
      const r = await body(request, OnboardingPatchSchema);
      if (r.error) return r.error;
      Object.assign(onboarding, r.data);
      return HttpResponse.json(onboarding);
    }),
    http.get("*/api/v1/usage", () =>
      HttpResponse.json({
        available: true,
        plan,
        date: iso().slice(0, 10),
        metrics: [
          { key: "requests", used: 1200, limit: usageLimit(plan, "requests") },
          { key: "d1_reads", used: 3400, limit: usageLimit(plan, "d1_reads") },
          { key: "d1_writes", used: 120, limit: usageLimit(plan, "d1_writes") },
          {
            key: "do_requests",
            used: 80,
            limit: usageLimit(plan, "do_requests"),
          },
        ],
      }),
    ),
    http.get(
      `${A}/data-subscribe`,
      withArt(
        () =>
          new HttpResponse("WebSocket upgrade is not available in mocks", {
            status: 426,
          }),
      ),
    ),
    http.post(
      `${A}/data/:col/query`,
      withArt(async (a, { request, params }) => {
        const bad = names(params.col);
        if (bad) return bad;
        const r = await body(request, DataQuerySchema);
        if (r.error) return r.error;
        const { where, orderBy, order, limit, cursor } = r.data;
        let list = [...docs(a.id, params.col as string).values()].filter((d) =>
          Object.entries(where ?? {}).every(
            ([k, v]) => (d.data as Record<string, unknown> | null)?.[k] === v,
          ),
        );
        if (orderBy) {
          const get = (d: DataDoc) =>
            (d.data as Record<string, string | number> | null)?.[orderBy] ?? "";
          list = list.sort((x, y) =>
            get(x) > get(y) ? 1 : get(x) < get(y) ? -1 : 0,
          );
          if (order === "desc") list.reverse();
        }
        const q = new URLSearchParams({ limit: String(limit) });
        if (cursor) q.set("cursor", cursor);
        return paginate(list, q, 100);
      }),
    ),
    http.get(
      `${A}/data/:col`,
      withArt((a, { request, params }) => {
        const bad = names(params.col);
        if (bad) return bad;
        return paginate(
          [...docs(a.id, params.col as string).values()],
          new URL(request.url).searchParams,
          100,
        );
      }),
    ),
    http.get(
      `${A}/data-count/:col`,
      withArt((a, { params }) => {
        const bad = names(params.col);
        if (bad) return bad;
        return HttpResponse.json({
          count: docs(a.id, params.col as string).size,
        });
      }),
    ),
    http.get(
      `${A}/data/:col/:doc`,
      withArt((a, { params }) => {
        const bad = names(params.col, params.doc);
        if (bad) return bad;
        const d = docs(a.id, params.col as string).get(params.doc as string);
        return d ? HttpResponse.json(d) : notFound();
      }),
    ),
    http.put(
      `${A}/data/:col/:doc`,
      withArt(async (a, { request, params }) => {
        const bad = names(params.col, params.doc);
        if (bad) return bad;
        const r = await body(request, DataSetBodySchema);
        if (r.error) return r.error;
        const d: DataDoc = {
          id: params.doc as string,
          data: r.data,
          updatedAt: iso(),
          updatedBy: writer(request),
        };
        docs(a.id, params.col as string).set(d.id, d);
        return HttpResponse.json(d);
      }),
    ),
    http.patch(
      `${A}/data/:col/:doc`,
      withArt(async (a, { request, params }) => {
        const bad = names(params.col, params.doc);
        if (bad) return bad;
        const r = await body(request, DataPatchBodySchema);
        if (r.error) return r.error;
        const col = docs(a.id, params.col as string);
        const d: DataDoc = col.get(params.doc as string) ?? {
          id: params.doc as string,
          data: {},
          updatedAt: iso(),
          updatedBy: writer(request),
        };
        d.data = { ...(d.data as object), ...r.data };
        d.updatedAt = iso();
        d.updatedBy = writer(request);
        col.set(d.id, d);
        return HttpResponse.json(d);
      }),
    ),
    http.delete(
      `${A}/data/:col/:doc`,
      withArt((a, { params }) => {
        const bad = names(params.col, params.doc);
        if (bad) return bad;
        docs(a.id, params.col as string).delete(params.doc as string);
        return noContent();
      }),
    ),
    http.get(
      `${A}/storage`,
      withArt((a, { request }) =>
        paginate(
          [...store(a.id).values()].map((e) => ({
            key: e.key,
            updatedAt: e.updatedAt,
          })),
          new URL(request.url).searchParams,
          100,
        ),
      ),
    ),
    http.get(
      `${A}/storage/:key`,
      withArt((a, { params }) => {
        const bad = names(params.key);
        if (bad) return bad;
        const e = store(a.id).get(params.key as string);
        return e ? HttpResponse.json(e) : notFound();
      }),
    ),
    http.put(
      `${A}/storage/:key`,
      withArt(async (a, { request, params }) => {
        const bad = names(params.key);
        if (bad) return bad;
        const r = await body(request, StorageSetBodySchema);
        if (r.error) return r.error;
        const entry: StorageEntry = {
          key: params.key as string,
          value: r.data.value,
          updatedAt: iso(),
        };
        store(a.id).set(entry.key, entry);
        return HttpResponse.json(entry);
      }),
    ),
    http.delete(
      `${A}/storage/:key`,
      withArt((a, { params }) => {
        const bad = names(params.key);
        if (bad) return bad;
        store(a.id).delete(params.key as string);
        return noContent();
      }),
    ),
    http.get("*/api/v1/audit", ({ request }) => {
      if (isAnon(request)) return err("unauthorized", "Unauthorized");
      if (me.user.role !== "owner" && me.user.role !== "admin")
        return notFound();
      return HttpResponse.json({
        items: [],
        nextCursor: null,
        total: 0,
        totalCapped: false,
      });
    }),
    http.get("*/api/v1/audit/export", ({ request }) => {
      if (isAnon(request)) return err("unauthorized", "Unauthorized");
      if (me.user.role !== "owner" && me.user.role !== "admin")
        return notFound();
      const format = new URL(request.url).searchParams.get("format");
      if (format === "csv")
        return new HttpResponse(formatAuditCsvHeader(), {
          headers: {
            "content-type": "text/csv; charset=utf-8",
            "content-disposition": 'attachment; filename="audit-log.csv"',
          },
        });
      return new HttpResponse("", {
        headers: { "content-type": "application/x-ndjson; charset=utf-8" },
      });
    }),
    http.post("*/auth/logout", () => noContent()),
  ];
}
