/**
 * StreamHub (#3998): Hibernatable WebSocket Durable Object per (ownerId, streamName).
 *
 * - Bounded in-memory ring buffer (STREAM_RING_BUFFER_SIZE = 200 frames, zero D1/SQLite writes).
 * - Rate cap (<= STREAM_MAX_FRAMES_PER_SEC = 5 frames/sec per producer, covering all frames).
 * - Frame size cap (<= STREAM_MAX_FRAME_BYTES = 16 KiB per frame, with fast string length pre-check).
 * - Bounded concurrent viewers (<= STREAM_MAX_VIEWERS = 50 per stream), with separate anonymous
 *   pool (<= STREAM_MAX_ANON_VIEWERS = 20) and per-actor caps so anonymous traffic cannot starve
 *   authenticated viewers.
 * - Socket TTL alarm (SOCKET_TTL_MS) + UserPresence revocation integration.
 * - Monotonic producer generation IDs to eliminate reconnect/close races.
 * - Bidirectional allowlisted callbacks: validates action ID against STREAM_ACTION_RE
 *   AND the producer's declared allowlist before forwarding to the connected producer.
 */
import { DurableObject } from "cloudflare:workers";
import {
  STREAM_ACTION_RE,
  STREAM_MAX_ALLOWLIST_ACTIONS,
  STREAM_MAX_FRAME_BYTES,
  STREAM_MAX_FRAMES_PER_SEC,
  STREAM_MAX_VIEWERS,
  STREAM_RING_BUFFER_SIZE,
} from "@oa/shared/stream-constants";
import type { StreamFrame, StreamHealth } from "@oa/shared/streams";
import { type Env, objectName } from "../env.js";
import { logError } from "../log.js";
import {
  INDEX_REPORT_MS,
  presenceStub,
  STREAM_PRESENCE_PREFIX,
  socketIndexStub,
} from "../runtime/presence.js";
import {
  AUTHZ_AT_HEADER,
  SOCKET_TTL_MS,
  SOCKET_TTL_SLACK_MS,
} from "../runtime/socket-constants.js";

/** Trusted internal headers from stream routes (never client-supplied). */
export const STREAM_ROLE_HEADER = "X-OA-Stream-Role";
export const STREAM_NAME_HEADER = "X-OA-Stream-Name";
export const STREAM_ACTOR_HEADER = "X-OA-Stream-Actor";
export const STREAM_ACTIONS_HEADER = "X-OA-Stream-Actions";

/** Anonymous (ip:) viewers share a smaller pool so they can never starve signed-in viewers. */
export const STREAM_MAX_ANON_VIEWERS = 20;
/** Max concurrent viewer sockets per signed-in actor. */
export const STREAM_MAX_VIEWERS_PER_USER = 10;
/** Max concurrent viewer sockets per anonymous actor (IPv4 or IPv6 /56). */
export const STREAM_MAX_VIEWERS_PER_ANON = 3;

export type StreamSocketRole = "producer" | "viewer";

interface SocketAttachment {
  kind: StreamSocketRole;
  actor: string;
  stream: string;
  /** Connect time (ms) for SOCKET_TTL_MS expiry alarm. */
  t: number;
  /** Monotonic generation ID for producer sockets (guards against reconnect close races). */
  gen?: number;
  /** Producer-declared allowlisted action IDs (persisted across hibernation). */
  allowedActions?: string[];
}

export type DispatchActionResult =
  | { ok: true }
  | {
      ok: false;
      code: "invalid_action" | "action_not_allowed" | "producer_offline";
    };

const encoder = new TextEncoder();

function parseAllowlist(raw: readonly unknown[]): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    if (typeof item !== "string") continue;
    const trimmed = item.trim();
    if (!STREAM_ACTION_RE.test(trimmed) || seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
    if (out.length >= STREAM_MAX_ALLOWLIST_ACTIONS) break;
  }
  return out;
}

export class StreamHub extends DurableObject<Env> {
  private streamName = "";
  private ring: StreamFrame[] = [];
  private seq = 0;
  private acceptedFrames = 0;
  private refusedFrames = 0;
  private lastFrameAt: number | null = null;
  /** Sliding 1-second window of accepted producer frame timestamps (ms). */
  private frameTimestamps: number[] = [];
  /** Monotonic generation of the active producer socket. */
  private producerGen = 0;
  /** Whether producerGen has been loaded from DO storage in this isolate. */
  private producerGenLoaded = false;
  /** Last producer generation for which an offline status was broadcast. */
  private lastOfflineGen = 0;
  /** Sockets explicitly closed by closeActor/closeAllSockets/close/error. */
  private closedSockets = new WeakSet<WebSocket>();
  /** When this instance last reported to the install socket index (ms; memory only). */
  private indexedAt = Number.NEGATIVE_INFINITY;

  /** Overridable in tests for deterministic rate-cap & TTL verification. */
  protected now(): number {
    return Date.now();
  }

  private async armAlarm(at: number): Promise<void> {
    const cur = await this.ctx.storage.getAlarm();
    if (cur === null || at < cur) {
      await this.ctx.storage.setAlarm(at);
    }
  }

  private streamPresenceKey(): string | null {
    const id = objectName(this.ctx, this.env);
    return id ? `${STREAM_PRESENCE_PREFIX}${id}` : null;
  }

  /**
   * Tells the install's socket index (presence.ts INSTALL_INDEX) that this
   * StreamHub holds a live socket, at most once per INDEX_REPORT_MS per
   * instance. Fails open: the index is for suspend cleanup, never access control.
   */
  private async reportToIndex(): Promise<void> {
    const now = this.now();
    if (now - this.indexedAt < INDEX_REPORT_MS) return;
    const idx = socketIndexStub(this.env);
    const key = this.streamPresenceKey();
    if (!idx || !key) return;
    try {
      await idx.seen(key);
      this.indexedAt = now;
    } catch (e) {
      logError("socket_index_failed", e);
    }
  }

  private async touchPresence(
    actor: string,
    authzAt: number,
  ): Promise<boolean> {
    const key = this.streamPresenceKey();
    const userId = actor.startsWith("u:") ? actor.slice(2) : "";
    const p = userId ? presenceStub(this.env, userId) : null;
    if (!p || !key) return true;
    try {
      return (await p.touch(key, authzAt)).ok;
    } catch (e) {
      logError("stream_presence_touch_failed", e);
      return false;
    }
  }

  private resolveStreamName(): string {
    if (this.streamName) return this.streamName;
    const anyWs = this.ctx.getWebSockets()[0];
    if (anyWs) {
      const att = anyWs.deserializeAttachment() as SocketAttachment | null;
      if (att?.stream) {
        this.streamName = att.stream;
        return this.streamName;
      }
    }
    const name = objectName(this.ctx, this.env) ?? "";
    const sep = name.indexOf(":");
    return sep >= 0 ? name.slice(sep + 1) : name;
  }

  /**
   * Loads the persisted producer generation from DO storage when this isolate
   * has not yet loaded it (e.g. after hibernation).
   */
  private async loadProducerGen(): Promise<number> {
    if (this.producerGenLoaded) return this.producerGen;
    const stored = (await this.ctx.storage.get<number>("producerGen")) ?? 0;
    const fromSockets = this.currentProducerGen();
    const max = Math.max(stored, fromSockets);
    if (max > this.producerGen) this.producerGen = max;
    this.producerGenLoaded = true;
    return this.producerGen;
  }

  /**
   * Returns the highest producer generation currently active (restoring from
   * hibernated socket attachments if this isolate just woke up).
   */
  private currentProducerGen(): number {
    if (this.producerGen > 0) return this.producerGen;
    let max = 0;
    for (const ws of this.ctx.getWebSockets("role:producer")) {
      const att = ws.deserializeAttachment() as SocketAttachment | null;
      if (
        att?.kind === "producer" &&
        typeof att.gen === "number" &&
        att.gen > 0 &&
        att.gen > max
      ) {
        max = att.gen;
      }
    }
    if (max > 0) this.producerGen = max;
    return this.producerGen;
  }

  /** Returns the active producer socket matching the current generation, or null. */
  private producerSocket(): WebSocket | null {
    const gen = this.currentProducerGen();
    if (gen <= 0 || gen === this.lastOfflineGen) return null;
    for (const ws of this.ctx.getWebSockets("role:producer")) {
      if (this.closedSockets.has(ws)) continue;
      const att = ws.deserializeAttachment() as SocketAttachment | null;
      if (att?.kind === "producer" && att.gen === gen) {
        return ws;
      }
    }
    return null;
  }

  private producerAllowlist(ws: WebSocket | null): string[] {
    if (!ws) return [];
    const att = ws.deserializeAttachment() as SocketAttachment | null;
    return Array.isArray(att?.allowedActions) ? att.allowedActions : [];
  }

  private broadcastViewers(payload: string): void {
    for (const viewer of this.ctx.getWebSockets("role:viewer")) {
      try {
        viewer.send(payload);
      } catch {
        // Socket is closing or already closed.
      }
    }
  }

  private handleProducerDisconnect(ws: WebSocket): void {
    let att: SocketAttachment | null = null;
    try {
      att = ws.deserializeAttachment() as SocketAttachment | null;
    } catch {
      return;
    }
    if (
      att?.kind !== "producer" ||
      typeof att.gen !== "number" ||
      att.gen <= 0
    ) {
      return;
    }
    if (this.lastOfflineGen === att.gen) return;
    // Superseded by a newer generation already recorded in memory.
    if (this.producerGen > att.gen) return;
    // Superseded by another live producer socket (even after hibernation when
    // `ws` may already be detached from `getWebSockets("role:producer")`).
    for (const other of this.ctx.getWebSockets("role:producer")) {
      if (other === ws) continue;
      try {
        const otherAtt =
          other.deserializeAttachment() as SocketAttachment | null;
        if (
          otherAtt?.kind === "producer" &&
          typeof otherAtt.gen === "number" &&
          otherAtt.gen > att.gen
        ) {
          return;
        }
      } catch {
        // closing
      }
    }
    if (this.producerGen < att.gen) this.producerGen = att.gen;
    this.lastOfflineGen = att.gen;
    this.broadcastViewers(
      JSON.stringify({ type: "status", producerConnected: false }),
    );
  }

  override async fetch(req: Request): Promise<Response> {
    if (req.headers.get("Upgrade")?.toLowerCase() !== "websocket") {
      return new Response("Expected WebSocket upgrade", { status: 426 });
    }
    const role = req.headers.get(STREAM_ROLE_HEADER);
    if (role !== "producer" && role !== "viewer") {
      return new Response("Invalid stream role", { status: 400 });
    }
    const stream = req.headers.get(STREAM_NAME_HEADER) ?? "";
    const actor = req.headers.get(STREAM_ACTOR_HEADER) ?? "";
    if (!stream || (!actor.startsWith("u:") && !actor.startsWith("ip:"))) {
      return new Response("Missing stream metadata", { status: 400 });
    }
    const rawAt = req.headers.get(AUTHZ_AT_HEADER);
    const authzAt = rawAt !== null ? Number(rawAt) : Number.NaN;
    const validAt = Number.isSafeInteger(authzAt) && authzAt >= 1;
    if ((actor.startsWith("u:") && !validAt) || (rawAt !== null && !validAt)) {
      return new Response("Missing or invalid authorization time", {
        status: 400,
      });
    }

    this.streamName = stream;
    const t = this.now();

    if (role === "viewer") {
      const anon = actor.startsWith("ip:");
      if (this.ctx.getWebSockets("role:viewer").length >= STREAM_MAX_VIEWERS) {
        return new Response("Too many viewers", { status: 429 });
      }
      if (
        anon &&
        this.ctx.getWebSockets("pool:anon").length >= STREAM_MAX_ANON_VIEWERS
      ) {
        return new Response("Too many anonymous viewers", { status: 429 });
      }
      const perActorCap = anon
        ? STREAM_MAX_VIEWERS_PER_ANON
        : STREAM_MAX_VIEWERS_PER_USER;
      if (this.ctx.getWebSockets(`va:${actor}`).length >= perActorCap) {
        return new Response("Too many viewer connections", { status: 429 });
      }

      const pair = new WebSocketPair();
      const server = pair[1];
      this.ctx.acceptWebSocket(server, [
        "role:viewer",
        anon ? "pool:anon" : "pool:user",
        `a:${actor}`,
        `va:${actor}`,
      ]);
      server.serializeAttachment({
        kind: "viewer",
        actor,
        stream,
        t,
      } satisfies SocketAttachment);
      await this.armAlarm(t + SOCKET_TTL_MS);

      if (
        actor.startsWith("u:") &&
        !(await this.touchPresence(actor, authzAt))
      ) {
        try {
          server.close(4403, "access_removed");
        } catch {
          // already closed
        }
        return new Response(null, { status: 101, webSocket: pair[0] });
      }
      await this.reportToIndex();

      // Immediately inform the viewer of producer liveness and replay the ring buffer.
      try {
        server.send(
          JSON.stringify({
            type: "status",
            producerConnected: this.producerSocket() !== null,
          }),
        );
        for (const frame of this.ring) {
          server.send(
            JSON.stringify({
              type: "frame",
              seq: frame.seq,
              ts: frame.ts,
              data: frame.data,
            }),
          );
        }
      } catch {
        // Closing during handshake.
      }
      return new Response(null, { status: 101, webSocket: pair[0] });
    }

    // Producer connection: accept the socket with pending gen: 0 BEFORE
    // awaiting touchPresence/loadProducerGen so a concurrent UserPresence
    // revocation (closeActor/closeAllSockets) always sees and closes it,
    // without bumping producerGen or evicting an active healthy producer.
    const rawActions = req.headers.get(STREAM_ACTIONS_HEADER);
    const allowedActions = rawActions
      ? parseAllowlist(rawActions.split(","))
      : [];

    const pair = new WebSocketPair();
    const server = pair[1];
    this.ctx.acceptWebSocket(server, ["role:producer", `a:${actor}`]);
    server.serializeAttachment({
      kind: "producer",
      actor,
      stream,
      t,
      gen: 0,
      allowedActions,
    } satisfies SocketAttachment);

    const ok =
      !actor.startsWith("u:") || (await this.touchPresence(actor, authzAt));
    const storedGen = ok ? await this.loadProducerGen() : 0;
    if (!ok || this.closedSockets.has(server)) {
      try {
        server.close(4403, "access_removed");
      } catch {
        // already closed
      }
      return new Response(null, { status: 101, webSocket: pair[0] });
    }

    const nextGen = Math.max(storedGen, this.currentProducerGen()) + 1;
    this.producerGen = nextGen;
    await this.ctx.storage.put("producerGen", this.producerGen);
    if (this.closedSockets.has(server)) {
      try {
        server.close(4403, "access_removed");
      } catch {
        // already closed
      }
      return new Response(null, { status: 101, webSocket: pair[0] });
    }
    if (this.producerGen !== nextGen) {
      try {
        server.close(4409, "replaced");
      } catch {
        // already closed
      }
      return new Response(null, { status: 101, webSocket: pair[0] });
    }
    server.serializeAttachment({
      kind: "producer",
      actor,
      stream,
      t,
      gen: nextGen,
      allowedActions,
    } satisfies SocketAttachment);
    for (const prev of this.ctx.getWebSockets("role:producer")) {
      if (prev === server) continue;
      try {
        const prevAtt = prev.deserializeAttachment() as SocketAttachment | null;
        if (
          prevAtt?.kind !== "producer" ||
          typeof prevAtt.gen !== "number" ||
          prevAtt.gen <= 0 ||
          prevAtt.gen >= nextGen
        ) {
          continue;
        }
        prev.close(4409, "replaced");
      } catch {
        // already closed
      }
    }
    await this.armAlarm(t + SOCKET_TTL_MS);
    await this.reportToIndex();

    if (
      this.producerGen === nextGen &&
      this.lastOfflineGen !== nextGen &&
      !this.closedSockets.has(server)
    ) {
      this.broadcastViewers(
        JSON.stringify({ type: "status", producerConnected: true }),
      );
    }
    return new Response(null, { status: 101, webSocket: pair[0] });
  }

  override webSocketMessage(ws: WebSocket, data: ArrayBuffer | string): void {
    const att = ws.deserializeAttachment() as SocketAttachment | null;
    const activeGen = this.currentProducerGen();
    if (
      att?.kind !== "producer" ||
      typeof att.gen !== "number" ||
      att.gen <= 0 ||
      activeGen <= 0 ||
      att.gen !== activeGen ||
      activeGen === this.lastOfflineGen ||
      this.closedSockets.has(ws)
    ) {
      // Viewers are strictly read-only over WebSocket; pending/superseded/errored producers are ignored.
      return;
    }

    // 1. Fast string length pre-check before allocating a UTF-8 buffer with TextEncoder.
    if (typeof data === "string" && data.length > STREAM_MAX_FRAME_BYTES) {
      this.refusedFrames++;
      try {
        ws.send(JSON.stringify({ type: "refused", reason: "frame_too_large" }));
      } catch {
        // closing
      }
      return;
    }

    // 2. Exact 16 KiB frame size cap before parsing.
    const byteLength =
      typeof data === "string"
        ? encoder.encode(data).byteLength
        : data.byteLength;
    if (byteLength > STREAM_MAX_FRAME_BYTES) {
      this.refusedFrames++;
      try {
        ws.send(JSON.stringify({ type: "refused", reason: "frame_too_large" }));
      } catch {
        // closing
      }
      return;
    }

    // 3. Parse JSON payload.
    const text =
      typeof data === "string" ? data : new TextDecoder().decode(data);
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      this.refusedFrames++;
      try {
        ws.send(JSON.stringify({ type: "refused", reason: "invalid_json" }));
      } catch {
        // closing
      }
      return;
    }

    // 4. Enforce <= 5 frames/sec sliding window rate cap uniformly across ALL producer frames.
    const t = this.now();
    const cutoff = t - 1000;
    while (
      this.frameTimestamps.length > 0 &&
      (this.frameTimestamps[0] as number) <= cutoff
    ) {
      this.frameTimestamps.shift();
    }
    if (this.frameTimestamps.length >= STREAM_MAX_FRAMES_PER_SEC) {
      this.refusedFrames++;
      try {
        ws.send(JSON.stringify({ type: "refused", reason: "rate_limited" }));
      } catch {
        // closing
      }
      return;
    }
    this.frameTimestamps.push(t);

    // 5. Producer control frame: declare/update allowlisted action IDs.
    if (
      typeof parsed === "object" &&
      parsed !== null &&
      !Array.isArray(parsed) &&
      (parsed as Record<string, unknown>).type === "allowlist" &&
      Array.isArray((parsed as Record<string, unknown>).actions)
    ) {
      const actions = parseAllowlist(
        (parsed as { actions: unknown[] }).actions,
      );
      ws.serializeAttachment({
        ...att,
        allowedActions: actions,
      } satisfies SocketAttachment);
      try {
        ws.send(JSON.stringify({ type: "allowlist_ack", actions }));
      } catch {
        // closing
      }
      return;
    }

    // 6. Accept frame, append to bounded 200-frame ring buffer, and fan out.
    this.acceptedFrames++;
    this.seq++;
    this.lastFrameAt = t;

    const frame: StreamFrame = { seq: this.seq, ts: t, data: parsed };
    this.ring.push(frame);
    if (this.ring.length > STREAM_RING_BUFFER_SIZE) {
      this.ring.shift();
    }

    const wire = JSON.stringify({
      type: "frame",
      seq: frame.seq,
      ts: frame.ts,
      data: frame.data,
    });
    this.broadcastViewers(wire);
  }

  override webSocketClose(ws: WebSocket): void {
    this.closedSockets.add(ws);
    this.handleProducerDisconnect(ws);
  }

  override webSocketError(ws: WebSocket, _error: unknown): void {
    this.closedSockets.add(ws);
    this.handleProducerDisconnect(ws);
    try {
      ws.close(1011, "error");
    } catch {
      // already closed
    }
  }

  /**
   * Closes sockets past SOCKET_TTL_MS (4408 reconnect) so revoked, deleted, or
   * downgraded viewers/producers cannot linger indefinitely.
   */
  override async alarm(): Promise<void> {
    const now = this.now();
    let next: number | null = null;
    for (const ws of this.ctx.getWebSockets()) {
      let t = 0;
      try {
        t = (ws.deserializeAttachment() as SocketAttachment | null)?.t ?? 0;
      } catch {
        // closed
      }
      if (now - t >= SOCKET_TTL_MS - SOCKET_TTL_SLACK_MS) {
        this.handleProducerDisconnect(ws);
        try {
          ws.close(4408, "reconnect");
        } catch {
          // already closed
        }
      } else {
        next =
          next === null ? t + SOCKET_TTL_MS : Math.min(next, t + SOCKET_TTL_MS);
      }
    }
    if (next !== null) {
      await this.armAlarm(next);
    }
  }

  /** Inspect stream health for the stream_health MCP tool and health route. */
  health(streamOverride?: string): StreamHealth {
    const producer = this.producerSocket();
    return {
      stream: streamOverride || this.resolveStreamName() || "unknown",
      producerConnected: producer !== null,
      lastFrameAt: this.lastFrameAt,
      acceptedFrames: this.acceptedFrames,
      refusedFrames: this.refusedFrames,
      activeViewers: this.ctx.getWebSockets("role:viewer").length,
      bufferedFrames: this.ring.length,
      allowedActions: this.producerAllowlist(producer),
    };
  }

  /**
   * Forward an allowlisted action ID to the connected producer.
   * Caller (route handler) MUST have already verified editor/owner role server-side.
   */
  dispatchAction(action: string, actor: string): DispatchActionResult {
    if (!STREAM_ACTION_RE.test(action)) {
      return { ok: false, code: "invalid_action" };
    }
    const producer = this.producerSocket();
    if (!producer) {
      return { ok: false, code: "producer_offline" };
    }
    const allowed = this.producerAllowlist(producer);
    if (!allowed.includes(action)) {
      return { ok: false, code: "action_not_allowed" };
    }
    try {
      producer.send(
        JSON.stringify({
          type: "action",
          action,
          actor,
          ts: this.now(),
        }),
      );
      return { ok: true };
    } catch {
      return { ok: false, code: "producer_offline" };
    }
  }

  /** Close all sockets belonging to one actor (invoked by UserPresence revocation). */
  closeActor(actor: string, reason: string): number {
    const socks = this.ctx.getWebSockets(`a:${actor}`);
    const msg = String(reason).slice(0, 120);
    for (const ws of socks) {
      this.closedSockets.add(ws);
      this.handleProducerDisconnect(ws);
      try {
        ws.close(4403, msg);
      } catch {
        // already closed
      }
    }
    return socks.length;
  }

  /** Close all sockets in this hub (invoked by UserPresence install suspend). */
  closeAllSockets(reason: string): number {
    const socks = this.ctx.getWebSockets();
    const msg = String(reason).slice(0, 120);
    for (const ws of socks) {
      this.closedSockets.add(ws);
      try {
        ws.close(4403, msg);
      } catch {
        // already closed
      }
    }
    return socks.length;
  }
}

export function streamHubStub(
  env: Pick<Env, "STREAM_HUB">,
  ownerId: string,
  streamName: string,
): DurableObjectStub<StreamHub> | null {
  const ns = env.STREAM_HUB;
  if (!ns) return null;
  return ns.get(ns.idFromName(`${ownerId}:${streamName}`));
}
