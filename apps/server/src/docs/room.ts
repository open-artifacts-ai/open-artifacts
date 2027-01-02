/**
 * DocRoom (#1100): one Durable Object per collaborative doc.
 *
 * Relay first. Typing, cursors, wake and join never load a Y.Doc: an update is
 * buffered, broadcast and folded into a running state vector; joiners get the
 * stored snapshot and update rows as they are. The doc loads only to compact
 * (Y.applyUpdate, never mergeUpdates) and, in later PRs, for edit_doc and
 * versions. Writes are batched: at most one merged row per FLUSH_MS, via an
 * alarm armed only when the buffer goes from empty to non-empty.
 *
 * Wire format: y-websocket framing (0 = sync, 1 = awareness) over binary
 * frames; errors are text frames `{"type":"error","code":...}`.
 */

import { DurableObject } from "cloudflare:workers";
import {
  applyDocOps,
  applyOpsToDoc,
  type DocOpError,
  hasPendingDocUpdates,
  type OpImportChange,
  readDoc,
  rejectSuggestionOnYDoc,
} from "@oa/doc-ops";
import {
  DOC_IMAGE_NODE,
  type DocUnreadableDiagnostic,
  docFragment,
  docFromJSON,
  docSchema,
  docToMarkdown,
  docToYXmlFragment,
  extractSuggestions,
  isAllowedAuthorId,
  isAllowedSuggestionId,
  isDocUnreadableError,
  markdownToDoc,
  resolvePosition,
  SMART_CHIP_NODE,
  SUGGESTION_DELETE_MARK,
  SUGGESTION_INSERT_MARK,
  type SuggestionItem,
  validateCommenterDocChange,
  yXmlFragmentToDoc,
} from "@oa/doc-schema";
import {
  ANCHOR_LIMITS,
  accessChangedCloseReason,
  DOCS_IMAGES_FLAG,
  type DocFrameActor,
  type DocRoomTextFrame,
  HOSTED_AI_AGENT_NAME,
  LIMITS,
  newId,
  planOf,
  RoleSchema,
} from "@oa/shared";
import * as decoding from "lib0/decoding";
import * as encoding from "lib0/encoding";
import * as Y from "yjs";
import { billingOn } from "../billing/plan.js";
import { type Env, objectName } from "../env.js";
import { type FlagUser, runtimeFlags } from "../flags/index.js";
import { type LogExtra, logError, logWarn } from "../log.js";
import {
  closeMigrationSockets,
  type DoSnapshotPayload,
  exportSnapshot,
  importSnapshot,
  migrateExclusively,
} from "../multitenant/do-snapshot.js";
import {
  docImageExists,
  loadVersionMarkdownForDoc,
  readLiveDocCurrentVersion,
} from "../page-reads/index.js";
import {
  ACTOR_HEADER,
  AUTHZ_AT_HEADER,
  SOCKET_TTL_MS,
  SOCKET_TTL_SLACK_MS,
} from "../runtime/do.js";
import {
  DOC_PRESENCE_PREFIX,
  presenceStub,
  SKEW_MS,
} from "../runtime/presence.js";
import {
  type FlattenedDocText,
  flattenDocText,
  type ResolvedDocQuote,
  resolveDocQuoteAnchor,
} from "./quote-anchor.js";
import {
  type Contributor,
  type DocSaveKind,
  writeDocVersion,
} from "./versions.js";

function formatDiagnosticExtra(
  d: DocUnreadableDiagnostic | undefined,
): LogExtra {
  if (!d) return {};
  return {
    reason: d.reason,
    detail: d.detail,
    ...(d.nodeName ? { nodeName: d.nodeName } : {}),
    ...(d.markName ? { markName: d.markName } : {}),
    ...(d.attrKey ? { attrKey: d.attrKey } : {}),
    ...(d.attrValueType ? { attrValueType: d.attrValueType } : {}),
  };
}

function unreadableDiagnosticExtra(err: unknown): LogExtra {
  return isDocUnreadableError(err) ? formatDiagnosticExtra(err.diagnostic) : {};
}

/** Trusted headers from the route: the socket's role ("edit" | "suggest" | "read"). */
export const DOC_ROLE_HEADER = "X-OA-Doc-Role";
/** Trusted header from the route: the artifact's current version (hello frame). */
export const DOC_VERSION_HEADER = "X-OA-Doc-Version";

/** Trusted header from the route: the socket's display name. */
export const DOC_NAME_HEADER = "X-OA-Doc-Name";
/** Trusted viewer metadata; absent metadata fails closed for pre-upgrade sockets. */
export const DOC_NAMED_HEADER = "X-OA-Doc-Named";
export const DOC_VIEWER_HEADER = "X-OA-Doc-Viewer";
/** Trusted header from the route: FlagUser JSON for live flag checks on suggest sockets. */
export const DOC_FLAG_USER_HEADER = "X-OA-Doc-Flag-User";
/** Trusted header from the route: suppress awareness/presence broadcasts (read-only support impersonation). */
export const DOC_SILENT_PRESENCE_HEADER = "X-OA-Doc-Silent-Presence";

/** Automatic versions: after this long without an edit... */
export const AUTOSAVE_IDLE_MS = 2 * 60_000;
/** ...and at least this often while editing continues. */
export const AUTOSAVE_MAX_MS = 30 * 60_000;
/** A failed save is retried this long after. */
export const SAVE_RETRY_MS = 60_000;
const MAX_VERSION_NAME = 200;

/** Doc size cap, one for every plan: snapshot + pending. */
export const DOC_MAX_BYTES = 2 * 1024 * 1024;
/** The buffer is written as one merged row at most this often (paid/hosted). */
export const FLUSH_MS = 1000;
/** Flush cadence on Workers Free (reduces DO alarm/SQLite requests). */
export const FREE_FLUSH_MS = 2500;
/** Suggested client batching intervals on Workers Free (sent in hello). */
export const FREE_UPDATE_BATCH_MS = 300;
export const FREE_AWARENESS_MS = 1000;
/** Compact when pending rows exceed this many rows... */
export const COMPACT_ROWS = 500;
/** ...or this many bytes. Compaction runs in the flush alarm only. */
export const COMPACT_ROW_BYTES = 256 * 1024;

/** Edit sockets per room. */
export const MAX_EDIT_SOCKETS = 25;
/** Read sockets per room (signed-in and anonymous). */
export const MAX_READ_SOCKETS = 200;
/** Anonymous (ip:) sockets per room, of either role: their own smaller pool. */
export const MAX_ANON_SOCKETS = 50;
/** Sockets per signed-in or agent actor. */
export const MAX_SOCKETS_PER_ACTOR = 10;
/** Sockets per anonymous actor. */
export const MAX_ANON_SOCKETS_PER_ACTOR = 4;
/** Awareness client ids tracked per socket (the attachment is 2 KB). */
const MAX_AWARENESS_IDS = 8;
/** Any frame larger than this closes the socket (a doc plus framing). */
const MAX_FRAME_BYTES = DOC_MAX_BYTES + 64;
/** A sync step 1 carries a state vector; larger ones are refused. */
const MAX_SV_BYTES = 64 * 1024;
/**
 * Full-state budget per ACTOR per room, across reconnects: a token bucket.
 * A socket upgrade costs one token and each full-state reply one more; an
 * admission reserves both up front, so an admitted socket's first sync reply
 * can never fail. Anonymous (ip:) actors share one stricter bucket and each
 * IP also has its own, so one IP cannot drain the shared one.
 */
const BUDGET_CAP = 6;
const BUDGET_REFILL_MS = 60_000;
const ANON_BUDGET_CAP = 10;
const ANON_BUDGET_KEY = "ip:*";
/** The bucket of an actor's REST state reads (state()): its own, apart from its sockets'. */
const STATE_BUDGET_PREFIX = "state:";
/** The bucket of an actor's live quote checks (matchesQuote()): separate from sockets and state reads. */
const QUOTE_BUDGET_PREFIX = "quote:";
const QUOTE_BUDGET_CAP = 30;
/** Max queued concurrent matchesQuote checks awaiting a single serialized snapshot. */
export const MAX_PENDING_QUOTES = 64;
/** One anonymous IP's share of the anonymous bucket (a key per IP). */
const ANON_IP_BUDGET_CAP = 6;
/** The "|{anonShort}" suffix of an anonymous actor with a verified anonId. */
const ANON_SUFFIX_RE = /\|[A-Za-z0-9_-]{8}$/;
/** Tokens an admission reserves: the upgrade and the first full-state reply. */
const ADMISSION_TOKENS = 2;
/** Awareness frames larger than this are dropped. */
const MAX_AWARENESS_BYTES = 8 * 1024;

const MSG_SYNC = 0;
const MSG_AWARENESS = 1;
const SYNC_STEP1 = 0;
const SYNC_STEP2 = 1;
const SYNC_UPDATE = 2;
/** The owner recorded for the room's own clientID. */
const SERVER_ACTOR = "server";
/** A struct may claim at most this many clocks (a GC or Skip is only a length). */
const MAX_STRUCT_LENGTH = 1_000_000;
/** ...and, above MIN_RATIO_LENGTH, at most this many clocks per byte of its update. */
const MAX_LENGTH_PER_BYTE = 64;
const MIN_RATIO_LENGTH = 4096;
/**
 * New clientIDs one update may introduce. The clients table has no cap: every
 * tab or reload is a new clientID, and only ones with structs in the doc are
 * stored (a row is a few bytes), so it grows with the doc's editing history.
 */
const MAX_NEW_CLIENTS_PER_UPDATE = 16;

const ACTOR_RE = /^(u|ip|agent):[\x21-\x7e]{1,250}$/;

export const DOC_TOO_LARGE_FRAME =
  '{"type":"error","code":"doc_too_large","message":"This doc is at its 2 MB size limit and is read-only. Start a new doc to keep writing."}';
/** Awareness frames per socket per second; the excess is dropped. */
const MAX_AWARENESS_PER_SEC = 10;
/** Awareness frames per socket per second on Workers Free. */
const FREE_MAX_AWARENESS_PER_SEC = 2;
/** How long a transient agent edit cursor stays visible before clearing (#2118). */
export const AGENT_CURSOR_TTL_MS = 3000;

const AGENT_PALETTE = [
  "#2563eb",
  "#c2410c",
  "#15803d",
  "#9333ea",
  "#be185d",
  "#0e7490",
  "#a16207",
];

function agentColor(name: string): string {
  let h = 0;
  for (const ch of name) h = (h * 31 + ch.charCodeAt(0)) >>> 0;
  return AGENT_PALETTE[h % AGENT_PALETTE.length];
}

function agentClientId(key: string): number {
  let h = 2166136261;
  for (let i = 0; i < key.length; i++) {
    h ^= key.charCodeAt(i);
    h = Math.imul(h, 16777619) >>> 0;
  }
  return 0x70000000 | (h & 0x0fffffff);
}

function bytesToBase64(bytes: Uint8Array): string {
  let s = "";
  for (let i = 0; i < bytes.length; i++) s += String.fromCharCode(bytes[i]);
  return btoa(s);
}

function pmPosToRelPosServer(
  pmNode: ReturnType<typeof yXmlFragmentToDoc>,
  yParent: Y.XmlFragment | Y.XmlElement,
  contentStart: number,
  targetPos: number,
): Y.RelativePosition | null {
  const yChildren = yParent.toArray();
  if (pmNode.isTextblock) {
    const yText = yChildren.find((c): c is Y.XmlText => c instanceof Y.XmlText);
    if (
      yText &&
      targetPos >= contentStart &&
      targetPos <= contentStart + pmNode.content.size
    ) {
      const offset = Math.max(
        0,
        Math.min(yText.length, targetPos - contentStart),
      );
      return Y.createRelativePositionFromTypeIndex(yText, offset);
    }
    return null;
  }
  let pos = contentStart;
  let yi = 0;
  for (let i = 0; i < pmNode.childCount; i++) {
    const child = pmNode.child(i);
    while (yi < yChildren.length && !(yChildren[yi] instanceof Y.XmlElement)) {
      yi++;
    }
    const yChild = yChildren[yi];
    if (yChild instanceof Y.XmlElement) {
      yi++;
      // A block boundary belongs to the containing fragment/element. Using
      // its child index also represents append ranges and empty blocks.
      if (targetPos === pos)
        return Y.createRelativePositionFromTypeIndex(yParent, yi - 1);
      if (targetPos === pos + child.nodeSize)
        return Y.createRelativePositionFromTypeIndex(yParent, yi);
      if (!child.isLeaf) {
        const hit = pmPosToRelPosServer(child, yChild, pos + 1, targetPos);
        if (hit) return hit;
      }
    }
    pos += child.nodeSize;
  }
  return null;
}

type BadFrameKind =
  | "frame_size"
  | "decode_error"
  | "unknown_message_type"
  | "trailing_bytes"
  | "state_vector_size"
  | "bad_state_vector"
  | "unknown_sync_message"
  | "undecodable_update"
  | "struct_length"
  | "pending_delete"
  | "client_id_owned"
  | "too_many_client_ids";

type DocRoomErrorCategory =
  | "range_error"
  | "type_error"
  | "syntax_error"
  | "uri_error"
  | "storage_error"
  | "flag_error"
  | "image_check_error"
  | "internal_error";

/** Maps any thrown value to a strictly bounded category (never logs raw name/message). */
function classifyRoomError(
  err: unknown,
  fallback: DocRoomErrorCategory = "internal_error",
): DocRoomErrorCategory {
  if (err instanceof RangeError) return "range_error";
  if (err instanceof TypeError) return "type_error";
  if (err instanceof SyntaxError) return "syntax_error";
  if (err instanceof URIError) return "uri_error";
  return fallback;
}

interface BadFrameContext {
  stage:
    | "frame"
    | "sync_header"
    | "sync_step1"
    | "sync_update"
    | "flagged_update";
  bytes: number;
  role: DocRole;
  frameType?: string;
  syncSub?: string;
}

/** A frame the room refuses and closes the socket for. */
class BadFrame extends Error {
  readonly kind: BadFrameKind;
  constructor(message: string, kind: BadFrameKind) {
    super(message);
    this.name = "BadFrame";
    this.kind = kind;
  }
}

const RATE_LIMITED_FRAME =
  '{"type":"error","code":"rate_limited","message":"Too many reconnects. Try again shortly."}';
const BAD_UPDATE_FRAME =
  '{"type":"error","code":"bad_update","message":"That update could not be read."}';
export const FORBIDDEN_EDIT_FRAME =
  '{"type":"error","code":"forbidden_edit","message":"Commenters can only make tracked suggestions."}';

export type DocRole = "edit" | "suggest" | "read";

interface Attachment {
  /** May write (set once at accept from the trusted route header). */
  write: boolean;
  updateAcks?: boolean;
  /** Client opted into RFC 6455 1008 close codes for policy denials (`?policyClose=1`). */
  policyClose?: boolean;
  named?: boolean;
  viewerId?: string;
  /** Granted room role (absent on pre-#4142 hibernated sockets -> write ? edit : read). */
  role?: DocRole;
  actor: string;
  /** Display name of a socket (trusted header, optional). */
  name?: string;
  /** Flag evaluation user context for live flag checks on suggest sockets. */
  flagUser?: FlagUser;
  /** Accept time (ms): the socket TTL counts from here. */
  t?: number;
  /** Awareness [clientId, clock] pairs this socket announced (for removal). */
  aw: [number, number][];
  /** Admission reserved the token for this socket's first full-state reply. */
  reserved?: boolean;
  /** Suppresses awareness/presence broadcasts for read-only support impersonation. */
  silentPresence?: boolean;
}

const EMPTY_UPDATE_LEN = 2;
const isEmptyUpdate = (u: Uint8Array) =>
  u.byteLength === EMPTY_UPDATE_LEN && u[0] === 0 && u[1] === 0;

/** Sorted, disjoint half-open deleted clock ranges `[start, end)` per clientID. */
type DeleteRangesMap = Map<number, [number, number][]>;

function mergeDeleteRange(
  map: DeleteRangesMap,
  client: number,
  clock: number,
  len: number,
): void {
  if (len <= 0) return;
  const start = clock;
  const end = clock + len;
  const list = map.get(client);
  if (!list || list.length === 0) {
    map.set(client, [[start, end]]);
    return;
  }
  const out: [number, number][] = [];
  let s = start;
  let e = end;
  let inserted = false;
  for (const [cs, ce] of list) {
    if (ce < s) {
      out.push([cs, ce]);
    } else if (cs > e) {
      if (!inserted) {
        out.push([s, e]);
        inserted = true;
      }
      out.push([cs, ce]);
    } else {
      if (cs < s) s = cs;
      if (ce > e) e = ce;
    }
  }
  if (!inserted) out.push([s, e]);
  map.set(client, out);
}

function mergeDecodedDs(
  target: DeleteRangesMap,
  ds: ReturnType<typeof Y.decodeUpdate>["ds"],
): void {
  for (const [client, items] of ds.clients) {
    for (const item of items) {
      mergeDeleteRange(target, client, item.clock, item.len);
    }
  }
}

function extractDocDeleteRanges(doc: Y.Doc): DeleteRangesMap {
  const map: DeleteRangesMap = new Map();
  for (const [client, structs] of doc.store.clients) {
    for (const st of structs) {
      if (st instanceof Y.GC || (st instanceof Y.Item && st.deleted)) {
        mergeDeleteRange(map, client, st.id.clock, st.length);
      }
    }
  }
  return map;
}

function encodeDeleteRanges(map: DeleteRangesMap): Uint8Array {
  const enc = encoding.createEncoder();
  encoding.writeVarUint(enc, map.size);
  for (const [client, list] of map) {
    encoding.writeVarUint(enc, client);
    encoding.writeVarUint(enc, list.length);
    for (const [start, end] of list) {
      encoding.writeVarUint(enc, start);
      encoding.writeVarUint(enc, end - start);
    }
  }
  return encoding.toUint8Array(enc);
}

function decodeDeleteRanges(raw: Uint8Array): DeleteRangesMap {
  const map: DeleteRangesMap = new Map();
  const dec = decoding.createDecoder(raw);
  const clients = decoding.readVarUint(dec);
  for (let i = 0; i < clients; i++) {
    const client = decoding.readVarUint(dec);
    const n = decoding.readVarUint(dec);
    for (let j = 0; j < n; j++) {
      const start = decoding.readVarUint(dec);
      const len = decoding.readVarUint(dec);
      mergeDeleteRange(map, client, start, len);
    }
  }
  return map;
}

/** Encodes a canonical Yjs v1 delete-only update (0 structs + given delete ranges). */
function encodeDeleteOnlyUpdate(ranges: DeleteRangesMap): Uint8Array {
  const enc = encoding.createEncoder();
  encoding.writeVarUint(enc, 0); // 0 struct clients
  encoding.writeVarUint(enc, ranges.size);
  for (const [client, list] of ranges) {
    encoding.writeVarUint(enc, client);
    encoding.writeVarUint(enc, list.length);
    for (const [start, end] of list) {
      encoding.writeVarUint(enc, start);
      encoding.writeVarUint(enc, end - start);
    }
  }
  return encoding.toUint8Array(enc);
}

/**
 * Subtracts `knownDs` from `incomingDs`. Reports whether any part of
 * `incomingDs` was already applied (`hasHistorical`) and returns only the
 * genuinely new delete sub-ranges (`remaining`).
 */
function subtractDeleteRanges(
  incomingDs: ReturnType<typeof Y.decodeUpdate>["ds"],
  knownDs: DeleteRangesMap,
): {
  hasHistorical: boolean;
  remaining: DeleteRangesMap;
  remainingCount: number;
} {
  let hasHistorical = false;
  const remaining: DeleteRangesMap = new Map();
  let remainingCount = 0;
  for (const [client, items] of incomingDs.clients) {
    const known = knownDs.get(client);
    for (const item of items) {
      if (item.len <= 0) continue;
      let cur = item.clock;
      const end = item.clock + item.len;
      if (!known || known.length === 0) {
        mergeDeleteRange(remaining, client, cur, end - cur);
        remainingCount++;
        continue;
      }
      for (const [ks, ke] of known) {
        if (ke <= cur) continue;
        if (ks >= end) break;
        hasHistorical = true;
        if (ks > cur) {
          mergeDeleteRange(remaining, client, cur, ks - cur);
          remainingCount++;
        }
        cur = Math.max(cur, ke);
        if (cur >= end) break;
      }
      if (cur < end) {
        mergeDeleteRange(remaining, client, cur, end - cur);
        remainingCount++;
      }
    }
  }
  return { hasHistorical, remaining, remainingCount };
}

function awarenessFrame(
  entries: { id: number; clock: number; state: string }[],
): Uint8Array {
  const inner = encoding.createEncoder();
  encoding.writeVarUint(inner, entries.length);
  for (const e of entries) {
    encoding.writeVarUint(inner, e.id);
    encoding.writeVarUint(inner, e.clock);
    encoding.writeVarString(inner, e.state);
  }
  const enc = encoding.createEncoder();
  encoding.writeVarUint(enc, MSG_AWARENESS);
  encoding.writeVarUint8Array(enc, encoding.toUint8Array(inner));
  return encoding.toUint8Array(enc);
}

/** Edits since the last version (persisted by the flush, not per message). */
interface VsState {
  dirty: boolean;
  /** First and latest unsaved edit. */
  firstAt: number;
  lastAt: number;
  /** Counts edits; a save clears only contributors seen up to its capture. */
  seq: number;
  /** Whoever edited last: the next automatic version's author. */
  last: Contributor | null;
  who: Map<string, { c: Contributor; seq: number }>;
  changed: boolean;
  /** No automatic save before this (a failed save backs off). */
  retryAt: number;
}
type PersistedVs = {
  dirty: boolean;
  firstAt: number;
  lastAt: number;
  seq: number;
  last: Contributor | null;
  who: { c: Contributor; seq: number }[];
};
const whoKey = (c: Contributor) => `${c.kind}:${c.key}`;
const freshVs = (): VsState => ({
  dirty: false,
  firstAt: 0,
  lastAt: 0,
  seq: 0,
  last: null,
  who: new Map(),
  changed: false,
  retryAt: 0,
});

const str = (v: unknown, max: number): string | null =>
  typeof v === "string" && v.length > 0 ? v.slice(0, max) : null;

function sanitizeSuggestionAuthorId(raw: string, fallback: string): string {
  const cleaned = raw.replace(/[^\x21-\x7e]/g, "_").slice(0, 128);
  return isAllowedAuthorId(cleaned) ? cleaned : fallback;
}

function sanitizeSuggestionAuthorName(
  raw: string | null | undefined,
  fallback: string,
): string {
  const cleaned = (raw ?? "")
    // biome-ignore lint/suspicious/noControlCharactersInRegex: strip disallowed control characters
    .replace(/[\u0000-\u001f\u007f-\u009f]/g, " ")
    .trim()
    .slice(0, 120);
  return cleaned.length > 0 ? cleaned : fallback;
}

/** A contributor from an RPC argument (the caller is trusted code; shape is checked). */
function parseContributor(x: unknown): Contributor {
  const o = (x ?? {}) as Record<string, unknown>;
  const key = str(o.key, 250);
  if ((o.kind !== "person" && o.kind !== "agent") || key === null)
    throw new Error("bad_contributor");
  // Only trusted RPCs carry the marker. Ordinary client versions retain
  // their 40-character bound. Workspace model IDs can be up to 200.
  const hosted =
    o.agentHosted === true &&
    o.agentVia == null &&
    o.agentName === HOSTED_AI_AGENT_NAME &&
    typeof o.agentVersion === "string" &&
    o.agentVersion.length > 0 &&
    o.agentVersion.length <= 200;
  return {
    kind: o.kind,
    key,
    userId: str(o.userId, 64),
    ...(o.kind === "agent"
      ? {
          agentName: str(o.agentName, 80),
          agentPublicName: str(o.agentPublicName, 80),
          agentVersion: str(o.agentVersion, hosted ? 200 : 40),
          ...(hosted ? { agentHosted: true as const } : {}),
          agentVia: str(o.agentVia, 80),
        }
      : {}),
  };
}

/** Who a socket's edits count as. */
function contributorOf(att: Attachment): Contributor {
  if (att.actor.startsWith("agent:"))
    return {
      kind: "agent",
      key: att.actor,
      userId: att.viewerId,
      agentName: att.name ?? null,
    };
  if (att.actor.startsWith("u:")) {
    const id = att.actor.slice(2);
    return { kind: "person", key: id, userId: id };
  }
  // Anonymous editors share one key; no address is kept.
  return { kind: "person", key: "anon" };
}

/** The imageIds the doc's docImage nodes name. */
function docImageIds(doc: ReturnType<typeof yXmlFragmentToDoc>): Set<string> {
  const ids = new Set<string>();
  doc.descendants((node) => {
    if (node.type.name === DOC_IMAGE_NODE) {
      const id = node.attrs.imageId;
      if (typeof id === "string" && id) ids.add(id);
      return false;
    }
    return true;
  });
  return ids;
}

/** Reads a single scalar value stored in a Yjs map/attribute item. */
function readSingleMapValue(content: Y.Item["content"]): unknown {
  if (
    (content instanceof Y.ContentAny || content instanceof Y.ContentJSON) &&
    content.arr.length === 1
  ) {
    return content.arr[0];
  }
  return undefined;
}

/**
 * Extracts `(suggestionId, authorId)` pairs from Yjs ContentFormat structs and
 * `smartChip` attribute items in an already-decoded update without loading a
 * Y.Doc (preserves relay-first). Sets `needsDocScan` when a chip attribute
 * overwrite lacks parent/pair context in the raw update (e.g. `origin !== null`
 * overwrites on a previously-resolved chip).
 */
function extractUpdateSuggestionAuthors(
  structs: ReturnType<typeof Y.decodeUpdate>["structs"],
): { pairs: [string, string][]; needsDocScan: boolean } {
  const pairs: [string, string][] = [];
  const chipAttrsByParent = new Map<string, { sid?: string; aid?: string }>();
  let needsDocScan = false;
  for (const st of structs) {
    if (!(st instanceof Y.Item)) continue;
    if (st.content instanceof Y.ContentFormat) {
      if (
        st.content.key !== SUGGESTION_INSERT_MARK &&
        st.content.key !== SUGGESTION_DELETE_MARK
      ) {
        continue;
      }
      const val = st.content.value;
      if (!val || typeof val !== "object") continue;
      const rec = val as Record<string, unknown>;
      if (
        isAllowedSuggestionId(rec.suggestionId) &&
        isAllowedAuthorId(rec.authorId)
      ) {
        pairs.push([rec.suggestionId, rec.authorId]);
      }
      continue;
    }
    if (st.parentSub === "suggestionId" || st.parentSub === "authorId") {
      const val = readSingleMapValue(st.content);
      const validSid =
        st.parentSub === "suggestionId" && isAllowedSuggestionId(val)
          ? val
          : null;
      const validAid =
        st.parentSub === "authorId" && isAllowedAuthorId(val) ? val : null;
      if (!validSid && !validAid) continue;
      const p = st.parent as { client?: unknown; clock?: unknown } | null;
      if (
        p &&
        typeof p === "object" &&
        typeof p.client === "number" &&
        typeof p.clock === "number"
      ) {
        const key = `${p.client}:${p.clock}`;
        const cur = chipAttrsByParent.get(key) ?? {};
        if (validSid) cur.sid = validSid;
        if (validAid) cur.aid = validAid;
        chipAttrsByParent.set(key, cur);
      } else {
        needsDocScan = true;
      }
      continue;
    }
    if (st.parentSub === null && st.origin !== null) {
      const val = readSingleMapValue(st.content);
      if (
        typeof val === "string" &&
        (isAllowedSuggestionId(val) || isAllowedAuthorId(val))
      ) {
        needsDocScan = true;
      }
    }
  }
  for (const entry of chipAttrsByParent.values()) {
    if (entry.sid && entry.aid) {
      pairs.push([entry.sid, entry.aid]);
    } else if (entry.sid || entry.aid) {
      needsDocScan = true;
    }
  }
  return { pairs, needsDocScan };
}

/**
 * Extracts `(suggestionId, authorId)` pairs from all suggestion format items
 * and `smartChip` element attributes in a loaded Y.Doc (active items first,
 * then any un-GC'd deleted/overwritten items) so pre-upgrade snapshots and
 * chip-only suggestions seed `suggestion_authors` before any edit or resolve.
 */
function extractDocSuggestionAuthors(doc: Y.Doc): [string, string][] {
  const active: [string, string][] = [];
  const deleted: [string, string][] = [];
  const walkMapChain = (head: Y.Item | undefined): Y.Item[] => {
    const chain: Y.Item[] = [];
    let cur: Y.Item | null = head ?? null;
    while (cur) {
      chain.push(cur);
      cur = cur.left;
    }
    return chain;
  };
  for (const structs of doc.store.clients.values()) {
    for (const st of structs) {
      if (!(st instanceof Y.Item)) continue;
      if (st.content instanceof Y.ContentFormat) {
        if (
          st.content.key !== SUGGESTION_INSERT_MARK &&
          st.content.key !== SUGGESTION_DELETE_MARK
        ) {
          continue;
        }
        const val = st.content.value;
        if (!val || typeof val !== "object") continue;
        const rec = val as Record<string, unknown>;
        if (
          isAllowedSuggestionId(rec.suggestionId) &&
          isAllowedAuthorId(rec.authorId)
        ) {
          (st.deleted ? deleted : active).push([
            rec.suggestionId,
            rec.authorId,
          ]);
        }
        continue;
      }
      if (
        st.content instanceof Y.ContentType &&
        st.content.type instanceof Y.XmlElement &&
        (st.content.type.nodeName === SMART_CHIP_NODE ||
          st.content.type.nodeName === DOC_IMAGE_NODE)
      ) {
        const el = st.content.type;
        const curSid = el.getAttribute("suggestionId");
        const curAid = el.getAttribute("authorId");
        if (isAllowedSuggestionId(curSid) && isAllowedAuthorId(curAid)) {
          (st.deleted ? deleted : active).push([curSid, curAid]);
        }
        const sidChain = walkMapChain(el._map.get("suggestionId"));
        const aidChain = walkMapChain(el._map.get("authorId"));
        for (const sidItem of sidChain) {
          const sVal = readSingleMapValue(sidItem.content);
          if (!isAllowedSuggestionId(sVal)) continue;
          let bestAid: string | null = null;
          let bestDist = Number.POSITIVE_INFINITY;
          for (const aidItem of aidChain) {
            if (aidItem.id.client !== sidItem.id.client) continue;
            const aVal = readSingleMapValue(aidItem.content);
            if (!isAllowedAuthorId(aVal)) continue;
            const dist = Math.abs(aidItem.id.clock - sidItem.id.clock);
            if (dist < bestDist) {
              bestDist = dist;
              bestAid = aVal;
            }
          }
          if (bestAid) {
            (st.deleted || sidItem.deleted ? deleted : active).push([
              sVal,
              bestAid,
            ]);
          }
        }
      }
    }
  }
  return [...active, ...deleted];
}

/**
 * Binary-searches a sorted Yjs StructStore array for the first struct whose
 * interval `[s.id.clock, s.id.clock + s.length)` ends strictly after `clock`.
 */
function findStructIndexByClock(
  structs: readonly (Y.Item | Y.GC)[],
  clock: number,
): number {
  let lo = 0;
  let hi = structs.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    const s = structs[mid] as Y.Item | Y.GC;
    if (s.id.clock + s.length <= clock) {
      lo = mid + 1;
    } else {
      hi = mid;
    }
  }
  return lo;
}

/** Meta key marking one-time suggestion-author backfill complete (v2 includes smartChip attributes). */
export const SUGGESTION_AUTHORS_SEEDED_KEY = "suggestion_authors_seeded_v2";

function decodeDocNameHeader(rawName: string | null): string | undefined {
  if (!rawName) return undefined;
  try {
    const decoded = Array.from(decodeURIComponent(rawName))
      .slice(0, 80)
      .join("")
      .trim();
    return decoded || "Someone";
  } catch {
    return "Someone";
  }
}

type QuoteCheck =
  | {
      kind: "match";
      from: Uint8Array;
      to: Uint8Array;
      exact: string;
      resolve: (matched: boolean) => void;
      reject: (err: unknown) => void;
    }
  | {
      kind: "resolve";
      exact: string;
      prefix: string;
      suffix: string;
      resolve: (resolved: ResolvedDocQuote | null) => void;
      reject: (err: unknown) => void;
    };

export class DocRoom extends DurableObject<Env> {
  private readonly sql: SqlStorage;
  private buffer: Uint8Array[] = [];
  private bufferBytes = 0;
  /** Running state vector of everything stored plus buffered. */
  private sv = new Map<number, number>();
  /** Running merged DeleteSet intervals of everything stored plus buffered (`null` until hydrated on pre-upgrade rooms). */
  private ds: DeleteRangesMap | null = new Map();
  private snapBytes = 0;
  private rowCount = 0;
  private rowBytes = 0;
  /** Times a Y.Doc was loaded in this instance (tests: relay never loads). */
  docLoads = 0;
  private squeeze = false;
  /** A compaction is owed (set on a threshold or squeeze; cleared on success). */
  private compactPending = false;
  /** Sockets that received their full state (in memory). */
  private synced = new WeakSet<WebSocket>();
  private vs: VsState = freshVs();
  private chain: Promise<unknown> = Promise.resolve();
  private quoteQueue: QuoteCheck[] = [];
  private quoteDraining = false;
  /** Active transient agent cursors awaiting TTL removal (#2118). */
  private agentCursors = new Map<number, { clock: number; clearAt: number }>();

  private isFreePlan(): boolean {
    return !billingOn(this.env) && planOf(this.env.PLAN) !== "paid";
  }

  private flushMs(): number {
    return this.isFreePlan() ? FREE_FLUSH_MS : FLUSH_MS;
  }

  private maxAwarenessPerSec(): number {
    return this.isFreePlan()
      ? FREE_MAX_AWARENESS_PER_SEC
      : MAX_AWARENESS_PER_SEC;
  }
  private suggestChain: Promise<unknown> = Promise.resolve();

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    this.sql.exec(
      `CREATE TABLE IF NOT EXISTS snapshot (
         id INTEGER PRIMARY KEY CHECK (id = 1),
         state BLOB NOT NULL, sv BLOB NOT NULL, bytes INTEGER NOT NULL)`,
    );
    this.sql.exec(
      `CREATE TABLE IF NOT EXISTS updates (
         seq INTEGER PRIMARY KEY AUTOINCREMENT,
         data BLOB NOT NULL, at INTEGER NOT NULL)`,
    );
    this.sql.exec(
      "CREATE TABLE IF NOT EXISTS meta (k TEXT PRIMARY KEY, v BLOB NOT NULL)",
    );
    // Which actor first used each Yjs struct clientID (#2177). "server" owns
    // the room's own clientID (seed, edit_doc, restore).
    this.sql.exec(
      "CREATE TABLE IF NOT EXISTS clients (client INTEGER PRIMARY KEY, actor TEXT NOT NULL)",
    );
    // Which authorId first owned each suggestionId (#4142): prevents another
    // author from reusing a previously seen suggestionId even after resolution.
    this.sql.exec(
      "CREATE TABLE IF NOT EXISTS suggestion_authors (suggestion_id TEXT PRIMARY KEY, author_id TEXT NOT NULL)",
    );
    this.reloadState();
  }

  private reloadState() {
    this.agentCursors = new Map();
    this.vs = freshVs();
    const sv = this.sql
      .exec<{ v: ArrayBuffer }>("SELECT v FROM meta WHERE k = 'sv'")
      .toArray()[0];
    this.sv = sv ? Y.decodeStateVector(new Uint8Array(sv.v)) : new Map();
    this.snapBytes =
      this.sql
        .exec<{ bytes: number }>("SELECT bytes FROM snapshot WHERE id = 1")
        .toArray()[0]?.bytes ?? 0;
    const rows = this.sql
      .exec<{ n: number; b: number }>(
        "SELECT count(*) AS n, coalesce(sum(length(data)), 0) AS b FROM updates",
      )
      .one();
    this.rowCount = rows.n;
    this.rowBytes = rows.b;
    const dsRow = this.sql
      .exec<{ v: ArrayBuffer }>("SELECT v FROM meta WHERE k = 'ds'")
      .toArray()[0];
    if (dsRow) {
      try {
        this.ds = decodeDeleteRanges(new Uint8Array(dsRow.v));
      } catch {
        this.ds = this.storedBytes() === 0 ? new Map() : null;
      }
    } else {
      this.ds = this.storedBytes() === 0 ? new Map() : null;
    }
    const cursors = this.sql
      .exec<{ v: string }>("SELECT v FROM meta WHERE k = 'agent_cursors'")
      .toArray()[0];
    if (cursors) {
      // Only this room writes this metadata. Persisted deadlines let the
      // already-armed DO alarm remove carets after a hibernation wake.
      try {
        const entries = JSON.parse(String(cursors.v));
        if (Array.isArray(entries))
          for (const [id, value] of entries) {
            if (
              Number.isSafeInteger(id) &&
              id >= 0x70000000 &&
              id <= 0x7fffffff &&
              Number.isSafeInteger(value?.clock) &&
              Number.isSafeInteger(value?.clearAt)
            )
              this.agentCursors.set(id, value);
          }
      } catch {
        this.agentCursors.clear();
      }
    }
    const vs = this.sql
      .exec<{ v: string }>("SELECT v FROM meta WHERE k = 'vs'")
      .toArray()[0];
    if (vs) {
      try {
        const o = JSON.parse(String(vs.v)) as PersistedVs;
        this.vs = {
          dirty: o.dirty,
          firstAt: o.firstAt,
          lastAt: o.lastAt,
          seq: o.seq,
          last: o.last,
          who: new Map(o.who.map((w) => [whoKey(w.c), w])),
          changed: false,
          retryAt: 0,
        };
      } catch (e) {
        logError("doc_room_vs_unreadable", e);
      }
    }
  }

  exportMigrationSnapshot() {
    return migrateExclusively(this.ctx, async () => {
      await this.suggestChain;
      await this.chain;
      await this.seeding;
      this.flush();
      this.persistVs();
      return exportSnapshot(this.ctx.storage, "doc_room");
    });
  }

  importMigrationSnapshot(payload: DoSnapshotPayload) {
    return migrateExclusively(this.ctx, async () => {
      await this.suggestChain;
      await this.chain;
      await this.seeding;
      const result = importSnapshot(this.ctx.storage, "doc_room", payload);
      closeMigrationSockets(this.ctx);
      this.buffer = [];
      this.bufferBytes = 0;
      this.docLoads = 0;
      this.compactPending = this.squeeze = false;
      this.synced = new WeakSet();
      this.awRate = new WeakMap();
      this.updateSocketRate = new WeakMap();
      this.updateActorRate.clear();
      this.budgets.clear();
      this.credits.clear();
      this.editRate.clear();
      this.editMinute = -1;
      this.quoteQueue = [];
      this.quoteDraining = false;
      this.clientOwners = this.suggestionAuthorMap = null;
      this.seeding = null;
      this.reloadState();
      const cursorDue = Math.min(
        ...[...this.agentCursors.values()].map((cursor) => cursor.clearAt),
      );
      const saveDue = this.saveDue();
      const due = Number.isFinite(cursorDue)
        ? Math.min(saveDue ?? cursorDue, cursorDue)
        : saveDue;
      if (due === null) await this.ctx.storage.deleteAlarm();
      else await this.ctx.storage.setAlarm(due);
      return result;
    });
  }

  protected now(): number {
    return Date.now();
  }

  // ------------------------------------------------------------ upgrade

  override async fetch(req: Request): Promise<Response> {
    if (req.headers.get("Upgrade")?.toLowerCase() !== "websocket")
      return new Response("Expected WebSocket upgrade", { status: 426 });
    const actor = req.headers.get(ACTOR_HEADER);
    if (actor === null || !ACTOR_RE.test(actor))
      return new Response("Missing actor", { status: 400 });
    const role = req.headers.get(DOC_ROLE_HEADER);
    if (role !== "edit" && role !== "suggest" && role !== "read")
      return new Response("Invalid role", { status: 400 });
    const rawAt = req.headers.get(AUTHZ_AT_HEADER);
    const authzAt = Number(rawAt ?? Number.NaN);
    const validAt = Number.isSafeInteger(authzAt) && authzAt >= 1;
    if (!validAt)
      return new Response("Missing authorization time", { status: 400 });

    const anon = actor.startsWith("ip:");
    const version = Number(req.headers.get(DOC_VERSION_HEADER));
    // A full room (MAX_EDIT_SOCKETS writers) joins read-only; a viewer reads by access.
    const wantsWrite = role === "edit" || role === "suggest";
    const activeWriters =
      this.ctx.getWebSockets("role:edit").length +
      this.ctx.getWebSockets("role:suggest").length;
    const full = wantsWrite && activeWriters >= MAX_EDIT_SOCKETS;
    const granted: DocRole = wantsWrite && !full ? role : "read";
    const reason = full ? "room_full" : role === "read" ? "access" : undefined;
    if (
      granted === "read" &&
      this.ctx.getWebSockets("role:read").length >= MAX_READ_SOCKETS
    )
      return new Response("Too many readers", { status: 429 });
    if (anon && this.ctx.getWebSockets("pool:anon").length >= MAX_ANON_SOCKETS)
      return new Response("Too many subscribers", { status: 429 });
    if (
      this.ctx.getWebSockets(`a:${actor}`).length >=
      (anon ? MAX_ANON_SOCKETS_PER_ACTOR : MAX_SOCKETS_PER_ACTOR)
    )
      return new Response("Too many subscriptions", { status: 429 });

    if (!this.takeTokens(actor, ADMISSION_TOKENS))
      return new Response("Try again shortly", {
        status: 429,
        headers: { "Retry-After": "10" },
      });
    await this.ensureSeeded();
    const pair = new WebSocketPair();
    const server = pair[1];
    this.ctx.acceptWebSocket(server, [
      `role:${granted}`,
      anon ? "pool:anon" : "pool:user",
      `a:${actor}`,
    ]);
    const docName = decodeDocNameHeader(req.headers.get(DOC_NAME_HEADER));
    let flagUser: FlagUser | undefined;
    const rawFlagUser = req.headers.get(DOC_FLAG_USER_HEADER);
    if (granted !== "read" && rawFlagUser) {
      try {
        const parsed = JSON.parse(rawFlagUser) as Partial<FlagUser>;
        const parsedRole = RoleSchema.safeParse(parsed.role);
        if (
          typeof parsed.id === "string" &&
          parsedRole.success &&
          typeof parsed.email === "string"
        ) {
          flagUser = {
            id: parsed.id.slice(0, 128),
            role: parsedRole.data,
            email: parsed.email.slice(0, 256),
          };
        }
      } catch {
        // ignore malformed optional header; fallback derived from actor
      }
    }
    const viewerId = req.headers.get(DOC_VIEWER_HEADER);
    const silentPresence = req.headers.get(DOC_SILENT_PRESENCE_HEADER) === "1";
    const reqParams = new URL(req.url).searchParams;
    const updateAcks = reqParams.get("acks") === "1";
    const policyClose = reqParams.get("policyClose") === "1";
    const t = this.now();
    server.serializeAttachment({
      write: granted !== "read",
      role: granted,
      updateAcks,
      ...(policyClose ? { policyClose: true } : {}),
      actor,
      named: req.headers.get(DOC_NAMED_HEADER) === "1",
      ...(viewerId ? { viewerId } : {}),
      ...(docName ? { name: docName } : {}),
      ...(flagUser ? { flagUser } : {}),
      ...(silentPresence ? { silentPresence: true } : {}),
      t,
      aw: [],
      reserved: true,
    } satisfies Attachment);
    await this.armAlarm(t + SOCKET_TTL_MS);
    // Authorized before this doc's last access change: the check may have
    // seen the old access, so refuse (any actor), as ArtifactRuntime does.
    const changed = this.accessChangedAt();
    if (validAt && changed !== null && authzAt <= changed + SKEW_MS) {
      const retry = Math.min(
        SKEW_MS + 250,
        Math.max(250, changed + SKEW_MS + 250 - this.now()),
      );
      try {
        server.close(4403, accessChangedCloseReason(retry));
      } catch {
        // already closed
      }
      return new Response(null, { status: 101, webSocket: pair[0] });
    }
    // Accepted (and tagged) before touch, so a closeActor that runs while
    // touch is in flight finds it; a touch after a revocation started is
    // refused and the socket closes here (as ArtifactRuntime.fetch does).
    // u: and agent: actors are users (presence is keyed by user id); an ip:
    // actor has no user, so only the access-change check above covers it.
    if (
      (actor.startsWith("u:") || actor.startsWith("agent:")) &&
      !(await this.touchPresence(actor, authzAt))
    ) {
      try {
        server.close(4403, "access_removed");
      } catch {
        // already closed
      }
      return new Response(null, { status: 101, webSocket: pair[0] });
    }
    // The hello frame comes first: role is the server's, never the client's.
    server.send(
      JSON.stringify({
        type: "hello",
        ...(updateAcks ? { updateAcks: true } : {}),
        role: granted,
        ...(reason ? { reason } : {}),
        bytes: this.storedBytes(),
        cap: DOC_MAX_BYTES,
        version: Number.isSafeInteger(version) && version >= 0 ? version : 0,
        ...(this.isFreePlan()
          ? {
              throttle: {
                updateMs: FREE_UPDATE_BATCH_MS,
                awarenessMs: FREE_AWARENESS_MS,
              },
            }
          : {}),
      }),
    );
    // Our state vector: the client answers with what we lack (sync step 2).
    const enc = encoding.createEncoder();
    encoding.writeVarUint(enc, MSG_SYNC);
    encoding.writeVarUint(enc, SYNC_STEP1);
    encoding.writeVarUint8Array(enc, Y.encodeStateVector(this.sv));
    server.send(encoding.toUint8Array(enc));
    return new Response(null, { status: 101, webSocket: pair[0] });
  }

  accessChangedAt(): number | null {
    const r = this.sql
      .exec<{ v: number }>("SELECT v FROM meta WHERE k = 'access_changed'")
      .toArray()[0];
    return r ? Number(r.v) : null;
  }

  /**
   * Closes every socket and records the change time (see fetch): 4403
   * access_removed, or 4404 not_found when the doc was deleted.
   */
  closeSockets(
    reason: string,
    gone: "changed" | "deleted" = "changed",
  ): number {
    this.sql.exec(
      `INSERT INTO meta (k, v) VALUES ('access_changed', ?)
       ON CONFLICT (k) DO UPDATE SET v = max(v, excluded.v)`,
      this.now(),
    );
    const all = this.ctx.getWebSockets();
    for (const ws of all) {
      try {
        if (gone === "deleted") ws.close(4404, "not_found");
        else ws.close(4403, reason.slice(0, 120));
      } catch {
        // already closed
      }
    }
    return all.length;
  }

  /** UserPresence.closeAll with a null actor (the install index): every socket. */
  closeAllSockets(reason: string): number {
    return this.closeSockets(reason);
  }

  /** Closes one actor's sockets (4403); other actors stay. */
  closeActor(actor: string, reason: string): number {
    const socks = this.ctx.getWebSockets(`a:${actor}`);
    for (const ws of socks) {
      try {
        ws.close(4403, String(reason).slice(0, 120));
      } catch {
        // already closed
      }
    }
    return socks.length;
  }

  /** Records this signed-in socket with the user's presence (revocation closes it). */
  private async touchPresence(
    actor: string,
    authzAt: number,
  ): Promise<boolean> {
    const id = objectName(this.ctx, this.env);
    const p = presenceStub(this.env, actor.slice(actor.indexOf(":") + 1));
    if (!p || !id) return true;
    try {
      return (await p.touch(`${DOC_PRESENCE_PREFIX}${id}`, authzAt)).ok;
    } catch (e) {
      logError("presence_touch_failed", e);
      return false;
    }
  }

  // ------------------------------------------------------------ messages

  override webSocketMessage(
    ws: WebSocket,
    data: ArrayBuffer | string,
  ): void | Promise<void> {
    if (typeof data === "string") return;
    const att = ws.deserializeAttachment() as Attachment | null;
    if (!att) return;
    const role: DocRole = att.role ?? (att.write ? "edit" : "read");
    const logCtx: BadFrameContext = {
      stage: "frame",
      bytes: data.byteLength,
      role,
    };
    try {
      // Bound the WHOLE frame first: lib0 returns views of the input, so a
      // padded frame would keep its trailer alive past the counted slice.
      if (data.byteLength > MAX_FRAME_BYTES)
        throw new BadFrame("frame size", "frame_size");
      const msg = new Uint8Array(data);
      const dec = decoding.createDecoder(msg);
      let type: number;
      try {
        type = decoding.readVarUint(dec);
      } catch {
        throw new BadFrame("malformed message header", "decode_error");
      }
      logCtx.frameType =
        type === MSG_SYNC
          ? "sync"
          : type === MSG_AWARENESS
            ? "awareness"
            : `unknown:${type}`;
      if (type === MSG_SYNC) {
        return this.onSync(ws, att, dec, logCtx);
      } else if (type === MSG_AWARENESS) this.onAwareness(ws, att, msg);
      else throw new BadFrame("unknown message type", "unknown_message_type");
    } catch (e) {
      // Malformed frame (truncated, bad lengths, unknown type): nothing from
      // it was stored or relayed; log structured diagnostics, tell the sender
      // and close its socket.
      this.closeBadFrame(ws, e, logCtx);
    }
  }

  private safeArtifactId(): string | undefined {
    try {
      return objectName(this.ctx, this.env) ?? undefined;
    } catch {
      return undefined;
    }
  }

  private closeBadFrame(ws: WebSocket, err: unknown, ctx: BadFrameContext) {
    const kind = err instanceof BadFrame ? err.kind : "unexpected_error";
    const extra = {
      kind,
      stage: ctx.stage,
      role: ctx.role,
      bytes: ctx.bytes,
      ...(ctx.frameType ? { frameType: ctx.frameType } : {}),
      ...(ctx.syncSub ? { syncSub: ctx.syncSub } : {}),
      artifactId: this.safeArtifactId(),
    };
    if (err instanceof BadFrame) {
      logWarn("doc_room_bad_frame", undefined, extra);
    } else {
      logError("doc_room_message_failed", undefined, {
        ...extra,
        errorCategory: classifyRoomError(err),
      });
    }
    try {
      ws.send(BAD_UPDATE_FRAME);
      ws.close(1007, "bad frame");
    } catch {
      // closing
    }
  }

  private closeForbiddenEdit(
    ws: WebSocket,
    att: Attachment,
    role: DocRole,
    reason: string,
    bytes: number,
  ) {
    logWarn("doc_room_forbidden_edit", undefined, {
      reason,
      role,
      bytes,
      artifactId: this.safeArtifactId(),
    });
    try {
      ws.send(FORBIDDEN_EDIT_FRAME);
      // Updated clients (`?policyClose=1`) receive RFC 6455 1008 Policy
      // Violation; legacy clients without the capability receive 1007 with
      // reason "forbidden_edit" so they stop cleanly instead of spin-looping.
      ws.close(att.policyClose ? 1008 : 1007, "forbidden_edit");
    } catch {
      // closing
    }
  }

  private onSync(
    ws: WebSocket,
    att: Attachment,
    dec: decoding.Decoder,
    logCtx: BadFrameContext,
  ): void | Promise<void> {
    logCtx.stage = "sync_header";
    let sub: number;
    try {
      sub = decoding.readVarUint(dec);
    } catch {
      throw new BadFrame("malformed sync header", "decode_error");
    }
    logCtx.syncSub =
      sub === SYNC_STEP1
        ? "step1"
        : sub === SYNC_STEP2
          ? "step2"
          : sub === SYNC_UPDATE
            ? "update"
            : `unknown:${sub}`;
    if (sub === SYNC_STEP1) {
      logCtx.stage = "sync_step1";
      let sv: Uint8Array;
      try {
        sv = decoding.readVarUint8Array(dec);
      } catch {
        throw new BadFrame("truncated state vector", "decode_error");
      }
      if (decoding.hasContent(dec))
        throw new BadFrame("trailing bytes", "trailing_bytes");
      if (sv.byteLength > MAX_SV_BYTES)
        throw new BadFrame("state vector size", "state_vector_size");
      try {
        Y.decodeStateVector(sv);
      } catch {
        throw new BadFrame("bad state vector", "bad_state_vector");
      }
      if (!this.synced.has(ws) && att.reserved) {
        // The token for this first reply was reserved at admission.
        ws.serializeAttachment({
          ...att,
          reserved: false,
        } satisfies Attachment);
        this.synced.add(ws);
        this.sendState(ws);
      } else if (this.takeTokens(att.actor, 1)) {
        this.synced.add(ws);
        this.sendState(ws);
      } else if (!this.synced.has(ws)) {
        // Never answer a refused first step 1 as if synced: close instead.
        ws.send(RATE_LIMITED_FRAME);
        ws.close(1013, "try_again");
      } // surplus step 1s on an already-synced socket are ignored
      return;
    }
    if (sub !== SYNC_STEP2 && sub !== SYNC_UPDATE)
      throw new BadFrame("unknown sync message", "unknown_sync_message");
    logCtx.stage = "sync_update";
    // The room, not the browser, enforces read-only.
    let update: Uint8Array;
    try {
      update = decoding.readVarUint8Array(dec);
    } catch {
      throw new BadFrame("truncated sync update", "decode_error");
    }
    if (decoding.hasContent(dec))
      throw new BadFrame("trailing bytes", "trailing_bytes");
    if (!att.write) return;

    if (this.isFreePlan() && !this.takeUpdateRate(ws, att.actor)) {
      ws.send(RATE_LIMITED_FRAME);
      ws.close(1013, "try_again");
      return;
    }
    if (isEmptyUpdate(update)) {
      if (att.updateAcks && sub === SYNC_UPDATE)
        ws.send('{"type":"update_ack"}');
      return;
    }
    const effectiveRole: DocRole = att.role ?? (att.write ? "edit" : "read");
    if (effectiveRole === "suggest" || this.isFreePlan()) {
      // Copy update bytes out of the frame view before crossing an async boundary.
      const copy = new Uint8Array(update);
      return this.handleFlaggedUpdate(
        ws,
        att,
        copy,
        sub === SYNC_UPDATE,
        effectiveRole === "suggest",
        { ...logCtx, stage: "flagged_update", bytes: copy.byteLength },
      );
    }
    this.acceptUpdate(ws, att, update, sub === SYNC_UPDATE);
  }

  /**
   * Serialized async gate for Free and suggestion writes: re-checks live
   * `docs.enabled` on Free plans and `docs.images` for suggested image uploads
   * before validating and accepting the update.
   */
  private handleFlaggedUpdate(
    ws: WebSocket,
    att: Attachment,
    update: Uint8Array,
    acknowledge: boolean,
    suggesting: boolean,
    logCtx: BadFrameContext,
  ): Promise<void> {
    const run = this.suggestChain.then(async () => {
      if (ws.readyState !== WebSocket.OPEN) return;
      let asyncStage: "flag_check" | "image_check" | "accept_update" =
        "flag_check";
      try {
        const flagUser: FlagUser = att.flagUser ?? {
          id: att.actor.startsWith("u:") ? att.actor.slice(2) : att.actor,
          role: "member",
          email: "",
        };
        if (this.isFreePlan()) {
          asyncStage = "flag_check";
          const flags = await runtimeFlags(this.env, flagUser, this.ctx, {
            allowStale: false,
          });
          if (!flags["docs.enabled"]) {
            try {
              ws.send(FORBIDDEN_EDIT_FRAME);
              ws.close(4403, "flag_disabled");
            } catch {
              // closing
            }
            return;
          }
        }
        if (ws.readyState !== WebSocket.OPEN) return;
        if (suggesting) {
          asyncStage = "image_check";
          const imgCheck = await this.suggestImagesOk(update, flagUser);
          if (!imgCheck.ok) {
            this.closeForbiddenEdit(
              ws,
              att,
              "suggest",
              imgCheck.reason,
              update.byteLength,
            );
            return;
          }
        }
        if (ws.readyState !== WebSocket.OPEN) return;
        asyncStage = "accept_update";
        this.acceptUpdate(ws, att, update, acknowledge);
      } catch (e) {
        if (asyncStage === "accept_update") {
          this.closeBadFrame(ws, e, logCtx);
          return;
        }
        logError("doc_room_message_failed", undefined, {
          kind: "unexpected_error",
          stage: logCtx.stage,
          asyncStage,
          errorCategory:
            asyncStage === "flag_check" ? "flag_error" : "image_check_error",
          role: logCtx.role,
          bytes: update.byteLength,
          ...(logCtx.frameType ? { frameType: logCtx.frameType } : {}),
          ...(logCtx.syncSub ? { syncSub: logCtx.syncSub } : {}),
          artifactId: this.safeArtifactId(),
        });
        try {
          ws.close(1011, "internal_error");
        } catch {
          // closing
        }
      }
    });
    this.suggestChain = run.catch(() => {});
    return run;
  }

  /** clientID -> owning actor, loaded from the clients table on first use. */
  private clientOwners: Map<number, string> | null = null;
  /** suggestionId -> first owning authorId, loaded from suggestion_authors on first use (#4142). */
  private suggestionAuthorMap: Map<string, string> | null = null;

  private loadSuggestionAuthorsTable(): Map<string, string> {
    return new Map(
      this.sql
        .exec<{ suggestion_id: string; author_id: string }>(
          "SELECT suggestion_id, author_id FROM suggestion_authors",
        )
        .toArray()
        .map((r) => [r.suggestion_id, r.author_id]),
    );
  }

  /**
   * Returns the cached `suggestionId -> authorId` ownership map.
   * When `seedLegacy` is true, also runs one-time legacy seeding from stored
   * state if not yet seeded. Builds into a local Map and assigns
   * `this.suggestionAuthorMap` ONLY after both DB loading and legacy seeding
   * succeed so a seeding error never poisons the cache.
   */
  private suggestionAuthors(opts?: {
    seedLegacy?: boolean;
  }): Map<string, string> {
    const needSeed =
      Boolean(opts?.seedLegacy) && !this.isSuggestionAuthorsSeeded();
    if (!this.suggestionAuthorMap || needSeed) {
      const map = this.loadSuggestionAuthorsTable();
      if (needSeed) {
        this.seedLegacySuggestionAuthors(map);
      }
      this.suggestionAuthorMap = map;
    }
    return this.suggestionAuthorMap;
  }

  private isSuggestionAuthorsSeeded(): boolean {
    return (
      this.sql
        .exec("SELECT 1 FROM meta WHERE k = ?", SUGGESTION_AUTHORS_SEEDED_KEY)
        .toArray().length > 0
    );
  }

  /**
   * Persists `(suggestionId, authorId)` pairs into `suggestion_authors` and
   * marks the room seeded (caller must hold a SQL transaction). Returns a fresh
   * Map to assign to `this.suggestionAuthorMap` AFTER commit.
   */
  private writeSeededSuggestionAuthors(
    pairs: readonly [string, string][],
  ): Map<string, string> {
    const map = this.loadSuggestionAuthorsTable();
    for (const [sid, authorId] of pairs) {
      if (map.has(sid)) continue;
      this.sql.exec(
        "INSERT OR IGNORE INTO suggestion_authors (suggestion_id, author_id) VALUES (?, ?)",
        sid,
        authorId,
      );
      map.set(sid, authorId);
    }
    this.sql.exec(
      "INSERT OR REPLACE INTO meta (k, v) VALUES (?, ?)",
      SUGGESTION_AUTHORS_SEEDED_KEY,
      this.now(),
    );
    return map;
  }

  /** Atomically persists seeded suggestion authors and updates cache only after commit. */
  private seedSuggestionAuthorsFromPairs(
    pairs: readonly [string, string][],
  ): void {
    let map!: Map<string, string>;
    this.ctx.storage.transactionSync(() => {
      map = this.writeSeededSuggestionAuthors(pairs);
    });
    this.suggestionAuthorMap = map;
  }

  /**
   * Once per room (lazily on commenter validation, suggestion-claiming editor
   * relays, or doc-loading paths — never on normal editor relays without
   * suggestion marks): a room with pre-upgrade snapshot/update state (including
   * rooms only seeded at v1 before chip-only suggestions were tracked) may hold
   * suggestion marks or chip suggestion attrs written before v2 backfill ran.
   * Extracts pairs before Yjs GC clears deleted items and populates `authors`
   * only after the SQL transaction commits.
   */
  private seedLegacySuggestionAuthors(authors: Map<string, string>): void {
    if (this.isSuggestionAuthorsSeeded()) return;
    if (this.storedBytes() > 0) {
      const doc = this.loadDoc({
        seedLegacyAuthors: false,
        onBeforeGc: (d) => {
          const pairs = extractDocSuggestionAuthors(d);
          this.ctx.storage.transactionSync(() => {
            for (const [sid, authorId] of pairs) {
              if (authors.has(sid)) continue;
              this.sql.exec(
                "INSERT OR IGNORE INTO suggestion_authors (suggestion_id, author_id) VALUES (?, ?)",
                sid,
                authorId,
              );
            }
            this.sql.exec(
              "INSERT OR REPLACE INTO meta (k, v) VALUES (?, ?)",
              SUGGESTION_AUTHORS_SEEDED_KEY,
              this.now(),
            );
          });
          for (const [sid, authorId] of pairs) {
            if (!authors.has(sid)) authors.set(sid, authorId);
          }
        },
      });
      doc.destroy();
      return;
    }
    this.sql.exec(
      "INSERT OR REPLACE INTO meta (k, v) VALUES (?, ?)",
      SUGGESTION_AUTHORS_SEEDED_KEY,
      this.now(),
    );
  }

  /** Records each newly seen suggestionId -> authorId durably (first owner wins). */
  private claimSuggestionAuthors(pairs: readonly [string, string][]): string[] {
    if (pairs.length === 0) return [];
    const map = this.suggestionAuthors();
    const added: string[] = [];
    for (const [sid, authorId] of pairs) {
      if (map.has(sid)) continue;
      this.sql.exec(
        "INSERT OR IGNORE INTO suggestion_authors (suggestion_id, author_id) VALUES (?, ?)",
        sid,
        authorId,
      );
      map.set(sid, authorId);
      added.push(sid);
    }
    return added;
  }

  private owners(): Map<number, string> {
    if (!this.clientOwners) {
      this.clientOwners = new Map(
        this.sql
          .exec<{ client: number; actor: string }>(
            "SELECT client, actor FROM clients",
          )
          .toArray()
          .map((r) => [r.client, r.actor]),
      );
      this.seedLegacyOwners(this.clientOwners);
    }
    return this.clientOwners;
  }

  /**
   * A room that stored state before ownership existed has structs and an
   * empty clients table, so the first sender would win each old id, among them
   * the server's own earlier ones (seed, edit_doc and restore wrote under
   * random ids). Once, on first load: every id already in the stored doc is
   * recorded as the server's. People's tabs take a new clientID on every
   * load, so only a tab left open across this change is affected (its next
   * reconnect is refused, and a reload fixes it). #2615.
   */
  private seedLegacyOwners(owners: Map<number, string>) {
    const flag = this.sql
      .exec("SELECT 1 FROM meta WHERE k = 'owners_seeded'")
      .toArray();
    if (flag.length > 0) return;
    if (owners.size === 0 && this.storedBytes() > 0) {
      const doc = this.loadDoc();
      try {
        for (const client of doc.store.clients.keys()) {
          this.sql.exec(
            "INSERT OR IGNORE INTO clients (client, actor) VALUES (?, ?)",
            client,
            SERVER_ACTOR,
          );
          owners.set(client, SERVER_ACTOR);
        }
      } finally {
        doc.destroy();
      }
    }
    this.sql.exec(
      "INSERT OR REPLACE INTO meta (k, v) VALUES ('owners_seeded', ?)",
      this.now(),
    );
  }

  /** Records `actor` as the owner of `client`, durably, unless it has one. */
  private claimClients(actor: string, clients: Iterable<number>) {
    const owners = this.owners();
    for (const c of clients) {
      if (owners.has(c)) continue;
      this.sql.exec(
        "INSERT OR IGNORE INTO clients (client, actor) VALUES (?, ?)",
        c,
        actor,
      );
      owners.set(c, actor);
    }
  }

  /** True when a socket of another actor announced awareness client `id`. */
  private announcedByOther(ws: WebSocket, actor: string, id: number): boolean {
    for (const other of this.ctx.getWebSockets()) {
      if (other === ws) continue;
      const o = other.deserializeAttachment() as Attachment | null;
      if (o && o.actor !== actor && o.aw.some(([c]) => c === id)) return true;
    }
    return false;
  }

  /**
   * Refuses (BadFrame, nothing applied or recorded) an update that claims
   * new clocks of a clientID another actor used first, or an implausible clock
   * range. Returns the clientIDs this update would newly own (#2177) and
   * whether any foreign struct is already covered by `this.sv` (e.g. an
   * offline-cached update replayed before sync) so `acceptUpdate` can strip
   * already-held structs cleanly via `Y.diffUpdate` without storing or
   * broadcasting unverified foreign clocks.
   */
  private checkClients(
    ws: WebSocket,
    att: Attachment,
    update: Uint8Array,
    structs: { id: { client: number; clock: number }; length: number }[],
    opts: {
      allowAlreadyHeldForeign?: boolean;
      checkMaxStructLength?: boolean;
    } = {},
  ): { fresh: Set<number>; hasAlreadyHeldForeign: boolean } {
    const allowAlreadyHeldForeign = opts.allowAlreadyHeldForeign ?? true;
    const checkMaxStructLength = opts.checkMaxStructLength ?? true;
    const cap = Math.max(
      MIN_RATIO_LENGTH,
      MAX_LENGTH_PER_BYTE * update.byteLength,
    );
    const owners = this.owners();
    const fresh = new Set<number>();
    let hasAlreadyHeldForeign = false;
    for (const st of structs) {
      if (
        (checkMaxStructLength && st.length > MAX_STRUCT_LENGTH) ||
        st.length > cap
      )
        throw new BadFrame("struct length", "struct_length");
      const c = st.id.client;
      if (fresh.has(c)) continue;
      const owner = owners.get(c);
      const foreign =
        (owner !== undefined && owner !== att.actor) ||
        (owner === undefined && this.announcedByOther(ws, att.actor, c));
      if (foreign) {
        const held = this.sv.get(c) ?? 0;
        if (allowAlreadyHeldForeign && st.id.clock + st.length <= held) {
          hasAlreadyHeldForeign = true;
          continue;
        }
        throw new BadFrame("clientID owned", "client_id_owned");
      }
      if (owner === att.actor) continue;
      fresh.add(c);
    }
    if (fresh.size > MAX_NEW_CLIENTS_PER_UPDATE)
      throw new BadFrame("too many clientIDs", "too_many_client_ids");
    return { fresh, hasAlreadyHeldForeign };
  }

  /**
   * Computes the contiguous clock prefix each client would reach after
   * applying `structs` on top of `this.sv`. Matches the gap/Skip advancement
   * rules: a gap (`st.id.clock > at`) or non-(Item|GC) Skip struct stops
   * advancement for that client so missing clocks are never claimed.
   */
  private contiguousPrefixEnd(
    structs: ReturnType<typeof Y.decodeUpdate>["structs"],
  ): Map<number, number> {
    const cursor = new Map<number, number>();
    const stopped = new Set<number>();
    for (const st of structs) {
      const c = st.id.client;
      if (stopped.has(c)) continue;
      const at = cursor.get(c) ?? this.sv.get(c) ?? 0;
      const end = st.id.clock + st.length;
      if (end <= at) continue; // already held
      const known = st instanceof Y.Item || st instanceof Y.GC;
      if (!known || st.id.clock > at) {
        stopped.add(c);
        continue;
      }
      cursor.set(c, end);
    }
    return cursor;
  }

  /**
   * True when any delete item targets a clock beyond the room's contiguous
   * prefix after `decoded.structs` (rejects future deletes and deletes across
   * missing clock gaps).
   */
  private hasFutureDelete(decoded: ReturnType<typeof Y.decodeUpdate>): boolean {
    if (decoded.ds.clients.size === 0) return false;
    const prefix = this.contiguousPrefixEnd(decoded.structs);
    for (const [client, items] of decoded.ds.clients) {
      const bound = prefix.get(client) ?? this.sv.get(client) ?? 0;
      for (const item of items) {
        if (
          !Number.isSafeInteger(item.clock) ||
          !Number.isSafeInteger(item.len) ||
          item.clock < 0 ||
          item.len < 0 ||
          item.clock + item.len > bound
        ) {
          return true;
        }
      }
    }
    return false;
  }

  /** Returns the running DeleteSet map, lazily backfilling once on pre-upgrade rooms. */
  private ensureDs(): DeleteRangesMap {
    if (this.ds !== null) return this.ds;
    if (this.storedBytes() === 0) {
      this.ds = new Map();
      return this.ds;
    }
    const doc = this.loadDoc();
    try {
      this.ds = extractDocDeleteRanges(doc);
    } finally {
      doc.destroy();
    }
    this.sql.exec(
      "INSERT OR REPLACE INTO meta (k, v) VALUES ('ds', ?)",
      encodeDeleteRanges(this.ds),
    );
    return this.ds;
  }

  /**
   * Strips already-applied historical DeleteSet entries from a trimmed replay
   * update by replaying against a disposable room copy and capturing only the
   * genuinely new transaction delta. Returns `null` when nothing new remains.
   */
  private stripHistoricalDeletes(update: Uint8Array): Uint8Array | null {
    const probe = this.loadDoc();
    try {
      const deltas: Uint8Array[] = [];
      const capture = (delta: Uint8Array) => deltas.push(delta);
      probe.on("update", capture);
      try {
        Y.applyUpdate(probe, update);
      } finally {
        probe.off("update", capture);
      }
      // Preserve pending structs/deletes untouched for downstream validation.
      if (
        probe.store.pendingStructs !== null ||
        probe.store.pendingDs !== null
      ) {
        return update;
      }
      if (deltas.length === 0) return null;
      const merged =
        deltas.length === 1
          ? (deltas[0] as Uint8Array)
          : Y.mergeUpdates(deltas);
      return isEmptyUpdate(merged) ? null : merged;
    } finally {
      probe.destroy();
    }
  }

  /** The room's own Yjs clientID, made on first use and kept (meta). */
  private serverClientId(): number {
    const row = this.sql
      .exec<{ v: number }>("SELECT v FROM meta WHERE k = 'server_client'")
      .toArray()[0];
    let id = row ? Number(row.v) : 0;
    if (!id || (id >= 0x70000000 && id <= 0x7fffffff)) {
      const a = new Uint32Array(1);
      do crypto.getRandomValues(a);
      while (
        a[0] === 0 ||
        ((a[0] ?? 0) >= 0x70000000 && (a[0] ?? 0) <= 0x7fffffff) ||
        this.owners().has(a[0] as number)
      );
      id = a[0] as number;
      this.sql.exec(
        "INSERT OR REPLACE INTO meta (k, v) VALUES ('server_client', ?)",
        id,
      );
      this.claimClients(SERVER_ACTOR, [id]);
    }
    return id;
  }

  /** A loaded doc that writes under the server's clientID (edit_doc, restore). */
  private serverDoc(): Y.Doc {
    const doc = this.loadDoc();
    doc.clientID = this.serverClientId();
    return doc;
  }

  private acceptUpdate(
    ws: WebSocket,
    att: Attachment,
    update: Uint8Array,
    acknowledge = false,
  ) {
    // Decode the whole update (structs and delete set) before accepting it:
    // parseUpdateMeta skips the delete set, so a truncated update would pass
    // and then wedge every flush, compaction and joiner.
    let decoded: ReturnType<typeof Y.decodeUpdate>;
    try {
      decoded = Y.decodeUpdate(update);
    } catch {
      throw new BadFrame("undecodable update", "undecodable_update");
    }
    const effectiveRole: DocRole = att.role ?? (att.write ? "edit" : "read");
    let effectiveUpdate = update;
    let effectiveDecoded = decoded;
    // Pass 1: reject forged new foreign clocks and implausible length ratios
    // before trimming; defer MAX_STRUCT_LENGTH until after the post-trim
    // DOC_MAX_BYTES cap check so oversized legitimate inserts report doc_too_large.
    let { fresh, hasAlreadyHeldForeign } = this.checkClients(
      ws,
      att,
      effectiveUpdate,
      effectiveDecoded.structs,
      { allowAlreadyHeldForeign: true, checkMaxStructLength: false },
    );
    if (hasAlreadyHeldForeign) {
      // Strip already-held structs (relay-first) so cached offline snapshots
      // carrying server/peer structs never trigger false 1007 closes or
      // doc_too_large errors while never storing or relaying unverified clocks.
      try {
        effectiveUpdate = Y.diffUpdate(
          effectiveUpdate,
          Y.encodeStateVector(this.sv),
        );
      } catch {
        throw new BadFrame("undecodable update", "undecodable_update");
      }
      if (isEmptyUpdate(effectiveUpdate)) {
        if (att.updateAcks && acknowledge) ws.send('{"type":"update_ack"}');
        return;
      }
      try {
        effectiveDecoded = Y.decodeUpdate(effectiveUpdate);
      } catch {
        throw new BadFrame("undecodable update", "undecodable_update");
      }
      ({ fresh } = this.checkClients(
        ws,
        att,
        effectiveUpdate,
        effectiveDecoded.structs,
        { allowAlreadyHeldForeign: false, checkMaxStructLength: false },
      ));
    }
    // Strip already-applied historical DeleteSet ranges BEFORE storage-cap and
    // quota checks so delete-only SYNC_STEP2/cached replays never grow storage,
    // spend quota, or falsely trip doc_too_large (even 1 byte under the cap).
    if (effectiveDecoded.ds.clients.size > 0) {
      const hasFuture = this.hasFutureDelete(effectiveDecoded);
      if (hasFuture && effectiveRole !== "suggest") {
        throw new BadFrame("pending delete", "pending_delete");
      }
      if (!hasFuture) {
        const knownDs = this.ensureDs();
        const sub = subtractDeleteRanges(effectiveDecoded.ds, knownDs);
        if (sub.hasHistorical) {
          if (
            effectiveDecoded.structs.length === 0 &&
            sub.remainingCount === 0
          ) {
            if (att.updateAcks && acknowledge) ws.send('{"type":"update_ack"}');
            return;
          }
          if (effectiveDecoded.structs.length === 0) {
            effectiveUpdate = encodeDeleteOnlyUpdate(sub.remaining);
          } else {
            const filtered = this.stripHistoricalDeletes(effectiveUpdate);
            if (!filtered) {
              if (att.updateAcks && acknowledge)
                ws.send('{"type":"update_ack"}');
              return;
            }
            effectiveUpdate = filtered;
          }
          try {
            effectiveDecoded = Y.decodeUpdate(effectiveUpdate);
          } catch {
            throw new BadFrame("undecodable update", "undecodable_update");
          }
          ({ fresh } = this.checkClients(
            ws,
            att,
            effectiveUpdate,
            effectiveDecoded.structs,
            { allowAlreadyHeldForeign: false, checkMaxStructLength: false },
          ));
        }
      }
    }
    // Apply the storage cap to the effective post-trim delta so duplicate
    // cached replays near the cap never falsely trip doc_too_large.
    if (this.storedBytes() + effectiveUpdate.byteLength > DOC_MAX_BYTES) {
      // Rows and the buffer overcount what a compacted doc holds. Never
      // compact on a socket message (a cold load costs CPU): refuse, and
      // let the alarm squeeze now so a retry sees the real size.
      if (this.rowCount > 0 || this.buffer.length > 0) {
        this.squeeze = true;
        // Keep the batching cadence: never pull an armed alarm earlier.
        this.armAlarmLogged(this.now() + FLUSH_MS);
      }
      ws.send(DOC_TOO_LARGE_FRAME);
      return;
    }
    for (const st of effectiveDecoded.structs) {
      if (st.length > MAX_STRUCT_LENGTH) {
        throw new BadFrame("struct length", "struct_length");
      }
    }
    if (effectiveRole !== "suggest" && this.hasFutureDelete(effectiveDecoded)) {
      throw new BadFrame("pending delete", "pending_delete");
    }
    const structs = effectiveDecoded.structs;
    // Server-side Commenter ACL enforcement (#4142): a "suggest" socket may
    // ONLY add/edit/withdraw its own suggestionInsert / suggestionDelete marks
    // and may never mutate committed prose, formatting, block structure, other
    // roots, or another author's marks. Pure editor updates stay zero-doc-load.
    const extractedSuggestionAuthors = extractUpdateSuggestionAuthors(structs);
    let updateSuggestionAuthors: [string, string][] =
      extractedSuggestionAuthors.pairs;
    if (effectiveRole === "suggest") {
      const check = this.validateSuggestUpdate(
        att,
        effectiveUpdate,
        effectiveDecoded,
      );
      if (!check.ok) {
        this.closeForbiddenEdit(
          ws,
          att,
          effectiveRole,
          check.reason,
          effectiveUpdate.byteLength,
        );
        return;
      }
      updateSuggestionAuthors = [
        ...extractedSuggestionAuthors.pairs,
        ...check.suggestionAuthors,
      ];
    } else {
      if (
        (extractedSuggestionAuthors.pairs.length > 0 ||
          extractedSuggestionAuthors.needsDocScan) &&
        !this.isSuggestionAuthorsSeeded()
      ) {
        // Seed pre-upgrade suggestion ownership from existing stored state before
        // claiming any suggestion IDs from this update, so an editor relay cannot
        // claim an existing legacy suggestion ID before lazy seeding runs. Normal
        // editor updates without suggestion structs stay zero-doc-load.
        this.suggestionAuthors({ seedLegacy: true });
      }
      if (extractedSuggestionAuthors.needsDocScan) {
        const tmp = this.loadDoc();
        try {
          Y.applyUpdate(tmp, effectiveUpdate);
          updateSuggestionAuthors = [
            ...extractedSuggestionAuthors.pairs,
            ...extractDocSuggestionAuthors(tmp),
          ];
        } catch {
          // Keep pairs already extracted from raw structs.
        } finally {
          tmp.destroy();
        }
      }
    }
    // Advance a client's clock only across structs that continue what we
    // hold: a gap or a Skip struct (a merged update with a hole) must not
    // claim the clocks in between, or the real author's missing edits would
    // never be requested. Compaction recomputes the vector from the doc.
    // Unknown struct kinds do not advance (the safe direction).
    const cursor = this.contiguousPrefixEnd(structs);
    // Stored before it is broadcast, in the same step as the ownership of the
    // clientIDs it claims: a restart must never lose structs that a peer holds
    // and an owner is recorded for (that peer's resync would be refused
    // forever, #2177). One write per accepted update; compaction (and the
    // flush alarm) stay batched.
    if (!this.takeFreeWrite(effectiveRole === "suggest")) {
      ws.send(RATE_LIMITED_FRAME);
      ws.close(1013, "daily_write_budget");
      return;
    }
    const svBefore = new Map<number, number | undefined>();
    for (const c of cursor.keys()) svBefore.set(c, this.sv.get(c));
    for (const [c, to] of cursor) this.sv.set(c, to);
    const dsBefore = new Map<number, [number, number][] | undefined>();
    if (this.ds !== null) {
      const saveDs = (c: number) => {
        if (!dsBefore.has(c)) {
          const prev = this.ds?.get(c);
          dsBefore.set(c, prev ? prev.map(([s, e]) => [s, e]) : undefined);
        }
      };
      if (effectiveDecoded.ds.clients.size > 0) {
        for (const c of effectiveDecoded.ds.clients.keys()) saveDs(c);
        mergeDecodedDs(this.ds, effectiveDecoded.ds);
      }
      for (const st of structs) {
        if (st instanceof Y.GC) {
          saveDs(st.id.client);
          mergeDeleteRange(this.ds, st.id.client, st.id.clock, st.length);
        }
      }
    }
    this.buffer.push(effectiveUpdate);
    this.bufferBytes += effectiveUpdate.byteLength;
    let claimedSuggestionIds: string[] = [];
    try {
      this.ctx.storage.transactionSync(() => {
        this.claimClients(att.actor, fresh);
        claimedSuggestionIds = this.claimSuggestionAuthors(
          updateSuggestionAuthors,
        );
        this.writeBuffer();
      });
    } catch (e) {
      // Not stored, so not accepted: undo what memory took, tell nobody. Close
      // with 1011 (not 1007 bad frame) so the client reconnects and resyncs.
      for (const [c, was] of svBefore)
        if (was === undefined) this.sv.delete(c);
        else this.sv.set(c, was);
      if (this.ds !== null) {
        for (const [c, was] of dsBefore)
          if (was === undefined) this.ds.delete(c);
          else this.ds.set(c, was);
      }
      for (const c of fresh) this.owners().delete(c);
      for (const sid of claimedSuggestionIds)
        this.suggestionAuthorMap?.delete(sid);
      const i = this.buffer.lastIndexOf(effectiveUpdate);
      if (i >= 0) {
        this.buffer.splice(i, 1);
        this.bufferBytes -= effectiveUpdate.byteLength;
      }
      logError("doc_room_storage_write_failed", undefined, {
        errorCategory: classifyRoomError(e, "storage_error"),
        role: effectiveRole,
        bytes: effectiveUpdate.byteLength,
        artifactId: this.safeArtifactId(),
      });
      try {
        ws.close(1011, "storage_error");
      } catch {
        // closing
      }
      return;
    }
    if (this.rowCount > COMPACT_ROWS || this.rowBytes > COMPACT_ROW_BYTES)
      this.compactPending = true;
    this.armAlarmLogged(this.now() + this.flushMs());
    if (att.updateAcks && acknowledge) ws.send('{"type":"update_ack"}');
    this.touch(contributorOf(att));
    const out = encoding.createEncoder();
    encoding.writeVarUint(out, MSG_SYNC);
    encoding.writeVarUint(out, SYNC_UPDATE);
    encoding.writeVarUint8Array(out, effectiveUpdate);
    this.broadcast(encoding.toUint8Array(out), ws);
  }

  /** Tokens per actor key (in memory; idle full buckets are evicted). */
  // Reserve small batches durably. Hibernation can waste credits but cannot
  // mint any. Suggestions cannot spend the editor reserve.
  private credits = new Map<string, { day: number; left: number }>();
  private takeFreeWrite(suggest: boolean) {
    if (!this.isFreePlan()) return true;
    const day = Math.floor(this.now() / 86400000);
    const key = suggest ? "free_suggest" : "free_edit";
    const credit = this.credits.get(key);
    if (credit?.day === day && credit.left > 0) {
      credit.left--;
      return true;
    }
    const row = this.sql
      .exec<{ v: string }>("SELECT v FROM meta WHERE k = ?", key)
      .toArray()[0];
    const [date, used] = String(row?.v ?? "")
      .split(":")
      .map(Number);
    const count = date === day ? Number(used) : 0;
    const limit = suggest ? 400 : 1600;
    if (!Number.isSafeInteger(count) || count < 0 || count >= limit)
      return false;
    this.sql.exec(
      "INSERT OR REPLACE INTO meta (k,v) VALUES (?,?)",
      key,
      `${day}:${count + 16}`,
    );
    this.credits.set(key, { day, left: 15 });
    return true;
  }
  private budgets = new Map<string, { tokens: number; at: number }>();
  /** Bucket size for non-anonymous actors (tests may widen it). */
  budgetCap = BUDGET_CAP;

  /**
   * Takes `n` tokens from every bucket the actor draws on, or none: anonymous
   * actors draw on their IP's bucket and the shared anonymous one.
   */
  private takeTokens(actor: string, n: number, cap = this.budgetCap): boolean {
    const anon = actor.startsWith("ip:");
    const buckets: [string, number][] = anon
      ? [
          [
            actor.replace(ANON_SUFFIX_RE, ""),
            Math.min(ANON_IP_BUDGET_CAP, cap),
          ],
          [
            ANON_BUDGET_KEY,
            // Tests shrink budgetCap; the default 6 must not squash the pool
            // below the sum of a few IPs' shares.
            cap < BUDGET_CAP ? cap : ANON_BUDGET_CAP,
          ],
        ]
      : [[actor, cap]];
    const t = this.now();
    const keep = new Set(buckets.map(([k]) => k));
    for (const [k, b] of this.budgets)
      if (!keep.has(k) && t - b.at >= BUDGET_REFILL_MS) this.budgets.delete(k);
    const level = buckets.map(([k, cap]) => {
      const cur = this.budgets.get(k);
      if (!cur) return cap;
      const refill = (Math.max(0, t - cur.at) / BUDGET_REFILL_MS) * cap;
      return Math.min(cap, cur.tokens + refill);
    });
    const ok = level.every((tokens) => tokens >= n);
    buckets.forEach(([k], i) => {
      const tokens = level[i] as number;
      this.budgets.set(k, { tokens: ok ? tokens - n : tokens, at: t });
    });
    return ok;
  }

  private armAlarmLogged(at: number) {
    this.armAlarm(at).catch((e) => logError("doc_room_arm_alarm_failed", e));
  }

  /** Arms the alarm at `at` unless one is already armed at or before it. */
  private async armAlarm(at: number) {
    const cur = await this.ctx.storage.getAlarm();
    if (cur === null || cur > at) await this.ctx.storage.setAlarm(at);
  }

  private storedBytes(): number {
    return this.snapBytes + this.rowBytes + this.bufferBytes;
  }

  /**
   * Answers sync step 1 from storage: update rows and the buffer as updates,
   * then the snapshot as sync step 2 (so `synced` fires after all of it).
   * Never loads the doc.
   */
  private sendState(ws: WebSocket) {
    const frame = (sub: number, data: Uint8Array) => {
      const e = encoding.createEncoder();
      encoding.writeVarUint(e, MSG_SYNC);
      encoding.writeVarUint(e, sub);
      encoding.writeVarUint8Array(e, data);
      return encoding.toUint8Array(e);
    };
    for (const r of this.sql
      .exec<{ data: ArrayBuffer }>("SELECT data FROM updates ORDER BY seq")
      .toArray())
      ws.send(frame(SYNC_UPDATE, new Uint8Array(r.data)));
    for (const u of this.buffer) ws.send(frame(SYNC_UPDATE, u));
    const snap = this.sql
      .exec<{ state: ArrayBuffer }>("SELECT state FROM snapshot WHERE id = 1")
      .toArray()[0];
    ws.send(
      frame(
        SYNC_STEP2,
        snap ? new Uint8Array(snap.state) : new Uint8Array([0, 0]),
      ),
    );
  }

  private updateSocketRate = new WeakMap<
    WebSocket,
    { at: number; n: number }
  >();
  private updateActorRate = new Map<string, { at: number; n: number }>();

  private takeUpdateRate(ws: WebSocket, actor: string): boolean {
    const at = Math.floor(this.now() / 1000);
    for (const [key, value] of this.updateActorRate) {
      if (value.at !== at) this.updateActorRate.delete(key);
    }
    const socket = this.updateSocketRate.get(ws);
    const socketRate = socket?.at === at ? socket : { at, n: 0 };
    const actorRate = this.updateActorRate.get(actor) ?? { at, n: 0 };
    this.updateSocketRate.set(ws, socketRate);
    this.updateActorRate.set(actor, actorRate);
    return ++socketRate.n <= 4 && ++actorRate.n <= 4;
  }

  private awRate = new WeakMap<WebSocket, { sec: number; n: number }>();

  /** True when another socket announced awareness client `id`. */
  private ownedElsewhere(ws: WebSocket, id: number): boolean {
    for (const other of this.ctx.getWebSockets()) {
      if (other === ws) continue;
      const o = other.deserializeAttachment() as Attachment | null;
      if (o?.aw.some(([c]) => c === id)) return true;
    }
    return false;
  }

  /**
   * Awareness never closes the socket: y-websocket clients re-send remote and
   * timed-out states, so a legitimate frame can carry many entries and other
   * peers' client ids. Offending entries are dropped, the rest relayed.
   */
  private onAwareness(ws: WebSocket, att: Attachment, msg: Uint8Array) {
    if (att.silentPresence) return;
    if (!att.write || msg.byteLength > MAX_AWARENESS_BYTES) return;
    // Charge every inbound frame before any parsing or ownership scan.
    const sec = Math.floor(this.now() / 1000);
    const rate = this.awRate.get(ws);
    if (rate && rate.sec === sec) {
      if (++rate.n > this.maxAwarenessPerSec()) return;
    } else this.awRate.set(ws, { sec, n: 1 });
    const entries: { id: number; clock: number; state: string }[] = [];
    try {
      const outer = decoding.createDecoder(msg);
      decoding.readVarUint(outer);
      const dec = decoding.createDecoder(decoding.readVarUint8Array(outer));
      if (decoding.hasContent(outer)) return; // trailing bytes
      const n = decoding.readVarUint(dec);
      if (n > MAX_AWARENESS_BYTES) return;
      const seen = new Set<number>();
      for (let i = 0; i < n; i++) {
        const id = decoding.readVarUint(dec);
        const clock = decoding.readVarUint(dec);
        const state = decoding.readVarString(dec);
        if (seen.has(id)) continue; // one entry per id per frame (the first)
        seen.add(id);
        entries.push({ id, clock, state });
      }
      if (decoding.hasContent(dec)) return;
    } catch {
      return; // undecodable awareness: drop it, keep the socket
    }
    // A socket may only set or remove client ids it introduced itself; its
    // state must be a JSON object or null.
    let tracked = att.aw.length;
    const keep = entries.filter((e) => {
      // This namespace is room-owned, even before a particular agent edits.
      if (e.id >= 0x70000000 && e.id <= 0x7fffffff) return false;
      if (e.state !== "null") {
        try {
          const v: unknown = JSON.parse(e.state);
          if (typeof v !== "object" || v === null || Array.isArray(v))
            return false;
          if ("user" in v) {
            const color =
              typeof v.user === "object" && v.user && "color" in v.user
                ? v.user.color
                : null;
            v.user = {
              name: att.name ?? "Someone",
              kind: "user",
              cid: e.id,
              color:
                typeof color === "string" && /^#[a-f0-9]{6}$/i.test(color)
                  ? color
                  : "#6b7280",
            };
            e.state = JSON.stringify(v);
          }
        } catch {
          return false;
        }
      }
      const own = att.aw.some(([c]) => c === e.id);
      if (own) return true;
      if (e.state === "null") return false; // nothing of ours to remove
      // A new id counts against the cap now, so the 9th in one frame is
      // neither tracked nor relayed.
      if (tracked >= MAX_AWARENESS_IDS || this.ownedElsewhere(ws, e.id))
        return false;
      tracked++;
      return true;
    });
    if (keep.length === 0) return;
    let changed = false;
    for (const e of keep) {
      const at = att.aw.findIndex(([c]) => c === e.id);
      if (e.state === "null") {
        if (at >= 0) {
          att.aw.splice(at, 1);
          changed = true;
        }
      } else if (at >= 0) {
        if ((att.aw[at] as [number, number])[1] !== e.clock) {
          att.aw[at] = [e.id, e.clock];
          changed = true;
        }
      } else {
        att.aw.push([e.id, e.clock]);
        changed = true;
      }
    }
    if (changed) ws.serializeAttachment(att);
    this.broadcastAwareness(
      keep,
      ws,
      att.actor.startsWith("agent:") ? contributorOf(att) : undefined,
    );
  }

  /** Awareness identity is projected at the wire, never left to client masking. */
  private broadcastAwareness(
    entries: { id: number; clock: number; state: string }[],
    except: WebSocket | null,
    agent?: Contributor,
  ) {
    const full = awarenessFrame(entries);
    // Serialize each visibility class once, as ArtifactRuntime does. A busy
    // room must not parse/stringify the same payload for every viewer.
    let masked: Uint8Array | undefined;
    const publicFrame = () =>
      (masked ??= awarenessFrame(
        entries.map((entry) => {
          if (entry.state === "null") return entry;
          const state = JSON.parse(entry.state);
          if (agent)
            return {
              ...entry,
              state: JSON.stringify({
                cursor: state.cursor,
                user: {
                  kind: "agent",
                  cid: entry.id,
                  color: state.user.color,
                  name: agent.agentPublicName ?? "Agent",
                },
              }),
            };
          // No arbitrary user/name/face fields reach anonymous, guest or capped
          // sockets. Human selections still have a generic caret.
          return {
            ...entry,
            state: JSON.stringify({
              ...(state.cursor ? { cursor: state.cursor } : {}),
              user: {
                name: "Someone",
                color: "#6b7280",
                kind: "user",
                cid: entry.id,
              },
            }),
          };
        }),
      ));
    for (const ws of this.ctx.getWebSockets()) {
      if (ws === except) continue;
      try {
        const viewer = ws.deserializeAttachment() as Attachment | null;
        if (agent && !viewer?.named) continue;
        const own = !!agent?.userId && viewer?.viewerId === agent.userId;
        ws.send((agent ? own : viewer?.named) ? full : publicFrame());
      } catch {
        // closed socket
      }
    }
  }

  private persistAgentCursors() {
    if (this.agentCursors.size === 0)
      this.sql.exec("DELETE FROM meta WHERE k = 'agent_cursors'");
    else
      this.sql.exec(
        "INSERT OR REPLACE INTO meta (k, v) VALUES ('agent_cursors', ?)",
        JSON.stringify([...this.agentCursors]),
      );
  }

  private broadcast(msg: Uint8Array | string, except: WebSocket | null) {
    for (const ws of this.ctx.getWebSockets()) {
      if (ws === except) continue;
      try {
        ws.send(msg);
      } catch {
        // closed socket; webSocketClose cleans up
      }
    }
  }

  override async webSocketClose(ws: WebSocket) {
    if (!ws.deserializeAttachment()) return;
    this.dropAwareness(ws);
    await this.lastEditorLeft(ws);
  }

  override async webSocketError(ws: WebSocket) {
    if (!ws.deserializeAttachment()) return;
    this.dropAwareness(ws);
    await this.lastEditorLeft(ws);
  }

  /** Tells everyone the closed socket's cursors are gone (state "null"). */
  private dropAwareness(ws: WebSocket) {
    let att: Attachment | null = null;
    try {
      att = ws.deserializeAttachment() as Attachment | null;
    } catch {
      return;
    }
    if (!att || att.aw.length === 0) return;
    const inner = encoding.createEncoder();
    encoding.writeVarUint(inner, att.aw.length);
    for (const [id, clock] of att.aw) {
      encoding.writeVarUint(inner, id);
      encoding.writeVarUint(inner, clock + 1);
      encoding.writeVarString(inner, "null");
    }
    const enc = encoding.createEncoder();
    encoding.writeVarUint(enc, MSG_AWARENESS);
    encoding.writeVarUint8Array(enc, encoding.toUint8Array(inner));
    att.aw = [];
    try {
      ws.serializeAttachment(att);
    } catch {
      // closed
    }
    this.broadcast(encoding.toUint8Array(enc), ws);
  }

  // ------------------------------------------------------------ storage

  override async alarm() {
    // Sockets at their TTL close 4401 (the client reconnects, and the cookie
    // re-authorizes); the alarm re-arms for the oldest remaining one.
    const nextTtl = this.expireSockets();
    const nextAgent = this.expireAgentCursors();
    try {
      this.flush();
      // A refusal at the cap asked for a squeeze (in memory: if lost, the
      // row and byte thresholds still bound the tail).
      if (this.squeeze) {
        this.squeeze = false;
        if (this.rowCount > 0) this.compactPending = true;
      }
      if (this.compactPending) {
        if (this.rowCount > 0) this.compact();
        else this.compactPending = false;
      }
    } catch (e) {
      // A write or compaction failed: the batch and the owed compaction are
      // kept; retry on the next alarm.
      logError("doc_room_alarm_failed", e);
      await this.armAlarm(this.now() + this.flushMs());
      return;
    } finally {
      const next =
        nextTtl !== null && nextAgent !== null
          ? Math.min(nextTtl, nextAgent)
          : (nextTtl ?? nextAgent);
      if (next !== null) await this.armAlarm(next);
    }
    this.persistVs();
    await this.autosaveTick();
  }

  /** Clears expired transient agent edit cursors; returns earliest remaining clearAt. */
  private expireAgentCursors(): number | null {
    const now = this.now();
    const expired: { id: number; clock: number; state: string }[] = [];
    let next: number | null = null;
    for (const [id, entry] of this.agentCursors) {
      if (entry.clearAt <= now) {
        expired.push({ id, clock: entry.clock, state: "null" });
        this.agentCursors.delete(id);
      } else if (next === null || entry.clearAt < next) {
        next = entry.clearAt;
      }
    }
    if (expired.length > 0) {
      this.persistAgentCursors();
      this.broadcastAwareness(expired, null, { kind: "agent", key: "server" });
    }
    return next;
  }

  /**
   * Closes sockets within SOCKET_TTL_SLACK_MS of their TTL (4401 auth_expired);
   * returns when the oldest remaining one expires, or null with none left.
   */
  private expireSockets(): number | null {
    const now = this.now();
    let next: number | null = null;
    for (const ws of this.ctx.getWebSockets()) {
      let t = 0;
      try {
        t = (ws.deserializeAttachment() as Attachment | null)?.t ?? 0;
      } catch {
        // closed
      }
      if (now - t >= SOCKET_TTL_MS - SOCKET_TTL_SLACK_MS) {
        try {
          ws.close(4401, "auth_expired");
        } catch {
          // already closed
        }
      } else
        next =
          next === null ? t + SOCKET_TTL_MS : Math.min(next, t + SOCKET_TTL_MS);
    }
    return next;
  }

  /** Writes the buffer as ONE merged row; compacts past the thresholds. */
  flush() {
    if (!this.writeBuffer()) return;
    if (this.rowCount > COMPACT_ROWS || this.rowBytes > COMPACT_ROW_BYTES)
      this.compactPending = true;
    if (this.compactPending) this.compact();
  }

  private writeBuffer(): boolean {
    if (this.buffer.length === 0) return false;
    // The batch stays in memory until the transaction commits: a failed
    // write keeps it (and the alarm retries), never loses it.
    const pending = this.buffer;
    let merged: Uint8Array;
    try {
      merged =
        pending.length === 1
          ? (pending[0] as Uint8Array)
          : Y.mergeUpdates(pending);
    } catch (e) {
      // Never wedge the room: keep the updates that decode, drop the rest.
      logError("doc_room_flush_bad_update", e);
      const ok = pending.filter((u) => {
        try {
          Y.decodeUpdate(u);
          return true;
        } catch {
          return false;
        }
      });
      if (ok.length === 0) {
        this.buffer = [];
        this.bufferBytes = 0;
        return false;
      }
      merged = Y.mergeUpdates(ok);
    }
    this.ctx.storage.transactionSync(() => {
      this.sql.exec(
        "INSERT INTO updates (data, at) VALUES (?, ?)",
        merged,
        this.now(),
      );
      this.putSv();
    });
    // Committed: drop exactly what was written (updates may not arrive
    // mid-call, but be exact anyway).
    this.buffer = this.buffer.slice(pending.length);
    this.bufferBytes = this.buffer.reduce((n, u) => n + u.byteLength, 0);
    this.rowCount++;
    this.rowBytes += merged.byteLength;
    return true;
  }

  private putSv() {
    this.sql.exec(
      "INSERT OR REPLACE INTO meta (k, v) VALUES ('sv', ?)",
      Y.encodeStateVector(this.sv),
    );
    if (this.ds !== null) {
      this.sql.exec(
        "INSERT OR REPLACE INTO meta (k, v) VALUES ('ds', ?)",
        encodeDeleteRanges(this.ds),
      );
    }
  }

  /**
   * Loads the doc (applyUpdate, never mergeUpdates), writes one snapshot and
   * drops the update rows. Returns the snapshot size. Also the hook for
   * version saves.
   */
  compact(): number {
    this.writeBuffer();
    if (this.rowCount === 0 && this.snapBytes > 0) return this.snapBytes;
    const doc = new Y.Doc({ gc: true });
    this.docLoads++;
    try {
      const snap = this.sql
        .exec<{ state: ArrayBuffer }>("SELECT state FROM snapshot WHERE id = 1")
        .toArray()[0];
      const rows = this.sql
        .exec<{ data: ArrayBuffer }>("SELECT data FROM updates ORDER BY seq")
        .toArray();
      let legacyPairs: [string, string][] | null = null;
      doc.transact(() => {
        if (snap) Y.applyUpdate(doc, new Uint8Array(snap.state));
        for (const r of rows) {
          try {
            Y.applyUpdate(doc, new Uint8Array(r.data));
          } catch (e) {
            // A row that fails to decode must not wedge compaction.
            logError("doc_room_compact_bad_row", e);
          }
        }
        if (!this.isSuggestionAuthorsSeeded()) {
          legacyPairs = extractDocSuggestionAuthors(doc);
        }
      });
      const state = Y.encodeStateAsUpdate(doc);
      const sv = Y.encodeStateVector(doc);
      this.sv = Y.decodeStateVector(sv);
      this.ds = extractDocDeleteRanges(doc);
      let seededMap: Map<string, string> | null = null;
      this.ctx.storage.transactionSync(() => {
        if (legacyPairs !== null) {
          seededMap = this.writeSeededSuggestionAuthors(legacyPairs);
        }
        this.sql.exec(
          "INSERT OR REPLACE INTO snapshot (id, state, sv, bytes) VALUES (1, ?, ?, ?)",
          state,
          sv,
          state.byteLength,
        );
        this.sql.exec("DELETE FROM updates");
        this.putSv();
      });
      if (seededMap !== null) {
        this.suggestionAuthorMap = seededMap;
      }
      this.snapBytes = state.byteLength;
      this.compactPending = false;
      this.rowCount = 0;
      this.rowBytes = 0;
      return state.byteLength;
    } catch (e) {
      logError("doc_room_compact_failed", e);
      throw e;
    } finally {
      doc.destroy();
    }
  }

  // ------------------------------------------------------------ versions

  private artifactId(): string {
    const id = objectName(this.ctx, this.env);
    if (!id) throw new Error("DocRoom needs a named id");
    return id;
  }

  /** Records an edit by `c` (in memory; the flush persists it). */
  private touch(c: Contributor) {
    const t = this.now();
    const v = this.vs;
    // A new dirty state or a new contributor is persisted at once: an evicted
    // instance must not forget who edited (timestamps follow with the flush).
    const fresh = !v.dirty || !v.who.has(whoKey(c));
    if (!v.dirty) {
      v.dirty = true;
      v.firstAt = t;
    }
    v.lastAt = t;
    v.seq++;
    v.last = c;
    v.who.set(whoKey(c), { c, seq: v.seq });
    v.changed = true;
    if (fresh) this.persistVs();
  }

  /**
   * An edit that did not come over a socket (edit_doc): counts `by` as a
   * contributor and schedules the automatic save.
   */
  noteEdit(by: Contributor) {
    this.touch(parseContributor(by));
    void this.armAlarm(this.now() + this.flushMs());
  }

  private persistVs() {
    if (!this.vs.changed) return;
    const v = this.vs;
    const o: PersistedVs = {
      dirty: v.dirty,
      firstAt: v.firstAt,
      lastAt: v.lastAt,
      seq: v.seq,
      last: v.last,
      who: [...v.who.values()],
    };
    this.sql.exec(
      "INSERT OR REPLACE INTO meta (k, v) VALUES ('vs', ?)",
      JSON.stringify(o),
    );
    v.changed = false;
  }

  /** When the next automatic save is due; null when nothing is unsaved. */
  private saveDue(): number | null {
    const v = this.vs;
    if (!v.dirty) return null;
    return Math.max(
      v.retryAt,
      Math.min(v.lastAt + AUTOSAVE_IDLE_MS, v.firstAt + AUTOSAVE_MAX_MS),
    );
  }

  private async autosaveTick() {
    const due = this.saveDue();
    if (due === null) return;
    if (this.now() < due) {
      await this.armAlarm(due);
      return;
    }
    try {
      await this.save({ name: null, by: null, frame: "saved" });
    } catch {
      // save() backed off and logged; the retry is armed.
      await this.armAlarm(this.vs.retryAt);
    }
  }

  /**
   * Validates that a Commenter ("suggest" role) Yjs update ONLY modifies the
   * caller's own `suggestionInsert`/`suggestionDelete` marks in the `default`
   * fragment and never alters committed prose, structure, other marks, or
   * smuggles pending Yjs structs / pending deletions.
   */
  private validateSuggestUpdate(
    att: Attachment,
    update: Uint8Array,
    decoded: ReturnType<typeof Y.decodeUpdate>,
  ):
    | { ok: true; suggestionAuthors: [string, string][] }
    | { ok: false; reason: string } {
    let expectedAuthorId: string;
    let expectedAuthorKind: "user" | "agent";
    if (att.actor.startsWith("u:")) {
      expectedAuthorId = att.actor.slice(2);
      expectedAuthorKind = "user";
    } else if (att.actor.startsWith("agent:")) {
      expectedAuthorId = att.actor;
      expectedAuthorKind = "agent";
    } else {
      return { ok: false, reason: "anonymous_cannot_suggest" };
    }
    // Inspect decoded structs before applying: Commenters may only emit
    // integrated text/format items (or a Y.XmlText child inside an existing
    // non-code textblock when typing into an empty paragraph), never Skip
    // holes, map/attribute entries, block/shared types, embeds, or unknown
    // format attributes.
    const xmlTextStructs: Y.Item[] = [];
    const smartChipStructs: Y.Item[] = [];
    const docImageStructs: Y.Item[] = [];
    const smartChipAttrKeys = new Set(
      Object.keys(docSchema.nodes[SMART_CHIP_NODE]?.spec.attrs ?? {}),
    );
    const docImageAttrKeys = new Set(
      Object.keys(docSchema.nodes[DOC_IMAGE_NODE]?.spec.attrs ?? {}),
    );
    const candidateSuggestionIds: string[] = [];
    for (const st of decoded.structs) {
      if (st instanceof Y.GC) continue;
      if (!(st instanceof Y.Item)) {
        return { ok: false, reason: "disallowed_struct_kind" };
      }
      if (st.parentSub !== null) {
        // Map entries are only permitted as known attributes on a smartChip or
        // docImage element (verified against the integrated parent below).
        if (
          !(
            smartChipAttrKeys.has(st.parentSub) ||
            docImageAttrKeys.has(st.parentSub)
          ) ||
          !(
            st.content instanceof Y.ContentAny ||
            st.content instanceof Y.ContentJSON ||
            st.content instanceof Y.ContentDeleted
          )
        ) {
          return { ok: false, reason: "disallowed_parent_sub" };
        }
        if (st.parentSub === "suggestionId") {
          const val = readSingleMapValue(st.content);
          if (isAllowedSuggestionId(val)) {
            candidateSuggestionIds.push(val);
          }
        }
        continue;
      }
      if (
        st.content instanceof Y.ContentType &&
        st.content.type instanceof Y.XmlText
      ) {
        xmlTextStructs.push(st);
      } else if (
        st.content instanceof Y.ContentType &&
        st.content.type instanceof Y.XmlElement &&
        st.content.type.nodeName === SMART_CHIP_NODE
      ) {
        smartChipStructs.push(st);
      } else if (
        st.content instanceof Y.ContentType &&
        st.content.type instanceof Y.XmlElement &&
        st.content.type.nodeName === DOC_IMAGE_NODE
      ) {
        docImageStructs.push(st);
      } else if (
        st.origin !== null &&
        (st.content instanceof Y.ContentAny ||
          st.content instanceof Y.ContentJSON)
      ) {
        // Overwriting an existing smartChip attribute (e.g. re-suggesting delete
        // after a prior rejection) omits parent/parentSub in raw decoded structs;
        // post-integration verification below enforces it belongs to a live smartChip.
      } else if (
        !(
          st.content instanceof Y.ContentString ||
          st.content instanceof Y.ContentFormat ||
          st.content instanceof Y.ContentDeleted
        )
      ) {
        return { ok: false, reason: "disallowed_content_kind" };
      }
      if (st.content instanceof Y.ContentFormat) {
        if (!(st.content.key in docSchema.marks)) {
          return { ok: false, reason: "disallowed_format_key" };
        }
        if (
          (st.content.key === SUGGESTION_INSERT_MARK ||
            st.content.key === SUGGESTION_DELETE_MARK) &&
          st.content.value &&
          typeof st.content.value === "object"
        ) {
          const sid = (st.content.value as Record<string, unknown>)
            .suggestionId;
          if (isAllowedSuggestionId(sid)) {
            candidateSuggestionIds.push(sid);
          }
        }
      }
    }
    // Fast-path ownership check in already-seeded rooms: reject known
    // suggestionId conflicts via map lookup before replaying the full Y.Doc.
    const alreadySeeded = this.isSuggestionAuthorsSeeded();
    let knownAuthors: Map<string, string> | null = null;
    if (alreadySeeded) {
      knownAuthors = this.suggestionAuthors();
      for (const sid of candidateSuggestionIds) {
        const owner = knownAuthors.get(sid);
        if (owner !== undefined && owner !== expectedAuthorId) {
          return { ok: false, reason: "suggestion_id_already_owned" };
        }
      }
    }
    let doc: Y.Doc;
    try {
      doc = this.loadDoc();
    } catch {
      return { ok: false, reason: "unreadable_update" };
    }
    try {
      if (!knownAuthors) {
        knownAuthors = this.suggestionAuthors({ seedLegacy: true });
        for (const sid of candidateSuggestionIds) {
          const owner = knownAuthors.get(sid);
          if (owner !== undefined && owner !== expectedAuthorId) {
            return { ok: false, reason: "suggestion_id_already_owned" };
          }
        }
      }
      // Fail closed if the room's own store already holds unresolved state.
      if (doc.store.pendingStructs !== null || doc.store.pendingDs !== null) {
        return { ok: false, reason: "pending_state_forbidden" };
      }
      const fragment = docFragment(doc);
      const beforeKeys = new Set(doc.share.keys());
      const beforePM = yXmlFragmentToDoc(fragment);
      let touchedOtherRoot = false;
      const onAfter = (tr: Y.Transaction) => {
        for (const parent of tr.changedParentTypes.keys()) {
          // Walk up to top-level shared type, rejecting deleted ancestors too.
          let top = parent;
          while (top._item && top._item.parent instanceof Y.AbstractType) {
            if (top._item.deleted) touchedOtherRoot = true;
            top = top._item.parent;
          }
          if (top._item?.deleted) touchedOtherRoot = true;
          if ((top as unknown) !== (fragment as unknown))
            touchedOtherRoot = true;
        }
      };
      doc.on("afterTransaction", onAfter);
      try {
        Y.applyUpdate(doc, update);
      } finally {
        doc.off("afterTransaction", onAfter);
      }
      // Reject any update that leaves unresolved pendingStructs or pendingDs
      // (e.g. future-clock structs or deletions that would activate later when
      // an Editor writes).
      if (doc.store.pendingStructs !== null || doc.store.pendingDs !== null) {
        return { ok: false, reason: "pending_state_forbidden" };
      }
      const afterSV = Y.decodeStateVector(Y.encodeStateVector(doc));
      for (const st of decoded.structs) {
        const maxClock = afterSV.get(st.id.client) ?? 0;
        if (st.id.clock + st.length > maxClock) {
          return { ok: false, reason: "unintegrated_struct" };
        }
      }
      for (const [client, items] of decoded.ds.clients) {
        const maxClock = afterSV.get(client) ?? 0;
        for (const item of items) {
          if (item.clock + item.len > maxClock) {
            return { ok: false, reason: "pending_delete_forbidden" };
          }
        }
      }
      if (touchedOtherRoot) {
        return { ok: false, reason: "other_root_modified" };
      }
      for (const k of doc.share.keys()) {
        if (!beforeKeys.has(k) && k !== "default") {
          return { ok: false, reason: "new_root_created" };
        }
      }
      // Reject any integrated Y.Item that has a non-null parentSub unless it is
      // a valid attribute entry on a non-deleted `smartChip` Y.XmlElement.
      for (const st of decoded.structs) {
        if (!(st instanceof Y.Item)) continue;
        const structs = doc.store.clients.get(st.id.client);
        if (!structs || structs.length === 0) continue;
        const stEnd = st.id.clock + st.length;
        for (
          let i = findStructIndexByClock(structs, st.id.clock);
          i < structs.length;
          i++
        ) {
          const s = structs[i] as Y.Item | Y.GC;
          if (s.id.clock >= stEnd) break;
          if (
            s instanceof Y.Item &&
            (s.parentSub !== null ||
              s.content instanceof Y.ContentAny ||
              s.content instanceof Y.ContentJSON)
          ) {
            const isChipAttr =
              s.parentSub !== null &&
              s.parent instanceof Y.XmlElement &&
              s.parent.nodeName === SMART_CHIP_NODE &&
              !s.parent._item?.deleted &&
              smartChipAttrKeys.has(s.parentSub);
            const isImageAttr =
              s.parentSub !== null &&
              s.parent instanceof Y.XmlElement &&
              s.parent.nodeName === DOC_IMAGE_NODE &&
              !s.parent._item?.deleted &&
              docImageAttrKeys.has(s.parentSub);
            if (!isChipAttr && !isImageAttr) {
              return { ok: false, reason: "disallowed_parent_sub" };
            }
          }
        }
      }
      // Every newly created `smartChip` Y.XmlElement must be a direct, non-map
      // child of an existing non-code textblock that permits `smartChip`.
      const chipType = docSchema.nodes[SMART_CHIP_NODE];
      for (const st of smartChipStructs) {
        const structs = doc.store.clients.get(st.id.client);
        const idx = structs ? findStructIndexByClock(structs, st.id.clock) : -1;
        const candidate =
          structs && idx >= 0 && idx < structs.length
            ? structs[idx]
            : undefined;
        const found =
          candidate instanceof Y.Item &&
          candidate.id.clock <= st.id.clock &&
          st.id.clock < candidate.id.clock + candidate.length
            ? candidate
            : undefined;
        const parentType =
          found?.parent instanceof Y.XmlElement
            ? docSchema.nodes[found.parent.nodeName]
            : undefined;
        if (
          !found ||
          found.parentSub !== null ||
          !(found.content instanceof Y.ContentType) ||
          !(found.content.type instanceof Y.XmlElement) ||
          found.content.type.nodeName !== SMART_CHIP_NODE ||
          !(found.parent instanceof Y.XmlElement) ||
          found.parent._item?.deleted ||
          !parentType?.isTextblock ||
          parentType.spec.code ||
          !chipType ||
          !parentType.contentMatch.matchType(chipType)
        ) {
          return { ok: false, reason: "disallowed_smart_chip_parent" };
        }
      }
      // Every newly created `docImage` Y.XmlElement must be a direct, non-map
      // child of the doc or of a block that permits it (never inside a
      // textblock); its attributes are checked above and its shape by
      // validateCommenterDocChange (only a tracked suggestion passes).
      const imageType = docSchema.nodes[DOC_IMAGE_NODE];
      for (const st of docImageStructs) {
        const structs = doc.store.clients.get(st.id.client);
        const idx = structs ? findStructIndexByClock(structs, st.id.clock) : -1;
        const candidate =
          structs && idx >= 0 && idx < structs.length
            ? structs[idx]
            : undefined;
        const found =
          candidate instanceof Y.Item &&
          candidate.id.clock <= st.id.clock &&
          st.id.clock < candidate.id.clock + candidate.length
            ? candidate
            : undefined;
        const parent = found?.parent;
        const parentOk =
          parent === fragment ||
          (parent instanceof Y.XmlElement &&
            !parent._item?.deleted &&
            Boolean(
              imageType &&
                docSchema.nodes[parent.nodeName]?.contentMatch.matchType(
                  imageType,
                ),
            ) &&
            !docSchema.nodes[parent.nodeName]?.isTextblock);
        if (
          !found ||
          found.parentSub !== null ||
          !(found.content instanceof Y.ContentType) ||
          !(found.content.type instanceof Y.XmlElement) ||
          found.content.type.nodeName !== DOC_IMAGE_NODE ||
          found.content.type.length > 0 ||
          !parentOk
        ) {
          return { ok: false, reason: "disallowed_doc_image_parent" };
        }
      }
      // Every newly created Y.XmlText must be a direct, non-map child of an
      // existing non-code textblock element (e.g. empty paragraph or heading).
      for (const st of xmlTextStructs) {
        const structs = doc.store.clients.get(st.id.client);
        const idx = structs ? findStructIndexByClock(structs, st.id.clock) : -1;
        const candidate =
          structs && idx >= 0 && idx < structs.length
            ? structs[idx]
            : undefined;
        const found =
          candidate instanceof Y.Item &&
          candidate.id.clock <= st.id.clock &&
          st.id.clock < candidate.id.clock + candidate.length
            ? candidate
            : undefined;
        if (
          !found ||
          found.parentSub !== null ||
          !(found.content instanceof Y.ContentType) ||
          !(found.content.type instanceof Y.XmlText) ||
          !(found.parent instanceof Y.XmlElement) ||
          found.parent._item?.deleted ||
          !docSchema.nodes[found.parent.nodeName]?.isTextblock ||
          docSchema.nodes[found.parent.nodeName]?.spec.code ||
          found.content.type._map.size > 0
        ) {
          return { ok: false, reason: "disallowed_xml_text_parent" };
        }
      }
      const afterPM = yXmlFragmentToDoc(fragment);
      const docCheck = validateCommenterDocChange(
        beforePM,
        afterPM,
        expectedAuthorId,
        expectedAuthorKind,
      );
      if (!docCheck.ok) return docCheck;
      const suggestionAuthors: [string, string][] = [];
      for (const s of extractSuggestions(afterPM)) {
        if (s.authorId !== expectedAuthorId) continue;
        const owner = knownAuthors.get(s.suggestionId);
        if (owner !== undefined && owner !== expectedAuthorId) {
          return { ok: false, reason: "suggestion_id_already_owned" };
        }
        suggestionAuthors.push([s.suggestionId, s.authorId]);
      }
      return { ok: true, suggestionAuthors };
    } catch {
      return { ok: false, reason: "unreadable_update" };
    } finally {
      doc.destroy();
    }
  }

  /**
   * A Commenter's update that names an image the doc did not already hold
   * (#4400 S3): `docs.images` must be on and the imageId must be an image
   * uploaded to THIS doc. Replays the update only when it touches an image.
   */
  private async suggestImagesOk(
    update: Uint8Array,
    flagUser: FlagUser,
  ): Promise<{ ok: true } | { ok: false; reason: string }> {
    let decoded: ReturnType<typeof Y.decodeUpdate>;
    try {
      decoded = Y.decodeUpdate(update);
    } catch {
      return { ok: true }; // acceptUpdate refuses it as a bad frame
    }
    const touches = decoded.structs.some(
      (st) =>
        st instanceof Y.Item &&
        ((st.content instanceof Y.ContentType &&
          st.content.type instanceof Y.XmlElement &&
          st.content.type.nodeName === DOC_IMAGE_NODE) ||
          st.parentSub === "imageId" ||
          (st.parentSub === null &&
            st.origin !== null &&
            (st.content instanceof Y.ContentAny ||
              st.content instanceof Y.ContentJSON))),
    );
    if (!touches) return { ok: true };
    let fresh: string[];
    try {
      const doc = this.loadDoc();
      try {
        const before = docImageIds(yXmlFragmentToDoc(docFragment(doc)));
        Y.applyUpdate(doc, update);
        fresh = [...docImageIds(yXmlFragmentToDoc(docFragment(doc)))].filter(
          (id) => !before.has(id),
        );
      } finally {
        doc.destroy();
      }
    } catch {
      return { ok: false, reason: "unreadable_image_update" };
    }
    if (fresh.length === 0) return { ok: true };
    const flags = await runtimeFlags(this.env, flagUser, this.ctx, {
      allowStale: false,
    });
    if (!flags[DOCS_IMAGES_FLAG]) {
      return { ok: false, reason: "images_flag_disabled" };
    }
    for (const imageId of fresh) {
      if (!(await docImageExists(this.env, this.artifactId(), imageId))) {
        return { ok: false, reason: "unknown_image_id" };
      }
    }
    return { ok: true };
  }

  /** The last editor socket closed with unsaved edits: save now. */
  private async lastEditorLeft(ws: WebSocket) {
    if (!this.vs.dirty) return;
    const others = [
      ...this.ctx.getWebSockets("role:edit"),
      ...this.ctx.getWebSockets("role:suggest"),
    ].some((s) => s !== ws && s.readyState === WebSocket.OPEN);
    if (others) return;
    try {
      await this.save({ name: null, by: null, frame: "saved" });
    } catch {
      await this.armAlarm(this.vs.retryAt);
    }
  }

  /** Runs `fn` after every earlier save or restore (one at a time). */
  private serial<T>(fn: () => Promise<T>): Promise<T> {
    const p = this.chain.then(fn);
    this.chain = p.catch(() => {});
    return p;
  }

  /** Loads the doc from snapshot + rows (the buffer is written first). */
  private loadDoc(opts?: {
    seedLegacyAuthors?: boolean;
    onBeforeGc?: (doc: Y.Doc) => void;
  }): Y.Doc {
    this.writeBuffer();
    const doc = new Y.Doc({ gc: true });
    this.docLoads++;
    try {
      const snap = this.sql
        .exec<{ state: ArrayBuffer }>("SELECT state FROM snapshot WHERE id = 1")
        .toArray()[0];
      const rows = this.sql
        .exec<{ data: ArrayBuffer }>("SELECT data FROM updates ORDER BY seq")
        .toArray();
      const shouldSeed =
        (opts?.seedLegacyAuthors ?? true) && !this.isSuggestionAuthorsSeeded();
      let legacyPairs: [string, string][] | null = null;
      doc.transact(() => {
        if (snap) Y.applyUpdate(doc, new Uint8Array(snap.state));
        for (const r of rows) {
          try {
            Y.applyUpdate(doc, new Uint8Array(r.data));
          } catch (e) {
            logError("doc_room_load_bad_row", e);
          }
        }
        opts?.onBeforeGc?.(doc);
        if (shouldSeed) {
          legacyPairs = extractDocSuggestionAuthors(doc);
        }
      });
      if (legacyPairs !== null) {
        this.seedSuggestionAuthorsFromPairs(legacyPairs);
      }
      return doc;
    } catch (e) {
      doc.destroy();
      throw e;
    }
  }

  /**
   * One version: files, then the row with its contributors (writeDocVersion),
   * then compaction and the frame. Any failure leaves every edit in the room,
   * keeps it unsaved, and backs off before the next automatic try.
   */
  private async doSave(o: {
    name: string | null;
    by: Contributor | null;
    frame: "saved" | "restored";
    restoredFrom?: number;
    /** An automatic save with nothing unsaved is skipped. */
    auto: boolean;
    /** How the version is recorded (versions.doc_save); default from the name and frame. */
    docSave?: { kind: DocSaveKind; by?: Contributor | null };
  }): Promise<{ version: number } | null> {
    const v = this.vs;
    if (o.auto && !v.dirty) return null;
    const seq0 = v.seq;
    const captured = [...v.who.values()];
    const author = o.by ?? v.last;
    let version: number;
    try {
      const doc = this.loadDoc();
      let state: Uint8Array;
      try {
        state = Y.encodeStateAsUpdate(doc);
      } finally {
        doc.destroy();
      }
      ({ version } = await writeDocVersion(this.env, {
        artifactId: this.artifactId(),
        state,
        author,
        message: o.name,
        contributors: captured.map((w) => w.c),
        docSave:
          o.docSave?.kind ??
          (o.frame === "restored" ? "restore" : o.name ? "named" : "auto"),
        ...(o.docSave?.by === undefined ? {} : { docSaveBy: o.docSave.by }),
        now: this.now(),
        ...(o.restoredFrom === undefined
          ? {}
          : { restoredFrom: o.restoredFrom }),
      }));
    } catch (e) {
      logError("doc_room_save_failed", e, {
        artifactId: this.artifactId(),
        ...unreadableDiagnosticExtra(e),
      });
      v.retryAt = this.now() + SAVE_RETRY_MS;
      throw e;
    }
    v.retryAt = 0;
    for (const w of captured)
      if (v.who.get(whoKey(w.c))?.seq === w.seq) v.who.delete(whoKey(w.c));
    if (v.seq === seq0) {
      v.dirty = false;
      v.last = null;
    } else v.firstAt = this.now();
    v.changed = true;
    this.persistVs();
    try {
      this.compact();
    } catch {
      // logged by compact; the flush alarm compacts later
    }
    const by: DocFrameActor | null = author
      ? {
          kind: author.kind,
          name: author.kind === "agent" ? (author.agentName ?? "Agent") : null,
        }
      : null;
    const frame: DocRoomTextFrame =
      o.frame === "restored"
        ? { type: "restored", from: o.restoredFrom ?? 0, version, by }
        : {
            type: "saved",
            version,
            ...(o.name ? { name: o.name } : {}),
            auto: o.name === null,
            by,
          };
    for (const ws of this.ctx.getWebSockets()) {
      try {
        const viewer = ws.deserializeAttachment() as Attachment | null;
        const own = !!author?.userId && viewer?.viewerId === author.userId;
        const visibleBy = !by
          ? null
          : !viewer?.named
            ? { kind: "person" as const, name: null }
            : {
                ...by,
                name:
                  by.kind === "agent"
                    ? own
                      ? by.name
                      : (author?.agentPublicName ?? "Agent")
                    : null,
              };
        ws.send(JSON.stringify({ ...frame, by: visibleBy }));
      } catch {
        // closing socket
      }
    }
    return { version };
  }

  /** Runs doSave after earlier saves; an automatic one is skipped if clean. */
  private save(o: {
    name: string | null;
    by: Contributor | null;
    frame: "saved" | "restored";
  }) {
    return this.serial(() => this.doSave({ ...o, auto: o.name === null }));
  }

  /**
   * "Save version": a named version of the room's current state. Without a
   * name it is "Version {n}", n being the version this save becomes.
   */
  async saveVersion(o: {
    name?: string;
    by: Contributor;
  }): Promise<{ version: number } | { rateLimited: true }> {
    const given = typeof o?.name === "string" ? o.name.trim() : null;
    if (
      given !== null &&
      (given.length === 0 || given.length > MAX_VERSION_NAME)
    )
      throw new Error("bad_version_name");
    const by = parseContributor(o.by);
    const r = await this.serial(async () => {
      if (this.overEditRate(by)) return { rateLimited: true as const };
      let name = given;
      if (name === null) {
        const row = await this.env.DB.prepare(
          "select current_version from artifacts where id = ?",
        )
          .bind(this.artifactId())
          .first<{ current_version: number }>();
        name = `Version ${(row?.current_version ?? 0) + 1}`;
      }
      return this.doSave({ name, by, frame: "saved", auto: false });
    });
    return r as { version: number } | { rateLimited: true };
  }

  /**
   * Before an agent edit: saves only if people edited since the last version,
   * so their text is in history before the agent changes it.
   */
  async saveBeforeAgentEdit(
    agent?: Contributor,
  ): Promise<{ version: number } | null> {
    const people = [...this.vs.who.values()].some((w) => w.c.kind === "person");
    if (!people) return null;
    const by = agent ? parseContributor(agent) : null;
    return this.serial(() =>
      this.doSave({
        name: null,
        by: null,
        frame: "saved",
        auto: true,
        docSave: { kind: "before_agent", by },
      }),
    );
  }

  /**
   * Restore: saves unsaved edits, applies version `version`'s content as ONE
   * Yjs transaction replacing the current content (everyone sees it live),
   * then saves "Restored v{n}". Nothing is rewound.
   */
  async restore(o: {
    version: number;
    by: Contributor;
  }): Promise<{ version: number } | { rateLimited: true }> {
    if (!Number.isSafeInteger(o?.version) || o.version < 1)
      throw new Error("bad_version");
    const by = parseContributor(o.by);
    const from = o.version;
    return this.serial(async () => {
      if (this.overEditRate(by)) return { rateLimited: true as const };
      if (this.vs.dirty)
        await this.doSave({
          name: null,
          by: null,
          frame: "saved",
          auto: true,
        });
      await this.ensureSeeded();
      const row = await this.env.DB.prepare(
        "select entry, manifest, doc_save as docSave from versions where artifact_id = ? and version = ?",
      )
        .bind(this.artifactId(), from)
        .first<{ entry: string; manifest: string; docSave: string | null }>();
      if (!row) throw new Error("version_not_found");
      const loaded = await loadVersionMarkdownForDoc(
        this.env,
        this.artifactId(),
        from,
        row,
      );
      if (!loaded) throw new Error("version_not_found");
      let node: ReturnType<typeof docFromJSON>;
      if (loaded.json !== null) {
        try {
          node = docFromJSON(loaded.json as Parameters<typeof docFromJSON>[0]);
        } catch (e) {
          logError("doc_room_restore_bad_json", e);
          node = markdownToDoc(loaded.md).doc;
        }
      } else {
        node = markdownToDoc(loaded.md).doc;
      }
      const doc = this.serverDoc();
      try {
        const before = Y.encodeStateVector(doc);
        doc.transact(() => {
          const frag = docFragment(doc);
          frag.delete(0, frag.length);
          docToYXmlFragment(node, frag);
        });
        const update = Y.encodeStateAsUpdate(doc, before);
        // Rows and the buffer overcount what a compacted doc holds: squeeze
        // once (this is a serialized call, not a socket message) and recheck,
        // so repeated restores never fill the cap (#2591).
        if (this.storedBytes() + update.byteLength > DOC_MAX_BYTES) {
          this.compact();
          if (this.storedBytes() + update.byteLength > DOC_MAX_BYTES)
            throw new Error("doc_too_large");
        }
        this.claimSuggestionAuthors(extractDocSuggestionAuthors(doc));
        this.sv = Y.decodeStateVector(Y.encodeStateVector(doc));
        this.ds = extractDocDeleteRanges(doc);
        this.buffer.push(update);
        this.bufferBytes += update.byteLength;
        const out = encoding.createEncoder();
        encoding.writeVarUint(out, MSG_SYNC);
        encoding.writeVarUint(out, SYNC_UPDATE);
        encoding.writeVarUint8Array(out, update);
        this.broadcast(encoding.toUint8Array(out), null);
      } finally {
        doc.destroy();
      }
      this.touch(by);
      const r = await this.doSave({
        name: `Restored v${from}`,
        by,
        frame: "restored",
        restoredFrom: from,
        auto: false,
      });
      return r as { version: number };
    });
  }

  private editRate = new Map<string, number>();
  private editMinute = -1;

  /**
   * The write rate edit_doc, save and restore share (viewerWritesPerMin per
   * actor per minute, #2591). Counts the call; true when it is over the limit.
   */
  private overEditRate(by: Contributor): boolean {
    const minute = Math.floor(this.now() / 60_000);
    if (minute !== this.editMinute) {
      this.editRate.clear();
      this.editMinute = minute;
    }
    const n = (this.editRate.get(by.key) ?? 0) + 1;
    this.editRate.set(by.key, n);
    return n > LIMITS.viewerWritesPerMin;
  }

  private takeQuoteSlot(actor?: string): boolean {
    const quoteCap =
      this.budgetCap < BUDGET_CAP
        ? this.budgetCap
        : Math.max(QUOTE_BUDGET_CAP, this.budgetCap);
    if (
      !this.takeTokens(`${QUOTE_BUDGET_PREFIX}${actor || "room"}`, 1, quoteCap)
    )
      return false;
    return this.quoteQueue.length < MAX_PENDING_QUOTES;
  }

  private scheduleQuoteDrain(): void {
    if (!this.quoteDraining) {
      this.quoteDraining = true;
      void this.serial(() => this.drainQuoteQueue()).catch(() => {});
    }
  }

  /**
   * Compare both positions on a single live snapshot before storing a comment.
   * Serialized through `this.serial` and coalesced so concurrent checks share
   * one `loadDoc()` + `yXmlFragmentToDoc()` allocation instead of running in
   * parallel, with a per-actor token budget and bounded pending queue.
   */
  async matchesQuote(
    from: Uint8Array,
    to: Uint8Array,
    exact: string,
    actor?: string,
  ): Promise<boolean> {
    if (!this.takeQuoteSlot(actor)) return false;
    return new Promise<boolean>((resolve, reject) => {
      this.quoteQueue.push({ kind: "match", from, to, exact, resolve, reject });
      this.scheduleQuoteDrain();
    });
  }

  /**
   * Resolve a quote-only text anchor (`{ exact, prefix, suffix }`) against a
   * single live snapshot and return canonical `Y.RelativePosition`s + context,
   * or `null` when the quote does not exist in the live Doc (#6201).
   * Shares the coalesced `quoteQueue`, per-actor budget, and pending queue cap
   * with `matchesQuote`.
   */
  async resolveQuote(
    exact: string,
    prefix: string,
    suffix: string,
    actor?: string,
  ): Promise<ResolvedDocQuote | null> {
    if (!this.takeQuoteSlot(actor)) return null;
    return new Promise<ResolvedDocQuote | null>((resolve, reject) => {
      this.quoteQueue.push({
        kind: "resolve",
        exact,
        prefix,
        suffix,
        resolve,
        reject,
      });
      this.scheduleQuoteDrain();
    });
  }

  private async drainQuoteQueue(): Promise<void> {
    let batch: QuoteCheck[] = [];
    try {
      while (this.quoteQueue.length > 0) {
        await this.ensureSeeded();
        batch = this.quoteQueue.splice(0, MAX_PENDING_QUOTES);
        if (batch.length === 0) break;
        const doc = this.loadDoc();
        try {
          const fragment = docFragment(doc);
          const pm = yXmlFragmentToDoc(fragment);
          let flattened: FlattenedDocText | undefined;
          for (const item of batch) {
            if (item.kind === "match") {
              try {
                const a = resolvePosition(
                  pm,
                  doc,
                  fragment,
                  Y.decodeRelativePosition(item.from),
                );
                const b = resolvePosition(
                  pm,
                  doc,
                  fragment,
                  Y.decodeRelativePosition(item.to),
                );
                item.resolve(
                  a !== null &&
                    b !== null &&
                    a < b &&
                    b <= pm.content.size &&
                    b - a <= ANCHOR_LIMITS.exact * 2 &&
                    pm.textBetween(a, b, "\n") === item.exact,
                );
              } catch {
                item.resolve(false);
              }
            } else {
              try {
                flattened ??= flattenDocText(pm);
                item.resolve(
                  resolveDocQuoteAnchor(
                    pm,
                    doc,
                    fragment,
                    {
                      exact: item.exact,
                      prefix: item.prefix,
                      suffix: item.suffix,
                    },
                    flattened,
                  ),
                );
              } catch {
                item.resolve(null);
              }
            }
          }
        } finally {
          doc.destroy();
        }
        batch = [];
      }
    } catch (e) {
      for (const item of batch) item.reject(e);
      for (const item of this.quoteQueue.splice(0)) item.reject(e);
    } finally {
      this.quoteDraining = false;
      if (this.quoteQueue.length > 0) {
        this.quoteDraining = true;
        void this.serial(() => this.drainQuoteQueue()).catch(() => {});
      }
    }
  }

  /**
   * edit_doc: applies agent operations to the live doc (#1100), or writes
   * tracked `suggestionInsert` / `suggestionDelete` marks when `suggest: true`
   * (#4142). People's unsaved
   * edits get a version first on direct edits, so history holds their text
   * before the agent changes it. The operations run on a copy in one Yjs
   * transaction (doc-ops), so an invalid anchor or an over-cap result applies
   * nothing; the resulting update is stored and broadcast to every socket as a
   * socket update would be.
   */
  async applyOps(o: {
    ops: unknown;
    by: Contributor;
    suggest?: boolean;
    authorName?: string;
    flagUser?: FlagUser;
  }): Promise<
    | {
        ok: true;
        version: number;
        bytes: number;
        applied: number;
        savedVersion?: number;
        changes: OpImportChange[];
        suggested?: boolean;
        suggestionIds?: string[];
        suggestions?: SuggestionItem[];
      }
    | { ok: false; error: DocOpError }
    | { ok: false; error: { code: "rate_limited"; message: string } }
    | { ok: false; error: { code: "feature_disabled"; message: string } }
  > {
    const by = parseContributor(o?.by);
    const suggestMode = o?.suggest === true;
    const flagUser: FlagUser = o.flagUser ?? {
      id: by.userId ?? by.key,
      role: "member",
      email: "",
    };
    const flags = await runtimeFlags(this.env, flagUser, this.ctx, {
      allowStale: false,
    });
    if (this.isFreePlan() && !flags["docs.enabled"]) {
      return {
        ok: false as const,
        error: {
          code: "feature_disabled" as const,
          message: "Docs editing is disabled on this instance.",
        },
      };
    }
    if (this.overEditRate(by))
      return {
        ok: false as const,
        error: {
          code: "rate_limited" as const,
          message: "Too many edits; try again in a minute.",
        },
      };
    return this.serial(async () => {
      let savedVersion: number | undefined;
      await this.ensureSeeded();
      if (!this.takeFreeWrite(suggestMode))
        return {
          ok: false as const,
          error: {
            code: "rate_limited" as const,
            message: "Daily doc write budget reached.",
          },
        };
      if (
        !suggestMode &&
        [...this.vs.who.values()].some((w) => w.c.kind === "person")
      ) {
        // Preflight only dirty human work. Never retain the probe across a save.
        const probe = this.loadDoc();
        let needsSave = false;
        try {
          if (hasPendingDocUpdates(probe))
            return {
              ok: false as const,
              error: {
                code: "doc_not_ready" as const,
                message:
                  "The doc is still syncing. Wait for its pending updates before editing.",
              },
            };
          let before: ReturnType<typeof yXmlFragmentToDoc>;
          try {
            before = yXmlFragmentToDoc(docFragment(probe));
          } catch (e) {
            if (isDocUnreadableError(e)) {
              logError("doc_room_unreadable", e, {
                artifactId: this.artifactId(),
                ...unreadableDiagnosticExtra(e),
              });
              return {
                ok: false as const,
                error: {
                  code: "doc_unreadable" as const,
                  message: e.message,
                  diagnostic: e.diagnostic,
                },
              };
            }
            throw e;
          }
          const plan = applyOpsToDoc(before, o.ops);
          if (!plan.ok) return plan;
          needsSave = !plan.doc.eq(before);
        } finally {
          probe.destroy();
        }
        if (needsSave) {
          try {
            const saved = await this.doSave({
              name: null,
              by: null,
              frame: "saved",
              auto: true,
              docSave: { kind: "before_agent", by },
            });
            savedVersion = saved?.version;
          } catch (e) {
            if (isDocUnreadableError(e)) {
              return {
                ok: false as const,
                error: {
                  code: "doc_unreadable" as const,
                  message: e.message,
                  diagnostic: e.diagnostic,
                },
              };
            }
            throw e;
          }
        }
      }
      // No yield between loading this snapshot and flushing the vector.
      const doc = this.loadDoc();
      let update: Uint8Array;
      let applied: number;
      let changes: OpImportChange[];
      let agentPresence: {
        anchor: Y.RelativePosition;
        head: Y.RelativePosition;
        fromB64: string;
        toB64: string;
      } | null = null;
      let suggestionIds: string[] | undefined;
      let suggestions: SuggestionItem[] | undefined;
      let suggestAuthorId: string | undefined;
      try {
        if (hasPendingDocUpdates(doc))
          return {
            ok: false as const,
            error: {
              code: "doc_not_ready" as const,
              message:
                "The doc is still syncing. Wait for its pending updates before editing.",
            },
          };
        doc.clientID = this.serverClientId();
        // State-vector encoding includes historical deletes. Capture only
        // updates emitted by this operation's actual transaction instead.
        const freshUpdates: Uint8Array[] = [];
        const capture = (delta: Uint8Array) => freshUpdates.push(delta);
        doc.on("update", capture);

        let suggestOpts:
          | {
              authorId: string;
              authorName: string;
              authorKind: "user" | "agent";
              createdAt: string;
              newSuggestionId: () => string;
            }
          | undefined;
        if (suggestMode) {
          const knownAuthors = this.suggestionAuthors({ seedLegacy: true });
          const generatedIds = new Set<string>();
          const authorKind = by.kind === "agent" ? "agent" : "user";
          const authorId =
            by.kind === "agent"
              ? sanitizeSuggestionAuthorId(
                  by.key,
                  sanitizeSuggestionAuthorId(
                    `agent:${by.userId ?? "unknown"}`,
                    "agent:unknown",
                  ),
                )
              : sanitizeSuggestionAuthorId(by.userId ?? by.key, "user:unknown");
          const authorName =
            by.kind === "agent"
              ? sanitizeSuggestionAuthorName(by.agentPublicName, "Agent")
              : sanitizeSuggestionAuthorName(
                  o.authorName ?? by.userId,
                  "Someone",
                );
          suggestAuthorId = authorId;
          suggestOpts = {
            authorId,
            authorName,
            authorKind,
            createdAt: new Date(this.now()).toISOString(),
            newSuggestionId: () => {
              let sid = newId();
              while (knownAuthors.has(sid) || generatedIds.has(sid)) {
                sid = newId();
              }
              generatedIds.add(sid);
              return sid;
            },
          };
        }
        let pmDoc!: ReturnType<typeof yXmlFragmentToDoc>;
        let r: ReturnType<typeof applyDocOps>;
        try {
          r = applyDocOps(doc, o.ops, {
            maxBytes: DOC_MAX_BYTES,
            origin: "edit_doc",
            disposable: true,
            onPlanned: (doc) => {
              pmDoc = doc;
            },
            ...(suggestOpts ? { suggest: suggestOpts } : {}),
          });
        } finally {
          doc.off("update", capture);
        }
        if (!r.ok) {
          if (r.error.code === "doc_unreadable") {
            logError("doc_room_unreadable", new Error(r.error.message), {
              artifactId: this.artifactId(),
              ...formatDiagnosticExtra(r.error.diagnostic),
            });
          }
          return r;
        }
        update =
          freshUpdates.length === 0
            ? new Uint8Array(0)
            : Y.mergeUpdates(freshUpdates);
        // The cap counts what the room stores, not only this copy.
        if (this.storedBytes() + update.byteLength > DOC_MAX_BYTES) {
          const size = this.storedBytes() + update.byteLength;
          return {
            ok: false as const,
            error: {
              code: "doc_too_large" as const,
              message: `The doc would be about ${size} bytes; the limit is ${DOC_MAX_BYTES}. Remove content, or start a new doc for the rest.`,
              limitBytes: DOC_MAX_BYTES,
              sizeBytes: size,
            },
          };
        }
        if (
          suggestMode &&
          suggestAuthorId &&
          r.suggestionIds &&
          r.suggestionIds.length > 0
        ) {
          this.claimSuggestionAuthors(
            r.suggestionIds.map(
              (sid) => [sid, suggestAuthorId as string] as [string, string],
            ),
          );
        }
        this.sv = Y.decodeStateVector(Y.encodeStateVector(doc));
        this.ds = extractDocDeleteRanges(doc);
        applied = r.applied;
        changes = r.changes;
        if (flags["docs.enabled"] && by.kind === "agent" && r.changedRange) {
          const frag = docFragment(doc);

          const anchor = pmPosToRelPosServer(
            pmDoc,
            frag,
            0,
            r.changedRange.from,
          );
          const head = pmPosToRelPosServer(pmDoc, frag, 0, r.changedRange.to);
          if (anchor && head) {
            agentPresence = {
              anchor,
              head,
              fromB64: bytesToBase64(Y.encodeRelativePosition(anchor)),
              toB64: bytesToBase64(Y.encodeRelativePosition(head)),
            };
          }
        }
        suggestionIds = r.suggestionIds;
        suggestions = r.suggestions;
      } finally {
        doc.destroy();
      }
      const changed = update.byteLength > 0;
      if (changed) {
        this.buffer.push(update);
        this.bufferBytes += update.byteLength;
        // Preserve the room's stream-relay contract: peers see each update
        // immediately, regardless of which later consumer flushes the buffer.
        // A relay is not a storage acknowledgment or successful agent caret.
        const out = encoding.createEncoder();
        encoding.writeVarUint(out, MSG_SYNC);
        encoding.writeVarUint(out, SYNC_UPDATE);
        encoding.writeVarUint8Array(out, update);
        this.broadcast(encoding.toUint8Array(out), null);
        this.noteEdit(by);
      }
      // Caret/highlight and HTTP success follow persistence. On failure the
      // existing buffer retry contract remains, without a success indication.
      this.flush();
      const clock = agentPresence ? this.committedCursorClock() : null;
      if (
        by.kind === "agent" &&
        changed &&
        agentPresence &&
        clock !== null &&
        this.ctx.getWebSockets().length > 0
      ) {
        const cid = agentClientId(by.key);
        const name = by.agentName ?? "Agent";
        const color = agentColor(String(cid));
        const user = { name, color, kind: "agent" as const, cid };
        const clearAt = this.now() + AGENT_CURSOR_TTL_MS;
        this.agentCursors.set(cid, { clock: clock + 1, clearAt });
        this.persistAgentCursors();
        // Broadcast transient agent caret via y-protocols awareness (#2118)...
        this.broadcastAwareness(
          [
            {
              id: cid,
              clock,
              state: JSON.stringify({
                user,
                cursor: {
                  anchor: agentPresence.anchor,
                  head: agentPresence.head,
                },
              }),
            },
          ],
          null,
          by,
        );
        // ...and a lightweight agent_edit frame for transient range highlight.
        const editFrame = JSON.stringify({
          type: "agent_edit",
          agent: { color, kind: "agent", cid },
          from: agentPresence.fromB64,
          to: agentPresence.toB64,
        });
        for (const ws of this.ctx.getWebSockets()) {
          try {
            if (!(ws.deserializeAttachment() as Attachment | null)?.named)
              continue;
            ws.send(editFrame);
          } catch {
            // closing
          }
        }
        this.armAlarmLogged(clearAt);
      }
      const row = await this.env.DB.prepare(
        "select current_version as v from artifacts where id = ?",
      )
        .bind(this.artifactId())
        .first<{ v: number }>();
      return {
        ok: true as const,
        version: row?.v ?? 0,
        bytes: this.storedBytes(),
        applied,
        ...(savedVersion === undefined ? {} : { savedVersion }),
        changes,
        ...(suggestMode
          ? {
              suggested: true,
              suggestionIds: suggestionIds ?? [],
              suggestions: suggestions ?? [],
            }
          : {}),
      };
    });
  }

  /** AUTOINCREMENT survives DELETE/compaction/eviction; read only committed IDs. */
  private committedUpdateSequence(): string {
    return (
      this.sql
        .exec<{ seq: string }>(
          "SELECT CAST(seq AS TEXT) AS seq FROM sqlite_sequence WHERE name = 'updates'",
        )
        .toArray()[0]?.seq ?? "0"
    );
  }

  private committedCursorClock(): number | null {
    // Reserve the next integer for TTL removal. Never wrap a protocol clock;
    // at numeric exhaustion only this optional transient caret is omitted.
    const clock = Number(this.committedUpdateSequence()) * 2;
    return Number.isSafeInteger(clock) &&
      clock > 0 &&
      clock < Number.MAX_SAFE_INTEGER
      ? clock
      : null;
  }

  /**
   * Compensating rollback (#4142): rejects suggestion IDs just written by
   * `applyOps({ suggest: true })` when paired thread creation fails, so no
   * orphaned/unpaired suggestion marks remain in the live Yjs doc.
   */
  async rollbackSuggestions(
    suggestionIds: string[],
  ): Promise<{ rolledBack: number }> {
    if (!Array.isArray(suggestionIds) || suggestionIds.length === 0) {
      return { rolledBack: 0 };
    }
    return this.serial(async () => {
      await this.ensureSeeded();
      const doc = this.serverDoc();
      let update: Uint8Array;
      let rolledBack = 0;
      try {
        const before = Y.encodeStateVector(doc);
        for (const sid of suggestionIds) {
          if (rejectSuggestionOnYDoc(doc, sid)) rolledBack++;
        }
        update = Y.encodeStateAsUpdate(doc, before);
        this.sv = Y.decodeStateVector(Y.encodeStateVector(doc));
        this.ds = extractDocDeleteRanges(doc);
      } finally {
        doc.destroy();
      }
      if (update.byteLength > 0) {
        this.buffer.push(update);
        this.bufferBytes += update.byteLength;
        const out = encoding.createEncoder();
        encoding.writeVarUint(out, MSG_SYNC);
        encoding.writeVarUint(out, SYNC_UPDATE);
        encoding.writeVarUint8Array(out, update);
        this.broadcast(encoding.toUint8Array(out), null);
        this.flush();
      }
      return { rolledBack };
    });
  }

  /**
   * Backward-compatible `publish_artifact({ id, edits | content })` against a
   * Collaborative Doc (#6162), serialized through the live Yjs room so
   * concurrent unsaved human edits are preserved and stale edits fail cleanly.
   */
  async applyPublishRevision(o: {
    mode: "edits" | "content";
    edits?: ReadonlyArray<{ old: string; new: string }>;
    markdown?: string;
    expectedVersion?: number;
    message?: string | null;
    by: Contributor;
    flagUser?: FlagUser;
  }): Promise<
    | { ok: true; version: number; bytes: number; savedBeforeVersion?: number }
    | {
        ok: false;
        error:
          | { code: "rate_limited"; message: string }
          | { code: "feature_disabled"; message: string }
          | {
              code: "version_conflict";
              message: string;
              currentVersion: number;
            }
          | {
              code: "edit_failed";
              message: string;
              index: number;
              reason: "not_found" | "ambiguous";
              count: number;
            }
          | {
              code: "doc_too_large";
              message: string;
              limitBytes: number;
              sizeBytes: number;
            }
          | { code: "doc_not_ready"; message: string }
          | {
              code: "doc_unreadable";
              message: string;
              diagnostic?: DocUnreadableDiagnostic;
            };
      }
  > {
    const by = parseContributor(o?.by);
    const flagUser: FlagUser = o.flagUser ?? {
      id: by.userId ?? by.key,
      role: "member",
      email: "",
    };
    const flags = await runtimeFlags(this.env, flagUser, this.ctx, {
      allowStale: false,
    });
    if (this.isFreePlan() && !flags["docs.enabled"]) {
      return {
        ok: false as const,
        error: {
          code: "feature_disabled" as const,
          message: "Docs editing is disabled on this instance.",
        },
      };
    }
    if (this.overEditRate(by)) {
      return {
        ok: false as const,
        error: {
          code: "rate_limited" as const,
          message: "Too many edits; try again in a minute.",
        },
      };
    }
    return this.serial(async () => {
      await this.ensureSeeded();
      if (!this.takeFreeWrite(false)) {
        return {
          ok: false as const,
          error: {
            code: "rate_limited" as const,
            message: "Daily doc write budget reached.",
          },
        };
      }
      const currentVersion = await readLiveDocCurrentVersion(
        this.env,
        this.artifactId(),
      );
      if (
        o.expectedVersion !== undefined &&
        o.expectedVersion !== currentVersion
      ) {
        return {
          ok: false as const,
          error: {
            code: "version_conflict" as const,
            message: `Version ${currentVersion} is current. Read it with get_artifact and apply your change to it.`,
            currentVersion,
          },
        };
      }

      const hasUnsavedHuman = [...this.vs.who.values()].some(
        (w) => w.c.kind === "person",
      );
      let savedBeforeVersion: number | undefined;

      if (o.mode === "content") {
        // Never overwrite concurrent unsaved human edits when the caller passed
        // an expectedVersion: checkpoint the human's work and return a readable
        // version_conflict so the caller reads the merged text first.
        if (hasUnsavedHuman) {
          try {
            const saved = await this.doSave({
              name: null,
              by: null,
              frame: "saved",
              auto: true,
              docSave: { kind: "before_agent", by },
            });
            savedBeforeVersion = saved?.version;
          } catch (e) {
            if (isDocUnreadableError(e)) {
              return {
                ok: false as const,
                error: {
                  code: "doc_unreadable" as const,
                  message: e.message,
                  diagnostic: e.diagnostic,
                },
              };
            }
            throw e;
          }
          if (o.expectedVersion !== undefined) {
            const nextVer = savedBeforeVersion ?? currentVersion;
            return {
              ok: false as const,
              error: {
                code: "version_conflict" as const,
                message: `Version ${nextVer} is current (unsaved human edits were preserved). Read it with get_artifact and apply your change to it.`,
                currentVersion: nextVer,
              },
            };
          }
        }

        const nextNode = markdownToDoc(o.markdown ?? "").doc;
        const doc = this.serverDoc();
        let update: Uint8Array;
        try {
          if (hasPendingDocUpdates(doc)) {
            return {
              ok: false as const,
              error: {
                code: "doc_not_ready" as const,
                message:
                  "The doc is still syncing. Wait for its pending updates before editing.",
              },
            };
          }
          const before = Y.encodeStateVector(doc);
          doc.transact(() => {
            const frag = docFragment(doc);
            frag.delete(0, frag.length);
            docToYXmlFragment(nextNode, frag);
          });
          update = Y.encodeStateAsUpdate(doc, before);
          if (this.storedBytes() + update.byteLength > DOC_MAX_BYTES) {
            this.compact();
            if (this.storedBytes() + update.byteLength > DOC_MAX_BYTES) {
              const size = this.storedBytes() + update.byteLength;
              return {
                ok: false as const,
                error: {
                  code: "doc_too_large" as const,
                  message: `The doc would be about ${size} bytes; the limit is ${DOC_MAX_BYTES}. Remove content, or start a new doc for the rest.`,
                  limitBytes: DOC_MAX_BYTES,
                  sizeBytes: size,
                },
              };
            }
          }
          this.claimSuggestionAuthors(extractDocSuggestionAuthors(doc));
          this.sv = Y.decodeStateVector(Y.encodeStateVector(doc));
          this.ds = extractDocDeleteRanges(doc);
        } finally {
          doc.destroy();
        }
        if (update.byteLength > 0) {
          this.buffer.push(update);
          this.bufferBytes += update.byteLength;
          const out = encoding.createEncoder();
          encoding.writeVarUint(out, MSG_SYNC);
          encoding.writeVarUint(out, SYNC_UPDATE);
          encoding.writeVarUint8Array(out, update);
          this.broadcast(encoding.toUint8Array(out), null);
          this.noteEdit(by);
        }
        this.flush();
        const saved = await this.doSave({
          name: o.message?.trim() || null,
          by,
          frame: "saved",
          auto: false,
        });
        return {
          ok: true as const,
          version: saved?.version ?? currentVersion,
          bytes: this.storedBytes(),
          ...(savedBeforeVersion === undefined ? {} : { savedBeforeVersion }),
        };
      }

      // mode === "edits": apply surgical { old, new }[] edits to the LIVE doc
      // (preserving concurrent unsaved human edits in all untouched regions!).
      const edits = o.edits ?? [];
      const countOccurrences = (haystack: string, needle: string): number => {
        if (!needle) return 0;
        let n = 0;
        for (
          let i = haystack.indexOf(needle);
          i >= 0;
          i = haystack.indexOf(needle, i + 1)
        ) {
          n++;
        }
        return n;
      };

      // Preflight on a read-only probe so a stale/unmatched edit fails before
      // any checkpoint save or live mutation occurs.
      const probe = this.loadDoc();
      let liveMd: string;
      let nextMd: string;
      let useSurgicalDocOps = false;
      const candidateOps: Array<
        | { op: "replace"; quote: string; with: string }
        | { op: "delete"; quote: string }
      > = [];
      try {
        if (hasPendingDocUpdates(probe)) {
          return {
            ok: false as const,
            error: {
              code: "doc_not_ready" as const,
              message:
                "The doc is still syncing. Wait for its pending updates before editing.",
            },
          };
        }
        let beforePm: ReturnType<typeof yXmlFragmentToDoc>;
        try {
          beforePm = yXmlFragmentToDoc(docFragment(probe));
          liveMd = readDoc(probe);
        } catch (e) {
          if (isDocUnreadableError(e)) {
            logError("doc_room_unreadable", e, {
              artifactId: this.artifactId(),
              ...unreadableDiagnosticExtra(e),
            });
            return {
              ok: false as const,
              error: {
                code: "doc_unreadable" as const,
                message: e.message,
                diagnostic: e.diagnostic,
              },
            };
          }
          throw e;
        }
        nextMd = liveMd;
        for (const [index, edit] of edits.entries()) {
          const count = countOccurrences(nextMd, edit.old);
          if (count !== 1) {
            return {
              ok: false as const,
              error: {
                code: "edit_failed" as const,
                index,
                reason:
                  count === 0 ? ("not_found" as const) : ("ambiguous" as const),
                count,
                message: `edits[${index}] was not applied and nothing was published: its old text was ${
                  count === 0 ? "not found" : `found ${count} times`
                }. Read the current text with get_artifact and copy old exactly${
                  count === 0 ? "" : ", with enough around it to match once"
                }.`,
              },
            };
          }
          nextMd = nextMd.replace(edit.old, () => edit.new);
        }
        // Prefer surgical Yjs ops when every edit targets plain prose text
        // cleanly without markdown block syntax or frontmatter changes.
        const opsCandidate = edits.map((e) =>
          e.new === ""
            ? ({ op: "delete", quote: e.old } as const)
            : ({ op: "replace", quote: e.old, with: e.new } as const),
        );
        const canTryOps =
          edits.length > 0 &&
          edits.every(
            (e) =>
              !e.old.includes("\n") &&
              !e.new.includes("\n") &&
              !/^---\s*$/.test(e.old.trim()),
          );
        if (canTryOps) {
          const opsPlan = applyOpsToDoc(beforePm, opsCandidate);
          if (opsPlan.ok) {
            // Verify the planned ProseMirror op produces the exact expected
            // serialized Markdown (guards against frontmatter vs formatted body
            // collisions such as `---\ntitle: Alpha\n---\n\nAl**ph**a`).
            const plannedMd = docToMarkdown(opsPlan.doc);
            const expectedMd = docToMarkdown(markdownToDoc(nextMd).doc);
            if (plannedMd === nextMd || plannedMd === expectedMd) {
              useSurgicalDocOps = true;
              candidateOps.push(...opsCandidate);
            }
          }
        }
      } finally {
        probe.destroy();
      }

      if (hasUnsavedHuman) {
        try {
          const saved = await this.doSave({
            name: null,
            by: null,
            frame: "saved",
            auto: true,
            docSave: { kind: "before_agent", by },
          });
          savedBeforeVersion = saved?.version;
        } catch (e) {
          if (isDocUnreadableError(e)) {
            return {
              ok: false as const,
              error: {
                code: "doc_unreadable" as const,
                message: e.message,
                diagnostic: e.diagnostic,
              },
            };
          }
          throw e;
        }
      }

      const doc = this.loadDoc();
      let update: Uint8Array;
      try {
        if (hasPendingDocUpdates(doc)) {
          return {
            ok: false as const,
            error: {
              code: "doc_not_ready" as const,
              message:
                "The doc is still syncing. Wait for its pending updates before editing.",
            },
          };
        }
        doc.clientID = this.serverClientId();
        if (useSurgicalDocOps) {
          const freshUpdates: Uint8Array[] = [];
          const capture = (delta: Uint8Array) => freshUpdates.push(delta);
          doc.on("update", capture);
          let r: ReturnType<typeof applyDocOps>;
          try {
            r = applyDocOps(doc, candidateOps, {
              maxBytes: DOC_MAX_BYTES,
              origin: "edit_doc",
              disposable: true,
            });
          } finally {
            doc.off("update", capture);
          }
          if (!r.ok) {
            return {
              ok: false as const,
              error: {
                code: "edit_failed" as const,
                index: 0,
                reason: "not_found" as const,
                count: 0,
                message: r.error.message,
              },
            };
          }
          update =
            freshUpdates.length === 0
              ? new Uint8Array(0)
              : Y.mergeUpdates(freshUpdates);
        } else {
          // Markdown-syntax edit: nextMd was computed from liveMd (which
          // already contains any concurrent unsaved human edits!).
          const nextNode = markdownToDoc(nextMd).doc;
          const before = Y.encodeStateVector(doc);
          doc.transact(() => {
            const frag = docFragment(doc);
            frag.delete(0, frag.length);
            docToYXmlFragment(nextNode, frag);
          });
          update = Y.encodeStateAsUpdate(doc, before);
        }
        if (this.storedBytes() + update.byteLength > DOC_MAX_BYTES) {
          this.compact();
          if (this.storedBytes() + update.byteLength > DOC_MAX_BYTES) {
            const size = this.storedBytes() + update.byteLength;
            return {
              ok: false as const,
              error: {
                code: "doc_too_large" as const,
                message: `The doc would be about ${size} bytes; the limit is ${DOC_MAX_BYTES}. Remove content, or start a new doc for the rest.`,
                limitBytes: DOC_MAX_BYTES,
                sizeBytes: size,
              },
            };
          }
        }
        this.claimSuggestionAuthors(extractDocSuggestionAuthors(doc));
        this.sv = Y.decodeStateVector(Y.encodeStateVector(doc));
        this.ds = extractDocDeleteRanges(doc);
      } finally {
        doc.destroy();
      }
      if (update.byteLength > 0) {
        this.buffer.push(update);
        this.bufferBytes += update.byteLength;
        const out = encoding.createEncoder();
        encoding.writeVarUint(out, MSG_SYNC);
        encoding.writeVarUint(out, SYNC_UPDATE);
        encoding.writeVarUint8Array(out, update);
        this.broadcast(encoding.toUint8Array(out), null);
        this.noteEdit(by);
      }
      this.flush();
      const saved = await this.doSave({
        name: o.message?.trim() || null,
        by,
        frame: "saved",
        auto: false,
      });
      return {
        ok: true as const,
        version: saved?.version ?? currentVersion,
        bytes: this.storedBytes(),
        ...(savedBeforeVersion === undefined ? {} : { savedBeforeVersion }),
      };
    });
  }

  /** The current version's saved text: Markdown, and doc.json when it has one. */
  private async currentSaved(): Promise<{
    md: string;
    json: unknown | null;
  } | null> {
    const row = await this.env.DB.prepare(
      `select v.version, v.entry, v.manifest, v.doc_save as docSave from versions v join artifacts a
         on a.id = v.artifact_id and a.current_version = v.version
       where a.id = ?`,
    )
      .bind(this.artifactId())
      .first<{
        version: number;
        entry: string;
        manifest: string;
        docSave: string | null;
      }>();
    if (!row) return null;
    return loadVersionMarkdownForDoc(
      this.env,
      this.artifactId(),
      row.version,
      row,
      (e) => {
        // Seed from doc.md instead of failing every open.
        logError("doc_room_seed_bad_json", e);
      },
    );
  }

  private seeding: Promise<void> | null = null;

  /**
   * The room seeds itself once, from the artifact's current version (doc.json,
   * else doc.md), the first time anything loads it: socket accept, applyOps or
   * markdown(). A meta flag, written in the same step as the seed update,
   * makes it happen exactly once, so an emptied doc is never refilled. A room
   * that already holds state (from before this) only gets the flag.
   */
  private ensureSeeded(): Promise<void> {
    this.seeding ??= this.seedOnce().then(
      () => {
        if (!this.seeded()) this.seeding = null;
      },
      (e) => {
        this.seeding = null;
        throw e;
      },
    );
    return this.seeding;
  }

  private seeded(): boolean {
    return (
      this.sql.exec("SELECT 1 FROM meta WHERE k = 'seeded'").toArray().length >
      0
    );
  }

  private async seedOnce(): Promise<void> {
    if (this.seeded()) return;
    if (this.storedBytes() === 0) {
      const saved = await this.currentSaved();
      if (!saved) return; // no version row: nothing to seed, try again later
      // Another caller may have written state while we read.
      if (this.seeded()) return;
      if (this.storedBytes() === 0) {
        let node: ReturnType<typeof docFromJSON>;
        try {
          node =
            saved.json === null
              ? markdownToDoc(saved.md).doc
              : docFromJSON(saved.json as never);
        } catch (e) {
          // doc.json fails the schema: fall back to doc.md, log, never throw.
          logError("doc_room_seed_bad_json", e);
          node = markdownToDoc(saved.md).doc;
        }
        const doc = new Y.Doc({ gc: true });
        doc.clientID = this.serverClientId();
        try {
          docToYXmlFragment(node, docFragment(doc));
          this.seedSuggestionAuthorsFromPairs(extractDocSuggestionAuthors(doc));
          const update = Y.encodeStateAsUpdate(doc);
          this.sv = Y.decodeStateVector(Y.encodeStateVector(doc));
          this.ds = extractDocDeleteRanges(doc);
          this.buffer.push(update);
          this.bufferBytes += update.byteLength;
          const out = encoding.createEncoder();
          encoding.writeVarUint(out, MSG_SYNC);
          encoding.writeVarUint(out, SYNC_UPDATE);
          encoding.writeVarUint8Array(out, update);
          this.broadcast(encoding.toUint8Array(out), null);
        } finally {
          doc.destroy();
        }
        // The seed reaches storage before the flag: an eviction between the
        // two leaves stored state and no flag, which only gets the flag later.
        this.writeBuffer();
        void this.armAlarm(this.now() + this.flushMs());
      }
    }
    this.sql.exec(
      "INSERT OR REPLACE INTO meta (k, v) VALUES ('seeded', ?)",
      this.now(),
    );
  }

  /** The doc as Markdown right now, unsaved edits included (get_artifact). */
  async markdown(): Promise<string> {
    await this.ensureSeeded();
    const doc = this.loadDoc();
    try {
      return readDoc(doc);
    } catch (e) {
      if (isDocUnreadableError(e)) {
        logError("doc_room_unreadable", e, {
          artifactId: this.artifactId(),
          ...unreadableDiagnosticExtra(e),
        });
      }
      throw e;
    } finally {
      doc.destroy();
    }
  }

  /** The doc as ProseMirror JSON right now, unsaved edits included (get_artifact path: "doc.json"). */
  async json(): Promise<string> {
    await this.ensureSeeded();
    const doc = this.loadDoc();
    try {
      return JSON.stringify(yXmlFragmentToDoc(docFragment(doc)).toJSON());
    } catch (e) {
      if (isDocUnreadableError(e)) {
        logError("doc_room_unreadable", e, {
          artifactId: this.artifactId(),
          ...unreadableDiagnosticExtra(e),
        });
      }
      throw e;
    } finally {
      doc.destroy();
    }
  }

  /**
   * The doc as one Yjs update right now, unsaved edits included (#4270, GET
   * .../doc/state): the whole state, or with the caller's state vector only
   * the structs it lacks, plus the delete set. For a client that keeps its
   * own replica and reads without a socket (the desktop app's folder sync).
   * It loads the doc, so each read takes a token from a bucket the actor's
   * sockets do not draw on: a client that polls never locks the same person's
   * browser out of the room.
   */
  async state(
    actor: string,
    sv?: Uint8Array,
  ): Promise<
    | { update: Uint8Array; bytes: number }
    | { refused: "bad_state_vector" | "rate_limited" }
  > {
    if (sv !== undefined) {
      try {
        Y.decodeStateVector(sv);
      } catch {
        return { refused: "bad_state_vector" };
      }
    }
    if (!this.takeTokens(`${STATE_BUDGET_PREFIX}${actor}`, 1))
      return { refused: "rate_limited" };
    await this.ensureSeeded();
    const doc = this.loadDoc();
    try {
      return {
        update: Y.encodeStateAsUpdate(doc, sv),
        bytes: this.storedBytes(),
      };
    } finally {
      doc.destroy();
    }
  }

  /** Stored size in bytes: snapshot + rows + buffer (tests, route reads). */
  size(): number {
    return this.storedBytes();
  }
}
