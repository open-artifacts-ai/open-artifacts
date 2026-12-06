/**
 * StreamHub (#3998): Hibernatable WebSocket Durable Object per (ownerId, streamName).
 *
 * - Bounded in-memory ring buffer (STREAM_RING_BUFFER_SIZE = 200 frames, zero D1/SQLite writes).
 * - Rate cap (<= STREAM_MAX_FRAMES_PER_SEC = 5 frames/sec per producer).
 * - Frame size cap (<= STREAM_MAX_FRAME_BYTES = 16 KiB per frame).
 * - Bounded concurrent viewers (<= STREAM_MAX_VIEWERS = 50 per stream).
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
  type StreamFrame,
  type StreamHealth,
} from "@oa/shared";
import type { Env } from "../env.js";

/** Trusted internal headers from stream routes (never client-supplied). */
export const STREAM_ROLE_HEADER = "X-OA-Stream-Role";
export const STREAM_NAME_HEADER = "X-OA-Stream-Name";
export const STREAM_ACTOR_HEADER = "X-OA-Stream-Actor";
export const STREAM_ACTIONS_HEADER = "X-OA-Stream-Actions";

export type StreamSocketRole = "producer" | "viewer";

interface SocketAttachment {
  kind: StreamSocketRole;
  actor: string;
  stream: string;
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
  /** Sliding 1-second window of accepted frame timestamps (ms). */
  private frameTimestamps: number[] = [];

  /** Overridable in tests for deterministic rate-cap verification. */
  protected now(): number {
    return Date.now();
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
    const name = this.ctx.id.name ?? "";
    const sep = name.indexOf(":");
    return sep >= 0 ? name.slice(sep + 1) : name;
  }

  private producerSocket(): WebSocket | null {
    const producers = this.ctx.getWebSockets("role:producer");
    return producers[0] ?? null;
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
    if (!stream || !actor) {
      return new Response("Missing stream metadata", { status: 400 });
    }
    this.streamName = stream;

    if (role === "viewer") {
      if (this.ctx.getWebSockets("role:viewer").length >= STREAM_MAX_VIEWERS) {
        return new Response("Too many viewers", { status: 429 });
      }
      const pair = new WebSocketPair();
      const server = pair[1];
      this.ctx.acceptWebSocket(server, ["role:viewer", `a:${actor}`]);
      server.serializeAttachment({
        kind: "viewer",
        actor,
        stream,
      } satisfies SocketAttachment);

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

    // Producer connection: replace any prior producer socket cleanly.
    for (const prev of this.ctx.getWebSockets("role:producer")) {
      try {
        prev.close(4409, "replaced");
      } catch {
        // already closed
      }
    }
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
      allowedActions,
    } satisfies SocketAttachment);

    this.broadcastViewers(
      JSON.stringify({ type: "status", producerConnected: true }),
    );
    return new Response(null, { status: 101, webSocket: pair[0] });
  }

  override webSocketMessage(ws: WebSocket, data: ArrayBuffer | string): void {
    const att = ws.deserializeAttachment() as SocketAttachment | null;
    if (!att || att.kind !== "producer") {
      // Viewers are strictly read-only over WebSocket; actions go via authenticated HTTP POST.
      return;
    }

    // 1. Enforce 16 KiB frame size cap before parsing.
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

    // 2. Parse JSON payload.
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

    // 3. Producer control frame: declare/update allowlisted action IDs.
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

    // 4. Enforce <= 5 frames/sec sliding window rate cap.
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

    // 5. Accept frame, append to bounded 200-frame ring buffer, and fan out.
    this.frameTimestamps.push(t);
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
    const att = ws.deserializeAttachment() as SocketAttachment | null;
    if (att?.kind === "producer") {
      // Only notify offline if no replacement producer is currently connected.
      const remaining = this.ctx
        .getWebSockets("role:producer")
        .filter((s) => s !== ws);
      if (remaining.length === 0) {
        this.broadcastViewers(
          JSON.stringify({ type: "status", producerConnected: false }),
        );
      }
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

  /** Close all sockets belonging to one actor (e.g. on access revocation). */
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
