import {
  AUTH,
  DESKTOP_LOCAL_SYNC_FLAG,
  R,
  retryAfterFromClose,
} from "@oa/shared";
import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { WebsocketProvider } from "y-websocket";
import * as Y from "yjs";
import { apiFetch } from "../../api/dashboardBuild";
import { useFlag, useMePassiveQuery } from "../../api/useFlag";
import {
  attachOfflineDocPersistence,
  OFFLINE_CACHE_ORIGIN,
  type OfflineDocPersistenceHandle,
  type OfflineDocStorage,
} from "./offlinePersistence";

/** Outgoing doc updates are merged and sent at most this often. */
export const UPDATE_BATCH_MS = 75;
/** Cursor (awareness) updates leave at most this often. */
export const AWARENESS_MS = 250;
/** How often to ask the socket whether it has flushed what we wrote. */
const DRAIN_POLL_MS = 50;

export type DocStatus = "connecting" | "saving" | "saved" | "offline";

/**
 * The doc is at its limit: 2 MB on every plan, so no plan or upgrade wording.
 * At the limit existing content stays readable and further edits are refused.
 */
export const DOC_TOO_LARGE =
  "This doc is full (2 MB) and is read-only. Start a new doc to keep writing.";
/** The server's code for a rejected write that would grow the doc past its limit. */
export const DOC_TOO_LARGE_CODE = "doc_too_large";
/** The server's code when a Commenter socket attempts a non-suggestion edit (#4142). */
export const FORBIDDEN_EDIT_CODE = "forbidden_edit";
const FORBIDDEN_EDIT_COPY = "Commenters can only make tracked suggestions.";
const GENERIC_ERROR = "This doc can't save changes right now.";

/** The error copy for a server error code, or null for none. */
export function errorCopy(code: string | null): string | null {
  if (!code) return null;
  if (code === DOC_TOO_LARGE_CODE) return DOC_TOO_LARGE;
  if (code === FORBIDDEN_EDIT_CODE) return FORBIDDEN_EDIT_COPY;
  return GENERIC_ERROR;
}

/** Copy for the wire spec's states (artifact UkN5r8hpoXu9DYxG). */
/** Spec: close 4403 access_removed. */
export const ACCESS_REMOVED = "You no longer have access.";
/** Spec: hello reason room_full. */
export const ROOM_FULL =
  "This doc is full right now. You can read it, and editing opens when someone leaves.";
/** Product's copy: the button beside ROOM_FULL (reconnects). */
export const ROOM_FULL_RETRY = "Try again";
/** Product's copy: close 4404 not_found ("Trash" is the sidebar's label). */
export const NOT_FOUND =
  "This doc was deleted. Its owner can restore it from Trash.";
/** Product's copy: close 1007 bad_frame, the second time. */
export const BAD_FRAME =
  "This doc can't sync right now. Try again, or copy any unsaved changes before reloading.";
/** Product's copy: the button beside BAD_FRAME (retries or resyncs cleanly). */
export const BAD_FRAME_RETRY = "Try again";
/**
 * Product's copy: the session ended (4401, then the cookie no longer signs
 * in) and everything written here had reached the room.
 */
export const LOGGED_OUT_SAVED =
  "You've been logged out. Your changes are saved. Log in again to keep editing.";
/** Product's copy: as LOGGED_OUT_SAVED, with edits still unsent in this tab. */
export const LOGGED_OUT_UNSENT =
  "You've been logged out. Keep this page open and log in; your latest changes will be saved after.";
/** Product's copy: the link beside either (opens a new tab). */
export const LOG_IN = "Log in";
/** Product's copy: signed in again, but the reconnect failed with edits unsent. */
export const SAVE_FAILED =
  "Couldn't save your latest changes. Copy them before leaving this page.";
/** Product's copy: the button beside SAVE_FAILED. */
export const SAVE_FAILED_RETRY = "Try again";
/**
 * Product's copy: signed in again with nothing unsent, and the room has
 * refused us for STALLED_MS. A quiet line (no button); it keeps retrying.
 */
export const CANT_CONNECT =
  "Can't connect right now. You can read, and editing comes back when it reconnects.";
/** Wait before the auth-resume or generic failed-connection notice. */
export const STALLED_MS = 30_000;
/** An opaque failed initial upgrade cannot identify HTTP status or retry time. */
export const CONNECTION_DELAYED = "Connection delayed. Retrying automatically.";
/** While logged out, how often to ask whether the viewer signed in again. */
export const AUTH_POLL_MS = 15_000;
/** Where LOG_IN goes: sign in, then back to this page. */
export const loginHref = (next: string) =>
  `${AUTH.login}?next=${encodeURIComponent(next)}`;
/** The share of the cap that counts as near (hello bytes). */
export const NEAR_CAP_SHARE = 0.9;
/** Product's copy: hello bytes near the cap, in MB to one decimal. */
export const nearCap = (bytes: number) =>
  `This doc is almost full (${(bytes / 1048576).toFixed(1)} of 2 MB). Images take the most space.`;

/** A version was saved or restored (wire spec: broadcast, so no polling). */
export type VersionEvent =
  | { kind: "saved"; version: number; name?: string; auto: boolean }
  | { kind: "restored"; from: number; version: number };

/** A transient agent edit range broadcast by DocRoom.applyOps (#2118 / #1100). */
export interface AgentEditEvent {
  agent: {
    name?: string;
    color?: string;
    kind?: "agent";
    cid?: number;
  };
  /** Base64-encoded Yjs RelativePosition for start and end of edited range. */
  from: string;
  to: string;
}

/**
 * The title-bar words for a version event: "Saved as v5", "Saved as v5 (name)",
 * or "Restored v3 as v7" (kept short so Share stays on two rows at 390px).
 * Auto-saves get no note (Design, showsNote).
 */
export function versionNote(e: VersionEvent): string {
  if (e.kind === "restored") return `Restored v${e.from} as v${e.version}`;
  return e.name
    ? `Saved as v${e.version} (${e.name})`
    : `Saved as v${e.version}`;
}

/** Design: an auto-save is quiet; named saves and restores say so. */
export const showsNote = (e: VersionEvent): boolean =>
  !(e.kind === "saved" && e.auto);

/**
 * 1013 try_again: the room is busy. y-websocket resets its backoff once a
 * connection has synced, so a client that syncs and is then told to wait would
 * retry about every 200 ms. The room backs off itself: 1 s, 2 s, 4 s ... up to
 * 30 s, each with up to 25% knocked off (so the steps still grow), reset once
 * a connection has stayed up 10 s.
 */
export const BUSY_BASE_MS = 1000;
/** The wait before reconnecting after a bare 4403 (an access change). */
export const ACCESS_RECHECK_MS = 250;
/** The wait before the single automatic reconnect after a 1007 bad frame. */
export const BAD_FRAME_RETRY_MS = 250;
export const BUSY_MAX_MS = 30_000;
export const BUSY_STABLE_MS = 10_000;
/**
 * The jitter's source. Mock mode only: an e2e sets window.__oaJitter (0 to 1)
 * so its timing does not depend on chance. Real builds always use Math.random.
 */
const jitterSource = (): number => {
  if (import.meta.env.VITE_MOCK === "1") {
    const j = (window as unknown as { __oaJitter?: number }).__oaJitter;
    if (typeof j === "number") return j;
  }
  return Math.random();
};
export const busyDelay = (
  attempt: number,
  random: () => number = Math.random,
): number =>
  Math.min(BUSY_MAX_MS, BUSY_BASE_MS * 2 ** attempt) * (0.75 + 0.25 * random());

/** Why the socket stopped for good (the client does not retry). */
export type RoomEnd =
  | "access_removed"
  | "not_found"
  | "bad_frame"
  | "signed_out"
  | "save_failed";

export interface DocSnapshot {
  /** Local writes waiting for a batch, socket drain, storage ACK or offline resync. */
  pendingWrites?: true;
  status: DocStatus;
  /** True once y-websocket has completed initial room sync with the server. */
  synced: boolean;
  /** The server's last error code ({type:"error", code}), if any. */
  error: string | null;
  /** The role the server gave in its hello frame; null before it. Server only. */
  role: "edit" | "suggest" | "read" | null;
  /** Why role is "read" when it is not the viewer's permission. */
  reason: "room_full" | "access" | null;
  /** Stored doc size and the cap, from hello. */
  bytes: number | null;
  cap: number | null;
  /** The artifact's current version, from hello (#2490); null before it. */
  version: number | null;
  /** The socket was closed for good; see RoomEnd. */
  ended: RoomEnd | null;
  /**
   * When it ended signed_out: true if nothing written in this tab was still
   * unsent (all of it reached the room), false if some was. Unsent edits stay
   * in this tab's Y.Doc (memory only) and are sent when the room resumes
   * after the viewer signs in again (in another tab). Null otherwise.
   */
  endSaved: boolean | null;
  /**
   * Signed in again with nothing unsent, but the room still refuses the
   * socket: it keeps retrying, read-only, until a hello.
   */
  reconnecting: boolean;
  /** Auth-resume reconnect or opaque prehello failures delayed for STALLED_MS. */
  stalled: boolean;
}

/**
 * This tab holds edits the room does not have, and the room is not taking
 * them now (logged out with edits unsent, or couldn't save): leaving loses
 * them, so the page asks the browser to warn.
 */
export const holdsUnsaved = (s: DocSnapshot): boolean =>
  (s.ended === "signed_out" && s.endSaved === false) ||
  (s.ended === "bad_frame" && s.endSaved === false) ||
  s.ended === "save_failed";

/** What to say about the room (not the doc-full alert), or null. */
export function roomNotice(s: DocSnapshot): {
  text: string;
  retry?: string;
  login?: string;
  /** Design: notices that hold unsaved work take the warning style. */
  tone?: "warning";
} | null {
  if (s.ended === "signed_out")
    return s.endSaved
      ? { text: LOGGED_OUT_SAVED, login: LOG_IN }
      : { text: LOGGED_OUT_UNSENT, login: LOG_IN, tone: "warning" };
  if (s.ended === "save_failed")
    return { text: SAVE_FAILED, retry: SAVE_FAILED_RETRY, tone: "warning" };
  if (s.stalled && !s.ended)
    return { text: s.reconnecting ? CANT_CONNECT : CONNECTION_DELAYED };
  if (s.ended === "access_removed") return { text: ACCESS_REMOVED };
  if (s.ended === "not_found") return { text: NOT_FOUND };
  if (s.ended === "bad_frame")
    return {
      text: BAD_FRAME,
      retry: BAD_FRAME_RETRY,
      ...(s.endSaved === false ? { tone: "warning" as const } : {}),
    };
  if (s.role === "read" && s.reason === "room_full")
    return { text: ROOM_FULL, retry: ROOM_FULL_RETRY };
  if (s.bytes && s.cap && s.bytes >= s.cap * NEAR_CAP_SHARE && s.bytes < s.cap)
    return { text: nearCap(s.bytes) };
  return null;
}

/** The part of y-websocket's WebsocketProvider the room uses. */
export interface RoomProvider {
  awareness: WebsocketProvider["awareness"];
  wsconnected: boolean;
  synced: boolean;
  ws: {
    onmessage: ((e: { data: unknown }) => void) | null;
    bufferedAmount?: number;
    addEventListener?: (
      type: "close",
      cb: (e: { code: number; reason?: string }) => void,
    ) => void;
  } | null;
  /** y-websocket's socket control: disconnect() also stops its reconnecting. */
  disconnect?(): void;
  connect?(): void;
  // biome-ignore lint/suspicious/noExplicitAny: y-websocket's event args vary by event.
  on(event: string, cb: (...a: any[]) => void): void;
  // biome-ignore lint/suspicious/noExplicitAny: as above.
  off(event: string, cb: (...a: any[]) => void): void;
  destroy(): void;
  // y-websocket's own senders. The room replaces them with batched ones.
  _updateHandler?: (update: Uint8Array, origin: unknown) => void;
  _awarenessUpdateHandler?: (
    c: { added: number[]; updated: number[]; removed: number[] },
    origin: unknown,
  ) => void;
}

export interface OfflineDocPersistenceConfig {
  readonly userId: string;
  readonly artifactId: string;
  readonly storage?: OfflineDocStorage;
}

export interface DocRoom {
  ydoc: Y.Doc;
  provider: RoomProvider;
  subscribe(cb: () => void): () => void;
  getSnapshot(): DocSnapshot;
  /**
   * Version events from the room. A restore by someone else arrives as an
   * ordinary doc update (the room applies it as one edit), so the text needs
   * no reload; the events are for the version list and the title bar.
   */
  onVersion(cb: (e: VersionEvent) => void): () => void;
  /** Transient agent edit range notifications from DocRoom.applyOps (#2118). */
  onAgentEdit(cb: (e: AgentEditEvent) => void): () => void;
  /**
   * Attaches offline IndexedDB persistence lazily without tearing down the
   * WebSocket provider. Returns a detach callback.
   */
  attachOfflinePersistence(cfg: OfflineDocPersistenceConfig): () => void;
  /**
   * Close and reopen the socket (the "Try again" beside a full room). After
   * signed_out or save_failed: resume, sending the unsent edits.
   */
  reconnect(): void;
  /**
   * Logged out: ask whether the viewer has signed in again (another tab);
   * if so, resume. A no-op otherwise.
   */
  recheckAuth(): void;
  /** discard: drop unsent edits instead of sending them (a resync). */
  destroy(discard?: boolean): void;
}

/**
 * The server URL for a room (y-websocket joins it with the room name). The
 * real one is the page's own origin, authenticated by the session cookie. In
 * mock mode (VITE_MOCK) it is a local y-websocket server, VITE_DOC_WS.
 */
export function roomServerUrl(): string {
  if (import.meta.env.VITE_MOCK === "1")
    // e2e: each worker's room port arrives as window.__OA_DOC_WS.
    return (
      (window as unknown as { __OA_DOC_WS?: string }).__OA_DOC_WS ||
      import.meta.env.VITE_DOC_WS ||
      "ws://localhost:1235"
    );
  const proto = location.protocol === "https:" ? "wss" : "ws";
  return `${proto}://${location.host}/api/v1/artifacts`;
}

export const roomName = (artifactId: string) => `${artifactId}/doc`;

/**
 * Which server closes y-websocket reconnects after. Its default treats every
 * 4400-4499 close as final, but the wire spec's 4401 auth_expired means "the
 * cookie re-authorizes: reconnect silently". 4403 and 4404 stop
 * y-websocket's own retry; 1007 and 1013 reconnect (1007 once, see the room),
 * with the provider's backoff. The room itself reconnects after a 4403 that
 * follows a hello (an access change closes every socket, #2490) and after
 * one whose reason is accessChangedCloseReason (authorized just before an
 * access change, #2154), after the wait it names.
 */
export const roomShouldReconnect = (e: {
  code: number;
  reason?: string;
}): boolean =>
  (e.code !== 4403 || retryAfterFromClose(e.reason) !== null) &&
  e.code !== 4404 &&
  e.code !== 1008 &&
  !(e.code === 1007 && e.reason === FORBIDDEN_EDIT_CODE);

const isEmptyYjsUpdate = (u: Uint8Array): boolean =>
  u.byteLength <= 2 && (u.byteLength < 2 || (u[0] === 0 && u[1] === 0));

/**
 * Peeks at a binary y-websocket frame from the server and extracts the sync
 * subtype and payload when it is `MSG_SYNC (0), sub (0|1|2), varUint8Array`.
 */
function readSyncFrame(
  raw: unknown,
): { sub: 0 | 1 | 2; payload: Uint8Array } | null {
  let bytes: Uint8Array;
  if (raw instanceof Uint8Array) bytes = raw;
  else if (raw instanceof ArrayBuffer) bytes = new Uint8Array(raw);
  else if (ArrayBuffer.isView(raw)) {
    bytes = new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength);
  } else return null;
  if (bytes.byteLength < 3 || bytes[0] !== 0) return null;
  const sub = bytes[1];
  if (sub !== 0 && sub !== 1 && sub !== 2) return null;
  let pos = 2;
  let len = 0;
  let mult = 1;
  while (pos < bytes.byteLength) {
    const b = bytes[pos++] as number;
    len += (b & 0x7f) * mult;
    if ((b & 0x80) === 0) break;
    mult *= 128;
    if (mult > 0x10000000) return null;
  }
  if (pos + len !== bytes.byteLength) return null;
  const payload = bytes.slice(pos, pos + len);
  if (sub === 0) {
    try {
      Y.decodeStateVector(payload);
    } catch {
      return null;
    }
  }
  return { sub, payload };
}

/** Signed in unless GET /me answers 401 (a network failure is not a no). */
export async function defaultCheckAuth(): Promise<boolean> {
  try {
    const r = await apiFetch(R.me, { credentials: "same-origin" });
    return r.status !== 401;
  } catch {
    return true;
  }
}

export function defaultProvider(artifactId: string, ydoc: Y.Doc): RoomProvider {
  // disableBc: other tabs sync through the server, so "Saved" means saved.
  return new WebsocketProvider(roomServerUrl(), roomName(artifactId), ydoc, {
    disableBc: true,
    params: { acks: "1", policyClose: "1" },
    shouldReconnect: roomShouldReconnect,
  }) as unknown as RoomProvider;
}

/**
 * One doc room: a Y.Doc and its provider, with batched sends, a saved/saving
 * state and the server's error frames. Framework free so a test can drive it
 * with a fake provider; useDocRoom wraps it for React.
 */
export function createDocRoom(
  makeProvider: (ydoc: Y.Doc) => RoomProvider,
  opts: {
    /** A room that replaces one that hit doc_too_large: starts with that error. */
    error?: string | null;
    /**
     * Called when the room needs a clean rebuild: once when the server rejects
     * an edit as too large (`"doc_too_large"`), or when the user retries after
     * `"bad_frame"` with no unsent local edits (`"bad_frame"`).
     */
    onResync?: (reason?: "doc_too_large" | "bad_frame") => void;
    /** Is the viewer still signed in? (A seam; default: GET /me is not 401.) */
    checkAuth?: () => Promise<boolean>;
    /** Optional per-user offline Yjs IndexedDB persistence (#4270 Slice D2b). */
    offlinePersistence?: OfflineDocPersistenceConfig | null;
  } = {},
): DocRoom {
  const checkAuth = opts.checkAuth ?? defaultCheckAuth;
  const ydoc = new Y.Doc();
  // 0x70000000..0x7fffffff belongs to server-generated agent awareness.
  if (ydoc.clientID >= 0x70000000 && ydoc.clientID <= 0x7fffffff)
    ydoc.clientID += 0x10000000;
  const provider = makeProvider(ydoc);
  const listeners = new Set<() => void>();
  let snapshot: DocSnapshot = {
    status: "connecting",
    synced: !!provider.synced,
    error: opts.error ?? null,
    role: null,
    reason: null,
    bytes: null,
    cap: null,
    version: null,
    ended: null,
    endSaved: null,
    reconnecting: false,
    stalled: false,
  };
  let role: DocSnapshot["role"] = null;
  let reason: DocSnapshot["reason"] = null;
  let bytes: number | null = null;
  let cap: number | null = null;
  let version: number | null = null;
  // error is doc_too_large because hello said the doc is at its cap (not a
  // refused edit): a later hello under the cap clears it.
  let fullFromHello = false;
  let ended: RoomEnd | null = null;
  let endSaved: boolean | null = null;
  let badFrames = 0;
  // After a 4401 (auth_expired at the socket TTL) the cookie re-authorizes the
  // reconnect, unless the session itself ended: then every reconnect is
  // refused before its hello. Until the next hello, each such refusal asks
  // whether we are still signed in (one check at a time).
  let authProbe = false;
  let authChecking = false;
  // Resumed after signing in again: until its hello, a refused reconnect
  // with edits unsent is save_failed (not another logged-out).
  let resuming = false;
  // Some hello gave this tab role edit (so it may hold edits of its own).
  let hadEdit = false;
  // Resumed with nothing unsent and refused: see DocSnapshot.reconnecting.
  let reconnecting = false;
  let stalled = false;
  // Separate the generic delay from the auth-resume notice/timer. Both use
  // the existing snapshot flag, without changing authentication transitions.
  let connectionDelayed = false;
  let connectionDelayTimer: ReturnType<typeof setTimeout> | undefined;
  const clearConnectionDelay = () => {
    clearTimeout(connectionDelayTimer);
    connectionDelayTimer = undefined;
    connectionDelayed = false;
  };
  let stallTimer: ReturnType<typeof setTimeout> | undefined;
  const clearReconnecting = () => {
    reconnecting = false;
    stalled = false;
    clearTimeout(stallTimer);
    stallTimer = undefined;
  };
  // A bare 4403 after a hello: the room closes every socket on any access
  // change (#2490), so reconnect to re-authorize. Set until the next hello; a
  // socket that closes before one meanwhile means access really went.
  let probing = false;
  // Sockets that got a hello (the room accepted them).
  const welcomed = new WeakSet<object>();
  // 1013: how many busy closes in a row, the pending reconnect, and the timer
  // that forgives them once a connection has stayed up.
  let busyCloses = 0;
  let busyTimer: ReturnType<typeof setTimeout> | undefined;
  let stableTimer: ReturnType<typeof setTimeout> | undefined;
  let badFrameStableTimer: ReturnType<typeof setTimeout> | undefined;
  // True after a 1007 rejection or bad_frame retry until the room stays synced
  // cleanly for BUSY_STABLE_MS (or an ACK / server SV confirms all dirty work).
  let confirmingRetry = false;
  const armBadFrameReset = () => {
    clearTimeout(badFrameStableTimer);
    if (connected && synced) {
      badFrameStableTimer = setTimeout(() => {
        badFrames = 0;
        confirmingRetry = false;
        if (awaitingAcks === 0) {
          unackedLocal = false;
          unconfirmedOfflineLocal = false;
          dirtyLocalDiff = null;
          if (
            pendingHydratedDiff === null &&
            unacknowledgedHydratedDiff === null
          ) {
            dirtyHydratedDiff = null;
          }
        }
        publish();
      }, BUSY_STABLE_MS);
    }
  };
  const versionListeners = new Set<(e: VersionEvent) => void>();
  const agentEditListeners = new Set<(e: AgentEditEvent) => void>();

  let connected = !!provider.wsconnected;
  let sawDisconnect = false;
  let synced = !!provider.synced;
  // Local updates written but not yet sent, and sent but not yet drained.
  let buffer: Uint8Array | null = null;
  let draining = false;
  let updateAcks = false;
  let awaitingAcks = 0;
  let unackedLocal = false;
  // Local edits written while offline or before sync (sent via SYNC_STEP2 on
  // reconnect, which receives no update_ack): tracked independently until the
  // server confirms them via SYNC_STEP1/initial frames or BUSY_STABLE_MS.
  let dirtyLocalDiff: Uint8Array | null = null;
  let unconfirmedOfflineLocal = false;
  let unsent = false;
  let batchTimer: ReturnType<typeof setTimeout> | undefined;
  let drainTimer: ReturnType<typeof setTimeout> | undefined;
  let error: string | null = opts.error ?? null;
  // A replacement room never asks for another replacement.
  let resynced = !!opts.error;
  let destroyed = false;

  const hasPendingWrites = (): boolean =>
    Boolean(
      buffer ||
        draining ||
        unsent ||
        awaitingAcks > 0 ||
        (dirtyHydratedDiff !== null &&
          (updateAcks || confirmingRetry || badFrames > 0)) ||
        (unconfirmedOfflineLocal &&
          (updateAcks || confirmingRetry || badFrames > 0)) ||
        (unackedLocal && (updateAcks || confirmingRetry || badFrames > 0)),
    );
  const compute = (): DocStatus => {
    if (!connected) return sawDisconnect ? "offline" : "connecting";
    return synced && !buffer && !draining && !unsent && awaitingAcks === 0
      ? "saved"
      : "saving";
  };
  const publish = () => {
    const next: DocSnapshot = {
      status: compute(),
      pendingWrites: hasPendingWrites() ? true : undefined,
      synced,
      error,
      role,
      reason,
      bytes,
      cap,
      version,
      ended,
      endSaved,
      reconnecting,
      stalled: stalled || connectionDelayed,
    };
    if (
      (Object.keys(next) as (keyof DocSnapshot)[]).every(
        (k) => next[k] === snapshot[k],
      )
    )
      return;
    snapshot = next;
    for (const l of [...listeners]) l();
  };

  // Doc updates: merge for updateBatchMs (default UPDATE_BATCH_MS, or the
  // server's hello.throttle.updateMs on Workers Free), then hand to y-websocket.
  let updateBatchMs = UPDATE_BATCH_MS;
  let awarenessMs = AWARENESS_MS;
  const sendUpdate = provider._updateHandler;
  const onUpdate = (update: Uint8Array, origin: unknown) => {
    if (origin === provider || origin === OFFLINE_CACHE_ORIGIN) return;
    buffer = buffer ? Y.mergeUpdates([buffer, update]) : update;
    batchTimer ??= setTimeout(flushUpdates, updateBatchMs);
    publish();
  };
  const pollDrain = () => {
    drainTimer = undefined;
    if (!connected) {
      // Written while offline: reconnecting and syncing sends it.
      draining = false;
      unsent = true;
      unconfirmedOfflineLocal = true;
    } else if ((provider.ws?.bufferedAmount ?? 0) > 0) {
      drainTimer = setTimeout(pollDrain, DRAIN_POLL_MS);
      return;
    } else {
      draining = false;
    }
    publish();
  };
  function flushUpdates() {
    batchTimer = undefined;
    const update = buffer;
    buffer = null;
    if (update) {
      if (connected && synced) {
        if (updateAcks) awaitingAcks++;
        unackedLocal = true;
        sendUpdate?.(update, null);
        draining = true;
        clearTimeout(drainTimer);
        drainTimer = setTimeout(pollDrain, DRAIN_POLL_MS);
        if (!updateAcks && badFrames === 0 && !confirmingRetry) {
          armBadFrameReset();
        }
      } else {
        // Offline or not yet synced: y-websocket's SYNC_STEP2 sends it on
        // reconnect (without update_ack), so preserve confirmation tracking
        // independently of `unsent` until server SV/frames or stable sync.
        dirtyLocalDiff = dirtyLocalDiff
          ? Y.mergeUpdates([dirtyLocalDiff, update])
          : update;
        unconfirmedOfflineLocal = true;
        unsent = true;
        sendUpdate?.(update, null);
      }
    }
    publish();
  }
  // Ours replaces the handler y-websocket registered on the doc.
  if (sendUpdate) ydoc.off("update", sendUpdate as never);
  ydoc.on("update", onUpdate);

  // Cursor updates: one send per AWARENESS_MS carrying every changed client.
  const sendAwareness = provider._awarenessUpdateHandler;
  let awarenessTimer: ReturnType<typeof setTimeout> | undefined;
  let lastAwareness = 0;
  const changed = new Set<number>();
  const flushAwareness = () => {
    awarenessTimer = undefined;
    if (changed.size === 0) return;
    const updated = [...changed];
    changed.clear();
    lastAwareness = Date.now();
    sendAwareness?.({ added: [], updated, removed: [] }, null);
  };
  const onAwareness = (
    c: { added: number[]; updated: number[]; removed: number[] },
    origin: unknown,
  ) => {
    // Only our own state goes out; remote states arrived from the server.
    if (origin === provider) return;
    for (const id of [...c.added, ...c.updated, ...c.removed]) {
      if (id === ydoc.clientID) changed.add(id);
    }
    if (changed.size === 0 || awarenessTimer) return;
    const wait = lastAwareness + awarenessMs - Date.now();
    // Leading edge: send now if the last send was long enough ago.
    if (wait <= 0) flushAwareness();
    else awarenessTimer = setTimeout(flushAwareness, wait);
  };
  if (sendAwareness) provider.awareness.off("update", sendAwareness as never);
  provider.awareness.on("update", onAwareness);

  let persistence: OfflineDocPersistenceHandle | null = null;
  let boundUserId: string | null = null;
  let lastServerSv: Uint8Array | null = null;
  let initialServerUpdates: Uint8Array[] = [];
  let pendingHydratedDiff: Uint8Array | null = null;
  // Cache replay is dirty until its ordered storage ACK. A sync exchange
  // after reconnect is not an acknowledgment of the interrupted send.
  let unacknowledgedHydratedDiff: Uint8Array | null = null;
  // Independent tracker of hydrated offline edits that have NOT yet been
  // confirmed saved (by storage ACK, server state/delete-set match, or stable
  // sync without ACK support). Survives replay-queue clears on 1007 so Retry
  // never destroys the only remaining in-memory Y.Doc containing offline edits.
  let dirtyHydratedDiff: Uint8Array | null = null;
  let hydratedAckPosition = 0;
  const trimHydratedDiff = (
    diff: Uint8Array,
    serverUpdates?: readonly Uint8Array[],
  ): Uint8Array | null => {
    let trimmed = diff;
    if (lastServerSv) {
      try {
        trimmed = Y.diffUpdate(diff, lastServerSv);
      } catch {
        // Keep original diff if state-vector diffing fails.
      }
    }
    if (isEmptyYjsUpdate(trimmed)) return null;
    if (serverUpdates && serverUpdates.length > 0) {
      const probe = new Y.Doc({ gc: true });
      try {
        probe.transact(() => {
          for (const u of serverUpdates) Y.applyUpdate(probe, u);
        });
        const deltas: Uint8Array[] = [];
        const capture = (delta: Uint8Array) => deltas.push(delta);
        probe.on("update", capture);
        try {
          Y.applyUpdate(probe, trimmed);
        } finally {
          probe.off("update", capture);
        }
        if (
          probe.store.pendingStructs === null &&
          probe.store.pendingDs === null
        ) {
          if (deltas.length === 0) return null;
          trimmed =
            deltas.length === 1
              ? (deltas[0] as Uint8Array)
              : Y.mergeUpdates(deltas);
        }
      } catch {
        // Keep SV-trimmed diff if probe replay fails.
      } finally {
        probe.destroy();
      }
    }
    return isEmptyYjsUpdate(trimmed) ? null : trimmed;
  };
  const sendHydratedDiff = (
    diff: Uint8Array,
    serverUpdates?: readonly Uint8Array[],
  ): boolean => {
    const trimmed = trimHydratedDiff(diff, serverUpdates);
    if (!trimmed) {
      if (pendingHydratedDiff === null && unacknowledgedHydratedDiff === null) {
        dirtyHydratedDiff = null;
      }
      unsent =
        pendingHydratedDiff !== null || unacknowledgedHydratedDiff !== null;
      return false;
    }
    if (updateAcks) {
      awaitingAcks++;
      hydratedAckPosition = awaitingAcks;
      unacknowledgedHydratedDiff = unacknowledgedHydratedDiff
        ? Y.mergeUpdates([unacknowledgedHydratedDiff, trimmed])
        : trimmed;
    }
    sendUpdate?.(trimmed, null);
    return true;
  };
  const purgeOfflineCache = () => {
    void persistence?.purge();
  };
  const shouldPurgeOnEnd = (why: RoomEnd): boolean =>
    why === "access_removed" ||
    why === "not_found" ||
    why === "bad_frame" ||
    (why === "signed_out" && endSaved === true);
  const bindOfflinePersistence = (
    cfg: OfflineDocPersistenceConfig,
  ): (() => void) => {
    if (destroyed) return () => {};
    if (boundUserId !== null && boundUserId !== cfg.userId) {
      // Never re-key an existing Y.Doc to a different authenticated user.
      persistence?.destroy(true);
      persistence = null;
      return () => {};
    }
    boundUserId = cfg.userId;
    persistence?.destroy(false);
    const handle = attachOfflineDocPersistence(ydoc, {
      userId: cfg.userId,
      artifactId: cfg.artifactId,
      storage: cfg.storage,
      onHydrated: (diff, meta) => {
        if (
          destroyed ||
          ended ||
          !diff ||
          isEmptyYjsUpdate(diff) ||
          role === "read"
        ) {
          return;
        }
        const effective = lastServerSv ? trimHydratedDiff(diff) : diff;
        if (!effective) return;
        dirtyHydratedDiff = dirtyHydratedDiff
          ? Y.mergeUpdates([dirtyHydratedDiff, effective])
          : effective;
        unsent = true;
        if (
          connected &&
          role !== null &&
          (synced || lastServerSv !== null || meta?.hadPriorState)
        ) {
          const sent = sendHydratedDiff(effective);
          if (synced) {
            unsent = unacknowledgedHydratedDiff !== null;
            if (sent && (provider.ws?.bufferedAmount ?? 0) > 0) {
              draining = true;
              clearTimeout(drainTimer);
              drainTimer = setTimeout(pollDrain, DRAIN_POLL_MS);
            }
          }
        } else {
          pendingHydratedDiff = pendingHydratedDiff
            ? Y.mergeUpdates([pendingHydratedDiff, effective])
            : effective;
        }
        publish();
      },
    });
    persistence = handle;
    return () => {
      if (persistence === handle) {
        persistence = null;
      }
      handle.destroy(false);
    };
  };
  if (opts.offlinePersistence) {
    bindOfflinePersistence(opts.offlinePersistence);
  }

  // Server error frames are JSON text; y-websocket would parse them as binary.
  const wrapped = new WeakSet<object>();
  const watchSocket = () => {
    const ws = provider.ws;
    if (!ws || wrapped.has(ws)) return;
    wrapped.add(ws);
    const binary = ws.onmessage;
    // Close codes from the room (wire spec): 4401 auth_expired is the cookie
    // re-authorizing, so y-websocket's own reconnect is right; 4404 ends it;
    // 4403 reconnects once to re-check access (see probing); 1007 gets one
    // resync; 1013 waits its own growing delay.
    ws.addEventListener?.("close", (ev) => {
      if (destroyed) return;
      const stop = (why: RoomEnd) => {
        clearConnectionDelay();
        ended = why;
        if (shouldPurgeOnEnd(why)) {
          purgeOfflineCache();
        }
        provider.disconnect?.();
        publish();
      };
      const retry = ev.code === 4403 ? retryAfterFromClose(ev.reason) : null;
      if (retry !== null) {
        // Opened just as access changed (#2154): re-authorize after the wait.
        provider.disconnect?.();
        clearTimeout(busyTimer);
        busyTimer = setTimeout(() => {
          if (!destroyed) provider.connect?.();
        }, retry);
      } else if (ev.code === 4404) stop("not_found");
      else if (ev.code === 4401) {
        // The reconnect (y-websocket's) re-authorizes with the cookie.
        clearConnectionDelay();
        authProbe = true;
      } else if (authProbe && !welcomed.has(ws)) {
        if (!authChecking) {
          authChecking = true;
          void checkAuth()
            .then((signedIn) => {
              if (destroyed || !authProbe || ended) return;
              // Pending: buffered, draining or written offline.
              const pending = !!(buffer || draining || unsent);
              if (!signedIn) {
                clearReconnecting();
                endSaved = !pending;
                stop("signed_out");
              } else if (resuming) {
                // Signed in, and still the room will not take us.
                resuming = false;
                if (pending) stop("save_failed");
                else if (!reconnecting) {
                  // Nothing to lose: keep retrying (y-websocket's backoff),
                  // say so, and after STALLED_MS add the quiet line.
                  reconnecting = true;
                  stallTimer = setTimeout(() => {
                    if (destroyed || !reconnecting) return;
                    stalled = true;
                    publish();
                  }, STALLED_MS);
                  publish();
                }
              }
            })
            .finally(() => {
              authChecking = false;
            });
        }
      } else if (probing && !welcomed.has(ws)) {
        // The reconnect after a 4403 was refused (a browser sees 1006 for the
        // route's 404) or closed again before its hello: access is gone.
        stop("access_removed");
      } else if (ev.code === 4403) {
        if (!welcomed.has(ws)) stop("access_removed");
        else {
          // Every socket closes on any access change (a share removed, the
          // visibility changed): reconnect; the room says whether we may stay.
          probing = true;
          provider.disconnect?.();
          clearTimeout(busyTimer);
          busyTimer = setTimeout(() => {
            if (!destroyed) provider.connect?.();
          }, ACCESS_RECHECK_MS);
        }
      } else if (ev.code === 1013) {
        // Take over from y-websocket's backoff (disconnect() stops its retry).
        provider.disconnect?.();
        clearTimeout(busyTimer);
        busyTimer = setTimeout(
          () => {
            if (!destroyed) provider.connect?.();
          },
          busyDelay(busyCloses++, jitterSource),
        );
      } else if (
        ev.code === 1008 ||
        (ev.code === 1007 && ev.reason === FORBIDDEN_EDIT_CODE)
      ) {
        // Policy violation (Commenter ACL): never poison badFrames or loop.
        clearConnectionDelay();
        error = FORBIDDEN_EDIT_CODE;
        fullFromHello = false;
        provider.disconnect?.();
        publish();
      } else if (ev.code === 1007) {
        // Drop the cached replay queue so reconnect relies on clean
        // SYNC_STEP1/SYNC_STEP2 diffing instead of re-sending a rejected frame,
        // while keeping `dirtyHydratedDiff` intact until the server confirms
        // the offline work is saved.
        pendingHydratedDiff = null;
        unacknowledgedHydratedDiff = null;
        hydratedAckPosition = 0;
        confirmingRetry = true;
        const hasLocalUnsent = !!(
          buffer ||
          draining ||
          awaitingAcks > 0 ||
          unackedLocal ||
          unconfirmedOfflineLocal ||
          dirtyHydratedDiff !== null ||
          unsent
        );
        if (++badFrames > 1) {
          endSaved = !hasLocalUnsent;
          stop("bad_frame");
        } else {
          provider.disconnect?.();
          clearTimeout(busyTimer);
          busyTimer = setTimeout(() => {
            if (!destroyed) provider.connect?.();
          }, BAD_FRAME_RETRY_MS);
          publish();
        }
      } else if (
        ev.code === 1006 &&
        !welcomed.has(ws) &&
        !ended &&
        !connectionDelayed &&
        connectionDelayTimer === undefined
      ) {
        // A browser hides failed-upgrade HTTP status. Explain the delay,
        // without claiming 429, inventing a countdown or changing retries.
        connectionDelayTimer = setTimeout(() => {
          connectionDelayTimer = undefined;
          if (
            destroyed ||
            ended ||
            synced ||
            authProbe ||
            probing ||
            reconnecting
          )
            return;
          connectionDelayed = true;
          publish();
        }, STALLED_MS);
      }
    });
    ws.onmessage = (e) => {
      if (typeof e.data !== "string") {
        const parsed = readSyncFrame(e.data);
        if (parsed) {
          if (parsed.sub === 0) {
            lastServerSv = parsed.payload;
          } else if (
            !synced &&
            (pendingHydratedDiff !== null ||
              dirtyHydratedDiff !== null ||
              dirtyLocalDiff !== null)
          ) {
            initialServerUpdates.push(parsed.payload);
          }
        }
        return binary?.(e);
      }
      try {
        const frame = JSON.parse(e.data) as {
          type?: string;
          code?: unknown;
          role?: unknown;
          reason?: unknown;
          bytes?: unknown;
          cap?: unknown;
          version?: unknown;
          from?: unknown;
          throttle?: unknown;
          updateAcks?: unknown;
        };
        if (frame.type === "hello") {
          welcomed.add(ws);
          updateAcks = frame.updateAcks === true;
          if (
            frame.throttle &&
            typeof frame.throttle === "object" &&
            !Array.isArray(frame.throttle)
          ) {
            const t = frame.throttle as {
              updateMs?: unknown;
              awarenessMs?: unknown;
            };
            if (
              typeof t.updateMs === "number" &&
              Number.isFinite(t.updateMs) &&
              t.updateMs > 0
            )
              updateBatchMs = t.updateMs;
            if (
              typeof t.awarenessMs === "number" &&
              Number.isFinite(t.awarenessMs) &&
              t.awarenessMs > 0
            )
              awarenessMs = t.awarenessMs;
          }
          probing = false;
          authProbe = false;
          resuming = false;
          clearConnectionDelay();
          clearReconnecting();
          // The first frame: the role comes from the server only.
          role =
            frame.role === "edit"
              ? "edit"
              : frame.role === "suggest"
                ? "suggest"
                : "read";
          // Admitted read after this tab could edit, with edits unsent: the
          // room will drop them, so never say Saved. Logged out on a team or
          // public doc (the route admits it read, #2490), or access changed.
          if (
            role === "read" &&
            hadEdit &&
            !ended &&
            (buffer || draining || unsent)
          ) {
            if (buffer || draining) unsent = true;
            void checkAuth().then((signedIn) => {
              if (destroyed || ended) return;
              if (!signedIn) {
                endSaved = false;
                endRoom("signed_out");
              } else endRoom("save_failed");
            });
          }
          if (role === "edit" || role === "suggest") {
            hadEdit = true;
            if (pendingHydratedDiff && connected && synced && !ended) {
              const queued = pendingHydratedDiff;
              pendingHydratedDiff = null;
              const serverFrames = initialServerUpdates;
              initialServerUpdates = [];
              const sent = sendHydratedDiff(queued, serverFrames);
              unsent = unacknowledgedHydratedDiff !== null;
              if (sent && (provider.ws?.bufferedAmount ?? 0) > 0) {
                draining = true;
                clearTimeout(drainTimer);
                drainTimer = setTimeout(pollDrain, DRAIN_POLL_MS);
              }
            }
          } else {
            pendingHydratedDiff = null;
            if (!hadEdit) dirtyHydratedDiff = null;
          }
          reason =
            frame.reason === "room_full" || frame.reason === "access"
              ? frame.reason
              : null;
          bytes = typeof frame.bytes === "number" ? frame.bytes : null;
          cap = typeof frame.cap === "number" ? frame.cap : null;
          if (
            typeof frame.version === "number" &&
            Number.isSafeInteger(frame.version) &&
            frame.version >= 0
          )
            version = frame.version;
          // At the cap the room refuses every edit: the doc-full state,
          // without a resync (no edit was refused, the Y.Doc is the server's).
          const atCap = bytes !== null && cap !== null && bytes >= cap;
          if (atCap && error === null) {
            error = DOC_TOO_LARGE_CODE;
            fullFromHello = true;
          } else if (!atCap && fullFromHello) {
            error = null;
            fullFromHello = false;
          } else if (error === FORBIDDEN_EDIT_CODE) {
            error = null;
          }
          publish();
        }
        if (frame.type === "update_ack") {
          awaitingAcks = Math.max(0, awaitingAcks - 1);
          if (awaitingAcks === 0) {
            unackedLocal = false;
            confirmingRetry = false;
          }
          if (hydratedAckPosition > 0 && --hydratedAckPosition === 0) {
            unacknowledgedHydratedDiff = null;
            dirtyHydratedDiff = pendingHydratedDiff;
            unsent = pendingHydratedDiff !== null;
          }
          publish();
        }
        if (frame.type === "saved" && typeof frame.version === "number") {
          const f = frame as {
            version: number;
            name?: unknown;
            auto?: unknown;
          };
          for (const l of [...versionListeners])
            l({
              kind: "saved",
              version: f.version,
              ...(typeof f.name === "string" && f.name ? { name: f.name } : {}),
              auto: f.auto === true,
            });
        }
        if (
          frame.type === "restored" &&
          typeof frame.version === "number" &&
          typeof frame.from === "number"
        )
          for (const l of [...versionListeners])
            l({ kind: "restored", from: frame.from, version: frame.version });
        if (
          frame.type === "agent_edit" &&
          typeof frame.from === "string" &&
          typeof (frame as { to?: unknown }).to === "string"
        ) {
          const f = frame as {
            from: string;
            to: string;
            agent?: AgentEditEvent["agent"];
          };
          for (const l of [...agentEditListeners])
            l({
              agent: f.agent ?? { kind: "agent" },
              from: f.from,
              to: f.to,
            });
        }
        if (frame.type === "error" && awaitingAcks > 0) {
          awaitingAcks = 0;
          hydratedAckPosition = 0;
          if (frame.code === "rate_limited" || frame.code === "bad_update")
            publish();
        }
        // rate_limited and bad_update (#2154) come just before a 1013 or 1007
        // close, which the close handler answers; they say nothing themselves.
        if (
          frame.type === "error" &&
          frame.code !== "rate_limited" &&
          frame.code !== "bad_update"
        ) {
          error = typeof frame.code === "string" ? frame.code : "error";
          fullFromHello = false;
          if (error === DOC_TOO_LARGE_CODE) {
            if (unacknowledgedHydratedDiff || pendingHydratedDiff)
              unsent = false;
            unacknowledgedHydratedDiff = null;
            pendingHydratedDiff = null;
            dirtyHydratedDiff = null;
            dirtyLocalDiff = null;
            unconfirmedOfflineLocal = false;
          }
          publish();
          // The rejected edit is still in this Y.Doc: ask for a fresh room
          // (once). The editor is read-only meanwhile and after.
          if (error === DOC_TOO_LARGE_CODE && !resynced) {
            resynced = true;
            purgeOfflineCache();
            setTimeout(() => {
              if (!destroyed) opts.onResync?.("doc_too_large");
            }, 0);
          }
        }
      } catch {
        // Not JSON: ignore.
      }
    };
  };

  const onStatus = ({ status }: { status: string }) => {
    if (status === "connected") {
      clearTimeout(busyTimer);
      busyTimer = undefined;
      connected = true;
      // Up for BUSY_STABLE_MS: the room is not busy any more.
      clearTimeout(stableTimer);
      stableTimer = setTimeout(() => {
        busyCloses = 0;
      }, BUSY_STABLE_MS);
      armBadFrameReset();
    } else if (status === "disconnected") {
      clearTimeout(stableTimer);
      clearTimeout(badFrameStableTimer);
      connected = false;
      lastServerSv = null;
      initialServerUpdates = [];
      sawDisconnect = true;
      awaitingAcks = 0;
      hydratedAckPosition = 0;
      if (unacknowledgedHydratedDiff) {
        pendingHydratedDiff = pendingHydratedDiff
          ? Y.mergeUpdates([pendingHydratedDiff, unacknowledgedHydratedDiff])
          : unacknowledgedHydratedDiff;
        unacknowledgedHydratedDiff = null;
        unsent = true;
      }
      synced = false;
    }
    watchSocket();
    publish();
  };
  const onSync = (state: boolean) => {
    synced = state;
    if (state) {
      clearConnectionDelay();
      armBadFrameReset();
    } else {
      clearTimeout(badFrameStableTimer);
    }
    // The sync exchange sends everything written while away, but only an
    // edit socket's edits are kept: a read socket's are dropped by the room
    // (#2490), so they are still unsent.
    if (state && connected) {
      const serverFrames = initialServerUpdates;
      initialServerUpdates = [];
      if (
        dirtyHydratedDiff &&
        (lastServerSv !== null || serverFrames.length > 0)
      ) {
        dirtyHydratedDiff = trimHydratedDiff(dirtyHydratedDiff, serverFrames);
      }
      if (
        dirtyLocalDiff &&
        (lastServerSv !== null || serverFrames.length > 0)
      ) {
        dirtyLocalDiff = trimHydratedDiff(dirtyLocalDiff, serverFrames);
        if (dirtyLocalDiff === null) unconfirmedOfflineLocal = false;
      }
      if (role !== "read") {
        if (
          pendingHydratedDiff &&
          !ended &&
          (role === "edit" || role === "suggest")
        ) {
          const queued = pendingHydratedDiff;
          pendingHydratedDiff = null;
          const sent = sendHydratedDiff(queued, serverFrames);
          if (sent && (provider.ws?.bufferedAmount ?? 0) > 0) {
            draining = true;
            clearTimeout(drainTimer);
            drainTimer = setTimeout(pollDrain, DRAIN_POLL_MS);
          }
        }
        unsent =
          pendingHydratedDiff !== null || unacknowledgedHydratedDiff !== null;
        if (
          awaitingAcks === 0 &&
          badFrames === 0 &&
          !confirmingRetry &&
          !unconfirmedOfflineLocal
        ) {
          unackedLocal = false;
        }
      } else if (!hadEdit) {
        pendingHydratedDiff = null;
        dirtyHydratedDiff = null;
        dirtyLocalDiff = null;
        unconfirmedOfflineLocal = false;
        unsent = false;
      }
    }
    publish();
  };
  // Signed in again: reopen the socket. The sync exchange sends what the
  // room lacks, so edits written before the cut (kept in this Y.Doc) arrive.
  // Stops for good (the socket's close handler has its own stop).
  function endRoom(why: RoomEnd) {
    clearConnectionDelay();
    ended = why;
    if (shouldPurgeOnEnd(why)) {
      purgeOfflineCache();
    }
    provider.disconnect?.();
    publish();
  }
  function resume() {
    ended = null;
    endSaved = null;
    badFrames = 0;
    resuming = true;
    authProbe = true;
    publish();
    provider.connect?.();
  }
  provider.on("status", onStatus);
  provider.on("sync", onSync);
  watchSocket();

  return {
    ydoc,
    provider,
    subscribe(cb) {
      listeners.add(cb);
      return () => listeners.delete(cb);
    },
    getSnapshot: () => snapshot,
    onVersion(cb) {
      versionListeners.add(cb);
      return () => versionListeners.delete(cb);
    },
    onAgentEdit(cb) {
      agentEditListeners.add(cb);
      return () => agentEditListeners.delete(cb);
    },
    attachOfflinePersistence: bindOfflinePersistence,
    reconnect() {
      if (destroyed) return;
      if (ended === "signed_out" || ended === "save_failed") {
        resume();
        return;
      }
      if (ended === "bad_frame") {
        // When nothing local or hydrated is unsent, rebuild a clean room
        // (fresh Y.Doc + socket) so recovery works in-place without a full page
        // reload. When unsent local or offline edits exist, keep this Y.Doc
        // intact and reconnect so unsent work is never silently lost.
        const hasUnsavedWork =
          endSaved === false ||
          dirtyHydratedDiff !== null ||
          unconfirmedOfflineLocal ||
          unackedLocal;
        if (!hasUnsavedWork && opts.onResync) {
          opts.onResync("bad_frame");
          return;
        }
        ended = null;
        endSaved = null;
        badFrames = 0;
        confirmingRetry = hasUnsavedWork;
        pendingHydratedDiff = null;
        unacknowledgedHydratedDiff = null;
        publish();
        provider.disconnect?.();
        provider.connect?.();
        return;
      }
      ended = null;
      endSaved = null;
      badFrames = 0;
      publish();
      provider.disconnect?.();
      provider.connect?.();
    },
    recheckAuth() {
      if (destroyed || ended !== "signed_out" || authChecking) return;
      authChecking = true;
      void checkAuth()
        .then((signedIn) => {
          if (signedIn && ended === "signed_out" && !destroyed) resume();
        })
        .finally(() => {
          authChecking = false;
        });
    },
    destroy(discard = false) {
      destroyed = true;
      clearTimeout(connectionDelayTimer);
      clearTimeout(stallTimer);
      clearTimeout(batchTimer);
      clearTimeout(drainTimer);
      clearTimeout(busyTimer);
      clearTimeout(stableTimer);
      clearTimeout(badFrameStableTimer);
      // Send what is still waiting, then leave (unless it is being thrown away).
      if (buffer && !discard) sendUpdate?.(buffer, null);
      buffer = null;
      provider.awareness.off("update", onAwareness);
      provider.awareness.setLocalState(null);
      clearTimeout(awarenessTimer);
      sendAwareness?.(
        { added: [], updated: [], removed: [ydoc.clientID] },
        null,
      );
      ydoc.off("update", onUpdate);
      provider.off("status", onStatus);
      provider.off("sync", onSync);
      listeners.clear();
      versionListeners.clear();
      persistence?.destroy(discard);
      persistence = null;
      initialServerUpdates = [];
      pendingHydratedDiff = null;
      unacknowledgedHydratedDiff = null;
      dirtyHydratedDiff = null;
      dirtyLocalDiff = null;
      unconfirmedOfflineLocal = false;
      provider.destroy();
      ydoc.destroy();
    },
  };
}

const IDLE: DocSnapshot = {
  status: "connecting",
  synced: false,
  error: null,
  role: null,
  reason: null,
  bytes: null,
  cap: null,
  version: null,
  ended: null,
  endSaved: null,
  reconnecting: false,
  stalled: false,
};
const none = () => () => {};

/** The room for an artifact: created on mount, destroyed on unmount. */
export function useDocRoom(
  artifactId: string,
  makeProvider: (
    artifactId: string,
    ydoc: Y.Doc,
  ) => RoomProvider = defaultProvider,
  checkAuth?: () => Promise<boolean>,
): { room: DocRoom | null } & DocSnapshot {
  const [room, setRoom] = useState<DocRoom | null>(null);
  const offlineSyncEnabled = useFlag(DESKTOP_LOCAL_SYNC_FLAG);
  const viewerId = useMePassiveQuery().data?.user?.id ?? null;
  const prevViewerRef = useRef<string | null>(null);
  const roomEpochRef = useRef(0);
  if (
    viewerId !== null &&
    prevViewerRef.current !== null &&
    viewerId !== prevViewerRef.current
  ) {
    roomEpochRef.current += 1;
  }
  if (viewerId !== null) {
    prevViewerRef.current = viewerId;
  }
  const roomEpoch = roomEpochRef.current;
  // biome-ignore lint/correctness/useExhaustiveDependencies: makeProvider and checkAuth are stable seams; roomEpoch forces recreation on user switch.
  useEffect(() => {
    let current: DocRoom;
    const open = (error?: string | null) => {
      current = createDocRoom((ydoc) => makeProvider(artifactId, ydoc), {
        error,
        checkAuth,
        onResync: (reason) => {
          // doc_too_large: the rejected edit is in the local Y.Doc. Rebuild
          // the room (Y.Doc and provider; the editor rebinds to it) so local
          // state is what the server holds. It stays read-only.
          // bad_frame (with no unsent local edits): rebuild a fresh Y.Doc and
          // provider in-place so the tab recovers without a full page reload.
          const old = current;
          open(reason === "bad_frame" ? null : DOC_TOO_LARGE_CODE);
          old.destroy(true);
        },
      });
      setRoom(current);
    };
    open();
    return () => {
      current.destroy();
      setRoom(null);
    };
  }, [artifactId, roomEpoch]);
  useEffect(() => {
    if (!room || !offlineSyncEnabled || !viewerId) return;
    return room.attachOfflinePersistence({ userId: viewerId, artifactId });
  }, [room, artifactId, offlineSyncEnabled, viewerId]);
  const snap = useSyncExternalStore(
    room ? room.subscribe : none,
    room ? room.getSnapshot : () => IDLE,
  );
  return { room, ...snap };
}
