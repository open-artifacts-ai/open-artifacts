import {
  BUS_CAPS,
  BUS_MAX_CAPS_HEADER,
  type ClientFrame,
  CODEX_VERDICT_HEADER,
  decodeServerFrame,
  encodeFrame,
  frameId,
  LEGACY_MAX_CAPS,
  LIMITS,
  MAX_CAPS,
  PING,
  PONG,
  parseMaxCapsHeader,
  type ServerFrame,
  WAITING_PERMISSION_HEADER,
} from "@oa/bus-protocol";
import WebSocket from "ws";
import { FramePacer } from "./pacer.ts";

export type HubOptions = {
  url: string;
  token: string;
  label: string;
  version: string;
  /** Read on every open; sent as `sessions` right after `hello`. */
  sessions: () => { open: string[]; closed: string[]; gone?: string[] };
  onFrame: (frame: ServerFrame) => void;
  /** A frame the decoder rejected but whose id it recovered: it answers that request. */
  onBadFrame?: (id: string, error: "bad_frame" | "too_large") => void;
  onRevoked: () => void;
  onOpen: () => void;
  /** An open link dropped; requests in flight on it will not be answered. */
  onClose?: () => void;
  /** Debug log sink. Never receives the token. */
  log?: (msg: string) => void;
  /** Test seam: fixed delays. */
  backoffMs?: (attempt: number) => number;
  /** Keepalive interval; the link is dropped after two silent intervals. */
  pingMs?: number;
  handshakeTimeoutMs?: number;
  /** Open time after which a connection counts as stable and backoff resets. */
  stableMs?: number;
  /** Test seam: the frame encoder; default `encodeFrame`. */
  encode?: (frame: ClientFrame) => string;
  /** Pacing of outgoing frames; defaults in `FramePacer`. */
  pace?: { rate?: number; burst?: number; max?: number };
  /** A queued frame dropped for space: its request will not be answered. */
  onDropped?: (frame: ClientFrame) => void;
  /** Test override of the cooldown floor after a rate limit; default `LIMITS.rateLimitCooldownMs`. */
  rateLimitedMs?: number;
  /** #3242: test seam for caps beyond the 16 legacy core caps; defaults to HUB_EXTRA_CAPS. */
  extraCaps?: readonly string[];
};

/**
 * Legacy-safe core caps listed in every initial hello (at most LEGACY_MAX_CAPS = 16,
 * so pre-#2759 hubs never reject the handshake).
 */
export const HUB_HELLO_CAPS = [
  BUS_CAPS.ids,
  BUS_CAPS.mailbox,
  BUS_CAPS.links,
  BUS_CAPS.follow,
  BUS_CAPS.link,
  BUS_CAPS.waiting,
  BUS_CAPS.waitingQuery,
  BUS_CAPS.noticeAck,
  BUS_CAPS.ackConfirm,
  BUS_CAPS.runVersion,
  BUS_CAPS.noticeMeta,
  BUS_CAPS.ownerAway,
  BUS_CAPS.guest,
  BUS_CAPS.mailExpiry,
  BUS_CAPS.sessionsGone,
  BUS_CAPS.codexCheck,
] as const;

/**
 * #3242: caps beyond the 16-cap legacy ceiling, sent automatically whenever
 * the hub advertises a higher cap limit (via 101 `x-oa-bus-max-caps` or
 * `hello_ok.max_caps`). Add future daemon caps here rather than adding new
 * per-feature upgrade headers.
 */
export const HUB_EXTRA_CAPS = [
  BUS_CAPS.waitingPermission,
  BUS_CAPS.deliveryMeta,
  BUS_CAPS.rosterNameChosen,
  BUS_CAPS.sessionName,
  BUS_CAPS.selfRole,
  BUS_CAPS.localStdioMcp,
  BUS_CAPS.childCheck,
  BUS_CAPS.nativeCheck,
  BUS_CAPS.turnState,
] as const;

/** Full list of capabilities this daemon can negotiate with a modern hub. */
export const HUB_ALL_CAPS = [...HUB_HELLO_CAPS, ...HUB_EXTRA_CAPS] as const;

/**
 * #3242: selects the distinct caps this daemon may send to a hub advertising
 * `hubMaxCaps` (defaults to LEGACY_MAX_CAPS = 16 when unknown), clamped to MAX_CAPS.
 */
export function selectHelloCaps(
  hubMaxCaps: number | undefined,
  core: readonly string[] = HUB_HELLO_CAPS,
  extra: readonly string[] = HUB_EXTRA_CAPS,
): string[] {
  const limit = Math.min(
    Math.max(LEGACY_MAX_CAPS, hubMaxCaps ?? LEGACY_MAX_CAPS),
    MAX_CAPS,
  );
  const out: string[] = [];
  const seen = new Set<string>();
  for (const c of [...core, ...extra]) {
    if (seen.has(c)) continue;
    if (out.length >= limit) break;
    seen.add(c);
    out.push(c);
  }
  return out;
}

/** Safety bound on frames buffered during a 1-RTT cap renegotiation (#3242). */
const MAX_PENDING_UPGRADE_FRAMES = 256;

export class HubConnection {
  #ws?: WebSocket;
  #attempt = 0;
  #stopped = false;
  #warned = false;
  #timer?: NodeJS.Timeout;
  #stable?: NodeJS.Timeout;
  #keepalive?: NodeJS.Timeout;
  #limitedLogged = false;
  readonly #pacer: FramePacer;
  reconnecting = false;
  /** Why the last attempt failed: a Node error code, `timeout`, `HTTP 502` or `rate limited`. */
  lastError?: string;

  constructor(private readonly opts: HubOptions) {
    this.#pacer = new FramePacer({
      ...opts.pace,
      send: (data) => {
        if (this.#ws?.readyState !== WebSocket.OPEN) return false;
        this.#ws.send(data);
        return true;
      },
      onDropped: (f) => {
        const dropped = opts.onDropped;
        if (dropped) this.#guard("onDropped", () => dropped(f));
      },
      log: opts.log,
    });
  }

  start(): void {
    this.#stopped = false;
    if (this.#ws || this.#timer) return;
    this.#connect();
  }

  /**
   * Queues a frame, paced; false when the link is down or the frame cannot go.
   * `onUnsent` is called if a queued frame is never written (the link dropped).
   */
  send(frame: ClientFrame, onUnsent?: () => void): boolean {
    if (this.#ws?.readyState !== WebSocket.OPEN) return false;
    let data: string;
    try {
      data = (this.opts.encode ?? encodeFrame)(frame);
    } catch (e) {
      // Like a closed socket: never sent, never a crash. The error's message
      // may quote the frame, so only its name is logged.
      this.opts.log?.(
        `could not encode a ${frame.type} frame (${frame.id}): ${e instanceof Error ? e.name : "error"}`,
      );
      return false;
    }
    return this.#pacer.push(frame, data, onUnsent);
  }

  /** Drops a frame still queued: its request was given up on. */
  cancel(id: string): boolean {
    return this.#pacer.remove(id);
  }

  /** Frames bulk work may still queue; see FramePacer.headroom. */
  get headroom(): number {
    return this.#pacer.headroom;
  }

  get open(): boolean {
    return this.#ws?.readyState === WebSocket.OPEN;
  }

  stop(): void {
    this.#stopped = true;
    this.reconnecting = false;
    clearTimeout(this.#timer);
    this.#timer = undefined;
    clearTimeout(this.#stable);
    this.#stable = undefined;
    clearInterval(this.#keepalive);
    this.#keepalive = undefined;
    this.#pacer.clear();
    const ws = this.#ws;
    this.#ws = undefined;
    if (ws?.readyState === WebSocket.OPEN) ws.close();
    else ws?.terminate();
  }

  #guard(what: string, fn: () => void): void {
    try {
      fn();
    } catch (e) {
      this.opts.log?.(
        `${what} threw: ${e instanceof Error ? e.message : String(e)}`,
      );
    }
  }

  #revoke(): void {
    this.#stopped = true;
    this.reconnecting = false;
    clearTimeout(this.#timer);
    this.#timer = undefined;
    clearTimeout(this.#stable);
    this.#stable = undefined;
    clearInterval(this.#keepalive);
    this.#keepalive = undefined;
    this.#guard("onRevoked", () => this.opts.onRevoked());
  }

  #connect(): void {
    this.#timer = undefined;
    if (this.#stopped) return;
    const pingMs = this.opts.pingMs ?? 25_000;
    const ws = new WebSocket(this.opts.url, {
      headers: {
        authorization: `Bearer ${this.opts.token}`,
        [BUS_MAX_CAPS_HEADER]: String(MAX_CAPS),
        [CODEX_VERDICT_HEADER]: "1",
        [WAITING_PERMISSION_HEADER]: "1",
      },
      handshakeTimeout: this.opts.handshakeTimeoutMs ?? 15_000,
    });
    this.#ws = ws;
    let lastRx = Date.now();
    // #3242: hub cap limit learned from the 101 upgrade response (0-RTT), or
    // via hello_ok.max_caps fallback (1-RTT) if a proxy stripped 101 headers.
    let hubMaxCaps: number | undefined;
    let sentCaps: string[] = [];
    let upgradedCaps = false;
    let upgradeHelloId: string | undefined;
    let abandonedUpgradeHelloId: string | undefined;
    let pendingHelloOk: Extract<ServerFrame, { type: "hello_ok" }> | undefined;
    const pendingFrames: ServerFrame[] = [];
    const extraCaps = this.opts.extraCaps ?? HUB_EXTRA_CAPS;
    const dispatch = (frame: ServerFrame) => {
      if (this.#ws !== ws || this.#stopped) return;
      this.#guard("onFrame", () => this.opts.onFrame(frame));
    };
    const flushUpgrade = (
      helloOk: Extract<ServerFrame, { type: "hello_ok" }>,
    ) => {
      upgradeHelloId = undefined;
      pendingHelloOk = undefined;
      const queued = pendingFrames.splice(0);
      dispatch(helloOk);
      for (const frame of queued) dispatch(frame);
    };
    // The upgrade itself was answered 429: the cooldown, not a failure.
    let limitedUpgrade = false;
    let keepalive: NodeJS.Timeout | undefined;
    let stable: NodeJS.Timeout | undefined;

    ws.on("upgrade", (res) => {
      hubMaxCaps = parseMaxCapsHeader(res.headers[BUS_MAX_CAPS_HEADER]);
    });
    ws.on("unexpected-response", (_req, res) => {
      res.resume();
      limitedUpgrade = res.statusCode === 429;
      this.lastError = limitedUpgrade
        ? "rate limited"
        : `HTTP ${res.statusCode}`;
      // A revoked token is refused at the upgrade, never with a 4403 close,
      // and always with 401 (CONTRACT §GET /hub). A 403 is a WAF or a proxy:
      // transient, with backoff.
      if (res.statusCode === 401) {
        this.#ws = undefined;
        this.#revoke();
      }
      ws.terminate();
    });
    ws.on("open", () => {
      if (this.#ws !== ws || this.#stopped) return;
      this.reconnecting = false;
      this.lastError = undefined;
      lastRx = Date.now();
      sentCaps = selectHelloCaps(hubMaxCaps, HUB_HELLO_CAPS, extraCaps);
      this.send({
        v: 1,
        id: frameId(),
        type: "hello",
        machine_label: this.opts.label,
        client_version: this.opts.version,
        // Reply ids: the hub then names each sender's agent (deliver.from_id).
        // Mailboxes: the hub then sends queued/since, away rows and the new
        // refusals, and honours agent_up.replaces (#1295).
        caps: sentCaps,
      });
      this.#guard("sessions", () => {
        this.send({
          v: 1,
          id: frameId(),
          type: "sessions",
          ...this.opts.sessions(),
        });
      });
      this.#guard("onOpen", () => this.opts.onOpen());
      if (this.#ws !== ws || this.#stopped) return;
      clearTimeout(this.#stable);
      stable = setTimeout(() => {
        if (this.#stable === stable) this.#stable = undefined;
        if (this.#ws !== ws || this.#stopped) return;
        this.#attempt = 0;
        // A link that held: a later rate-limited close is news again.
        this.#limitedLogged = false;
      }, this.opts.stableMs ?? 10_000);
      this.#stable = stable;
      clearInterval(this.#keepalive);
      keepalive = setInterval(() => {
        if (Date.now() - lastRx > 2 * pingMs) {
          ws.terminate();
          return;
        }
        if (ws.readyState === WebSocket.OPEN) ws.send(PING);
      }, pingMs);
      this.#keepalive = keepalive;
    });
    ws.on("message", (data) => {
      lastRx = Date.now();
      const text = String(data);
      if (text === PONG) return;
      const r = decodeServerFrame(text);
      if (!r.ok) {
        if (!this.#warned) {
          this.#warned = true;
          this.opts.log?.(`dropped ${r.error} frame from hub`);
        }
        const { id } = r;
        if (id !== undefined && id === abandonedUpgradeHelloId) {
          abandonedUpgradeHelloId = undefined;
          return;
        }
        if (
          id !== undefined &&
          id === upgradeHelloId &&
          pendingHelloOk !== undefined
        ) {
          flushUpgrade(pendingHelloOk);
          return;
        }
        const bad = this.opts.onBadFrame;
        if (id !== undefined && bad)
          this.#guard("onBadFrame", () => bad(id, r.error));
        return;
      }
      // #4833: do not reset reconnect backoff on hello_ok / first frame; only
      // reset once the stability timer elapses so accept + immediate close
      // still backs off exponentially.
      // #3242: if the bounded buffer fallback already dispatched hello_ok #1,
      // consume the late reply to the follow-up hello without re-initializing.
      if (
        abandonedUpgradeHelloId !== undefined &&
        (r.frame.type === "hello_ok" || r.frame.type === "error") &&
        r.frame.id === abandonedUpgradeHelloId
      ) {
        abandonedUpgradeHelloId = undefined;
        return;
      }
      // #3242: while a 1-RTT cap-upgrade follow-up hello is in flight, buffer
      // intervening frames (e.g. install_now, owner_away, run_version) so
      // hello_ok is always delivered first and frame order is preserved,
      // whether the follow-up hello succeeds or is rejected.
      if (upgradeHelloId !== undefined) {
        if (r.frame.type === "hello_ok" && r.frame.id === upgradeHelloId) {
          flushUpgrade(r.frame);
          return;
        }
        if (
          r.frame.type === "error" &&
          r.frame.id === upgradeHelloId &&
          pendingHelloOk !== undefined
        ) {
          flushUpgrade(pendingHelloOk);
          return;
        }
        pendingFrames.push(r.frame);
        if (
          pendingFrames.length >= MAX_PENDING_UPGRADE_FRAMES &&
          pendingHelloOk !== undefined
        ) {
          abandonedUpgradeHelloId = upgradeHelloId;
          flushUpgrade(pendingHelloOk);
        }
        return;
      }
      if (
        r.frame.type === "hello_ok" &&
        r.frame.max_caps !== undefined &&
        !upgradedCaps
      ) {
        const desired = selectHelloCaps(
          r.frame.max_caps,
          HUB_HELLO_CAPS,
          extraCaps,
        );
        if (desired.length > sentCaps.length) {
          upgradedCaps = true;
          sentCaps = desired;
          const id = frameId();
          upgradeHelloId = id;
          pendingHelloOk = r.frame;
          if (
            this.send(
              {
                v: 1,
                id,
                type: "hello",
                machine_label: this.opts.label,
                client_version: this.opts.version,
                caps: desired,
              },
              () => {
                if (upgradeHelloId === id && pendingHelloOk !== undefined) {
                  flushUpgrade(pendingHelloOk);
                }
              },
            )
          )
            return;
          upgradeHelloId = undefined;
          pendingHelloOk = undefined;
        }
      }
      dispatch(r.frame);
    });
    ws.on("close", (code, reason) => {
      clearInterval(keepalive);
      clearTimeout(stable);
      if (this.#keepalive === keepalive) this.#keepalive = undefined;
      if (this.#stable === stable) this.#stable = undefined;
      if (this.#ws !== ws) return;
      this.#ws = undefined;
      // Queued frames were for this link; a reconnect replays what matters.
      this.#pacer.clear();
      if (this.opts.onClose) this.#guard("onClose", this.opts.onClose);
      if (this.#stopped) return;
      // #4833: do not treat a 4403 close frame as permanent revocation (an
      // older hub's closeAll for a transient access change may close with
      // 4403). Reconnect and only revoke when /bus/connect answers HTTP 401
      // at the upgrade (above).
      this.reconnecting = true;
      let wait = (this.opts.backoffMs ?? defaultBackoff)(this.#attempt++);
      // Transient, but hammering a limit only extends it.
      if (
        limitedUpgrade ||
        code === LIMITS.rateLimitCloseCode ||
        (code === LIMITS.protocolCloseCode && String(reason) === "rate limited")
      ) {
        const cooldown = this.opts.rateLimitedMs ?? LIMITS.rateLimitCooldownMs;
        wait = Math.max(wait, cooldown + Math.random() * (cooldown / 2));
        this.lastError = "rate limited";
        if (!this.#limitedLogged) {
          this.#limitedLogged = true;
          const what = limitedUpgrade
            ? "the hub is rate limiting this machine"
            : "the hub closed the link as rate limited";
          this.opts.log?.(`${what}; retrying in ${Math.round(wait / 1000)} s`);
        }
      }
      this.#timer = setTimeout(() => this.#connect(), wait);
    });
    ws.on("error", (e: NodeJS.ErrnoException) => {
      // Close follows; status shows why.
      if (!limitedUpgrade && !this.lastError?.startsWith("HTTP "))
        this.lastError = /timeout/i.test(e.message)
          ? "timeout"
          : (e.code ?? "error");
    });
  }
}

function defaultBackoff(attempt: number): number {
  const base = Math.min(30_000, 500 * 2 ** attempt);
  return Math.round(base * (0.5 + Math.random() / 2));
}
