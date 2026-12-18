import { createHash, randomBytes } from "node:crypto";
import {
  ADAPTER_CAPS,
  type DaemonClient,
  deliveredText,
  fitName,
  messageHeader,
  oversizedText,
  stripTerminalControls,
} from "@oa/bus-ipc";
import { isFallbackName, LIMITS, LINK_PROOF_ARG } from "@oa/bus-protocol";
import {
  type V1Connect,
  type V1Kind,
  V1LinkError,
  type V1Root,
  v1ProxyOrigin,
} from "./v1-link.ts";

type Deliver = Parameters<Parameters<DaemonClient["onDeliver"]>[0]>[0];

export type V1SessionInfo = {
  id: string;
  parentID?: string;
  title?: string;
  directory?: string;
};

export type V1Event = {
  type: string;
  properties?: Record<string, unknown>;
};

export type V1SdkClient = {
  session: {
    get?: (opts: {
      path: { id: string };
      query?: { directory?: string };
    }) => Promise<{ data?: V1SessionInfo; error?: unknown } | undefined>;
    promptAsync: (opts: {
      path: { id: string };
      query?: { directory?: string };
      body: { parts: Array<{ type: "text"; text: string }> };
    }) => Promise<{ data?: unknown; error?: unknown } | undefined>;
  };
  config?: {
    get?: (opts?: {
      query?: { directory?: string };
    }) => Promise<
      { data?: { mcp?: Record<string, unknown> }; error?: unknown } | undefined
    >;
  };
};

/** Handled msg ids kept per root so hub retries after a lost ack never double-inject. */
export const SHOWN_MAX = 1000;
/** Max cached session -> parent/root records. */
export const SESSION_CACHE_MAX = 2000;
/** Max parentID hops when walking up to the root session. */
const MAX_PARENT_HOPS = 16;
/** Current bus name / habits lookup deadline before falling back. */
export const SELF_TIMEOUT_MS = 2_000;
/** First-turn warm wait for habits when the daemon is local. */
export const WARM_MS = 500;
/** Link proof registration timeout; late answers leave the call unlinked. */
export const PROOF_MS = 2_000;
/** Minimum interval between per-turn link_proof retries on an open link. */
export const PROOF_RETRY_MS = 60_000;
/** #3593: timer-driven retries of an offer the daemon did not take: 1 s, 2 s, 4 s, 8 s, then the cap. */
export const PROOF_BACKOFF_MS = [1_000, 2_000, 4_000, 8_000];
export const PROOF_BACKOFF_CAP_MS = 15_000;
/** Base reconnect delay after a socket close or refusal. */
export const RECONNECT_MS = 3_000;
/** Cap for exponential backoff when the daemon refuses hello. */
export const MAX_REFUSED_BACKOFF_MS = 60_000;

/** OpenCode v1 / CyberStrike auto-generated placeholder titles. */
const PLACEHOLDER_TITLE = /^New session(?:\s*-\s*.*)?$/i;
/** Open Artifacts MCP tool names are plain snake_case words. */
const INSTANCE_TOOL_SHAPE = /^[a-z][a-z0-9]*(?:_[a-z0-9]+)*$/;

/** Sanitization matching OpenCode v1 / CyberStrike `MCP.tools()`. */
export function sanitizeMcpKey(raw: string): string {
  return raw.replace(/[^a-zA-Z0-9_-]/g, "_");
}

/** Filters placeholder or blank titles so generic bus names aren't replaced by noise. */
export function cleanSessionTitle(raw: unknown): string | undefined {
  if (typeof raw !== "string") return undefined;
  const trimmed = stripTerminalControls(raw).replace(/\s+/g, " ").trim();
  if (!trimmed || PLACEHOLDER_TITLE.test(trimmed)) return undefined;
  return fitName(trimmed, LIMITS.maxBusNameChars).trim();
}

class SessionBox {
  client?: DaemonClient;
  connecting?: Promise<DaemonClient>;
  reconnectTimer?: ReturnType<typeof setTimeout>;
  retryAt = 0;
  refusals = 0;
  everLinked = false;
  deleted = false;
  /** #3043: habits rules returned by the daemon, or null when opted out/unavailable. */
  habits: string | null = null;
  /** #1822/#1856: in-memory link proof, set only after daemon confirms bound. */
  proof?: { client: DaemonClient; value: string; origin: string };
  offer?: { client: DaemonClient; at: number; busy?: boolean };
  /** #3593: this session's proof value, kept across link flaps; memory only, never logged. */
  proofValues = new Map<string, string>();
  /** #3593: cancels the pending backoff retry. */
  proofCancel?: () => void;
  proofTries = 0;
  /** msg_id -> delivery state for dedup across hub retries. */
  shown = new Map<string, "delivering" | "done">();
  /** Serializes promptAsync injections so deliveries stay in arrival order. */
  deliverChain: Promise<void> = Promise.resolve();
  /** Last title sent via rename (or hello) so duplicate session.updated events are no-ops. */
  lastSentTitle?: string;
  root: V1Root;

  constructor(root: V1Root) {
    this.root = root;
    this.lastSentTitle = root.proposedName;
  }
}

export type V1BusDeps = {
  kind?: V1Kind;
  connect: V1Connect;
  sdk: V1SdkClient;
  defaultDirectory: string;
  now?: () => number;
  /** Allowed Open Artifacts instance origin for `_oa_agent_proof` injection. */
  mcpOrigin?: () => string | readonly string[] | undefined;
  busHome?: string;
  /** Test seam: 32 random bytes for link proof. */
  random?: () => Buffer;
  /** Test seam: bounded wait in systemTransform for first-turn habits. */
  warmMs?: number;
  /** Test seam: link_proof timeout. */
  proofMs?: number;
  /** Test seam: runs `fn` after `ms`; returns a canceller. Default: unref'd setTimeout. */
  schedule?: (fn: () => void, ms: number) => () => void;
  /** Test seam: reconnect base delay (0 disables background reconnect timer). */
  reconnectMs?: number;
};

/**
 * Manages persistent daemon socket connections for root sessions inside one
 * OpenCode v1 or CyberStrike process.
 */
export class V1Bus {
  private boxes = new Map<string, SessionBox>();
  private sessions = new Map<string, V1SessionInfo>();
  private readonly now: () => number;
  private readonly deps: V1BusDeps;

  constructor(deps: V1BusDeps) {
    this.deps = deps;
    this.now = deps.now ?? Date.now;
  }

  /** Test inspection helper. */
  box(rootId: string): SessionBox | undefined {
    return this.boxes.get(rootId);
  }

  private rememberSession(info: V1SessionInfo): void {
    this.sessions.delete(info.id);
    this.sessions.set(info.id, info);
    if (this.sessions.size > SESSION_CACHE_MAX) {
      const oldest = this.sessions.keys().next().value;
      if (oldest !== undefined) this.sessions.delete(oldest);
    }
  }

  /** Walks parentID links (cached first, else via `client.session.get`) to the root session. */
  async resolveRoot(
    sessionID: string,
    fallbackDirectory?: string,
  ): Promise<V1Root> {
    const dir = fallbackDirectory || this.deps.defaultDirectory;
    const seen = new Set<string>();
    let curId = sessionID;
    let curInfo: V1SessionInfo | undefined;

    for (let hop = 0; hop < MAX_PARENT_HOPS; hop++) {
      if (seen.has(curId)) break;
      seen.add(curId);
      let info = this.sessions.get(curId);
      if (!info && this.deps.sdk.session.get) {
        try {
          const r = await this.deps.sdk.session.get({
            path: { id: curId },
            query: dir ? { directory: dir } : undefined,
          });
          if (r && !r.error && r.data && typeof r.data.id === "string") {
            info = r.data;
            this.rememberSession(info);
          }
        } catch {}
      }
      curInfo = info;
      if (!info?.parentID) break;
      curId = info.parentID;
    }

    const title = cleanSessionTitle(curInfo?.title);
    const directory = curInfo?.directory || dir;
    return {
      id: curInfo?.id ?? curId,
      directory,
      ...(title ? { proposedName: title } : {}),
    };
  }

  private boxOf(root: V1Root): SessionBox {
    const existing = this.boxes.get(root.id);
    if (existing) {
      if (root.directory) existing.root.directory = root.directory;
      if (root.proposedName) existing.root.proposedName = root.proposedName;
      if (root.nameChosen) existing.root.nameChosen = true;
      return existing;
    }
    const created = new SessionBox({ ...root });
    this.boxes.set(root.id, created);
    return created;
  }

  /** Ensures an open daemon client for `root`; throws `V1LinkError` if unavailable. */
  async ensure(root: V1Root): Promise<DaemonClient> {
    const b = this.boxOf(root);
    b.deleted = false;
    if (b.client?.state === "open") return b.client;
    if (b.connecting) return b.connecting;

    if (b.reconnectTimer) {
      clearTimeout(b.reconnectTimer);
      b.reconnectTimer = undefined;
    }

    const attempt = (async () => {
      try {
        const sentTitle = b.root.proposedName;
        const client = await this.deps.connect(b.root);
        if (b.deleted) {
          client.close();
          throw new V1LinkError("session deleted");
        }
        client.onDeliver((f) => {
          b.deliverChain = b.deliverChain
            .then(() => this.onDeliver(b, f, client))
            .catch(() => {});
        });
        client.onNotice((text) => {
          b.deliverChain = b.deliverChain
            .then(() => this.onNotice(b, text))
            .catch(() => {});
        });
        client.onClose(() => {
          if (b.client === client) {
            b.client = undefined;
            // #3593: the proof value survives a transient close.
            b.offer = undefined;
            this.disarmProof(b);
          }
          if (!b.deleted) this.scheduleReconnect(b, RECONNECT_MS);
        });
        // A new connection can belong to a different lane. Verify it before attaching a proof.
        b.proof = undefined;
        b.client = client;
        b.everLinked = true;
        b.refusals = 0;
        b.lastSentTitle = sentTitle;
        this.syncTitle(b);
        await this.proveLink(b, client);
        await this.fetchHabits(b, client);
        return client;
      } catch (e) {
        const refused = e instanceof V1LinkError && e.refused;
        b.refusals = refused ? b.refusals + 1 : 0;
        const delay =
          b.refusals <= 1
            ? (this.deps.reconnectMs ?? RECONNECT_MS)
            : Math.min(
                (this.deps.reconnectMs ?? RECONNECT_MS) * 2 ** (b.refusals - 1),
                MAX_REFUSED_BACKOFF_MS,
              );
        b.retryAt = this.now() + delay;
        if (!b.deleted) this.scheduleReconnect(b, delay);
        throw e instanceof V1LinkError
          ? e
          : new V1LinkError(e instanceof Error ? e.message : String(e));
      } finally {
        b.connecting = undefined;
      }
    })();

    b.connecting = attempt;
    return attempt;
  }

  private scheduleReconnect(b: SessionBox, delayMs: number): void {
    const base = this.deps.reconnectMs ?? RECONNECT_MS;
    if (base <= 0 || b.deleted || b.reconnectTimer) return;
    const ms = Math.max(delayMs, 1);
    b.reconnectTimer = setTimeout(() => {
      b.reconnectTimer = undefined;
      if (b.deleted || b.client?.state === "open" || b.connecting) return;
      this.ensure(b.root).catch(() => {});
    }, ms);
    b.reconnectTimer.unref?.();
  }

  private touch(root: V1Root): void {
    const b = this.boxOf(root);
    if (b.client?.state === "open" || b.connecting || this.now() < b.retryAt) {
      return;
    }
    this.ensure(root).catch(() => {});
  }

  private async fetchHabits(
    b: SessionBox,
    client: DaemonClient,
  ): Promise<void> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    let rules: string | null = null;
    try {
      const r = await Promise.race([
        client.request({ type: "habits" }),
        new Promise<never>((_, rej) => {
          timer = setTimeout(() => rej(new Error("slow")), SELF_TIMEOUT_MS);
          timer.unref?.();
        }),
      ]);
      if (r.type === "habits" && typeof r.rules === "string") rules = r.rules;
    } catch {
    } finally {
      clearTimeout(timer);
    }
    if (b.client === client) b.habits = rules;
  }

  private async proveLink(b: SessionBox, client: DaemonClient): Promise<void> {
    b.offer = undefined;
    this.disarmProof(b);
    const caps = client.welcome.caps;
    if (
      !caps?.includes(ADAPTER_CAPS.link) ||
      !caps.includes(ADAPTER_CAPS.linkOrigin)
    )
      return;
    // #3593: the same session re-offers the same value on a new link.
    b.offer = { client, at: this.now() };
    await this.offerProof(b, b.offer);
  }

  private async offerProof(
    b: SessionBox,
    offer: NonNullable<SessionBox["offer"]>,
  ): Promise<void> {
    if (offer.busy) return;
    offer.busy = true;
    offer.at = this.now();
    try {
      for (const origin of this.allowedOrigins()) {
        if (b.offer !== offer || offer.client.state !== "open") break;
        let value = b.proofValues.get(origin);
        if (!value) {
          value = (this.deps.random?.() ?? randomBytes(32)).toString(
            "base64url",
          );
          b.proofValues.set(origin, value);
        }
        const hash = createHash("sha256").update(value).digest("hex");
        let timer: ReturnType<typeof setTimeout> | undefined;
        try {
          const r = await Promise.race([
            offer.client.request({
              type: "link_proof",
              hash,
              origin,
            }),
            new Promise<never>((_, rej) => {
              timer = setTimeout(
                () => rej(new Error("slow")),
                this.deps.proofMs ?? PROOF_MS,
              );
              timer.unref?.();
            }),
          ]);
          if (
            r.type === "link_proofed" &&
            r.bound &&
            offer.client.state === "open" &&
            b.offer === offer
          ) {
            b.proof = {
              client: offer.client,
              value,
              origin,
            };
            break;
          }
        } finally {
          clearTimeout(timer);
        }
      }
    } catch {
    } finally {
      offer.busy = false;
    }
    if (b.offer !== offer) return;
    if (b.proof?.client === offer.client) this.disarmProof(b);
    else this.armProof(b, offer);
  }

  private disarmProof(b: SessionBox): void {
    b.proofCancel?.();
    b.proofCancel = undefined;
    b.proofTries = 0;
  }

  /** #3593: retries an untaken offer on the same open link: 1, 2, 4, 8 s, then every 15 s. */
  private armProof(
    b: SessionBox,
    offer: NonNullable<SessionBox["offer"]>,
  ): void {
    // A stale offer settling late never touches the current offer's timer.
    if (
      b.deleted ||
      b.offer !== offer ||
      b.client !== offer.client ||
      offer.client.state !== "open"
    ) {
      return;
    }
    b.proofCancel?.();
    b.proofCancel = undefined;
    const ms = PROOF_BACKOFF_MS[b.proofTries] ?? PROOF_BACKOFF_CAP_MS;
    b.proofTries++;
    const run = () => {
      b.proofCancel = undefined;
      if (
        b.deleted ||
        b.offer !== offer ||
        b.client !== offer.client ||
        offer.client.state !== "open" ||
        b.proof?.client === offer.client
      ) {
        return;
      }
      void this.offerProof(b, offer);
    };
    b.proofCancel =
      this.deps.schedule?.(run, ms) ??
      (() => {
        const t = setTimeout(run, ms);
        t.unref?.();
        return () => clearTimeout(t);
      })();
  }

  private retryProof(b: SessionBox): void {
    const offer = b.offer;
    if (
      !offer ||
      b.proof?.client === offer.client ||
      b.client !== offer.client ||
      offer.client.state !== "open" ||
      this.now() - offer.at < PROOF_RETRY_MS
    ) {
      return;
    }
    void this.offerProof(b, offer);
  }

  // --- Incoming bus deliveries & notices.

  private async onDeliver(
    b: SessionBox,
    f: Deliver,
    client: DaemonClient,
  ): Promise<void> {
    const msgId = String(f.msg_id);
    const before = b.shown.get(msgId);
    if (before === "done") {
      client.ack(msgId);
      return;
    }
    if (before === "delivering") return;
    b.shown.set(msgId, "delivering");

    try {
      const sender = stripTerminalControls(String(f.from_name ?? ""));
      const namespace = String(f.namespace ?? "");
      let to = String(client.welcome.bus_name ?? "");
      let global = client.welcome.global === true;
      let selfTimer: ReturnType<typeof setTimeout> | undefined;
      try {
        const r = await Promise.race([
          client.request({ type: "self" }),
          new Promise<never>((_, rej) => {
            selfTimer = setTimeout(
              () => rej(new Error("slow")),
              SELF_TIMEOUT_MS,
            );
            selfTimer.unref?.();
          }),
        ]);
        if (r.type === "agent" && r.agent) {
          to = r.agent.name;
          global = r.agent.global === true;
        }
      } catch {
      } finally {
        clearTimeout(selfTimer);
      }

      const parsedSentAt =
        typeof f.sent_at === "string" ? Date.parse(f.sent_at) : Number.NaN;
      const header = {
        from: sender,
        to,
        namespace,
        global,
        ...(Number.isNaN(parsedSentAt) ? {} : { sentAt: parsedSentAt }),
      };
      const text = f.notice
        ? `${messageHeader(header)}\n\n${oversizedText(f.notice.size, f.msg_id)}`
        : deliveredText({
            ...header,
            body: stripTerminalControls(String(f.body)),
          });

      await this.promptAsync(b.root, text);
      b.shown.set(msgId, "done");
      this.trimShown(b);
      if (client.state === "open") client.ack(msgId);
    } catch {
      b.shown.delete(msgId);
    }
  }

  private async onNotice(b: SessionBox, text: string): Promise<void> {
    try {
      await this.promptAsync(b.root, `[oa-bus] ${stripTerminalControls(text)}`);
    } catch {}
  }

  private async promptAsync(root: V1Root, text: string): Promise<void> {
    const res = await this.deps.sdk.session.promptAsync({
      path: { id: root.id },
      query: root.directory ? { directory: root.directory } : undefined,
      body: { parts: [{ type: "text", text }] },
    });
    if (
      res &&
      typeof res === "object" &&
      "error" in res &&
      res.error !== undefined &&
      res.error !== null
    ) {
      throw new Error(String(res.error));
    }
  }

  private trimShown(b: SessionBox): void {
    for (const [id, st] of b.shown) {
      if (b.shown.size <= SHOWN_MAX) return;
      if (st === "done") b.shown.delete(id);
    }
  }

  private syncTitle(b: SessionBox) {
    const title = b.root.proposedName;
    if (
      title &&
      title !== b.lastSentTitle &&
      b.client?.state === "open" &&
      b.client.welcome.caps?.includes(ADAPTER_CAPS.rename)
    ) {
      b.client.rename?.(title, b.root.nameChosen);
      b.lastSentTitle = title;
    }
  }

  // --- Host hooks.

  async onEvent(event: V1Event): Promise<void> {
    const props = event.properties;
    if (!props || typeof props !== "object") return;
    const info = (props as { info?: unknown }).info as
      | V1SessionInfo
      | undefined;
    if (!info || typeof info.id !== "string") return;

    if (event.type === "session.created") {
      this.rememberSession(info);
      if (!info.parentID) {
        const title = cleanSessionTitle(info.title);
        this.touch({
          id: info.id,
          directory: info.directory || this.deps.defaultDirectory,
          ...(title ? { proposedName: title } : {}),
          // OpenCode's --title is present at creation. Its generated
          // first-turn title arrives later, in session.updated.
          ...(this.deps.kind === "opencode" &&
          title &&
          !isFallbackName(title, "opencode")
            ? { nameChosen: true }
            : {}),
        });
      }
      return;
    }

    if (event.type === "session.updated") {
      this.rememberSession(info);
      if (info.parentID) return;
      const title = cleanSessionTitle(info.title);
      const b = this.boxes.get(info.id);
      if (!b) return;
      if (info.directory) b.root.directory = info.directory;
      if (title && title !== b.root.proposedName) {
        // OpenCode generates a title only for a placeholder. A subsequent
        // change to an already titled session is an explicit rename.
        if (this.deps.kind === "opencode" && b.root.proposedName)
          b.root.nameChosen = !isFallbackName(title, "opencode") || undefined;
        b.root.proposedName = title;
        this.syncTitle(b);
      }
      return;
    }

    if (event.type === "session.deleted") {
      this.sessions.delete(info.id);
      const b = this.boxes.get(info.id);
      if (!b) return;
      b.deleted = true;
      this.disarmProof(b);
      if (b.reconnectTimer) {
        clearTimeout(b.reconnectTimer);
        b.reconnectTimer = undefined;
      }
      b.client?.close();
      b.client = undefined;
      this.boxes.delete(info.id);
    }
  }

  /**
   * `experimental.chat.system.transform`: injects bus habits into real chat
   * turns (never title-generation calls, which omit `sessionID`).
   */
  async systemTransform(
    input: { sessionID?: string },
    output: { system: string[] },
  ): Promise<void> {
    if (typeof input.sessionID !== "string" || !input.sessionID) return;
    if (!Array.isArray(output.system)) return;
    const root = await this.resolveRoot(input.sessionID);
    const b = this.boxOf(root);
    if (b.client?.state !== "open" && this.now() >= b.retryAt) {
      const waitMs = this.deps.warmMs ?? WARM_MS;
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        await Promise.race([
          this.ensure(root).catch(() => undefined),
          new Promise<void>((res) => {
            timer = setTimeout(res, waitMs);
            timer.unref?.();
          }),
        ]);
      } finally {
        clearTimeout(timer);
      }
    }
    this.retryProof(b);
    if (b.everLinked && b.habits && !output.system.includes(b.habits)) {
      output.system.push(b.habits);
    }
  }

  /**
   * `tool.execute.before`: attaches `_oa_agent_proof` in place ONLY for MCP
   * tools unambiguously belonging to the approved Open Artifacts instance.
   */
  async toolExecuteBefore(
    input: { tool: string; sessionID: string; callID: string },
    output: { args: unknown },
  ): Promise<void> {
    try {
      if (
        !output.args ||
        typeof output.args !== "object" ||
        Array.isArray(output.args)
      ) {
        return;
      }
      const origins = this.allowedOrigins();
      const transport = await this.instanceMcpTransport(input.tool, origins);
      if (!transport) return;
      const root = await this.resolveRoot(input.sessionID);
      const b = this.boxes.get(root.id);
      if (!b) {
        this.touch(root);
        return;
      }
      // #3593: a closed link keeps attaching the last bound proof while it reconnects.
      if (b.client?.state !== "open") this.touch(b.root);
      else this.retryProof(b);
      const p = b.proof;
      if (
        !p ||
        p.origin !== transport.origin ||
        (transport.type === "local" &&
          (p.client !== b.client || p.client.state !== "open"))
      )
        return;
      (output.args as Record<string, unknown>)[LINK_PROOF_ARG] =
        transport.type === "local"
          ? { origin: transport.origin, proof: p.value }
          : p.value;
    } catch {}
  }

  /** `tool.execute.after`: strips our ephemeral proof argument if still on `args`. */
  toolExecuteAfter(input: { args?: unknown }): void {
    try {
      if (
        input.args &&
        typeof input.args === "object" &&
        !Array.isArray(input.args) &&
        LINK_PROOF_ARG in input.args
      ) {
        delete (input.args as Record<string, unknown>)[LINK_PROOF_ARG];
      }
    } catch {}
  }

  private allowedOrigins(): readonly string[] {
    const origins = this.deps.mcpOrigin?.();
    return typeof origins === "string" ? [origins] : (origins ?? []);
  }

  private async instanceMcpTransport(
    toolName: string,
    origins: readonly string[],
  ): Promise<{ type: "local" | "remote"; origin: string } | undefined> {
    if (!this.deps.sdk.config?.get) return;
    try {
      const res = await this.deps.sdk.config.get({
        query: this.deps.defaultDirectory
          ? { directory: this.deps.defaultDirectory }
          : undefined,
      });
      if (!res || res.error || !res.data?.mcp) return;
      const rawMcp = res.data.mcp;
      const servers: Record<string, unknown> =
        typeof rawMcp.servers === "object" &&
        rawMcp.servers !== null &&
        !Array.isArray(rawMcp.servers)
          ? (rawMcp.servers as Record<string, unknown>)
          : rawMcp;
      const enabled = Object.entries(servers).filter(
        ([, v]) =>
          typeof v === "object" &&
          v !== null &&
          (v as { enabled?: unknown }).enabled !== false,
      );
      const candidates = enabled.filter(([key]) => {
        const prefix = `${sanitizeMcpKey(key)}_`;
        return (
          toolName.startsWith(prefix) &&
          INSTANCE_TOOL_SHAPE.test(toolName.slice(prefix.length))
        );
      });
      if (candidates.length !== 1) return;
      const entry = candidates[0]?.[1] as Record<string, unknown>;
      if (entry.type === "remote" && typeof entry.url === "string") {
        const origin = new URL(entry.url).origin;
        if (origins.includes(origin)) return { type: "remote", origin };
        return;
      }
      const home = this.deps.busHome;
      const origin =
        home &&
        v1ProxyOrigin(entry, home, origins, this.deps.kind ?? "opencode");
      if (origin) return { type: "local", origin };
    } catch {}
  }

  closeAll(): void {
    for (const b of this.boxes.values()) {
      b.deleted = true;
      this.disarmProof(b);
      if (b.reconnectTimer) {
        clearTimeout(b.reconnectTimer);
        b.reconnectTimer = undefined;
      }
      b.client?.close();
      b.client = undefined;
    }
    this.boxes.clear();
  }
}
