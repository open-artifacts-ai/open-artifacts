import {
  type ArtifactEvent,
  LIVE_PRESENTATION_IDLE_MS,
  LIVE_PRESENTATION_LIMITS,
  type LivePresentationAction,
  type LivePresentationState,
  newId,
} from "@oa/shared";
import type { SocketMeta } from "./viewer-presence.js";

/** Internal upgrade header set by routes when `slides.live_present` is on for this caller (#5256). */
export const EVENTS_LIVE_PRESENT_HEADER = "X-OA-Live-Present";
/** Hibernation tag placed on `/events` sockets eligible for `live_presentation` frames. */
export const EVENTS_LIVE_PRESENT_TAG = "~ev:lp";
/** KV key holding persisted live presentation state (survives DO hibernation). */
export const LIVE_PRESENT_STATE_KEY = "lp:state";
/** KV key holding the last broadcast viewerCount (kept separate so joins/leaves never bump updatedAt). */
const LIVE_PRESENT_VIEWER_COUNT_KEY = "lp:vc";
/** KV key holding when viewerCount was last broadcast (ms) for coalescing bursty joins/leaves. */
const LIVE_PRESENT_VC_SENT_AT_KEY = "lp:vcAt";
/** KV key flagging a pending coalesced viewerCount flush. */
const LIVE_PRESENT_VC_DIRTY_KEY = "lp:vcDirty";
/** Coalescing window for viewerCount-only broadcasts during connect/disconnect bursts. */
export const LIVE_PRESENT_VIEWER_COUNT_COALESCE_MS = 1_000;

/** Durable state stored inside ArtifactRuntime KV (`viewerCount` is always computed live). */
export interface StoredLivePresentation {
  sessionId: string;
  presenterUserId: string;
  presenterName: string;
  version: number;
  index: number;
  step: number;
  blank: boolean;
  startedAt: number;
  updatedAt: number;
}

export interface LivePresenter {
  userId: string;
  name: string;
}

export type LivePresentationActionResult =
  | { ok: true; presentation: LivePresentationState | null }
  | { ok: false; code: "conflict"; message: string };

export interface LivePresentationDeps {
  ctx: DurableObjectState;
  now: () => number;
  armAt: (due: number) => Promise<void>;
  /** Revalidates `slides.live_present` (fail closed). */
  isEnabled: () => Promise<boolean>;
}

function toWireState(
  stored: StoredLivePresentation,
  active: boolean,
  viewerCount: number,
  includePresenterId: boolean,
): LivePresentationState {
  return {
    active,
    sessionId: stored.sessionId,
    ...(includePresenterId ? { presenterUserId: stored.presenterUserId } : {}),
    presenterName: stored.presenterName,
    version: stored.version,
    index: stored.index,
    step: stored.step,
    blank: active ? stored.blank : false,
    startedAt: stored.startedAt,
    updatedAt: stored.updatedAt,
    viewerCount,
  };
}

function encodeFrame(presentation: LivePresentationState): string {
  const frame: ArtifactEvent = {
    type: "live_presentation",
    presentation,
  };
  return JSON.stringify(frame);
}

/**
 * Hibernation-safe Live Presentation room hosted inside `ArtifactRuntime` (#5256).
 *
 * - Persists active session state in `ctx.storage.kv` so it survives DO hibernation.
 * - Counts and broadcasts ONLY to admitted live-presentation `/events` sockets
 *   (`EVENTS_LIVE_PRESENT_TAG` AND `meta.lp === true`, set strictly after async
 *   revocation checks pass) so revoked/unadmitted or flag-off sockets never leak
 *   or skew `viewerCount`.
 * - Revalidates `slides.live_present` on connect/disconnect/alarm so disabling the
 *   flag immediately suppresses broadcasts and storage mutations even for existing
 *   tagged sockets.
 * - Projects `presenterUserId` only to named viewers (`meta.named === true`) and
 *   authenticated presenter responses, omitting it for anonymous/public viewers.
 * - Enforces `sessionId`, `expectedVersion`, and `presenterUserId` on `sync`/`heartbeat`
 *   so stale commands after handoff or expiry return `409 conflict`.
 * - Coalesces viewerCount-only updates over `LIVE_PRESENT_VIEWER_COUNT_COALESCE_MS`.
 * - Coordinates its 5-minute idle auto-expiry through `armAt` / `onAlarm` without
 *   clobbering other DO alarms.
 * - Never accepts, stores, returns, or broadcasts speaker notes.
 */
export class LivePresentationRoom {
  constructor(private readonly deps: LivePresentationDeps) {}

  private get kv() {
    return this.deps.ctx.storage.kv;
  }

  private stored(): StoredLivePresentation | null {
    return this.kv.get<StoredLivePresentation>(LIVE_PRESENT_STATE_KEY) ?? null;
  }

  private async checkEnabled(): Promise<boolean> {
    try {
      return (await this.deps.isEnabled()) === true;
    } catch {
      return false;
    }
  }

  private metaOf(ws: WebSocket): SocketMeta | null {
    return ws.deserializeAttachment() as SocketMeta | null;
  }

  private isAdmitted(ws: WebSocket): boolean {
    if (ws.readyState !== WebSocket.OPEN) return false;
    return this.metaOf(ws)?.lp === true;
  }

  /** Marks a socket ineligible for future live-presentation counts or broadcasts. */
  detach(ws: WebSocket): void {
    const meta = this.metaOf(ws);
    if (!meta?.lp) return;
    const { lp: _lp, ...rest } = meta;
    ws.serializeAttachment(rest satisfies SocketMeta);
  }

  /** Marks a socket admitted after async revocation checks succeed. */
  admit(ws: WebSocket): boolean {
    if (ws.readyState !== WebSocket.OPEN) return false;
    const meta = this.metaOf(ws);
    if (!meta) return false;
    ws.serializeAttachment({ ...meta, lp: true } satisfies SocketMeta);
    return true;
  }

  /** Computes the live count of admitted live-presentation `/events` sockets. */
  viewerCount(exclude?: WebSocket | ReadonlySet<WebSocket>): number {
    const excluded =
      exclude instanceof Set ? exclude : exclude ? new Set([exclude]) : null;
    let count = 0;
    for (const ws of this.deps.ctx.getWebSockets(EVENTS_LIVE_PRESENT_TAG)) {
      if (excluded?.has(ws)) continue;
      if (this.isAdmitted(ws)) count++;
    }
    return count;
  }

  /** Returns the next live-presentation deadline (expiry or coalesced flush), or Infinity. */
  nextAlarmAt(): number {
    const s = this.stored();
    if (!s) return Number.POSITIVE_INFINITY;
    let due = s.updatedAt + LIVE_PRESENTATION_IDLE_MS;
    if (this.kv.get<boolean>(LIVE_PRESENT_VC_DIRTY_KEY)) {
      const sentAt = this.kv.get<number>(LIVE_PRESENT_VC_SENT_AT_KEY) ?? 0;
      due = Math.min(due, sentAt + LIVE_PRESENT_VIEWER_COUNT_COALESCE_MS);
    }
    return due;
  }

  private clearViewerCountMeta(): void {
    this.kv.delete(LIVE_PRESENT_VIEWER_COUNT_KEY);
    this.kv.delete(LIVE_PRESENT_VC_SENT_AT_KEY);
    this.kv.delete(LIVE_PRESENT_VC_DIRTY_KEY);
  }

  /** Reads the active session, lazily expiring and broadcasting ended state if stale. */
  private readActive(
    now: number,
    expireExclude?: WebSocket | ReadonlySet<WebSocket>,
  ): StoredLivePresentation | null {
    const s = this.stored();
    if (!s) return null;
    if (now >= s.updatedAt + LIVE_PRESENTATION_IDLE_MS) {
      this.endStored(s, now, expireExclude);
      return null;
    }
    return s;
  }

  /**
   * Encodes audience-specific frames once per broadcast:
   * - `named` (`meta.named === true`): includes `presenterUserId`.
   * - `anon` (`meta.named !== true`): omits `presenterUserId`.
   */
  private broadcast(
    stored: StoredLivePresentation,
    active: boolean,
    viewerCount: number,
    now: number,
    exclude?: WebSocket | ReadonlySet<WebSocket>,
    persistMeta = true,
  ): void {
    const excluded =
      exclude instanceof Set ? exclude : exclude ? new Set([exclude]) : null;
    let namedText: string | null = null;
    let anonText: string | null = null;
    for (const ws of this.deps.ctx.getWebSockets(EVENTS_LIVE_PRESENT_TAG)) {
      if (excluded?.has(ws)) continue;
      if (ws.readyState !== WebSocket.OPEN) continue;
      const meta = this.metaOf(ws);
      if (meta?.lp !== true) continue;
      let text: string;
      if (meta.named === true) {
        if (namedText === null) {
          namedText = encodeFrame(
            toWireState(stored, active, viewerCount, true),
          );
        }
        text = namedText;
      } else {
        if (anonText === null) {
          anonText = encodeFrame(
            toWireState(stored, active, viewerCount, false),
          );
        }
        text = anonText;
      }
      try {
        ws.send(text);
      } catch {
        // Closing socket.
      }
    }
    if (persistMeta) {
      this.kv.put(LIVE_PRESENT_VIEWER_COUNT_KEY, viewerCount);
      this.kv.put(LIVE_PRESENT_VC_SENT_AT_KEY, now);
      this.kv.delete(LIVE_PRESENT_VC_DIRTY_KEY);
    }
  }

  private endStored(
    s: StoredLivePresentation,
    now: number,
    exclude?: WebSocket | ReadonlySet<WebSocket>,
  ): LivePresentationState {
    this.kv.delete(LIVE_PRESENT_STATE_KEY);
    this.clearViewerCountMeta();
    const endedStored: StoredLivePresentation = {
      ...s,
      version: s.version + 1,
      blank: false,
      updatedAt: now,
    };
    const count = this.viewerCount(exclude);
    this.broadcast(endedStored, false, count, now, exclude, false);
    return toWireState(endedStored, false, count, true);
  }

  private async scheduleOrBroadcastViewerCount(
    active: StoredLivePresentation,
    count: number,
    now: number,
    exclude?: WebSocket | ReadonlySet<WebSocket>,
  ): Promise<void> {
    const lastCount = this.kv.get<number>(LIVE_PRESENT_VIEWER_COUNT_KEY);
    if (lastCount === count) {
      this.kv.delete(LIVE_PRESENT_VC_DIRTY_KEY);
      return;
    }
    const lastSentAt = this.kv.get<number>(LIVE_PRESENT_VC_SENT_AT_KEY);
    if (
      lastSentAt === undefined ||
      now >= lastSentAt + LIVE_PRESENT_VIEWER_COUNT_COALESCE_MS
    ) {
      this.broadcast(active, true, count, now, exclude, true);
      return;
    }
    this.kv.put(LIVE_PRESENT_VC_DIRTY_KEY, true);
    await this.deps.armAt(lastSentAt + LIVE_PRESENT_VIEWER_COUNT_COALESCE_MS);
  }

  /**
   * Handles `start`, `sync`, `heartbeat`, and `end` from an authorized editor.
   * Caller (`page-reads/live-presentation.ts`) enforces `slides.live_present`
   * with `allowStale: false`, `can.edit`, and Slides format check first.
   */
  async handleAction(
    action: LivePresentationAction,
    presenter: LivePresenter,
  ): Promise<LivePresentationActionResult> {
    const now = this.deps.now();
    const current = this.readActive(now);
    const presenterName =
      Array.from(presenter.name.trim())
        .slice(0, LIVE_PRESENTATION_LIMITS.maxPresenterNameChars)
        .join("") || "Presenter";

    if (action.action === "end") {
      if (!current) return { ok: true, presentation: null };
      if (action.sessionId && action.sessionId !== current.sessionId) {
        return {
          ok: false,
          code: "conflict",
          message:
            "Live presentation session changed. Reload before ending it.",
        };
      }
      return { ok: true, presentation: this.endStored(current, now) };
    }

    if (action.action === "start") {
      // Explicit start/takeover by an authorized editor; bumps version so any
      // previous presenter's stale sync/heartbeat commands are rejected with 409.
      const next: StoredLivePresentation = current
        ? {
            sessionId: current.sessionId,
            presenterUserId: presenter.userId,
            presenterName,
            version: current.version + 1,
            index: action.index,
            step: action.step,
            blank: action.blank,
            startedAt: current.startedAt,
            updatedAt: now,
          }
        : {
            sessionId: newId(),
            presenterUserId: presenter.userId,
            presenterName,
            version: 1,
            index: action.index,
            step: action.step,
            blank: action.blank,
            startedAt: now,
            updatedAt: now,
          };
      this.kv.put(LIVE_PRESENT_STATE_KEY, next);
      await this.deps.armAt(now + LIVE_PRESENTATION_IDLE_MS);
      const count = this.viewerCount();
      this.broadcast(next, true, count, now);
      return {
        ok: true,
        presentation: toWireState(next, true, count, true),
      };
    }

    if (!current) {
      return {
        ok: false,
        code: "conflict",
        message: "No active live presentation session. Start a session first.",
      };
    }

    if (action.sessionId !== current.sessionId) {
      return {
        ok: false,
        code: "conflict",
        message:
          "Live presentation session changed. Reload or start presenting again.",
      };
    }

    if (action.expectedVersion !== current.version) {
      return {
        ok: false,
        code: "conflict",
        message: "Live presentation state is out of date. Sync and try again.",
      };
    }

    if (current.presenterUserId !== presenter.userId) {
      return {
        ok: false,
        code: "conflict",
        message:
          "Another presenter controls this session. Start presenting to take over.",
      };
    }

    if (action.action === "heartbeat") {
      const next: StoredLivePresentation = {
        ...current,
        updatedAt: now,
      };
      this.kv.put(LIVE_PRESENT_STATE_KEY, next);
      await this.deps.armAt(now + LIVE_PRESENTATION_IDLE_MS);
      return {
        ok: true,
        presentation: toWireState(next, true, this.viewerCount(), true),
      };
    }

    const next: StoredLivePresentation = {
      sessionId: current.sessionId,
      presenterUserId: presenter.userId,
      presenterName,
      version: current.version + 1,
      index: action.index,
      step: action.step,
      blank: action.blank,
      startedAt: current.startedAt,
      updatedAt: now,
    };
    this.kv.put(LIVE_PRESENT_STATE_KEY, next);
    await this.deps.armAt(now + LIVE_PRESENTATION_IDLE_MS);
    const count = this.viewerCount();
    this.broadcast(next, true, count, now);
    return {
      ok: true,
      presentation: toWireState(next, true, count, true),
    };
  }

  /**
   * Sends the active snapshot to a newly admitted `/events` socket and
   * coalesces `viewerCount` updates to other admitted sockets.
   */
  async onConnect(ws: WebSocket): Promise<void> {
    if (!(await this.checkEnabled())) return;
    if (!this.admit(ws)) return;
    const now = this.deps.now();
    const active = this.readActive(now, ws);
    if (!active) return;
    const count = this.viewerCount();
    const includePresenterId = this.metaOf(ws)?.named === true;
    try {
      ws.send(
        encodeFrame(toWireState(active, true, count, includePresenterId)),
      );
    } catch {
      // Closing socket.
    }
    await this.scheduleOrBroadcastViewerCount(active, count, now, ws);
  }

  /** Updates remaining admitted sockets when one or more `/events` sockets close. */
  async onSocketsClosed(
    closed: WebSocket | ReadonlySet<WebSocket>,
  ): Promise<void> {
    if (closed instanceof WebSocket) {
      this.detach(closed);
    } else {
      for (const ws of closed) this.detach(ws);
    }
    if (!this.stored()) return;
    if (!(await this.checkEnabled())) return;
    const now = this.deps.now();
    const active = this.readActive(now, closed);
    if (!active) return;
    const count = this.viewerCount(closed);
    await this.scheduleOrBroadcastViewerCount(active, count, now, closed);
  }

  /** Handles the DO's multiplexed alarm; returns next due time or Infinity. */
  async onAlarm(now: number): Promise<number> {
    if (!this.stored()) return Number.POSITIVE_INFINITY;
    if (!(await this.checkEnabled())) return Number.POSITIVE_INFINITY;
    const s = this.stored();
    if (!s) return Number.POSITIVE_INFINITY;
    const expiresAt = s.updatedAt + LIVE_PRESENTATION_IDLE_MS;
    if (now >= expiresAt) {
      this.endStored(s, now);
      return Number.POSITIVE_INFINITY;
    }
    if (this.kv.get<boolean>(LIVE_PRESENT_VC_DIRTY_KEY)) {
      const sentAt = this.kv.get<number>(LIVE_PRESENT_VC_SENT_AT_KEY) ?? 0;
      const flushAt = sentAt + LIVE_PRESENT_VIEWER_COUNT_COALESCE_MS;
      if (now >= flushAt) {
        const count = this.viewerCount();
        const lastCount = this.kv.get<number>(LIVE_PRESENT_VIEWER_COUNT_KEY);
        if (lastCount !== count) {
          this.broadcast(s, true, count, now);
        } else {
          this.kv.delete(LIVE_PRESENT_VC_DIRTY_KEY);
        }
        return expiresAt;
      }
      return Math.min(expiresAt, flushAt);
    }
    return expiresAt;
  }
}
