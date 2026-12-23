import {
  AGENT_ACTION_COOLDOWN_MS,
  AGENT_UNAVAILABLE,
  type AgentActionRequest,
  type AgentRun,
  AgentRunSchema,
  type AgentStatus,
  AgentStatusSchema,
  ANON_ID_HEADER,
  AnonViewerSchema,
  type ArtifactSummary,
  type ArtifactToShell,
  ASK_SLOT_WHEEL_MAX,
  ASK_SLOTS_MAX,
  type BridgeInlineEditPatch,
  type Capabilities,
  DataChangeSchema,
  DataDocSchema,
  type ErrorCode,
  type InlineEditLocator,
  type InlineEditRemoteFocusEntry,
  isNavigationKey,
  LIMITS,
  METHOD_CAPABILITY,
  type OnboardingProgress,
  OnboardingSchema,
  PageSchema,
  PROTOCOL_AGENT_ACTIONS,
  PROTOCOL_ASK_MARK,
  PROTOCOL_ASK_SLOT_WHEEL,
  PROTOCOL_ASK_SLOTS,
  PROTOCOL_BLOCK_ANCHORS,
  PROTOCOL_COMMENT_CLEAR,
  PROTOCOL_COMMENT_DRAFT,
  PROTOCOL_INLINE_EDIT,
  PROTOCOL_LIVE_ASKS,
  PROTOCOL_PIN_BADGE,
  PROTOCOL_PIN_CHANGED,
  PROTOCOL_SHELL_ANNOUNCES,
  PROTOCOL_VERSION,
  parseArtifactMessage,
  R,
  RUNTIME_PARAMS,
  RUNTIME_RESULTS,
  type RuntimeMethod,
  retryAfterFromClose,
  type SelectionAnchor,
  type ShellToArtifact,
  StorageEntrySchema,
  StorageKeySchema,
  type StorageSetBody,
  StreamActionResultSchema,
  StreamViewerWireSchema,
  setupSteps,
} from "@oa/shared";
import type { z } from "zod";
import { ApiClientError, api, type RequestExtra } from "../api/client";
import { isEmbed } from "../embed";
import {
  isAnonToken,
  loadAnonShort,
  loadAnonToken,
  saveAnonShort,
  saveAnonToken,
  withMintLock,
} from "./anonId";
import { frameLoad, loadArtifactFrame } from "./frame";
import { clampRetryHint } from "./liveEvents";
import {
  parseSlideState,
  postSlideFrameCommand,
  type SlideCommand,
  type SlideState,
  type SlideTarget,
} from "./slides";

/** #2632: what the shell knows of a member, for their Welcome's greeting. */
export type WelcomeGreet = { firstName: string | null; org: string };

/** A slot's box in frame-viewport pixels (#2426 B). */
export type AskSlotRect = {
  x: number;
  y: number;
  width: number;
  height: number;
  /** #4373: px occluded at top by a sticky/fixed bar inside the iframe. */
  clipTop?: number;
  /** #4373: px occluded at bottom by a sticky/fixed bar inside the iframe. */
  clipBottom?: number;
};
export type ReportedAskSlot = Extract<
  ArtifactToShell,
  { type: "ask.slots" }
>["slots"][number];
type Viewer = { email: string; name: string | null };
type Theme = "light" | "dark";

export interface BridgeOptions {
  /** #5034: Track B supplies these only in an authorized, flag-enabled viewer. */
  agentActionsEnabled?: () => boolean;
  onAgentStatus?: () => Promise<AgentStatus>;
  /** Open trusted host UI. Only a genuine Send in that UI may dispatch the proposal. */
  onAgentRequest?: (
    proposal: AgentActionRequest,
    signal: AbortSignal,
  ) => Promise<AgentRun>;
  onAgentCancel?: (runId: string) => Promise<AgentRun>;
  onAgentRecent?: () => Promise<AgentRun[]>;
  iframe: HTMLIFrameElement;
  /** The content URL: the bridge loads it into `iframe` with a fresh nonce. */
  url: string;
  artifact: ArtifactSummary;
  version: number;
  /** This version's format; the artifact's own is only the current version's. */
  formatOf?: () => string | undefined;
  /** Whether the `slides.enabled` runtime flag is on (read live; fails closed). */
  slidesEnabled?: () => boolean;
  /** Whether direct in-place inline editing (`artifacts.inline_edit`) is allowed on this view. */
  inlineEditEnabled?: () => boolean;
  /** Surgical leaf-text patches emitted from the sandboxed content frame (#4143). */
  onInlineEditPatch?: (patches: BridgeInlineEditPatch[]) => void;
  /** Inline edit activation/teardown confirmation from the frame (#4143). */
  onInlineEditState?: (active: boolean, editableCount: number) => void;
  /** Inline edit flush acknowledgement from the frame (#4143). */
  onInlineEditFlushed?: (requestId: string, hasError?: boolean) => void;
  /** Frame-side inline edit validation error (e.g. text > 32,768 chars) (#4143). */
  onInlineEditError?: (code: string, message: string, leafId?: string) => void;
  /** Clears a per-leaf frame-side validation error when the leaf reverts cleanly (#4143). */
  onInlineEditErrorCleared?: (leafId: string) => void;
  /** Immediate zero-debounce dirty signal from the frame on first edit keystroke (#4143). */
  onInlineEditDirty?: (dirty: boolean) => void;
  /** Live leaf focus/blur event from the frame for collaborator presence (#4143 Slice 3). */
  onInlineEditFocus?: (
    leafId: string | null,
    locator?: InlineEditLocator | null,
  ) => void;
  /** #5257: whether objects on the live slide may be changed right now (read live; fails closed). */
  slideEditEnabled?: () => boolean;
  /** #5257: slide object geometry, changes to save, and thumbnails from the frame. */
  onSlideEdit?: (message: SlideEditFrameMessage) => void;
  viewer: Viewer | null;
  /**
   * #2287: whether the viewer is the instance owner (read at each call).
   * `onboarding.get` is answered only to the owner, for the Welcome artifact:
   * the bridge reads R.onboarding itself and checks its `welcomeId` against
   * this artifact's id, so no state from elsewhere has to be loaded first.
   */
  onboarding?: () => {
    owner: boolean;
    /**
     * #2632: a member (not a guest) gets their own Welcome too: R.onboarding
     * is per caller, so its welcomeId is theirs. The answer says who it greets.
     */
    member?: boolean;
    greet?: WelcomeGreet;
  };
  theme: Theme;
  onPdfText: (text: string) => void;
  onThumb: (blob: Blob) => void;
  onResize?: (h: number) => void;
  /** The frame said hello. */
  onHello?: () => void;
  /** A data subscription was closed with 4403: access was revoked. */
  onAccessLost?: () => void;
  /** The frame navigated somewhere we didn't send it: the bridge is disposed. */
  onRenavigated?: () => void;
  /** The artifact asked to open `url` (unvalidated: see navigate.ts). */
  onNavigate?: (url: string) => void;
  /** The artifact asked to open another site's `url` (unvalidated: see createOpener). */
  onOpen?: (url: string) => void;
  /** The viewer first touched the artifact since this load (runtime `interacted`). */
  onInteracted?: () => void;
  onSlideState?: (state: SlideState) => void;
  /** Escape from the active slide iframe; the shell decides whether it is presenting. */
  onSlideEscape?: () => void;
  shortcutsEnabled?: boolean;
  /** #4513: Cmd/Ctrl+K pressed inside the frame and not handled by the page. */
  onPaletteOpen?: () => void;
  onNavigationChord?: (key: string) => void;
  /** The document scrolled (runtime `scroll`, throttled). */
  onScroll?: (pos: ScrollPos) => void;
  /** Text selected or a field focused in the frame, or no longer. */
  onEngaged?: (engaged: boolean) => void;
  /**
   * Comments (#682). All three are hints from page code: each message is
   * validated by the shared schema here, and the receiver checks the rest.
   */
  onCommentSelect?: (anchor: SelectionAnchor) => void;
  onCommentPositions?: (
    positions: Extract<
      ArtifactToShell,
      { type: "comment.positions" }
    >["positions"],
    ghost?: { x: number; y: number },
  ) => void;
  onCommentOpen?: (id: string) => void;
  /**
   * #3037: a capability the page's own code reached for (a runtime call), so
   * the Share panel can say which live data boxes it uses. Counted even when
   * the call is refused for that capability: that is the page failing.
   */
  onCapability?: (cap: keyof Capabilities) => void;
  /** A click in pin mode: x and y are 0..1 of the image or page. */
  onCommentEscape?: () => void;
  onCommentSelection?: (has: boolean, bottom: number) => void;
  /** A pointer went down in the frame (outside the runtime's own button). */
  onCommentAway?: () => void;
  /** #2426 B: where the page's `[data-oa-ask]` slots are, in frame-viewport pixels (a frame that said protocol 8 or more). */
  onAskSlots?: (slots: ReportedAskSlot[]) => void;
  onCommentPin?: (
    pin: Exclude<
      Extract<ArtifactToShell, { type: "comment.pin" }>["pin"],
      { kind: "element" }
    >,
    /** #2019: where the click landed, in frame-viewport pixels. */
    at?: { x: number; y: number },
  ) => void;
}

/** #5257: what the slide frame reports about its objects. */
export type SlideEditFrameMessage = Extract<
  ArtifactToShell,
  { type: `slideEdit.${string}` }
>;
/** #5257: what the shell asks of the slide frame. */
export type SlideEditCommand =
  Extract<ShellToArtifact, { type: `slideEdit.${string}` }> extends infer M
    ? M extends { oa: 1 }
      ? Omit<M, "oa">
      : never
    : never;

/** A document's scroll offset and how far it could scroll. */
export type ScrollPos = { top: number; max: number };

const BACKOFF_BASE_MS = 1_000;
const BACKOFF_CAP_MS = 30_000;
/** A dropped socket is reported offline after this many failed reconnects, or OFFLINE_AFTER_MS down. */
const OFFLINE_AFTER_TRIES = 3;
const OFFLINE_AFTER_MS = 30_000;
/** A socket still connecting after this long is closed and counts as a failed attempt. */
const CONNECT_TIMEOUT_MS = 10_000;
const DocPage = PageSchema(DataDocSchema);
const KeyPage = PageSchema(StorageKeySchema);

type Sub = {
  ws: WebSocket | null;
  refs: number;
  attempt: number;
  timer?: ReturnType<typeof setTimeout>;
  /** Ever opened: a first socket closed before opening was refused (e.g. the per-actor cap). */
  connected: boolean;
  /** db.offline sent for the current outage; cleared on open. */
  offline: boolean;
  /** When the open socket dropped (Date.now()). */
  downSince?: number;
};

const MAX_SUBSCRIPTIONS = 32;
const MAX_IN_FLIGHT = 64;

/** Decodes a webp data URL; null unless it is a RIFF/WEBP image within the size limit. */
function dataUrlToBlob(dataUrl: string): Blob | null {
  let bin: string;
  try {
    bin = atob(dataUrl.slice(dataUrl.indexOf(",") + 1));
  } catch {
    return null;
  }
  if (
    bin.length > LIMITS.thumbnailBytes ||
    bin.slice(0, 4) !== "RIFF" ||
    bin.slice(8, 12) !== "WEBP"
  )
    return null;
  const bytes = Uint8Array.from(bin, (c) => c.charCodeAt(0));
  return new Blob([bytes], { type: "image/webp" });
}

const qs = (p: { cursor?: string; limit?: number }) => {
  const q = new URLSearchParams();
  if (p.cursor !== undefined) q.set("cursor", p.cursor);
  if (p.limit !== undefined) q.set("limit", String(p.limit));
  const s = q.toString();
  return s ? `?${s}` : "";
};

/**
 * One bridge per intentional frame load. It loads `opts.url` itself (through
 * loadArtifactFrame, so with a fresh nonce) and accepts a message only if its
 * source is the frame's window and it carries that nonce. A `load` that isn't
 * the one it started is a renavigation (by the artifact or anything that can
 * navigate the frame): the bridge disposes itself and answers nothing more.
 */
export function createBridge(opts: BridgeOptions) {
  const {
    iframe,
    onPdfText,
    onThumb,
    onResize,
    onHello,
    onAccessLost,
    onInteracted,
  } = opts;
  // The live artifact: capabilities, dataWriters and visibility follow
  // setArtifact (review item 38), so a change in Share applies without a reload.
  let artifact = opts.artifact;
  const id = artifact.id; // the only artifact id any route is ever built from
  // Framed, the artifact never learns who is viewing, whatever the caller passed.
  const embed = isEmbed();
  // Exactly { email, name }: the runtime's welcome schema is strict, so any
  // other field would make it drop the welcome and never get ready (#2644).
  const viewer = (): Viewer | null =>
    artifact.capabilities.viewer && !embed && opts.viewer
      ? { email: opts.viewer.email, name: opts.viewer.name }
      : null;
  // The anonId header rides only on anonymous calls (viewer null for any
  // reason: signed out, or embed mode) to artifacts that allow anonymous
  // writes; never signed in, never into the frame.
  const anon = () =>
    (opts.viewer === null || embed) &&
    artifact.visibility === "public" &&
    artifact.dataWriters === "viewers";
  /** The first token-less call that mints (writes, anon-id); others wait so one id is minted. */
  let minting: Promise<void> | null = null;
  const subs = new Map<string, Sub>();
  const streamSubs = new Map<string, Sub>();
  let disposed = false;
  let swipeChannel: MessageChannel | null = null;
  const setupSwipePort = () => {
    if (
      disposed ||
      !window.oaDesktop?.isDesktop ||
      typeof MessageChannel !== "function"
    )
      return;
    if (swipeChannel) return;
    const channel = new MessageChannel();
    swipeChannel = channel;
    channel.port1.onmessage = (ev: MessageEvent) => {
      if (disposed) return;
      const d = ev.data as Record<string, unknown> | null;
      if (
        d?.oa !== 1 ||
        d.type !== "swipe.wheel" ||
        Object.keys(d).length !== 5 ||
        typeof d.deltaX !== "number" ||
        !Number.isFinite(d.deltaX) ||
        typeof d.deltaY !== "number" ||
        !Number.isFinite(d.deltaY) ||
        typeof d.cancelable !== "boolean"
      )
        return;
      const clampDelta = (v: number) => Math.max(-2000, Math.min(2000, v));
      // Use the parent MessageEvent clock so iframe and shell wheel events share one timeline.
      window.dispatchEvent(
        new CustomEvent("oa-desktop-frame-wheel", {
          detail: {
            deltaX: clampDelta(d.deltaX),
            deltaY: clampDelta(d.deltaY),
            timeStamp: ev.timeStamp,
            cancelable: d.cancelable,
          },
        }),
      );
    };
    iframe.contentWindow?.postMessage(
      { oa: 1, t: "swipe.port", nonce: current.nonce },
      "*",
      [channel.port2],
    );
  };
  let slidesActive = false;
  /** The frame's `hello` protocol, 0 until it says hello (#1698). */
  let frameProtocol = 0;
  /** #5257: this frame said it can edit slide objects (an older runtime never does). */
  let slideEditReady = false;
  let proposing = false;
  let cooldownUntil = 0;
  const agentEnabled = () =>
    !disposed &&
    !embed &&
    !!opts.viewer &&
    frameProtocol >= PROTOCOL_AGENT_ACTIONS &&
    opts.version === artifact.currentVersion &&
    artifact.format === "html" &&
    (artifact.access === "owner" ||
      artifact.access === "manager" ||
      artifact.access === "editor") &&
    artifact.can?.edit !== false &&
    artifact.capabilities.agent === true &&
    opts.agentActionsEnabled?.() === true;
  let shortcutsEnabled = opts.shortcutsEnabled ?? false;
  const syncShortcuts = () => {
    if (disposed || !frameProtocol) return;
    iframe.contentWindow?.postMessage(
      { oa: 1, type: "shortcuts.set", protocol: 1, enabled: shortcutsEnabled },
      "*",
    );
  };
  let thumbPending = false;
  let lostFired = false;
  let inFlight = 0;
  const abort = new AbortController();
  const forbidden = () =>
    new ApiClientError(
      "forbidden",
      "onboarding.get is for the Welcome page",
      403,
    );

  // The sandboxed frame has an opaque origin, so the only valid targetOrigin is "*".
  // Replies carry no secrets beyond what this frame is already entitled to, and the
  // recipient is pinned to iframe.contentWindow.
  const reply = (msg: ShellToArtifact) => {
    if (disposed) return;
    iframe.contentWindow?.postMessage(msg, "*");
  };
  let currentTheme = opts.theme;
  let announcedAgent = false;
  const welcome = () => {
    const { agent: _, ...legacy } = artifact.capabilities;
    const enabled = agentEnabled();
    announcedAgent = enabled;
    // An opted-in frame can call status as soon as welcome resolves ready.
    // Announce v16 first in this case only. Older peers keep their order.
    if (enabled)
      reply({ oa: 1, type: "shell.protocol", protocol: PROTOCOL_VERSION });
    reply({
      oa: 1,
      type: "welcome",
      capabilities: enabled ? artifact.capabilities : legacy,
      viewer: viewer(),
      theme: currentTheme,
      // The runtime turns plain links to this app into navigate requests.
      appOrigin: location.origin,
    });
    // #2408: a runtime adds newer fields only for a shell that says it knows them.
    // Only to a runtime that can read it (an older one would drop it).
    if (!enabled && frameProtocol >= PROTOCOL_SHELL_ANNOUNCES)
      reply({
        oa: 1,
        type: "shell.protocol",
        protocol: PROTOCOL_VERSION,
      });
  };
  const ok = (rid: string, value: unknown) =>
    reply({ oa: 1, type: "result", id: rid, ok: true, value });
  const fail = (rid: string, code: ErrorCode, message: string) =>
    reply({
      oa: 1,
      type: "result",
      id: rid,
      ok: false,
      error: { code, message },
    });

  const connect = (col: string, s: Sub) => {
    const proto = location.protocol === "https:" ? "wss:" : "ws:";
    // Framed: the server treats the socket as anonymous (its cookie still rides along).
    const path = R.dataSubscribe(id, col);
    const hint = isEmbed() ? `${path.includes("?") ? "&" : "?"}embed=1` : "";
    const ws = new WebSocket(`${proto}//${location.host}${path}${hint}`);
    s.ws = ws;
    // A hung handshake never fires close: give up on it so it counts as a failure.
    const hung = setTimeout(() => {
      if (ws.readyState === WebSocket.CONNECTING) ws.close();
    }, CONNECT_TIMEOUT_MS);
    ws.onopen = () => {
      clearTimeout(hung);
      s.attempt = 0;
      s.connected = true;
      s.offline = false;
      s.downSince = undefined;
      lostFired = false;
      // Changes during a gap aren't replayed; tell the frame to refetch on every open.
      if (s.ws === ws && s.refs > 0)
        reply({ oa: 1, type: "event", event: "db.resync", collection: col });
    };
    ws.onmessage = (e) => {
      if (typeof e.data !== "string") return;
      let raw: unknown;
      try {
        raw = JSON.parse(e.data);
      } catch {
        return;
      }
      const ch = DataChangeSchema.safeParse(raw);
      if (!ch.success || ch.data.collection !== col) return;
      reply({
        oa: 1,
        type: "event",
        event: "db.change",
        collection: col,
        docs: ch.data.docs,
        deleted: ch.data.deleted,
      });
    };
    ws.onclose = (e) => {
      clearTimeout(hung);
      if (disposed || s.ws !== ws || s.refs <= 0) return;
      s.ws = null;
      // 4403 hits every socket on any access change; tell the shell once, then retry as usual.
      if (e?.code === 4403 && !lostFired) {
        lostFired = true;
        onAccessLost?.();
      }
      // Never silently deaf: a refused first socket is offline at once; a
      // dropped one after a few failed reconnects. Once per outage; the next
      // open sends db.resync.
      s.downSince ??= Date.now();
      if (
        !s.offline &&
        (!s.connected ||
          s.attempt >= OFFLINE_AFTER_TRIES ||
          Date.now() - s.downSince >= OFFLINE_AFTER_MS)
      ) {
        s.offline = true;
        reply({ oa: 1, type: "event", event: "db.offline", collection: col });
      }
      // A 4403 for a socket opened just as access changed says how long to
      // hold off (#816): never sooner, or it closes again at once.
      const hold =
        e?.code === 4403 ? clampRetryHint(retryAfterFromClose(e.reason)) : 0;
      const delay = Math.max(
        hold,
        Math.min(BACKOFF_CAP_MS, BACKOFF_BASE_MS * 2 ** s.attempt++),
      );
      s.timer = setTimeout(() => {
        if (!disposed && s.refs > 0) connect(col, s);
      }, delay);
    };
  };

  const stop = (s: Sub) => {
    clearTimeout(s.timer);
    const ws = s.ws;
    s.ws = null;
    ws?.close();
  };

  const subscribe = (col: string): boolean => {
    let s = subs.get(col);
    if (!s) {
      if (subs.size >= MAX_SUBSCRIPTIONS) return false;
      s = { ws: null, refs: 0, attempt: 0, connected: false, offline: false };
      subs.set(col, s);
    }
    if (s.refs++ === 0) connect(col, s);
    return true;
  };
  const unsubscribe = (col: string) => {
    const s = subs.get(col);
    if (!s || s.refs === 0) return;
    if (--s.refs === 0) {
      stop(s);
      subs.delete(col);
    }
  };

  const connectStream = (name: string, s: Sub) => {
    const proto = location.protocol === "https:" ? "wss:" : "ws:";
    const path = R.artifactStream(id, name);
    const hint = isEmbed() ? `${path.includes("?") ? "&" : "?"}embed=1` : "";
    const ws = new WebSocket(`${proto}//${location.host}${path}${hint}`);
    s.ws = ws;
    const hung = setTimeout(() => {
      if (ws.readyState === WebSocket.CONNECTING) ws.close();
    }, CONNECT_TIMEOUT_MS);
    ws.onopen = () => {
      clearTimeout(hung);
      s.attempt = 0;
      s.connected = true;
      s.offline = false;
      s.downSince = undefined;
      lostFired = false;
    };
    ws.onmessage = (e) => {
      if (typeof e.data !== "string") return;
      let raw: unknown;
      try {
        raw = JSON.parse(e.data);
      } catch {
        return;
      }
      const msg = StreamViewerWireSchema.safeParse(raw);
      if (!msg.success) return;
      if (msg.data.type === "frame") {
        reply({
          oa: 1,
          type: "event",
          event: "stream.frame",
          name,
          frame: {
            seq: msg.data.seq,
            ts: msg.data.ts,
            data: msg.data.data,
          },
        });
      } else {
        reply({
          oa: 1,
          type: "event",
          event: "stream.status",
          name,
          status: msg.data.producerConnected ? "connected" : "offline",
        });
      }
    };
    ws.onclose = (e) => {
      clearTimeout(hung);
      if (disposed || s.ws !== ws || s.refs <= 0) return;
      s.ws = null;
      if (e?.code === 4403 && !lostFired) {
        lostFired = true;
        onAccessLost?.();
      }
      s.downSince ??= Date.now();
      if (
        !s.offline &&
        (!s.connected ||
          s.attempt >= OFFLINE_AFTER_TRIES ||
          Date.now() - s.downSince >= OFFLINE_AFTER_MS)
      ) {
        s.offline = true;
        reply({
          oa: 1,
          type: "event",
          event: "stream.status",
          name,
          status: "offline",
        });
      }
      const hold =
        e?.code === 4403 ? clampRetryHint(retryAfterFromClose(e.reason)) : 0;
      const delay = Math.max(
        hold,
        Math.min(BACKOFF_CAP_MS, BACKOFF_BASE_MS * 2 ** s.attempt++),
      );
      s.timer = setTimeout(() => {
        if (!disposed && s.refs > 0) connectStream(name, s);
      }, delay);
    };
  };

  const subscribeStream = (name: string): boolean => {
    let s = streamSubs.get(name);
    if (!s) {
      if (streamSubs.size >= MAX_SUBSCRIPTIONS) return false;
      s = { ws: null, refs: 0, attempt: 0, connected: false, offline: false };
      streamSubs.set(name, s);
    }
    if (s.refs++ === 0) connectStream(name, s);
    return true;
  };
  const unsubscribeStream = (name: string) => {
    const s = streamSubs.get(name);
    if (!s || s.refs === 0) return;
    if (--s.refs === 0) {
      stop(s);
      streamSubs.delete(name);
    }
  };

  const nullIfNotFound = async <T>(p: Promise<T>): Promise<T | null> => {
    try {
      return await p;
    } catch (e) {
      if (e instanceof ApiClientError && e.code === "not_found") return null;
      throw e;
    }
  };

  const anonCall = async <T>(
    mints: boolean,
    go: (extra?: RequestExtra) => Promise<T>,
  ): Promise<T> => {
    if (!anon()) return go();
    // Re-check after each wait: a failed mint leaves no token, and only one
    // waiter may become the next minter.
    if (mints) while (!loadAnonToken() && minting) await minting;
    const send = (token: string | null) =>
      go({
        ...(token ? { headers: { [ANON_ID_HEADER]: token } } : {}),
        onResponse: (res) => {
          const t = res.headers.get(ANON_ID_HEADER);
          if (isAnonToken(t)) saveAnonToken(t);
        },
      });
    if (!mints || loadAnonToken()) return send(loadAnonToken());
    // This call mints. Other tabs may be minting too: inside the browser-wide
    // lock, re-read the token so the browser keeps one id (#681).
    const p = withMintLock(() => send(loadAnonToken()), abort.signal);
    const done: Promise<void> = p.then(
      () => {},
      () => {},
    );
    minting = done.then(() => {
      minting = null;
    });
    return p;
  };

  // Aborted on dispose so in-flight calls stop and never reply.
  const http = {
    get: <T>(path: string, schema: z.ZodType<T>) =>
      anonCall(path === R.anonId(id), (x) =>
        api.get(path, schema, abort.signal, x),
      ),
    send: <T = void>(
      method: "POST" | "PUT" | "PATCH" | "DELETE",
      path: string,
      body: unknown,
      schema?: z.ZodType<T>,
    ) =>
      // POST is only db.query, a read: writes are PUT/PATCH/DELETE and mint
      // (bridge.test.ts "write methods" pins this).
      anonCall(method !== "POST", (x) =>
        api.send(method, path, body, schema, abort.signal, x),
      ),
  };

  async function run(
    method: RuntimeMethod,
    p: Record<string, any>,
  ): Promise<unknown> {
    switch (method) {
      case "agent.status":
        return opts.onAgentStatus?.() ?? AGENT_UNAVAILABLE;
      case "agent.recent":
        return opts.onAgentRecent?.() ?? [];
      case "agent.cancel":
        if (!opts.onAgentCancel) throw agentUnavailable();
        return opts.onAgentCancel(p.runId);
      case "agent.request": {
        // A nonce authenticates the load, never a gesture. This code has no
        // path to a dispatch endpoint, even for an apparently trusted click.
        if (!opts.onAgentRequest || document.hidden) throw agentUnavailable();
        if (proposing || Date.now() < cooldownUntil)
          throw new ApiClientError("rate_limited", "Try again later", 429);
        proposing = true;
        try {
          return await opts.onAgentRequest(
            p as AgentActionRequest,
            abort.signal,
          );
        } finally {
          proposing = false;
          cooldownUntil = Date.now() + AGENT_ACTION_COOLDOWN_MS;
        }
      }
      case "db.get":
        return nullIfNotFound(
          http.get(R.dataDoc(id, p.collection, p.id), DataDocSchema),
        );
      case "db.list":
        return http.get(R.dataCollection(id, p.collection) + qs(p), DocPage);
      case "db.query":
        return http.send(
          "POST",
          R.dataQuery(id, p.collection),
          p.query,
          DocPage,
        );
      case "db.set":
        return http.send(
          "PUT",
          R.dataDoc(id, p.collection, p.id),
          p.data ?? null,
          DataDocSchema,
        );
      case "db.update":
        return http.send(
          "PATCH",
          R.dataDoc(id, p.collection, p.id),
          p.patch,
          DataDocSchema,
        );
      case "db.delete":
        await http.send("DELETE", R.dataDoc(id, p.collection, p.id), undefined);
        return null;
      case "db.subscribe":
        if (!subscribe(p.collection))
          throw new ApiClientError(
            "rate_limited",
            "Too many subscriptions",
            429,
          );
        return null;
      case "db.unsubscribe":
        unsubscribe(p.collection);
        return null;
      case "viewer.get":
        return viewer();
      case "onboarding.get": {
        const g = opts.onboarding?.();
        if (embed || !(g?.owner || g?.member)) throw forbidden();
        const o = await http.get(R.onboarding, OnboardingSchema);
        if (!o.welcomeId || o.welcomeId !== id) throw forbidden();
        const who: OnboardingProgress["who"] =
          g?.member && !g.owner && g.greet
            ? {
                member: true,
                firstName: g.greet.firstName,
                org: g.greet.org,
                inviter: o.invitedBy?.name ?? null,
                teammateCommented: o.teamStep === true,
                // Old Welcome pages show done over 5 or 3: keep that count without the comment step.
                done: setupSteps({ ...o, firstComment: undefined }).done,
                doneAll: setupSteps(o).done,
              }
            : undefined;
        return {
          ...(who ? { who } : {}),
          agentConnected: o.agentConnected === true,
          firstArtifact: o.firstArtifact ?? null,
          commented: o.commented === true,
          agentNamed: o.agentNamed === true,
          agentName: o.agentName ?? null,
          mentionReplied: o.mentionReplied === true,
          mentionStalled: o.mentionStalled === true,
          askAnswered: o.askAnswered === true,
          ...(o.busConnected === undefined
            ? {}
            : { busConnected: o.busConnected }),
          // #2953: absent from an older server: the page shows no comment step.
          ...(o.firstComment === undefined
            ? {}
            : { firstComment: o.firstComment }),
        };
      }
      case "viewer.anonId":
        // Only the per-artifact short id; the signed token stays here.
        // Cached per token id and artifact: the route is rate limited per IP,
        // and a failed lookup would cost the page its id (#681).
        if (!anon()) return null;
        {
          const cached = loadAnonShort(loadAnonToken(), id);
          if (cached) return cached;
          const { anonId } = await http.get(R.anonId(id), AnonViewerSchema);
          saveAnonShort(loadAnonToken(), id, anonId);
          return anonId;
        }
      case "storage.get": {
        const e = await nullIfNotFound(
          http.get(R.storageKey(id, p.key), StorageEntrySchema),
        );
        return e ? e.value : null;
      }
      case "storage.set": {
        const body: StorageSetBody = { value: p.value ?? null };
        await http.send(
          "PUT",
          R.storageKey(id, p.key),
          body,
          StorageEntrySchema,
        );
        return null;
      }
      case "storage.delete":
        await http.send("DELETE", R.storageKey(id, p.key), undefined);
        return null;
      case "storage.list":
        return http.get(R.storage(id) + qs(p), KeyPage);
      case "stream.subscribe":
        if (!artifact.capabilities.streams?.includes(p.name))
          throw new ApiClientError(
            "capability_denied",
            `Capability not declared for stream "${p.name}"`,
            403,
          );
        if (!subscribeStream(p.name))
          throw new ApiClientError(
            "rate_limited",
            "Too many subscriptions",
            429,
          );
        return null;
      case "stream.unsubscribe":
        unsubscribeStream(p.name);
        return null;
      case "stream.action":
        if (!artifact.capabilities.streams?.includes(p.name))
          throw new ApiClientError(
            "capability_denied",
            `Capability not declared for stream "${p.name}"`,
            403,
          );
        // Host-mediated POST inheriting viewer session cookies (never exposing credentials to artifact JS).
        return api.send(
          "POST",
          R.artifactStreamAction(id, p.name),
          { action: p.action },
          StreamActionResultSchema,
          abort.signal,
        );
    }
  }

  const agentUnavailable = () =>
    new ApiClientError("capability_denied", "Agent actions unavailable", 403);

  async function handleCall(m: Extract<ArtifactToShell, { type: "call" }>) {
    const method = m.method;
    if (inFlight >= MAX_IN_FLIGHT)
      return fail(m.id, "rate_limited", "Too many concurrent calls");
    const agent = METHOD_CAPABILITY[method] === "agent";
    // #5710: a page trying to send a request asks for Agent actions, as a db
    // call asks for db, so revoking it later asks again. A status or history
    // check is only a look, so it is not a request.
    if (method === "agent.request") opts.onCapability?.("agent");
    if (agent && !agentEnabled()) {
      if (method === "agent.status") return ok(m.id, AGENT_UNAVAILABLE);
      if (method === "agent.recent") return ok(m.id, []);
      return fail(m.id, "capability_denied", "Agent actions unavailable");
    }
    // #3037: what the page asks for, taken before the capability gate below so
    // a refused call still marks the box (the page is failing on it).
    // onboarding.get isn't viewer identity: only the Welcome page may call it.
    if (!agent && method !== "onboarding.get")
      opts.onCapability?.(METHOD_CAPABILITY[method]);
    // onboarding.get has its own, stricter gate in run(): Welcome and its owner.
    if (
      method !== "onboarding.get" &&
      !artifact.capabilities[METHOD_CAPABILITY[method]]
    )
      return fail(
        m.id,
        "capability_denied",
        `Capability not declared for ${method}`,
      );
    const params = RUNTIME_PARAMS[method].safeParse(m.params);
    if (!params.success)
      return fail(m.id, "bad_request", `Invalid params for ${method}`);
    inFlight++;
    try {
      const value = await run(method, params.data as Record<string, any>);
      if (agent && !agentEnabled()) throw agentUnavailable();
      const checked = RUNTIME_RESULTS[method].safeParse(value);
      if (!checked.success) return fail(m.id, "internal", "Invalid response");
      ok(m.id, checked.data);
    } catch (e) {
      // The artifact protocol only knows the API's codes.
      if (e instanceof ApiClientError)
        fail(
          m.id,
          e.code === "cpu_limit" ? "internal" : e.code,
          agent ? "Agent action unavailable" : e.message,
        );
      else fail(m.id, "internal", "Internal error");
    } finally {
      inFlight--;
    }
  }

  const onMessage = (ev: Event) => {
    try {
      handle(ev as MessageEvent);
    } catch {
      // Nothing from the untrusted frame may throw out of the listener.
    }
  };

  const format = () =>
    opts.formatOf?.() ??
    (opts.version === artifact.currentVersion ? artifact.format : undefined);
  const isSlides = () =>
    (opts.slidesEnabled?.() ?? false) && format() === "slides";
  const isInlineEditable = () =>
    (opts.inlineEditEnabled?.() ?? false) &&
    (format() === "html" || format() === "markdown" || format() === "slides") &&
    frameProtocol >= PROTOCOL_INLINE_EDIT;
  const disableSlidesFrame = () => {
    if (disposed || !slidesActive) return;
    slidesActive = false;
    postSlideFrameCommand(iframe, "disable");
  };

  const handle = (e: MessageEvent) => {
    if (disposed) return;
    if (e.source !== iframe.contentWindow || e.origin !== "null") return;
    if (
      e.data?.oa === 1 &&
      e.data.type === "slides.escape" &&
      e.data.protocol === 1 &&
      e.data.nonce === current.nonce &&
      Object.keys(e.data).length === 4
    ) {
      if (isSlides()) {
        slidesActive = true;
        opts.onSlideEscape?.();
      } else {
        disableSlidesFrame();
      }
      return;
    }
    if (
      shortcutsEnabled &&
      e.data?.oa === 1 &&
      e.data.type === "palette.open" &&
      e.data.protocol === 1 &&
      e.data.nonce === current.nonce &&
      Object.keys(e.data).length === 4
    ) {
      opts.onPaletteOpen?.();
      return;
    }
    if (
      shortcutsEnabled &&
      e.data?.oa === 1 &&
      e.data.type === "shortcuts.navigate" &&
      e.data.protocol === 1 &&
      e.data.nonce === current.nonce &&
      Object.keys(e.data).length === 5 &&
      isNavigationKey(e.data.key)
    ) {
      opts.onNavigationChord?.(e.data.key);
      return;
    }
    if (
      window.oaDesktop?.isDesktop &&
      e.data?.oa === 1 &&
      e.data.type === "swipe.key" &&
      e.data.protocol === 1 &&
      e.data.nonce === current.nonce &&
      Object.keys(e.data).length === 5 &&
      (e.data.direction === "back" || e.data.direction === "forward")
    ) {
      window.dispatchEvent(
        new CustomEvent("oa-desktop-frame-key", {
          detail: { direction: e.data.direction },
        }),
      );
      return;
    }
    const slideState = parseSlideState(e.data, current.nonce);
    if (slideState) {
      if (isSlides()) {
        slidesActive = true;
        opts.onSlideState?.(slideState);
      } else {
        disableSlidesFrame();
      }
      return;
    }
    const m = parseArtifactMessage(e.data);
    if (!m || m.nonce !== current.nonce) return;
    switch (m.type) {
      case "hello": {
        frameProtocol = m.protocol;
        welcome();
        if (shortcutsEnabled) syncShortcuts();
        setupSwipePort();
        onHello?.();
        break;
      }
      case "call":
        void handleCall(m);
        break;
      case "pdf.text":
        if (format() === "pdf" && m.version === opts.version) onPdfText(m.text);
        break;
      case "thumb.ready": {
        if (!thumbPending) break;
        thumbPending = false;
        const blob = dataUrlToBlob(m.dataUrl);
        if (blob) onThumb(blob);
        break;
      }
      case "navigate":
        opts.onNavigate?.(m.url);
        break;
      case "open":
        opts.onOpen?.(m.url);
        break;
      case "resize":
        if (Number.isFinite(m.height) && m.height >= 0 && m.height <= 100_000)
          onResize?.(m.height);
        break;
      case "interacted":
        onInteracted?.();
        break;
      case "scroll":
        opts.onScroll?.({ top: m.top, max: m.max });
        break;
      case "engaged":
        opts.onEngaged?.(m.engaged);
        break;
      case "comment.select":
        if (!isSlides()) opts.onCommentSelect?.(m.anchor);
        break;
      case "comment.positions":
        if (!isSlides()) opts.onCommentPositions?.(m.positions, m.ghost);
        break;
      case "comment.open":
        if (!isSlides()) opts.onCommentOpen?.(m.id);
        break;
      case "ask.slots":
        // #2426 B: only from a frame that said it knows slots (an older one has none to report).
        if (frameProtocol >= PROTOCOL_ASK_SLOTS)
          opts.onAskSlots?.(
            m.slots
              .filter((s) => !s.kind || frameProtocol >= PROTOCOL_LIVE_ASKS)
              .slice(0, ASK_SLOTS_MAX),
          );
        break;
      case "comment.escape":
        opts.onCommentEscape?.();
        break;
      case "comment.selection":
        opts.onCommentSelection?.(m.has, m.bottom);
        break;
      case "comment.away":
        opts.onCommentAway?.();
        break;
      case "comment.pin":
        if ("kind" in m.pin) break;
        opts.onCommentPin?.(m.pin, m.at);
        break;
      case "inlineEdit.patch":
        if (isInlineEditable()) opts.onInlineEditPatch?.(m.patches);
        break;
      case "inlineEdit.state":
        if (isInlineEditable())
          opts.onInlineEditState?.(m.active, m.editableCount);
        break;
      case "inlineEdit.flushed":
        if (isInlineEditable())
          opts.onInlineEditFlushed?.(m.requestId, m.hasError);
        break;
      case "inlineEdit.error":
        if (isInlineEditable()) {
          if (m.leafId !== undefined) {
            opts.onInlineEditError?.(m.code, m.message, m.leafId);
          } else {
            opts.onInlineEditError?.(m.code, m.message);
          }
        }
        break;
      case "inlineEdit.errorCleared":
        if (isInlineEditable()) opts.onInlineEditErrorCleared?.(m.leafId);
        break;
      case "inlineEdit.dirty":
        if (isInlineEditable()) opts.onInlineEditDirty?.(m.dirty);
        break;
      case "slideEdit.ready":
        if (!isSlides()) break;
        slideEditReady = true;
        opts.onSlideEdit?.(m);
        break;
      case "slideEdit.thumb":
        if (isSlides() && slideEditReady) opts.onSlideEdit?.(m);
        break;
      case "slideEdit.state":
      case "slideEdit.change":
        if (isSlides() && slideEditReady && opts.slideEditEnabled?.())
          opts.onSlideEdit?.(m);
        break;
      case "inlineEdit.focus":
        if (isInlineEditable()) {
          opts.onInlineEditFocus?.(m.leafId, m.locator ?? null);
        }
        break;
    }
  };

  const dispose = () => {
    disposed = true;
    slidesActive = false;
    swipeChannel?.port1.close();
    swipeChannel = null;
    abort.abort();
    window.removeEventListener("message", onMessage);
    iframe.removeEventListener("load", onLoad);
    for (const s of subs.values()) stop(s);
    subs.clear();
    for (const s of streamSubs.values()) stop(s);
    streamSubs.clear();
  };
  const onLoad = () => {
    if (disposed) return;
    if (frameLoad(iframe) === current && current.expected) {
      current.expected = false;
      return;
    }
    // Not our src assignment: whatever is in the frame now never had the nonce.
    dispose();
    opts.onRenavigated?.();
  };

  window.addEventListener("message", onMessage);
  iframe.addEventListener("load", onLoad);
  const current = loadArtifactFrame(iframe, opts.url);
  // A frame loaded from here has said nothing yet: its runtime may be older
  // than one we read before, so hold back fields it may not know (#1698). A
  // `load` event is the wrong hook: it waits for subresources, so the runtime's
  // hello can arrive first.
  frameProtocol = 0;

  return {
    dispose,
    setAgentStatus(status: AgentStatus) {
      const parsed = AgentStatusSchema.safeParse(status);
      if (agentEnabled() && parsed.success)
        reply({
          oa: 1,
          type: "event",
          event: "agent.status",
          status: parsed.data,
        });
    },
    setAgentRun(run: AgentRun) {
      const parsed = AgentRunSchema.safeParse(run);
      if (agentEnabled() && parsed.success)
        reply({ oa: 1, type: "event", event: "agent.run", run: parsed.data });
    },
    setShortcuts(enabled: boolean) {
      if (enabled === shortcutsEnabled) return;
      shortcutsEnabled = enabled;
      syncShortcuts();
    },
    slide(command: SlideCommand, target?: SlideTarget) {
      if (disposed || !isSlides()) return;
      if (postSlideFrameCommand(iframe, command, target)) slidesActive = true;
    },
    disableSlides() {
      disableSlidesFrame();
    },
    print() {
      reply({ oa: 1, type: "print" });
    },
    requestThumbnail(): boolean {
      if (disposed) return false;
      thumbPending = true;
      reply({ oa: 1, type: "thumb.request" });
      return true;
    },
    setTheme(t: Theme) {
      currentTheme = t;
      reply({ oa: 1, type: "theme", theme: t });
    },
    /**
     * The artifact changed (capabilities, dataWriters, visibility): later calls
     * follow it. Another artifact's summary is ignored: the id never changes.
     * Only a confirmed agent permission transition re-negotiates the live
     * capability. A preloaded frame is ineligible until it becomes visible.
     */
    setArtifact(next: ArtifactSummary) {
      if (next.id !== id) return;
      artifact = next;
      if (
        frameProtocol >= PROTOCOL_AGENT_ACTIONS &&
        agentEnabled() !== announcedAgent
      )
        welcome();
    },
    /** Comments (#682): the mode, then the threads to draw (anchors and ids only, never text). */
    setCommentsMode(mode: "off" | "view" | "select" | "pin") {
      reply({ oa: 1, type: "comments.mode", mode: isSlides() ? "off" : mode });
    },
    setComments(
      threads: Extract<ShellToArtifact, { type: "comments.set" }>["threads"],
      ghost?: {
        x: number;
        y: number;
        page?: number;
        path?: string;
        badge?: Extract<
          ShellToArtifact,
          { type: "comments.set" }
        >["threads"][number]["badge"];
      },
      /** The quote being written about, kept highlighted (#1834). */
      draft?: Extract<ShellToArtifact, { type: "comments.set" }>["draft"],
    ) {
      if (isSlides()) return;
      reply({
        oa: 1,
        type: "comments.set",
        // #1698: a runtime older than this shell rejects the whole message
        // over one field it does not know, and every pin would vanish. Leave
        // out what that runtime cannot read; it draws the pins unmarked.
        threads: threads
          .filter((t) => t.anchor.kind !== "element")
          .map((t) => {
            if (frameProtocol >= PROTOCOL_PIN_BADGE) return t;
            const { badge: _b, ...rest } = t;
            return rest;
          })
          .map((t) => {
            if (frameProtocol >= PROTOCOL_ASK_MARK) return t;
            const { ask: _a, ...rest } = t;
            return rest;
          })
          .map((t) => {
            if (frameProtocol >= PROTOCOL_PIN_CHANGED) return t;
            const { changed: _c, ...rest } = t;
            return rest;
          })
          .map((t) => {
            if (
              frameProtocol >= PROTOCOL_BLOCK_ANCHORS ||
              t.anchor.kind !== "text" ||
              !("blockId" in t.anchor)
            )
              return t;
            const { blockId: _bid, ...anchor } = t.anchor;
            return { ...t, anchor };
          }),
        ...(ghost && !ghost.path
          ? {
              ghost:
                frameProtocol >= PROTOCOL_PIN_BADGE
                  ? ghost
                  : { x: ghost.x, y: ghost.y, page: ghost.page },
            }
          : {}),
        // Same rule as `changed`: only for a runtime that knows the field.
        ...(draft && frameProtocol >= PROTOCOL_COMMENT_DRAFT
          ? {
              draft:
                frameProtocol >= PROTOCOL_BLOCK_ANCHORS || !("blockId" in draft)
                  ? draft
                  : (({ blockId: _bid, ...rest }) => rest)(draft),
            }
          : {}),
      });
    },
    /** #1732: the reader tapped "Comment on selection"; the frame runs its own Comment path. */
    commentOnSelection() {
      reply({ oa: 1, type: "comments.comment" });
    },
    /** Clear the frame's live text selection; a runtime that predates it keeps its own. */
    clearSelection() {
      if (frameProtocol >= PROTOCOL_COMMENT_CLEAR)
        reply({ oa: 1, type: "comments.clear" });
    },
    /** #2426 B: the height the card for slot `key` needs (0 closes the slot up); a frame older than protocol 8 has no slots. */
    setAskSlotSize(key: string, h: number) {
      if (frameProtocol >= PROTOCOL_ASK_SLOTS)
        reply({ oa: 1, type: "ask.slotSize", key, h });
    },
    scrollAskSlot(
      marker: ReportedAskSlot,
      deltaX: number,
      deltaY: number,
      deltaMode: number,
    ) {
      if (
        disposed ||
        !iframe.contentWindow ||
        frameProtocol < PROTOCOL_ASK_SLOT_WHEEL ||
        !Number.isFinite(deltaX) ||
        !Number.isFinite(deltaY) ||
        (deltaMode !== 0 && deltaMode !== 1 && deltaMode !== 2)
      )
        return false;
      const bound = (n: number) =>
        Math.max(-ASK_SLOT_WHEEL_MAX, Math.min(ASK_SLOT_WHEEL_MAX, n));
      reply({
        oa: 1,
        type: "ask.slotWheel",
        key: marker.key,
        instance: marker.instance,
        deltaX: bound(deltaX),
        deltaY: bound(deltaY),
        deltaMode,
      });
      return true;
    },
    focusComment(threadId: string) {
      if (!isSlides()) reply({ oa: 1, type: "comments.focus", id: threadId });
    },
    /** After a live swap: scroll to the previous version's position. */
    scrollTo(pos: ScrollPos) {
      reply({ oa: 1, type: "scroll.to", top: pos.top, max: pos.max });
    },
    /** #4143: activate or tear down direct in-place leaf-text editing in the sandboxed frame. */
    setInlineEditMode(active: boolean) {
      if (disposed || frameProtocol < PROTOCOL_INLINE_EDIT) return;
      if (active && !isInlineEditable()) return;
      reply({ oa: 1, type: "inlineEdit.mode", active });
    },
    /** #4143: ask the sandboxed frame to flush any currently dirty edited leaf immediately. */
    flushInlineEdit(requestId: string): boolean {
      if (
        disposed ||
        frameProtocol < PROTOCOL_INLINE_EDIT ||
        !iframe.contentWindow
      ) {
        return false;
      }
      try {
        iframe.contentWindow.postMessage(
          { oa: 1, type: "inlineEdit.flush", requestId },
          "*",
        );
        return true;
      } catch {
        return false;
      }
    },
    /** #4143 Slice 3: apply a remote collaborator's live text edit inside the sandboxed frame. */
    applyInlineEditRemotePatch(patch: {
      leafId: string;
      locator: InlineEditLocator;
      afterText: string;
      editorKey?: string;
    }) {
      if (disposed || frameProtocol < PROTOCOL_INLINE_EDIT) return;
      if (!isInlineEditable()) return;
      reply({
        oa: 1,
        type: "inlineEdit.remotePatch",
        leafId: patch.leafId,
        locator: patch.locator,
        afterText: patch.afterText,
        ...(patch.editorKey ? { editorKey: patch.editorKey } : {}),
      });
    },
    /** #5257: ask the slide frame to select, preview, change or draw. False when it cannot. */
    slideEdit(command: SlideEditCommand): boolean {
      if (disposed || !slideEditReady || !isSlides()) return false;
      const harmless =
        command.type === "slideEdit.thumb" ||
        command.type === "slideEdit.cancel" ||
        (command.type === "slideEdit.mode" && !command.active);
      if (!harmless && !opts.slideEditEnabled?.()) return false;
      reply({ oa: 1, ...command } as ShellToArtifact);
      return true;
    },
    /** #4143 Slice 3: render remote collaborator focus outlines & name pills inside the frame. */
    setInlineEditRemoteFocus(editors: InlineEditRemoteFocusEntry[]) {
      if (disposed || frameProtocol < PROTOCOL_INLINE_EDIT) return;
      if (!isInlineEditable()) return;
      reply({
        oa: 1,
        type: "inlineEdit.remoteFocus",
        editors,
      });
    },
  };
}
