import {
  type ArtifactEvent,
  LIVE_PRESENTATION_IDLE_MS,
  LIVE_PRESENTATION_LIMITS,
  type LivePresentationAction,
  type LivePresentationState,
  newId,
} from "@oa/shared";

/** Internal upgrade header set by routes when `slides.live_present` is on for this caller (#5256). */
export const EVENTS_LIVE_PRESENT_HEADER = "X-OA-Live-Present";
/** Hibernation tag placed on `/events` sockets eligible for `live_presentation` frames. */
export const EVENTS_LIVE_PRESENT_TAG = "~ev:lp";
/** KV key holding persisted live presentation state (survives DO hibernation). */
export const LIVE_PRESENT_STATE_KEY = "lp:state";
/** KV key holding the last broadcast viewerCount (kept separate so joins/leaves never bump updatedAt). */
const LIVE_PRESENT_VIEWER_COUNT_KEY = "lp:vc";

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
  eventsTag: string;
  now: () => number;
  armAt: (due: number) => Promise<void>;
}

function toWireState(
  stored: StoredLivePresentation,
  active: boolean,
  viewerCount: number,
): LivePresentationState {
  return {
    active,
    sessionId: stored.sessionId,
    presenterUserId: stored.presenterUserId,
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
 * - Reuses existing `/events` WebSockets (counts `EVENTS_TAG` only, broadcasts only
 *   to `EVENTS_LIVE_PRESENT_TAG` sockets so flag-off callers never receive frames).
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

  /** Computes the live count of open `/events` sockets (excludes data, inline-edit, and doc rooms). */
  viewerCount(exclude?: WebSocket | ReadonlySet<WebSocket>): number {
    const excluded =
      exclude instanceof Set ? exclude : exclude ? new Set([exclude]) : null;
    let count = 0;
    for (const ws of this.deps.ctx.getWebSockets(this.deps.eventsTag)) {
      if (excluded?.has(ws)) continue;
      if (ws.readyState === WebSocket.OPEN) count++;
    }
    return count;
  }

  /** Returns the next idle expiry timestamp (ms), or Infinity if no session is stored. */
  nextAlarmAt(): number {
    const s = this.stored();
    return s
      ? s.updatedAt + LIVE_PRESENTATION_IDLE_MS
      : Number.POSITIVE_INFINITY;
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

  private broadcast(
    presentation: LivePresentationState,
    exclude?: WebSocket | ReadonlySet<WebSocket>,
    persistViewerCount = true,
  ): void {
    const excluded =
      exclude instanceof Set ? exclude : exclude ? new Set([exclude]) : null;
    const text = encodeFrame(presentation);
    for (const ws of this.deps.ctx.getWebSockets(EVENTS_LIVE_PRESENT_TAG)) {
      if (excluded?.has(ws)) continue;
      if (ws.readyState !== WebSocket.OPEN) continue;
      try {
        ws.send(text);
      } catch {
        // Closing socket.
      }
    }
    if (persistViewerCount) {
      this.kv.put(LIVE_PRESENT_VIEWER_COUNT_KEY, presentation.viewerCount);
    }
  }

  private endStored(
    s: StoredLivePresentation,
    now: number,
    exclude?: WebSocket | ReadonlySet<WebSocket>,
  ): LivePresentationState {
    this.kv.delete(LIVE_PRESENT_STATE_KEY);
    this.kv.delete(LIVE_PRESENT_VIEWER_COUNT_KEY);
    const ended = toWireState(
      {
        ...s,
        version: s.version + 1,
        blank: false,
        updatedAt: now,
      },
      false,
      this.viewerCount(exclude),
    );
    this.broadcast(ended, exclude, false);
    return ended;
  }

  /** Handles `start`, `sync`, `heartbeat`, and `end` from an authorized editor. */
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
      return { ok: true, presentation: this.endStored(current, now) };
    }

    if (action.action === "start") {
      // Starting while already active performs a smooth handoff without dropping viewers.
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
      const wire = toWireState(next, true, this.viewerCount());
      this.broadcast(wire);
      return { ok: true, presentation: wire };
    }

    if (!current) {
      return {
        ok: false,
        code: "conflict",
        message: "No active live presentation session. Start a session first.",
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
        presentation: toWireState(next, true, this.viewerCount()),
      };
    }

    // `sync`: supports seamless presenter handoff from a second authorized device.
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
    const wire = toWireState(next, true, this.viewerCount());
    this.broadcast(wire);
    return { ok: true, presentation: wire };
  }

  /**
   * Sends the active snapshot to a newly connected `/events` socket (only when
   * `enabledForSocket` is true) and broadcasts updated `viewerCount` to other
   * eligible sockets if the count changed.
   */
  onConnect(ws: WebSocket, enabledForSocket: boolean): void {
    const active = this.readActive(this.deps.now(), ws);
    if (!active) return;
    const count = this.viewerCount();
    const wire = toWireState(active, true, count);
    if (enabledForSocket && ws.readyState === WebSocket.OPEN) {
      try {
        ws.send(encodeFrame(wire));
      } catch {
        // Closing socket.
      }
    }
    const lastCount = this.kv.get<number>(LIVE_PRESENT_VIEWER_COUNT_KEY);
    if (lastCount !== count) {
      this.broadcast(wire, enabledForSocket ? ws : undefined);
    }
  }

  /** Updates remaining eligible sockets when one or more `/events` sockets close. */
  onSocketsClosed(closed: WebSocket | ReadonlySet<WebSocket>): void {
    if (!this.stored()) return;
    const active = this.readActive(this.deps.now());
    if (!active) return;
    const count = this.viewerCount(closed);
    const lastCount = this.kv.get<number>(LIVE_PRESENT_VIEWER_COUNT_KEY);
    if (lastCount !== count) {
      this.broadcast(toWireState(active, true, count), closed);
    }
  }

  /** Handles the DO's multiplexed alarm; returns next due time or Infinity. */
  onAlarm(now: number): number {
    const s = this.stored();
    if (!s) return Number.POSITIVE_INFINITY;
    const expiresAt = s.updatedAt + LIVE_PRESENTATION_IDLE_MS;
    if (now >= expiresAt) {
      this.endStored(s, now);
      return Number.POSITIVE_INFINITY;
    }
    return expiresAt;
  }
}
