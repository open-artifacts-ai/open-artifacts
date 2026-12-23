import { z } from "zod";
import {
  AgentActionRequestSchema,
  AgentRunIdSchema,
  AgentRunSchema,
  AgentRunsSchema,
  AgentStatusSchema,
} from "./agent-actions.js";
import {
  elementAnchorSchema,
  pinAnchorSchema,
  selectionAnchorSchema,
  textAnchorSchema,
} from "./anchor.js";
import { ASK_SLOT_KEY, ASK_SLOTS_MAX } from "./ask-slots.js";
import { ERROR_CODES } from "./errors.js";
import { FORMATS } from "./formats.js";
import {
  INLINE_EDIT_LIMITS,
  INLINE_EDIT_ROOM_LIMITS,
  InlineEditLocatorSchema,
  InlineEditPatchSchema,
  InlineEditRemoteFocusEntrySchema,
} from "./inline-edit.js";
import { LIMITS } from "./limits.js";
import { shellNonce } from "./nonce.js";
import {
  type Capabilities,
  CapabilitiesSchema,
  DataDocSchema,
  DataNameSchema,
  DataPatchBodySchema,
  DataQuerySchema,
  PageSchema,
  StorageKeyNameSchema,
  StorageKeySchema,
  ThemeSchema,
} from "./schemas.js";
import {
  SLIDE_EDIT_FRAME_MESSAGES,
  SLIDE_EDIT_SHELL_MESSAGES,
} from "./slide-edit.js";
import {
  StreamActionIdSchema,
  StreamActionResultSchema,
  StreamFrameSchema,
  StreamNameSchema,
} from "./streams.js";
import { utf8Exceeds } from "./utf8.js";

/**
 * What the frame's `hello` announces. The shell's schemas are strict, so a
 * runtime older than the shell drops a message carrying a field it does not
 * know (all of them, not the field): bump this when a shell message gains one,
 * and have the shell leave that field out for a runtime that said an earlier
 * number. #1698: 2 adds `changed` on `comments.set` threads. #1834: 3 adds
 * `draft` on `comments.set`. 4 adds `comments.clear`. #2019: 5 adds `badge`
 * on `comments.set` pins and its ghost, and `at` on `comment.pin`. #2408: 6
 * has the shell announce its own protocol after `hello` (`shell.protocol`), so
 * the runtime adds a field to a frame message only for a shell that said it
 * knows it (a tab opened before a deploy keeps its old, strict shell), and the
 * shell drops unknown keys from a frame message instead of the whole message.
 * #2426: 7 adds `ask` on `comments.set` threads (the shell leaves it out for a
 * runtime that said less). 7 also carried `rect` on `comment.open`, dropped in
 * #3048 with the card it placed beside the mark: an older runtime still sends
 * it, and the shell drops the unknown key. #2426 B: 8 adds `ask.slots` (frame
 * to shell) and `ask.slotSize` (shell to frame); the runtime sends the first
 * only to a shell that announced 8, and the shell sends the second only to a
 * frame that said 8. Protocol 9 adds element pins, their draft paths and
 * document x/y positions. Both ends gate them on the peer announcement.
 */
export const PROTOCOL_ELEMENT_PINS = 9;
/** A newer HTML version can re-find an earlier version’s element or use its heading. */
export const PROTOCOL_ELEMENT_VERSIONS = 10;
export const PROTOCOL_COMMENT_ENTRY = 11;
/** #3999: text anchors may carry `blockId` and `comment.positions` may report `state: "block"`. */
export const PROTOCOL_BLOCK_ANCHORS = 12;
export const PROTOCOL_LIVE_ASKS = 13;
/** The runtime can chain wheel input from shell overlays into the artifact. */
export const PROTOCOL_ASK_SLOT_WHEEL = 14;
/** #4143: surgical in-place HTML & Markdown leaf-text editing over the two-origin bridge. */
export const PROTOCOL_INLINE_EDIT = 15;
/** #5034: proposals and run events, only for opted-in v16 peers. */
export const PROTOCOL_AGENT_ACTIONS = 16;
/** #5257: select, move, size, color, insert and delete objects on the real slide, and slide thumbnails. */
export const PROTOCOL_SLIDE_EDIT = 17;
export const PROTOCOL_VERSION = PROTOCOL_SLIDE_EDIT;
export const ASK_SLOT_WHEEL_MAX = 10_000;
const wheelDelta = z
  .number()
  .finite()
  .min(-ASK_SLOT_WHEEL_MAX)
  .max(ASK_SLOT_WHEEL_MAX);
/** The first protocol whose shell announces itself, and whose frame messages may carry fields an older shell would refuse (`at`, `ghost`). */
export const PROTOCOL_SHELL_ANNOUNCES = 6;
/** The first protocol whose runtime knows `changed` on a pin (#1698). */
export const PROTOCOL_PIN_CHANGED = 2;
/** The first protocol whose runtime draws the quote being commented on (#1834). */
export const PROTOCOL_COMMENT_DRAFT = 3;
/** The first protocol whose runtime clears its selection on `comments.clear`. */
export const PROTOCOL_COMMENT_CLEAR = 4;
/** The first protocol whose runtime draws a pin's badge and reports where a pin was clicked (#2019). */
export const PROTOCOL_PIN_BADGE = 5;
/** The first protocol whose runtime marks an unanswered ask (`ask`) (#2426). */
export const PROTOCOL_ASK_MARK = 7;
/** The first protocol whose runtime reports `[data-oa-ask]` slots and sizes them on `ask.slotSize` (#2426 B). */
export const PROTOCOL_ASK_SLOTS = 8;
/** #2426 B: a slot's tallest card, in px (the key and the count live in ask-slots.ts). */
export const ASK_SLOT_H_MAX = 2000;

/**
 * #2019: what a pin's bubble shows, drawn by the shell's choice: one or two
 * initials, or an agent's face as the inner markup of a 24px line icon. The
 * frame parses `icon` against an element allowlist and never runs it. `label`
 * is the bubble's accessible name ("Comment by Sam"). Image and pdf pages only,
 * whose frame holds no author script: text comments carry no identity into the
 * frame.
 */
export const PinBadgeSchema = z.union([
  z.strictObject({
    initials: z.string().min(1).max(4),
    label: z.string().max(120).optional(),
  }),
  z.strictObject({
    icon: z.string().min(1).max(6000),
    label: z.string().max(120).optional(),
    /** The agent's palette slot (0..PRESENCE_PALETTE_SIZE-1) as a CSS colour. */
    color: z.string().regex(/^#[0-9a-fA-F]{6}$/),
    /** An agent with no face the viewer may see: the dashed outline mark, as the card draws it. */
    dashed: z.boolean().optional(),
  }),
]);
export type PinBadge = z.infer<typeof PinBadgeSchema>;

/**
 * #2287: what the Welcome page ticks. `onboarding.get` is a new call, not a
 * new field on a shell message, so PROTOCOL_VERSION stays: a runtime that
 * knows it against an older shell gets no answer for it, and the page keeps
 * its checklist unticked.
 */
export const OnboardingProgressSchema = z.strictObject({
  agentConnected: z.boolean(),
  firstArtifact: z
    .strictObject({ id: z.string().max(64), title: z.string().max(500) })
    .nullable(),
  commented: z.boolean(),
  /** #2478: the five-step checklist. Absent from an older shell: read as not done. */
  agentNamed: z.boolean().optional(),
  agentName: z.string().max(200).nullable().optional(),
  mentionReplied: z.boolean().optional(),
  mentionStalled: z.boolean().optional(),
  askAnswered: z.boolean().optional(),
  /** #2953: the first typed comment's page title; null when none. Absent from an older shell or server: no comment step. */
  firstComment: z
    .strictObject({
      artifactId: z.string().max(64),
      title: z.string().max(500),
    })
    .nullable()
    .optional(),
  /** #2890: false hides "named" and "mention" (three steps). Absent from an older shell: five. */
  busConnected: z.boolean().optional(),
  /**
   * #2632: on a member's own Welcome (never the owner's): who it greets.
   * Absent from an older shell: the page reads as the owner's.
   */
  who: z
    .strictObject({
      member: z.literal(true),
      firstName: z.string().max(200).nullable(),
      org: z.string().max(200),
      inviter: z.string().max(200).nullable(),
      teammateCommented: z.boolean(),
      /** The count without the comment step (#2953): Welcome pages published before it show this over 5 or 3. */
      done: z.number().int().min(0).max(6).optional(),
      /** setupSteps(onboarding).done, comment step included: the page shows the shared count. */
      doneAll: z.number().int().min(0).max(6).optional(),
    })
    .optional(),
});
export type OnboardingProgress = z.infer<typeof OnboardingProgressSchema>;

export const RUNTIME_METHODS = [
  "db.get",
  "db.list",
  "db.query",
  "db.set",
  "db.update",
  "db.delete",
  "db.subscribe",
  "db.unsubscribe",
  "viewer.get",
  "viewer.anonId",
  "onboarding.get",
  "storage.get",
  "storage.set",
  "storage.delete",
  "storage.list",
  "stream.subscribe",
  "stream.unsubscribe",
  "stream.action",
  "agent.status",
  "agent.request",
  "agent.cancel",
  "agent.recent",
] as const;
export type RuntimeMethod = (typeof RUNTIME_METHODS)[number];

const THUMB_PREFIX = "data:image/webp;base64,";
const THUMB_MAX_LEN =
  THUMB_PREFIX.length + 4 * Math.ceil(LIMITS.thumbnailBytes / 3);
const THUMB_RE = /^data:image\/webp;base64,[A-Za-z0-9+/]*={0,2}$/;

const Theme = ThemeSchema;

/**
 * Anonymous id (artifacts with dataWriters "viewers"): the shell sends its
 * signed token "<id>.<iat>.<sig>" (legacy v1: "<id>.<sig>") in this request
 * header on anonymous runtime calls, and the server returns a new one in the
 * same response header whenever it mints one (anonymous writes and R.anonId
 * only; missing, malformed or forged token: new id; v1 or older than 30 days:
 * same id). The token never enters the artifact frame.
 */
export const ANON_ID_HEADER = "X-OA-Anon-Id";
/**
 * Response header on PATCH R.commentThread: "1" when the request actually
 * transitioned the thread's status (open <-> resolved), "0" when it was
 * already in the requested status (e.g. concurrent resolution).
 */
export const COMMENT_STATUS_CHANGED_HEADER = "X-OA-Status-Changed";
/** Length of the per-artifact public anonId (updatedBy "anon:<short>"). */
export const ANON_ID_SHORT_LEN = 8;
/** A per-artifact public anonId (viewer.anonId(), updatedBy "anon:<anonId>"). */
export const AnonIdSchema = z.string().regex(/^[A-Za-z0-9_-]{8}$/);
/** Body of GET R.anonId, which serves viewer.anonId() for anonymous viewers. */
export const AnonViewerSchema = z.object({ anonId: AnonIdSchema });
export type AnonViewer = z.infer<typeof AnonViewerSchema>;

/**
 * Every artifact to shell message may carry `nonce`: the per-load value the shell
 * put in the frame URL (see nonce.ts). The shell drops messages without its
 * current nonce.
 */
const nonce = z.string().max(64).optional();

/** An opaque thread id the shell chose; never comment text. */
export const CommentIdSchema = z.string().regex(/^[A-Za-z0-9_-]{1,64}$/);
export const COMMENT_THREADS_MAX = 500;

/** #4143: frame-to-shell inline-edit patch with an optional unique leaf/cell discriminator for host coalescing. */
export const BridgeInlineEditPatchSchema = z.strictObject({
  ...InlineEditPatchSchema.shape,
  leafId: z
    .string()
    .min(1)
    .max(INLINE_EDIT_LIMITS.maxPathChars + 64)
    .optional(),
});
export type BridgeInlineEditPatch = z.infer<typeof BridgeInlineEditPatchSchema>;

export const ArtifactToShellSchema = z.union([
  z.strictObject({
    oa: z.literal(1),
    nonce,
    type: z.literal("hello"),
    protocol: z.number().int().min(1).max(1000),
    kind: z.enum(FORMATS),
  }),
  z.strictObject({
    oa: z.literal(1),
    nonce,
    type: z.literal("call"),
    id: z.string().max(200),
    method: z.enum(RUNTIME_METHODS),
    params: z.unknown(),
  }),
  z.strictObject({
    oa: z.literal(1),
    nonce,
    type: z.literal("pdf.text"),
    version: z.number().int(),
    text: z
      .string()
      .max(LIMITS.extractedTextBytes)
      .refine(
        (s) => !utf8Exceeds(s, LIMITS.extractedTextBytes),
        "text too large",
      ),
  }),
  z.strictObject({
    oa: z.literal(1),
    nonce,
    type: z.literal("thumb.ready"),
    dataUrl: z
      .string()
      .max(THUMB_MAX_LEN)
      .refine((s) => THUMB_RE.test(s), "must be a webp base64 data URL"),
  }),
  z.strictObject({
    oa: z.literal(1),
    nonce,
    type: z.literal("resize"),
    height: z.number().finite().min(0).max(100_000),
  }),
  /**
   * Sent once, on the viewer's first unsaved form/input mutation (`input` or
   * `change` on a form field or non-inline-edit contenteditable) inside the
   * artifact frame. Artifact content can forge or suppress it: it is only a
   * hint for whether the viewer auto-swaps versions, and nothing
   * security-relevant may depend on it.
   */
  z.strictObject({ oa: z.literal(1), nonce, type: z.literal("interacted") }),
  /**
   * The reader is mid-task in the frame (text selected, or an input, textarea
   * or contenteditable focused), or no longer: a live swap waits meanwhile.
   * A hint only, like `interacted`.
   */
  z.strictObject({
    oa: z.literal(1),
    nonce,
    type: z.literal("engaged"),
    engaged: z.boolean(),
  }),
  /**
   * The document's scroll position (throttled): the shell carries it over to
   * the next version's frame after a live swap. A hint only.
   */
  z.strictObject({
    oa: z.literal(1),
    nonce,
    type: z.literal("scroll"),
    top: z.number().finite().min(0).max(10_000_000),
    max: z.number().finite().min(0).max(10_000_000),
  }),
  /**
   * A click on a same-instance viewer link (NAVIGATE_PATH_RE on the welcome's
   * appOrigin). Artifact content can forge this, so the shell must validate
   * `url` strictly (its own origin, NAVIGATE_PATH_RE path only) before opening it.
   */
  z.strictObject({
    oa: z.literal(1),
    nonce,
    type: z.literal("navigate"),
    url: z.string().max(2048),
  }),
  /**
   * A click on any other plain link that would move the frame elsewhere
   * (another origin, the app outside NAVIGATE_PATH_RE, or another artifact's
   * content): the sandboxed frame can't show most sites, so the shell opens it
   * in the top window; app pages and content URLs it refuses, with a note. Artifact
   * content can forge this too: the shell accepts only http(s) without
   * credentials, rate limited, and navigates only with transient user
   * activation (else it asks first).
   */
  z.strictObject({
    oa: z.literal(1),
    nonce,
    type: z.literal("open"),
    url: z.string().max(2048),
  }),
  /**
   * Comments (#682). The frame never carries comment text or names: only
   * anchors, opaque thread ids and numbers. Artifact content can forge all of
   * these, so the shell treats them as hints and re-validates.
   *
   * Every frame message can be forged by page code (it shares the window with
   * the runtime, and no UI in the frame is a security boundary): a
   * comment.select can carry any text, and comment.open or comment.pin can
   * arrive with no user gesture. The shell must rate-limit them, never post or
   * navigate from one alone, and show the quote as plain text. A stored html
   * quote may be unchecked (text the page's script renders is not in the
   * stored html): it is plain-text data, never markup or an instruction.
   *
   * The reader selected text within one block and clicked Comment. The shell
   * adds the version it is showing.
   */
  z.strictObject({
    oa: z.literal(1),
    nonce,
    type: z.literal("comment.select"),
    anchor: selectionAnchorSchema,
  }),
  /**
   * Where each thread sits now, in frame-document pixels from the top. `top`
   * is null when the frame cannot place it (orphan, hidden text, missing image).
   */
  z.strictObject({
    oa: z.literal(1),
    nonce,
    type: z.literal("comment.positions"),
    positions: z
      .array(
        z.strictObject({
          id: CommentIdSchema,
          state: z.enum([
            "exact",
            "partial",
            "collapsed",
            "block",
            "orphan",
            "pin",
          ]),
          x: z.number().min(0).max(10_000_000).optional(),
          y: z.number().min(0).max(10_000_000).optional(),
          top: z.number().finite().min(0).max(10_000_000).nullable(),
        }),
      )
      .max(COMMENT_THREADS_MAX),
    /** #2386: where the new-pin flag is now, in frame-viewport pixels, so the box beside it follows a scroll. */
    ghost: z
      .strictObject({
        x: z.number().finite().min(-100_000).max(100_000),
        y: z.number().finite().min(-100_000).max(100_000),
      })
      .optional(),
  }),
  /** The reader clicked a highlight, collapsed mark or pin. */
  z.strictObject({
    oa: z.literal(1),
    nonce,
    type: z.literal("comment.open"),
    id: CommentIdSchema,
  }),
  /**
   * #2426 B: where each `[data-oa-ask]` slot is, in frame-viewport pixels. A
   * key is the page's own name for a place; the shell maps it to an ask it
   * knows and draws the card over the frame. Sent only to a shell that
   * announced protocol 8.
   */
  z.strictObject({
    oa: z.literal(1),
    nonce,
    type: z.literal("ask.slots"),
    slots: z
      .array(
        z.strictObject({
          key: z.string().regex(ASK_SLOT_KEY),
          kind: z.enum(["reference", "list"]).optional(),
          instance: z.number().int().positive().optional(),
          pins: z
            .array(z.string().regex(ASK_SLOT_KEY))
            .max(ASK_SLOTS_MAX)
            .optional(),
          person: z.string().max(64).optional(),
          agent: z.string().max(128).optional(),
          page: z.string().max(64).optional(),
          rect: z.strictObject({
            x: z.number().finite().min(-100_000).max(100_000),
            y: z.number().finite().min(-100_000).max(100_000),
            width: z.number().finite().min(0).max(100_000),
            height: z.number().finite().min(0).max(100_000),
            clipTop: z.number().finite().min(0).max(100_000).optional(),
            clipBottom: z.number().finite().min(0).max(100_000).optional(),
          }),
        }),
      )
      .max(ASK_SLOTS_MAX),
  }),
  /** The reader pressed C in an HTML frame in selection mode. */
  z.strictObject({
    oa: z.literal(1),
    nonce,
    type: z.literal("comment.pinMode"),
  }),
  /**
   * Esc pressed in the frame while in pin mode: leave pin mode. Carries no
   * data; the shell acts only when it is in pin mode.
   */
  z.strictObject({
    oa: z.literal(1),
    nonce,
    type: z.literal("comment.escape"),
  }),
  /**
   * Whether text is selected, for the shell's touch "Comment on selection"
   * bar and header button (#1732). `bottom` is the selection's last rect
   * bottom in frame pixels. A hint from page code: it only ever shows a bar
   * whose tap asks the frame to run its own Comment path.
   */
  z.strictObject({
    oa: z.literal(1),
    nonce,
    type: z.literal("comment.selection"),
    has: z.boolean(),
    bottom: z.number().finite().min(-10_000_000).max(10_000_000),
  }),
  /**
   * A pointer went down in the frame outside the runtime's own button: the
   * shell drops an unsent draft, as Google Docs does. Carries no data.
   */
  z.strictObject({
    oa: z.literal(1),
    nonce,
    type: z.literal("comment.away"),
  }),
  /** A click in pin mode on an image or pdf page; x and y are 0..1 of the image or page. */
  z.strictObject({
    oa: z.literal(1),
    nonce,
    type: z.literal("comment.pin"),
    pin: z.union([
      elementAnchorSchema.omit({ version: true }),
      z.strictObject({
        x: z.number().min(0).max(1),
        y: z.number().min(0).max(1),
        page: z.number().int().min(1).max(100_000).optional(),
      }),
    ]),
    /** #2019: the click in frame-viewport pixels, so the shell can open the box beside it. */
    at: z
      .strictObject({
        x: z.number().finite().min(0).max(100_000),
        y: z.number().finite().min(0).max(100_000),
      })
      .optional(),
  }),
  /** #4143: surgical leaf-text edit patches from the sandboxed content frame. */
  z.strictObject({
    oa: z.literal(1),
    nonce,
    type: z.literal("inlineEdit.patch"),
    patches: z
      .array(BridgeInlineEditPatchSchema)
      .min(1)
      .max(INLINE_EDIT_LIMITS.maxPatches),
  }),
  /** #4143: frame confirmation of inline edit activation/teardown and editable leaf count. */
  z.strictObject({
    oa: z.literal(1),
    nonce,
    type: z.literal("inlineEdit.state"),
    active: z.boolean(),
    editableCount: z.number().int().min(0).max(100_000),
  }),
  /** #4143: frame acknowledgement after flushing all dirty inline-edited leaves. */
  z.strictObject({
    oa: z.literal(1),
    nonce,
    type: z.literal("inlineEdit.flushed"),
    requestId: z.string().min(1).max(64),
    hasError: z.boolean().optional(),
  }),
  /** #4143: frame-side validation error (e.g. text > 32,768 chars) so oversized edits are never silently dropped. */
  z.strictObject({
    oa: z.literal(1),
    nonce,
    type: z.literal("inlineEdit.error"),
    code: z.enum(["text_too_long"]),
    message: z.string().min(1).max(300),
    leafId: z
      .string()
      .min(1)
      .max(INLINE_EDIT_LIMITS.maxPathChars + 64)
      .optional(),
  }),
  /** #4143: clears a per-leaf frame-side validation error when the leaf reverts cleanly without emitting a patch. */
  z.strictObject({
    oa: z.literal(1),
    nonce,
    type: z.literal("inlineEdit.errorCleared"),
    leafId: z
      .string()
      .min(1)
      .max(INLINE_EDIT_LIMITS.maxPathChars + 64),
  }),
  /** #4143: immediate zero-debounce signal when the user starts editing a leaf inside the frame. */
  z.strictObject({
    oa: z.literal(1),
    nonce,
    type: z.literal("inlineEdit.dirty"),
    dirty: z.boolean(),
  }),
  /** #4143 Slice 3: lightweight leaf focus/blur event from the frame for live collaborator presence. */
  z.strictObject({
    oa: z.literal(1),
    nonce,
    type: z.literal("inlineEdit.focus"),
    leafId: z
      .string()
      .min(1)
      .max(INLINE_EDIT_LIMITS.maxPathChars + 64)
      .nullable(),
    locator: InlineEditLocatorSchema.nullable().optional(),
  }),
  ...SLIDE_EDIT_FRAME_MESSAGES,
]);
export type ArtifactToShell = z.infer<typeof ArtifactToShellSchema>;

/** `result` with `ok: true` always carries `value` (null for void methods). */
export const ShellToArtifactSchema = z.union([
  z.strictObject({
    oa: z.literal(1),
    type: z.literal("event"),
    event: z.literal("agent.status"),
    status: AgentStatusSchema,
  }),
  z.strictObject({
    oa: z.literal(1),
    type: z.literal("event"),
    event: z.literal("agent.run"),
    run: AgentRunSchema,
  }),
  z.strictObject({
    oa: z.literal(1),
    type: z.literal("welcome"),
    capabilities: CapabilitiesSchema,
    viewer: z
      .strictObject({ email: z.string(), name: z.string().nullable() })
      .nullable(),
    theme: Theme,
    /** The app's origin; the runtime routes clicks on its /a/ links via `navigate`. */
    appOrigin: z.string().max(200).optional(),
  }),
  z.strictObject({
    oa: z.literal(1),
    type: z.literal("result"),
    id: z.string(),
    ok: z.literal(true),
    value: z.unknown(),
  }),
  z.strictObject({
    oa: z.literal(1),
    type: z.literal("result"),
    id: z.string(),
    ok: z.literal(false),
    error: z.strictObject({ code: z.enum(ERROR_CODES), message: z.string() }),
  }),
  z.strictObject({
    oa: z.literal(1),
    type: z.literal("event"),
    event: z.literal("db.change"),
    collection: z.string(),
    docs: z.array(DataDocSchema),
    deleted: z.array(z.string()),
  }),
  /**
   * The shell's socket for `collection` reconnected: changes may have been
   * missed, so subscribers should refetch.
   */
  z.strictObject({
    oa: z.literal(1),
    type: z.literal("event"),
    event: z.literal("db.resync"),
    collection: DataNameSchema,
  }),
  /**
   * The shell's socket for `collection` is down (refused, or failing to
   * reconnect): live changes are paused until a db.resync. Once per outage.
   */
  z.strictObject({
    oa: z.literal(1),
    type: z.literal("event"),
    event: z.literal("db.offline"),
    collection: DataNameSchema,
  }),
  z.strictObject({ oa: z.literal(1), type: z.literal("print") }),
  z.strictObject({ oa: z.literal(1), type: z.literal("thumb.request") }),
  z.strictObject({ oa: z.literal(1), type: z.literal("theme"), theme: Theme }),
  /** After a live swap: scroll to where the previous version's frame was. */
  z.strictObject({
    oa: z.literal(1),
    type: z.literal("scroll.to"),
    top: z.number().finite().min(0).max(10_000_000),
    max: z.number().finite().min(0).max(10_000_000),
  }),
  /** Comments (#682). Until a mode other than "off" arrives, the frame shows nothing. */
  z.strictObject({
    oa: z.literal(1),
    type: z.literal("comments.mode"),
    mode: z.enum(["off", "view", "select", "pin"]),
  }),
  /**
   * The threads to draw: anchors and opaque ids only. `n` is a pin's number;
   * `active` is the selected thread; `resolved` threads are not drawn but are
   * still positioned. Replaces the previous set.
   */
  z.strictObject({
    oa: z.literal(1),
    type: z.literal("comments.set"),
    threads: z
      .array(
        z.strictObject({
          id: CommentIdSchema,
          anchor: z.discriminatedUnion("kind", [
            elementAnchorSchema,
            textAnchorSchema,
            pinAnchorSchema,
          ]),
          n: z.number().int().min(1).max(9999).optional(),
          active: z.boolean().optional(),
          resolved: z.boolean().optional(),
          /** #1657: a pin whose page changed since it was placed (the card says so too). */
          changed: z.boolean().optional(),
          earlierVersion: z.literal(true).optional(),
          /** #2019: what the pin's bubble shows (pins on images and pdfs only). */
          badge: PinBadgeSchema.optional(),
          /** #2426: an unanswered ask for this viewer: the mark is amber and says "Ask". */
          ask: z.boolean().optional(),
        }),
      )
      .max(COMMENT_THREADS_MAX),
    /** A pin being composed (#1490): drawn dimmed and unnumbered; coordinates only. */
    ghost: z
      .strictObject({
        x: z.number().min(0).max(1),
        y: z.number().min(0).max(1),
        path: elementAnchorSchema.shape.path.optional(),
        page: z.number().int().min(1).max(100_000).optional(),
        badge: PinBadgeSchema.optional(),
      })
      .optional(),
    /**
     * The quote a comment is being written about (#1834): kept highlighted while
     * the composer has focus, which takes the page's selection away. The same
     * anchor a posted thread carries; dropped when the draft closes.
     */
    draft: selectionAnchorSchema.optional(),
  }),
  /** #2408: the shell's own protocol, sent once after `hello`. Absent: an older shell, which refuses frame messages with fields it does not know. */
  z.strictObject({
    oa: z.literal(1),
    type: z.literal("shell.protocol"),
    protocol: z.number().int().min(1).max(1000),
  }),
  /** The reader tapped the shell's "Comment on selection": run the frame's Comment path (#1732). */
  z.strictObject({ oa: z.literal(1), type: z.literal("comments.comment") }),
  /** Clear the frame's live text selection (the reader clicked elsewhere in the shell). */
  z.strictObject({ oa: z.literal(1), type: z.literal("comments.clear") }),
  /** #2426 B: the height the shell's card for slot `key` needs; 0 closes the slot up. */
  z.strictObject({
    oa: z.literal(1),
    type: z.literal("ask.slotSize"),
    key: z.string().regex(ASK_SLOT_KEY),
    h: z.number().finite().min(0).max(ASK_SLOT_H_MAX),
  }),
  z.strictObject({
    oa: z.literal(1),
    type: z.literal("ask.slotWheel"),
    key: z.string().regex(ASK_SLOT_KEY),
    instance: z.number().int().positive().optional(),
    deltaX: wheelDelta,
    deltaY: wheelDelta,
    deltaMode: z.union([z.literal(0), z.literal(1), z.literal(2)]),
  }),
  /** Scroll the thread's highlight or pin into view and flash it. */
  z.strictObject({
    oa: z.literal(1),
    type: z.literal("comments.focus"),
    id: CommentIdSchema,
  }),
  /** Live telemetry stream frame delivered by the shell (#3998). */
  z.strictObject({
    oa: z.literal(1),
    type: z.literal("event"),
    event: z.literal("stream.frame"),
    name: StreamNameSchema,
    frame: StreamFrameSchema,
  }),
  /** Live telemetry stream connection status change (#3998). */
  z.strictObject({
    oa: z.literal(1),
    type: z.literal("event"),
    event: z.literal("stream.status"),
    name: StreamNameSchema,
    status: z.enum(["connected", "offline"]),
  }),
  /** #4143: enable or disable direct in-place leaf-text editing inside the sandboxed frame. */
  z.strictObject({
    oa: z.literal(1),
    type: z.literal("inlineEdit.mode"),
    active: z.boolean(),
  }),
  /** #4143: request immediate flush of any dirty edited leaves before exiting edit mode. */
  z.strictObject({
    oa: z.literal(1),
    type: z.literal("inlineEdit.flush"),
    requestId: z.string().min(1).max(64),
  }),
  /** #4143 Slice 3: apply a remote collaborator's live text edit to a leaf inside the frame. */
  z.strictObject({
    oa: z.literal(1),
    type: z.literal("inlineEdit.remotePatch"),
    leafId: z
      .string()
      .min(1)
      .max(INLINE_EDIT_LIMITS.maxPathChars + 64),
    locator: InlineEditLocatorSchema,
    afterText: z
      .string()
      .max(INLINE_EDIT_LIMITS.maxPatchTextChars)
      .refine((s) => !s.includes("\u0000"), "Text must not contain NUL bytes"),
    editorKey: z.string().min(1).max(64).optional(),
  }),
  /** #4143 Slice 3: update active remote collaborator focus outlines & name pills inside the frame. */
  z.strictObject({
    oa: z.literal(1),
    type: z.literal("inlineEdit.remoteFocus"),
    editors: z
      .array(InlineEditRemoteFocusEntrySchema)
      .max(INLINE_EDIT_ROOM_LIMITS.maxEditorsPerRoom),
  }),
  ...SLIDE_EDIT_SHELL_MESSAGES,
]);
export type ShellToArtifact = z.infer<typeof ShellToArtifactSchema>;

export const METHOD_CAPABILITY: Record<RuntimeMethod, keyof Capabilities> = {
  "db.get": "db",
  "db.list": "db",
  "db.query": "db",
  "db.set": "db",
  "db.update": "db",
  "db.delete": "db",
  "db.subscribe": "db",
  "db.unsubscribe": "db",
  "viewer.get": "viewer",
  "viewer.anonId": "viewer",
  // The shell also answers only for the Welcome artifact and its owner (#2287).
  "onboarding.get": "viewer",
  "storage.get": "storage",
  "storage.set": "storage",
  "storage.delete": "storage",
  "storage.list": "storage",
  "stream.subscribe": "streams",
  "stream.unsubscribe": "streams",
  "stream.action": "streams",
  "agent.status": "agent",
  "agent.request": "agent",
  "agent.cancel": "agent",
  "agent.recent": "agent",
};

/** Posts to the parent shell, adding this load's nonce when there is one. */
export function sendToShell(msg: ArtifactToShell): void {
  if (typeof window === "undefined" || window.parent === window) return;
  const n = shellNonce();
  window.parent.postMessage(n ? { ...msg, nonce: n } : msg, "*");
}

type Issue = {
  code: string;
  path: PropertyKey[];
  keys?: string[];
  errors?: Issue[][];
};

/** The unknown keys to drop, when unknown keys are the only thing wrong (null: something else is). */
function unknownKeys(
  issues: Issue[],
): { path: PropertyKey[]; keys: string[] }[] | null {
  const out: { path: PropertyKey[]; keys: string[] }[] = [];
  for (const i of issues) {
    // Top level only: a key inside `pin`, `anchor` or `positions` stays refused.
    if (i.code === "unrecognized_keys" && i.keys && i.path.length === 0) {
      out.push({ path: i.path, keys: i.keys });
    } else if (i.code === "invalid_union" && i.errors) {
      // The branch that matched but for its extra keys.
      let found: ReturnType<typeof unknownKeys> = null;
      for (const branch of i.errors) {
        const k = unknownKeys(branch);
        if (k && k.length > 0) {
          found = k;
          break;
        }
      }
      if (!found) return null;
      out.push(...found);
    } else return null;
  }
  return out;
}

const without = (v: unknown, path: PropertyKey[], keys: string[]): unknown => {
  if (v === null || typeof v !== "object") return v;
  const copy: Record<PropertyKey, unknown> | unknown[] = Array.isArray(v)
    ? [...v]
    : { ...(v as object) };
  if (path.length === 0) {
    for (const k of keys) delete (copy as Record<string, unknown>)[k];
    return copy;
  }
  const [head, ...rest] = path;
  (copy as Record<PropertyKey, unknown>)[head as PropertyKey] = without(
    (copy as Record<PropertyKey, unknown>)[head as PropertyKey],
    rest,
    keys,
  );
  return copy;
};

/**
 * #2408: the shell's strict schemas refuse a message that carries a field this
 * version does not know, which would drop all of it. A newer runtime (a frame
 * loaded after a deploy) may add one: take the unknown keys out, once, and
 * validate what is left as strictly as before. Top-level keys only: an unknown
 * key inside a nested object still refuses the message.
 */
export function parseArtifactMessage(data: unknown): ArtifactToShell | null {
  const r = ArtifactToShellSchema.safeParse(data);
  if (r.success) return r.data;
  const drop = unknownKeys(r.error.issues as Issue[]);
  if (!drop || drop.length === 0) return null;
  let cleaned = data;
  for (const d of drop) cleaned = without(cleaned, d.path, d.keys);
  const again = ArtifactToShellSchema.safeParse(cleaned);
  return again.success ? again.data : null;
}

export function parseShellMessage(data: unknown): ShellToArtifact | null {
  const r = ShellToArtifactSchema.safeParse(data);
  return r.success ? r.data : null;
}

const col = { collection: DataNameSchema };
const Doc = DataDocSchema;
const DocPage = PageSchema(Doc);

/** Strict params schema for each runtime call. */
export const RUNTIME_PARAMS = {
  "agent.status": z.strictObject({}),
  "agent.request": AgentActionRequestSchema,
  "agent.cancel": z.strictObject({ runId: AgentRunIdSchema }),
  "agent.recent": z.strictObject({}),
  "db.get": z.strictObject({ ...col, id: DataNameSchema }),
  "db.list": z.strictObject({
    ...col,
    cursor: z.string().optional(),
    limit: z.number().int().min(1).max(500).optional(),
  }),
  "db.query": z.strictObject({ ...col, query: DataQuerySchema }),
  "db.set": z.strictObject({ ...col, id: DataNameSchema, data: z.unknown() }),
  "db.update": z.strictObject({
    ...col,
    id: DataNameSchema,
    patch: DataPatchBodySchema,
  }),
  "db.delete": z.strictObject({ ...col, id: DataNameSchema }),
  "db.subscribe": z.strictObject(col),
  "db.unsubscribe": z.strictObject(col),
  "viewer.get": z.strictObject({}),
  "viewer.anonId": z.strictObject({}),
  "onboarding.get": z.strictObject({}),
  "storage.get": z.strictObject({ key: StorageKeyNameSchema }),
  "storage.set": z.strictObject({
    key: StorageKeyNameSchema,
    value: z.unknown(),
  }),
  "storage.delete": z.strictObject({ key: StorageKeyNameSchema }),
  "storage.list": z.strictObject({
    cursor: z.string().optional(),
    limit: z.number().int().min(1).max(500).optional(),
  }),
  "stream.subscribe": z.strictObject({ name: StreamNameSchema }),
  "stream.unsubscribe": z.strictObject({ name: StreamNameSchema }),
  "stream.action": z.strictObject({
    name: StreamNameSchema,
    action: StreamActionIdSchema,
  }),
} satisfies Record<RuntimeMethod, z.ZodType>;

export type RuntimeParams<M extends RuntimeMethod> = z.input<
  (typeof RUNTIME_PARAMS)[M]
>;

/** Result schema (the `value` of a successful `result` message) for each runtime call. */
export const RUNTIME_RESULTS = {
  "agent.status": AgentStatusSchema,
  "agent.request": AgentRunSchema,
  "agent.cancel": AgentRunSchema,
  "agent.recent": AgentRunsSchema,
  "db.get": Doc.nullable(),
  "db.list": DocPage,
  "db.query": DocPage,
  "db.set": Doc,
  "db.update": Doc,
  "db.delete": z.null(),
  "db.subscribe": z.null(),
  "db.unsubscribe": z.null(),
  "viewer.get": z
    .object({ email: z.string(), name: z.string().nullable() })
    .nullable(),
  "viewer.anonId": AnonIdSchema.nullable(),
  "onboarding.get": OnboardingProgressSchema,
  "storage.get": z.unknown(),
  "storage.set": z.null(),
  "storage.delete": z.null(),
  "storage.list": PageSchema(StorageKeySchema),
  "stream.subscribe": z.null(),
  "stream.unsubscribe": z.null(),
  "stream.action": StreamActionResultSchema,
} satisfies Record<RuntimeMethod, z.ZodType>;

export type RuntimeResult<M extends RuntimeMethod> = z.output<
  (typeof RUNTIME_RESULTS)[M]
>;

/**
 * The content host's expiry page, shown in the artifact frame when its signed
 * URL has expired, tells the viewer's shell so (#2959). Not a runtime message:
 * it carries no nonce, and the shell accepts it only from the artifact frame.
 * An artifact can post the same shape from its own frame, which buys it a
 * reload of itself and nothing else.
 */
export const EXPIRED_MESSAGE = { oa: 1, type: "expired" } as const;

/** Whether a window message is the expiry page's announce. */
export const isExpiredMessage = (d: unknown): boolean =>
  typeof d === "object" &&
  d !== null &&
  (d as { oa?: unknown }).oa === EXPIRED_MESSAGE.oa &&
  (d as { type?: unknown }).type === EXPIRED_MESSAGE.type;
