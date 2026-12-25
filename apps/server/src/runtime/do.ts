import { DurableObject } from "cloudflare:workers";
import {
  type AgentTouch,
  type Anchor,
  ASK_PASSES_MAX,
  ASK_RETRACT_MS,
  ASK_TO_MAX,
  type AssistantCreditDenial,
  accessChangedCloseReason,
  COMMENT_BODY_MAX,
  COMMENT_DELETED_BODY,
  COMMENT_REACTION_EMOJIS,
  type CommentReactionEmoji,
  DATA_LIMIT_DEFAULTS,
  type DataChange,
  DataChangeSchema,
  type DataCount,
  type DataDoc,
  DataNameSchema,
  DataPatchBodySchema,
  type DataQueryInput,
  DataQuerySchema,
  type DataResetResult,
  dailyWritesMessage,
  dataDocTooLargeMessage,
  dataLimits,
  dataResetBodySchema,
  dataResetDocLimit,
  ERROR_CODES,
  type ErrorCode,
  HELD_LAPSE_MS,
  HOSTED_AI_IDENTITY_ID,
  isImmediateAsk,
  LIMITS,
  type LivePresentationAction,
  newId,
  OWN_WORDS_MAX,
  type Page,
  type PassAskBody,
  PRESENCE_KEY_RE,
  QUERY_TOO_LARGE_MESSAGE,
  SLIDES_LIVE_PRESENT_FLAG,
  type StorageEntry,
  type StorageKey,
  StorageKeyNameSchema,
  StorageSetBodySchema,
  workerPlanOf,
} from "@oa/shared";
import { withRetries } from "../db/retry.js";
import { type Env, objectName } from "../env.js";
import { type FlagUser, runtimeFlags } from "../flags/index.js";
import { ApiError } from "../http/errors.js";
import { INLINE_EDIT_TAG, InlineEditRoom } from "../inline-edit/room.js";
import { logError, logWarn, redact } from "../log.js";
import {
  fitItemsToBudget,
  type OversizedDataDocSummary,
  summarizeOversizedDoc,
} from "../mcp/size-budget.js";
import {
  closeMigrationSockets,
  type DoSnapshotPayload,
  exportSnapshot,
  importSnapshot,
  migrateExclusively,
} from "../multitenant/do-snapshot.js";
import {
  inboxThreadStatements,
  persistInlineEditFromRoom,
} from "../page-reads/index.js";
import {
  ASKER_NOTICE_WINDOW_MS,
  ASKER_NOTICES_MAX,
  COMMENTS_MAX_REPLIES,
  type CommentStatus,
  GUEST_EDIT_MS,
  THREAD_REPLY_NOTICES_MAX,
} from "../services/comment-rules.js";
import {
  deliverMemberPush,
  type PushItem,
  queuePush,
} from "../services/push.js";
import { indexVersionOrThrow } from "../services/search.js";
import {
  captureThumbnail,
  serverThumbnails,
  THUMB,
  type ThumbResult,
} from "../services/thumbs.js";
import {
  AGENT_RUN_SCHEMA,
  type AgentRunActor,
  type AgentRunInput,
  AgentRuns,
} from "./agent-runs.js";
import {
  type AnswerTask,
  answerContext,
  withdrawableAssistantAsk,
} from "./assistant-answer.js";
import {
  ANSWER_LOCK_TTL_MS,
  acquireAnswerLock,
  addHeld,
  addParticipants,
  addPick,
  askAuthors,
  askCommentMeta,
  askDeleteError,
  askedByOf,
  askerNoticeDue,
  askMembers,
  askRow,
  bodyOk,
  COMMENTS_SCHEMA,
  CONNECTOR_CARD_LOCKED,
  claimEmail,
  clearDecider,
  deleteExtras,
  finishHeld,
  getActiveAnswerLock,
  getComment,
  getThread,
  type HeldAgent,
  type HeldScanCursor,
  hasAskPicks,
  heldContent,
  heldOf,
  heldScan,
  heldTargets,
  holdsAnswerLock,
  type ImportThread,
  importThreads,
  insertComment,
  insertExtras,
  insertThread,
  isAnswerLocked,
  isThreadAnswerLocked,
  type LatestActivity,
  latestActivity,
  listThreads,
  MEMORY_CARD_LOCKED,
  mayExtendAnswer,
  type NewExtras,
  notificationOption,
  openCount,
  type ParticipantRow,
  type PassLabel,
  PICKS_PER_PERSON_MAX,
  participantsOf,
  pickCount,
  recordAnswerNotice,
  recordReplyTargets,
  refundAskerIfAllGone,
  refundEmail,
  refundThreadReply,
  refundThreadReplyCount,
  releaseAnswerLock,
  releaseHeld,
  releaseHeldTargets,
  replyCount,
  rootId,
  type StoredActor,
  type StoredComment,
  type StoredList,
  type StoredParticipant,
  type StoredThread,
  setAnswer,
  setParticipantRemoved,
  setTargetState,
  settleTarget,
  settleThreadTargetsForAgent,
  spendAsker,
  takeThreadReply,
  threadExists,
  threadStatus,
  touchThread,
  withdrawAsk,
  withdrawTargets,
  withExtras,
} from "./comments-store.js";
import {
  EVENTS_LIVE_PRESENT_HEADER,
  EVENTS_LIVE_PRESENT_TAG,
  EVENTS_LIVE_PRESENT_USER_HEADER,
  LIVE_PRESENT_STATE_KEY,
  type LivePresentationActionResult,
  LivePresentationRoom,
  type LivePresenter,
  parseLivePresentFlagMeta,
} from "./live-presentation.js";
import {
  INDEX_REPORT_MS,
  presenceStub,
  SKEW_MS,
  socketIndexStub,
} from "./presence.js";
import {
  flushWords,
  installWordTriggers,
  markLegacyOwnWordsMirrors,
} from "./user-words.js";
import {
  EVENTS_PING_HEADER,
  parseViewer,
  type SocketMeta,
  VIEWER_PRESENCE_HEADER,
  VIEWER_SCHEMA,
  VIEWER_TAG,
  ViewerPresence,
} from "./viewer-presence.js";

// Errors cross the RPC boundary as plain Error (subclass + fields are lost), so the
// code rides in the message: "oa:<code>:<message>". B13 maps it back with toRuntimeApiError.
const ERR_RE = new RegExp(`^oa:(${ERROR_CODES.join("|")}):(.*)$`, "s");

function fail(code: ErrorCode, message: string): never {
  throw new Error(`oa:${code}:${message}`);
}

/** Maps an error thrown by an ArtifactRuntime RPC call to ApiError, or null if it isn't one. */
export function toRuntimeApiError(e: unknown): ApiError | null {
  if (e instanceof ApiError) return e;
  if (!(e instanceof Error)) return null;
  const m = ERR_RE.exec(e.message);
  return m ? new ApiError(m[1] as ErrorCode, m[2] ?? "") : null;
}

/** Awaits a runtime RPC call, rethrowing runtime errors as ApiError. */
export async function runtimeCall<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (e) {
    throw toRuntimeApiError(e) ?? e;
  }
}

const enc = new TextEncoder();
/**
 * "u:{userId}" | "ip:{ip}" | "ip:{ip}|{anonShort}" | "agent:{userId}", printable
 * ASCII only (no NUL/surrogate collisions).
 */
const ACTOR_RE = /^(u|ip|agent):[\x21-\x7e]{1,250}$/;
/** The "|{anonShort}" suffix of an anonymous writer with a verified anonId. */
const ANON_SUFFIX_RE = /\|([A-Za-z0-9_-]{8})$/;
/**
 * The updatedBy stored and returned for a write: anonymous writers are
 * "anon:{anonShort}" with a verified anonId, else "anon" (the "ip:" part is
 * only the internal rate-limit key, never shown to viewers).
 */
export const publicActor = (actor: string): string => {
  if (!actor.startsWith("ip:")) return actor;
  const m = ANON_SUFFIX_RE.exec(actor);
  return m ? `anon:${m[1]}` : "anon";
};
/** The per-minute rate key: an anonymous writer's IP, whatever its anonId. */
const rateKey = (actor: string): string =>
  actor.startsWith("ip:") ? actor.replace(ANON_SUFFIX_RE, "") : actor;
/**
 * Anonymous writes per IP per artifact per minute: env ANON_WRITES_PER_MIN,
 * an integer clamped to 1..600; unset or not a number -> LIMITS.anonWritesPerMinPerIp.
 */
export function anonWritesPerMin(v: string | undefined): number {
  const t = v?.trim() ?? "";
  if (!/^\d{1,9}$/.test(t)) return LIMITS.anonWritesPerMinPerIp;
  const n = Number(t);
  return Math.min(600, Math.max(1, n));
}
/** Fixed per-row overhead counted toward LIMITS.artifactDataBytes. */
const ROW_OVERHEAD = 64;
/** Broadcasts inline the doc only up to this many bytes; larger docs go out as data:null. */
const BROADCAST_INLINE_BYTES = 16 * 1024;
/** Data-subscribe sockets per DO from signed-in viewers; fetch returns 429 past it. */
const MAX_SOCKETS = 200;
/** Data-subscribe sockets per DO from anonymous (ip:) viewers (their own pool). */
const MAX_ANON_SOCKETS = 100;
/**
 * Data-subscribe sockets per anonymous actor (an IPv4 address or IPv6 /56).
 * A tab holds one socket per subscribed collection: 8 covers a couple of
 * tabs with a few collections each, and it takes 13 networks (not 5) to
 * fill the anonymous pool. Floods never crowd members' pool.
 */
const MAX_ANON_SOCKETS_PER_ACTOR = 8;
/** R.events sockets per DO from signed-in viewers (their own pool). */
const MAX_EVENTS_SOCKETS = 200;
/** R.events sockets per DO from anonymous (ip:) viewers (their own pool). */
const MAX_ANON_EVENTS_SOCKETS = 100;
/** R.events sockets per anonymous actor (an IPv4 address or IPv6 /56). */
const MAX_ANON_EVENTS_PER_ACTOR = 3;
/** Sockets per actor (X-OA-Actor on the upgrade request); fetch returns 429 past it. */
const MAX_SOCKETS_PER_ACTOR = 20;
/** Max socket lifetime: a revocation the server missed can't outlive a signed URL. */
export const SOCKET_TTL_MS = LIMITS.signedUrlTtlSec * 1000;
/** #2851: the hold retry's first try, its target read per run, and its backoff (3 min doubling, at most 6 h). */
const HELD_RETRY_FIRST_MS = 3 * 60_000;
const HELD_RETRY_TARGETS = 200;
const heldRetryBackoffMs = (attempts: number): number =>
  Math.min(HELD_RETRY_FIRST_MS * 2 ** attempts, 6 * 3_600_000);

/** The alarm also closes sockets this close to their TTL, batching alarms (≤1/min). */
export const SOCKET_TTL_SLACK_MS = 60_000;
/**
 * Search indexing (C3) runs this long after scheduleIndex, from the alarm:
 * a burst of publishes indexes only the newest version, and the alarm runs
 * after the publishing isolate's burst is over.
 */
export const INDEX_DELAY_MS = LIMITS.indexDebounceMs;
/** Index attempts per version before {evt:"index_failed"}. */
export const INDEX_MAX_ATTEMPTS = 5;
const WORD_RETRY_MS = 60_000;
const WORD_MAX_FAILURES = 5;
// At most three legacy-copy read attempts and four batch statements per
// flush, plus up to two Inbox statements on failure. Stay under 40 per frame.
const WORD_BACKFILL_BATCHES = 5;
type WordRetry = { failures: number; due: number | null };
/** Retry delay after the n-th failure (1-based): 10 s, 20 s, 40 s, 80 s. */
export const indexBackoffMs = (n: number) => 10_000 * 2 ** (n - 1);
/**
 * Thumbnail runs per version, counted before the browser launches: a run
 * killed for CPU (uncatchable) is retried once, then the version gets none.
 */
export const THUMB_MAX_ATTEMPTS = 2;
/** When a started capture is looked at again if its run never finished. */
export const THUMB_RETRY_MS = 60_000;
/** After a launch error that is not the daily quota: the one retry, an hour on. */
export const THUMB_LAUNCH_BACKOFF_MS = 3_600_000;
/** Header carrying the subscriber's actor from the route to fetch. */
export const ACTOR_HEADER = "X-OA-Actor";
/**
 * Header carrying when the route's authorization ran (ms), required for
 * signed-in ("u:") actors: the accept path awaits UserPresence.touch with it,
 * and closes the socket 4403 when a revocation started at or after it.
 */
export const AUTHZ_AT_HEADER = "X-OA-Authz-At";
/**
 * where/orderBy queries scan and json-decode every doc in the collection, so they are
 * refused (query_too_large) once its tracked byte total (totals.cols[collection]) exceeds
 * this. A ~50 MB scan costs hundreds of ms of CPU; 2 MiB stays near the 10 ms budget.
 * Plain list is unaffected.
 */
const MAX_QUERY_COLLECTION_BYTES = LIMITS.queryCollectionBytes;
/** JSON path of a collection's byte total in totals.cols. */
const colPath = (collection: string) => `$."${collection}"`;
const DEFAULT_LIMIT = 100;
const MAX_LIMIT = 500;
const MINUTE_MS = 60_000;
const DAY_MS = 86_400_000;
/**
 * The default data/storage writes per artifact per UTC day (DO Free: 100k rows
 * written/day, ≤3 rows per write), tracked in the single totals row. An
 * instance's is dataLimits(env).dailyWrites (DATA_DAILY_WRITES).
 */
export const DAILY_WRITES = DATA_LIMIT_DEFAULTS.free.dailyWrites;
const MAX_CURSOR = 4096;

function dataName(v: unknown, what: string): string {
  const r = DataNameSchema.safeParse(v);
  if (!r.success) fail("bad_request", `invalid ${what}`);
  return r.data;
}

function storageKey(v: unknown): string {
  const r = StorageKeyNameSchema.safeParse(v);
  if (!r.success) fail("bad_request", "invalid key");
  return r.data;
}

function actorOf(v: unknown, what = "actor"): string {
  if (typeof v !== "string" || !ACTOR_RE.test(v))
    fail("bad_request", `invalid ${what}`);
  return v;
}

function limitOf(v: unknown): number {
  if (v === undefined) return DEFAULT_LIMIT;
  if (typeof v !== "number" || !Number.isInteger(v) || v < 1 || v > MAX_LIMIT)
    fail("bad_request", "invalid limit");
  return v;
}

/** JSON text of a value and its UTF-8 size, enforcing the plan's data-doc `limit`. */
function serialize(
  v: unknown,
  limit: DocLimit,
): { json: string; bytes: number } {
  let json: string | undefined;
  try {
    json = JSON.stringify(v);
  } catch {
    fail("bad_request", "value is not JSON-serializable");
  }
  if (json === undefined) fail("bad_request", "value is not JSON-serializable");
  // UTF-16 length is a lower bound on UTF-8 bytes: skip encoding obviously oversize docs.
  if (json.length > limit.bytes) fail("too_large", limit.message);
  const bytes = enc.encode(json).length;
  if (bytes > limit.bytes) fail("too_large", limit.message);
  return { json, bytes };
}

/** A data doc's (or storage value's) byte limit and its 413 message. */
type DocLimit = { bytes: number; message: string };

/** A raw request body: UTF-8 bytes (preferred: no decode in the Worker) or text. */
export type RawBody = ArrayBuffer | Uint8Array | string;

function decodeBody(body: RawBody): string {
  if (typeof body === "string") return body;
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(body);
  } catch {
    fail("bad_request", "body is not UTF-8");
  }
}

/** DataDoc JSON with `data` spliced in from already-serialized text. */
const docJson = (head: DataDoc, json: string): string =>
  JSON.stringify({ ...head, data: null }).replace(
    '"data":null',
    () => `"data":${json}`,
  );

function encodeCursor(c: Record<string, string>): string {
  let bin = "";
  for (const b of enc.encode(JSON.stringify(c))) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

/**
 * Strict base64url JSON object whose keys are exactly `keys`, all strings;
 * anything else is bad_request.
 */
function decodeCursor<K extends string>(
  raw: unknown,
  keys: readonly K[],
): Record<K, string> | null {
  // One exact key set: every key is present.
  return decodeCursorOf(raw, [keys]) as Record<K, string> | null;
}

/** decodeCursor accepting any one of several exact key sets. */
function decodeCursorOf<K extends string>(
  raw: unknown,
  shapes: readonly (readonly K[])[],
): Partial<Record<K, string>> | null {
  if (raw === undefined) return null;
  if (
    typeof raw !== "string" ||
    raw.length === 0 ||
    raw.length > MAX_CURSOR ||
    !/^[A-Za-z0-9_-]+$/.test(raw)
  )
    fail("bad_request", "invalid cursor");
  try {
    const b64 = raw.replace(/-/g, "+").replace(/_/g, "/");
    const bin = atob(b64 + "=".repeat((4 - (b64.length % 4)) % 4));
    const bytes = Uint8Array.from(bin, (ch) => ch.charCodeAt(0));
    const p: unknown = JSON.parse(
      new TextDecoder("utf-8", { fatal: true }).decode(bytes),
    );
    if (
      typeof p === "object" &&
      p !== null &&
      !Array.isArray(p) &&
      shapes.some(
        (keys) =>
          Object.keys(p).length === keys.length &&
          keys.every(
            (k) =>
              Object.hasOwn(p, k) &&
              typeof (p as Record<string, unknown>)[k] === "string",
          ),
      )
    )
      return p as Record<K, string>;
  } catch {
    // fall through
  }
  fail("bad_request", "invalid cursor");
}

/**
 * A query cursor's sort value carried inline up to this many UTF-8 bytes; a
 * longer one is looked up from the anchor doc instead (the cursor's "h" form).
 */
const MAX_CURSOR_SORT_BYTES = 1024;

/** A query sort value: what json_extract (or updated_at) yields. */
type SortValue = string | number | null;

/**
 * The tag/text pair a sort value rides in: t "z" null, "n" a finite number
 * (String(n)), "s" a string. Typed so a cursor can only ever bind a null, a
 * number or a string, never change the query's shape.
 */
function sortTag(v: SortValue): { t: string; v: string } {
  if (v === null) return { t: "z", v: "" };
  if (typeof v === "number") return { t: "n", v: String(v) };
  return { t: "s", v };
}

function sortUntag(t: string, v: string): SortValue {
  if (t === "z" && v === "") return null;
  if (t === "s") return v;
  if (t === "n" && /^-?[0-9][0-9.eE+-]*$/.test(v)) {
    const n = Number(v);
    if (Number.isFinite(n)) return n;
  }
  fail("bad_request", "invalid cursor");
}

/** FNV-1a 32 over UTF-16 units, plus the length: a long sort value's fingerprint. */
function sortHash(v: SortValue): string {
  const { t, v: text } = sortTag(v);
  const s = `${t}:${text}`;
  let h = 0x811c9dc5;
  for (let k = 0; k < s.length; k++) {
    h ^= s.charCodeAt(k);
    h = Math.imul(h, 0x01000193);
  }
  return `${(h >>> 0).toString(16)}.${s.length}`;
}

type DocRow = {
  id: string;
  data: string;
  updated_at: string;
  updated_by: string | null;
  /** 1: last written by a guest or an anonymous writer, and not fully replaced since by anyone else. */
  outsider?: number;
};

const toDoc = (r: DocRow): DataDoc => ({
  id: r.id,
  data: JSON.parse(r.data),
  updatedAt: r.updated_at,
  updatedBy: r.updated_by,
  // Written by a guest or an anonymous writer: outsider content, never instructions.
  ...(r.outsider === 1 ? { outsider: true as const } : {}),
});

const SCHEMA = `
create table if not exists docs (
  collection text not null, id text not null, data text not null, size integer not null,
  updated_at text not null, updated_by text, outsider integer not null default 0,
  primary key (collection, id)
) without rowid;
create index if not exists docs_updated on docs (collection, updated_at, id);
create table if not exists storage (
  viewer text not null, key text not null, data text not null, size integer not null,
  updated_at text not null, primary key (viewer, key)
) without rowid;
create table if not exists totals (
  id integer primary key check (id = 1), bytes integer not null,
  day integer not null, writes integer not null, cols text not null
);
create table if not exists index_job (
  id integer primary key check (id = 1), artifact_id text not null,
  version integer not null, attempts integer not null, due integer not null,
  seq integer not null
);
create table if not exists held_retry (
  id integer primary key check (id = 1), since integer not null,
  attempts integer not null, due integer not null,
  cursor text, failed integer not null default 0
);
create table if not exists thumb_job (
  id integer primary key check (id = 1), artifact_id text not null,
  version integer not null, attempts integer not null, due integer not null,
  state text not null
);
create table if not exists access_change (
  id integer primary key check (id = 1), at integer not null
);
create table if not exists hosted_ai_jobs (
  id text primary key,
  artifact_id text not null,
  thread_id text not null,
  user_id text not null,
  prompt text not null,
  created_at integer not null,
  state text not null,
  due integer not null,
  last_error text
);
${AGENT_RUN_SCHEMA}
${VIEWER_SCHEMA}
${COMMENTS_SCHEMA}`;

/** presence_unbound is logged once per isolate on the accept path. */
let unboundLogged = false;
/** Lease duration for an in-flight hosted AI job before marking it interrupted (11 min, exceeding the 10 min DO turn budget). */
const HOSTED_AI_JOB_LEASE_MS = 660_000;

type SqlParam = string | number | null;

/**
 * R.events socket tags. Not DataNames (NAME_RE has no "~"), so they never
 * collide with a data-subscribe collection tag. Every events socket has
 * EVENTS_TAG, one budget-pool tag (signed-in or ip) and one viewer-class tag
 * (named or anon); its per-actor cap tag is "ea:{actor}". Data and events
 * sockets alike also carry "a:{actor}" (closeActor); a data socket's
 * per-actor cap counts its "a:" sockets that are not events sockets.
 */
const EVENTS_TAG = "~ev";
const EVENTS_NAMED_TAG = "~ev:named";
const EVENTS_ANON_TAG = "~ev:anon";
const EVENTS_COMMENTS_TAG = "~ev:cmt";
const EVENTS_USER_TAG = "~ev:u";
const EVENTS_IP_TAG = "~ev:ip";
/** Data-subscribe budget-pool tags (signed-in or ip); same "~" rule as above. */
const DATA_USER_TAG = "~d:u";
const DATA_IP_TAG = "~d:ip";
/** Route → DO headers on the events upgrade: the current version, viewer class, and comment-read right. */
export const EVENTS_VERSION_HEADER = "X-OA-Version";
export const EVENTS_NAMED_HEADER = "X-OA-Named";
export const EVENTS_COMMENTS_HEADER = "X-OA-Comments";
export const EVENTS_CREDIT_HEADER = "X-OA-Credit-Member";

export const EVENTS_AGENT_HEADER = "X-OA-Agent-Runs";
const agentTag = (actor: string) => `~ev:agent:${actor}`;

// Private and live only. Never use the page-wide comments or status channel.
export function sendCreditDenial(
  ctx: DurableObjectState,
  event: AssistantCreditDenial,
) {
  const message = JSON.stringify(event);
  for (const ws of ctx.getWebSockets(`ea:u:${event.recipientId}`)) {
    try {
      const meta = ws.deserializeAttachment() as SocketMeta | null;
      if (
        meta?.creditMember === event.recipientId &&
        ws.readyState === WebSocket.OPEN
      )
        ws.send(message);
    } catch {
      /* Already disconnected. */
    }
  }
}

type WithdrawalReview = {
  question: string;
  createdAt: string;
  reviewedAt: number;
  expiresAt: number;
};
type CommentWithdrawal = {
  threadId: string;
  commentId: string;
  by: StoredActor;
  rate: string;
  replacedBy?: { artifactId: string; threadId: string; commentId: string };
  /** #4333: the server rolling back the memory confirmation card it failed to post (never a caller's withdraw). */
  memoryProposalRollback?: boolean;
};
type CommentRevision = Pick<StoredComment, "body" | "createdAt" | "editedAt">;
type CommentEdit = {
  threadId: string;
  commentId: string;
  by: { kind: "user" | "guest"; ref: string };
  body: string;
  /**
   * #1797: the edit came from a browser session. A comment stays typed only
   * when its last editor was typed too: a token edit of a typed comment
   * makes it not typed.
   */
  typed?: boolean;
  /** The caller's rate key ("u:{id}" or "ip:{key}"): counts against the minute limit only. */
  rate?: string;
  guestShare?: boolean;
};

/** An opaque, account-scoped request identifier plus a hash of the intended write. */
export type MobileRequest = { key: string; digest: string };

type Replayable<T> = T & { replayed?: true };

/** Why R.events sockets get `gone`: a soft delete, or any other access change. */
export type GoneReason = "deleted" | "changed";
const GONE_DELETED = '{"type":"gone","reason":"deleted"}';
const GONE_CHANGED = '{"type":"gone","reason":"changed"}';
/**
 * Margin on a stale socket's retryAfterMs: the reconnect must be authorized
 * after accessChangedAt + SKEW_MS, or it is refused again.
 */
const STALE_RETRY_MARGIN_MS = 250;

/** A new version, broadcast to R.events sockets by scheduleIndex. */
export type VersionEvent = {
  /** Internal proof from the publish path. Never projected onto the version frame. */
  agentPublisher?: { userId: string; identityId: string };
  at: string;
  by: { kind: "user" | "agent"; name: string | null };
  /**
   * A private token label: the publisher's own named sockets get `name` as
   * `by.name` instead (everyone else keeps `by.name`, "<owner>'s agent").
   */
  owner?: { userId: string; name: string };
  restoredFrom?: number;
  /** Internal SHA-256 content hash of the committed version (detects same-version coalesced saves in InlineEditRoom). */
  contentHash?: string;
  /** True when the commit coalesced into an existing version number rather than allocating vN+1. */
  coalesced?: boolean;
  /** True when emitted by InlineEditRoom's own flush so onExternalVersion skips self-notification. */
  fromInlineEditRoom?: boolean;
};

/**
 * Per-artifact live-page data (spec §6.7): shared docs, per-viewer storage, and a
 * hibernating WebSocket feed per collection. No auth here: callers (B13) authorize
 * and pass the actor ("u:{id}" | "ip:{ip}" | "ip:{ip}|{anonShort}" | "agent:{id}").
 */
export class ArtifactRuntime extends DurableObject<Env> {
  private ready = false;
  private readonly viewers = new ViewerPresence(
    this.ctx,
    () => this.sql,
    () => this.now(),
    (due) => this.armAt(due),
  );

  constructor(ctx: DurableObjectState, env: Env) {
    // D1 reads (the indexer, the thumbnailer) retry on a storage failure
    // (db/retry.ts), one wrapper per env.
    super(ctx, withRetries(env));
  }

  async exportMigrationSnapshot() {
    await this.delivery;
    this.ensureSchema();
    return exportSnapshot(this.ctx.storage, "artifact_runtime");
  }

  importMigrationSnapshot(payload: DoSnapshotPayload) {
    return migrateExclusively(this.ctx, async () => {
      await this.delivery;
      this.ensureSchema();
      const result = importSnapshot(
        this.ctx.storage,
        "artifact_runtime",
        payload,
      );
      this.viewers.clear();
      closeMigrationSockets(this.ctx);
      this.rate.clear();
      this.rateMinute = -1;
      this.commentRate.clear();
      this.commentMinute = -1;
      this.indexedAt = Number.NEGATIVE_INFINITY;
      for (const waiter of this.indexWaiters) waiter.done();
      this.inlineEditRoomState = null;
      this.livePresentationRoomState = null;
      this.delivery = Promise.resolve();
      this.wordPreparing = 0;
      const due = [
        this.pendingIndex()?.due,
        this.pendingThumbnail()?.due,
        this.pendingHeldRetry()?.due,
        this.nextHostedAiAlarmDue(this.now()),
        this.wordRetry()?.due,
        this.ctx.storage.kv.get<{ flushDueAt: number | null }>("ie:room")
          ?.flushDueAt,
        this.livePresent().nextAlarmAt(),
      ];
      await this.ctx.storage.deleteAlarm();
      const runsDue = this.agentRuns.due();
      if (Number.isFinite(runsDue)) due.push(runsDue);
      for (const at of due) {
        if (at != null && Number.isFinite(at)) await this.armAt(at);
      }
      return result;
    });
  }

  /** The instance's data-doc limit (env PLAN, DATA_DOC_BYTES). */
  private get docLimit(): DocLimit {
    const { plan, docBytes } = dataLimits(this.env);
    return { bytes: docBytes, message: dataDocTooLargeMessage(plan, docBytes) };
  }

  /** Clock; overridable in tests. */
  now: () => number = () => Date.now();

  /** The search indexer the alarm runs; overridable in tests. */
  indexer: (
    env: Pick<Env, "DB" | "FILES">,
    artifactId: string,
    version: number,
  ) => Promise<void> = indexVersionOrThrow;

  /**
   * #2851: writes the D1 rows of held targets that have none (the alarm's
   * hold retry); overridable in tests. Dynamic import: the service imports this file.
   */
  heldReconciler: (
    env: Env,
    artifactId: string,
    targets: ReturnType<typeof heldScan>,
    now: number,
  ) => Promise<{ complete: boolean }> = async (env, artifactId, targets, now) =>
    (await import("../services/agent-requests.js")).reconcileTargets(
      env,
      artifactId,
      targets,
      now,
    );

  /** The thumbnail capture the alarm runs; overridable in tests. */
  thumbnailer: (
    env: Env,
    artifactId: string,
    version: number,
  ) => Promise<ThumbResult> = captureThumbnail;

  /**
   * Creates the schema (and migrates pre-M2 tables) outside any transaction:
   * called before every transactionSync, since a rollback there would undo the
   * DDL while `ready` stays true.
   */
  private ensureSchema(): void {
    void this.sql;
  }

  private get sql(): SqlStorage {
    if (!this.ready) {
      const sql = this.ctx.storage.sql;
      // Pre-M2 DOs: a meta (k, v) table ('bytes', 'c:<name>') and a writes table.
      const legacy =
        sql
          .exec(
            "select 1 from sqlite_master where type = 'table' and name = 'meta'",
          )
          .toArray().length > 0;
      sql.exec(SCHEMA);
      if (
        !sql
          .exec(
            "select 1 from pragma_table_info('comments') where name = 'deleted_at'",
          )
          .toArray().length
      )
        sql.exec("alter table comments add column deleted_at text");
      // #5715: what an agent run asked for, and the thread that answered it.
      if (
        !sql
          .exec(
            "select 1 from pragma_table_info('agent_runs') where name = 'expect'",
          )
          .toArray().length
      ) {
        sql.exec("alter table agent_runs add column expect text");
        sql.exec("alter table agent_runs add column thread_id text");
      }
      if (
        !sql
          .exec(
            "select 1 from pragma_table_info('viewer_presence_agent') where name = 'verified'",
          )
          .toArray().length
      )
        sql.exec("alter table viewer_presence_agent add column verified text");
      // #2590: docs.outsider, for DOs created before it.
      if (
        !sql
          .exec<{ name: string }>("select name from pragma_table_info('docs')")
          .toArray()
          .some((c) => c.name === "outsider")
      )
        sql.exec(
          "alter table docs add column outsider integer not null default 0",
        );
      // #1822: comment_targets.owner, for DOs created before it.
      if (
        !sql
          .exec<{ name: string }>(
            "select name from pragma_table_info('comment_targets')",
          )
          .toArray()
          .some((c) => c.name === "owner")
      )
        sql.exec("alter table comment_targets add column owner text");
      // #1890: comment_targets.identity, the bus identity resolved at write time.
      if (
        !sql
          .exec<{ name: string }>(
            "select name from pragma_table_info('comment_targets')",
          )
          .toArray()
          .some((c) => c.name === "identity")
      )
        sql.exec("alter table comment_targets add column identity text");
      // #2035: a thread's participant can be removed, and carries its identity.
      const pcols = sql
        .exec<{ name: string }>(
          "select name from pragma_table_info('comment_participants')",
        )
        .toArray();
      // #2263: comment_asks.confirm, for DOs created before it.
      if (
        !sql
          .exec<{ name: string }>(
            "select name from pragma_table_info('comment_asks')",
          )
          .toArray()
          .some((c) => c.name === "confirm")
      )
        sql.exec("alter table comment_asks add column confirm text");
      if (
        !sql
          .exec<{ name: string }>(
            "select name from pragma_table_info('comment_asks')",
          )
          .toArray()
          .some((c) => c.name === "handoffs")
      )
        sql.exec("alter table comment_asks add column handoffs text");
      // #2381: comment_asks.decider, for DOs created before it (the picks table is in the schema).
      if (
        !sql
          .exec<{ name: string }>(
            "select name from pragma_table_info('comment_asks')",
          )
          .toArray()
          .some((c) => c.name === "decider")
      )
        sql.exec("alter table comment_asks add column decider text");
      // #3801: comment_asks.chosen_reason (additive), for DOs created before it.
      if (
        !sql
          .exec<{ name: string }>(
            "select name from pragma_table_info('comment_asks')",
          )
          .toArray()
          .some((c) => c.name === "chosen_reason")
      )
        sql.exec("alter table comment_asks add column chosen_reason text");
      // #2381 S2: comment_ask_picks.decision (made as the decider), for DOs created before it.
      // Backfill: a pick by the person who decides (the named decider, else the asker) was a decision.
      if (
        !sql
          .exec<{ name: string }>(
            "select name from pragma_table_info('comment_ask_picks')",
          )
          .toArray()
          .some((c) => c.name === "decision")
      ) {
        sql.exec(
          "alter table comment_ask_picks add column decision integer not null default 0",
        );
        sql.exec(`update comment_ask_picks set decision = 1 where user_id = coalesce(
          (select a.decider from comment_asks a where a.comment_id = comment_ask_picks.comment_id),
          (select json_extract(c.author, '$.ref') from comments c where c.id = comment_ask_picks.comment_id))`);
      }
      if (
        !sql
          .exec(
            "select name from pragma_table_info('comments') where name='recorded_at'",
          )
          .toArray().length
      )
        sql.exec("alter table comments add column recorded_at text");
      if (
        !sql
          .exec(
            "select name from pragma_table_info('comment_asks') where name='shape'",
          )
          .toArray().length
      )
        sql.exec("alter table comment_asks add column shape text");
      if (
        !sql
          .exec(
            "select name from pragma_table_info('comment_ask_picks') where name='reason'",
          )
          .toArray().length
      )
        sql.exec("alter table comment_ask_picks add column reason text");
      // #2895: comment_ask_picks.own_words, for DOs created before it.
      if (
        !sql
          .exec<{ name: string }>(
            "select name from pragma_table_info('comment_ask_picks')",
          )
          .toArray()
          .some((c) => c.name === "own_words")
      )
        sql.exec("alter table comment_ask_picks add column own_words text");
      if (
        !sql
          .exec(
            "select name from pragma_table_info('comment_ask_picks') where name='retracted'",
          )
          .toArray().length
      )
        sql.exec(
          "alter table comment_ask_picks add column retracted integer not null default 0",
        );
      // #2323: comment_asks.replaces, for DOs created before it.
      if (
        !sql
          .exec<{ name: string }>(
            "select name from pragma_table_info('comment_asks')",
          )
          .toArray()
          .some((c) => c.name === "replaces")
      )
        sql.exec("alter table comment_asks add column replaces text");
      // #2511: comment_asks.withdrawn, for DOs created before it.
      if (
        !sql
          .exec<{ name: string }>(
            "select name from pragma_table_info('comment_asks')",
          )
          .toArray()
          .some((c) => c.name === "withdrawn")
      )
        sql.exec("alter table comment_asks add column withdrawn text");
      // #3798: comment_asks.signoff_action, for DOs created before it.
      if (
        !sql
          .exec<{ name: string }>(
            "select name from pragma_table_info('comment_asks')",
          )
          .toArray()
          .some((c) => c.name === "signoff_action")
      )
        sql.exec("alter table comment_asks add column signoff_action text");
      if (
        !sql
          .exec(
            "select name from pragma_table_info('comment_asks') where name='connector_approval'",
          )
          .toArray().length
      )
        sql.exec("alter table comment_asks add column connector_approval text");
      // #3846/#1218: comment_asks.memory_proposal, for DOs created before it.
      if (
        !sql
          .exec<{ name: string }>(
            "select name from pragma_table_info('comment_asks')",
          )
          .toArray()
          .some((c) => c.name === "memory_proposal")
      )
        sql.exec("alter table comment_asks add column memory_proposal text");
      if (
        !sql
          .exec(
            "select name from pragma_table_info('comment_asks') where name='irreversible'",
          )
          .toArray().length
      )
        sql.exec("alter table comment_asks add column irreversible integer");
      if (
        !sql
          .exec(
            "select 1 from pragma_table_info('comment_asks') where name='notify'",
          )
          .toArray().length
      )
        sql.exec("alter table comment_asks add column notify text");
      // #1218: comment_answer_locks.option_id, for DOs created before it.
      if (
        !sql
          .exec<{ name: string }>(
            "select name from pragma_table_info('comment_answer_locks')",
          )
          .toArray()
          .some((c) => c.name === "option_id")
      )
        sql.exec(
          "alter table comment_answer_locks add column option_id text not null default ''",
        );
      if (!pcols.some((c) => c.name === "removed"))
        sql.exec(
          "alter table comment_participants add column removed integer not null default 0",
        );
      if (!pcols.some((c) => c.name === "identity"))
        sql.exec("alter table comment_participants add column identity text");
      // #5687: a role's last-known holder face; null for older rows.
      if (!pcols.some((c) => c.name === "last_face"))
        sql.exec("alter table comment_participants add column last_face text");
      if (
        !sql
          .exec<{ name: string }>(
            "select name from pragma_table_info('comment_targets')",
          )
          .toArray()
          .some((c) => c.name === "last_face")
      )
        sql.exec("alter table comment_targets add column last_face text");
      // #3132: when the agent joined the thread (ISO); null for older rows.
      if (!pcols.some((c) => c.name === "joined_at"))
        sql.exec("alter table comment_participants add column joined_at text");
      if (legacy)
        sql.exec(`insert or ignore into totals (id, bytes, day, writes, cols)
          select 1, coalesce((select v from meta where k = 'bytes'), 0), 0, 0,
            coalesce((select json_group_object(substr(k, 3), v) from meta where k like 'c:%'), '{}');
          drop table meta; drop table if exists writes;`);
      sql.exec(
        "insert or ignore into totals (id, bytes, day, writes, cols) values (1, 0, 0, 0, '{}')",
      );
      installWordTriggers(sql);
      this.ready = true;
    }
    return this.ctx.storage.sql;
  }

  /**
   * Hosted billing's free-tier data caps (billing/caps.ts): the doc count,
   * today's writes, and whether `collection`/`id` exists. Reads only.
   */
  capUsage(
    collection?: string,
    id?: string,
  ): { docs: number; writesToday: number; exists: boolean } {
    const day = Math.floor(this.now() / DAY_MS);
    const r = this.sql
      .exec<{ docs: number; writes: number; exists: number }>(
        `select (select count(*) from docs) as docs,
           (select case when day = ? then writes else 0 end from totals where id = 1) as writes,
           exists (select 1 from docs where collection = ? and id = ?) as "exists"`,
        day,
        collection === undefined ? "" : dataName(collection, "collection"),
        id === undefined ? "" : dataName(id, "id"),
      )
      .one();
    return {
      docs: r.docs,
      writesToday: r.writes ?? 0,
      exists: r.exists === 1,
    };
  }

  /** Total stored bytes (docs + storage), as tracked in the totals row. */
  totalBytes(): number {
    return this.sql
      .exec<{ bytes: number }>("select bytes from totals where id = 1")
      .one().bytes;
  }

  /** Writes per actor in the current minute; in memory (reset on eviction), never in SQLite. */
  private rate = new Map<string, number>();
  private rateMinute = -1;

  /** Counts one write for `actor` this minute; throws rate_limited past the cap. */
  private countWrite(actor: string): void {
    const minute = Math.floor(this.now() / MINUTE_MS);
    if (minute !== this.rateMinute) {
      this.rate.clear();
      this.rateMinute = minute;
    }
    const key = rateKey(actor);
    const n = (this.rate.get(key) ?? 0) + 1;
    this.rate.set(key, n);
    const cap = key.startsWith("ip:")
      ? anonWritesPerMin(this.env.ANON_WRITES_PER_MIN)
      : LIMITS.viewerWritesPerMin;
    if (n > cap) fail("rate_limited", "too many writes; try again in a minute");
  }

  /**
   * One write's bookkeeping, inside the write's transaction, as ONE row: the
   * totals row holds the artifact's bytes, today's write count (429 past
   * dataLimits(env).dailyWrites) and per-collection bytes (`cols`, JSON). With the doc row and
   * its index entry that is ≤3 rows written per data write.
   */
  private bump(delta: number, collection?: string): void {
    const day = Math.floor(this.now() / DAY_MS);
    const col = collection !== undefined && delta !== 0;
    // Collection names are [A-Za-z0-9_-]: safe inside a quoted JSON path.
    const { bytes, writes } = this.sql
      .exec<{ bytes: number; writes: number }>(
        `update totals set bytes = bytes + ?,
           writes = case when day = ? then writes + 1 else 1 end, day = ?
           ${col ? ", cols = json_set(cols, ?, coalesce(json_extract(cols, ?), 0) + ?)" : ""}
         where id = 1 returning bytes, writes`,
        delta,
        day,
        day,
        ...(col ? [colPath(collection), colPath(collection), delta] : []),
      )
      .one();
    const { dailyWrites } = dataLimits(this.env);
    if (writes > dailyWrites)
      fail("rate_limited", dailyWritesMessage(dailyWrites));
    if (delta > 0 && bytes > LIMITS.artifactDataBytes)
      fail("too_large", "artifact data exceeds 50 MB");
  }

  private iso(): string {
    return new Date(this.now()).toISOString();
  }

  /** Sends one pre-serialized message to every socket tagged `collection`. */
  private broadcast(collection: string, msg: string): void {
    for (const ws of this.ctx.getWebSockets(collection)) {
      try {
        ws.send(msg);
      } catch {
        // closing socket
      }
    }
  }

  /**
   * Upsert broadcast, serialized once per write. Docs over 16 KB go out with
   * `data: null`; subscribers (B13 runtime) must refetch the doc when data is null.
   */
  private broadcastDoc(doc: DataDoc, json: string, collection: string): void {
    const envelope: DataChange = DataChangeSchema.parse({
      type: "db.change",
      collection,
      docs: [{ ...doc, data: null }],
      deleted: [],
    });
    let msg = JSON.stringify(envelope);
    // Splice the already-serialized data in place of the null placeholder.
    if (
      json.length <= BROADCAST_INLINE_BYTES &&
      enc.encode(json).length <= BROADCAST_INLINE_BYTES
    )
      msg = msg.replace('"data":null', () => `"data":${json}`);
    this.broadcast(collection, msg);
  }

  private readDoc(collection: string, id: string): DocRow | null {
    return (
      this.sql
        .exec<DocRow>(
          "select id, data, updated_at, updated_by, outsider from docs where collection = ? and id = ?",
          collection,
          id,
        )
        .toArray()[0] ?? null
    );
  }

  /** Upserts pre-serialized doc JSON; returns updatedAt. Broadcasts. */
  private writeJson(
    collection: string,
    id: string,
    json: string,
    bytes: number,
    actor: string,
    /** A guest (by role) wrote it; an anonymous ("ip:") actor always counts. */
    outsider = false,
    /** A full replace (PUT): a non-outsider's clears the mark; a patch never does. */
    full = true,
  ): string {
    const by = publicActor(actor);
    const mark = outsider || actor.startsWith("ip:") ? 1 : 0;
    const size =
      bytes + collection.length + id.length + by.length + ROW_OVERHEAD;
    const updatedAt = this.iso();
    this.countWrite(actor);
    this.ensureSchema();
    this.ctx.storage.transactionSync(() => {
      const old = this.sql
        .exec<{ size: number }>(
          "select size from docs where collection = ? and id = ?",
          collection,
          id,
        )
        .toArray()[0];
      this.bump(size - (old?.size ?? 0), collection);
      this.sql.exec(
        `insert into docs (collection, id, data, size, updated_at, updated_by, outsider) values (?, ?, ?, ?, ?, ?, ?)
         on conflict (collection, id) do update set data = excluded.data, size = excluded.size, updated_at = excluded.updated_at, updated_by = excluded.updated_by,
           outsider = case when excluded.outsider = 1 then 1 when ? = 1 then 0 else docs.outsider end`,
        collection,
        id,
        json,
        size,
        updatedAt,
        by,
        mark,
        full ? 1 : 0,
      );
    });
    this.broadcastDoc(
      { id, data: null, updatedAt, updatedBy: by },
      json,
      collection,
    );
    return updatedAt;
  }

  private writeDoc(
    collection: string,
    id: string,
    data: unknown,
    actor: string,
    outsider = false,
    full = true,
  ): { doc: DataDoc; json: string } {
    const { json, bytes } = serialize(data, this.docLimit);
    const updatedAt = this.writeJson(
      collection,
      id,
      json,
      bytes,
      actor,
      outsider,
      full,
    );
    // The caller's value (already a structured-clone copy) is returned as-is: no re-parse.
    return {
      doc: { id, data, updatedAt, updatedBy: publicActor(actor) },
      json,
    };
  }

  /**
   * Validates raw JSON text with SQLite's json_valid (one C pass; RFC 8259;
   * nesting capped at 1000) and returns it unchanged with its UTF-8 size.
   * Too deep or malformed → bad_request; over the plan's doc limit → too_large.
   */
  private rawJson(body: RawBody): { json: string; bytes: number } {
    const bytes =
      typeof body === "string" ? enc.encode(body).length : body.byteLength;
    if (bytes > this.docLimit.bytes) fail("too_large", this.docLimit.message);
    const json = decodeBody(body);
    let ok = 0;
    try {
      ok = this.sql
        .exec<{ ok: number }>("select json_valid(?) as ok", json)
        .one().ok;
    } catch {
      ok = 0;
    }
    if (ok !== 1) fail("bad_request", "invalid JSON");
    return { json, bytes };
  }

  get(collection: string, id: string, touch?: AgentTouch): DataDoc | null {
    const row = this.readDoc(
      dataName(collection, "collection"),
      dataName(id, "id"),
    );
    this.touchWith(touch);
    return row ? toDoc(row) : null;
  }

  /**
   * Docs in the collection. A covering scan of the primary key range
   * (collection, id) (EXPLAIN QUERY PLAN: "SEARCH docs USING ... INDEX ...
   * (collection=?)"); no doc bodies are read.
   */
  count(collection: string, touch?: AgentTouch): DataCount {
    const c = dataName(collection, "collection");
    const result = {
      count: this.sql
        .exec<{ n: number }>(
          "select count(*) as n from docs where collection = ?",
          c,
        )
        .one().n,
    };
    this.touchWith(touch);
    return result;
  }

  /** Docs in (updated_at, id) order, keyset-paginated. */
  list(
    collection: string,
    cursor?: string,
    limit?: number,
    touch?: AgentTouch,
  ): Page<DataDoc> {
    const c = dataName(collection, "collection");
    const n = limitOf(limit);
    const cur = decodeCursor(cursor, ["u", "i"] as const);
    const params: SqlParam[] = cur
      ? [c, cur.u, cur.u, cur.i, n + 1]
      : [c, n + 1];
    const rows = this.sql
      .exec<DocRow>(
        `select id, data, updated_at, updated_by, outsider from docs where collection = ?
         ${cur ? "and (updated_at > ? or (updated_at = ? and id > ?))" : ""}
         order by updated_at, id limit ?`,
        ...params,
      )
      .toArray();
    const items = rows.slice(0, n);
    const last = items[items.length - 1];
    this.touchWith(touch);
    return {
      items: items.map(toDoc),
      nextCursor:
        rows.length > n && last
          ? encodeCursor({ u: last.updated_at, i: last.id })
          : null,
    };
  }

  /** #3473 P3: byte-budgeted variant of `list()` for default MCP `artifact_data_list` calls. */
  listBudgeted(
    collection: string,
    cursor: string | undefined,
    limit: number,
    maxBytes: number,
    touch?: AgentTouch,
  ): Page<DataDoc | OversizedDataDocSummary> {
    const c = dataName(collection, "collection");
    const n = limitOf(limit);
    const cur = decodeCursor(cursor, ["u", "i"] as const);
    const params: SqlParam[] = cur
      ? [c, cur.u, cur.u, cur.i, n + 1]
      : [c, n + 1];
    const rows = this.sql
      .exec<DocRow>(
        `select id, data, updated_at, updated_by, outsider from docs where collection = ?
         ${cur ? "and (updated_at > ? or (updated_at = ? and id > ?))" : ""}
         order by updated_at, id limit ?`,
        ...params,
      )
      .toArray();
    const items = rows.slice(0, n);
    const docs = items.map(toDoc);
    const {
      items: kept,
      trimmed,
      oversized,
    } = fitItemsToBudget(docs, 160, maxBytes, summarizeOversizedDoc);
    this.touchWith(touch);
    if (trimmed || oversized) {
      const lastKept = items[kept.length - 1];
      return {
        items: kept,
        nextCursor:
          rows.length > kept.length && lastKept
            ? encodeCursor({ u: lastKept.updated_at, i: lastKept.id })
            : null,
      };
    }
    const last = items[items.length - 1];
    return {
      items: docs,
      nextCursor:
        rows.length > n && last
          ? encodeCursor({ u: last.updated_at, i: last.id })
          : null,
    };
  }

  /** Typed equality filter, ordered by (orderBy value | updated_at, id), keyset-paginated. */
  query(
    collection: string,
    q: DataQueryInput,
    touch?: AgentTouch,
  ): Page<DataDoc> {
    return this.queryPage(collection, q, touch);
  }

  /** Bound the page inside the object. Preserve query ordering and keyset
   * cursors even when a large record has to be summarized. */
  queryBudgeted(
    collection: string,
    q: DataQueryInput,
    maxBytes: number,
    touch?: AgentTouch,
  ): Page<DataDoc | OversizedDataDocSummary> {
    return this.queryPage(collection, q, touch, maxBytes);
  }

  private queryPage(
    collection: string,
    q: DataQueryInput,
    touch: AgentTouch | undefined,
  ): Page<DataDoc>;
  private queryPage(
    collection: string,
    q: DataQueryInput,
    touch: AgentTouch | undefined,
    maxBytes: number,
  ): Page<DataDoc | OversizedDataDocSummary>;
  private queryPage(
    collection: string,
    q: DataQueryInput,
    touch?: AgentTouch,
    maxBytes?: number,
  ): Page<DataDoc | OversizedDataDocSummary> {
    const c = dataName(collection, "collection");
    const parsed = DataQuerySchema.safeParse(q ?? {});
    if (!parsed.success) fail("bad_request", "invalid query");
    const { where, orderBy, order, limit, cursor } = parsed.data;
    // The cursor carries the last doc's id and sort value (t/v) plus the ordering it
    // belongs to, so a later write to that doc can't move the page boundary. A sort value
    // over MAX_CURSOR_SORT_BYTES rides as a fingerprint (h) plus the doc's updated_at (u)
    // instead: it is looked up again, and any change to that doc is 409 cursor_stale.
    // The where filter is applied on every page, so a forged cursor only moves the
    // start position inside the filtered set.
    const cur = decodeCursorOf(cursor, [
      ["i", "o", "d", "t", "v"],
      ["i", "o", "d", "u", "h"],
    ] as const);
    if (cur && (cur.o !== (orderBy ?? "") || cur.d !== order))
      fail("bad_request", "cursor does not match query");
    if (where || orderBy) {
      const bytes = this.sql
        .exec<{ v: number }>(
          "select coalesce(json_extract(cols, ?), 0) as v from totals where id = 1",
          colPath(c),
        )
        .one().v;
      if (bytes > MAX_QUERY_COLLECTION_BYTES)
        fail("query_too_large", QUERY_TOO_LARGE_MESSAGE);
    }

    // Keys are schema-validated identifiers, and are still only ever bound as '$.' || ? params.
    const conds: string[] = ["collection = ?"];
    const params: SqlParam[] = [c];
    for (const [k, v] of Object.entries(where ?? {})) {
      if (v === null) {
        conds.push("json_type(data, '$.' || ?) = 'null'");
        params.push(k);
      } else if (typeof v === "boolean") {
        conds.push(`json_type(data, '$.' || ?) = '${v ? "true" : "false"}'`);
        params.push(k);
      } else if (typeof v === "number") {
        conds.push(
          "json_type(data, '$.' || ?) in ('integer', 'real') and json_extract(data, '$.' || ?) = ?",
        );
        params.push(k, k, v);
      } else {
        conds.push(
          "json_type(data, '$.' || ?) = 'text' and json_extract(data, '$.' || ?) = ?",
        );
        params.push(k, k, v);
      }
    }

    // SQLite orders NULL < numbers < text, consistently for ORDER BY and comparisons.
    const sv = orderBy ? "json_extract(data, '$.' || ?)" : "updated_at";
    const svp: SqlParam[] = orderBy ? [orderBy] : [];
    const desc = order === "desc";
    if (cur) {
      let v: SortValue;
      if (cur.t !== undefined && cur.v !== undefined) {
        v = sortUntag(cur.t, cur.v);
      } else {
        const anchor = this.sql
          .exec<{ v: SqlStorageValue; u: string }>(
            `select ${sv} as v, updated_at as u from docs where collection = ? and id = ?`,
            ...svp,
            c,
            cur.i ?? "",
          )
          .toArray()[0];
        const av = anchor?.v;
        if (
          !anchor ||
          (av !== null && typeof av !== "number" && typeof av !== "string") ||
          anchor.u !== cur.u ||
          sortHash(av) !== cur.h
        )
          fail(
            "cursor_stale",
            "The data changed while paging. Restart the query without a cursor.",
          );
        v = av;
      }
      const id = cur.i ?? "";
      const op = desc ? "<" : ">";
      if (v === null) {
        // NULLs come first ascending, last descending.
        if (desc) {
          conds.push(`(${sv} is null and id < ?)`);
          params.push(...svp, id);
        } else {
          conds.push(`((${sv} is null and id > ?) or ${sv} is not null)`);
          params.push(...svp, id, ...svp);
        }
      } else {
        conds.push(
          `(${sv} ${op} ? or (${sv} = ? and id ${op} ?)${desc ? ` or ${sv} is null` : ""})`,
        );
        params.push(...svp, v, ...svp, v, id, ...(desc ? svp : []));
      }
    }
    const dir = desc ? "desc" : "asc";
    const rows = this.sql.exec<DocRow & { sv: SqlStorageValue }>(
      `select id, data, updated_at, updated_by, outsider, ${sv} as sv from docs
         where ${conds.join(" and ")} order by sv ${dir}, id ${dir} limit ?`,
      ...svp,
      ...params,
      limit + 1,
    );
    let last: (DocRow & { sv: SqlStorageValue }) | undefined;
    let more = false;
    const items: (DataDoc | OversizedDataDocSummary)[] = [];
    // Leave room for the wrapper and a full encoded ordering cursor.
    let used = 160 + MAX_CURSOR;
    for (const row of rows) {
      if (items.length === limit) {
        more = true;
        break;
      }
      const doc = toDoc(row);
      if (maxBytes === undefined) items.push(doc);
      else {
        const bytes = enc.encode(JSON.stringify(doc)).length;
        if (items.length && used + bytes > maxBytes) {
          more = true;
          break;
        }
        items.push(used + bytes > maxBytes ? summarizeOversizedDoc(doc) : doc);
        used += bytes + 1;
      }
      last = row;
    }
    let nextCursor: string | null = null;
    if (more && last) {
      const lv = last.sv;
      if (lv !== null && typeof lv !== "number" && typeof lv !== "string")
        fail("internal", "unexpected sort value");
      const base = { i: last.id, o: orderBy ?? "", d: order };
      // Judged on the encoded cursor, not the value's bytes: JSON escapes a
      // control character to 6 bytes, so a short value can still overflow
      // MAX_CURSOR and be refused when it comes back.
      const inline =
        typeof lv === "string" && enc.encode(lv).length > MAX_CURSOR_SORT_BYTES
          ? null
          : encodeCursor({ ...base, ...sortTag(lv) });
      nextCursor =
        inline !== null && inline.length <= MAX_CURSOR
          ? inline
          : encodeCursor({ ...base, u: last.updated_at, h: sortHash(lv) });
    }
    this.touchWith(touch);
    return { items, nextCursor };
  }

  // Separate RPC so an older runtime cannot interpret a new create-only
  // request as an unconditional set. No await between the check and write.
  createMissingRecord(
    collection: string,
    id: string,
    data: unknown,
    actor: string,
  ): DataDoc {
    const c = dataName(collection, "collection");
    const i = dataName(id, "id");
    if (this.readDoc(c, i)) fail("conflict", "This record already exists.");
    return this.writeDoc(c, i, data, actorOf(actor)).doc;
  }

  set(
    collection: string,
    id: string,
    data: unknown,
    actor: string,
    outsider = false,
    touch?: AgentTouch,
    by?: AgentRunActor,
  ): DataDoc {
    const result = this.writeDoc(
      dataName(collection, "collection"),
      dataName(id, "id"),
      data,
      actorOf(actor),
      outsider,
    ).doc;
    this.answerAgentRunsByData(by);
    this.touchWith(touch);
    return result;
  }

  /**
   * set() from the raw request body (UTF-8 bytes or text): validated here,
   * never parsed in the Worker, and stored as sent. Returns updatedAt; the
   * caller already holds the rest of the DataDoc (id, body, actor).
   */
  setRaw(
    collection: string,
    id: string,
    body: RawBody,
    actor: string,
    outsider = false,
    touch?: AgentTouch,
  ): { updatedAt: string } {
    const c = dataName(collection, "collection");
    const i = dataName(id, "id");
    const a = actorOf(actor);
    const { json, bytes } = this.rawJson(body);
    const updatedAt = this.writeJson(c, i, json, bytes, a, outsider);
    this.touchWith(touch);
    return { updatedAt };
  }

  /** Shallow merge into the doc (non-object docs are replaced); a missing doc is created. */
  update(
    collection: string,
    id: string,
    patch: Record<string, unknown>,
    actor: string,
    outsider = false,
    touch?: AgentTouch,
    expected?: DataDoc,
    by?: AgentRunActor,
  ): DataDoc {
    // Compare and merge synchronously within this actor. A missing row
    // cannot become an upsert, even if a delete raced the Assistant.
    if (expected !== undefined) {
      const current = this.get(collection, id);
      if (!current || JSON.stringify(current) !== JSON.stringify(expected))
        fail("conflict", "The record changed. Read it again.");
    }
    const result = this.merge(collection, id, patch, actor, outsider).doc;
    this.answerAgentRunsByData(by);
    this.touchWith(touch);
    return result;
  }

  /** update() from the raw request body; returns the DataDoc as JSON text. */
  updateRaw(
    collection: string,
    id: string,
    body: RawBody,
    actor: string,
    outsider = false,
    touch?: AgentTouch,
  ): string {
    const { json } = this.rawJson(body);
    const { doc, json: data } = this.merge(
      collection,
      id,
      JSON.parse(json) as Record<string, unknown>,
      actor,
      outsider,
    );
    this.touchWith(touch);
    return docJson({ ...doc, data: null }, data);
  }

  private merge(
    collection: string,
    id: string,
    patch: Record<string, unknown>,
    actor: string,
    outsider = false,
  ): { doc: DataDoc; json: string } {
    const c = dataName(collection, "collection");
    const i = dataName(id, "id");
    const a = actorOf(actor);
    const p = DataPatchBodySchema.safeParse(patch);
    if (!p.success) fail("bad_request", "invalid patch");
    const row = this.readDoc(c, i);
    const old: unknown = row ? JSON.parse(row.data) : null;
    const base =
      old !== null && typeof old === "object" && !Array.isArray(old)
        ? (old as Record<string, unknown>)
        : {};
    return this.writeDoc(c, i, { ...base, ...p.data }, a, outsider, false);
  }

  // Use the same byte-for-byte comparison before showing a preview and
  // immediately before deletion. Never return the stored body here.
  matchesReviewedRecord(
    collection: string,
    id: string,
    actor: string,
    expected: DataDoc & { collection: string },
  ): boolean {
    const c = dataName(collection, "collection");
    const i = dataName(id, "id");
    const by = actorOf(actor);
    const row = this.readDoc(c, i);
    return !!(
      row &&
      row.outsider === 0 &&
      by.startsWith("u:") &&
      row.updated_by === by &&
      expected &&
      !expected.outsider &&
      expected.collection === c &&
      expected.id === i &&
      expected.updatedBy === by &&
      expected.updatedAt === row.updated_at &&
      row.data === JSON.stringify(expected.data)
    );
  }

  // Separate RPC: an old runtime must not interpret a reviewed removal as
  // an unconditional delete. The caller verifies the owner decision and
  // supplies the original snapshot. No await between comparison and removal.
  deleteReviewedRecord(
    collection: string,
    id: string,
    actor: string,
    expected: DataDoc & { collection: string },
    reviewedAt: number,
    expiresAt: number,
  ): boolean {
    const c = dataName(collection, "collection");
    const i = dataName(id, "id");
    const by = actorOf(actor);
    const now = this.now();
    if (
      !this.matchesReviewedRecord(c, i, by, expected) ||
      !Number.isSafeInteger(reviewedAt) ||
      !Number.isSafeInteger(expiresAt) ||
      !(
        Date.parse(expected.updatedAt) < reviewedAt &&
        reviewedAt <= now &&
        now < expiresAt
      )
    )
      fail(
        "conflict",
        "This record can no longer be removed under this review.",
      );
    this.delete(c, i, by);
    return true;
  }

  delete(
    collection: string,
    id: string,
    actor: string,
    touch?: AgentTouch,
    by?: AgentRunActor,
  ): void {
    const c = dataName(collection, "collection");
    const i = dataName(id, "id");
    const a = actorOf(actor);
    let existed = false;
    this.countWrite(a);
    this.ensureSchema();
    this.ctx.storage.transactionSync(() => {
      const old = this.sql
        .exec<{ size: number }>(
          "delete from docs where collection = ? and id = ? returning size",
          c,
          i,
        )
        .toArray()[0];
      existed = old !== undefined;
      this.bump(-(old?.size ?? 0), c);
    });
    if (existed)
      this.broadcast(
        c,
        JSON.stringify(
          DataChangeSchema.parse({
            type: "db.change",
            collection: c,
            docs: [],
            deleted: [i],
          }),
        ),
      );
    this.answerAgentRunsByData(by);
    this.touchWith(touch);
  }

  /**
   * Replaces ALL data docs with the snapshot in `body` (raw DataResetBody JSON,
   * capped by the route), in one transaction: any error leaves the old data.
   * Per-viewer storage is untouched. Counts as one write for `actor`'s per-minute
   * rate, not toward DAILY_WRITES (an owner reset must not be locked out by
   * viewers' writes). Afterwards every subscriber socket is closed (1012), so
   * each live viewer reconnects and its shell emits db.resync.
   */
  replaceRaw(body: RawBody, actor: string): DataResetResult {
    const a = actorOf(actor);
    let raw: unknown;
    try {
      raw = JSON.parse(decodeBody(body));
    } catch (e) {
      if (e instanceof Error && ERR_RE.test(e.message)) throw e;
      fail("bad_request", "invalid JSON");
    }
    const p = dataResetBodySchema(
      dataResetDocLimit(workerPlanOf(this.env)),
    ).safeParse(raw);
    if (!p.success)
      fail(
        "bad_request",
        `invalid data reset: ${p.error.issues[0]?.message ?? "bad body"}`,
      );
    const by = publicActor(a);
    const updatedAt = this.iso();
    const rows: [string, string, string, number][] = [];
    const cols = new Map<string, number>();
    // Each doc has the instance's effective per-doc limit (DATA_DOC_BYTES).
    const docLimit = this.docLimit;
    for (const [col, docs] of Object.entries(p.data.collections)) {
      let total = 0;
      for (const [id, data] of Object.entries(docs)) {
        const { json, bytes } = serialize(data, docLimit);
        const size = bytes + col.length + id.length + by.length + ROW_OVERHEAD;
        rows.push([col, id, json, size]);
        total += size;
      }
      cols.set(col, total);
    }
    const added = [...cols.values()].reduce((n, b) => n + b, 0);
    this.countWrite(a);
    this.ensureSchema();
    this.ctx.storage.transactionSync(() => {
      const removed = this.sql
        .exec<{ n: number }>("select coalesce(sum(size), 0) as n from docs")
        .one().n;
      this.sql.exec("delete from docs");
      // One statement for all rows (an exec per row costs ~10 µs of CPU each).
      if (rows.length > 0)
        this.sql.exec(
          `insert into docs (collection, id, data, size, updated_at, updated_by)
           select value ->> 0, value ->> 1, value ->> 2, value ->> 3, ?, ?
           from json_each(?)`,
          updatedAt,
          by,
          JSON.stringify(rows),
        );
      const { bytes } = this.sql
        .exec<{ bytes: number }>(
          "update totals set bytes = bytes - ? + ?, cols = ? where id = 1 returning bytes",
          removed,
          added,
          JSON.stringify(Object.fromEntries(cols)),
        )
        .one();
      if (bytes > LIMITS.artifactDataBytes)
        fail("too_large", "artifact data exceeds 50 MB");
    });
    for (const ws of this.ctx.getWebSockets()) {
      // R.events sockets carry versions, not data: a reset leaves them open.
      if (this.ctx.getTags(ws).includes(EVENTS_TAG)) continue;
      try {
        ws.close(1012, "data reset");
      } catch {
        // already closed
      }
    }
    return { collections: cols.size, docs: rows.length, updatedAt };
  }

  storageGet(viewer: string, key: string): unknown | null {
    const v = actorOf(viewer, "viewer");
    const k = storageKey(key);
    const row = this.sql
      .exec<{ data: string }>(
        "select data from storage where viewer = ? and key = ?",
        v,
        k,
      )
      .toArray()[0];
    return row ? JSON.parse(row.data) : null;
  }

  /** The viewer's entry with its timestamp, or null (a stored null is an entry). */
  storageEntry(viewer: string, key: string): StorageEntry | null {
    const v = actorOf(viewer, "viewer");
    const k = storageKey(key);
    const row = this.sql
      .exec<{ data: string; updated_at: string }>(
        "select data, updated_at from storage where viewer = ? and key = ?",
        v,
        k,
      )
      .toArray()[0];
    return row
      ? { key: k, value: JSON.parse(row.data), updatedAt: row.updated_at }
      : null;
  }

  /** Per-viewer value; counts against the viewer's write rate and the artifact's byte total. */
  storageSet(viewer: string, key: string, value: unknown): StorageEntry {
    return this.storageWrite(viewer, key, value).entry;
  }

  /** storageSet() from the raw StorageSetBody; returns the StorageEntry as JSON text. */
  storageSetRaw(viewer: string, key: string, body: RawBody): string {
    const { json } = this.rawJson(body);
    const r = StorageSetBodySchema.safeParse(JSON.parse(json));
    if (!r.success) fail("bad_request", "invalid body");
    const { entry, json: value } = this.storageWrite(viewer, key, r.data.value);
    return JSON.stringify({ ...entry, value: null }).replace(
      '"value":null',
      () => `"value":${value}`,
    );
  }

  private storageWrite(
    viewer: string,
    key: string,
    value: unknown,
  ): { entry: StorageEntry; json: string } {
    const v = actorOf(viewer, "viewer");
    const k = storageKey(key);
    const { json, bytes } = serialize(value, this.docLimit);
    const size = bytes + v.length + k.length + ROW_OVERHEAD;
    const updatedAt = this.iso();
    this.countWrite(v);
    this.ensureSchema();
    this.ctx.storage.transactionSync(() => {
      const old = this.sql
        .exec<{ size: number }>(
          "select size from storage where viewer = ? and key = ?",
          v,
          k,
        )
        .toArray()[0];
      this.bump(size - (old?.size ?? 0));
      this.sql.exec(
        "insert into storage (viewer, key, data, size, updated_at) values (?, ?, ?, ?, ?) on conflict (viewer, key) do update set data = excluded.data, size = excluded.size, updated_at = excluded.updated_at",
        v,
        k,
        json,
        size,
        updatedAt,
      );
    });
    return { entry: { key: k, value, updatedAt }, json };
  }

  storageDelete(viewer: string, key: string): void {
    const v = actorOf(viewer, "viewer");
    const k = storageKey(key);
    this.countWrite(v);
    this.ensureSchema();
    this.ctx.storage.transactionSync(() => {
      const old = this.sql
        .exec<{ size: number }>(
          "delete from storage where viewer = ? and key = ? returning size",
          v,
          k,
        )
        .toArray()[0];
      this.bump(-(old?.size ?? 0));
    });
  }

  /** The viewer's keys in key order, keyset-paginated. */
  storageList(
    viewer: string,
    cursor?: string,
    limit?: number,
  ): Page<StorageKey> {
    const v = actorOf(viewer, "viewer");
    const n = limitOf(limit);
    const cur = decodeCursor(cursor, ["k"] as const);
    const params: SqlParam[] = cur ? [v, cur.k, n + 1] : [v, n + 1];
    const rows = this.sql
      .exec<{ key: string; updated_at: string }>(
        `select key, updated_at from storage where viewer = ? ${cur ? "and key > ?" : ""} order by key limit ?`,
        ...params,
      )
      .toArray();
    const items = rows.slice(0, n);
    const last = items[items.length - 1];
    return {
      items: items.map((r) => ({ key: r.key, updatedAt: r.updated_at })),
      nextCursor:
        rows.length > n && last ? encodeCursor({ k: last.key }) : null,
    };
  }

  /**
   * WebSocket upgrades, tagged for hibernation:
   * - `/events`: R.events (EVENTS_TAG); hello with EVENTS_VERSION_HEADER.
   * - otherwise data subscribe: `?collection=<DataName>`.
   */
  override async fetch(req: Request): Promise<Response> {
    if (req.headers.get("Upgrade")?.toLowerCase() !== "websocket")
      return new Response("Expected WebSocket upgrade", { status: 426 });
    const url = new URL(req.url);
    const actor = req.headers.get(ACTOR_HEADER);
    if (actor !== null && !ACTOR_RE.test(actor))
      return new Response("Invalid actor", { status: 400 });
    // Signed-in sockets are recorded in the user's presence (revocation).
    const userId = actor?.startsWith("u:") ? actor.slice(2) : null;
    const rawAt = req.headers.get(AUTHZ_AT_HEADER);
    const authzAt = Number(rawAt ?? Number.NaN);
    const validAt = Number.isSafeInteger(authzAt) && authzAt >= 1;
    // Required for signed-in actors; the route sends it for every actor.
    if ((userId !== null || rawAt !== null) && !validAt)
      return new Response("Missing authorization time", { status: 400 });
    if (url.pathname === "/inline-edit") {
      return this.inlineEditRoom().handleFetch(
        req,
        actor,
        userId,
        authzAt,
        validAt,
      );
    }
    let tags: string[];
    let hello: string | null = null;
    let creditMember: string | undefined;
    let named: boolean | undefined;
    let livePresent = false;
    let livePresentUser: ReturnType<typeof parseLivePresentFlagMeta> = null;
    let viewer: ReturnType<typeof parseViewer> = null;
    if (url.pathname === "/events") {
      const v = Number(req.headers.get(EVENTS_VERSION_HEADER));
      if (!Number.isSafeInteger(v) || v < 1)
        return new Response("Invalid version", { status: 400 });
      // Own budgets, apart from data sockets: anonymous (ip:) actors share a
      // smaller pool and get 3 sockets each, so they starve neither live
      // data nor signed-in viewers' events.
      // The route always passes an actor ("u:{id}" or "ip:{v4 or /56}"):
      // without one the per-actor cap couldn't apply, so refuse.
      if (actor === null) return new Response("Missing actor", { status: 400 });
      const anon = actor.startsWith("ip:");
      const pool = anon ? EVENTS_IP_TAG : EVENTS_USER_TAG;
      if (
        this.ctx.getWebSockets(pool).length >=
        (anon ? MAX_ANON_EVENTS_SOCKETS : MAX_EVENTS_SOCKETS)
      )
        return new Response("Too many subscribers", { status: 429 });
      named = req.headers.get(EVENTS_NAMED_HEADER) === "1";
      tags = [EVENTS_TAG, pool, named ? EVENTS_NAMED_TAG : EVENTS_ANON_TAG];
      if (req.headers.get(EVENTS_COMMENTS_HEADER) === "1") {
        tags.push(EVENTS_COMMENTS_TAG);
        if (userId && req.headers.get(EVENTS_CREDIT_HEADER) === "1")
          creditMember = userId;
      }
      if (req.headers.get(EVENTS_LIVE_PRESENT_HEADER) === "1") {
        livePresent = true;
        livePresentUser = parseLivePresentFlagMeta(
          req.headers.get(EVENTS_LIVE_PRESENT_USER_HEADER),
        );
        tags.push(EVENTS_LIVE_PRESENT_TAG);
      }
      if (userId && req.headers.get(EVENTS_AGENT_HEADER) === "1")
        tags.push(agentTag(userId));
      const tag = `ea:${actor}`;
      if (
        this.ctx.getWebSockets(tag).length >=
        (anon ? MAX_ANON_EVENTS_PER_ACTOR : MAX_SOCKETS_PER_ACTOR)
      )
        return new Response("Too many subscriptions", { status: 429 });
      tags.push(tag, `a:${actor}`);
      const identity = req.headers.get(VIEWER_PRESENCE_HEADER);
      if (identity !== null) {
        viewer = parseViewer(identity);
        if (!viewer || (viewer.kind === "anon" ? !anon : !userId))
          return new Response("Invalid viewer presence", { status: 400 });
        tags.push(VIEWER_TAG);
      }
      hello = JSON.stringify({ type: "hello", version: v, you: viewer?.key });
    } else {
      const r = DataNameSchema.safeParse(url.searchParams.get("collection"));
      if (!r.success)
        return new Response("Invalid collection", { status: 400 });
      // The route always passes the authorized actor; without one there is
      // no per-actor cap to apply, so refuse rather than skip it.
      if (actor === null) return new Response("Missing actor", { status: 400 });
      // Anonymous (ip:) actors get their own smaller pool, so a flood from
      // many addresses can't lock members out of live data.
      const anon = actor.startsWith("ip:");
      const pool = anon ? DATA_IP_TAG : DATA_USER_TAG;
      if (
        this.ctx.getWebSockets(pool).length >=
        (anon ? MAX_ANON_SOCKETS : MAX_SOCKETS)
      )
        return new Response("Too many subscribers", { status: 429 });
      const tag = `a:${actor}`;
      // Events and inline-edit sockets also carry "a:" (closeActor): count data sockets only.
      const held = this.ctx.getWebSockets(tag).filter((ws) => {
        const wsTags = this.ctx.getTags(ws);
        return (
          !wsTags.includes(EVENTS_TAG) && !wsTags.includes(INLINE_EDIT_TAG)
        );
      }).length;
      if (held >= (anon ? MAX_ANON_SOCKETS_PER_ACTOR : MAX_SOCKETS_PER_ACTOR))
        return new Response("Too many subscriptions", { status: 429 });
      tags = [r.data, pool, tag];
    }
    const pair = new WebSocketPair();
    this.ctx.acceptWebSocket(pair[1], tags);
    const t = this.now();
    pair[1].serializeAttachment({
      t,
      ...(named === undefined ? {} : { named }),
      ...(livePresentUser ? { lpUser: livePresentUser } : {}),
    } satisfies SocketMeta);
    await this.armAt(t + SOCKET_TTL_MS);
    // Authorized before this artifact's last access change (closeSockets):
    // the check may have seen the old access, so refuse (any actor).
    const changed = this.accessChangedAt();
    const stale = validAt && changed !== null && authzAt <= changed + SKEW_MS;
    // Accepted (and tagged) before touch, so a closeActor that runs while
    // touch is in flight finds it; a touch after the revocation started is
    // refused, and the socket closes here.
    if (
      stale ||
      (userId !== null && !(await this.touchPresence(userId, authzAt)))
    ) {
      // A stale socket (authorized inside the skew window of an access change)
      // is told when a reconnect will pass, so the client backs off once
      // instead of looping refused reconnects until the window ends.
      const retry =
        stale && changed !== null
          ? Math.min(
              SKEW_MS + STALE_RETRY_MARGIN_MS,
              Math.max(
                STALE_RETRY_MARGIN_MS,
                changed + SKEW_MS + STALE_RETRY_MARGIN_MS - this.now(),
              ),
            )
          : null;
      try {
        if (url.pathname === "/events")
          pair[1].send(
            retry === null
              ? GONE_CHANGED
              : `{"type":"gone","reason":"changed","retryAfterMs":${retry}}`,
          );
        pair[1].close(
          4403,
          retry === null ? "access revoked" : accessChangedCloseReason(retry),
        );
      } catch {
        // already closed
      }
      return new Response(null, { status: 101, webSocket: pair[0] });
    }
    // A closeActor/closeSockets during the gate can already have closed this
    // tagged socket. It must neither receive hello nor create a seat or grace row.
    if (pair[1].readyState !== WebSocket.OPEN)
      return new Response(null, { status: 101, webSocket: pair[0] });
    if (hello) pair[1].send(hello);
    // Attach only after the access-change and per-actor revocation checks.
    if (creditMember)
      pair[1].serializeAttachment({
        ...(pair[1].deserializeAttachment() as SocketMeta),
        creditMember,
      } satisfies SocketMeta);
    if (livePresent) await this.livePresent().onConnect(pair[1]);
    if (viewer)
      await this.viewers.join(
        pair[1],
        viewer,
        actor,
        req.headers.get(EVENTS_PING_HEADER) === "1",
      );
    // After the accept, as with touch: a closeInstall that runs meanwhile
    // finds the socket here, and one that missed this report gets it on its
    // second pass.
    await this.reportToIndex();
    return new Response(null, { status: 101, webSocket: pair[0] });
  }

  /** When this instance last reported to the socket index (ms; memory only). */
  private indexedAt = Number.NEGATIVE_INFINITY;

  /**
   * Tells the install's socket index (presence.ts INSTALL_INDEX) that this
   * artifact holds a live socket, at most once per INDEX_REPORT_MS per
   * instance. Fails open: the index is the suspend's cleanup, never an
   * access check, so an error only logs (socket_index_failed).
   */
  private async reportToIndex(): Promise<void> {
    const now = this.now();
    if (now - this.indexedAt < INDEX_REPORT_MS) return;
    const idx = socketIndexStub(this.env);
    if (!idx) return;
    try {
      await idx.seen(this.artifactId());
      this.indexedAt = now;
    } catch (e) {
      logError("socket_index_failed", e);
    }
  }

  /**
   * Records the socket in the user's presence. False when a revocation
   * started at or after `authzAt`, or presence failed (fail closed). An
   * install without the USER_PRESENCE binding keeps the 10 minute socket
   * TTL as its only ceiling (logged).
   */
  private async touchPresence(
    userId: string,
    authzAt: number,
  ): Promise<boolean> {
    const p = presenceStub(this.env, userId);
    if (!p) {
      if (!unboundLogged) {
        unboundLogged = true;
        logError("presence_unbound", new Error("USER_PRESENCE is not bound"));
      }
      return true;
    }
    try {
      return (await p.touch(this.artifactId(), authzAt)).ok;
    } catch (e) {
      logError("presence_touch_failed", e);
      return false;
    }
  }

  /** A request can still be in flight when the artifact or owner is revoked.
   * Check the original authorization time and enlist even agent-only artifacts
   * in the same revocation index as sockets. Without that index, omit the face. */
  async touchViewerAgent(touch: AgentTouch): Promise<void> {
    const { authzAt, ownerActor } = touch;
    if (
      !this.env.USER_PRESENCE ||
      !ownerActor.startsWith("u:") ||
      !ACTOR_RE.test(ownerActor) ||
      !PRESENCE_KEY_RE.test(touch.key) ||
      !Number.isSafeInteger(authzAt) ||
      authzAt < 1
    )
      return;
    const changed = this.accessChangedAt();
    if (changed !== null && authzAt <= changed + SKEW_MS) return;
    await this.viewers.touch(touch, () =>
      this.touchPresence(ownerActor.slice(2), authzAt),
    );
  }

  viewerAgentProfile(key: string) {
    return this.viewers.profile(key);
  }

  /** A succeeded data operation must never fail because presence did. */
  private touchWith(touch?: AgentTouch) {
    if (!touch) return;
    this.ctx.waitUntil(
      this.touchViewerAgent(touch).catch((e) =>
        logError("viewer_presence_touch_failed", e),
      ),
    );
  }

  /** When closeSockets last ran (ms; an access change), or null. */
  accessChangedAt(): number | null {
    return (
      this.sql
        .exec<{ at: number }>("select at from access_change where id = 1")
        .toArray()[0]?.at ?? null
    );
  }

  private wordArtifactId(): string | undefined {
    return (
      objectName(this.ctx, this.env) ??
      this.ctx.storage.kv.get<string>("wordsArtifactId")
    );
  }

  /** The artifact id this DO serves: the name it was addressed by. */
  private artifactId(): string {
    const name = this.wordArtifactId();
    if (!name) throw new Error("ArtifactRuntime needs a named id");
    return name;
  }

  /** Moves the one alarm earlier to `t` (never later): it serves every kind of work. */
  private async armAt(t: number): Promise<void> {
    if (!Number.isFinite(t)) return;
    const cur = await this.ctx.storage.getAlarm();
    if (cur === null || cur > t) await this.ctx.storage.setAlarm(t);
  }

  /** Requests held by whenIndexed, each waiting for its version's index job to settle. */
  private indexWaiters = new Set<{ version: number; done: () => void }>();

  private indexPending(version: number): boolean {
    return this.pendingIndex()?.version === version;
  }

  /** The index job a waiter holds on is gone or was replaced: they answer. */
  private notifyIndexWaiters(): void {
    for (const w of [...this.indexWaiters])
      if (!this.indexPending(w.version)) w.done();
  }

  /**
   * GET versions `wait`: resolves true once `version`'s index job is no longer
   * pending (indexed, given up, or replaced by a newer version), false when
   * `ms` (at most LIMITS.indexWaitMaxMs) pass first. Woken by the job's own end,
   * never by a timer poll; the timer is only the bound. No side effects.
   */
  async whenIndexed(version: number, ms: number): Promise<boolean> {
    if (!Number.isSafeInteger(version) || version < 1)
      fail("bad_request", "invalid version");
    if (!this.indexPending(version)) return true;
    const bound = Math.min(Math.max(0, Math.floor(ms)), LIMITS.indexWaitMaxMs);
    return await new Promise<boolean>((resolve) => {
      const waiter = {
        version,
        done: () => {
          clearTimeout(timer);
          this.indexWaiters.delete(waiter);
          resolve(true);
        },
      };
      const timer = setTimeout(() => {
        this.indexWaiters.delete(waiter);
        resolve(false);
      }, bound);
      this.indexWaiters.add(waiter);
    });
  }

  /**
   * Queues search indexing of `version` (C3): one pending job per artifact.
   * A newer version replaces the job (attempts reset, due INDEX_DELAY_MS from
   * now); the same version only bumps `seq` (keeping any retry backoff), so a
   * re-enqueue while the alarm runs it is never dropped; an older one is
   * ignored. With `thumb` (publish, restore) and serverThumbnails(env), the same
   * debounce queues a server-side thumbnail of the newest version.
   * With `event` (publish, restore), `version` frames go to the R.events
   * sockets first: this is the RPC publish already makes, so live updates
   * cost no extra request or D1 query.
   */
  async scheduleIndex(
    artifactId: string,
    version: number,
    thumb = false,
    event?: VersionEvent,
    touch?: AgentTouch,
  ): Promise<{ ms: number }> {
    if (typeof artifactId !== "string" || artifactId.length > 64)
      fail("bad_request", "invalid artifact id");
    if (!Number.isSafeInteger(version) || version < 1)
      fail("bad_request", "invalid version");
    // The object's own share of index_enqueue's wall time (returned).
    const t0 = Date.now();
    if (event?.agentPublisher) {
      this.agentRuns.expire(this.now());
      this.agentRuns.publish(version, event.agentPublisher, this.now());
    }
    if (event) this.broadcastVersion(version, event);
    const due = this.now() + INDEX_DELAY_MS;
    this.sql.exec(
      `insert into index_job (id, artifact_id, version, attempts, due, seq) values (1, ?, ?, 0, ?, 1)
       on conflict (id) do update set
         seq = index_job.seq + 1,
         attempts = case when excluded.version > index_job.version then 0 else index_job.attempts end,
         due = case when excluded.version > index_job.version then excluded.due else index_job.due end,
         artifact_id = excluded.artifact_id, version = excluded.version
       where excluded.version >= index_job.version`,
      artifactId,
      version,
      due,
    );
    // A newer version replaced the job: a request held on the older one answers.
    if (this.indexWaiters.size > 0) this.notifyIndexWaiters();
    if (thumb && serverThumbnails(this.env))
      this.sql.exec(
        `insert into thumb_job (id, artifact_id, version, attempts, due, state)
         values (1, ?, ?, 0, ?, 'pending')
         on conflict (id) do update set artifact_id = excluded.artifact_id,
           version = excluded.version, attempts = 0, due = excluded.due,
           state = 'pending'
         where excluded.version > thumb_job.version`,
        artifactId,
        version,
        due,
      );
    await this.armAt(due);
    // Persist and arm the index job before attempting optional presence.
    if (touch)
      await this.touchViewerAgent(touch).catch((e) =>
        logError("viewer_presence_touch_failed", e),
      );
    // Returned, not logged: a DO's console doesn't reach the dispatch tail.
    return { ms: Date.now() - t0 };
  }

  /**
   * One `version` frame per viewer class, serialized once each: named sockets
   * get `by.name`, anonymous/embed/guest sockets `{ kind }` only. With
   * `owner`, the publisher's named sockets (actor tag "ea:u:{id}") get the
   * owner's frame instead.
   */
  private broadcastVersion(version: number, e: VersionEvent): void {
    const kind = e.by.kind === "agent" ? "agent" : "user";
    const at = typeof e.at === "string" ? e.at.slice(0, 40) : this.iso();
    const from =
      Number.isSafeInteger(e.restoredFrom) && (e.restoredFrom ?? 0) >= 1
        ? e.restoredFrom
        : undefined;
    const frame = (by: { kind: string; name?: string }) =>
      JSON.stringify({
        type: "version",
        version,
        at,
        by,
        ...(from === undefined ? {} : { restoredFrom: from }),
      });
    const send = (
      tag: string,
      msg: () => string,
      own?: { tag: string; msg: () => string },
    ) => {
      const socks = this.ctx.getWebSockets(tag);
      if (!socks.length) return;
      let m: string | undefined;
      let o: string | undefined;
      for (const ws of socks) {
        const mine =
          own !== undefined && this.ctx.getTags(ws).includes(own.tag);
        if (mine) o ??= own.msg();
        else m ??= msg();
        const out = (mine ? o : m) as string;
        try {
          ws.send(out);
        } catch {
          // closing socket
        }
      }
    };
    const cut = (n: unknown) =>
      typeof n === "string" && n ? n.slice(0, 200) : undefined;
    const name = cut(e.by.name);
    const ownName = cut(e.owner?.name);
    const ownId = e.owner?.userId;
    send(
      EVENTS_NAMED_TAG,
      () => frame(name === undefined ? { kind } : { kind, name }),
      typeof ownId === "string" && ownId && ownName !== undefined
        ? { tag: `ea:u:${ownId}`, msg: () => frame({ kind, name: ownName }) }
        : undefined,
    );
    send(EVENTS_ANON_TAG, () => frame({ kind }));
    if (this.ctx.getWebSockets(INLINE_EDIT_TAG).length > 0) {
      this.inlineEditRoom().onExternalVersion(version, {
        contentHash: e.contentHash,
        coalesced: e.coalesced,
        fromInlineEditRoom: e.fromInlineEditRoom,
      });
    }
  }

  /** The pending index job, if any (tests and the alarm). */
  pendingIndex(): {
    artifactId: string;
    version: number;
    attempts: number;
    due: number;
    seq: number;
  } | null {
    const r = this.sql
      .exec<{
        artifact_id: string;
        version: number;
        attempts: number;
        due: number;
        seq: number;
      }>(
        "select artifact_id, version, attempts, due, seq from index_job where id = 1",
      )
      .toArray()[0];
    return r
      ? {
          artifactId: r.artifact_id,
          version: r.version,
          attempts: r.attempts,
          due: r.due,
          seq: r.seq,
        }
      : null;
  }

  /** The latest version's thumbnail job and its state (tests). */
  thumbnailJob(): {
    artifactId: string;
    version: number;
    attempts: number;
    due: number;
    state: "pending" | "done" | "no_thumb";
  } | null {
    const r = this.sql
      .exec<{
        artifact_id: string;
        version: number;
        attempts: number;
        due: number;
        state: "pending" | "done" | "no_thumb";
      }>(
        "select artifact_id, version, attempts, due, state from thumb_job where id = 1",
      )
      .toArray()[0];
    return r
      ? {
          artifactId: r.artifact_id,
          version: r.version,
          attempts: r.attempts,
          due: r.due,
          state: r.state,
        }
      : null;
  }

  /** The pending thumbnail job, if any (tests and the alarm). */
  pendingThumbnail(): {
    artifactId: string;
    version: number;
    attempts: number;
    due: number;
  } | null {
    const j = this.thumbnailJob();
    return j?.state === "pending"
      ? {
          artifactId: j.artifactId,
          version: j.version,
          attempts: j.attempts,
          due: j.due,
        }
      : null;
  }

  /** A reserved name in the existing binding gives each member one delivery queue and one alarm. */
  private delivery: Promise<void> = Promise.resolve();

  async pushEvent(
    userId: string,
    item?: PushItem,
    wakeAt?: number,
  ): Promise<void> {
    if (objectName(this.ctx, this.env) !== `push:${userId}`)
      throw new Error("Wrong push recipient");
    return this.runPush(userId, item, wakeAt);
  }

  private runPush(userId: string, item?: PushItem, wakeAt?: number) {
    const work = this.delivery.then(async () => {
      // The name can be absent when an alarm wakes a hibernated object.
      await this.ctx.storage.put("pushRecipient", userId);
      if (wakeAt !== undefined) return this.armAt(wakeAt);
      const now = this.now();
      if (item) await queuePush(this.env, [userId], item, now);
      try {
        const { next } = await deliverMemberPush(this.env, userId, now);
        if (next === null) await this.ctx.storage.deleteAlarm();
        else await this.ctx.storage.setAlarm(next);
      } catch (error) {
        // On an event there is no firing alarm to retry an interrupted database operation.
        if (item) await this.armAt(now + 1000);
        throw error;
      }
    });
    this.delivery = work.catch(() => {});
    return work;
  }

  /**
   * One alarm, multiplexed by the next due time of each kind of work:
   * - Socket lifetime: closes sockets older than LIMITS.signedUrlTtlSec (minus
   *   a 60 s batching slack) with 4408 "reconnect"; the client reconnects
   *   through the shell, which re-checks access.
   * - Viewer presence: flush coalesced frames, expire grace rows and agents.
   * - Search and thumbnail jobs honor their own due times even if a presence
   *   alarm fires in the middle of a publish burst.
   *   A failure retries with indexBackoffMs, up to INDEX_MAX_ATTEMPTS, then
   *   logs {evt:"index_failed"} and drops the job. A job re-enqueued while
   *   it ran (seq changed) stays pending.
   * - Thumbnails: never in the same run as indexing (its browser wait would
   *   skew the index alarm): a run that indexed re-arms at once when a
   *   capture is pending (runThumbnail).
   * Re-arms for the oldest remaining socket or the pending job.
   */
  override async alarm(): Promise<void> {
    const name = objectName(this.ctx, this.env);
    const recipient = name
      ? name.startsWith("push:")
        ? name.slice(5)
        : null
      : await this.ctx.storage.get<string>("pushRecipient");
    if (recipient) return this.runPush(recipient);
    const retry = this.wordRetry();
    // Legacy dirty rows have no retry metadata. An unnamed cold object must
    // wait for a named mutation or backfill to identify its D1 partition.
    if (
      this.wordsPending() &&
      this.wordArtifactId() &&
      (!retry ||
        (retry.due !== null && (!retry.failures || retry.due <= this.now())))
    )
      await this.syncWords(1, true);
    const sockets = this.ctx.getWebSockets();
    const now = this.now();
    let next = Number.POSITIVE_INFINITY;
    for (const ws of sockets) {
      const meta = ws.deserializeAttachment() as SocketMeta | null;
      const t = meta?.t ?? 0;
      if (now - t >= SOCKET_TTL_MS - SOCKET_TTL_SLACK_MS) {
        if (meta?.p) await this.viewers.leave(ws);
        try {
          ws.close(4408, "reconnect");
        } catch {
          // already closed
        }
      } else next = Math.min(next, t + SOCKET_TTL_MS);
    }
    this.viewers.alarm(now);
    this.agentRuns.expire(now);
    const job = this.pendingIndex();
    // Gate off: no thumbnail bookkeeping at all (a job queued while it was
    // on stays dormant, unread and unattempted).
    const thumbs = serverThumbnails(this.env);
    const thumb = thumbs ? this.pendingThumbnail() : null;
    const heldJob = this.pendingHeldRetry();
    const indexDue = !!job && job.due <= now;
    if (job && indexDue) {
      const same = "where id = 1 and seq = ?";
      const key = [job.seq] as const;
      let phase: "index" | "success_delete" = "index";
      try {
        await this.indexer(this.env, job.artifactId, job.version);
        phase = "success_delete";
        this.sql.exec(`delete from index_job ${same}`, ...key);
      } catch (e) {
        try {
          const attempts = job.attempts + 1;
          if (attempts >= INDEX_MAX_ATTEMPTS) {
            logError("index_failed", e, {
              artifactId: job.artifactId,
              version: job.version,
              attempts,
            });
            this.sql.exec(`delete from index_job ${same}`, ...key);
            await this.markFailed("index_failed", job.artifactId, job.version);
          } else
            this.sql.exec(
              `update index_job set attempts = ?, due = ? ${same}`,
              attempts,
              this.now() + indexBackoffMs(attempts),
              ...key,
            );
        } catch (bookkeepingError) {
          // RPC error forwarding need not preserve AggregateError.errors/cause.
          // Keep both failures visible through the existing bounded/redacted channel.
          const detail = {
            artifactId: job.artifactId,
            version: job.version,
            originalUndefined: e === undefined,
            bookkeepingUndefined: bookkeepingError === undefined,
          };
          logError("index_retry_original_failed", e, detail);
          logError("index_retry_bookkeeping_failed", bookkeepingError, detail);
          const summary = (failure: unknown) => {
            if (!(failure instanceof Error)) return typeof failure;
            const message = redact(String(failure.message));
            const bounded =
              message.length > 300
                ? `${message.slice(0, 180)}…${message.slice(-119)}`
                : message;
            return `${redact(String(failure.name)).slice(0, 40)}: ${bounded}`;
          };
          throw new AggregateError(
            [e, bookkeepingError],
            `index retry bookkeeping failed; phase=${phase}; primary=${summary(e)}; bookkeeping=${summary(bookkeepingError)}`.slice(
              0,
              800,
            ),
            { cause: e },
          );
        }
      }
    }
    // The job ended (indexed, or dropped after its attempts): held requests answer.
    if (indexDue && this.indexWaiters.size > 0) this.notifyIndexWaiters();
    if (!indexDue && thumb && thumb.due <= now) await this.runThumbnail(thumb);
    // #2851: the hold retry shares this alarm; it never waits on or delays the other work.
    if (heldJob && heldJob.due <= now) await this.runHeldRetry(heldJob, now);
    // #4143 Slice 3: flush coalesced inline-edit room changes on pause.
    if (
      this.inlineEditRoomState !== null ||
      this.ctx.getWebSockets(INLINE_EDIT_TAG).length > 0 ||
      this.ctx.storage.kv.get("ie:room") !== undefined
    ) {
      const ieNext = await this.inlineEditRoom().onAlarm(now);
      next = Math.min(next, ieNext);
    }
    // #5256: auto-expire idle live presentation sessions without clobbering other alarms.
    if (
      this.livePresentationRoomState !== null ||
      this.ctx.storage.kv.get(LIVE_PRESENT_STATE_KEY) !== undefined
    ) {
      const lpNext = await this.livePresent().onAlarm(now);
      next = Math.min(next, lpNext);
    }
    const pendingHeld = this.pendingHeldRetry();
    if (pendingHeld) next = Math.min(next, pendingHeld.due);
    const runHostedAiNow =
      !this.hostedAiDraining && this.hasDueHostedAiJobOrStale(now);
    const preDrainHostedAiDue = this.nextHostedAiAlarmDue(now);
    if (preDrainHostedAiDue !== null && !runHostedAiNow) {
      next = Math.min(next, preDrainHostedAiDue);
    }
    const pending = this.pendingIndex();
    if (pending) next = Math.min(next, pending.due);
    const pendingThumb = thumbs ? this.pendingThumbnail() : null;
    if (pendingThumb) next = Math.min(next, pendingThumb.due);
    // A close or touch can have armed an earlier deadline during any await.
    next = Math.min(next, this.viewers.due, this.agentRuns.due());
    // A mutation may still be awaiting its alarm write before committing dirty rows.
    if (
      this.wordArtifactId() &&
      (this.wordPreparing > 0 || this.wordsPending())
    )
      next = Math.min(next, this.wordRetry()?.due ?? Number.POSITIVE_INFINITY);
    if (next !== Number.POSITIVE_INFINITY)
      await this.ctx.storage.setAlarm(next);
    else if (!this.ctx.getWebSockets().length)
      await this.ctx.storage.deleteAlarm();
    // Run hosted AI jobs inside the alarm handler itself so idle eviction is
    // prevented even on compatibility dates before 2026-10-01. Re-arm after
    // draining so any newly enqueued job or stale lease is picked up cleanly.
    if (runHostedAiNow) {
      await this.drainHostedAiJobs();
      // Guard against destroy() wiping DO SQLite mid-job (never recreate schema).
      try {
        if (this.hostedAiTableExists()) {
          const postNow = this.now();
          const afterAiDue = this.nextHostedAiAlarmDue(postNow);
          if (afterAiDue !== null) {
            await this.armAt(afterAiDue);
          }
        }
      } catch {
        // Storage already destroyed.
      }
    }
  }

  /**
   * At most one capture (one browser session) per alarm run, strictly
   * best-effort (the client upload is the fallback). The attempt is counted
   * and an alarm armed BEFORE the browser launches, so a run killed for CPU
   * (which nothing can catch) is looked at again THUMB_RETRY_MS later and
   * retried once; at THUMB_MAX_ATTEMPTS the version gets no server thumbnail.
   * A deferral (launch slot taken) or a launch error that is not the daily
   * quota (after THUMB_LAUNCH_BACKOFF_MS) is retried within the same budget;
   * any other outcome, failures included, ends the job. A newer version queued
   * meanwhile replaces the job (writes below match on version).
   */
  private async runThumbnail(job: {
    artifactId: string;
    version: number;
    attempts: number;
  }): Promise<void> {
    const same = "where id = 1 and version = ?";
    const end = (state: "done" | "no_thumb") =>
      this.sql.exec(
        `update thumb_job set state = ? ${same}`,
        state,
        job.version,
      );
    // Every no-thumbnail outcome: one log line, and the D1 marker the pdf
    // sweep skips (sweepLostIndexJobs).
    const noThumb = async (result: string, attempts: number) => {
      end("no_thumb");
      console.error(
        JSON.stringify({
          evt: "thumbnail_no_thumb",
          artifactId: job.artifactId,
          version: job.version,
          result,
          attempts,
        }),
      );
      await this.markFailed("thumb_failed", job.artifactId, job.version);
    };
    if (job.attempts >= THUMB_MAX_ATTEMPTS) {
      console.error(
        JSON.stringify({
          evt: "thumbnail_abandoned",
          artifactId: job.artifactId,
          version: job.version,
          attempts: job.attempts,
        }),
      );
      await noThumb("abandoned", job.attempts);
      return;
    }
    const retryAt = this.now() + THUMB_RETRY_MS;
    this.sql.exec(
      `update thumb_job set attempts = attempts + 1, due = ? ${same}`,
      retryAt,
      job.version,
    );
    await this.armAt(retryAt);
    await this.ctx.storage.sync();
    let result: ThumbResult;
    try {
      result = await this.thumbnailer(this.env, job.artifactId, job.version);
    } catch (e) {
      logError("thumbnail_failed", e, {
        artifactId: job.artifactId,
        version: job.version,
      });
      result = "failed";
    }
    const retryIn =
      result === "deferred"
        ? THUMB.launchGapMs
        : result === "cooldown"
          ? THUMB.cooldownMs
          : result === "launch_failed"
            ? THUMB_LAUNCH_BACKOFF_MS
            : null;
    if (retryIn !== null && job.attempts + 1 < THUMB_MAX_ATTEMPTS)
      this.sql.exec(
        `update thumb_job set due = ? ${same}`,
        this.now() + retryIn,
        job.version,
      );
    else if (result === "stored" || result === "skipped") end("done");
    else await noThumb(result, job.attempts + 1);
  }

  /**
   * Marks `version` permanently failed (versions.index_failed or
   * thumb_failed) so the lost-job sweep skips it. Best effort: a lost write
   * only means the sweep retries it.
   */
  private async markFailed(
    col: "index_failed" | "thumb_failed",
    artifactId: string,
    version: number,
  ): Promise<void> {
    try {
      await this.env.DB.prepare(
        `update versions set ${col} = 1 where artifact_id = ? and version = ?`,
      )
        .bind(artifactId, version)
        .run();
    } catch (e) {
      logError("sweep_mark_failed", e, { artifactId, version });
    }
  }

  private inlineEditRoomState: InlineEditRoom | null = null;

  private inlineEditRoom(): InlineEditRoom {
    if (!this.inlineEditRoomState) {
      this.inlineEditRoomState = new InlineEditRoom({
        ctx: this.ctx,
        artifactId: () => this.artifactId(),
        now: () => this.now(),
        socketTtlMs: SOCKET_TTL_MS,
        armAt: (t) => this.armAt(t),
        accessChangedAt: () => this.accessChangedAt(),
        touchPresence: (uid, at) => this.touchPresence(uid, at),
        reportToIndex: () => this.reportToIndex(),
        persist: async (userId, input) => {
          let committedStateHash: string | undefined;
          const res = await persistInlineEditFromRoom(
            this.env,
            this.artifactId(),
            userId,
            input,
            async (ver, ev) => {
              committedStateHash = ev.contentHash;
              await this.scheduleIndex(this.artifactId(), ver, true, {
                ...ev,
                fromInlineEditRoom: true,
              });
            },
          );
          return committedStateHash
            ? { ...res, roomStateHash: committedStateHash }
            : res;
        },
      });
    }
    return this.inlineEditRoomState;
  }

  /** Revalidates `slides.live_present` inside the DO (fail closed); overridable in tests. */
  livePresentFlagCheck: (user?: FlagUser) => Promise<boolean> = async (
    user = { id: "anon", role: "guest", email: "" },
  ) =>
    (
      await runtimeFlags(this.env, user, this.ctx, {
        allowStale: false,
        only: [SLIDES_LIVE_PRESENT_FLAG],
      })
    )[SLIDES_LIVE_PRESENT_FLAG] === true;

  private livePresentationRoomState: LivePresentationRoom | null = null;

  private livePresent(): LivePresentationRoom {
    if (!this.livePresentationRoomState) {
      this.livePresentationRoomState = new LivePresentationRoom({
        ctx: this.ctx,
        now: () => this.now(),
        armAt: (t) => this.armAt(t),
        isEnabled: (user) => this.livePresentFlagCheck(user),
      });
    }
    return this.livePresentationRoomState;
  }

  /** #5256: Apply a Live Presentation control action (`start` | `sync` | `heartbeat` | `end`). */
  async livePresentationAction(
    action: LivePresentationAction,
    presenter: LivePresenter,
  ): Promise<LivePresentationActionResult> {
    return this.livePresent().handleAction(action, presenter);
  }

  /** Inline-edit room sockets accept typed JSON messages; subscribe-only feeds close with 1008. */
  override async webSocketMessage(
    ws: WebSocket,
    message: string | ArrayBuffer,
  ): Promise<void> {
    if (this.ctx.getTags(ws).includes(INLINE_EDIT_TAG)) {
      await this.inlineEditRoom().handleMessage(ws, message);
      return;
    }
    if (this.ctx.getTags(ws).includes(VIEWER_TAG)) await this.viewers.leave(ws);
    try {
      ws.close(1008, "subscribe-only");
    } catch {
      // already closed
    }
  }

  override async webSocketClose(ws: WebSocket, code: number): Promise<void> {
    const tags = this.ctx.getTags(ws);
    if (tags.includes(INLINE_EDIT_TAG)) {
      if (!ws.deserializeAttachment()) return;
      await this.inlineEditRoom().handleClose(ws, code);
      return;
    }
    if (tags.includes(VIEWER_TAG)) await this.viewers.leave(ws);
    if (tags.includes(EVENTS_LIVE_PRESENT_TAG))
      await this.livePresent().onSocketsClosed(ws);
    try {
      ws.close(code === 1005 || code === 1006 ? 1000 : code, "closed");
    } catch {
      // already closed
    }
  }

  override async webSocketError(ws: WebSocket): Promise<void> {
    const tags = this.ctx.getTags(ws);
    if (tags.includes(INLINE_EDIT_TAG)) {
      if (!ws.deserializeAttachment()) return;
      await this.inlineEditRoom().handleClose(ws, 1006);
    } else {
      if (tags.includes(VIEWER_TAG)) await this.viewers.leave(ws);
      if (tags.includes(EVENTS_LIVE_PRESENT_TAG))
        await this.livePresent().onSocketsClosed(ws);
    }
  }

  /**
   * Closes every subscriber socket with 4403 (access may have changed: share
   * revoked, visibility changed, artifact deleted), and records the change
   * time, so a socket authorized before it is refused on accept (fetch).
   * Clients reconnect through
   * the shell, which re-checks access. R.events sockets get a `gone` frame
   * first: access isn't re-evaluated per socket here, so every one closes
   * and the client's reconnect re-checks it (404 = really gone). `gone` is
   * the frame's reason: "deleted" for a soft delete, else "changed".
   */
  closeSockets(reason: string, gone: GoneReason = "changed"): number {
    // Recorded first: a socket whose access check ran before this change
    // (authzAt <= at + SKEW_MS) and reaches fetch after it is refused there.
    this.sql.exec(
      `insert into access_change (id, at) values (1, ?)
       on conflict (id) do update set at = max(at, excluded.at)`,
      this.now(),
    );
    this.viewers.clear();
    const frame = gone === "deleted" ? GONE_DELETED : GONE_CHANGED;
    for (const ws of this.ctx.getWebSockets(EVENTS_TAG)) {
      try {
        ws.send(frame);
      } catch {
        // closing socket
      }
    }
    const all = this.ctx.getWebSockets();
    for (const ws of all) {
      if (this.ctx.getTags(ws).includes(EVENTS_LIVE_PRESENT_TAG))
        this.livePresent().detach(ws);
      try {
        ws.close(4403, reason.slice(0, 120));
      } catch {
        // already closed
      }
    }
    if (
      this.inlineEditRoomState !== null ||
      this.ctx.storage.kv.get("ie:room") !== undefined
    ) {
      this.inlineEditRoom().onSocketsClosed(all);
    }
    return all.length;
  }

  /**
   * Closes `actor`'s data and events sockets (tag "a:{actor}") with 4403
   * after their access was revoked (UserPresence.closeAll); events sockets
   * get a `gone` frame first. Returns the number closed. Other actors'
   * sockets stay open.
   */
  async closeActor(actor: string, reason: string): Promise<number> {
    const a = actorOf(actor);
    const why = String(reason).slice(0, 120);
    // "ea:" too: events sockets accepted before "a:" was added to them.
    const socks = new Set([
      ...this.ctx.getWebSockets(`a:${a}`),
      ...this.ctx.getWebSockets(`ea:${a}`),
    ]);
    // Invalidate pending registration before closing sockets. Await the
    // cleanup below so UserPresence retries a failed agent-only removal too.
    const cleanup = this.viewers.revoke(a, socks);
    for (const ws of socks) {
      try {
        if (this.ctx.getTags(ws).includes(EVENTS_TAG)) ws.send(GONE_CHANGED);
        ws.close(4403, why);
      } catch {
        // already closed
      }
    }
    if (
      this.inlineEditRoomState !== null ||
      this.ctx.storage.kv.get("ie:room") !== undefined
    ) {
      this.inlineEditRoom().onSocketsClosed(socks);
    }
    if (
      this.livePresentationRoomState !== null ||
      this.ctx.storage.kv.get(LIVE_PRESENT_STATE_KEY) !== undefined
    ) {
      await this.livePresent().onSocketsClosed(socks);
    }
    await cleanup;
    return socks.size;
  }

  /**
   * Closes every socket here, events and data, signed-in and anonymous
   * (4403; events sockets get `gone` "changed" first, so clients ask the API
   * again), for the platform's suspend (UserPresence.closeInstall). Unlike
   * closeSockets it records no access change: nothing here refuses a later
   * accept, so after a resume a reconnect is served as before. Returns the
   * number closed.
   */
  closeAllSockets(reason: string): number {
    this.viewers.clear();
    const why = String(reason).slice(0, 120);
    const all = this.ctx.getWebSockets();
    for (const ws of all) {
      const wsTags = this.ctx.getTags(ws);
      if (wsTags.includes(EVENTS_LIVE_PRESENT_TAG))
        this.livePresent().detach(ws);
      try {
        if (wsTags.includes(EVENTS_TAG)) ws.send(GONE_CHANGED);
        ws.close(4403, why);
      } catch {
        // already closed
      }
    }
    if (
      this.inlineEditRoomState !== null ||
      this.ctx.storage.kv.get("ie:room") !== undefined
    ) {
      this.inlineEditRoom().onSocketsClosed(all);
    }
    return all.length;
  }

  // ------------------------------------------------------------ comments (#682)

  /** Comments per person per minute; per signed-out IP; per artifact per day. */
  static readonly COMMENTS_PER_MIN = 30;
  static readonly COMMENTS_PER_MIN_IP = 10;
  static readonly COMMENTS_PER_DAY = 1000;

  /** Comments per rate key in the current minute; in memory, as `rate`. */
  private commentRate = new Map<string, number>();
  private commentMinute = -1;

  /**
   * Counts one new comment for `key` ("u:{id}" or "ip:{key}"): 429
   * rate_limited past the minute cap (the message ends "[retry:N]", seconds to
   * the next minute) or the artifact's daily cap. Inside the write's
   * transaction, so a refused comment counts for nothing.
   */
  private countComment(key: string, daily = true): void {
    const t = this.now();
    const minute = Math.floor(t / MINUTE_MS);
    if (minute !== this.commentMinute) {
      this.commentRate.clear();
      this.commentMinute = minute;
    }
    const k = rateKey(key);
    const n = (this.commentRate.get(k) ?? 0) + 1;
    const cap = k.startsWith("ip:")
      ? ArtifactRuntime.COMMENTS_PER_MIN_IP
      : ArtifactRuntime.COMMENTS_PER_MIN;
    if (n > cap) {
      const wait = Math.max(
        1,
        Math.ceil(((minute + 1) * MINUTE_MS - t) / 1000),
      );
      fail(
        "rate_limited",
        `Too many comments. Try again in a minute. [retry:${wait}]`,
      );
    }
    if (!daily) {
      this.commentRate.set(k, n);
      return;
    }
    const day = Math.floor(t / DAY_MS);
    const { n: today } = this.sql
      .exec<{ n: number }>(
        `insert into comment_limits (id, day, n) values (1, ?, 1)
         on conflict (id) do update set
           n = case when day = excluded.day then n + 1 else 1 end, day = excluded.day
         returning n`,
        day,
      )
      .one();
    if (today > ArtifactRuntime.COMMENTS_PER_DAY) {
      const wait = Math.max(1, Math.ceil(((day + 1) * DAY_MS - t) / 1000));
      fail(
        "rate_limited",
        `Too many comments on this artifact today. [retry:${wait}]`,
      );
    }
    this.commentRate.set(k, n);
  }

  private wordPreparing = 0;

  private wordRetry(): WordRetry | undefined {
    return this.ctx.storage.kv.get<WordRetry>("wordsRetry");
  }

  // Arm before the comment transaction: a reset after the local commit must not
  // leave a dirty row waiting for another request. A cold alarm may have no id.name.
  private async prepareWordMutation(): Promise<void> {
    this.ensureSchema();
    if (
      objectName(this.ctx, this.env) &&
      !this.ctx.storage.kv.get("wordsArtifactId")
    )
      this.ctx.storage.kv.put(
        "wordsArtifactId",
        objectName(this.ctx, this.env),
      );
    const retry = this.wordRetry();
    if (retry?.due != null && (this.wordPreparing > 1 || this.wordsPending()))
      return this.armAt(retry.due);
    const due = this.now() + WORD_RETRY_MS;
    this.ctx.storage.kv.put("wordsRetry", { failures: 0, due });
    await this.armAt(due);
  }

  private async wordMutation<T>(mutate: () => T): Promise<T> {
    this.wordPreparing++;
    try {
      await this.prepareWordMutation();
      return this.ctx.storage.transactionSync(mutate);
    } finally {
      this.wordPreparing--;
    }
  }

  private async indexedWords<T>(result: T): Promise<T> {
    await this.syncWords();
    return result;
  }

  private wordsPending(): boolean {
    return (
      this.sql.exec("select 1 from dirty_words limit 1").toArray().length > 0
    );
  }

  // A thread delete can retire 201 comments. A copy can add thousands: its remainder
  // drains in bounded alarm batches. The local queue survives an interrupted D1 write.
  private async syncWords(maxBatches = 11, fromAlarm = false): Promise<void> {
    await this.ctx.blockConcurrencyWhile(async () => {
      try {
        if (this.wordsPending())
          await flushWords(
            this.sql,
            this.env.DB,
            this.artifactId(),
            maxBatches,
          );
      } catch (error) {
        // The authoritative comment already committed. A retry of add/reply would duplicate it.
        logError("user_words_index_failed", error, {
          objectId: this.ctx.id.toString(),
        });
        if (fromAlarm) {
          const failures = (this.wordRetry()?.failures ?? 0) + 1;
          const due =
            failures >= WORD_MAX_FAILURES
              ? null
              : this.now() + WORD_RETRY_MS * 2 ** (failures - 1);
          this.ctx.storage.kv.put("wordsRetry", { failures, due });
        } else {
          const due = this.wordRetry()?.due;
          if (due != null) await this.armAt(due);
        }
        return;
      }
      if (this.wordsPending()) {
        // A whole batch committed. Give the remainder a fresh retry budget.
        const due = this.now() + WORD_RETRY_MS;
        this.ctx.storage.kv.put("wordsRetry", { failures: 0, due });
        if (!fromAlarm) await this.armAt(due);
      } else if (this.wordPreparing === 0) {
        this.ctx.storage.kv.delete("wordsRetry");
        if (
          !fromAlarm &&
          !this.pendingIndex() &&
          !this.pendingHeldRetry() &&
          !(serverThumbnails(this.env) && this.pendingThumbnail()) &&
          !Number.isFinite(this.viewers.due) &&
          !Number.isFinite(this.agentRuns.due()) &&
          !Number.isFinite(this.livePresent().nextAlarmAt()) &&
          this.nextHostedAiAlarmDue(this.now()) === null &&
          this.ctx.getWebSockets().length === 0
        )
          await this.ctx.storage.deleteAlarm();
      }
    });
  }

  /** #4935: serialize with live projections so a backfill cannot overwrite a reply. */
  async backfillInboxThreads(ids: string[]): Promise<void> {
    this.ensureSchema();
    await this.ctx.blockConcurrencyWhile(async () => {
      const db = this.env.DB;
      await db.batch(
        inboxThreadStatements(db, this.sql, this.artifactId(), ids),
      );
    });
  }

  async backfillWords(after: number): Promise<number | null> {
    this.ensureSchema();
    if (after === 0) {
      this.ctx.storage.transactionSync(() =>
        markLegacyOwnWordsMirrors(this.sql),
      );
    }
    const rows = this.sql
      .exec<{ id: string; thread_id: string; n: number }>(
        "select id, thread_id, rowid as n from comments where rowid > ? order by rowid limit 20",
        after,
      )
      .toArray();
    if (!rows.length && !this.wordsPending()) return null;
    await this.wordMutation(() => {
      for (const row of rows)
        this.sql.exec(
          "insert or replace into dirty_words values (?,?)",
          row.id,
          row.thread_id,
        );
    });
    // Dirty work is never a terminal page.
    await this.syncWords(WORD_BACKFILL_BATCHES);
    if (this.wordsPending()) return rows.at(-1)?.n ?? after;
    return rows.length === 20 ? (rows.at(-1)?.n ?? null) : null;
  }

  async dedupLegacyMirrors(): Promise<{ marked: number; complete: boolean }> {
    this.ensureSchema();
    const marked = this.ctx.storage.transactionSync(() =>
      markLegacyOwnWordsMirrors(this.sql),
    );
    // A retry may mark nothing while an earlier frame still owns dirty work.
    await this.syncWords(WORD_BACKFILL_BATCHES);
    return {
      marked,
      complete: this.wordPreparing === 0 && !this.wordsPending(),
    };
  }

  /** #5034: a per-person tag, assigned only by an authorized interactive upgrade. */
  private get agentRuns() {
    return new AgentRuns(this.sql, (actor, run) => {
      const msg = JSON.stringify({ type: "agent_run", run });
      for (const ws of this.ctx.getWebSockets(agentTag(actor))) {
        try {
          ws.send(msg);
        } catch {
          // Closing socket. The receipt is also available on reconnect.
        }
      }
    });
  }

  /** Only a comment from a verified bus session can answer a run. */
  private answerAgentRunsByComment(threadId: string, actor: StoredActor) {
    const identity =
      actor.kind === "user" ? actor.agent?.identity?.identityId : undefined;
    if (!identity) return;
    const now = this.now();
    this.agentRuns.expire(now);
    this.agentRuns.reply(
      threadId,
      { userId: actor.ref, identityId: identity },
      now,
    );
  }

  /** `by` is set only for a write made by a verified bus session. */
  private answerAgentRunsByData(by?: AgentRunActor) {
    if (!by) return;
    const now = this.now();
    this.agentRuns.expire(now);
    this.agentRuns.dataWrite(by, now);
  }

  async beginAgentRun(input: AgentRunInput) {
    const runs = this.agentRuns;
    const now = this.now();
    runs.expire(now);
    const started = this.ctx.storage.transactionSync(() =>
      runs.begin(input, now),
    );
    if (!("error" in started)) await this.armAt(runs.due());
    return started;
  }

  agentRunFeed(actor: string, owner: string) {
    this.agentRuns.expire(this.now());
    return this.agentRuns.feed(actor, owner);
  }

  agentRunList(actor: string, working?: { identityId: string; since: number }) {
    const runs = this.agentRuns;
    runs.expire(this.now());
    if (working) runs.working(actor, working.identityId, working.since);
    return runs.list(actor);
  }

  pendingAgentRun(runId: string, owner: string) {
    this.agentRuns.expire(this.now());
    return this.agentRuns.pending(runId, owner);
  }

  settleAgentRun(
    runId: string,
    state: Parameters<AgentRuns["settle"]>[1],
    deliveredTo?: string,
  ) {
    return this.agentRuns.settle(runId, state, this.now(), deliveredTo);
  }

  cancelAgentRun(actor: string, runId: string) {
    this.agentRuns.expire(this.now());
    return this.agentRuns.cancel(actor, runId, this.now());
  }

  /** #4201: Only events sockets authorized for comments.read learn open thread counts. */
  private broadcastComments(): void {
    const msg = JSON.stringify({ type: "comments", open: openCount(this.sql) });
    for (const ws of this.ctx.getWebSockets(EVENTS_COMMENTS_TAG)) {
      try {
        ws.send(msg);
      } catch {
        // closing socket
      }
    }
  }

  /** #5211: Emit hosted built-in agent live status to events sockets authorized for comments.read. */
  broadcastAiStatus(status: {
    agentKey: string;
    threadId?: string;
    phase: string;
    label: string;
    model?: string;
    active: boolean;
  }): void {
    const msg = JSON.stringify({ type: "ai_status", ...status });
    for (const ws of this.ctx.getWebSockets(EVENTS_COMMENTS_TAG)) {
      try {
        ws.send(msg);
      } catch {
        // closing socket
      }
    }
  }

  // Persist only the IDs, model and remaining limits. The row lives with its
  // Ask so a late answer can get an expiry notice without keeping an alarm.
  async pauseHostedAi(task: AnswerTask, prompt: string): Promise<void> {
    this.ensureSchema();
    const context = answerContext(this.sql, task);
    if (!context || task.requestId || context.prompt.trim() !== prompt.trim())
      return;
    const queued = this.ctx.storage.transactionSync(() => {
      this.sql.exec(
        "insert or ignore into assistant_asks(comment_id,task) values (?,?)",
        task.commentId,
        JSON.stringify({ ...task, requestId: context.requestId }),
      );
      // An answer can arrive before the first turn finishes settling.
      return (
        !!context.answer && this.queueAnswer(task.commentId, context.answer.at)
      );
    });
    if (queued) await this.armAnswer();
  }

  private armAnswer() {
    const now = this.now();
    return this.armAt(
      this.hostedAiDraining ? now + HOSTED_AI_JOB_LEASE_MS : now,
    );
  }

  /** Called inside the pick transaction. Never store a second copy of the
   * answer or send its text to the general-purpose mention job runner. */
  private queueAnswer(commentId: string, at: string) {
    const row = this.sql
      .exec<{ task: string }>(
        "update assistant_asks set consumed=1 where comment_id=? and consumed=0 returning task",
        commentId,
      )
      .toArray()[0];
    if (!row) return false;
    const task = JSON.parse(row.task) as AnswerTask;
    const now = this.now();
    this.sql.exec(
      "insert into hosted_ai_jobs (id,artifact_id,thread_id,user_id,prompt,created_at,state,due) values (?,?,?,?,?,?,'answer_ready',?)",
      `answer:${commentId}`,
      this.artifactId(),
      task.threadId,
      task.userId,
      JSON.stringify({ task, at }),
      now,
      now,
    );
    return true;
  }

  private hostedAiDraining = false;

  /**
   * Optional test override for executing queued `@Assistant` comment-reply jobs
   * inside this DO (defaults to dynamic import of `executeHostedAiCommentReplyJob`).
   */
  hostedAiJobRunner: (
    env: Env,
    job: {
      artifactId: string;
      threadId: string;
      commentId?: string;
      userId: string;
      prompt: string;
    },
    onStatus: (status: {
      agentKey: string;
      threadId?: string;
      phase: string;
      label: string;
      model?: string;
      active: boolean;
    }) => void,
    exec?: Pick<ExecutionContext, "waitUntil">,
  ) => Promise<boolean> = async (env, job, onStatus, exec) => {
    const { executeHostedAiCommentReplyJob } = await import(
      "../ai/dispatch.js"
    );
    return executeHostedAiCommentReplyJob({
      env,
      artifactId: job.artifactId,
      threadId: job.threadId,
      commentId: job.commentId,
      userId: job.userId,
      prompt: job.prompt,
      exec,
      onStatus,
      onCreditDenial: (event) => sendCreditDenial(this.ctx, event),
    });
  };

  private hostedAiTableExists(): boolean {
    if (!this.ready) return false;
    try {
      return (
        this.ctx.storage.sql
          .exec(
            "select 1 from sqlite_master where type = 'table' and name = 'hosted_ai_jobs'",
          )
          .toArray().length > 0
      );
    } catch {
      return false;
    }
  }

  private nextHostedAiAlarmDue(now: number): number | null {
    this.ensureSchema();
    const pendingRow = this.sql
      .exec<{ due: number | null }>(
        "select min(due) as due from hosted_ai_jobs where state in ('pending','answer_ready')",
      )
      .toArray()[0];
    const runningRow = this.sql
      .exec<{ due: number | null }>(
        "select min(due) as due from hosted_ai_jobs where state = 'running'",
      )
      .toArray()[0];
    let best: number | null = null;
    if (typeof pendingRow?.due === "number") {
      // Never re-arm a past/immediate alarm while a drain loop is already running
      // (avoids an infinite tight alarm busy-loop when Job 2 arrives during Job 1).
      const d = this.hostedAiDraining
        ? Math.max(pendingRow.due, now + HOSTED_AI_JOB_LEASE_MS)
        : pendingRow.due;
      best = d;
    }
    if (typeof runningRow?.due === "number") {
      // Ensure stale evicted `running` jobs are always reaped when their lease expires.
      const d = this.hostedAiDraining
        ? Math.max(runningRow.due, now + HOSTED_AI_JOB_LEASE_MS)
        : runningRow.due;
      best = best === null ? d : Math.min(best, d);
    }
    return best;
  }

  private hasDueHostedAiJobOrStale(now: number): boolean {
    this.ensureSchema();
    const row = this.sql
      .exec<{ n: number }>(
        "select count(*) as n from hosted_ai_jobs where (state in ('pending','answer_ready') and due <= ?) or (state = 'running' and due <= ?)",
        now,
        now,
      )
      .toArray()[0];
    return (row?.n ?? 0) > 0;
  }

  private claimNextHostedAiJob(now: number): {
    id: string;
    artifact_id: string;
    thread_id: string;
    user_id: string;
    prompt: string;
  } | null {
    this.ensureSchema();
    // Mark interrupted in-flight jobs failed rather than re-running and double-posting replies.
    this.sql.exec(
      "update hosted_ai_jobs set state = 'failed', last_error = 'interrupted' where state = 'running' and due <= ?",
      now,
    );
    const row = this.sql
      .exec<{
        id: string;
        artifact_id: string;
        thread_id: string;
        user_id: string;
        prompt: string;
      }>(
        "select id, artifact_id, thread_id, user_id, prompt from hosted_ai_jobs where state in ('pending','answer_ready') and due <= ? order by created_at asc limit 1",
        now,
      )
      .toArray()[0];
    if (!row) return null;
    this.sql.exec(
      "update hosted_ai_jobs set state = 'running', due = ? where id = ?",
      now + HOSTED_AI_JOB_LEASE_MS,
      row.id,
    );
    return row;
  }

  private async drainHostedAiJobs(): Promise<void> {
    if (this.hostedAiDraining) return;
    this.hostedAiDraining = true;
    try {
      while (true) {
        if (!this.hostedAiTableExists()) break;
        let job: ReturnType<typeof this.claimNextHostedAiJob>;
        try {
          job = this.claimNextHostedAiJob(this.now());
        } catch {
          break;
        }
        if (!job) break;
        try {
          if (job.id.startsWith("answer:")) {
            const { executeAnswer } = await import("../ai/answer.js");
            const { task, at } = JSON.parse(job.prompt) as {
              task: AnswerTask;
              at: string;
            };
            const live = () => {
              const context = answerContext(this.sql, task);
              return context?.answer && context.answer.at === at
                ? context
                : null;
            };
            await executeAnswer(
              this.env,
              job.artifact_id,
              task,
              live,
              this.ctx,
            );
          } else
            await this.hostedAiJobRunner(
              this.env,
              {
                artifactId: job.artifact_id,
                threadId: job.thread_id,
                commentId: job.id.startsWith("comment:")
                  ? job.id.slice("comment:".length)
                  : undefined,
                userId: job.user_id,
                prompt: job.prompt,
              },
              (status) => this.broadcastAiStatus(status),
              this.ctx,
            );
        } catch (err) {
          logWarn("hosted_ai_do_job_failed", err, {
            artifactId: job.artifact_id,
            threadId: job.thread_id,
            jobId: job.id,
          });
        } finally {
          // Guard against destroy() wiping DO SQLite mid-job (never throw or recreate tables).
          try {
            if (this.hostedAiTableExists()) {
              this.ctx.storage.sql.exec(
                "delete from hosted_ai_jobs where id = ?",
                job.id,
              );
            }
          } catch {
            // Storage already destroyed.
          }
        }
      }
      // Clean up any stale failed rows left behind by prior evictions.
      try {
        if (this.hostedAiTableExists()) {
          this.ctx.storage.sql.exec(
            "delete from hosted_ai_jobs where state = 'failed' and due <= ?",
            this.now(),
          );
        }
      } catch {
        // Storage already destroyed.
      }
    } finally {
      this.hostedAiDraining = false;
    }
  }

  /**
   * #5246: RPC-only internal method to enqueue an asynchronous `@Assistant`
   * comment-reply turn inside this ArtifactRuntime Durable Object (off the
   * HTTP Worker's 30s `ctx.waitUntil` cap, zero new DO classes).
   * Never exposed on public HTTP fetch routes. Does NOT hold
   * `blockConcurrencyWhile` around AI inference I/O so concurrent comments and
   * WebSockets continue flowing freely.
   *
   * Execution runs inside the DO `alarm()` handler so it is durable across
   * eviction and avoids idle shutdown even on compatibility dates `< 2026-10-01`.
   */
  async enqueueHostedAiCommentReply(input: {
    artifactId: string;
    threadId: string;
    commentId?: string;
    userId: string;
    prompt: string;
  }): Promise<{ queued: true; jobId: string }> {
    const expectedId = this.artifactId();
    if (
      !input ||
      input.artifactId !== expectedId ||
      typeof input.threadId !== "string" ||
      !input.threadId.trim() ||
      typeof input.userId !== "string" ||
      !input.userId.trim() ||
      typeof input.prompt !== "string" ||
      !input.prompt.trim()
    ) {
      fail("bad_request", "invalid hosted AI comment job");
    }
    this.ensureSchema();
    // Tie new turns to the exact trigger, even when two pending replies have
    // identical text. Jobs queued by earlier versions have opaque random IDs.
    const jobId = input.commentId ? `comment:${input.commentId}` : newId();
    const now = this.now();
    this.sql.exec(
      "insert into hosted_ai_jobs (id, artifact_id, thread_id, user_id, prompt, created_at, state, due, last_error) values (?, ?, ?, ?, ?, ?, 'pending', ?, null)",
      jobId,
      input.artifactId,
      input.threadId,
      input.userId,
      input.prompt.slice(0, COMMENT_BODY_MAX),
      now,
      now,
    );
    await this.armAt(
      this.hostedAiDraining ? now + HOSTED_AI_JOB_LEASE_MS : now,
    );
    return { queued: true, jobId };
  }

  private checkBody(body: string, allowEmpty = false): void {
    // #2508: a comment with pictures may have no text.
    if (allowEmpty && typeof body === "string" && body.trim() === "") return;
    if (!bodyOk(body))
      fail(
        "invalid_body",
        `A comment is 1 to ${COMMENT_BODY_MAX} characters after trimming`,
      );
  }

  /** Threads by newest activity (at most 500, 200 replies each) and the open count. */
  commentsList(
    status: CommentStatus | "all",
    since?: LatestActivity,
  ): StoredList {
    this.ensureSchema();
    return listThreads(this.sql, status, undefined, since);
  }

  /**
   * #2953, internal (the first-comment scan): each person's earliest comment
   * typed in the web app on this page, one grouped query. Only the author ref
   * and the time leave: no body, no thread, no list truncation. An agent's,
   * a guest's and an untyped comment never appear (#1797). `at` is ISO text.
   */
  commentsTypedFirsts(): { ref: string; at: string }[] {
    this.ensureSchema();
    return this.sql
      .exec<{ ref: string; at: string }>(
        `select json_extract(author, '$.ref') as ref, min(created_at) as at
           from comments
          where json_extract(author, '$.kind') = 'user'
            and json_extract(author, '$.typed') = 1
            and json_extract(author, '$.agent') is null
            and json_extract(author, '$.ref') is not null
          group by ref`,
      )
      .toArray();
  }

  /** Page through live person mentions after a grant, including pre-upgrade comments. */
  commentsOpenMentions(userId: string | null, after: number) {
    this.ensureSchema();
    return this.sql
      .exec<{
        cursor: number;
        userId: string;
        threadId: string;
        id: string;
        body: string;
        author: string;
        createdAt: string;
        editedAt: string | null;
        held: number;
      }>(
        `select m.rowid as cursor, m.key as userId, t.id as threadId,
              c.id, c.body, c.author, c.created_at as createdAt, c.edited_at as editedAt,
              exists(select 1 from comment_targets h where h.comment_id = c.id and h.kind = 'held' and h.owner = m.key) as held
         from comment_targets m join comment_threads t on t.id = m.thread_id join comments c on c.id = m.comment_id
        where m.kind = 'person' and m.state in ('deferred','noted') and t.status = 'open'
          and (?1 is null or m.key = ?1) and m.rowid > ?2 order by m.rowid limit 50`,
        userId,
        after,
      )
      .toArray()
      .map(({ cursor, userId, threadId, held, author, ...fields }) => ({
        cursor,
        userId,
        threadId,
        held,
        comment: { ...fields, author: JSON.parse(author) as StoredActor },
      }));
  }

  /** One thread, or not_found. */
  commentsGet(threadId: string): StoredThread {
    this.ensureSchema();
    const t = getThread(this.sql, threadId);
    if (!t) fail("not_found", "Not found");
    return t;
  }

  /** #3168: one thread plus the artifact's latest activity instant (for list_comments cursor). */
  commentsGetWithLatest(
    threadId: string,
    settleFor?: {
      owner: string;
      identityId: string;
      keys: string[];
      commentId?: string;
    },
  ): {
    thread: StoredThread;
    latest: LatestActivity;
  } {
    this.ensureSchema();
    let thread = getThread(this.sql, threadId);
    if (!thread) fail("not_found", "Not found");
    if (settleFor?.owner && settleFor.identityId) {
      let commentIds: string[] | undefined;
      if (settleFor.commentId !== undefined) {
        const at = thread.comments.findIndex(
          (c) => c.id === settleFor.commentId,
        );
        if (at !== -1) {
          const keep = new Set([0, Math.max(0, at - 1), at]);
          commentIds = thread.comments
            .filter((_, n) => keep.has(n))
            .map((c) => c.id);
        } else {
          commentIds = [];
        }
      }
      const settled = this.ctx.storage.transactionSync(() =>
        settleThreadTargetsForAgent(this.sql, threadId, {
          owner: settleFor.owner,
          identityId: settleFor.identityId,
          keys: settleFor.keys,
          commentIds,
        }),
      );
      if (settled.length > 0) {
        thread = getThread(this.sql, threadId) ?? thread;
        this.broadcastComments();
      }
    }
    return { thread, latest: latestActivity(this.sql) };
  }

  /**
   * Takes one comment's worth of the limits (minute per person or IP, day per
   * artifact) without storing anything: the route calls it before it reads a
   * version's file to verify a quote, so a refused quote counts.
   */
  commentsTake(rate: string): void {
    this.ensureSchema();
    this.ctx.storage.transactionSync(() => this.countComment(rate));
  }

  // The result IDs and the write share one SQLite transaction. Rebuild the
  // response from current rows (including edits/deletions), never stored text.
  commentsReceived(key: string): boolean {
    this.ensureSchema();
    return (
      key.startsWith("mobile:") && this.ctx.storage.kv.get(key) !== undefined
    );
  }

  private mobileReceipt(request?: MobileRequest) {
    if (!request) return;
    const receipt = this.ctx.storage.kv.get<{
      digest: string;
      threadId: string;
      commentId: string;
    }>(request.key);
    if (receipt && receipt.digest !== request.digest)
      fail("conflict", "This request ID was already used.");
    return receipt;
  }

  private rememberMobile(
    request: MobileRequest | undefined,
    threadId: string,
    commentId: string,
  ) {
    if (request)
      this.ctx.storage.kv.put(request.key, {
        digest: request.digest,
        threadId,
        commentId,
      });
  }

  /** A new thread with its root comment. `rate`: "u:{id}" or "ip:{key}"; `counted`: commentsTake already took it. */
  async commentsAdd(a: {
    threadId?: string;
    commentId?: string;
    actor: StoredActor;
    rate: string;
    mobile?: MobileRequest;
    counted?: boolean;
    anchor: Anchor;
    version: number;
    body: string;
    /** #2508: the comment carries pictures, so its text may be empty. */
    allowEmpty?: boolean;
    /** #1535: the ask and mentions, already resolved by the service. */
    extras?: NewExtras;
    /** #1900: the agents this comment brings into the thread. */
    participants?: StoredParticipant[];
  }): Promise<Replayable<StoredThread>> {
    this.checkBody(a.body, a.allowEmpty);
    const out = await this.wordMutation(() => {
      const prior = this.mobileReceipt(a.mobile);
      if (prior) {
        const saved = getThread(this.sql, prior.threadId);
        if (!saved) fail("conflict", "This comment is no longer available.");
        return { ...saved, replayed: true as const };
      }
      if (!a.counted) this.countComment(a.rate);
      if (
        a.extras?.ask?.replaces &&
        isAnswerLocked(this.sql, a.extras.ask.replaces, this.now())
      )
        fail("conflict", "This card is currently being confirmed.");
      const t = insertThread(this.sql, this.iso(), a);
      if (a.participants) addParticipants(this.sql, t.id, a.participants);
      if (t.comments[0]) this.rememberMobile(a.mobile, t.id, t.comments[0].id);
      return t;
    });
    if (!("replayed" in out)) {
      this.broadcastComments();
      this.answerAgentRunsByComment(out.id, a.actor);
    }
    return this.indexedWords(out);
  }

  /** A reply. It never reopens a resolved thread. At most COMMENTS_MAX_REPLIES a thread (409 conflict). */
  async commentsReply(a: {
    threadId: string;
    actor: StoredActor;
    rate: string;
    mobile?: MobileRequest;
    body: string;
    /** #2508: the comment carries pictures, so its text may be empty. */
    allowEmpty?: boolean;
    extras?: NewExtras;
    /** #1900: the agents this comment brings into the thread. */
    participants?: StoredParticipant[];
    /** #5455: roster/role keys representing this linked agent, to settle earlier queued/gone targets. */
    settleKeys?: string[];
    /** #2577: the comment this agent reply answers, and the agent's roster key (the service's verified author participant). */
    request?: { commentId: string; key: string; sessionKey?: string };
  }): Promise<Replayable<StoredComment>> {
    this.checkBody(a.body, a.allowEmpty);
    const out = await this.wordMutation(() => {
      const prior = this.mobileReceipt(a.mobile);
      if (prior) {
        const saved = getComment(this.sql, prior.threadId, prior.commentId);
        if (!saved) fail("conflict", "This comment is no longer available.");
        return { ...saved, replayed: true as const };
      }
      if (!threadExists(this.sql, a.threadId)) fail("not_found", "Not found");
      if (a.mobile && threadStatus(this.sql, a.threadId) !== "open")
        fail("conflict", "This thread was resolved.");
      if (replyCount(this.sql, a.threadId) >= COMMENTS_MAX_REPLIES)
        fail("conflict", "This thread has reached its reply limit");
      if (a.extras?.ask && threadStatus(this.sql, a.threadId) === "resolved")
        fail(
          "conflict",
          "This thread is resolved, so an ask on it could not be answered. Reopen it with resolve_comment { resolved: false }, or ask in a new thread.",
        );
      if (
        a.extras?.ask?.replaces &&
        isAnswerLocked(this.sql, a.extras.ask.replaces, this.now())
      )
        fail("conflict", "This card is currently being confirmed.");
      this.countComment(a.rate);
      const now = this.iso();
      let extras = a.extras;
      // #1614: a reply to the ask's author is stored, but its agents are only
      // told when the thread's bound allows it (otherwise no mention is kept
      // and the service sends nothing).
      if (
        extras?.asker &&
        !askerNoticeDue(
          this.sql,
          a.threadId,
          new Date(this.now() - ASKER_NOTICE_WINDOW_MS).toISOString(),
          ASKER_NOTICES_MAX,
        )
      )
        extras = { ...extras, asker: undefined };
      else if (extras?.asker) spendAsker(this.sql, a.threadId, now);
      // #2577: provenance, proved here so an edit or re-hold cannot slip in.
      const askedBy = a.request
        ? askedByOf(
            this.sql,
            a.threadId,
            a.request.commentId,
            a.actor,
            a.request.key,
            a.request.sessionKey,
          )
        : undefined;
      if (askedBy) extras = { ...extras, askedBy };
      // #5455: settle earlier queued/gone targets for this exact linked agent
      // BEFORE inserting the reply, so the reply never settles its own mentions.
      if (a.actor.kind === "user" && a.actor.agent?.identity?.identityId) {
        settleThreadTargetsForAgent(this.sql, a.threadId, {
          owner: a.actor.ref,
          identityId: a.actor.agent.identity.identityId,
          keys: a.settleKeys ?? [],
        });
      }
      const c = insertComment(this.sql, now, a.threadId, a.actor, a.body);
      if (extras) insertExtras(this.sql, a.threadId, c.id, extras);
      if (a.participants) addParticipants(this.sql, a.threadId, a.participants);
      this.rememberMobile(a.mobile, a.threadId, c.id);
      touchThread(this.sql, a.threadId, now);
      return getComment(this.sql, a.threadId, c.id) as StoredComment;
    });
    if (!("replayed" in out)) {
      this.broadcastComments();
      this.answerAgentRunsByComment(a.threadId, a.actor);
    }
    return this.indexedWords(out);
  }

  /**
   * Atomically validates an ask card for a server-action confirmation, consumes
   * the caller's minute rate-limit slot, and acquires a durable exclusive lock
   * in DO SQLite so concurrent edits, withdrawals, resolves, deletes, or
   * conflicting answers cannot race with the external D1 commit.
   */
  commentsAnswerReserve(a: {
    threadId: string;
    commentId: string;
    by: StoredActor;
    optionId: string;
    ownWords?: string;
    reason?: string;
    addToAnswer?: string;
    rate: string;
    canDecide: boolean;
    requireUnedited: boolean;
    requireUnanswered?: boolean;
    deferredOption?: string;
    allowIdempotentSameOption?: boolean;
    returnOnLockConflict?: boolean;
  }): {
    lockId: string;
    alreadyAnswered?: boolean;
    lockConflict?: boolean;
    comment?: StoredComment;
    editedAt: string | null;
    expiresAt: number;
  } {
    this.ensureSchema();
    return this.ctx.storage.transactionSync(() => {
      this.countComment(a.rate, false);
      const r = askRow(this.sql, a.threadId, a.commentId);
      if (!r) fail("not_found", "Not found");
      const decider = r.ask.decider ?? r.author;
      const isDecider = a.by.kind === "user" && a.by.ref === decider;
      if (!isDecider || a.by.ref !== r.author)
        fail(
          "forbidden",
          "Only the person who requested this confirmation can answer",
        );
      if (r.status === "resolved") fail("conflict", "This ask is closed");
      if (r.ask.replacedBy)
        fail("replaced", "A newer ask replaced this one: pick on that");
      if (r.ask.withdrawn) fail("withdrawn", "This ask was withdrawn");
      if (r.ask.shape === "signoff")
        fail("bad_request", "Signoff asks do not support server actions");
      // Mirror every answer-shape constraint enforced by `commentsAnswer` so
      // invalid payloads fail BEFORE any external D1 action commits.
      if (a.reason) fail("bad_request", "Only Not yet takes a reason");
      if (
        a.ownWords !== undefined ||
        a.addToAnswer !== undefined ||
        !r.ask.options.some((o) => o.id === a.optionId)
      )
        fail("bad_request", "Unknown option");
      if (!a.canDecide)
        fail(
          "not_decider",
          "You can no longer decide this: you cannot edit the page",
        );
      if (a.by.kind !== "user" || a.by.typed !== true || a.by.agent)
        fail(
          "conflict",
          "The original move confirmation card requires your direct approval.",
        );
      if (a.requireUnedited && r.editedAt !== null)
        fail(
          "conflict",
          "The original move confirmation card requires your direct approval.",
        );
      // Also upgrade pre-registry cards when their first effect is reserved.
      if (!r.ask.irreversible)
        this.sql.exec(
          "update comment_asks set irreversible=1 where comment_id=?",
          a.commentId,
        );
      if (a.requireUnanswered && r.ask.answer) {
        const sameAnswer =
          a.allowIdempotentSameOption === true &&
          r.ask.answer.optionId === a.optionId &&
          r.ask.answer.ownWords === a.ownWords &&
          r.ask.answer.by.kind === a.by.kind &&
          r.ask.answer.by.ref === a.by.ref;
        if (sameAnswer) {
          return {
            lockId: "",
            alreadyAnswered: true,
            comment: getComment(
              this.sql,
              a.threadId,
              a.commentId,
            ) as StoredComment,
            editedAt: r.editedAt,
            expiresAt: this.now() + ANSWER_LOCK_TTL_MS,
          };
        }
        // An explicitly deferred invitation has not authorized any action.
        if (
          !a.deferredOption ||
          r.ask.answer.optionId !== a.deferredOption ||
          r.ask.answer.by.ref !== a.by.ref ||
          r.ask.answer.by.kind !== "user" ||
          !r.ask.answer.by.typed
        )
          fail("conflict", "This ask has already been answered.");
      }
      const now = this.now();
      const lockId = acquireAnswerLock(
        this.sql,
        a.threadId,
        a.commentId,
        a.optionId,
        now,
        ANSWER_LOCK_TTL_MS,
      );
      if (!lockId) {
        if (a.returnOnLockConflict === true) {
          const active = getActiveAnswerLock(this.sql, a.commentId, now);
          if (active && active.optionId === a.optionId) {
            return {
              lockId: "",
              lockConflict: true,
              editedAt: r.editedAt,
              expiresAt: now + ANSWER_LOCK_TTL_MS,
            };
          }
        }
        fail("conflict", "This confirmation is already in progress.");
      }
      return {
        lockId,
        editedAt: r.editedAt,
        expiresAt: now + ANSWER_LOCK_TTL_MS,
      };
    });
  }

  /** Releases a confirmation reservation lock when the pre-commit action fails. */
  commentsAnswerRelease(a: { commentId: string; lockId: string }): void {
    this.ensureSchema();
    this.ctx.storage.transactionSync(() => {
      releaseAnswerLock(this.sql, a.commentId, a.lockId);
    });
  }

  /**
   * Answers an ask (#1535). Not found without one; forbidden unless the caller
   * is an addressee (the person, or the member whose agent was asked); conflict
   * once the thread is resolved (the ask is closed); bad_request for an
   * option the ask does not have. The answer may be changed until then.
   */
  async commentsAnswer(a: {
    threadId: string;
    commentId: string;
    by: StoredActor;
    /** The option picked; "" with `ownWords` (#2895). */
    optionId: string;
    /** #2895: "Something else": the person's own words, trimmed, 1 to 1,000 characters (the service checked). */
    ownWords?: string;
    reason?: string;
    addToAnswer?: string;
    rate: string;
    mobile?: MobileRequest;
    /** True when `commentsAnswerReserve` already counted this call's minute limit. */
    counted?: boolean;
    /** Reservation lock token returned by `commentsAnswerReserve`. */
    lockId?: string;
    /** True when the external D1 side-effect already durably committed this exact decision while another caller held the DO lock. */
    allowAlreadyCommitted?: boolean;
    /** Optional expected `editedAt` revision guard (`null` requires an unedited card). */
    expectedEditedAt?: string | null;
    notificationApproval?: boolean;
    /** #2263: the service verified a passkey assertion for this pick (required on a confirm ask). */
    verified?: "passkey";
    /** #2381: the caller may edit the page (a decider must still). */
    canDecide: boolean;
    /** #2381: the caller is a guest-role member (marked on a weigh-in). */
    guest: boolean;
  }): Promise<{
    comment: StoredComment;
    unchanged: boolean;
    decided: boolean;
  }> {
    let queued = false;
    const out = await this.wordMutation(() => {
      if (!a.counted) this.countComment(a.rate, false);
      const nowMs = this.now();
      let lockExpired = false;
      if (a.lockId !== undefined) {
        if (
          !holdsAnswerLock(this.sql, a.commentId, a.lockId, nowMs, a.optionId)
        ) {
          if (isAnswerLocked(this.sql, a.commentId, nowMs))
            fail("conflict", "This confirmation is already in progress.");
          // Reservation lock expired or was purged during `beforeCommit()`
          // (which already succeeded). Still finish recording the answer as
          // long as no other active lock holds the card and open / unedited /
          // not-withdrawn / not-replaced / unanswered checks still pass.
          lockExpired = true;
        }
      } else if (a.allowAlreadyCommitted) {
        // D1 already durably committed this exact decision; ONLY allow
        // idempotent completion when no active reservation holds a DIFFERENT
        // option on this card. Never bypass or clear another option's lock.
        const active = getActiveAnswerLock(this.sql, a.commentId, nowMs);
        if (
          active &&
          (active.optionId === "" || active.optionId !== a.optionId)
        ) {
          fail("conflict", "This confirmation is already in progress.");
        }
        lockExpired = true;
      } else if (isAnswerLocked(this.sql, a.commentId, nowMs)) {
        fail("conflict", "This confirmation is already in progress.");
      }
      const r = askRow(this.sql, a.threadId, a.commentId);
      if (!r) fail("not_found", "Not found");
      // Never replay over a changed decision, or turn a delayed pick into a
      // confirmation, action, or weigh-in. Check inside the write transaction.
      if (a.mobile) {
        const prior = this.mobileReceipt(a.mobile);
        if (
          r.editedAt ||
          r.ask.confirm ||
          r.ask.irreversible ||
          r.ask.shape ||
          r.ask.options.some((option) => option.action || option.highStakes) ||
          a.by.ref !== (r.ask.decider ?? r.author) ||
          (r.ask.answer &&
            (!prior ||
              r.ask.answer.optionId !== a.optionId ||
              r.ask.answer.by.ref !== a.by.ref)) ||
          (prior && !r.ask.answer)
        )
          fail("conflict", "This decision needs review.");
      }
      // Close the gap between the iPhone's live read and the actual write.
      // A handoff must not silently turn an approval into a weigh-in.
      if (
        a.notificationApproval &&
        (r.editedAt ||
          r.ask.answer ||
          a.by.ref !== (r.ask.decider ?? r.author) ||
          notificationOption(r.ask) !== a.optionId)
      )
        fail("conflict", "This notification no longer applies.");
      if (a.expectedEditedAt !== undefined && r.editedAt !== a.expectedEditedAt)
        fail(
          "conflict",
          "The original move confirmation card requires your direct approval.",
        );
      const author = r.author;
      const decider = r.ask.decider ?? author;
      const isDecider = a.by.kind === "user" && a.by.ref === decider;
      const asked =
        a.by.kind === "user" &&
        r.ask.to.some(
          (p) => (p.kind === "user" ? p.key : p.owner) === a.by.ref,
        );
      if (!asked && !isDecider)
        fail("forbidden", "Only the people asked can answer");
      if (r.status === "resolved") fail("conflict", "This ask is closed");
      // A newer ask replaced this one: a stale card cannot approve it (#2323).
      if (r.ask.replacedBy)
        fail("replaced", "A newer ask replaced this one: pick on that");
      // #2511: a withdrawn ask takes no picks.
      if (r.ask.withdrawn) fail("withdrawn", "This ask was withdrawn");
      if (
        lockExpired &&
        r.ask.answer &&
        (r.ask.answer.optionId !== a.optionId ||
          r.ask.answer.ownWords !== a.ownWords)
      )
        fail("conflict", "This ask has already been answered.");
      if (r.ask.shape === "signoff") {
        if (!asked || !a.by.typed || a.by.agent || a.guest)
          fail(
            "forbidden",
            "Only a named person can sign off in their browser",
          );
        if (
          a.ownWords !== undefined ||
          !["ready", "not_yet"].includes(a.optionId) ||
          (a.optionId === "not_yet") !== !!a.reason
        )
          fail("bad_request", "Pick Ready, or give a reason for Not yet");
        const latest = new Map((r.ask.history ?? []).map((p) => [p.by.ref, p]));
        const mine = latest.get(a.by.ref);
        const unchanged =
          mine?.optionId === a.optionId && mine.reason === a.reason;
        if (r.ask.answer && !unchanged)
          fail("conflict", "Everyone has already signed off");
        let decided = !!r.ask.answer;
        if (!unchanged) {
          const at = this.iso();
          const pick = {
            by: a.by,
            at,
            optionId: a.optionId,
            ...(a.reason ? { reason: a.reason } : {}),
          };
          latest.set(a.by.ref, pick);
          decided = r.ask.to.every(
            (p) => latest.get(p.key)?.optionId === "ready",
          );
          if (
            a.optionId === "not_yet" &&
            pickCount(this.sql, a.commentId, a.by.ref) >= PICKS_PER_PERSON_MAX
          )
            fail(
              "rate_limited",
              "You have changed your sign-off too many times",
            );
          addPick(this.sql, a.commentId, pick);
          if (decided) setAnswer(this.sql, a.commentId, pick);
          touchThread(this.sql, a.threadId, at);
        }
        return {
          comment: getComment(
            this.sql,
            a.threadId,
            a.commentId,
          ) as StoredComment,
          unchanged,
          decided,
        };
      }
      if (a.reason) fail("bad_request", "Only Not yet takes a reason");
      if (
        a.ownWords === undefined &&
        !r.ask.options.some((o) => o.id === a.optionId)
      )
        fail("bad_request", "Unknown option");
      // #2381: a risky ask has no one to weigh in: only its decider picks.
      const risky = r.ask.options.some((o) => o.action || o.highStakes);
      if (risky && !isDecider)
        fail(
          "forbidden",
          "Only the person this was asked of can answer a risky ask",
        );
      if (isDecider && !a.canDecide)
        fail(
          "not_decider",
          "You can no longer decide this: you cannot edit the page",
        );
      // The same option again (a retry, a double click) changes nothing the asker needs to hear.
      const mine = [...(r.ask.history ?? [])]
        .reverse()
        .find((p) => p.by.ref === a.by.ref);
      const typedNow =
        a.by.kind === "user" && a.by.typed === true && !a.by.agent;
      let words = a.ownWords;
      let startedFromOptionId: string | undefined;
      if (a.addToAnswer !== undefined) {
        if (!isDecider || !typedNow || a.guest)
          fail("forbidden", "Only the decider can add to their answer");
        const prior = r.ask.answer;
        if (
          !prior ||
          prior.at !== a.addToAnswer ||
          !mayExtendAnswer(r.ask) ||
          prior.by.ref !== decider
        )
          fail(
            "conflict",
            "This answer changed or cannot take additional words",
          );
        startedFromOptionId =
          prior.startedFromOptionId ?? (prior.optionId || undefined);
        if (!words)
          fail("bad_request", "Write something to add to your answer");
        if (prior.ownWords) words = `${prior.ownWords}\n${words}`;
        if (words.length > OWN_WORDS_MAX)
          fail(
            "bad_request",
            `Your answer is at most ${OWN_WORDS_MAX} characters`,
          );
      }
      // The decider's repeat is a no-op only when it would change neither the pick
      // nor the decision (same option, same typed and verified): else both are written.
      const unchanged = isDecider
        ? mine?.optionId === a.optionId &&
          mine?.ownWords === words &&
          r.ask.answer?.optionId === a.optionId &&
          r.ask.answer?.ownWords === words &&
          (r.ask.answer.by.kind === "user" &&
            r.ask.answer.by.typed === true) === typedNow &&
          (r.ask.answer.verified ?? null) === (a.verified ?? null)
        : mine?.optionId === a.optionId && mine?.ownWords === words;
      // Another client can choose the same option with different authorship.
      // A late duplicate must never turn a token pick into a person's answer.
      if (a.mobile && r.ask.answer && !unchanged)
        fail("conflict", "This decision needs review.");
      // #2886: on an action ask an untyped pick (a token, an agent) by the
      // decider is data in `picks`; it never replaces a typed decision.
      const keepTyped =
        isDecider &&
        risky &&
        !typedNow &&
        r.ask.answer?.by.kind === "user" &&
        r.ask.answer.by.typed === true;
      const clock = this.iso();
      // The answer timestamp also guards stale addenda, including two picks in one millisecond.
      const now =
        mine && clock <= mine.at
          ? new Date(Date.parse(mine.at) + 1).toISOString()
          : clock;
      // The cap is for weigh-ins and for untyped picks kept beside a typed decision: a decision is never refused by it.
      if (
        !unchanged &&
        (!isDecider || keepTyped) &&
        a.by.kind === "user" &&
        pickCount(this.sql, a.commentId, a.by.ref) >= PICKS_PER_PERSON_MAX
      )
        fail(
          "rate_limited",
          "You have changed your view on this ask too many times.",
        );
      if (!unchanged) {
        // An answer from before deciders becomes the first pick on record.
        if (r.legacy && r.ask.history?.[0])
          addPick(this.sql, a.commentId, r.ask.history[0]);
        addPick(this.sql, a.commentId, {
          optionId: a.optionId,
          ...(words !== undefined ? { ownWords: words } : {}),
          by: a.by,
          at: now,
          ...(a.verified === "passkey" ? { verified: "passkey" as const } : {}),
          ...(a.guest ? { guest: true } : {}),
          ...(isDecider && !keepTyped ? { decision: true as const } : {}),
        });
        if (isDecider && !keepTyped)
          setAnswer(this.sql, a.commentId, {
            ...(a.notificationApproval
              ? { notificationApproval: true as const }
              : {}),
            ...(startedFromOptionId ? { startedFromOptionId } : {}),
            optionId: a.optionId,
            ...(words !== undefined ? { ownWords: words } : {}),
            by: a.by,
            at: now,
            ...(a.verified === "passkey"
              ? { verified: "passkey" as const }
              : {}),
          });
      }
      if (!unchanged) {
        this.rememberMobile(a.mobile, a.threadId, a.commentId);
        touchThread(this.sql, a.threadId, now);
      }
      if (a.lockId && !lockExpired)
        releaseAnswerLock(this.sql, a.commentId, a.lockId);
      const comment = getComment(
        this.sql,
        a.threadId,
        a.commentId,
      ) as StoredComment;
      const decided = isDecider && !keepTyped;
      if (
        decided &&
        !unchanged &&
        typedNow &&
        !a.guest &&
        !a.notificationApproval &&
        !a.lockId &&
        !a.addToAnswer &&
        comment.author.agent?.hosted &&
        comment.author.ref === a.by.ref &&
        comment.ask?.answer &&
        !r.ask.answer
      )
        queued = this.queueAnswer(a.commentId, comment.ask.answer.at);
      return { comment, unchanged, decided };
    });
    if (!a.mobile || !out.unchanged) this.broadcastComments();
    if (queued)
      await this.armAnswer().catch(() =>
        logWarn("hosted_ai_resume_failed", "queue"),
      );
    return this.indexedWords(out);
  }

  /** Check ownership, time and the exact displayed pick in the same transaction as the append. */
  async commentsRetract(a: {
    threadId: string;
    commentId: string;
    by: StoredActor;
    rate: string;
    expectedAt?: string;
    canDecide: boolean;
  }) {
    const out = await this.wordMutation(() => {
      this.countComment(a.rate, false);
      const now = this.now();
      const row = askRow(this.sql, a.threadId, a.commentId);
      if (!row) fail("not_found", "Not found");
      const { ask } = row;
      if (
        row.status !== "open" ||
        ask.withdrawn ||
        ask.replacedBy ||
        ask.confirm ||
        ask.irreversible ||
        isImmediateAsk(ask) ||
        ask.options.some((o) => o.action || o.highStakes) ||
        isAnswerLocked(this.sql, a.commentId, now)
      )
        fail("conflict", "This ask cannot be unsent.");
      const by = a.by;
      const decision = by.ref === (ask.decider ?? row.author);
      const mine = [...(ask.history ?? [])]
        .reverse()
        .find((p) => p.by.ref === by.ref);
      if (
        by.kind !== "user" ||
        !by.typed ||
        by.agent ||
        (decision
          ? !a.canDecide
          : !ask.to.some(
              (p) => (p.kind === "user" ? p.key : p.owner) === by.ref,
            )) ||
        (!decision && (!mine || mine.decision)) ||
        (decision && ask.answer && ask.answer.by.ref !== by.ref)
      )
        fail("forbidden", "You can only unsend your own pick.");
      if (
        !mine ||
        mine.retracted ||
        (decision ? ask.answer?.at !== mine.at : !!ask.answer) ||
        (a.expectedAt !== undefined && mine.at !== a.expectedAt)
      )
        fail("conflict", "This pick is no longer active.");
      if (mine.by.kind !== "user" || !mine.by.typed || mine.by.agent)
        fail("forbidden", "Only the person who picked can unsend.");
      if (!(now - Date.parse(mine.at) <= ASK_RETRACT_MS))
        fail("retract_window_expired", "It’s too late to unsend.");
      if (row.legacy) addPick(this.sql, a.commentId, mine);
      const at = new Date(Math.max(now, Date.parse(mine.at) + 1)).toISOString();
      addPick(this.sql, a.commentId, { by, at, optionId: "", retracted: true });
      if (decision)
        this.sql.exec(
          "update comment_asks set answer = null where comment_id = ?",
          a.commentId,
        );
      touchThread(this.sql, a.threadId, at);
      return {
        comment: getComment(this.sql, a.threadId, a.commentId) as StoredComment,
        decision,
        recipients: decision ? ask.answer?.recipients : undefined,
      };
    });
    this.broadcastComments();
    return this.indexedWords(out);
  }

  async commentsPass(
    a: PassAskBody & {
      toLabel?: PassLabel;
      threadId: string;
      commentId: string;
      by: StoredActor;
      rate: string;
    },
  ): Promise<StoredComment> {
    const out = await this.wordMutation(() => {
      this.countComment(a.rate, false);
      if (isAnswerLocked(this.sql, a.commentId, this.now()))
        fail("conflict", "This card is currently being confirmed.");
      const r = askRow(this.sql, a.threadId, a.commentId);
      if (!r) fail("not_found", "Not found");
      const ask = r.ask;
      if (ask.shape === "signoff")
        fail("forbidden", "Everyone named must sign off");
      const from = ask.decider ?? r.author;
      if (
        a.by.kind !== "user" ||
        !a.by.typed ||
        a.by.agent ||
        from !== a.by.ref
      )
        fail("forbidden", "Only the current decider can pass this ask");
      if (
        ask.irreversible ||
        ask.confirm ||
        ask.options.some((o) => o.action || o.highStakes)
      )
        fail("forbidden", "A risky ask cannot be passed on");
      if (ask.replacedBy || ask.withdrawn || ask.closed || ask.answer)
        fail("conflict", "Only an open, undecided ask can be passed on");
      const moves = ask.handoffs ?? [];
      if (moves.length !== a.expectedMoves)
        fail("conflict", "The decider changed. Open the ask again.");
      if (moves.filter((m) => !m.takeBack).length >= ASK_PASSES_MAX)
        fail("conflict", "This ask has already been passed three times");
      if (from === a.passTo)
        fail("bad_request", "Choose someone else to decide");
      const to = [...ask.to];
      const members = askMembers(ask, r.author);
      if (!members.has(a.passTo) && members.size >= ASK_TO_MAX)
        fail(
          "bad_request",
          "This ask already has ten people. Choose someone already on it.",
        );
      for (const id of new Set([from, r.author, a.passTo]))
        if (!to.some((p) => (p.kind === "user" ? p.key : p.owner) === id))
          to.push({ kind: "user", key: id });
      const at = this.iso();
      this.sql.exec(
        "update comment_asks set decider=?, addressees=?, handoffs=? where comment_id=?",
        a.passTo,
        JSON.stringify(to),
        JSON.stringify([
          ...moves,
          {
            from,
            to: a.passTo,
            at,
            ...(a.toLabel ? { toLabel: a.toLabel } : {}),
            ...(a.reason ? { reason: a.reason } : {}),
          },
        ]),
        a.commentId,
      );
      touchThread(this.sql, a.threadId, at);
      return getComment(this.sql, a.threadId, a.commentId) as StoredComment;
    });
    this.broadcastComments();
    return this.indexedWords(out);
  }

  /**
   * #2381: the asker's own user takes the decision back from the person the
   * asking agent named. Not found without an ask; forbidden unless the caller
   * is the ask's own user; conflict once closed; already_decided once the
   * decider picked; bad_request when the asker already decides.
   */
  async commentsTakeBack(a: {
    threadId: string;
    commentId: string;
    by: StoredActor;
    rate: string;
  }): Promise<StoredComment> {
    const out = await this.wordMutation(() => {
      this.countComment(a.rate, false);
      if (isAnswerLocked(this.sql, a.commentId, this.now()))
        fail("conflict", "This card is currently being confirmed.");
      const r = askRow(this.sql, a.threadId, a.commentId);
      if (!r) fail("not_found", "Not found");
      if (a.by.kind !== "user" || a.by.ref !== r.author)
        fail(
          "forbidden",
          "Only the person who asked can take the decision back",
        );
      if (r.ask.withdrawn) fail("withdrawn", "This ask was withdrawn");
      if (r.status === "resolved") fail("conflict", "This ask is closed");
      if (!r.ask.decider || r.ask.decider === a.by.ref)
        fail("bad_request", "You already decide this");
      if (r.ask.answer) fail("already_decided", "This is already decided");
      if (!clearDecider(this.sql, a.commentId, r.ask.decider))
        fail("already_decided", "This is already decided");
      const at = this.iso();
      this.sql.exec(
        "update comment_asks set handoffs=? where comment_id=?",
        JSON.stringify([
          ...(r.ask.handoffs ?? []),
          { from: r.ask.decider, to: a.by.ref, at, takeBack: true },
        ]),
        a.commentId,
      );
      touchThread(this.sql, a.threadId, at);
      return getComment(this.sql, a.threadId, a.commentId) as StoredComment;
    });
    this.broadcastComments();
    return this.indexedWords(out);
  }

  /**
   * #2511: withdraws an ask (the service checked who may). 409 already_answered
   * once it has a decision; idempotent; `replacedBy` names the card on another
   * artifact that replaces it. Returns the comment as then stored and whether it changed.
   */
  async commentsWithdraw(a: CommentWithdrawal) {
    return this.withdrawCommentAsk(a);
  }

  // Older runtimes must reject the new RPC instead of ignoring its precondition.
  commentsWithdrawAssistant(
    a: Pick<CommentWithdrawal, "threadId" | "commentId" | "by" | "rate">,
    expected: WithdrawalReview,
  ) {
    if (
      !expected ||
      a?.by?.kind !== "user" ||
      a.by.origin === "copy" ||
      !a.by.agent?.hosted ||
      a.by.agent.identity?.identityId !== HOSTED_AI_IDENTITY_ID
    )
      fail("forbidden", "Invalid withdrawal.");
    const { threadId, commentId, by, rate } = a;
    const input = { threadId, commentId, by, rate };
    // Reject stale reviews before arming word-index recovery. Preparing a
    // write yields, so check the same snapshot again inside the transaction.
    this.ensureSchema();
    this.checkWithdrawal(input, expected);
    return this.withdrawCommentAsk(input, expected);
  }

  private checkWithdrawal(a: CommentWithdrawal, expected?: WithdrawalReview) {
    const now = this.now();
    if (isAnswerLocked(this.sql, a.commentId, now))
      fail("conflict", "This card is currently being confirmed.");
    if (!expected) return;
    const { reviewedAt, expiresAt } = expected;
    const c = getComment(this.sql, a.threadId, a.commentId);
    if (
      !Number.isSafeInteger(reviewedAt) ||
      !Number.isSafeInteger(expiresAt) ||
      !c ||
      !(
        Date.parse(c.createdAt) < reviewedAt &&
        reviewedAt <= now &&
        now < expiresAt
      ) ||
      !withdrawableAssistantAsk(c, a.by.ref) ||
      c.createdAt !== expected.createdAt ||
      c.ask?.question !== expected.question
    )
      fail("conflict", "The Ask changed.");
  }

  private async withdrawCommentAsk(
    a: CommentWithdrawal,
    expected?: WithdrawalReview,
  ): Promise<{ comment: StoredComment; changed: boolean }> {
    const out = await this.wordMutation(() => {
      this.checkWithdrawal(a, expected);
      this.countComment(a.rate, false);
      let changed: boolean;
      try {
        changed = withdrawAsk(
          this.sql,
          a.threadId,
          a.commentId,
          a.by,
          this.iso(),
          a.replacedBy,
          a.memoryProposalRollback === true,
        );
      } catch (e) {
        const m = /^oa:([a-z_]+):(.*)$/.exec(
          e instanceof Error ? e.message : "",
        );
        if (m) fail(m[1] as ErrorCode, m[2] ?? "");
        throw e;
      }
      if (changed) touchThread(this.sql, a.threadId, this.iso());
      return {
        comment: getComment(this.sql, a.threadId, a.commentId) as StoredComment,
        changed,
      };
    });
    if (out.changed) this.broadcastComments();
    return this.indexedWords(out);
  }

  /** Records how a mention was delivered (the service, after it tried). */
  commentsTargetStates(a: {
    threadId: string;
    commentId: string;
    states: {
      kind: "mention" | "asker" | "reply" | "asked";
      key: string;
      state: string;
      /** #2577: the hub had the agent recorded as away when it accepted the notice. */
      away?: boolean;
      /** #5779: the reply notice dropped immediately rather than expiring while queued. */
      dropped?: boolean;
    }[];
  }): StoredComment {
    this.ensureSchema();
    return this.ctx.storage.transactionSync(() => {
      for (const s of a.states)
        setTargetState(
          this.sql,
          a.commentId,
          s.kind,
          s.key,
          s.state,
          s.away === true,
          s.dropped === true,
        );
      const c = getComment(this.sql, a.threadId, a.commentId);
      if (!c) fail("not_found", "Not found");
      return c;
    });
  }

  /**
   * #3797: the decision notice to the asking agent is about to be sent: this
   * decision's row starts queued and any older decision's row goes, so a new
   * decision never keeps an earlier one's delivery.
   */
  commentsAnswerNotice(a: {
    commentId: string;
    threadId: string;
    key: string;
    recipients?: string[];
  }): boolean {
    this.ensureSchema();
    // #5062. Snapshot the secondary destinations with this exact decision.
    // These are private routing data, never an author's delivery receipt.
    if (a.recipients) {
      return (
        this.sql
          .exec(
            `update comment_asks set answer = json_set(answer, '$.recipients', json(?))
         where comment_id = ? and thread_id = ? and 'answer@' || json_extract(answer, '$.at') = ?
         returning comment_id`,
            JSON.stringify(a.recipients),
            a.commentId,
            a.threadId,
            a.key,
          )
          .toArray().length === 1
      );
    }
    const current = this.ctx.storage.transactionSync(() =>
      recordAnswerNotice(this.sql, a.commentId, a.threadId, a.key),
    );
    this.broadcastComments();
    return current;
  }

  /** #1752: a daemon acked (delivered) or refused (gone) a notice: moves a still-queued target. */
  commentsTargetSettle(a: {
    commentId: string;
    kind: "mention" | "asker" | "reply" | "answer";
    key: string;
    state: "delivered" | "gone";
  }): boolean {
    this.ensureSchema();
    const moved = this.ctx.storage.transactionSync(() => {
      const m = settleTarget(this.sql, a.commentId, a.kind, a.key, a.state);
      // A refused asker notice gives the asker bound back (#1614).
      if (m && a.kind === "asker" && a.state === "gone")
        refundAskerIfAllGone(this.sql, a.commentId);
      // A refused thread-reply notice gives its per-key spend back (#2197).
      // Only queued->gone moves, so a repeat settle never refunds twice.
      if (m && a.kind === "reply" && a.state === "gone") {
        const c = this.sql
          .exec<{ threadId: string; at: string }>(
            "select thread_id as threadId, created_at as at from comments where id = ?",
            a.commentId,
          )
          .toArray()[0];
        if (c) refundThreadReplyCount(this.sql, c.threadId, a.key, c.at);
      }
      return m;
    });
    if (moved) this.broadcastComments();
    return moved;
  }

  /** Comment emails (#1467): the people of `userIds` with no email for the thread since `sinceIso`; their slots are taken at `at`. */
  commentsEmailClaim(a: {
    threadId: string;
    userIds: string[];
    sinceIso: string;
    at: string;
  }): string[] {
    this.ensureSchema();
    return this.ctx.storage.transactionSync(() =>
      claimEmail(this.sql, a.threadId, a.userIds, a.sinceIso, a.at),
    );
  }

  /** Gives back one comment-email slot taken at `at` when the send failed. */
  commentsEmailRefund(a: {
    threadId: string;
    userId: string;
    at: string;
  }): void {
    this.ensureSchema();
    this.ctx.storage.transactionSync(() =>
      refundEmail(this.sql, a.threadId, a.userId, a.at),
    );
  }

  /**
   * #1900: the participant agents a person's reply (stored at `at`) tells, with
   * the bound spent: none in a resolved thread, `exclude` (already reached by
   * the same comment) skipped, a cap per thread.
   */
  async commentsThreadReplyTake(a: {
    threadId: string;
    at: string;
    exclude: string[];
    skipPage?: boolean;
    /** #2733: hold every other person's participant for this comment in the same step (fail closed). */
    hold?: { commentId: string; author: string };
  }): Promise<StoredParticipant[]> {
    const out = await this.wordMutation(() =>
      takeThreadReply(
        this.sql,
        a.threadId,
        new Set(a.exclude),
        a.at,
        THREAD_REPLY_NOTICES_MAX,
        a.skipPage === true,
        a.hold,
      ),
    );
    if (a.hold && out.some((p) => p.owner !== a.hold?.author))
      this.broadcastComments();
    return this.indexedWords(out);
  }

  /** #2733: lets go of the holds a reply took up front, for the agents the service may deliver to. */
  async commentsUnhold(a: {
    commentId: string;
    keys: string[];
  }): Promise<void> {
    await this.wordMutation(() =>
      releaseHeldTargets(this.sql, a.commentId, a.keys),
    );
    this.broadcastComments();
    return this.syncWords();
  }

  /** #2035: the participant agents of `threadIds`, removed ones included (the service decides what shows). */
  commentsParticipants(a: {
    threadIds: string[];
    openOnly?: boolean;
  }): [string, ParticipantRow[]][] {
    this.ensureSchema();
    return [...participantsOf(this.sql, a.threadIds, a.openOnly)];
  }

  /** #2035, #5586: removes or puts back one participant. False when the thread has no such agent. */
  commentsParticipantSet(a: {
    threadId: string;
    key: string;
    removed: boolean;
    owner?: string;
  }): boolean {
    this.ensureSchema();
    const ok = this.ctx.storage.transactionSync(() =>
      setParticipantRemoved(this.sql, a.threadId, a.key, a.removed, a.owner),
    );
    if (ok) this.broadcastComments();
    return ok;
  }

  /** #2175: this thread's targets for `key` still held. */
  commentsHeldTargets(a: {
    threadId: string;
    key: string;
  }): { commentId: string; kind: "mention" | "asker" | "reply" }[] {
    this.ensureSchema();
    return heldTargets(this.sql, a.threadId, a.key);
  }

  /** #2240: the ask comments of a thread with their authors. */
  commentsAskAuthors(a: { threadId: string }): {
    commentId: string;
    author: StoredActor;
  }[] {
    this.ensureSchema();
    return askAuthors(this.sql, a.threadId);
  }

  /** #3973: one ask comment (with threadId) or its author/createdAt meta (threadId null), or null. */
  commentsAskRead(
    threadId: string | null,
    commentId: string,
  ): StoredComment | { author: StoredActor; createdAt: string } | null {
    this.ensureSchema();
    if (threadId === null) return askCommentMeta(this.sql, commentId);
    const t = getThread(this.sql, threadId);
    const c = t?.comments.find((x) => x.id === commentId);
    return c?.ask ? c : null;
  }

  /** #2175: marks the targets the hub withdrew and gives back their spends. */
  async commentsTargetsWithdraw(a: {
    threadId: string;
    key: string;
    targets: { commentId: string; kind: "mention" | "asker" | "reply" }[];
  }): Promise<void> {
    await this.wordMutation(() =>
      withdrawTargets(this.sql, a.threadId, a.key, a.targets),
    );
    this.broadcastComments();
    return this.syncWords();
  }

  /**
   * #2851: a hold's D1 write failed: retry from this DO's own alarm in a few
   * minutes, however D1 is doing (the settings note and the nightly sweep are
   * the fast path). One job per page; a second failure keeps the first's clock.
   */
  async commentsHeldRetryArm(): Promise<void> {
    this.ensureSchema();
    const now = this.now();
    const due = now + HELD_RETRY_FIRST_MS;
    this.sql.exec(
      "insert or ignore into held_retry (id, since, attempts, due) values (1, ?, 0, ?)",
      now,
      due,
    );
    await this.armAt(this.pendingHeldRetry()?.due ?? due);
  }

  /** The pending hold retry, if any (tests and the alarm). */
  pendingHeldRetry(): {
    since: number;
    attempts: number;
    due: number;
    cursor: HeldScanCursor | null;
    failed: boolean;
  } | null {
    const r = this.sql
      .exec<{
        since: number;
        attempts: number;
        due: number;
        cursor: string | null;
        failed: number;
      }>(
        "select since, attempts, due, cursor, failed from held_retry where id = 1",
      )
      .toArray()[0];
    return r
      ? {
          since: r.since,
          attempts: r.attempts,
          due: r.due,
          cursor: r.cursor ? (JSON.parse(r.cursor) as HeldScanCursor) : null,
          failed: r.failed === 1,
        }
      : null;
  }

  /**
   * #2851: one alarm run of the hold retry reads ONE page of held targets
   * (oldest first, after the cursor) and writes their missing rows. A full
   * page moves the cursor and runs again in a minute; a pass that reaches the
   * end with every target recorded deletes the job; one that saw any failure
   * starts over from the beginning after a backoff. After the 7-day window it
   * gives up.
   */
  private async runHeldRetry(
    j: NonNullable<ReturnType<ArtifactRuntime["pendingHeldRetry"]>>,
    now: number,
  ): Promise<void> {
    if (now - j.since >= HELD_LAPSE_MS) {
      this.sql.exec("delete from held_retry where id = 1");
      return;
    }
    let page: ReturnType<typeof heldScan> = [];
    let complete = false;
    try {
      page = heldScan(this.sql, HELD_RETRY_TARGETS, j.cursor);
      complete = (
        await this.heldReconciler(this.env, this.artifactId(), page, now)
      ).complete;
    } catch (e) {
      logWarn("held_retry_failed", {
        code: e instanceof Error ? e.name : "error",
      });
    }
    const failed = j.failed || !complete;
    const last = page[page.length - 1];
    if (page.length >= HELD_RETRY_TARGETS && last && complete)
      // More to read: the next page in a minute.
      this.sql.exec(
        "update held_retry set cursor = ?, failed = ?, due = ? where id = 1",
        JSON.stringify({
          at: last.at,
          commentId: last.commentId,
          key: last.key,
        }),
        failed ? 1 : 0,
        now + 60_000,
      );
    else if (!failed) this.sql.exec("delete from held_retry where id = 1");
    // The end of a pass that saw a failure (or a failed page): back off, and read from the start again.
    else
      this.sql.exec(
        "update held_retry set attempts = ?, due = ?, cursor = null, failed = 0 where id = 1",
        j.attempts + 1,
        now + heldRetryBackoffMs(j.attempts + 1),
      );
  }

  /** #2851: the targets still held on this page (newest comments first), for the reconcile sweep. */
  commentsHeldScan(a: {
    limit: number;
    after?: HeldScanCursor | null;
  }): ReturnType<typeof heldScan> {
    this.ensureSchema();
    return heldScan(this.sql, a.limit, a.after);
  }

  /** #2577: the words a held request carries as one string (the service hashes it), and what is held for `owner`. */
  commentsHeldCanon(a: {
    threadId: string;
    commentId: string;
    owner: string;
  }): {
    canon: string;
    held: ReturnType<typeof heldOf>;
    /** The comment's current editedAt (null when never edited). */
    editedAt: string | null;
  } | null {
    this.ensureSchema();
    const content = heldContent(this.sql, a.threadId, a.commentId);
    if (!content) return null;
    return {
      ...content,
      held: heldOf(this.sql, a.commentId, a.owner),
    };
  }

  /**
   * #2577: an allow. The held targets of `owner` on the comment move to
   * "releasing" only if the words are still exactly `expect` (one transaction:
   * an edit in the gap is never delivered). Returns what to send, including
   * targets a crashed earlier allow left "releasing" (resumable).
   */
  async commentsRelease(a: {
    threadId: string;
    commentId: string;
    owner: string;
    expect: string;
  }): Promise<{
    ok: boolean;
    keys: ReturnType<typeof heldOf>;
    comment: StoredComment | null;
  }> {
    const out = await this.wordMutation(() => {
      const ok = releaseHeld(
        this.sql,
        a.threadId,
        a.commentId,
        a.owner,
        a.expect,
      );
      const keys = ok
        ? heldOf(this.sql, a.commentId, a.owner).filter(
            (h) => h.state === "releasing",
          )
        : [];
      return {
        ok,
        keys,
        comment: ok ? getComment(this.sql, a.threadId, a.commentId) : null,
      };
    });
    if (out.ok) this.broadcastComments();
    return this.indexedWords(out);
  }

  /** #2577: the notices went out; the held rows of these keys are gone. */
  async commentsFinishHeld(a: {
    commentId: string;
    keys: string[];
  }): Promise<void> {
    await this.wordMutation(() => finishHeld(this.sql, a.commentId, a.keys));
    this.broadcastComments();
    return this.syncWords();
  }

  /** #2035: records who a person's reply also told, and how it went; returns the comment. */
  commentsReplyTargets(a: {
    threadId: string;
    commentId: string;
    targets: { p: StoredParticipant; state: string }[];
  }): StoredComment {
    this.ensureSchema();
    const c = this.ctx.storage.transactionSync(() => {
      recordReplyTargets(this.sql, a.threadId, a.commentId, a.targets);
      return getComment(this.sql, a.threadId, a.commentId);
    });
    if (!c) fail("not_found", "Not found");
    this.broadcastComments();
    return c;
  }

  /** Gives back the thread-reply notices spent at `at` for `keys` when delivery found no session. */
  commentsThreadReplyRefund(a: {
    threadId: string;
    at: string;
    keys: string[];
  }): void {
    this.ensureSchema();
    this.ctx.storage.transactionSync(() =>
      refundThreadReply(this.sql, a.threadId, a.keys, a.at),
    );
  }

  /** Resolve or reopen; the same status again changes nothing. */
  commentsStatus(a: {
    threadId: string;
    status: CommentStatus;
    actor: StoredActor;
    /** The caller's rate key ("u:{id}" or "ip:{key}"): counts against the minute limit only. */
    rate?: string;
  }): { thread: StoredThread; changed: boolean } {
    this.ensureSchema();
    let changed = false;
    const out = this.ctx.storage.transactionSync(() => {
      if (a.rate) this.countComment(a.rate, false);
      const t = getThread(this.sql, a.threadId);
      if (!t) fail("not_found", "Not found");
      if (t.status === a.status) return t;
      if (
        a.status === "resolved" &&
        isThreadAnswerLocked(this.sql, a.threadId, this.now())
      )
        fail("conflict", "This card is currently being confirmed.");
      changed = true;
      const now = this.iso();
      if (a.status === "resolved")
        this.sql.exec(
          "update comment_threads set status = 'resolved', resolved_by = ?, resolved_at = ?, activity_at = ? where id = ?",
          JSON.stringify(a.actor),
          now,
          now,
          a.threadId,
        );
      else
        this.sql.exec(
          "update comment_threads set status = 'open', resolved_by = null, resolved_at = null, activity_at = ? where id = ?",
          now,
          a.threadId,
        );
      return getThread(this.sql, a.threadId) as StoredThread;
    });
    if (changed) this.broadcastComments();
    return { thread: out, changed };
  }

  /** Edits a comment: its author only (forbidden otherwise). Sets editedAt. */
  async commentsEdit(a: CommentEdit): Promise<StoredComment> {
    return this.editCommentText(a);
  }

  // A separate RPC fails closed on older runtimes during a rolling release.
  async commentsEditAssistant(
    a: CommentEdit,
    expected: CommentRevision,
  ): Promise<StoredComment> {
    if (!expected) fail("forbidden", "Read this comment before editing it.");
    return this.editCommentText(a, expected);
  }

  private async editCommentText(
    a: CommentEdit,
    expected?: CommentRevision,
  ): Promise<StoredComment> {
    this.checkBody(a.body);
    const out = await this.wordMutation(() => {
      if (a.rate) this.countComment(a.rate, false);
      if (isAnswerLocked(this.sql, a.commentId, this.now()))
        fail("conflict", "This card is currently being confirmed.");
      const row = this.sql
        .exec<{
          author: string;
          created_at: string;
          deleted_at: string | null;
        }>(
          "select author, created_at, deleted_at from comments where id = ? and thread_id = ?",
          a.commentId,
          a.threadId,
        )
        .toArray()[0];
      if (!row) fail("not_found", "Not found");
      const who = JSON.parse(row.author) as StoredActor;
      if (who.kind !== a.by.kind || who.ref !== a.by.ref)
        fail("forbidden", "Only the author can edit a comment");
      if (row.deleted_at) fail("forbidden", "This comment has been deleted");
      if (
        a.guestShare &&
        this.now() >= Date.parse(row.created_at) + GUEST_EDIT_MS
      )
        fail(
          "forbidden",
          "Comments can be edited for 15 minutes after posting",
        );
      if (expected) {
        const c = getComment(this.sql, a.threadId, a.commentId);
        if (
          !c ||
          who.kind !== "user" ||
          !who.agent?.hosted ||
          who.agent.identity?.identityId !== HOSTED_AI_IDENTITY_ID ||
          who.origin === "copy" ||
          c.ask ||
          c.mentions?.length ||
          c.people?.length ||
          c.held?.length ||
          c.createdAt !== expected.createdAt ||
          c.editedAt !== expected.editedAt ||
          c.body !== expected.body ||
          c.body === a.body.trim()
        )
          fail("conflict", "Read the current comment before editing it.");
      }
      // #2511: people may have read, or picked on, an ask: its comment is not
      // edited once anyone has picked, nor from the start when it names an
      // action or needs a passkey. Withdraw it and post a new card.
      const ask = askRow(this.sql, a.threadId, a.commentId);
      // #4333: the server's memory confirmation card is never edited.
      if (ask?.ask.connectorApproval) fail("forbidden", CONNECTOR_CARD_LOCKED);
      if (ask?.ask.memoryProposal) fail("forbidden", MEMORY_CARD_LOCKED);
      if (hasAskPicks(ask?.ask))
        fail(
          "already_answered",
          "This card already has an answer, so it can't be edited. Post a new card, and withdraw this one first if it has no decision yet.",
        );
      if (ask?.ask.options.some((o) => o.action || o.highStakes))
        fail(
          "conflict",
          ask.ask.options.some((o) => o.action)
            ? "A card that approves an action can't be edited. Withdraw it and post a new card."
            : "A high-stakes ask can't be edited. Withdraw it and post a new card.",
        );
      const now = this.iso();
      const before = this.sql
        .exec<{ body: string }>(
          "select body from comments where id = ?",
          a.commentId,
        )
        .toArray()[0]?.body;
      const bodyChanged = before !== a.body.trim();
      const dropTyped = who.typed && a.typed !== true;
      const dropMirror = who.ownWordsMirror && bodyChanged;
      if (dropTyped || dropMirror) {
        const next: StoredActor = { ...who };
        if (dropTyped) delete next.typed;
        if (dropMirror) delete next.ownWordsMirror;
        this.sql.exec(
          "update comments set author = ? where id = ?",
          JSON.stringify(next),
          a.commentId,
        );
      }
      // #2577: an edit after an allow is new words, not what was allowed: the
      // request goes back to held (masked, and delivered only on a new allow).
      if (bodyChanged)
        this.sql.exec(
          "update comment_targets set state = 'held' where comment_id = ? and kind = 'held' and state = 'allowed'",
          a.commentId,
        );
      this.sql.exec(
        "update comments set body = ?, edited_at = ? where id = ?",
        a.body.trim(),
        now,
        a.commentId,
      );
      return getComment(this.sql, a.threadId, a.commentId) as StoredComment;
    });
    this.broadcastComments();
    return this.indexedWords(out);
  }

  /**
   * An author removes their own comment, even when they can also moderate.
   * Return root: true only when cleanup should cover the entire thread.
   */
  async commentsDelete(a: {
    threadId: string;
    commentId: string;
    by: { kind: "user" | "guest"; ref: string } | null;
    moderator: boolean;
    /** The caller's rate key ("u:{id}" or "ip:{key}"): counts against the minute limit only. */
    rate?: string;
    /** Compatibility with the guest-only placeholder path in older runtimes. */
    guestShare?: boolean;
  }): Promise<{ root: boolean }> {
    const out = await this.wordMutation(() => {
      if (a.rate) this.countComment(a.rate, false);
      const row = this.sql
        .exec<{ author: string; deleted_at: string | null }>(
          "select author, deleted_at from comments where id = ? and thread_id = ?",
          a.commentId,
          a.threadId,
        )
        .toArray()[0];
      if (!row) fail("not_found", "Not found");
      const who = JSON.parse(row.author) as StoredActor;
      const mine =
        a.by !== null && who.kind === a.by.kind && who.ref === a.by.ref;
      if (!mine && !a.moderator)
        fail("forbidden", "Only the author or an editor can delete a comment");
      if (mine && row.deleted_at)
        fail("forbidden", "This comment has been deleted");
      const root = rootId(this.sql, a.threadId) === a.commentId;
      if (
        root
          ? isThreadAnswerLocked(this.sql, a.threadId, this.now())
          : isAnswerLocked(this.sql, a.commentId, this.now())
      )
        fail("conflict", "This card is currently being confirmed.");
      // #3766: deleteExtras would erase the card and every pick. Check inside
      // the write transaction, including when the author's role has changed.
      if (mine) {
        const error = askDeleteError(
          askRow(this.sql, a.threadId, a.commentId)?.ask,
        );
        if (error) fail(error.code, error.message);
      }
      if (mine && root && replyCount(this.sql, a.threadId) > 0) {
        const now = this.iso();
        this.sql.exec(
          "update comments set body = ?, edited_at = null, deleted_at = ? where id = ?",
          COMMENT_DELETED_BODY,
          now,
          a.commentId,
        );
        touchThread(this.sql, a.threadId, now);
        deleteExtras(this.sql, { commentId: a.commentId });
        return { root: false };
      }
      if (root) {
        this.sql.exec("delete from comments where thread_id = ?", a.threadId);
        deleteExtras(this.sql, { threadId: a.threadId });
        this.sql.exec(
          "delete from comment_asker_notices where thread_id = ?",
          a.threadId,
        );
        this.sql.exec(
          "delete from comment_participants where thread_id = ?",
          a.threadId,
        );
        this.sql.exec(
          "delete from comment_reply_notices where thread_id = ?",
          a.threadId,
        );
        this.sql.exec("delete from comment_threads where id = ?", a.threadId);
      } else {
        this.sql.exec("delete from comments where id = ?", a.commentId);
        deleteExtras(this.sql, { commentId: a.commentId });
      }
      return { root };
    });
    this.broadcastComments();
    return this.indexedWords(out);
  }

  /** #3999: toggle a curated emoji reaction on a comment; broadcasts live to connected viewers. */
  toggleReaction(a: {
    threadId: string;
    commentId: string;
    actorKey: string;
    actorName: string;
    emoji: CommentReactionEmoji;
    rate?: string;
  }): { comment: StoredComment; added: boolean } {
    return this.mutateReaction({ ...a, mode: "toggle" });
  }

  /** #3999: idempotently add or remove a curated emoji reaction on a comment (used by MCP react_to_comment). */
  setReaction(a: {
    threadId: string;
    commentId: string;
    actorKey: string;
    actorName: string;
    emoji: CommentReactionEmoji;
    active: boolean;
    rate?: string;
  }): { comment: StoredComment; added: boolean; changed: boolean } {
    return this.mutateReaction({
      ...a,
      mode: a.active ? "add" : "remove",
    });
  }

  private mutateReaction(a: {
    threadId: string;
    commentId: string;
    actorKey: string;
    actorName: string;
    emoji: CommentReactionEmoji;
    mode: "toggle" | "add" | "remove";
    rate?: string;
  }): { comment: StoredComment; added: boolean; changed: boolean } {
    if (!(COMMENT_REACTION_EMOJIS as readonly string[]).includes(a.emoji))
      fail("bad_request", "Invalid reaction emoji");
    const actorKey = a.actorKey.trim().slice(0, 128);
    // #3999: human names are never stored in DO SQLite (resolved live from D1 users for PII/GDPR compliance).
    const actorName = actorKey.startsWith("u:")
      ? ""
      : (a.actorName.trim() || "Agent").slice(0, 80);
    if (!actorKey) fail("bad_request", "Invalid actor");
    this.ensureSchema();
    const out = this.ctx.storage.transactionSync(() => {
      if (a.rate) this.countComment(a.rate, false);
      const row = this.sql
        .exec<{
          id: string;
          thread_id: string;
          body: string;
          author: string;
          created_at: string;
          edited_at: string | null;
          deleted_at: string | null;
        }>(
          "select id, thread_id, body, author, created_at, edited_at, deleted_at from comments where id = ? and thread_id = ?",
          a.commentId,
          a.threadId,
        )
        .toArray()[0];
      if (!row) fail("not_found", "Not found");
      if (row.deleted_at) fail("forbidden", "This comment has been deleted");
      const existing =
        this.sql
          .exec<{ c: number }>(
            "select 1 as c from comment_reactions where comment_id = ? and actor_key = ? and emoji = ?",
            a.commentId,
            actorKey,
            a.emoji,
          )
          .toArray().length > 0;
      const wantAdd = a.mode === "toggle" ? !existing : a.mode === "add";
      let changed = false;
      if (wantAdd && !existing) {
        const total =
          this.sql
            .exec<{ n: number }>(
              "select count(*) as n from comment_reactions where comment_id = ?",
              a.commentId,
            )
            .toArray()[0]?.n ?? 0;
        if (total >= 500)
          fail("rate_limited", "Too many reactions on this comment");
        this.sql.exec(
          "insert into comment_reactions (comment_id, thread_id, actor_key, actor_name, emoji, created_at) values (?,?,?,?,?,?)",
          a.commentId,
          a.threadId,
          actorKey,
          actorName,
          a.emoji,
          this.iso(),
        );
        changed = true;
      } else if (!wantAdd && existing) {
        this.sql.exec(
          "delete from comment_reactions where comment_id = ? and actor_key = ? and emoji = ?",
          a.commentId,
          actorKey,
          a.emoji,
        );
        changed = true;
      }
      const comment = withExtras(this.sql, a.threadId, {
        id: row.id,
        body: row.body,
        author: JSON.parse(row.author) as StoredActor,
        createdAt: row.created_at,
        editedAt: row.edited_at,
        ...(row.deleted_at ? { deleted: true as const } : {}),
      });
      return { comment, added: wantAdd, changed };
    });
    if (out.changed) this.broadcastComments();
    return out;
  }

  /** #3461: bulk-imports copied threads into a fresh copy (no rate limit, no notices). */
  async commentsImport(threads: ImportThread[]): Promise<void> {
    if (threads.length === 0) return;
    await this.wordMutation(() => {
      importThreads(this.sql, threads);
    });
    return this.syncWords(1);
  }

  /** Wipes all data (called by purge). The schema is recreated lazily on next use. */
  async destroy(): Promise<void> {
    this.viewers.clear();
    for (const ws of this.ctx.getWebSockets()) {
      try {
        ws.close(1001, "artifact deleted");
      } catch {
        // already closed
      }
    }
    this.ready = false;
    await this.ctx.storage.deleteAlarm();
    await this.ctx.storage.deleteAll();
    this.ready = false;
  }
}

type RpcMethods =
  | "beginAgentRun"
  | "agentRunList"
  | "agentRunFeed"
  | "pendingAgentRun"
  | "settleAgentRun"
  | "cancelAgentRun"
  | "get"
  | "list"
  | "listBudgeted"
  | "count"
  | "capUsage"
  | "query"
  | "queryBudgeted"
  | "set"
  | "update"
  | "delete"
  | "storageGet"
  | "storageEntry"
  | "storageSet"
  | "createMissingRecord"
  | "matchesReviewedRecord"
  | "deleteReviewedRecord"
  | "setRaw"
  | "updateRaw"
  | "storageSetRaw"
  | "replaceRaw"
  | "closeSockets"
  | "closeActor"
  | "closeAllSockets"
  | "touchViewerAgent"
  | "viewerAgentProfile"
  | "scheduleIndex"
  | "pendingIndex"
  | "storageDelete"
  | "storageList"
  | "commentsList"
  | "commentsReceived"
  | "commentsOpenMentions"
  | "commentsTypedFirsts"
  | "commentsGet"
  | "commentsGetWithLatest"
  | "commentsTake"
  | "commentsAdd"
  | "commentsReply"
  | "commentsRetract"
  | "commentsAnswer"
  | "commentsAnswerReserve"
  | "commentsAnswerRelease"
  | "commentsPass"
  | "commentsTakeBack"
  | "commentsWithdraw"
  | "commentsWithdrawAssistant"
  | "commentsTargetStates"
  | "commentsTargetSettle"
  | "commentsAnswerNotice"
  | "commentsEmailClaim"
  | "commentsEmailRefund"
  | "commentsThreadReplyTake"
  | "commentsThreadReplyRefund"
  | "commentsParticipants"
  | "commentsParticipantSet"
  | "commentsHeldTargets"
  | "commentsAskAuthors"
  | "commentsAskRead"
  | "commentsTargetsWithdraw"
  | "commentsReplyTargets"
  | "commentsUnhold"
  | "commentsHeldCanon"
  | "commentsHeldScan"
  | "commentsHeldRetryArm"
  | "commentsRelease"
  | "commentsFinishHeld"
  | "commentsStatus"
  | "commentsEdit"
  | "commentsEditAssistant"
  | "commentsDelete"
  | "toggleReaction"
  | "setReaction"
  | "backfillInboxThreads"
  | "backfillWords"
  | "dedupLegacyMirrors"
  | "commentsImport"
  | "broadcastAiStatus"
  | "livePresentationAction"
  | "pauseHostedAi"
  | "enqueueHostedAiCommentReply"
  | "destroy";

/**
 * Typed RPC view of the DO. workers-types maps `unknown` (DataDoc.data) to `never`
 * through Rpc.Result, so callers use this instead of the raw stub type.
 */
export type RuntimeStub = {
  [K in RpcMethods]: (
    ...args: Parameters<ArtifactRuntime[K]>
  ) => Promise<Awaited<ReturnType<ArtifactRuntime[K]>>>;
} & { fetch(req: Request | string, init?: RequestInit): Promise<Response> };

/** The artifact's runtime DO (one per artifact id). Wrap calls in runtimeCall for ApiError. */
export function runtimeStub(
  env: Pick<Env, "ARTIFACT_RUNTIME">,
  artifactId: string,
): RuntimeStub {
  const ns = env.ARTIFACT_RUNTIME;
  return ns.get(ns.idFromName(artifactId)) as unknown as RuntimeStub;
}
