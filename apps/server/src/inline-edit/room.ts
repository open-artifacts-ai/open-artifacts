import {
  accessChangedCloseReason,
  INLINE_EDIT_COLLAB_COLORS,
  INLINE_EDIT_ROOM_LIMITS,
  InlineEditClientMessageSchema,
  type InlineEditEditorPresence,
  type InlineEditInput,
  type InlineEditLiveLeaf,
  type InlineEditLocator,
  type InlineEditPatch,
  type InlineEditResult,
  type InlineEditServerMessage,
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
  editSessionId: string;
  sessionUserId: string | null;
  lastEditorUserId: string | null;
  flushDueAt: number | null;
  conflictVersion: number | null;
  hasEditedInRoom: boolean;
}

interface StoredLiveLeaf extends InlineEditLiveLeaf {
  updatedByUserId: string;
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
  persist(userId: string, input: InlineEditInput): Promise<InlineEditResult>;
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
  private readonly msgRate = new WeakMap<WebSocket, number[]>();
  private flushChain: Promise<void> = Promise.resolve();
  private internalFlushActive = false;
  private lastInternalSavedVersion = 0;

  constructor(host: InlineEditRoomHost) {
    this.host = host;
  }

  private liveSockets(exclude?: WebSocket): WebSocket[] {
    const out: WebSocket[] = [];
    for (const ws of this.host.ctx.getWebSockets(INLINE_EDIT_TAG)) {
      if (ws === exclude || this.closedSockets.has(ws)) continue;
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
    return (
      this.host.ctx.storage.kv.get<Record<string, StoredLiveLeaf>>(
        LIVE_LEAVES_KV_KEY,
      ) ?? {}
    );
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

  private broadcast(msg: InlineEditServerMessage, exclude?: WebSocket): void {
    const sockets = this.liveSockets(exclude);
    if (sockets.length === 0) return;
    const payload = JSON.stringify(msg);
    for (const ws of sockets) {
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

    const active = this.liveSockets();
    if (active.length >= INLINE_EDIT_ROOM_LIMITS.maxEditorsPerRoom) {
      return new Response("Inline edit room is full", { status: 429 });
    }
    const actorTag = `ie:a:${actor}`;
    const actorSockets = this.host.ctx
      .getWebSockets(actorTag)
      .filter((ws) => !this.closedSockets.has(ws));
    if (actorSockets.length >= INLINE_EDIT_ROOM_LIMITS.maxSocketsPerEditor) {
      return new Response("Too many inline edit connections", { status: 429 });
    }

    const activeMetas = active
      .map((ws) => this.readMeta(ws))
      .filter((m): m is InlineEditSocketMeta => m !== null);
    const color = pickCollaboratorColor(user.userId, activeMetas);
    const editorKey = `ed-${newId().slice(0, 12)}`;
    const t = this.host.now();
    const meta: InlineEditSocketMeta = {
      kind: "ie",
      t,
      editorKey,
      userId: user.userId,
      displayName: user.displayName,
      initials: user.initials,
      color,
      focusedLeafId: null,
      focusedLocator: null,
    };

    const pair = new WebSocketPair();
    this.host.ctx.acceptWebSocket(pair[1], [
      INLINE_EDIT_TAG,
      actorTag,
      `a:${actor}`,
    ]);
    pair[1].serializeAttachment(meta);
    await this.host.armAt(t + this.host.socketTtlMs);

    // Anti-race access revocation check (mirrors ArtifactRuntime /events).
    const changed = this.host.accessChangedAt();
    const stale = changed !== null && authzAt <= changed + SKEW_MS;
    if (stale || !(await this.host.touchPresence(userId, authzAt))) {
      const retry =
        stale && changed !== null
          ? Math.min(
              SKEW_MS + STALE_RETRY_MARGIN_MS,
              Math.max(
                STALE_RETRY_MARGIN_MS,
                changed + SKEW_MS + STALE_RETRY_MARGIN_MS - this.host.now(),
              ),
            )
          : null;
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

    // Initialize or reconcile room state for this live editing session.
    let room = this.loadRoomState();
    const leaves = this.loadLiveLeaves();
    const hasDirty = Object.keys(leaves).length > 0;
    if (!room || (active.length === 0 && !hasDirty)) {
      room = {
        baseVersion: connectVersion,
        editSessionId: `ie-${newId()}`,
        sessionUserId: user.userId,
        lastEditorUserId: user.userId,
        flushDueAt: null,
        conflictVersion: null,
        hasEditedInRoom: false,
      };
      this.saveRoomState(room);
    } else if (connectVersion > room.baseVersion) {
      if (hasDirty || room.hasEditedInRoom) {
        room = {
          ...room,
          conflictVersion: Math.max(room.conflictVersion ?? 0, connectVersion),
          flushDueAt: null,
        };
        this.saveRoomState(room);
      } else {
        room = { ...room, baseVersion: connectVersion };
        this.saveRoomState(room);
      }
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

    this.broadcast({ type: "presence", editors }, pair[1]);
    await this.host.reportToIndex();
    return new Response(null, { status: 101, webSocket: pair[0] });
  }

  /** Handles an incoming client WebSocket frame on an `ie`-tagged socket. */
  async handleMessage(ws: WebSocket, raw: string | ArrayBuffer): Promise<void> {
    if (this.closedSockets.has(ws)) return;
    const meta = this.readMeta(ws);
    if (!meta) {
      try {
        ws.close(1008, "invalid socket");
      } catch {
        // ignore
      }
      return;
    }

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
      const leaves = this.loadLiveLeaves();
      const existing = leaves[msg.leafId];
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
      if (msg.afterText === baseText) {
        delete leaves[msg.leafId];
      } else {
        leaves[msg.leafId] = {
          leafId: msg.leafId,
          locator: existing ? existing.locator : msg.locator,
          baseText,
          text: msg.afterText,
          updatedBy: meta.editorKey,
          updatedByUserId: meta.userId,
        };
      }
      this.saveLiveLeaves(leaves);

      const room = this.loadRoomState();
      if (room) {
        const hasPending = Object.keys(leaves).length > 0;
        const due =
          hasPending && room.conflictVersion === null
            ? this.host.now() + INLINE_EDIT_ROOM_LIMITS.flushDebounceMs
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
      );
      return;
    }

    if (msg.type === "flush") {
      const outcome = await this.flushPendingSerialized(
        "explicit",
        meta.userId,
      );
      if (msg.requestId) {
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
      return;
    }

    // Last editor left: flush any remaining coalesced edits cleanly.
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
    // Reset ephemeral room state once empty and fully flushed.
    if (
      this.liveSockets().length === 0 &&
      Object.keys(this.loadLiveLeaves()).length === 0
    ) {
      this.saveRoomState(null);
    }
  }

  /** Called when ArtifactRuntime closes sockets due to access revocation. */
  onSocketsClosed(): void {
    const remaining = this.liveSockets();
    if (remaining.length > 0) {
      this.broadcast({ type: "presence", editors: this.presenceSnapshot() });
    } else if (Object.keys(this.loadLiveLeaves()).length === 0) {
      this.saveRoomState(null);
    }
  }

  /**
   * Called by ArtifactRuntime whenever any version event is broadcast.
   * Detects concurrent external/agent publishes and notifies live room editors immediately.
   */
  onExternalVersion(version: number): void {
    if (this.internalFlushActive || version === this.lastInternalSavedVersion) {
      return;
    }
    const sockets = this.liveSockets();
    if (sockets.length === 0) return;
    const room = this.loadRoomState();
    if (!room) return;
    if (version <= room.baseVersion) return;

    this.saveRoomState({
      ...room,
      conflictVersion: Math.max(room.conflictVersion ?? 0, version),
      flushDueAt: null,
    });
    this.broadcast({
      type: "conflict",
      currentVersion: version,
      message: `Version v${version} was published while you were editing. Your local edits are safe.`,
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
    reason: "alarm" | "explicit" | "last_disconnect",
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
    reason: "alarm" | "explicit" | "last_disconnect",
    preferredUserId?: string,
  ): Promise<{ ok: boolean; version?: number; error?: string }> {
    const room = this.loadRoomState();
    const leaves = this.loadLiveLeaves();
    const entries = Object.values(leaves).filter(
      (leaf) => leaf.text !== leaf.baseText,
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
        .map((ws) => this.readMeta(ws)?.userId)
        .filter((id): id is string => Boolean(id)),
    );
    const userId =
      (room.sessionUserId && connectedUserIds.has(room.sessionUserId)
        ? room.sessionUserId
        : null) ??
      preferredUserId ??
      room.lastEditorUserId ??
      entries[entries.length - 1]?.updatedByUserId ??
      null;
    if (!userId) {
      return { ok: false, error: "No authorized editor available to save." };
    }

    const patches: InlineEditPatch[] = entries.map((leaf) => ({
      locator: leaf.locator,
      beforeText: leaf.baseText,
      afterText: leaf.text,
    }));
    const snapshotByLeaf = new Map(
      entries.map((leaf) => [leaf.leafId, leaf.text]),
    );

    this.internalFlushActive = true;
    try {
      const saved = await this.host.persist(userId, {
        editSessionId: room.editSessionId,
        expectedVersion: room.baseVersion,
        patches,
      });
      this.lastInternalSavedVersion = saved.version;

      // Reconcile liveLeaves with any newer keystrokes that arrived while persisting.
      const currentLeaves = this.loadLiveLeaves();
      let stillDirty = false;
      for (const [leafId, flushedText] of snapshotByLeaf) {
        const cur = currentLeaves[leafId];
        if (!cur) continue;
        if (cur.text === flushedText) {
          delete currentLeaves[leafId];
        } else {
          currentLeaves[leafId] = { ...cur, baseText: flushedText };
          stillDirty = true;
        }
      }
      for (const cur of Object.values(currentLeaves)) {
        if (cur.text !== cur.baseText) {
          stillDirty = true;
          break;
        }
      }
      this.saveLiveLeaves(currentLeaves);

      const nextFlushDue = stillDirty
        ? this.host.now() + INLINE_EDIT_ROOM_LIMITS.flushDebounceMs
        : null;
      this.saveRoomState({
        ...room,
        baseVersion: saved.version,
        sessionUserId: userId,
        conflictVersion: null,
        flushDueAt: nextFlushDue,
      });
      if (nextFlushDue !== null) {
        await this.host.armAt(nextFlushDue);
      }

      // Q1 silent auto-save: inform connected editors of the saved version silently (zero toasts).
      this.broadcast({
        type: "saved",
        version: saved.version,
        previousVersion: saved.previousVersion,
        coalesced: saved.coalesced,
        contentHash: saved.contentHash,
        editSessionId: saved.editSessionId,
      });

      return { ok: true, version: saved.version };
    } catch (err) {
      if (err instanceof ApiError) {
        if (err.code === "version_conflict" || err.code === "conflict") {
          const cv =
            typeof (err.details as { currentVersion?: unknown } | undefined)
              ?.currentVersion === "number"
              ? (err.details as { currentVersion: number }).currentVersion
              : room.baseVersion + 1;
          const message = `Version v${cv} was published while you were editing. Your local edits are safe.`;
          this.saveRoomState({
            ...room,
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
        this.saveRoomState({ ...room, flushDueAt: null });
        this.broadcast({ type: "error", code: err.code, message });
        return { ok: false, error: message };
      }

      logError("inline_edit_room_flush_failed", err, {
        artifactId: this.host.artifactId(),
        reason,
      });
      const message = "Couldn't save your last edit. Keep typing or retry.";
      this.saveRoomState({ ...room, flushDueAt: null });
      this.broadcast({ type: "error", code: "internal", message });
      return { ok: false, error: message };
    } finally {
      this.internalFlushActive = false;
    }
  }
}
