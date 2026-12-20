import {
  type ArtifactEvent,
  LIVE_PRESENTATION_IDLE_MS,
  LIVE_PRESENTATION_LIMITS,
  type LivePresentationAction,
  type LivePresentationState,
  newId,
} from "@oa/shared";
import type { FlagUser } from "../flags/index.js";
import type { LivePresentFlagMeta, SocketMeta } from "./viewer-presence.js";

/** Internal upgrade header set by routes when `slides.live_present` is on for this caller (#5256). */
export const EVENTS_LIVE_PRESENT_HEADER = "X-OA-Live-Present";
/** Internal upgrade header carrying minimal flag-evaluation context (no email local-part PII). */
export const EVENTS_LIVE_PRESENT_USER_HEADER = "X-OA-Live-Present-User";
/** Hibernation tag placed on `/events` sockets eligible for `live_presentation` frames. */
export const EVENTS_LIVE_PRESENT_TAG = "~ev:lp";
/** KV key holding persisted live presentation state (survives DO hibernation). */
export const LIVE_PRESENT_STATE_KEY = "lp:state";
/** KV key holding when viewerCount was last broadcast (ms) for coalescing bursty joins/leaves. */
const LIVE_PRESENT_VC_SENT_AT_KEY = "lp:vcAt";
/** KV key flagging a pending coalesced viewerCount flush. */
const LIVE_PRESENT_VC_DIRTY_KEY = "lp:vcDirty";
/** Coalescing window for viewerCount-only broadcasts during connect/disconnect bursts. */
export const LIVE_PRESENT_VIEWER_COUNT_COALESCE_MS = 1_000;

const VALID_ROLES = new Set(["owner", "admin", "member", "guest"]);

/** Parses the trusted internal `X-OA-Live-Present-User` header (never stores full email). */
export function parseLivePresentFlagMeta(
  raw: string | null,
): LivePresentFlagMeta | null {
  if (!raw || raw.length > 512) return null;
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (typeof parsed !== "object" || parsed === null) return null;
    const { id, role, emailDomain } = parsed as Record<string, unknown>;
    if (typeof id !== "string" || !id || id.length > 128) return null;
    if (typeof role !== "string" || !VALID_ROLES.has(role)) return null;
    if (typeof emailDomain !== "string" || emailDomain.length > 253)
      return null;
    return {
      id,
      role: role as LivePresentFlagMeta["role"],
      emailDomain: emailDomain.toLowerCase(),
    };
  } catch {
    return null;
  }
}

/** Converts minimal flag-evaluation metadata into `FlagUser` without personal email local-parts. */
function toFlagUser(meta: LivePresentFlagMeta): FlagUser {
  return {
    id: meta.id,
    role: meta.role,
    email: meta.emailDomain ? `@${meta.emailDomain}` : "",
  };
}

/** Durable state stored inside ArtifactRuntime KV (`viewerCount` is always computed live). */
export interface StoredLivePresentation {
  sessionId: string;
  presenterUserId: string;
  presenterName: string;
  presenterRole?: LivePresentFlagMeta["role"];
  presenterEmailDomain?: string;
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
  role?: LivePresentFlagMeta["role"];
  emailDomain?: string;
}

export type LivePresentationActionResult =
  | { ok: true; presentation: LivePresentationState | null }
  | { ok: false; code: "conflict"; message: string };

export interface LivePresentationDeps {
  ctx: DurableObjectState;
  now: () => number;
  armAt: (due: number) => Promise<void>;
  /** Revalidates `slides.live_present` for the given flag user context (fail closed). */
  isEnabled: (user?: FlagUser) => Promise<boolean>;
}

function presenterFlagUserOf(stored: StoredLivePresentation): FlagUser {
  return toFlagUser({
    id: stored.presenterUserId,
    role: stored.presenterRole ?? "member",
    emailDomain: stored.presenterEmailDomain ?? "",
  });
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
 * - Revalidates `slides.live_present` with the relevant user context (`meta.lpUser`
 *   on connect, presenter flag user on disconnect/alarm) so user-targeted rollouts
 *   work and disabling the flag suppresses broadcasts and storage mutations.
 * - Re-arms the idle expiry deadline whenever serving or updating an active session.
 * - Projects `presenterUserId` only to named viewers (`meta.named === true`) and
 *   authenticated presenter responses, omitting it for anonymous/public viewers.
 * - Enforces `sessionId`, `expectedVersion`, and `presenterUserId` on `sync`/`heartbeat`,
 *   and enforces `sessionId` / `expectedVersion` / `presenterUserId` (unless `force: true`)
 *   on `end`, returning `409 conflict` for stale commands.
 * - Tracks per-socket `lpVc` so coalesced viewerCount updates never clear dirty state
 *   while any socket still displays a stale count.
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

  private async checkEnabled(user?: FlagUser): Promise<boolean> {
    try {
      return (await this.deps.isEnabled(user)) === true;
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
    if (!meta?.lp && meta?.lpVc === undefined) return;
    const { lp: _lp, lpVc: _lpVc, ...rest } = meta;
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

  private recordSocketViewerCount(ws: WebSocket, viewerCount: number): void {
    const meta = this.metaOf(ws);
    if (!meta) return;
    ws.serializeAttachment({ ...meta, lpVc: viewerCount } satisfies SocketMeta);
  }

  /** Returns true if any open admitted socket has not yet received `count`. */
  private hasStaleViewerCount(
    count: number,
    exclude?: WebSocket | ReadonlySet<WebSocket>,
  ): boolean {
    const excluded =
      exclude instanceof Set ? exclude : exclude ? new Set([exclude]) : null;
    for (const ws of this.deps.ctx.getWebSockets(EVENTS_LIVE_PRESENT_TAG)) {
      if (excluded?.has(ws)) continue;
      if (ws.readyState !== WebSocket.OPEN) continue;
      const meta = this.metaOf(ws);
      if (meta?.lp !== true) continue;
      if (meta.lpVc !== count) return true;
    }
    return false;
  }

  /** Revalidates each admitted viewer socket and detaches any whose flag turned off. */
  private async revalidateAdmittedSockets(
    exclude?: WebSocket | ReadonlySet<WebSocket>,
  ): Promise<void> {
    const excluded =
      exclude instanceof Set ? exclude : exclude ? new Set([exclude]) : null;
    const cache = new Map<string, boolean>();
    for (const ws of this.deps.ctx.getWebSockets(EVENTS_LIVE_PRESENT_TAG)) {
      if (excluded?.has(ws)) continue;
      if (ws.readyState !== WebSocket.OPEN) continue;
      const meta = this.metaOf(ws);
      if (meta?.lp !== true) continue;
      const flagUser = meta.lpUser ? toFlagUser(meta.lpUser) : undefined;
      const key = flagUser
        ? `${flagUser.id}\0${flagUser.role}\0${flagUser.email}`
        : "";
      let allowed = cache.get(key);
      if (allowed === undefined) {
        allowed = await this.checkEnabled(flagUser);
        cache.set(key, allowed);
      }
      if (!allowed) this.detach(ws);
    }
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
   * When `onlyStale` is true, sends only to sockets whose `lpVc !== viewerCount`.
   */
  private broadcast(
    stored: StoredLivePresentation,
    active: boolean,
    viewerCount: number,
    now: number,
    exclude?: WebSocket | ReadonlySet<WebSocket>,
    persistMeta = true,
    onlyStale = false,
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
      if (onlyStale && meta.lpVc === viewerCount) continue;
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
        if (active) this.recordSocketViewerCount(ws, viewerCount);
      } catch {
        // Closing socket.
      }
    }
    if (persistMeta) {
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
    if (!this.hasStaleViewerCount(count, exclude)) {
      this.kv.delete(LIVE_PRESENT_VC_DIRTY_KEY);
      return;
    }
    const lastSentAt = this.kv.get<number>(LIVE_PRESENT_VC_SENT_AT_KEY);
    if (
      lastSentAt === undefined ||
      now >= lastSentAt + LIVE_PRESENT_VIEWER_COUNT_COALESCE_MS
    ) {
      this.broadcast(active, true, count, now, exclude, true, true);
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
    const presenterMeta = {
      presenterRole: presenter.role ?? "member",
      presenterEmailDomain: (presenter.emailDomain ?? "").toLowerCase(),
    };

    if (action.action === "end") {
      if (!current) return { ok: true, presentation: null };
      if (
        action.sessionId !== undefined &&
        action.sessionId !== current.sessionId
      ) {
        return {
          ok: false,
          code: "conflict",
          message:
            "Live presentation session changed. Reload before ending it.",
        };
      }
      if (
        action.expectedVersion !== undefined &&
        action.expectedVersion !== current.version
      ) {
        return {
          ok: false,
          code: "conflict",
          message:
            "Live presentation state is out of date. Reload before ending it.",
        };
      }
      if (!action.force && current.presenterUserId !== presenter.userId) {
        return {
          ok: false,
          code: "conflict",
          message:
            "Another presenter controls this session. Reload or force end to stop it.",
        };
      }
      await this.revalidateAdmittedSockets();
      const latest = this.readActive(this.deps.now());
      if (!latest) return { ok: true, presentation: null };
      if (
        action.sessionId !== undefined &&
        action.sessionId !== latest.sessionId
      ) {
        return {
          ok: false,
          code: "conflict",
          message:
            "Live presentation session changed. Reload before ending it.",
        };
      }
      if (
        action.expectedVersion !== undefined &&
        action.expectedVersion !== latest.version
      ) {
        return {
          ok: false,
          code: "conflict",
          message:
            "Live presentation state is out of date. Reload before ending it.",
        };
      }
      if (!action.force && latest.presenterUserId !== presenter.userId) {
        return {
          ok: false,
          code: "conflict",
          message:
            "Another presenter controls this session. Reload or force end to stop it.",
        };
      }
      if (
        latest.sessionId !== current.sessionId ||
        latest.version !== current.version ||
        latest.presenterUserId !== current.presenterUserId
      ) {
        return {
          ok: false,
          code: "conflict",
          message: "Live presentation state changed. Reload before ending it.",
        };
      }
      return {
        ok: true,
        presentation: this.endStored(latest, this.deps.now()),
      };
    }

    if (action.action === "start") {
      // Explicit start/takeover by an authorized editor; bumps version so any
      // previous presenter's stale sync/heartbeat/end commands are rejected with 409.
      const next: StoredLivePresentation = current
        ? {
            sessionId: current.sessionId,
            presenterUserId: presenter.userId,
            presenterName,
            ...presenterMeta,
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
            ...presenterMeta,
            version: 1,
            index: action.index,
            step: action.step,
            blank: action.blank,
            startedAt: now,
            updatedAt: now,
          };
      this.kv.put(LIVE_PRESENT_STATE_KEY, next);
      await this.deps.armAt(now + LIVE_PRESENTATION_IDLE_MS);
      await this.revalidateAdmittedSockets();
      const latest = this.stored();
      if (
        !latest ||
        latest.version !== next.version ||
        latest.sessionId !== next.sessionId
      ) {
        return {
          ok: true,
          presentation: latest
            ? toWireState(latest, true, this.viewerCount(), true)
            : null,
        };
      }
      const count = this.viewerCount();
      this.broadcast(latest, true, count, this.deps.now());
      return {
        ok: true,
        presentation: toWireState(latest, true, count, true),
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
      await this.revalidateAdmittedSockets();
      const latest = this.readActive(this.deps.now());
      if (!latest) {
        return {
          ok: false,
          code: "conflict",
          message:
            "No active live presentation session. Start a session first.",
        };
      }
      if (latest.sessionId !== action.sessionId) {
        return {
          ok: false,
          code: "conflict",
          message:
            "Live presentation session changed. Reload or start presenting again.",
        };
      }
      if (latest.version !== action.expectedVersion) {
        return {
          ok: false,
          code: "conflict",
          message:
            "Live presentation state is out of date. Sync and try again.",
        };
      }
      if (latest.presenterUserId !== presenter.userId) {
        return {
          ok: false,
          code: "conflict",
          message:
            "Another presenter controls this session. Start presenting to take over.",
        };
      }
      const updatedAt = this.deps.now();
      const next: StoredLivePresentation = {
        ...latest,
        ...presenterMeta,
        updatedAt,
      };
      this.kv.put(LIVE_PRESENT_STATE_KEY, next);
      const count = this.viewerCount();
      await this.deps.armAt(updatedAt + LIVE_PRESENTATION_IDLE_MS);
      return {
        ok: true,
        presentation: toWireState(next, true, count, true),
      };
    }

    const next: StoredLivePresentation = {
      sessionId: current.sessionId,
      presenterUserId: presenter.userId,
      presenterName,
      ...presenterMeta,
      version: current.version + 1,
      index: action.index,
      step: action.step,
      blank: action.blank,
      startedAt: current.startedAt,
      updatedAt: now,
    };
    this.kv.put(LIVE_PRESENT_STATE_KEY, next);
    await this.deps.armAt(now + LIVE_PRESENTATION_IDLE_MS);
    await this.revalidateAdmittedSockets();
    const latest = this.stored();
    if (
      !latest ||
      latest.version !== next.version ||
      latest.sessionId !== next.sessionId
    ) {
      return {
        ok: true,
        presentation: latest
          ? toWireState(latest, true, this.viewerCount(), true)
          : null,
      };
    }
    const count = this.viewerCount();
    this.broadcast(latest, true, count, this.deps.now());
    return {
      ok: true,
      presentation: toWireState(latest, true, count, true),
    };
  }

  /**
   * Sends the active snapshot to a newly admitted `/events` socket (only when
   * both the viewer AND active presenter are flag-enabled), re-arms the idle
   * expiry alarm if needed, and coalesces `viewerCount` updates to other
   * admitted sockets after revalidating their eligibility.
   */
  async onConnect(ws: WebSocket): Promise<void> {
    const lpUser = this.metaOf(ws)?.lpUser;
    const flagUser = lpUser ? toFlagUser(lpUser) : undefined;
    if (!(await this.checkEnabled(flagUser))) return;
    if (!this.admit(ws)) return;
    const initial = this.stored();
    if (!initial) return;
    // Never serve an active snapshot whose presenter is flag-disabled (it cannot auto-expire).
    if (!(await this.checkEnabled(presenterFlagUserOf(initial)))) {
      this.detach(ws);
      return;
    }
    await this.revalidateAdmittedSockets(ws);
    const now = this.deps.now();
    const active = this.readActive(now, ws);
    if (!active) return;
    if (
      active.sessionId !== initial.sessionId ||
      active.presenterUserId !== initial.presenterUserId
    ) {
      if (!(await this.checkEnabled(presenterFlagUserOf(active)))) {
        this.detach(ws);
        return;
      }
    }
    // Re-arm expiry in case an earlier alarm was dropped, then confirm the socket
    // is still open and admitted before sending the snapshot.
    await this.deps.armAt(active.updatedAt + LIVE_PRESENTATION_IDLE_MS);
    if (!this.isAdmitted(ws)) return;
    const latest = this.readActive(this.deps.now(), ws);
    if (
      !latest ||
      latest.sessionId !== active.sessionId ||
      latest.presenterUserId !== active.presenterUserId
    ) {
      return;
    }
    const count = this.viewerCount();
    const includePresenterId = this.metaOf(ws)?.named === true;
    try {
      ws.send(
        encodeFrame(toWireState(latest, true, count, includePresenterId)),
      );
      this.recordSocketViewerCount(ws, count);
    } catch {
      // Closing socket.
    }
    await this.scheduleOrBroadcastViewerCount(
      latest,
      count,
      this.deps.now(),
      ws,
    );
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
    const s = this.stored();
    if (!s) return;
    if (!(await this.checkEnabled(presenterFlagUserOf(s)))) return;
    await this.revalidateAdmittedSockets(closed);
    const now = this.deps.now();
    const active = this.readActive(now, closed);
    if (!active) return;
    await this.deps.armAt(active.updatedAt + LIVE_PRESENTATION_IDLE_MS);
    const count = this.viewerCount(closed);
    await this.scheduleOrBroadcastViewerCount(active, count, now, closed);
  }

  /** Handles the DO's multiplexed alarm; returns next due time or Infinity. */
  async onAlarm(now: number): Promise<number> {
    const checked = new Map<string, boolean>();
    const isSessionEnabled = async (
      s: StoredLivePresentation,
    ): Promise<boolean> => {
      const key = `${s.presenterUserId}\0${s.presenterRole ?? "member"}\0${s.presenterEmailDomain ?? ""}`;
      const known = checked.get(key);
      if (known !== undefined) return known;
      const enabled = await this.checkEnabled(presenterFlagUserOf(s));
      checked.set(key, enabled);
      return enabled;
    };

    for (let attempt = 0; attempt < 3; attempt++) {
      const initial = this.stored();
      if (!initial) return Number.POSITIVE_INFINITY;
      const enabled = await isSessionEnabled(initial);
      const s = this.stored();
      if (!s) return Number.POSITIVE_INFINITY;
      // Re-evaluate if another presenter started or took over while checkEnabled awaited.
      if (
        s.sessionId !== initial.sessionId ||
        s.presenterUserId !== initial.presenterUserId ||
        s.presenterRole !== initial.presenterRole ||
        s.presenterEmailDomain !== initial.presenterEmailDomain
      ) {
        continue;
      }
      const expiresAt = s.updatedAt + LIVE_PRESENTATION_IDLE_MS;
      if (now >= expiresAt) {
        if (enabled) {
          await this.revalidateAdmittedSockets();
          const latest = this.stored();
          if (
            !latest ||
            latest.sessionId !== s.sessionId ||
            latest.updatedAt !== s.updatedAt
          ) {
            continue;
          }
          this.endStored(latest, now);
        } else {
          // Presenter flag is disabled: quietly delete expired KV with zero broadcast.
          this.kv.delete(LIVE_PRESENT_STATE_KEY);
          this.clearViewerCountMeta();
        }
        return Number.POSITIVE_INFINITY;
      }
      if (!enabled) {
        // Keep the expiry alarm armed so expired KV state never persists indefinitely.
        return expiresAt;
      }
      if (this.kv.get<boolean>(LIVE_PRESENT_VC_DIRTY_KEY)) {
        const sentAt = this.kv.get<number>(LIVE_PRESENT_VC_SENT_AT_KEY) ?? 0;
        const flushAt = sentAt + LIVE_PRESENT_VIEWER_COUNT_COALESCE_MS;
        if (now >= flushAt) {
          await this.revalidateAdmittedSockets();
          const latest = this.stored();
          if (!latest) return Number.POSITIVE_INFINITY;
          if (
            latest.sessionId !== s.sessionId ||
            latest.presenterUserId !== s.presenterUserId
          ) {
            continue;
          }
          const latestExpiresAt = latest.updatedAt + LIVE_PRESENTATION_IDLE_MS;
          if (now >= latestExpiresAt) {
            this.endStored(latest, now);
            return Number.POSITIVE_INFINITY;
          }
          const count = this.viewerCount();
          if (this.hasStaleViewerCount(count)) {
            this.broadcast(latest, true, count, now, undefined, true, true);
          } else {
            this.kv.delete(LIVE_PRESENT_VC_DIRTY_KEY);
          }
          return latestExpiresAt;
        }
        return Math.min(expiresAt, flushAt);
      }
      return expiresAt;
    }
    return this.nextAlarmAt();
  }
}
