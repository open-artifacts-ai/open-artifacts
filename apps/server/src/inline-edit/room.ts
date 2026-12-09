import {
  accessChangedCloseReason,
  INLINE_EDIT_COLLAB_COLORS,
  INLINE_EDIT_LIMITS,
  INLINE_EDIT_ROOM_LIMITS,
  InlineEditClientMessageSchema,
  type InlineEditEditorPresence,
  type InlineEditInput,
  type InlineEditLiveLeaf,
  type InlineEditLocator,
  type InlineEditPatch,
  type InlineEditResult,
  type InlineEditServerMessage,
  inlineEditRoomLeafKey,
  newId,
} from "@oa/shared";
import { ApiError } from "../http/errors.js";
import { logError } from "../log.js";
import { SKEW_MS } from "../runtime/presence.js";

/** Hibernation WebSocket tag for all inline-edit room sockets (#4143 Slice 3). */
export const INLINE_EDIT_TAG = "ie";
/** Trusted internal header carrying the artifact's verified currentVersion on WS connect. */
export const INLINE_EDIT_VERSION_HEADER = "X-OA-Inline-Edit-Version";
/** Trusted internal header carrying the verified caller profile JSON on WS connect. */
export const INLINE_EDIT_USER_HEADER = "X-OA-Inline-Edit-User";
/** Trusted internal header carrying the current version's canonical bundle state hash on WS connect. */
export const INLINE_EDIT_CONTENT_HASH_HEADER = "X-OA-Inline-Edit-Content-Hash";

const ROOM_STATE_KV_KEY = "ie:room";
const LIVE_LEAVES_KV_KEY = "ie:leaves";
const STALE_RETRY_MARGIN_MS = 250;
const RATE_WINDOW_MS = 1_000;
const encoder = new TextEncoder();

export interface InlineEditConnectUser {
  userId: string;
  displayName: string;
  initials: string;
}

/** Per-socket hibernation metadata (shares `t` with ArtifactRuntime SocketMeta for TTL alarm). */
export interface InlineEditSocketMeta {
  kind: "ie";
  t: number;
  authzAt?: number;
  /** Set when another editor reloaded & reset a conflicted room to a newer version. */
  stale?: boolean;
  editorKey: string;
  userId: string;
  displayName: string;
  initials: string;
  color: string;
  focusedLeafId: string | null;
  focusedLocator: InlineEditLocator | null;
}

interface StoredRoomState {
  baseVersion: number;
  baseContentHash?: string | null;
  editSessionId: string;
  sessionUserId: string | null;
  lastEditorUserId: string | null;
  flushDueAt: number | null;
  conflictVersion: number | null;
  conflictContentHash?: string | null;
  hasEditedInRoom: boolean;
}

interface StoredLiveLeaf extends InlineEditLiveLeaf {
  updatedByUserId: string;
  /** Latest accepted clientSeq per editorKey reflected in this leaf's text. */
  clientSeqs?: Record<string, number>;
  /** Locator for the first edit arriving while this leaf is in an in-flight flush. */
  afterFlushLocator?: InlineEditLocator;
  /** Host timestamp when this leaf was last written (used to order legacy key merges). */
  updatedAt?: number;
}

function mergeLeafClientSeqs(
  a?: Record<string, number>,
  b?: Record<string, number>,
): Record<string, number> | undefined {
  if (!a && !b) return undefined;
  const out: Record<string, number> = { ...(a ?? {}) };
  if (b) {
    for (const [editorKey, seq] of Object.entries(b)) {
      const prev = out[editorKey];
      out[editorKey] = prev !== undefined ? Math.max(prev, seq) : seq;
    }
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

function orderEqualTimestampLeaves(
  bucket: readonly StoredLiveLeaf[],
  prevText?: string,
): StoredLiveLeaf[] {
  if (bucket.length <= 1) return [...bucket];

  // Hierholzer's Eulerian trail algorithm on directed edges (baseText -> text):
  // walks interleaved cycles (e.g. A->B, B->C, C->D, B->E, E->B => A->D)
  // before the terminal edge so cycles are never stranded after the tail.
  const adj = new Map<string, StoredLiveLeaf[]>();
  const outDeg = new Map<string, number>();
  const inDeg = new Map<string, number>();

  for (const leaf of bucket) {
    let edges = adj.get(leaf.baseText);
    if (!edges) {
      edges = [leaf];
      adj.set(leaf.baseText, edges);
    } else {
      edges.push(leaf);
    }
    outDeg.set(leaf.baseText, (outDeg.get(leaf.baseText) ?? 0) + 1);
    inDeg.set(leaf.text, (inDeg.get(leaf.text) ?? 0) + 1);
  }

  const nextEdge = new Map<string, number>();
  const ordered: StoredLiveLeaf[] = [];
  let remaining = bucket.length;

  const pickStartVertex = (preferred?: string): string | null => {
    let exactOne: string | null = null;
    let bestPositive: string | null = null;
    let bestPositiveDiff = 0;
    let firstAvailable: string | null = null;

    for (const [vertex, edges] of adj) {
      if ((nextEdge.get(vertex) ?? 0) >= edges.length) continue;
      if (firstAvailable === null || vertex === preferred) {
        firstAvailable = vertex;
      }
      const diff = (outDeg.get(vertex) ?? 0) - (inDeg.get(vertex) ?? 0);
      if (diff === 1) {
        if (exactOne === null || vertex === preferred) {
          exactOne = vertex;
        }
      } else if (diff > 0) {
        if (
          diff > bestPositiveDiff ||
          (diff === bestPositiveDiff && vertex === preferred)
        ) {
          bestPositiveDiff = diff;
          bestPositive = vertex;
        }
      }
    }

    return exactOne ?? bestPositive ?? firstAvailable;
  };

  while (remaining > 0) {
    const preferred = ordered.length === 0 ? prevText : ordered.at(-1)?.text;
    const start = pickStartVertex(preferred);
    if (start === null) break;

    const vertexStack: string[] = [start];
    const edgeStack: StoredLiveLeaf[] = [];
    const trail: StoredLiveLeaf[] = [];

    while (vertexStack.length > 0) {
      const cur = vertexStack[vertexStack.length - 1] as string;
      const edges = adj.get(cur);
      const cursor = nextEdge.get(cur) ?? 0;
      if (edges && cursor < edges.length) {
        nextEdge.set(cur, cursor + 1);
        const edge = edges[cursor] as StoredLiveLeaf;
        outDeg.set(edge.baseText, (outDeg.get(edge.baseText) ?? 1) - 1);
        inDeg.set(edge.text, (inDeg.get(edge.text) ?? 1) - 1);
        remaining--;
        vertexStack.push(edge.text);
        edgeStack.push(edge);
      } else {
        vertexStack.pop();
        const incoming = edgeStack.pop();
        if (incoming) {
          trail.push(incoming);
        }
      }
    }

    trail.reverse();
    ordered.push(...trail);
  }

  return ordered;
}

function mergeStoredLiveLeaves(
  first: StoredLiveLeaf,
  second: StoredLiveLeaf,
): StoredLiveLeaf {
  let older: StoredLiveLeaf;
  let newer: StoredLiveLeaf;
  if (first.updatedAt !== undefined || second.updatedAt !== undefined) {
    const aTime = first.updatedAt ?? Number.NEGATIVE_INFINITY;
    const bTime = second.updatedAt ?? Number.NEGATIVE_INFINITY;
    if (bTime >= aTime) {
      older = first;
      newer = second;
    } else {
      older = second;
      newer = first;
    }
  } else if (first.text === second.baseText && second.text !== first.baseText) {
    older = first;
    newer = second;
  } else if (second.text === first.baseText && first.text !== second.baseText) {
    older = second;
    newer = first;
  } else {
    older = first;
    newer = second;
  }

  const clientSeqs = mergeLeafClientSeqs(older.clientSeqs, newer.clientSeqs);
  const chained = older.text === newer.baseText;
  const afterFlushLocator = newer.afterFlushLocator ?? older.afterFlushLocator;
  const updatedAt = newer.updatedAt ?? older.updatedAt;
  return {
    leafId: newer.leafId,
    locator: chained ? older.locator : newer.locator,
    baseText: chained ? older.baseText : newer.baseText,
    text: newer.text,
    updatedBy: newer.updatedBy,
    updatedByUserId: newer.updatedByUserId,
    ...(clientSeqs ? { clientSeqs } : {}),
    ...(afterFlushLocator ? { afterFlushLocator } : {}),
    ...(updatedAt !== undefined ? { updatedAt } : {}),
  };
}

function patchTextBytes(beforeText: string, afterText: string): number {
  return (
    encoder.encode(beforeText).byteLength + encoder.encode(afterText).byteLength
  );
}

function totalDirtyBytes(leaves: Record<string, StoredLiveLeaf>): number {
  let total = 0;
  for (const leaf of Object.values(leaves)) {
    if (leaf.text !== leaf.baseText) {
      total += patchTextBytes(leaf.baseText, leaf.text);
    }
  }
  return total;
}

function partitionDirtyBatches(
  entries: readonly [string, StoredLiveLeaf][],
): Array<Array<[string, StoredLiveLeaf]>> {
  const chunks: Array<Array<[string, StoredLiveLeaf]>> = [];
  let current: Array<[string, StoredLiveLeaf]> = [];
  let currentBytes = 0;
  for (const entry of entries) {
    const [, leaf] = entry;
    const entryBytes = patchTextBytes(leaf.baseText, leaf.text);
    if (
      current.length > 0 &&
      (current.length >= INLINE_EDIT_LIMITS.maxPatches ||
        currentBytes + entryBytes > INLINE_EDIT_LIMITS.maxRequestTextBytes)
    ) {
      chunks.push(current);
      current = [];
      currentBytes = 0;
    }
    current.push(entry);
    currentBytes += entryBytes;
  }
  if (current.length > 0) {
    chunks.push(current);
  }
  return chunks;
}

function mergeClientSeqs(
  target: Record<string, Set<number>>,
  seqs?: Record<string, number>,
): void {
  if (!seqs) return;
  for (const [editorKey, seq] of Object.entries(seqs)) {
    let bucket = target[editorKey];
    if (!bucket) {
      bucket = new Set<number>();
      target[editorKey] = bucket;
    }
    bucket.add(seq);
  }
}

function serializeAckedSeqs(
  map: Record<string, Set<number>>,
): Record<string, number[]> | undefined {
  const out: Record<string, number[]> = {};
  let hasAny = false;
  for (const [editorKey, set] of Object.entries(map)) {
    if (set.size > 0) {
      out[editorKey] = Array.from(set).sort((a, b) => a - b);
      hasAny = true;
    }
  }
  return hasAny ? out : undefined;
}

export interface InlineEditRoomHost {
  ctx: DurableObjectState;
  artifactId(): string;
  now(): number;
  socketTtlMs: number;
  armAt(t: number): Promise<void>;
  accessChangedAt(): number | null;
  touchPresence(userId: string, authzAt: number): Promise<boolean>;
  reportToIndex(): Promise<void>;
  persist(
    userId: string,
    input: InlineEditInput,
  ): Promise<InlineEditResult & { roomStateHash?: string }>;
}

function hashIndex(input: string, mod: number): number {
  let h = 2166136261;
  for (let i = 0; i < input.length; i++) {
    h ^= input.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return (h >>> 0) % mod;
}

function pickCollaboratorColor(
  userId: string,
  activeSockets: readonly InlineEditSocketMeta[],
): string {
  const existingForUser = activeSockets.find((s) => s.userId === userId);
  if (existingForUser) return existingForUser.color;
  const used = new Set(activeSockets.map((s) => s.color));
  for (const color of INLINE_EDIT_COLLAB_COLORS) {
    if (!used.has(color)) return color;
  }
  return INLINE_EDIT_COLLAB_COLORS[
    hashIndex(userId, INLINE_EDIT_COLLAB_COLORS.length)
  ] as string;
}

function parseConnectUser(raw: string | null): InlineEditConnectUser | null {
  if (!raw || raw.length > 512) return null;
  try {
    const parsed = JSON.parse(raw) as Partial<InlineEditConnectUser>;
    if (
      typeof parsed.userId !== "string" ||
      !parsed.userId ||
      parsed.userId.length > 64 ||
      typeof parsed.displayName !== "string" ||
      !parsed.displayName ||
      parsed.displayName.length > 80 ||
      typeof parsed.initials !== "string" ||
      !parsed.initials ||
      parsed.initials.length > 4
    ) {
      return null;
    }
    return {
      userId: parsed.userId,
      displayName: parsed.displayName,
      initials: parsed.initials,
    };
  } catch {
    return null;
  }
}

function isInlineEditMeta(v: unknown): v is InlineEditSocketMeta {
  return (
    typeof v === "object" &&
    v !== null &&
    (v as { kind?: unknown }).kind === "ie" &&
    typeof (v as { editorKey?: unknown }).editorKey === "string" &&
    typeof (v as { userId?: unknown }).userId === "string"
  );
}

/**
 * Real-time multi-editor sync and live presence room (#4143 Slice 3).
 *
 * Hosted inside the per-artifact Durable Object (`ArtifactRuntime`) so it
 * inherits instant `UserPresence` revocation, `closeSockets` access-change
 * guards, `SOCKET_TTL_MS` alarm expiry, and immediate external-publish
 * conflict detection without requiring a multi-release DO class migration.
 */
export class InlineEditRoom {
  private readonly host: InlineEditRoomHost;
  private readonly closedSockets = new WeakSet<WebSocket>();
  private readonly pendingSockets = new WeakSet<WebSocket>();
  private readonly msgRate = new WeakMap<WebSocket, number[]>();
  private readonly inFlightFlushKeys = new Set<string>();
  private flushChain: Promise<void> = Promise.resolve();
  private internalFlushActive = false;
  private pendingExternalVersions: Array<{
    version: number;
    meta?: {
      contentHash?: string;
      coalesced?: boolean;
      fromInlineEditRoom?: boolean;
    };
  }> = [];
  private lastInternalSavedVersion = 0;
  private lastInternalSavedContentHash: string | null = null;

  constructor(host: InlineEditRoomHost) {
    this.host = host;
  }

  private computeStaleRetry(changed: number): number {
    return Math.min(
      SKEW_MS + STALE_RETRY_MARGIN_MS,
      Math.max(
        STALE_RETRY_MARGIN_MS,
        changed + SKEW_MS + STALE_RETRY_MARGIN_MS - this.host.now(),
      ),
    );
  }

  private liveSockets(exclude?: WebSocket): WebSocket[] {
    const out: WebSocket[] = [];
    for (const ws of this.host.ctx.getWebSockets(INLINE_EDIT_TAG)) {
      if (
        ws === exclude ||
        this.closedSockets.has(ws) ||
        this.pendingSockets.has(ws)
      ) {
        continue;
      }
      out.push(ws);
    }
    return out;
  }

  private readMeta(ws: WebSocket): InlineEditSocketMeta | null {
    try {
      const att = ws.deserializeAttachment();
      return isInlineEditMeta(att) ? att : null;
    } catch {
      return null;
    }
  }

  private presenceSnapshot(exclude?: WebSocket): InlineEditEditorPresence[] {
    const out: InlineEditEditorPresence[] = [];
    for (const ws of this.liveSockets(exclude)) {
      const meta = this.readMeta(ws);
      if (!meta) continue;
      out.push({
        editorKey: meta.editorKey,
        userId: meta.userId,
        displayName: meta.displayName,
        initials: meta.initials,
        color: meta.color,
        focusedLeafId: meta.focusedLeafId,
        focusedLocator: meta.focusedLocator,
      });
    }
    return out;
  }

  private loadRoomState(): StoredRoomState | null {
    return (
      this.host.ctx.storage.kv.get<StoredRoomState>(ROOM_STATE_KV_KEY) ?? null
    );
  }

  private saveRoomState(state: StoredRoomState | null): void {
    if (state === null) {
      this.host.ctx.storage.kv.delete(ROOM_STATE_KV_KEY);
    } else {
      this.host.ctx.storage.kv.put(ROOM_STATE_KV_KEY, state);
    }
  }

  private loadLiveLeaves(): Record<string, StoredLiveLeaf> {
    const raw =
      this.host.ctx.storage.kv.get<Record<string, StoredLiveLeaf>>(
        LIVE_LEAVES_KV_KEY,
      ) ?? {};
    const groups = new Map<string, StoredLiveLeaf[]>();
    let modified = false;
    for (const [storedKey, leaf] of Object.entries(raw)) {
      const canonicalKey = inlineEditRoomLeafKey(leaf.locator, leaf.leafId);
      if (canonicalKey !== storedKey) {
        modified = true;
      }
      let group = groups.get(canonicalKey);
      if (!group) {
        group = [leaf];
        groups.set(canonicalKey, group);
      } else {
        modified = true;
        group.push(leaf);
      }
    }
    const normalized: Record<string, StoredLiveLeaf> = {};
    for (const [canonicalKey, group] of groups) {
      if (group.length === 1) {
        normalized[canonicalKey] = group[0] as StoredLiveLeaf;
        continue;
      }
      const bucketsByTime = new Map<number, StoredLiveLeaf[]>();
      for (const leaf of group) {
        const ts = leaf.updatedAt ?? Number.NEGATIVE_INFINITY;
        let bucket = bucketsByTime.get(ts);
        if (!bucket) {
          bucket = [leaf];
          bucketsByTime.set(ts, bucket);
        } else {
          bucket.push(leaf);
        }
      }
      const sortedTimes = Array.from(bucketsByTime.keys()).sort(
        (a, b) => a - b,
      );
      const ordered: StoredLiveLeaf[] = [];
      for (const ts of sortedTimes) {
        const bucket = bucketsByTime.get(ts) as StoredLiveLeaf[];
        const prevText = ordered.at(-1)?.text;
        ordered.push(...orderEqualTimestampLeaves(bucket, prevText));
      }
      let merged = ordered[0] as StoredLiveLeaf;
      for (let i = 1; i < ordered.length; i++) {
        merged = mergeStoredLiveLeaves(merged, ordered[i] as StoredLiveLeaf);
      }
      normalized[canonicalKey] = merged;
    }
    if (modified) {
      this.saveLiveLeaves(normalized);
    }
    return normalized;
  }

  private saveLiveLeaves(leaves: Record<string, StoredLiveLeaf>): void {
    if (Object.keys(leaves).length === 0) {
      this.host.ctx.storage.kv.delete(LIVE_LEAVES_KV_KEY);
    } else {
      this.host.ctx.storage.kv.put(LIVE_LEAVES_KV_KEY, leaves);
    }
  }

  private send(ws: WebSocket, msg: InlineEditServerMessage): void {
    try {
      ws.send(JSON.stringify(msg));
    } catch {
      // Socket is already closing or closed.
    }
  }

  private isSocketAuthorizedAndLive(
    ws: WebSocket,
    meta: InlineEditSocketMeta,
  ): boolean {
    if (this.closedSockets.has(ws) || this.pendingSockets.has(ws)) {
      return false;
    }
    if (!this.host.ctx.getWebSockets(INLINE_EDIT_TAG).includes(ws)) {
      return false;
    }
    const changed = this.host.accessChangedAt();
    const checkAt = meta.authzAt ?? meta.t;
    if (changed !== null && checkAt <= changed + SKEW_MS) {
      this.closedSockets.add(ws);
      try {
        ws.close(
          4403,
          accessChangedCloseReason(this.computeStaleRetry(changed)),
        );
      } catch {
        // already closed
      }
      if (this.liveSockets().length > 0) {
        this.broadcast({
          type: "presence",
          editors: this.presenceSnapshot(),
        });
      }
      return false;
    }
    return true;
  }

  private broadcast(
    msg: InlineEditServerMessage,
    exclude?: WebSocket,
    opts?: { skipStale?: boolean },
  ): void {
    const sockets = this.liveSockets(exclude);
    if (sockets.length === 0) return;
    const payload = JSON.stringify(msg);
    for (const ws of sockets) {
      if (opts?.skipStale && this.readMeta(ws)?.stale) continue;
      try {
        ws.send(payload);
      } catch {
        // Socket is already closing or closed.
      }
    }
  }

  private checkRateLimit(ws: WebSocket): boolean {
    const now = this.host.now();
    const cutoff = now - RATE_WINDOW_MS;
    const prev = this.msgRate.get(ws) ?? [];
    let keepFrom = 0;
    while (keepFrom < prev.length && (prev[keepFrom] ?? 0) <= cutoff) {
      keepFrom++;
    }
    const recent = keepFrom > 0 ? prev.slice(keepFrom) : prev;
    if (recent.length >= INLINE_EDIT_ROOM_LIMITS.maxMessagesPerSec) {
      this.msgRate.set(ws, recent);
      return false;
    }
    recent.push(now);
    this.msgRate.set(ws, recent);
    return true;
  }

  /** Accepts an authenticated, authorized inline-edit WebSocket upgrade. */
  async handleFetch(
    req: Request,
    actor: string | null,
    userId: string | null,
    authzAt: number,
    validAt: boolean,
  ): Promise<Response> {
    if (actor === null || userId === null || !validAt) {
      return new Response("Missing editor identity", { status: 400 });
    }
    const connectVersion = Number(req.headers.get(INLINE_EDIT_VERSION_HEADER));
    if (!Number.isSafeInteger(connectVersion) || connectVersion < 1) {
      return new Response("Invalid version", { status: 400 });
    }
    const user = parseConnectUser(req.headers.get(INLINE_EDIT_USER_HEADER));
    if (!user || user.userId !== userId) {
      return new Response("Invalid editor profile", { status: 400 });
    }
    const rawConnectHash = req.headers
      .get(INLINE_EDIT_CONTENT_HASH_HEADER)
      ?.trim();
    const connectContentHash =
      rawConnectHash && rawConnectHash.length > 0 ? rawConnectHash : null;

    const initialActive = this.liveSockets();
    if (initialActive.length >= INLINE_EDIT_ROOM_LIMITS.maxEditorsPerRoom) {
      return new Response("Inline edit room is full", { status: 429 });
    }
    const actorTag = `ie:a:${actor}`;
    const initialActorSockets = this.host.ctx
      .getWebSockets(actorTag)
      .filter(
        (ws) => !this.closedSockets.has(ws) && !this.pendingSockets.has(ws),
      );
    if (
      initialActorSockets.length >= INLINE_EDIT_ROOM_LIMITS.maxSocketsPerEditor
    ) {
      return new Response("Too many inline edit connections", { status: 429 });
    }

    // Check access-change watermark BEFORE accepting/tagging the socket into
    // the DO so a stale upgrade never becomes visible to room broadcasts.
    const changedBefore = this.host.accessChangedAt();
    if (changedBefore !== null && authzAt <= changedBefore + SKEW_MS) {
      const retry = this.computeStaleRetry(changedBefore);
      const pair = new WebSocketPair();
      pair[1].accept();
      try {
        pair[1].close(4403, accessChangedCloseReason(retry));
      } catch {
        // already closed
      }
      return new Response(null, { status: 101, webSocket: pair[0] });
    }

    // Accept the socket as pending (un-broadcastable, invisible to presence and
    // liveSockets, and unable to send messages) so closeActor/closeSockets can
    // still catch a revocation racing with touchPresence without leaking any
    // room traffic before admission completes.
    const pair = new WebSocketPair();
    this.pendingSockets.add(pair[1]);
    this.host.ctx.acceptWebSocket(pair[1], [
      INLINE_EDIT_TAG,
      actorTag,
      `a:${actor}`,
    ]);
    const t = this.host.now();
    await this.host.armAt(t + this.host.socketTtlMs);

    // Anti-race access revocation check (mirrors ArtifactRuntime /events).
    const allowed = await this.host.touchPresence(userId, authzAt);
    const changedAfter = this.host.accessChangedAt();
    const staleAfter =
      changedAfter !== null && authzAt <= changedAfter + SKEW_MS;
    if (this.closedSockets.has(pair[1]) || staleAfter || !allowed) {
      const retry =
        staleAfter && changedAfter !== null
          ? this.computeStaleRetry(changedAfter)
          : null;
      this.pendingSockets.delete(pair[1]);
      this.closedSockets.add(pair[1]);
      try {
        pair[1].close(
          4403,
          retry === null ? "access revoked" : accessChangedCloseReason(retry),
        );
      } catch {
        // already closed
      }
      return new Response(null, { status: 101, webSocket: pair[0] });
    }

    // Re-check room/actor caps against currently admitted sockets after awaits.
    const active = this.liveSockets();
    const actorSockets = this.host.ctx
      .getWebSockets(actorTag)
      .filter(
        (ws) => !this.closedSockets.has(ws) && !this.pendingSockets.has(ws),
      );
    if (
      active.length >= INLINE_EDIT_ROOM_LIMITS.maxEditorsPerRoom ||
      actorSockets.length >= INLINE_EDIT_ROOM_LIMITS.maxSocketsPerEditor
    ) {
      this.pendingSockets.delete(pair[1]);
      this.closedSockets.add(pair[1]);
      try {
        pair[1].close(1013, "Inline edit room is full");
      } catch {
        // already closed
      }
      return new Response(null, { status: 101, webSocket: pair[0] });
    }

    // Admission checks passed: atomically attach metadata and join broadcasts.
    const activeMetas = active
      .map((ws) => this.readMeta(ws))
      .filter((m): m is InlineEditSocketMeta => m !== null);
    const color = pickCollaboratorColor(user.userId, activeMetas);
    const editorKey = `ed-${newId().slice(0, 12)}`;
    const meta: InlineEditSocketMeta = {
      kind: "ie",
      t,
      authzAt,
      editorKey,
      userId: user.userId,
      displayName: user.displayName,
      initials: user.initials,
      color,
      focusedLeafId: null,
      focusedLocator: null,
    };
    pair[1].serializeAttachment(meta);
    this.pendingSockets.delete(pair[1]);

    // Initialize or reconcile room state for this live editing session.
    // Reset stale conflicted state whenever:
    // 1. Connecting to an empty room that had a stale conflict or older baseVersion, OR
    // 2. Any editor connects with a newer `connectVersion > baseVersion` while the room
    //    is conflicted (even if another editor on the stale version is still connected!),
    //    so clicking "Reload latest" never rejoins stale conflicted leaves.
    let room = this.loadRoomState();
    let leaves = this.loadLiveLeaves();
    let hasDirty = Object.keys(leaves).length > 0;
    let resetOtherEditors = false;
    const isSameVersionHashUpgrade =
      room !== null &&
      room.conflictVersion === room.baseVersion &&
      connectVersion === room.baseVersion &&
      connectContentHash !== null &&
      connectContentHash !== (room.baseContentHash ?? null);
    const isEmptyRoomReset =
      room !== null &&
      active.length === 0 &&
      (!hasDirty ||
        room.conflictVersion !== null ||
        connectVersion > room.baseVersion ||
        (connectVersion === room.baseVersion &&
          connectContentHash !== null &&
          room.baseContentHash != null &&
          connectContentHash !== room.baseContentHash));
    const isConflictedUpgradeReset =
      room !== null &&
      room.conflictVersion !== null &&
      (connectVersion > room.baseVersion || isSameVersionHashUpgrade);

    if (!room || isEmptyRoomReset || isConflictedUpgradeReset) {
      // Only preserve a higher conflictVersion when a strictly older version
      // reconnects (`connectVersion < room.conflictVersion`). On the same
      // version, content hashes are unordered: a client connecting with a new
      // persisted hash from D1/R2 (`connectContentHash !== room.baseContentHash`)
      // may already be ahead of `room.conflictContentHash` (e.g. a second
      // coalesced save committed before its notification arrived), so never
      // carry forward an old conflict hash when advancing `baseContentHash`.
      const nextConflictVersion =
        isConflictedUpgradeReset &&
        room !== null &&
        room.conflictVersion !== null &&
        connectVersion < room.conflictVersion
          ? room.conflictVersion
          : null;
      const nextConflictContentHash =
        nextConflictVersion !== null
          ? (room?.conflictContentHash ?? null)
          : null;
      if (hasDirty) {
        leaves = {};
        hasDirty = false;
        this.saveLiveLeaves(leaves);
      }
      room = {
        baseVersion: connectVersion,
        baseContentHash: connectContentHash,
        editSessionId: `ie-${newId()}`,
        sessionUserId: user.userId,
        lastEditorUserId: user.userId,
        flushDueAt: null,
        conflictVersion: nextConflictVersion,
        conflictContentHash: nextConflictContentHash,
        hasEditedInRoom: false,
      };
      this.saveRoomState(room);
      if (isConflictedUpgradeReset && active.length > 0) {
        resetOtherEditors = true;
        for (const oldWs of active) {
          const oldMeta = this.readMeta(oldWs);
          if (oldMeta && !oldMeta.stale) {
            oldWs.serializeAttachment({ ...oldMeta, stale: true });
          }
        }
      }
    } else if (
      connectVersion > room.baseVersion ||
      (connectVersion === room.baseVersion &&
        connectContentHash !== null &&
        room.baseContentHash != null &&
        connectContentHash !== room.baseContentHash)
    ) {
      if (hasDirty || room.hasEditedInRoom) {
        room = {
          ...room,
          conflictVersion: Math.max(room.conflictVersion ?? 0, connectVersion),
          conflictContentHash:
            connectContentHash ?? room.conflictContentHash ?? null,
          flushDueAt: null,
        };
        this.saveRoomState(room);
      } else {
        room = {
          ...room,
          baseVersion: connectVersion,
          ...(connectContentHash !== null
            ? { baseContentHash: connectContentHash }
            : {}),
        };
        this.saveRoomState(room);
      }
    } else if (
      connectContentHash !== null &&
      room.baseContentHash == null &&
      connectVersion === room.baseVersion
    ) {
      room = { ...room, baseContentHash: connectContentHash };
      this.saveRoomState(room);
    }

    const editors = this.presenceSnapshot();
    const liveLeaves: InlineEditLiveLeaf[] = Object.values(leaves).map(
      ({ leafId, locator, baseText, text, updatedBy }) => ({
        leafId,
        locator,
        baseText,
        text,
        updatedBy,
      }),
    );

    this.send(pair[1], {
      type: "hello",
      editorKey,
      baseVersion: room.baseVersion,
      editSessionId: room.editSessionId,
      editors,
      liveLeaves,
    });
    if (room.conflictVersion !== null) {
      this.send(pair[1], {
        type: "conflict",
        currentVersion: room.conflictVersion,
        message: `Version v${room.conflictVersion} was published while you were editing. Your local edits are safe.`,
      });
    }

    if (resetOtherEditors) {
      this.broadcast(
        {
          type: "reset",
          baseVersion: room.baseVersion,
          editSessionId: room.editSessionId,
        },
        pair[1],
      );
    }
    this.broadcast({ type: "presence", editors }, pair[1]);
    await this.host.reportToIndex();
    return new Response(null, { status: 101, webSocket: pair[0] });
  }

  /** Handles an incoming client WebSocket frame on an `ie`-tagged socket. */
  async handleMessage(ws: WebSocket, raw: string | ArrayBuffer): Promise<void> {
    if (this.closedSockets.has(ws) || this.pendingSockets.has(ws)) return;
    const meta = this.readMeta(ws);
    if (!meta) {
      try {
        ws.close(1008, "invalid socket");
      } catch {
        // ignore
      }
      return;
    }
    if (!this.isSocketAuthorizedAndLive(ws, meta)) return;

    if (typeof raw !== "string") {
      this.send(ws, {
        type: "error",
        code: "bad_request",
        message: "Expected JSON text frame.",
      });
      return;
    }
    if (
      raw.length > INLINE_EDIT_ROOM_LIMITS.maxWsFrameBytes ||
      encoder.encode(raw).byteLength > INLINE_EDIT_ROOM_LIMITS.maxWsFrameBytes
    ) {
      this.send(ws, {
        type: "error",
        code: "too_large",
        message: "Edit payload exceeds size limit.",
      });
      return;
    }

    if (!this.checkRateLimit(ws)) {
      this.send(ws, {
        type: "error",
        code: "rate_limited",
        message: "Too many edit updates; slow down briefly.",
      });
      return;
    }

    let parsedJson: unknown;
    try {
      parsedJson = JSON.parse(raw);
    } catch {
      this.send(ws, {
        type: "error",
        code: "bad_request",
        message: "Invalid JSON frame.",
      });
      return;
    }

    const parsed = InlineEditClientMessageSchema.safeParse(parsedJson);
    if (!parsed.success) {
      this.send(ws, {
        type: "error",
        code: "bad_request",
        message: "Invalid inline edit message.",
      });
      return;
    }

    const msg = parsed.data;
    if (msg.type === "ping") {
      this.send(ws, { type: "pong" });
      return;
    }

    if (msg.type === "focus") {
      const nextMeta: InlineEditSocketMeta = {
        ...meta,
        focusedLeafId: msg.leafId,
        focusedLocator: msg.leafId ? (msg.locator ?? null) : null,
      };
      ws.serializeAttachment(nextMeta);
      this.broadcast(
        {
          type: "focus",
          editorKey: nextMeta.editorKey,
          userId: nextMeta.userId,
          displayName: nextMeta.displayName,
          initials: nextMeta.initials,
          color: nextMeta.color,
          leafId: nextMeta.focusedLeafId,
          locator: nextMeta.focusedLocator,
        },
        ws,
      );
      return;
    }

    if (msg.type === "patch") {
      if (meta.stale) {
        const curRoom = this.loadRoomState();
        const cv = curRoom?.conflictVersion ?? curRoom?.baseVersion ?? 1;
        this.send(ws, {
          type: "conflict",
          currentVersion: cv,
          message: `Version v${cv} was published while you were editing. Your local edits are safe.`,
        });
        return;
      }
      if (
        patchTextBytes(msg.beforeText, msg.afterText) >
        INLINE_EDIT_LIMITS.maxRequestTextBytes
      ) {
        this.send(ws, {
          type: "error",
          code: "too_large",
          message: "Edit payload exceeds size limit.",
        });
        return;
      }

      const key = inlineEditRoomLeafKey(msg.locator, msg.leafId);
      let leaves = this.loadLiveLeaves();
      let existing = leaves[key];

      // If coalescing this leaf with an earlier dirty baseText would exceed the
      // 128 KiB single-request text limit (e.g. multibyte UTF-8), flush first.
      if (
        existing &&
        patchTextBytes(existing.baseText, msg.afterText) >
          INLINE_EDIT_LIMITS.maxRequestTextBytes
      ) {
        const preFlush = await this.flushPendingSerialized(
          "size_limit",
          meta.userId,
        );
        // Re-verify after the await that this socket is still live & authorized
        // (not closed/revoked and accessChangedAt() has not invalidated it) before
        // sending errors, mutating dirty leaves, or broadcasting to peers.
        const latestMeta = this.readMeta(ws);
        if (!latestMeta || !this.isSocketAuthorizedAndLive(ws, latestMeta)) {
          return;
        }
        if (latestMeta.stale) {
          const curRoom = this.loadRoomState();
          const cv = curRoom?.conflictVersion ?? curRoom?.baseVersion ?? 1;
          this.send(ws, {
            type: "conflict",
            currentVersion: cv,
            message: `Version v${cv} was published while you were editing. Your local edits are safe.`,
          });
          return;
        }
        if (!preFlush.ok) {
          this.send(ws, {
            type: "error",
            code: "too_large",
            message:
              preFlush.error ??
              "Edit payload exceeds size limit; couldn't flush earlier changes.",
          });
          return;
        }
        leaves = this.loadLiveLeaves();
        existing = leaves[key];
      }

      if (
        !existing &&
        Object.keys(leaves).length >= INLINE_EDIT_ROOM_LIMITS.maxLiveLeaves
      ) {
        this.send(ws, {
          type: "error",
          code: "too_many_edits",
          message:
            "Too many unsaved edited blocks in this room; wait for auto-save.",
        });
        return;
      }

      const baseText = existing ? existing.baseText : msg.beforeText;
      const isFlushingKey = this.inFlightFlushKeys.has(key);
      // Do NOT delete a leaf that reverts back to `baseText` (A -> B -> A) while
      // an earlier flush of `A -> B` is in flight: keep it in `leaves` with
      // `text = A` so post-flush reconciliation rebases `baseText = B` and
      // schedules a follow-up flush that reverts storage from `B` back to `A`.
      if (msg.afterText === baseText && !isFlushingKey) {
        delete leaves[key];
      } else {
        const prevSeq = existing?.clientSeqs?.[meta.editorKey];
        const nextAfterFlushLocator = isFlushingKey
          ? (existing?.afterFlushLocator ?? msg.locator)
          : existing?.afterFlushLocator;
        leaves[key] = {
          leafId: msg.leafId,
          locator: existing ? existing.locator : msg.locator,
          baseText,
          text: msg.afterText,
          updatedBy: meta.editorKey,
          updatedByUserId: meta.userId,
          updatedAt: this.host.now(),
          clientSeqs: {
            ...(existing?.clientSeqs ?? {}),
            [meta.editorKey]:
              prevSeq !== undefined
                ? Math.max(prevSeq, msg.clientSeq)
                : msg.clientSeq,
          },
          ...(nextAfterFlushLocator
            ? { afterFlushLocator: nextAfterFlushLocator }
            : {}),
        };
      }
      this.saveLiveLeaves(leaves);

      const room = this.loadRoomState();
      if (room) {
        const leafCount = Object.keys(leaves).length;
        const hasPending = leafCount > 0;
        const exceedsSingleBatch =
          hasPending &&
          (leafCount >= INLINE_EDIT_LIMITS.maxPatches ||
            totalDirtyBytes(leaves) >= INLINE_EDIT_LIMITS.maxRequestTextBytes);
        const due =
          hasPending && room.conflictVersion === null
            ? exceedsSingleBatch
              ? this.host.now()
              : this.host.now() + INLINE_EDIT_ROOM_LIMITS.flushDebounceMs
            : null;
        this.saveRoomState({
          ...room,
          lastEditorUserId: meta.userId,
          hasEditedInRoom: true,
          flushDueAt: due,
        });
        if (due !== null) {
          await this.host.armAt(due);
        }
      }

      // Real-time multi-editor sync (Q2): broadcast immediately to all other editors.
      this.broadcast(
        {
          type: "patch",
          editorKey: meta.editorKey,
          userId: meta.userId,
          leafId: msg.leafId,
          locator: msg.locator,
          beforeText: msg.beforeText,
          afterText: msg.afterText,
          clientSeq: msg.clientSeq,
        },
        ws,
        { skipStale: true },
      );
      return;
    }

    if (msg.type === "flush") {
      if (meta.stale) {
        const curRoom = this.loadRoomState();
        const cv = curRoom?.conflictVersion ?? curRoom?.baseVersion ?? 1;
        const message = `Version v${cv} was published while you were editing. Your local edits are safe.`;
        this.send(ws, { type: "conflict", currentVersion: cv, message });
        if (msg.requestId) {
          this.send(ws, {
            type: "flushed",
            requestId: msg.requestId,
            ok: false,
            error: message,
          });
        }
        return;
      }
      const outcome = await this.flushPendingSerialized(
        "explicit",
        meta.userId,
      );
      if (msg.requestId && this.isSocketAuthorizedAndLive(ws, meta)) {
        this.send(ws, {
          type: "flushed",
          requestId: msg.requestId,
          ok: outcome.ok,
          ...(outcome.version !== undefined
            ? { version: outcome.version }
            : {}),
          ...(outcome.error !== undefined ? { error: outcome.error } : {}),
        });
      }
    }
  }

  /** Handles editor disconnect: updates presence and flushes pending edits if last editor left. */
  async handleClose(ws: WebSocket, code: number): Promise<void> {
    if (this.pendingSockets.delete(ws)) {
      this.closedSockets.add(ws);
      try {
        ws.close(code === 1005 || code === 1006 ? 1000 : code, "closed");
      } catch {
        // already closed
      }
      return;
    }
    if (this.closedSockets.has(ws)) return;
    this.closedSockets.add(ws);
    const meta = this.readMeta(ws);
    try {
      ws.close(code === 1005 || code === 1006 ? 1000 : code, "closed");
    } catch {
      // already closed
    }

    const remaining = this.liveSockets(ws);
    if (remaining.length > 0) {
      if (meta?.focusedLeafId) {
        this.broadcast(
          {
            type: "focus",
            editorKey: meta.editorKey,
            userId: meta.userId,
            displayName: meta.displayName,
            initials: meta.initials,
            color: meta.color,
            leafId: null,
            locator: null,
          },
          ws,
        );
      }
      this.broadcast(
        { type: "presence", editors: this.presenceSnapshot(ws) },
        ws,
      );
      // If only stale pre-reset sockets remain and dirty leaves exist, flush now.
      if (remaining.every((s) => this.readMeta(s)?.stale)) {
        const leaves = this.loadLiveLeaves();
        const room = this.loadRoomState();
        if (
          Object.keys(leaves).length > 0 &&
          room &&
          room.conflictVersion === null
        ) {
          await this.flushPendingSerialized(
            "last_disconnect",
            meta?.userId ?? room.lastEditorUserId ?? undefined,
          );
        }
      }
      return;
    }

    // Last editor left: if the room was conflicted, discard stale conflicted
    // state immediately so reconnecting editors (e.g. "Reload latest") start
    // cleanly from the latest persisted artifact version.
    const leaves = this.loadLiveLeaves();
    const room = this.loadRoomState();
    if (room && room.conflictVersion !== null) {
      this.saveLiveLeaves({});
      this.saveRoomState(null);
      return;
    }
    if (Object.keys(leaves).length > 0 && room) {
      await this.flushPendingSerialized(
        "last_disconnect",
        meta?.userId ?? room.lastEditorUserId ?? undefined,
      );
    }
    // Reset ephemeral room state once empty and either fully flushed or conflicted.
    if (this.liveSockets().length === 0) {
      const afterRoom = this.loadRoomState();
      const afterLeaves = this.loadLiveLeaves();
      if (
        Object.keys(afterLeaves).length === 0 ||
        afterRoom?.conflictVersion !== null
      ) {
        this.saveLiveLeaves({});
        this.saveRoomState(null);
      }
    }
  }

  /** Called when ArtifactRuntime closes sockets due to access revocation. */
  onSocketsClosed(closed?: Iterable<WebSocket>): void {
    if (closed) {
      for (const ws of closed) {
        this.pendingSockets.delete(ws);
        this.closedSockets.add(ws);
      }
    }
    const remaining = this.liveSockets();
    if (remaining.length > 0) {
      this.broadcast({ type: "presence", editors: this.presenceSnapshot() });
    } else {
      const room = this.loadRoomState();
      if (
        Object.keys(this.loadLiveLeaves()).length === 0 ||
        room?.conflictVersion !== null
      ) {
        this.saveLiveLeaves({});
        this.saveRoomState(null);
      }
    }
  }

  /**
   * Called by ArtifactRuntime whenever any version event is broadcast.
   * Detects concurrent external/agent publishes AND same-version coalesced source/REST
   * updates (via `contentHash` / `coalesced`) and notifies live room editors immediately.
   */
  onExternalVersion(
    version: number,
    meta?: {
      contentHash?: string;
      coalesced?: boolean;
      fromInlineEditRoom?: boolean;
    },
  ): void {
    if (meta?.fromInlineEditRoom) {
      return;
    }
    if (this.internalFlushActive) {
      // Never drop external version/source-save notifications arriving while a visual
      // flush is in flight: buffer and replay them once the flush settles.
      this.pendingExternalVersions.push({ version, meta });
      return;
    }
    this.applyExternalVersion(version, meta);
  }

  private applyExternalVersion(
    version: number,
    meta?: {
      contentHash?: string;
      coalesced?: boolean;
      fromInlineEditRoom?: boolean;
    },
  ): void {
    const incomingHash =
      typeof meta?.contentHash === "string" && meta.contentHash.length > 0
        ? meta.contentHash
        : null;
    if (version === this.lastInternalSavedVersion) {
      if (
        (incomingHash !== null &&
          incomingHash === this.lastInternalSavedContentHash) ||
        (incomingHash === null && meta?.coalesced !== true)
      ) {
        return;
      }
    }
    const sockets = this.liveSockets();
    if (sockets.length === 0) return;
    const room = this.loadRoomState();
    if (!room) return;
    if (version < room.baseVersion) return;

    const sameVersionChange =
      version === room.baseVersion &&
      (incomingHash !== null
        ? incomingHash !== (room.baseContentHash ?? null)
        : meta?.coalesced === true);
    if (version === room.baseVersion && !sameVersionChange) return;

    const nextConflictVersion = Math.max(room.conflictVersion ?? 0, version);
    const nextConflictContentHash =
      version >= (room.conflictVersion ?? 0)
        ? (incomingHash ?? room.conflictContentHash ?? null)
        : (room.conflictContentHash ?? null);
    const alreadyReportedSameConflict =
      room.conflictVersion !== null &&
      room.conflictVersion >= version &&
      (version < room.conflictVersion ||
        room.conflictContentHash === null ||
        incomingHash === null ||
        incomingHash === room.conflictContentHash);

    this.saveRoomState({
      ...room,
      conflictVersion: nextConflictVersion,
      conflictContentHash: nextConflictContentHash,
      flushDueAt: null,
    });
    if (alreadyReportedSameConflict) return;
    this.broadcast({
      type: "conflict",
      currentVersion: version,
      message: sameVersionChange
        ? `Version v${version} was updated externally while you were editing. Your local edits are safe.`
        : `Version v${version} was published while you were editing. Your local edits are safe.`,
    });
  }

  /** Alarm hook invoked from ArtifactRuntime.alarm(); returns next due timestamp or Infinity. */
  async onAlarm(now: number): Promise<number> {
    const room = this.loadRoomState();
    if (!room || room.flushDueAt === null || room.conflictVersion !== null) {
      return Number.POSITIVE_INFINITY;
    }
    if (room.flushDueAt <= now) {
      await this.flushPendingSerialized("alarm");
      const updated = this.loadRoomState();
      return updated?.flushDueAt ?? Number.POSITIVE_INFINITY;
    }
    return room.flushDueAt;
  }

  /** Serializes persistence flushes so alarm + Done + disconnect never race. */
  private flushPendingSerialized(
    reason: "alarm" | "explicit" | "last_disconnect" | "size_limit",
    preferredUserId?: string,
  ): Promise<{ ok: boolean; version?: number; error?: string }> {
    let result: { ok: boolean; version?: number; error?: string } = {
      ok: true,
    };
    const next = this.flushChain.then(async () => {
      result = await this.flushPendingOnce(reason, preferredUserId);
    });
    this.flushChain = next.catch(() => {});
    return next.then(() => result);
  }

  private async flushPendingOnce(
    reason: "alarm" | "explicit" | "last_disconnect" | "size_limit",
    preferredUserId?: string,
  ): Promise<{ ok: boolean; version?: number; error?: string }> {
    const room = this.loadRoomState();
    const leaves = this.loadLiveLeaves();
    const entries = Object.entries(leaves).filter(
      ([, leaf]) => leaf.text !== leaf.baseText,
    );
    if (!room || entries.length === 0) {
      if (room && room.flushDueAt !== null) {
        this.saveRoomState({ ...room, flushDueAt: null });
      }
      if (Object.keys(leaves).length > 0 && entries.length === 0) {
        this.saveLiveLeaves({});
      }
      return { ok: true, ...(room ? { version: room.baseVersion } : {}) };
    }
    if (room.conflictVersion !== null) {
      return {
        ok: false,
        error: `Version v${room.conflictVersion} was published while you were editing. Your local edits are safe.`,
      };
    }

    // Choose attributing user: keep sessionUserId while still present in the room
    // so consecutive collaborative pauses coalesce cleanly into 1 session version,
    // otherwise attribute to the caller/latest active editor.
    const connectedUserIds = new Set(
      this.liveSockets()
        .map((ws) => this.readMeta(ws))
        .filter(
          (m): m is InlineEditSocketMeta => m !== null && m.stale !== true,
        )
        .map((m) => m.userId),
    );
    const userId =
      (room.sessionUserId && connectedUserIds.has(room.sessionUserId)
        ? room.sessionUserId
        : null) ??
      preferredUserId ??
      room.lastEditorUserId ??
      entries[entries.length - 1]?.[1].updatedByUserId ??
      null;
    if (!userId) {
      return { ok: false, error: "No authorized editor available to save." };
    }

    const chunks = partitionDirtyBatches(entries);
    let currentRoom = room;
    let lastSavedVersion = room.baseVersion;

    this.internalFlushActive = true;
    try {
      // Register ALL keys across ALL snapshotted chunks BEFORE flushing chunk 0
      // so a revert on a leaf in chunk 1+ cannot delete it while an earlier
      // chunk is awaiting persist().
      for (const chunk of chunks) {
        for (const [key] of chunk) {
          this.inFlightFlushKeys.add(key);
        }
      }
      for (let chunkIdx = 0; chunkIdx < chunks.length; chunkIdx++) {
        const chunk = chunks[chunkIdx] as Array<[string, StoredLiveLeaf]>;
        const patches: InlineEditPatch[] = chunk.map(([, leaf]) => ({
          locator: leaf.locator,
          beforeText: leaf.baseText,
          afterText: leaf.text,
        }));
        const snapshotByKey = new Map(
          chunk.map(([key, leaf]) => [
            key,
            {
              text: leaf.text,
              clientSeqs: { ...(leaf.clientSeqs ?? {}) },
            },
          ]),
        );

        const saved = await this.host.persist(userId, {
          editSessionId: currentRoom.editSessionId,
          expectedVersion: currentRoom.baseVersion,
          patches,
        });
        const savedStateHash = saved.roomStateHash ?? saved.contentHash;
        this.lastInternalSavedVersion = saved.version;
        this.lastInternalSavedContentHash = savedStateHash;
        lastSavedVersion = saved.version;

        // Reconcile liveLeaves with any newer keystrokes that arrived while persisting.
        const currentLeaves = this.loadLiveLeaves();
        const ackedByEditor: Record<string, Set<number>> = {};
        const persistedLeaves: Record<string, string> = {};
        const isLastChunk = chunkIdx + 1 >= chunks.length;
        let stillDirty = !isLastChunk;
        for (const [key, snap] of snapshotByKey) {
          persistedLeaves[key] = snap.text;
          mergeClientSeqs(ackedByEditor, snap.clientSeqs);
          const cur = currentLeaves[key];
          if (!cur) continue;
          if (cur.text === snap.text) {
            mergeClientSeqs(ackedByEditor, cur.clientSeqs);
            delete currentLeaves[key];
          } else {
            let remainingSeqs: Record<string, number> | undefined;
            if (cur.clientSeqs) {
              for (const [edKey, seq] of Object.entries(cur.clientSeqs)) {
                const flushedSeq = snap.clientSeqs[edKey];
                if (flushedSeq === undefined || seq > flushedSeq) {
                  if (!remainingSeqs) remainingSeqs = {};
                  remainingSeqs[edKey] = seq;
                }
              }
            }
            const nextLeaf: StoredLiveLeaf = {
              ...cur,
              locator: cur.afterFlushLocator ?? cur.locator,
              baseText: snap.text,
              ...(remainingSeqs ? { clientSeqs: remainingSeqs } : {}),
            };
            delete nextLeaf.afterFlushLocator;
            if (!remainingSeqs) {
              delete nextLeaf.clientSeqs;
            }
            currentLeaves[key] = nextLeaf;
            stillDirty = true;
          }
        }
        if (!stillDirty) {
          for (const cur of Object.values(currentLeaves)) {
            if (cur.text !== cur.baseText) {
              stillDirty = true;
              break;
            }
          }
        }
        this.saveLiveLeaves(currentLeaves);
        for (const key of snapshotByKey.keys()) {
          this.inFlightFlushKeys.delete(key);
        }

        const nextFlushDue =
          isLastChunk && stillDirty
            ? this.host.now() + INLINE_EDIT_ROOM_LIMITS.flushDebounceMs
            : null;
        currentRoom = {
          ...currentRoom,
          baseVersion: saved.version,
          baseContentHash: savedStateHash,
          sessionUserId: userId,
          conflictVersion: null,
          conflictContentHash: null,
          flushDueAt: nextFlushDue,
        };
        this.saveRoomState(currentRoom);
        if (nextFlushDue !== null) {
          await this.host.armAt(nextFlushDue);
        }

        const ackedSeqs = serializeAckedSeqs(ackedByEditor);
        // Q1 silent auto-save: inform connected editors of the saved version silently (zero toasts).
        this.broadcast(
          {
            type: "saved",
            version: saved.version,
            previousVersion: saved.previousVersion,
            coalesced: saved.coalesced,
            contentHash: saved.contentHash,
            editSessionId: saved.editSessionId,
            ...(ackedSeqs ? { ackedSeqs } : {}),
            ...(Object.keys(persistedLeaves).length > 0
              ? { persistedLeaves }
              : {}),
            ...(stillDirty ? { hasMoreDirty: true } : {}),
          },
          undefined,
          { skipStale: true },
        );

        // If a real external version/source change arrived while this chunk was in flight,
        // stop before flushing remaining chunks so finally() triggers conflict cleanly.
        if (
          chunkIdx + 1 < chunks.length &&
          this.pendingExternalVersions.length > 0
        ) {
          const hasExternalConflict = this.pendingExternalVersions.some(
            (ev) => {
              const evHash =
                typeof ev.meta?.contentHash === "string" &&
                ev.meta.contentHash.length > 0
                  ? ev.meta.contentHash
                  : null;
              if (ev.version > saved.version) return true;
              if (ev.version === saved.version) {
                return evHash !== null
                  ? evHash !== savedStateHash
                  : ev.meta?.coalesced === true;
              }
              return false;
            },
          );
          if (hasExternalConflict) {
            return {
              ok: false,
              error: `Version v${saved.version} was updated externally while you were editing. Your local edits are safe.`,
            };
          }
        }
      }

      return { ok: true, version: lastSavedVersion };
    } catch (err) {
      // If a revert (A -> B -> A) arrived while this failed flush was in flight,
      // prune no-op leaves (text === baseText) and clear stale afterFlushLocator.
      if (this.inFlightFlushKeys.size > 0) {
        const latestLeaves = this.loadLiveLeaves();
        let mutated = false;
        for (const key of this.inFlightFlushKeys) {
          const leaf = latestLeaves[key];
          if (!leaf) continue;
          if (leaf.text === leaf.baseText) {
            delete latestLeaves[key];
            mutated = true;
          } else if (leaf.afterFlushLocator) {
            delete leaf.afterFlushLocator;
            mutated = true;
          }
        }
        if (mutated) {
          this.saveLiveLeaves(latestLeaves);
        }
      }
      if (err instanceof ApiError) {
        if (err.code === "version_conflict" || err.code === "conflict") {
          const cv =
            typeof (err.details as { currentVersion?: unknown } | undefined)
              ?.currentVersion === "number"
              ? (err.details as { currentVersion: number }).currentVersion
              : currentRoom.baseVersion + 1;
          const message = `Version v${cv} was published while you were editing. Your local edits are safe.`;
          this.saveRoomState({
            ...currentRoom,
            conflictVersion: cv,
            flushDueAt: null,
          });
          this.broadcast({
            type: "conflict",
            currentVersion: cv,
            message,
          });
          return { ok: false, error: message };
        }
        if (err.code === "forbidden" || err.code === "not_found") {
          // Access revoked or flag turned off: close affected editor sockets cleanly.
          for (const ws of this.liveSockets()) {
            const m = this.readMeta(ws);
            if (err.code === "not_found" || m?.userId === userId) {
              this.closedSockets.add(ws);
              try {
                ws.close(4403, "access revoked");
              } catch {
                // ignore
              }
            }
          }
          if (this.liveSockets().length > 0) {
            this.broadcast({
              type: "presence",
              editors: this.presenceSnapshot(),
            });
          } else {
            this.saveRoomState(null);
            this.saveLiveLeaves({});
          }
          return { ok: false, error: err.message };
        }
        const message = err.message || "Couldn't save your last edit.";
        this.saveRoomState({ ...currentRoom, flushDueAt: null });
        this.broadcast({ type: "error", code: err.code, message });
        return { ok: false, error: message };
      }

      logError("inline_edit_room_flush_failed", err, {
        artifactId: this.host.artifactId(),
        reason,
      });
      const message = "Couldn't save your last edit. Keep typing or retry.";
      this.saveRoomState({ ...currentRoom, flushDueAt: null });
      this.broadcast({ type: "error", code: "internal", message });
      return { ok: false, error: message };
    } finally {
      this.inFlightFlushKeys.clear();
      this.internalFlushActive = false;
      if (this.pendingExternalVersions.length > 0) {
        const queued = this.pendingExternalVersions.splice(0);
        for (const ev of queued) {
          this.applyExternalVersion(ev.version, ev.meta);
        }
      }
    }
  }
}
