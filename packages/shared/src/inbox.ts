import { z } from "zod";
import { AllowBodySchema } from "./agent-asks.js";
import { AskSlotKeySchema } from "./ask-slots.js";
import {
  type RoleTransferCounts,
  RoleTransferCountsSchema,
} from "./bus-notices.js";
import {
  AnswerBodySchema,
  ASK_QUESTION_MAX,
  CommentAskSchema,
  CommentAuthorSchema,
} from "./comments.js";
import { DesignElementKindSchema, DesignLabelSchema } from "./design.js";
import {
  DataNameSchema,
  DataPatchBodySchema,
  IdSchema,
  ShareRoleSchema,
  SignaturePartyInputSchema,
  TokenLabelSchema,
  VisibilitySchema,
} from "./schemas.js";

/** A same-origin path: starts with one "/", never "//" or a scheme. */
const SameOriginPath = z
  .string()
  .max(2048)
  .refine(
    (h) => {
      if (!h.startsWith("/") || h.startsWith("//") || h.includes("\\"))
        return false;
      // Control characters, space and DEL are refused: URL parsers strip tabs and newlines.
      for (let i = 0; i < h.length; i++) {
        const c = h.charCodeAt(i);
        if (c <= 0x20 || c === 0x7f) return false;
      }
      try {
        return new URL(h, "https://x.invalid").origin === "https://x.invalid";
      } catch {
        return false;
      }
    },
    {
      message: "href must be a same-origin path",
    },
  );

const Iso = z.string().datetime({ offset: true });
const Base64Url = z.string().regex(/^[A-Za-z0-9_-]+$/);
const Hhmm = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/);

/**
 * #3132: a pending role proposal as a card. `holder` is where the role's
 * current holder (priorHolderName) is: live now, or away since a time; null
 * when the role has no holder, or the hub can't say.
 */
export const RoleCardSchema = z.object({
  proposalId: z.string(),
  action: z.enum(["set", "repoint", "clear"]),
  /** The role's name and namespace. */
  name: z.string(),
  namespace: z.string(),
  /** The agent that would hold it (null for a clear). */
  agentName: z.string().nullable(),
  priorHolderName: z.string().nullable(),
  targetMachine: z.string().optional(),
  priorMachine: z.string().optional(),
  holder: z
    .object({ state: z.enum(["live", "away"]), since: Iso.nullable() })
    .nullable(),
  /** #3314: what moves with the role on handover (open asks, mentions, followed pages). */
  transfer: RoleTransferCountsSchema.optional(),
  expiresAt: Iso,
});
export type RoleCard = z.infer<typeof RoleCardSchema>;

export const roleCardPath = (proposalId: string): string =>
  `/agents/roles?proposal=${encodeURIComponent(proposalId)}`;

/** #3314: plain-English summary of what moves to the successor on handover. */
export function roleTransferText(t: RoleTransferCounts): string {
  const plural = (n: number, one: string, many: string) =>
    `${n} ${n === 1 ? one : many}`;
  return `Moves with the role: ${plural(t.asks, "open ask", "open asks")} \u00b7 ${plural(t.mentions, "mention", "mentions")} \u00b7 ${plural(t.pages, "followed page", "followed pages")}`;
}

const roleMinutes = (since: string, now: number) => {
  const t = Date.parse(since);
  const min = Number.isNaN(t) ? 0 : Math.max(1, Math.floor((now - t) / 60_000));
  if (min < 60) return `${min} min`;
  const h = Math.floor(min / 60);
  return h < 24 ? `${h} h` : `${Math.floor(h / 24)} d`;
};

/**
 * The sentence on a handover card, in plain words: "OA Platform W wants to
 * take over OA Platform from OA Platform L (away 40 min)." Shared by the
 * server's item text and the dashboard, which passes a live `now`.
 */
export function roleCardText(c: RoleCard, now = Date.now()): string {
  if (c.action === "clear")
    return `An agent asks to remove the role ${c.name}.`;
  const who = c.agentName ?? "An agent";
  if (c.action === "set") {
    if (c.priorHolderName) {
      const prior = c.priorMachine
        ? `offline session ${c.priorHolderName} on ${c.priorMachine}`
        : `offline session ${c.priorHolderName}`;
      return `${who} asks to take over ${c.name} from ${prior}.`;
    }
    return `${who} asks for the role ${c.name}.`;
  }
  const state =
    c.holder === null
      ? ""
      : c.holder.state === "live"
        ? " (live)"
        : c.holder.since
          ? ` (away ${roleMinutes(c.holder.since, now)})`
          : " (away)";
  const target = c.targetMachine
    ? `A new session on the ${c.targetMachine}`
    : "A new session";
  const prior = c.priorMachine
    ? `the ${c.priorMachine} session`
    : "the previous session";
  return `${target} wants to take over ${c.name} from ${prior}${state}.`;
}

/**
 * The kinds the For you list shows (#2512, #3024 step 5). An item of any other
 * kind is not shown, so it is not counted either: the bell's red dot is what
 * the list can hold. The server filters both by this list.
 */
export const SHOWN_INBOX_KINDS = [
  "ask",
  "mention",
  "reply",
  "comment",
  "share",
  "decision",
  "machine_update",
  "away",
  // #2577: someone asked one of your agents; held for you.
  "request",
  // #3132: an agent asks to take over a role; the handover card.
  "role",
] as const;
export type ShownInboxKind = (typeof SHOWN_INBOX_KINDS)[number];
/** Whether the For you list shows an item of this kind (and so counts it). */
export const isShownInboxKind = (kind: string): boolean =>
  (SHOWN_INBOX_KINDS as readonly string[]).includes(kind);

/** #4730. System cards have the page Ask contract, without invented page,
 * thread or comment coordinates. The server alone creates and binds them. */
export const MemoryReviewStateSchema = z.enum([
  "proposal",
  "expired",
  "cancelled",
  "applying",
  "completed",
  "changed",
  "unknown",
  "failed",
]);
export const AskChangeSchema = z.strictObject({
  threadId: IdSchema,
  commentId: IdSchema,
  question: z.string().min(1).max(ASK_QUESTION_MAX),
  operation: z.discriminatedUnion("name", [
    z.strictObject({ name: z.literal("withdraw_ask") }),
    z.strictObject({
      name: z.literal("remove_ask_slot"),
      key: AskSlotKeySchema,
    }),
  ]),
});
export const RecordRemovalSchema = z.strictObject({
  collection: DataNameSchema,
  docId: DataNameSchema,
  updatedAt: z.iso.datetime({ precision: 3 }),
  // Check raw keys first. z.record alone drops a JSON "__proto__" key.
  data: DataPatchBodySchema.pipe(
    z.record(
      z.string().regex(/^[A-Za-z_][A-Za-z0-9_]{0,63}$/),
      z.union([z.string().max(1024), z.number(), z.boolean()]),
    ),
  ).refine((x) => Object.keys(x).length > 0 && Object.keys(x).length <= 8),
});
export const UndoLabelSchema = z.strictObject({
  boardId: z.uuid(),
  boardName: DesignLabelSchema,
  layerId: z.uuid(),
  kind: DesignElementKindSchema,
  before: DesignLabelSchema,
  after: DesignLabelSchema,
});
const attachmentPage = z.strictObject({
  id: IdSchema,
  title: z.string(),
  version: z.int().positive(),
});
const attachmentLink = z
  .strictObject({ label: z.string().nullable() })
  .nullable();
export const SystemAskSchema = z.object({
  id: z.string().regex(/^[A-Za-z0-9_-]{1,128}$/),
  artifactId: z.null(),
  kind: z.enum([
    "stream_key_mint",
    "bus_role_handover",
    "bus_reach_link",
    "held_agent_request",
    "instance_config_change",
    "assistant_memory_forget",
    "assistant_version_restore",
    "assistant_design_undo",
    "assistant_record_delete",
    "assistant_ask_change",
    "assistant_signature",
    "assistant_access",
    "assistant_trash",
    "assistant_attachment",
  ]),
  createdAt: Iso,
  accessReview: z
    .strictObject({
      page: attachmentPage,
      workspace: z.string(),
      state: MemoryReviewStateSchema,
      change: z.discriminatedUnion("kind", [
        z.strictObject({
          kind: z.literal("visibility"),
          before: VisibilitySchema,
          after: VisibilitySchema,
        }),
        z.strictObject({
          kind: z.literal("member"),
          email: z.string(),
          before: ShareRoleSchema.nullable(),
          after: ShareRoleSchema.nullable(),
        }),
      ]),
    })
    .optional(),
  trashReview: z
    .strictObject({
      operation: z.enum([
        "delete_artifact",
        "undelete_artifact",
        "trash_folder",
        "restore_folder",
      ]),
      id: IdSchema,
      title: z.string(),
      version: z.int().positive().nullable(),
      workspace: z.string(),
      purgeAt: Iso.nullable(),
      retentionDays: z.int().positive(),
      state: MemoryReviewStateSchema,
    })
    .optional(),
  signatureReview: z
    .strictObject({
      page: attachmentPage,
      requestId: IdSchema.nullable(),
      title: z.string().nullable(),
      message: z.string().nullable(),
      parties: z
        .array(
          SignaturePartyInputSchema.strict().extend({
            org: z.string().nullable(),
          }),
        )
        .min(1)
        .max(25),
      workspace: z.string(),
      state: MemoryReviewStateSchema,
    })
    .optional(),
  attachmentReview: z
    .strictObject({
      parent: attachmentPage,
      child: attachmentPage,
      before: attachmentLink,
      after: attachmentLink,
      workspace: z.string(),
      state: MemoryReviewStateSchema,
    })
    .optional(),
  askReview: AskChangeSchema.extend({
    pageId: IdSchema,
    title: z.string(),
    workspace: z.string(),
    currentVersion: z.int().positive(),
    state: MemoryReviewStateSchema,
  }).optional(),
  recordReview: RecordRemovalSchema.extend({
    pageId: z.string(),
    title: z.string(),
    workspace: z.string(),
    currentVersion: z.int().positive(),
    state: MemoryReviewStateSchema,
  }).optional(),
  undoReview: z
    .strictObject({
      pageId: z.string(),
      title: z.string(),
      workspace: z.string(),
      currentVersion: z.int().positive(),
      changeVersion: z.int().min(2),
      fields: z.array(UndoLabelSchema).min(1).max(8),
      state: MemoryReviewStateSchema,
      resultVersion: z.int().positive().optional(),
    })
    .optional(),
  restoreReview: z
    .strictObject({
      pageId: z.string(),
      title: z.string(),
      workspace: z.string(),
      currentVersion: z.int().positive(),
      sourceVersion: z.int().positive(),
      sourceAt: Iso,
      state: MemoryReviewStateSchema,
      resultVersion: z.int().positive().optional(),
    })
    .optional(),
  memoryReview: z
    .strictObject({
      noteId: z.string(),
      version: z.int().positive(),
      title: z.string(),
      scope: z.string(),
      state: MemoryReviewStateSchema,
    })
    .optional(),
  diff: z
    .object({
      section: z.string(),
      operation: z.string(),
      targetId: z.string().nullable(),
      targetLabel: z.string().optional(),
      subject: z.string().optional(),
      before: z.record(z.string(), z.unknown()),
      after: z.record(z.string(), z.unknown()),
      reason: z.string(),
    })
    .optional(),
  ask: CommentAskSchema.safeExtend({
    irreversible: z.literal(true),
    decider: CommentAuthorSchema,
    expiresAt: Iso,
  }),
});
export type SystemAsk = z.infer<typeof SystemAskSchema>;

/** The effect and its target are always server-owned. The selected words
 * for held requests and stream key label are the only extra input. */
export const SystemAskAnswerBodySchema = z.strictObject({
  optionId: AnswerBodySchema.shape.optionId.unwrap(),
  allow: AllowBodySchema.optional(),
  label: TokenLabelSchema.optional(),
  /** WebAuthn assertion (PublicKeyCredential.toJSON()), required when confirm === "passkey". */
  assertion: AnswerBodySchema.shape.assertion,
});
export type SystemAskAnswerBody = z.infer<typeof SystemAskAnswerBodySchema>;

export const InboxItemSchema = z
  .object({
    id: z.string(),
    level: z.enum(["needs_you", "update"]),
    kind: z.enum([
      "ask",
      "mention",
      "reply",
      "comment",
      "share",
      "decision",
      "away",
      "machine_update",
      // #2577: someone asked one of your agents and it is held for you.
      "request",
      // #3132: an agent asks to take over a role (the handover card).
      "role",
    ]),
    urgency: z.enum(["waiting", "approval", "plain"]).optional(),
    waitingSince: Iso.optional(),
    /** Optional on existing role and held-request rows during the transition. */
    systemAsk: SystemAskSchema.optional(),
    /** Historical, recipient-only. Absent on previews and non-interactive reads. */
    assistantLimit: z
      .strictObject({
        recipientId: IdSchema,
        source: z.literal("answer"),
        reason: z
          .enum(["workspace", "reserved", "partial", "empty", "prepaid"])
          .optional(),
      })
      .optional(),
    /** A standalone Ask, role, away summary or machine update has no page. */
    artifact: z.object({ id: z.string(), title: z.string() }).nullable(),
    actor: CommentAuthorSchema.nullable(),
    /** Machine that failed its self-check, when this is a machine_update. */
    machineLabel: z.string().optional(),
    /** The agent's bus identity id, used by Mute agent. */
    agentKey: z.string().optional(),
    proposal: z
      .object({
        id: z.string(),
        kind: z.enum(["role", "link"]),
        agentName: z.string(),
      })
      .optional(),
    /** Kind "role" (#3132): what the handover card shows; `id` is `role:<proposalId>`. */
    role: RoleCardSchema.optional(),
    away: z
      .object({
        since: Iso,
        count: z.number().int().min(0),
        pages: z.number().int().min(0),
      })
      .optional(),
    text: z.string(),
    /**
     * A mention, reply or comment: the comment's plain text, at most 120
     * characters (code points). In-app; a push never carries this field. One
     * later exception (#2781, #2798): a person's @-mention of the member is
     * in Updates and still pushes. With opt-in lock-screen detail on,
     * that push shows these words (by default it says only that someone
     * mentioned you; a bundle shows counts only).
     */
    excerpt: z
      .string()
      // Characters as the server counts them (code points), so an emoji never pushes a quote over.
      .refine((s) => [...s].length <= 120, "At most 120 characters")
      .optional(),
    href: SameOriginPath,
    createdAt: Iso,
    readAt: Iso.nullable(),
    /** Stored Updates are active until Done, independently of opening them. */
    doneAt: Iso.nullable().optional(),
    later: z.object({ until: Iso, used: z.literal(true) }).optional(),
    backFromLater: z.literal(true).optional(),
  })
  .superRefine((item, ctx) => {
    if (
      item.artifact === null &&
      !(
        item.kind === "ask" &&
        item.systemAsk &&
        item.id === `system:${item.systemAsk.id}`
      ) &&
      item.kind !== "role" &&
      item.kind !== "away" &&
      item.kind !== "machine_update"
    )
      ctx.addIssue({
        code: "custom",
        path: ["artifact"],
        message: "artifact is required for this kind",
      });
  });
export type InboxItem = z.infer<typeof InboxItemSchema>;

export const InboxSchema = z.object({
  needsYou: z.array(InboxItemSchema).max(200),
  later: z.array(InboxItemSchema),
  updates: z.array(InboxItemSchema),
  cursor: z.string().nullable(),
  counts: z.object({
    needsYou: z.number().int().min(0),
    unreadUpdates: z.number().int().min(0),
  }),
});
export type Inbox = z.infer<typeof InboxSchema>;

/** #4270: the most items one desktop feed answer holds. */
export const DESKTOP_FEED_MAX = 400;
/** #4270: the longest `since` cursor the desktop feed takes. */
export const DESKTOP_FEED_CURSOR_MAX = 8192;

/**
 * #4270: one item of the desktop app's feed (GET R.desktopFeed), read with the
 * app's own token. It follows the For you inbox's rules and adds none:
 * - `ask`: an open Ask card addressed to the caller. `actor` is who asked (an
 *   agent, or a person) and `text` is the question.
 * - `reply`: an agent replied in a thread the caller typed in, still unread.
 *   `text` is the reply's words, at most 120 characters.
 * - `mention`: an agent @-mentioned the caller, in a new thread or a reply,
 *   still unread. `text` is the comment's words, at most 120 characters. This
 *   is how the caller's own agent reaches them: its plain reply makes no item.
 * `id` is the inbox item's id (an ask's is `ask:<comment id>`), so an item
 * keeps one id for as long as it is in the feed.
 */
export const DesktopFeedItemSchema = z.object({
  id: z.string(),
  kind: z.enum(["ask", "reply", "mention"]),
  artifact: z.object({ id: z.string(), title: z.string() }),
  actor: CommentAuthorSchema,
  text: z.string(),
  href: SameOriginPath,
  createdAt: Iso,
});
export type DesktopFeedItem = z.infer<typeof DesktopFeedItemSchema>;

/**
 * #4270: the desktop feed. Without `since`, `items` is what waits now: every
 * open ask (not put off) and the newest unread agent replies and mentions.
 * With `since` (the `cursor` of the answer before), only items not sent
 * before. Oldest first. `counts.asks` is always every open ask that waits.
 */
export const DesktopFeedSchema = z.object({
  /** Effective at poll time. Muted items still populate the tray and advance the cursor. */
  notifications: z
    .object({
      interrupt: z.enum(["mentions", "everything", "none"]),
      lockScreenDetail: z.boolean(),
    })
    .optional(),
  items: z.array(DesktopFeedItemSchema).max(DESKTOP_FEED_MAX),
  /** Opaque: pass it back as `since`. */
  cursor: z.string().max(DESKTOP_FEED_CURSOR_MAX),
  counts: z.object({
    asks: z.number().int().min(0),
    /** Gold badge, including held requests and role approvals. Absent on older servers. */
    needsYou: z.number().int().min(0).optional(),
  }),
});
export type DesktopFeed = z.infer<typeof DesktopFeedSchema>;

export const DesktopFeedQuerySchema = z.object({
  since: z.string().min(1).max(DESKTOP_FEED_CURSOR_MAX).optional(),
});
export type DesktopFeedQuery = z.infer<typeof DesktopFeedQuerySchema>;

/** Matches COMMENTS_MAX_THREADS so viewing a busy page never truncates threads. */
export const INBOX_READ_MAX_THREADS = 500;

/** Per-thread rendered boundary for viewer read receipts. */
export const InboxReadThreadSeenSchema = z.object({
  threadId: z.string().min(1).max(64),
  /** Watermark of the latest rendered comment/decision timestamp in this thread. */
  seenThrough: Iso.optional(),
  /**
   * Server-assigned comment IDs rendered at `seenThrough`. At the exact boundary
   * millisecond, only items whose `comment_id` is in this set are marked read,
   * so unseen same-millisecond replies are never swallowed.
   */
  seenCommentIds: z.array(z.string().min(1).max(64)).min(1).max(100).optional(),
});
export type InboxReadThreadSeen = z.infer<typeof InboxReadThreadSeenSchema>;

export const InboxReadBodySchema = z.union([
  z.object({
    ids: z.array(z.string()).max(200),
  }),
  z
    .object({
      /** No threads means page-open shares only. Threads clear conversation notices only. */
      artifactId: z.string().min(1).max(64),
      threadId: z.string().min(1).max(64).optional(),
      threadIds: z
        .array(z.string().min(1).max(64))
        .min(1)
        .max(INBOX_READ_MAX_THREADS)
        .optional(),
      /**
       * Optional per-thread rendered boundaries (`seenThrough` + `seenCommentIds`
       * at that timestamp) so unseen same-millisecond replies are never swallowed.
       */
      threads: z
        .array(InboxReadThreadSeenSchema)
        .min(1)
        .max(INBOX_READ_MAX_THREADS)
        .optional(),
      /**
       * Watermark of the latest rendered comment/decision timestamp.
       * Prevents marking a brand-new reply arriving between render and POST as read.
       */
      seenThrough: Iso.optional(),
      /**
       * Rendered comment IDs at `seenThrough` for single-thread (`threadId`)
       * receipts; overridden per thread when `threads` is provided.
       */
      seenCommentIds: z
        .array(z.string().min(1).max(64))
        .min(1)
        .max(100)
        .optional(),
    })
    .refine(
      (b) => {
        const combined = new Set<string>();
        if (b.threadId) combined.add(b.threadId);
        for (const id of b.threadIds ?? []) combined.add(id);
        for (const t of b.threads ?? []) combined.add(t.threadId);
        return combined.size <= INBOX_READ_MAX_THREADS;
      },
      {
        path: ["threadIds"],
        message: `At most ${INBOX_READ_MAX_THREADS} distinct thread IDs allowed`,
      },
    ),
]);
export type InboxReadBody = z.infer<typeof InboxReadBodySchema>;

export const InboxReadResultSchema = z.object({
  read: z.number().int().min(0),
});
export type InboxReadResult = z.infer<typeof InboxReadResultSchema>;

/** An IANA zone name the runtime knows ("Europe/Paris"). */
const validZone = (z: string): boolean => {
  try {
    new Intl.DateTimeFormat("en", { timeZone: z });
    return true;
  } catch {
    return false;
  }
};

export const InboxLaterBodySchema = z.object({
  until: z.enum(["hour", "morning"]),
  /** The person's zone (the browser's): "morning" is 08:00 there. Absent: the saved zone, then UTC. */
  timeZone: z
    .string()
    .min(1)
    .max(64)
    .refine(validZone, "Unknown time zone")
    .optional(),
});
export type InboxLaterBody = z.infer<typeof InboxLaterBodySchema>;

export const NotificationPrefsSchema = z.object({
  /**
   * #3024 step 3: what interrupts this account. "mentions" is asks and
   * @-mentions (the default); "everything" adds replies in my threads and
   * shares; "none" interrupts for nothing. Optional on a write (an older client
   * sends none) and always returned.
   */
  interrupt: z.enum(["mentions", "everything", "none"]).optional(),
  /** Pause: nothing interrupts until this time. Null is not paused. Optional on a write, always returned. */
  pausedUntil: Iso.nullable().optional(),
  /** The browser preference is shared by every enrolled device. */
  needsYou: z.object({ inApp: z.literal(true), browser: z.boolean() }),
  /** Updates appear in For you. The server always returns browser false. */
  updates: z.object({ inApp: z.literal(true), browser: z.boolean() }),
  browserAllAsks: z.boolean(),
  quietHours: z.object({ start: Hhmm, end: Hhmm }).nullable(),
  timeZone: z.string().min(1).max(64),
  lockScreenDetail: z.boolean(),
});
export type NotificationPrefs = z.infer<typeof NotificationPrefsSchema>;

export const PushKeySchema = z.object({ publicKey: Base64Url });
export type PushKey = z.infer<typeof PushKeySchema>;

/** #3024 step 3: the answer to "Send a test". */
export const PushTestResultSchema = z.object({
  /** Devices the push service accepted it for. */
  sent: z.number().int().min(0),
  /** Devices enrolled when the test was sent. */
  devices: z.number().int().min(0),
});
export type PushTestResult = z.infer<typeof PushTestResultSchema>;

export const PushSubscribeBodySchema = z.object({
  endpoint: z
    .string()
    .max(2048)
    .refine((u) => {
      try {
        return new URL(u).protocol === "https:";
      } catch {
        return false;
      }
    }, "endpoint must be an https URL"),
  keys: z.object({ p256dh: Base64Url, auth: Base64Url }),
  label: z.string().max(80).optional(),
  installationId: z.uuid().optional(),
  previousSubscriptionId: z.string().min(1).max(128).optional(),
});
export type PushSubscribeBody = z.infer<typeof PushSubscribeBodySchema>;

export const PushSubscriptionsSchema = z.object({
  items: z.array(
    z.object({
      id: z.string(),
      label: z.string().nullable(),
      createdAt: Iso,
      lastSentAt: Iso.nullable(),
      lastProviderStatus: z.number().int().nullable().optional(),
      lastProviderReason: z.string().max(200).nullable().optional(),
      /** Existing clients read these as true and false for every enrolled device. */
      needsYou: z.boolean(),
      updates: z.boolean(),
    }),
  ),
});
export type PushSubscriptions = z.infer<typeof PushSubscriptionsSchema>;

/** Legacy device PATCH. Setting needsYou false unenrolls the device. */
export const PushSubscriptionPatchBodySchema = z
  .strictObject({
    needsYou: z.boolean().optional(),
    updates: z.boolean().optional(),
  })
  .refine(
    (b) => b.needsYou !== undefined || b.updates !== undefined,
    "send needsYou or updates",
  );
/**
 * #4453 Slice 2: an iPhone's Apple Push registration (POST R.meApnsDevices).
 * The token is the hex string iOS hands the app (64 to 200 hex characters,
 * which covers today's 32-byte tokens and Apple's longer ones). The bundle id
 * must be a reverse-DNS name and equal the server's APNS_BUNDLE_ID (the route
 * answers 400 otherwise). Unknown keys are refused.
 */
export const ApnsRegisterBodySchema = z.strictObject({
  deviceToken: z
    .string()
    .regex(
      /^[0-9a-fA-F]{64,200}$/,
      "deviceToken must be 64 to 200 hex characters",
    )
    .transform((t) => t.toLowerCase()),
  environment: z.enum(["sandbox", "production"]),
  bundleId: z
    .string()
    .max(155)
    .regex(
      /^[A-Za-z0-9-]+(\.[A-Za-z0-9-]+)+$/,
      "bundleId must be a reverse-DNS name",
    ),
  label: z.string().max(80).optional(),
  installationId: z.uuid().optional(),
});
export type ApnsRegisterBody = z.infer<typeof ApnsRegisterBodySchema>;

export const ApnsDevicesSchema = z.object({
  items: z.array(
    z.object({
      id: z.string(),
      label: z.string().nullable(),
      environment: z.enum(["sandbox", "production"]),
      createdAt: Iso,
      lastSentAt: Iso.nullable(),
      lastProviderStatus: z.number().int().nullable().optional(),
      lastProviderReason: z.string().max(200).nullable().optional(),
    }),
  ),
});
export type ApnsDevices = z.infer<typeof ApnsDevicesSchema>;

export type PushSubscriptionPatchBody = z.infer<
  typeof PushSubscriptionPatchBodySchema
>;

export const PushPayloadSchema = z.object({
  v: z.literal(1),
  title: z.string(),
  body: z.string(),
  href: SameOriginPath,
  tag: z.string(),
  count: z.number().int().optional(),
});
export type PushPayload = z.infer<typeof PushPayloadSchema>;

export const InboxMuteKindSchema = z.enum(["agent", "page"]);
export type InboxMuteKind = z.infer<typeof InboxMuteKindSchema>;

/**
 * POST R.meInboxMutes. One of:
 * - `{ kind, id }`: a page id, or an agent id as For you gives it (`InboxItem.agentKey`).
 * - `{ kind: "agent", artifactId, threadId, agentKey }` (#2921): one of the caller's own agents
 *   in a thread's agents list (ThreadAgent `canMute`). The server resolves it; no identity id is
 *   ever sent to a page reader.
 * - `{ kind: "agent", grantId }` (#2921): one of the caller's own connections (Settings, Agents).
 */
export const InboxMuteBodySchema = z.union([
  z.strictObject({ kind: InboxMuteKindSchema, id: z.string().min(1) }),
  z.strictObject({
    kind: z.literal("agent"),
    artifactId: z.string().min(1).max(64),
    threadId: z.string().min(1).max(64),
    agentKey: z.string().min(1).max(128),
  }),
  z.strictObject({
    kind: z.literal("agent"),
    grantId: z.string().regex(/^[A-Za-z0-9_-]{1,128}$/),
  }),
]);
export type InboxMuteBody = z.infer<typeof InboxMuteBodySchema>;

export const InboxMuteSchema = z.object({
  kind: InboxMuteKindSchema,
  /** What R.meInboxMute(kind, id) takes to unmute it. */
  id: z.string(),
  name: z.string(),
});
export type InboxMute = z.infer<typeof InboxMuteSchema>;

export const InboxMutesSchema = z.object({
  items: z.array(InboxMuteSchema),
});
export type InboxMutes = z.infer<typeof InboxMutesSchema>;
