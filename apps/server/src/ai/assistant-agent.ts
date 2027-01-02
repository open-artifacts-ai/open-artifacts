import {
  isStaticOAuthConnectorPreset,
  type StaticOAuthConnectorPreset,
} from "@oa/auth-core";
import type { AgentStatus } from "@oa/bus-protocol";
import {
  type ConnectorCreateInput,
  type ConnectorOAuthStart,
  type ConnectorPatch,
  type ConnectorPrompt,
  type ConnectorReview,
  type ConnectorSummary,
  type ConnectorTestInput,
  type ConnectorTrace,
  type ConnectorWriteApprovalMeta,
  HOSTED_AI_AGENT_KEY,
  newId,
  type PdfExportResult,
} from "@oa/shared";
import { Agent } from "agents";
import { connectorOAuthConfig } from "../auth/config.js";
import { type Env, objectName } from "../env.js";
import { ApiError, appOrigin } from "../http/errors.js";
import { logWarn } from "../log.js";
import { busOn } from "../services/bus.js";
import {
  dropSend,
  recordSend,
  runIsCurrent,
  settleSend,
  takeReply,
} from "../services/library-thread.js";
import type { SliceArgs } from "../services/text-window.js";
import { TurnCancelledError, TurnTimeoutError } from "./abort.js";
import {
  BUS_ACK,
  BUS_ROUTE_TTL,
  BUS_TEXT_LIMIT,
  type BusAdmission,
  type BusPeerMessage,
  type BusReceipt,
  type BusRoster,
  BusSend,
  busCaller,
  MAX_BUS_HOPS,
  MAX_BUS_ROUTES,
  MAX_PEER_TURNS,
  MAX_TOTAL_PEER_TURNS,
} from "./bus.js";
import {
  ByokTransportError,
  byokErrorCanFallback,
  unwrapByokError,
} from "./byok-endpoint.js";
import {
  BrokerRefreshRevokedError,
  BrokerRefreshTransientError,
} from "./connector-broker.js";
import {
  callbackFailure,
  knownCallbackError,
  startFailure,
} from "./connector-errors.js";
import {
  catalog,
  catalogFor,
  remoteText,
  untrusted,
} from "./connector-tools.js";
import { runBusPeerTurn, trackHostedAiTask } from "./dispatch.js";
import {
  libraryThreadOn,
  libraryTurnWatchdogDelayMs,
  runLibraryTurn,
  settleOrphanedLibraryTurn,
  settleTimedOutLibraryTurn,
} from "./library-thread.js";
import type { HostedAiStatusUpdate } from "./loop.js";
import { generateStep } from "./provider.js";
import {
  type ApprovedElicitation,
  buildElicitationInputResponses,
  canonicalJson,
  type ElicitationChallenge,
  type ElicitationResume,
  type Invocation,
  type OAuthTokens,
  type Remote,
  RemoteClient,
  type RemoteTool,
  sha256Hex,
} from "./remote.js";
import {
  INLINE_CHARS,
  notSaved,
  SCRATCH_TTL_MS,
  type ScratchOwner,
  type ScratchRead,
  ScratchTable,
  type SpillReply,
  scratchReply,
  spill,
} from "./scratch.js";
import { connectorUrl, guardedFetch } from "./ssrf.js";
import { connectorInventory, connectorSource } from "./tool-catalog.js";
import { type LocalEntry, localEntry } from "./tool-routing.js";
import { searchTools } from "./tool-search.js";
import type { StepOutcome, WorkersAiChatInput } from "./workers-ai.js";

export type ConnectorAction =
  | { op: "list" }
  | { op: "test"; input: ConnectorTestInput }
  | { op: "create"; input: ConnectorCreateInput }
  | {
      op: "start";
      input: ConnectorOAuthStart;
      /** Presets the sign-in relay can't serve right now, with the reason (the route asks it). */
      unavailable?: Record<string, string>;
    }
  | {
      op: "callback";
      state: string;
      code?: string;
      iss?: string;
      error?: string;
    }
  | { op: "prepare_broker_callback"; state: string }
  | {
      op: "finish_broker_callback";
      connectorId: string;
      flowId: string;
      tokens?: OAuthTokens;
      returnTo?: string;
      error?: string;
    }
  | { op: "broker_refresh_token"; id: string }
  | { op: "save_broker_tokens"; id: string; tokens: OAuthTokens }
  | { op: "mark_needs_reconnect"; id: string }
  | { op: "patch"; id: string; input: ConnectorPatch }
  | { op: "attach"; id: string; key: string; enabled: boolean }
  | { op: "refresh"; id: string; allowBrokerRefresh?: boolean }
  | { op: "delete"; id: string };

type Stored = Remote &
  Omit<ConnectorSummary, "tools" | "readToolCount" | "writeToolCount"> & {
    tools: RemoteTool[];
    overrides: Record<string, boolean>;
    revision: string;
    oauthState?: string;
    oauthReturnTo?: string;
    oauthPendingRedeem?: string;
  };
type Thread = { artifactId: string; threadId: string };
export type LibraryApprovalTarget = { userId: string; messageId: string };
type BusOrigin = Thread & { chainId: string; peer: string; at: number };
type BusStart = { sender: string; at: number };
const BUS_ORIGINS = "bus:origins";
const BUS_STARTS = "bus:starts";
const LIBRARY_SEND_LEDGER = "bus:library_sends";
const MAX_LIBRARY_SEND_LEDGER = 200;
const SELF_NAME_KEY = "assistant:name";
const LIBRARY_RUN_PREFIX = "library:run:";
const LIBRARY_WATCHDOG_PREFIX = "library:watchdog:";
const LIBRARY_APPROVAL_TTL_MS = 5 * 60_000;
const APPROVAL_1H_TTL_MS = 3_600_000;
const grantKey = (connectorId: string, access: "read" | "write") =>
  `grant:${access}:${connectorId}`;

type ConnectorGrant = {
  scope: "1h" | "always";
  grantedAt: number;
  expiresAt: number | null;
};

export type LibrarySendLedgerRecord = {
  chainId: string;
  entryId?: string;
  messageSeq: number;
  name: string;
  namespace: string;
  state: "pending" | "delivered" | "queued" | "failed" | "uncertain";
  error?: string;
  at: number;
};

function describeBusFailure(name: string, code: string | undefined): string {
  if (code === "mailbox_full") return `@${name}'s inbox is full right now.`;
  if (code === "rate_limited") return "Too many agent messages right now.";
  if (code === "target_changed") {
    return `@${name} changed while sending. Check your agents and try again.`;
  }
  return `@${name} couldn't be reached right now.`;
}

type PendingElicitation = Omit<ElicitationChallenge, "options"> & {
  argsHash: string;
};

type Pending = (
  | Thread
  | {
      artifactId?: undefined;
      threadId?: undefined;
      libraryThread: LibraryApprovalTarget;
    }
) & {
  call: Invocation;
  revision: string;
  expires: number;
  /** True when the turn had already read untrusted external data before requesting this write. */
  afterRead?: boolean;
  // A proposal is spent as soon as it leaves "proposal", even on transport
  // failure. Original arguments and status stay in the personal object.
  once?: { host: string; state: ConnectorReview["state"]; started?: number };
  /** Atomic CAS state for Library inline approvals (#6139). */
  libraryState?: { state: ConnectorReview["state"]; started?: number };
  /** Server-driven MCP form elicitation challenge bound to this exact invocation (#6066). */
  elicitation?: PendingElicitation;
};

function safePreview(args: Record<string, unknown>) {
  // Never offer a clipped preview, or render credential-bearing inputs. Only
  // protocol JSON crosses this boundary. JSON strings are displayed as text.
  try {
    const json = JSON.stringify(args, null, 2);
    if (
      new TextEncoder().encode(json).length > 8192 ||
      /[\u202a-\u202e\u2066-\u2069]/u.test(json) ||
      /"(?:[a-z0-9_-]*[_-])?(?:authorization|password|token|key|secret|apiKey|accessToken|refreshToken|cookie|credential|privateKey)"\s*:|bearer\s+|[?&](?:token|signature|x-amz-signature|access_token|key|sig)=/i.test(
        json,
      )
    )
      return;
    return json;
  } catch {
    return;
  }
}

export type Decision = (
  | Thread
  | {
      artifactId?: undefined;
      threadId?: undefined;
      libraryThread: LibraryApprovalTarget;
    }
) & {
  connectorId: string;
  approvalId: string;
  optionId: string;
  yes: boolean;
  /** True when the Worker already attempted and failed a broker token refresh. */
  brokerRefreshFailed?: boolean;
};
export type DecideOutcome = {
  notice: string;
  state?: ConnectorReview["state"];
  content?: string;
  trace?: ConnectorTrace[number];
  grantedScope?: "once" | "1h" | "always";
  grantExpiresAt?: number;
  approval?: Approval;
  brokerRefresh?: {
    connectorId: string;
    presetId: StaticOAuthConnectorPreset;
  };
};
// RPC requires concrete cloneable types. Preserve every argument as JSON.
export type Approval = Omit<ConnectorWriteApprovalMeta, "argsSummary"> & {
  argsSummary: Record<string, string>;
};
export type ToolReply = {
  content?: string;
  error?: string;
  approval?: Approval;
  trace?: ConnectorTrace[number];
  prompt?: ConnectorPrompt;
  /** Signals the Worker caller to refresh a brokered token and retry once (#5846). */
  brokerRefresh?: {
    connectorId: string;
    presetId: StaticOAuthConnectorPreset;
  };
};
export const MAX_CONNECTORS = 25;

function argsSummary(args: Record<string, unknown>) {
  const clip = (value: string, limit: number) =>
    value.length <= limit ? value : `${value.slice(0, limit - 1)}…`;
  const entries: [string, string][] = [];
  let remaining = 4096 - 64; // allow for the omission marker
  for (const [k, v] of Object.entries(args)) {
    const key = clip(k, 64);
    const value = clip(
      typeof v === "string" ? v : (JSON.stringify(v ?? null) ?? "null"),
      512,
    );
    remaining -= new TextEncoder().encode(JSON.stringify([key, value])).length;
    if (
      remaining < 0 ||
      entries.length >= 16 ||
      entries.some(([name]) => name === key)
    ) {
      entries.push(["…", "Additional arguments omitted"]);
      break;
    }
    entries.push([key, value]);
  }
  return Object.fromEntries(entries);
}

function uiReturnTo(path: string | undefined, origin: string) {
  if (!path) return;
  const url = URL.parse(path, origin);
  if (
    !url ||
    url.origin !== origin ||
    url.username ||
    url.password ||
    /^\/+(api|auth)(?:\/|$)/i.test(url.pathname) ||
    url.pathname.split("/").filter(Boolean)[0]?.includes("%")
  )
    return;
  return url.href;
}

const now = () => new Date().toISOString();
const invalid = () =>
  new ApiError("validation_error", "Check the connector settings.");
const missing = () => new ApiError("not_found", "Connector not found.");
const key = (id: string) => `connector:${id}`;
const attached = (c: Stored) =>
  c.attachedAssistants.includes(HOSTED_AI_AGENT_KEY);
const enabled = (c: Stored, t: RemoteTool) => c.overrides[t.name] !== false;
function summary(c: Stored): ConnectorSummary {
  const {
    id,
    slug,
    presetId,
    mark,
    name,
    scope,
    authType,
    headerName,
    serverUrl,
    accountLabel,
    status,
    statusMessage,
    writePolicy,
    attachedAssistants,
    lastCheckedAt,
    createdAt,
    updatedAt,
  } = c;
  const tools = c.tools.map((t) => ({
    name: t.name,
    description: t.description,
    access: t.access,
    enabled: enabled(c, t),
  }));
  const readToolCount = tools.filter((t) => t.access === "read").length;
  return {
    id,
    slug,
    presetId,
    mark,
    name,
    scope,
    authType,
    headerName: headerName ?? null,
    serverUrl,
    accountLabel,
    status,
    statusMessage,
    writePolicy,
    attachedAssistants,
    lastCheckedAt,
    createdAt,
    updatedAt,
    tools,
    readToolCount,
    writeToolCount: tools.length - readToolCount,
  };
}
function slugOf(name: string) {
  return (
    name
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-|-$/g, "") || `custom-${newId().toLowerCase()}`
  );
}

export { assistant } from "./assistant-stub.js";

type PdfSelection = Omit<PdfExportResult, "url"> & { epoch: number };

/** The hosted namespace prefixes the logical name with the verified installation ID. */
export class AssistantAgent extends Agent<Env & Cloudflare.Env> {
  constructor(ctx: DurableObjectState, env: Env) {
    // The test harness augments Cloudflare.Env with required fixture bindings.
    super(ctx, env as Env & Cloudflare.Env);
  }
  #busy = new Set<string>();
  #inFlightBusChains = new Set<string>();
  #inFlightBusStarts = 0;
  #inFlightBusSenderStarts = new Map<string, number>();
  #libraryRuns = new Map<string, AbortController>();
  #stepControllers = new Map<string, Set<AbortController>>();
  get #kv() {
    return this.ctx.storage.kv;
  }
  get #remote() {
    return new RemoteClient(this.env, this.ctx, this.mcp);
  }
  #all() {
    return Array.from(
      this.#kv.list<Stored>({ prefix: "connector:" }),
      (entry) => entry[1],
    );
  }
  #load(id: string) {
    const c = this.#kv.get<Stored>(key(id));
    if (!c) throw missing();
    return c;
  }
  #save(c: Stored) {
    c.updatedAt = now();
    this.#kv.put(key(c.id), c);
    return summary(c);
  }
  async #exclusive<T>(id: string, fn: () => Promise<T>) {
    if (this.#busy.has(id))
      throw new ApiError("conflict", "Connector is busy. Try again.");
    this.#busy.add(id);
    try {
      return await fn();
    } finally {
      this.#busy.delete(id);
    }
  }
  async step(input: WorkersAiChatInput): Promise<StepOutcome> {
    const controller = input.runId ? new AbortController() : undefined;
    if (input.runId && controller) {
      let set = this.#stepControllers.get(input.runId);
      if (!set) {
        set = new Set();
        this.#stepControllers.set(input.runId, set);
      }
      set.add(controller);
    }
    try {
      return await generateStep(this.env, input, controller?.signal);
    } catch (error) {
      if (error instanceof TurnCancelledError) {
        return {
          ok: false,
          error: {
            kind: "timeout",
            message: "Cancelled.",
            canFallback: false,
          },
        };
      }
      if (error instanceof TurnTimeoutError) {
        return {
          ok: false,
          error: {
            kind: "timeout",
            message: error.message,
            canFallback: false,
          },
        };
      }
      const byokErr = unwrapByokError(error);
      if (byokErr) {
        // Log only provider, kind and HTTP status: never raw body, prompt or key.
        logWarn("assistant_byok_step_failed", undefined, {
          provider: input.byok?.provider ?? "unknown",
          kind: byokErr.kind,
          ...(byokErr.status !== undefined ? { status: byokErr.status } : {}),
        });
        return {
          ok: false,
          error: {
            kind: byokErr.kind,
            ...(byokErr.status !== undefined ? { status: byokErr.status } : {}),
            message: byokErr.message,
            canFallback: byokErrorCanFallback(byokErr),
          },
        };
      }
      // SDK errors can include the full prompt or remote response.
      logWarn(
        "assistant_step_failed",
        error instanceof Error ? error.name : "unknown",
      );
      const fallbackErr = new ByokTransportError(
        "provider_error",
        undefined,
        "The assistant could not complete this request.",
      );
      return {
        ok: false,
        error: {
          kind: fallbackErr.kind,
          message: fallbackErr.message,
          canFallback: false,
        },
      };
    } finally {
      if (input.runId && controller) {
        const set = this.#stepControllers.get(input.runId);
        set?.delete(controller);
        if (set?.size === 0) this.#stepControllers.delete(input.runId);
      }
    }
  }
  async report(update: HostedAiStatusUpdate) {
    const name = objectName(this.ctx, this.env);
    if (!name?.startsWith("assistant:") || !this.env.BUS_HUB) return;
    const hub = this.env.BUS_HUB;
    await hub
      .get(hub.idFromName(`bus:${name.slice("assistant:".length)}`))
      .assistantStatus(update);
  }

  #logicalName() {
    const live = objectName(this.ctx, this.env);
    if (live) {
      if (this.#kv.get<string>(SELF_NAME_KEY) !== live) {
        this.#kv.put(SELF_NAME_KEY, live);
      }
      return live;
    }
    return this.#kv.get<string>(SELF_NAME_KEY);
  }

  #isMember(userId: string) {
    return (
      !!userId &&
      this.#logicalName() === `assistant:${userId}` &&
      !this.#kv.get("connectors:erased")
    );
  }

  // #5664: large tool results of one running turn. Never part of an export,
  // and gone when the turn ends or, if it never does, at the next sweep.
  get #scratch() {
    return new ScratchTable(this.ctx.storage);
  }

  async scratchPut(
    userId: string,
    turnId: string,
    tool: string,
    text: string,
  ): Promise<SpillReply> {
    if (!this.#isMember(userId)) return { error: "unavailable" };
    // Before the row, so a result is not saved when its sweep cannot be.
    await this.schedule(SCRATCH_TTL_MS / 1000, "sweepScratch", undefined, {
      idempotent: true,
    });
    if (!this.#isMember(userId)) return { error: "unavailable" };
    return this.#scratch.put(turnId, tool, text);
  }

  async scratchRead(
    userId: string,
    turnId: string,
    input: SliceArgs & { ref: string },
  ): Promise<ScratchRead> {
    if (!this.#isMember(userId)) return notSaved();
    return scratchReply(() => this.#scratch.read(turnId, input));
  }

  async scratchClear(userId: string, turnId: string) {
    if (this.#isMember(userId)) this.#scratch.clear(turnId);
  }

  /** Alarm callback. */
  async sweepScratch() {
    // Not idempotent: that would match this very run, which is about to end.
    if (this.#scratch.sweep())
      await this.schedule(SCRATCH_TTL_MS / 1000, "sweepScratch");
  }

  /** A remote result for the model: whole when it fits, else saved. */
  async #deliver(name: string, output: unknown, scratch?: ScratchOwner) {
    if (!scratch) return untrusted(output);
    const whole = untrusted(output, Number.POSITIVE_INFINITY);
    if (whole.length <= INLINE_CHARS) return whole;
    const { userId, turnId } = scratch;
    return spill(
      (tool, text) => this.scratchPut(userId, turnId, tool, text),
      name,
      remoteText(output),
    );
  }

  // Only selection metadata. Never store an export token, signed URL or file.
  #pdfSelections() {
    const active = new Map<string, PdfSelection>();
    for (const [k, v] of this.#kv.list<PdfSelection>({ prefix: "pdf:" })) {
      if (Date.parse(v.expiresAt) > Date.now()) active.set(k, v);
      else this.#kv.delete(k);
    }
    return active;
  }

  async rememberPdf(userId: string, selection: PdfSelection) {
    if (!this.#isMember(userId)) return null;
    const { epoch, expiresAt, artifactId, version, format, landscape } =
      selection;
    if (!(Date.parse(expiresAt) > Date.now())) return null;
    const active = this.#pdfSelections();
    if (active.size >= 32) return null;
    const receipt = newId();
    this.#kv.put(`pdf:${receipt}`, {
      epoch,
      expiresAt,
      artifactId,
      version,
      format,
      landscape,
    });
    return receipt;
  }

  async lookupPdf(userId: string, receipt: string) {
    if (!this.#isMember(userId)) return null;
    return this.#pdfSelections().get(`pdf:${receipt}`) ?? null;
  }

  #memberBus(userId: string) {
    const ns = this.env.BUS_HUB;
    if (!ns || !busOn(this.env) || !this.#isMember(userId)) return null;
    return ns.get(ns.idFromName(`bus:${userId}`));
  }

  async busSelf(userId: string, artifactId?: string) {
    const hub = this.#memberBus(userId);
    if (!hub) return null;
    const self = await hub.assistantSelf(userId, artifactId);
    return self ? { ...self } : null;
  }

  async setBusStatus(
    userId: string,
    input: AgentStatus,
    epoch: number,
    artifactId?: string,
  ) {
    const hub = this.#memberBus(userId);
    return hub
      ? hub.assistantSetStatus(userId, input, epoch, artifactId)
      : false;
  }

  async listBusAgents(
    userId: string,
    artifactId?: string,
    all = false,
    includeStatus = false,
  ): Promise<BusRoster | null> {
    const hub = this.#memberBus(userId);
    if (!hub) return null;
    const res = await hub.assistantListAgents(
      userId,
      artifactId,
      all,
      includeStatus,
    );
    if (!res) return null;
    return {
      ok: true,
      agents: res.agents.map((a) => ({ ...a })),
      roles: res.roles.map((r) => ({ ...r })),
    };
  }

  #origins(at: number) {
    return (this.#kv.get<BusOrigin[]>(BUS_ORIGINS) ?? []).filter(
      (o) => at - o.at < BUS_ROUTE_TTL,
    );
  }

  async #isLibraryRunStopped(
    userId: string,
    runId: string | undefined,
  ): Promise<boolean> {
    if (!runId) return false;
    const ctrl = this.#libraryRuns.get(runId);
    if (ctrl?.signal.aborted) return true;
    return !(await runIsCurrent(this.env, userId, runId));
  }

  #readLibraryLedger(): LibrarySendLedgerRecord[] {
    return this.#kv.get<LibrarySendLedgerRecord[]>(LIBRARY_SEND_LEDGER) ?? [];
  }

  #upsertLibraryLedger(record: LibrarySendLedgerRecord) {
    const cur = this.#readLibraryLedger();
    const idx = cur.findIndex((r) => r.chainId === record.chainId);
    const next =
      idx >= 0
        ? cur.map((r, i) => (i === idx ? record : r))
        : [...cur, record].slice(-MAX_LIBRARY_SEND_LEDGER);
    this.#kv.put(LIBRARY_SEND_LEDGER, next);
  }

  async librarySendLedger(userId: string): Promise<LibrarySendLedgerRecord[]> {
    if (!this.#isMember(userId)) return [];
    return this.#readLibraryLedger();
  }

  async clearLibrarySends(
    userId: string,
    filter?: number | { entryIds?: string[]; chainIds?: string[] },
  ): Promise<boolean> {
    if (!this.#isMember(userId)) return false;
    if (filter === undefined) {
      this.#kv.delete(LIBRARY_SEND_LEDGER);
      return true;
    }
    if (typeof filter === "number") {
      const next = this.#readLibraryLedger().filter(
        (r) => r.messageSeq !== filter,
      );
      this.#kv.put(LIBRARY_SEND_LEDGER, next);
      return true;
    }
    const dropEntryIds = new Set(filter.entryIds ?? []);
    const dropChainIds = new Set(filter.chainIds ?? []);
    if (dropEntryIds.size === 0 && dropChainIds.size === 0) return true;
    const next = this.#readLibraryLedger().filter(
      (r) =>
        !(r.entryId && dropEntryIds.has(r.entryId)) &&
        !dropChainIds.has(r.chainId),
    );
    this.#kv.put(LIBRARY_SEND_LEDGER, next);
    return true;
  }

  async sendBusMessage(
    userId: string,
    input: BusSend,
    thread?: Thread,
    /** #5948, #6029, #6043: the Library entry/message, optional active runId, and expected holder ID. */
    library?: {
      entryId?: string;
      messageSeq: number;
      runId?: string;
      expectedAgentId?: string;
    },
  ): Promise<BusReceipt | null> {
    const hub = this.#memberBus(userId);
    if (!hub || !BusSend.safeParse(input).success) return null;
    if (await this.#isLibraryRunStopped(userId, library?.runId)) return null;
    // Install correlation before delivery. A fast peer can answer before
    // this RPC returns. Only the hub can supply the matching receipt ID.
    const chainId = newId();
    const origin = thread ?? (library ? { library: true as const } : null);
    if (origin) {
      const at = Date.now();
      this.#kv.put(BUS_ORIGINS, [
        ...this.#origins(at).slice(1 - MAX_BUS_ROUTES),
        { ...origin, chainId, peer: input.to, at },
      ]);
    }
    const clearOrigin = async () => {
      if (library) await dropSend(this.env, userId, chainId);
      if (origin)
        this.#kv.put(
          BUS_ORIGINS,
          this.#origins(Date.now()).filter((o) => o.chainId !== chainId),
        );
    };
    // The row a reply is filed under exists before the agent can answer.
    // Start in "pending" (in-flight) rather than "queued" so a live send never
    // flashes an away banner before the hub settles its receipt state (#6024).
    const nowAt = Date.now();
    if (library) {
      this.#upsertLibraryLedger({
        chainId,
        ...(library.entryId ? { entryId: library.entryId } : {}),
        messageSeq: library.messageSeq,
        name: input.to,
        namespace: input.to_namespace ?? "",
        state: "pending",
        at: nowAt,
      });
      await recordSend(this.env, userId, {
        chainId,
        messageSeq: library.messageSeq,
        agent: input.to,
        state: "pending",
      });
    }
    // Recheck after recordSend so a Stop/timeout arriving during D1 write never dispatches to the hub.
    if (await this.#isLibraryRunStopped(userId, library?.runId)) {
      await clearOrigin();
      if (library) {
        this.#kv.put(
          LIBRARY_SEND_LEDGER,
          this.#readLibraryLedger().filter((r) => r.chainId !== chainId),
        );
      }
      return null;
    }
    let hubAccepted = false;
    try {
      const result = await hub.assistantSendMessage(
        userId,
        input,
        chainId,
        thread?.artifactId,
        thread?.threadId,
        library?.expectedAgentId,
        !thread && library ? "library" : undefined,
      );
      if (!result.ok) {
        await clearOrigin();
        if (library) {
          this.#upsertLibraryLedger({
            chainId,
            ...(library.entryId ? { entryId: library.entryId } : {}),
            messageSeq: library.messageSeq,
            name: input.to,
            namespace: input.to_namespace ?? "",
            state: "failed",
            error: describeBusFailure(input.to, result.error),
            at: nowAt,
          });
        }
        return { ...result, chainId };
      }
      hubAccepted = true;
      const { replaced, ...receipt } = result;
      if (library) {
        this.#upsertLibraryLedger({
          chainId,
          ...(library.entryId ? { entryId: library.entryId } : {}),
          messageSeq: library.messageSeq,
          name: receipt.to,
          namespace: receipt.namespace,
          state:
            receipt.state === "delivered"
              ? "delivered"
              : receipt.state === "queued"
                ? "queued"
                : "pending",
          at: nowAt,
        });
      }
      try {
        if (replaced?.length) {
          const ids = new Set(replaced);
          this.#kv.put(
            BUS_ORIGINS,
            this.#origins(Date.now()).filter((o) => !ids.has(o.chainId)),
          );
        }
        if (library)
          await settleSend(this.env, userId, chainId, {
            agent: receipt.to,
            state: receipt.state,
          });
      } catch (err) {
        // Hub already accepted delivery: NEVER clearOrigin or drop the send row,
        // so reply correlation and live hub reconciliation remain intact.
        logWarn(
          "assistant_bus_send_post_accept_error",
          err instanceof Error ? err.name : "unknown",
        );
        return { ...receipt, settled: false as const, chainId };
      }
      return { ...receipt, chainId };
    } catch (error) {
      if (!hubAccepted) {
        // Preserve #5362 contract for non-library sends: remove only the failed
        // send's origin and rethrow.
        if (!library) {
          await clearOrigin();
          throw error;
        }
        // Library send: transport/RPC error before receiving a response may
        // have been accepted by the hub, so preserve BUS_ORIGINS and the pending
        // send row and report an uncertain outcome rather than pretending unsent.
        this.#upsertLibraryLedger({
          chainId,
          ...(library.entryId ? { entryId: library.entryId } : {}),
          messageSeq: library.messageSeq,
          name: input.to,
          namespace: input.to_namespace ?? "",
          state: "uncertain",
          error: `Couldn't confirm delivery to @${input.to}.`,
          at: nowAt,
        });
        logWarn(
          "assistant_bus_send_rpc_uncertain",
          error instanceof Error ? error.name : "unknown",
        );
        return {
          ok: false as const,
          error: "uncertain" as const,
          uncertain: true as const,
          chainId,
        };
      }
      throw error;
    }
  }

  #abortStepControllers(runId: string, reason: Error): boolean {
    const set = this.#stepControllers.get(runId);
    if (!set) return false;
    let aborted = false;
    for (const ctrl of set) {
      if (!ctrl.signal.aborted) {
        ctrl.abort(reason);
        aborted = true;
      }
    }
    return aborted;
  }

  async #cancelLibraryWatchdog(runId: string): Promise<void> {
    const key = `${LIBRARY_WATCHDOG_PREFIX}${runId}`;
    const scheduleId = this.#kv.get<string>(key);
    if (!scheduleId) return;
    this.#kv.delete(key);
    await this.cancelSchedule(scheduleId).catch(() => {});
  }

  /** #5948, #6029: runs a Library turn in an alarm with a paired watchdog alarm. */
  async startLibraryTurn(userId: string, runId: string): Promise<boolean> {
    if (!this.#isMember(userId)) return false;
    const watchdogDelaySec = Math.max(
      1,
      Math.ceil(libraryTurnWatchdogDelayMs() / 1000),
    );
    const watchdog = await this.schedule(
      watchdogDelaySec,
      "watchdogLibraryTurn",
      { userId, runId },
    );
    this.#kv.put(`${LIBRARY_WATCHDOG_PREFIX}${runId}`, watchdog.id);
    try {
      await this.schedule(0, "runLibraryTurn", { userId, runId });
      return true;
    } catch (err) {
      await this.#cancelLibraryWatchdog(runId);
      throw err;
    }
  }

  /** Alarm callback. */
  async runLibraryTurn({ userId, runId }: { userId: string; runId: string }) {
    if (!this.#isMember(userId)) {
      await settleOrphanedLibraryTurn(this.env, userId, runId);
      await this.#cancelLibraryWatchdog(runId);
      return;
    }
    if (this.#libraryRuns.has(runId)) return;
    const markerKey = `${LIBRARY_RUN_PREFIX}${runId}`;
    const hadMarker = this.#kv.get(markerKey) !== undefined;
    const controller = new AbortController();
    this.#libraryRuns.set(runId, controller);
    if (!hadMarker) {
      this.#kv.put(markerKey, { startedAt: Date.now() });
    }
    let clearMarker = false;
    try {
      const outcome = await runLibraryTurn(this.env, userId, runId, {
        signal: controller.signal,
      });
      // Only delete the KV marker & watchdog when the run actually settled or
      // is no longer current in D1. On alarm redelivery while D1 is still
      // `working`, keep both intact so recovery stays alive (#6029).
      clearMarker = outcome !== "redelivered_active";
    } finally {
      this.#libraryRuns.delete(runId);
      if (clearMarker) {
        this.#kv.delete(markerKey);
        await this.#cancelLibraryWatchdog(runId);
      }
    }
  }

  /** #6029: watchdog alarm callback guaranteeing settlement if a turn hangs or the DO evicts. */
  async watchdogLibraryTurn({
    userId,
    runId,
  }: {
    userId: string;
    runId: string;
  }) {
    const reason = new TurnTimeoutError();
    const active = this.#libraryRuns.get(runId);
    if (active && !active.signal.aborted) {
      active.abort(reason);
    }
    this.#abortStepControllers(runId, reason);
    // Delete KV recovery marker & watchdog ONLY after D1 settlement succeeds
    // (or confirms loss of ownership). If D1 throws, keep the marker intact so
    // the next GET /thread or retry can still recover (#6029).
    await settleTimedOutLibraryTurn(this.env, userId, runId);
    this.#kv.delete(`${LIBRARY_RUN_PREFIX}${runId}`);
    this.#kv.delete(`${LIBRARY_WATCHDOG_PREFIX}${runId}`);
  }

  /** #6029: actively aborts ONLY the exact targeted Library runId on Stop/Erase. */
  async stopLibraryTurn(userId: string, runId?: string): Promise<boolean> {
    if (!this.#isMember(userId) || !runId) return false;
    const reason = new TurnCancelledError();
    let aborted = false;
    const ctrl = this.#libraryRuns.get(runId);
    if (ctrl && !ctrl.signal.aborted) {
      ctrl.abort(reason);
      aborted = true;
    }
    if (this.#abortStepControllers(runId, reason)) aborted = true;
    this.#kv.delete(`${LIBRARY_RUN_PREFIX}${runId}`);
    await this.#cancelLibraryWatchdog(runId);
    return aborted;
  }

  /** #6029: read-only check whether a run is live in this isolate or was evicted mid-turn. */
  async checkLibraryTurn(
    userId: string,
    runId: string,
  ): Promise<"running" | "crashed" | "not_started"> {
    if (!this.#isMember(userId)) return "crashed";
    if (this.#libraryRuns.has(runId)) return "running";
    return this.#kv.get(`${LIBRARY_RUN_PREFIX}${runId}`)
      ? "crashed"
      : "not_started";
  }

  /** #6029: removes recovery marker & watchdog ONLY after D1 terminal settlement succeeds. */
  async clearLibraryTurnMarker(userId: string, runId: string): Promise<void> {
    if (!this.#isMember(userId) || this.#libraryRuns.has(runId)) return;
    this.#kv.delete(`${LIBRARY_RUN_PREFIX}${runId}`);
    await this.#cancelLibraryWatchdog(runId);
  }

  #reserveBusStart(senderId: string, now: number): (() => void) | null {
    const persisted = (this.#kv.get<BusStart[]>(BUS_STARTS) ?? []).filter(
      (s) => now - s.at < 60_000,
    );
    const senderInFlight = this.#inFlightBusSenderStarts.get(senderId) ?? 0;
    if (
      persisted.length + this.#inFlightBusStarts >= MAX_TOTAL_PEER_TURNS ||
      persisted.filter((s) => s.sender === senderId).length + senderInFlight >=
        MAX_PEER_TURNS
    )
      return null;
    this.#inFlightBusStarts++;
    this.#inFlightBusSenderStarts.set(senderId, senderInFlight + 1);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.#inFlightBusStarts = Math.max(0, this.#inFlightBusStarts - 1);
      const cur = this.#inFlightBusSenderStarts.get(senderId) ?? 0;
      if (cur <= 1) this.#inFlightBusSenderStarts.delete(senderId);
      else this.#inFlightBusSenderStarts.set(senderId, cur - 1);
    };
  }

  async receiveBusMessage(
    userId: string,
    message: BusPeerMessage,
  ): Promise<BusAdmission> {
    if (
      !this.#isMember(userId) ||
      !message.text.trim() ||
      message.text.length > BUS_TEXT_LIMIT
    )
      return "unavailable";
    if (
      !Number.isInteger(message.hop) ||
      message.hop < 1 ||
      message.hop > MAX_BUS_HOPS
    )
      return "hop_limit";
    const auth = await busCaller(this.env, userId);
    if (!auth || !this.#isMember(userId)) return "unavailable";

    // Synchronous read / admission checks after auth. Consume BUS_ORIGINS and
    // BUS_STARTS only once admission commits so pre-commit refusals leave both
    // BusHub routes and AssistantAgent origins intact for retry (#6222).
    const now = Date.now();
    const origins = this.#origins(now);
    const origin =
      message.hop === MAX_BUS_HOPS
        ? origins.find((o) => o.chainId === message.chainId)
        : undefined;
    if (!origin) return "uncorrelated";
    if (BUS_ACK.test(message.text.trim())) return "accepted";

    const starts = (this.#kv.get<BusStart[]>(BUS_STARTS) ?? []).filter(
      (s) => now - s.at < 60_000,
    );
    if (
      starts.length + this.#inFlightBusStarts >= MAX_TOTAL_PEER_TURNS ||
      starts.filter((s) => s.sender === message.senderId).length +
        (this.#inFlightBusSenderStarts.get(message.senderId) ?? 0) >=
        MAX_PEER_TURNS
    )
      return "rate_limited";

    const commitOrigin = (chainId: string, releaseStart: () => void) => {
      const committedAt = Date.now();
      const latestStarts = (this.#kv.get<BusStart[]>(BUS_STARTS) ?? []).filter(
        (s) => committedAt - s.at < 60_000,
      );
      releaseStart();
      this.#kv.put(BUS_STARTS, [
        ...latestStarts,
        { sender: message.senderId, at: committedAt },
      ]);
      this.#kv.put(
        BUS_ORIGINS,
        this.#origins(committedAt).filter((o) => o.chainId !== chainId),
      );
    };

    // #5948: the Library conversation shows the agent's own words. No model
    // runs, and only the member's own unanswered send can take the reply.
    if ("library" in origin) {
      if (!(await libraryThreadOn(this.env, auth.user))) return "unavailable";
      if (!this.#isMember(userId)) return "unavailable";
      const postFlagNow = Date.now();
      const freshOrigin = this.#origins(postFlagNow).find(
        (o) => o.chainId === origin.chainId && "library" in o,
      );
      if (!freshOrigin) return "uncorrelated";
      if (this.#inFlightBusChains.has(origin.chainId)) return "uncorrelated";
      const releaseStart = this.#reserveBusStart(message.senderId, postFlagNow);
      if (!releaseStart) return "rate_limited";
      this.#inFlightBusChains.add(origin.chainId);
      try {
        const filed = await takeReply(
          this.env,
          userId,
          freshOrigin.chainId,
          message.from,
          {
            id: newId(),
            body: message.text,
            pageId: newId(),
            namespace: message.namespace,
          },
        );
        if (!filed) return "uncorrelated";
        commitOrigin(freshOrigin.chainId, releaseStart);
        const cur = this.#readLibraryLedger();
        const existing = cur.find((r) => r.chainId === freshOrigin.chainId);
        if (existing) {
          this.#upsertLibraryLedger({
            ...existing,
            state: "delivered",
            error: undefined,
          });
        }
        return "accepted";
      } finally {
        releaseStart();
        this.#inFlightBusChains.delete(origin.chainId);
      }
    }

    if (this.#inFlightBusChains.has(origin.chainId)) return "uncorrelated";
    const releaseStart = this.#reserveBusStart(message.senderId, now);
    if (!releaseStart) return "rate_limited";
    this.#inFlightBusChains.add(origin.chainId);
    // Return once credit reservation succeeds, without waiting for inference.
    return new Promise<BusAdmission>((resolve) => {
      let settled = false;
      const finish = (result: BusAdmission) => {
        if (settled) return;
        settled = true;
        releaseStart();
        this.#inFlightBusChains.delete(origin.chainId);
        resolve(result);
      };
      trackHostedAiTask(
        runBusPeerTurn(this.env, auth, message, origin, () => {
          commitOrigin(origin.chainId, releaseStart);
          finish("accepted");
        })
          .catch((err) => {
            const reason =
              err instanceof ApiError &&
              (err.code === "insufficient_credits" ||
                err.code === "hosted_ai_credits_exhausted")
                ? "insufficient_credits"
                : err instanceof ApiError && err.code === "rate_limited"
                  ? "rate_limited"
                  : "unavailable";
            logWarn("assistant_peer_turn_failed", reason);
            finish(reason);
          })
          .finally(() => finish("unavailable")),
        this.ctx,
      );
    });
  }

  #connectedTools() {
    return this.#all()
      .filter((c) => attached(c) && c.status === "connected")
      .map((c) => ({
        slug: c.slug,
        revision: c.revision,
        tools: c.tools.filter(
          (t) =>
            enabled(c, t) &&
            (t.access === "read" ||
              (c.authType !== "none" && c.writePolicy !== "read_only")),
        ),
      }));
  }

  // Search where remote definitions are held. Neither credentials nor the
  // entire catalog of every server crosses this object boundary.
  async searchCatalog(
    input: Parameters<typeof searchTools>[1],
    local: LocalEntry[],
  ) {
    const external = this.#connectedTools().flatMap((c) =>
      connectorInventory(c.slug, c.tools),
    );
    return searchTools([...local.map(localEntry), ...external], input);
  }

  async resolveConnector(name: string, source?: string) {
    const matches = this.#connectedTools().filter(
      (c) =>
        (source === undefined || connectorSource(c.slug) === source) &&
        c.tools.some((t) => t.name === name),
    );
    if (matches.length > 1) return "ambiguous" as const;
    const match = matches[0];
    return match ? { slug: match.slug, revision: match.revision } : null;
  }

  async servers() {
    return this.#all()
      .filter((c) => attached(c) && c.status === "connected")
      .map(({ slug, name, presetId, writePolicy }) => ({
        slug,
        name,
        presetId,
        writePolicy,
      }));
  }

  // The erase claim blocks new sessions. Retry while an in-flight call could
  // still persist OAuth state. Preserve the tenant routing key and SDK tables.
  async eraseConnectors() {
    if (this.#busy.size) return false;
    const reason = new TurnCancelledError();
    for (const ctrl of this.#libraryRuns.values()) {
      if (!ctrl.signal.aborted) ctrl.abort(reason);
    }
    for (const id of this.#stepControllers.keys()) {
      this.#abortStepControllers(id, reason);
    }
    this.ctx.storage.transactionSync(() => {
      for (const prefix of [
        "connector:",
        "pending:",
        "grant:",
        "bus:",
        "pdf:",
        "library:",
        "/Open Artifacts/",
      ]) {
        for (const [k] of this.#kv.list({ prefix })) this.#kv.delete(k);
      }
      this.#scratch.erase();
      this.#kv.put("connectors:erased", true);
    });
    return true;
  }

  async manage(action: ConnectorAction) {
    try {
      return { data: await this.#manage(action) };
    } catch (e) {
      const oauth =
        action.op === "start" ||
        (action.op === "create" && action.input.authType === "oauth");
      const failure =
        e instanceof ApiError && e.code !== "unauthorized"
          ? e
          : oauth
            ? startFailure(e, "This server")
            : new ApiError(
                "connector_unreachable",
                "Could not connect to this server.",
              );
      return { error: { code: failure.code, message: failure.message } };
    }
  }
  async #manage(a: ConnectorAction) {
    if (a.op !== "list" && this.#kv.get("connectors:erased")) throw missing();
    switch (a.op) {
      case "list":
        return {
          connectors: this.#all().map(summary),
          catalog: catalogFor(this.env),
        };
      case "test": {
        const input = a.input;
        const serverUrl = connectorUrl(input.serverUrl).href;
        const id = newId();
        const secret = await this.#remote.seal(id, input);
        if (input.authType === "oauth") {
          // Check redirect destinations without starting a flow or sending secrets.
          // A protected endpoint may challenge HEAD or support only POST.
          const response = await guardedFetch(serverUrl, { method: "HEAD" });
          if (response.status >= 500) throw new Error("Server unavailable");
        }
        const { tools, serverName } =
          input.authType === "oauth"
            ? { tools: [], serverName: null }
            : await this.#remote.request({
                id,
                serverUrl,
                secret,
                authType: input.authType,
              });
        const filter = (access: string) =>
          tools
            .filter((t) => t.access === access)
            .map(({ name, description }) => ({ name, description }));
        return {
          ok: true,
          serverName,
          readTools: filter("read"),
          writeTools: filter("write"),
          totalTools: tools.length,
        };
      }
      case "create":
        return await this.#create(a.input);
      case "start": {
        const { connectorId, presetId, name, serverUrl, returnTo } = a.input;
        const envCatalog = catalogFor(this.env);
        const blocked = (id: string | null | undefined) => {
          if (!id) return undefined;
          if (a.unavailable?.[id]) return a.unavailable[id];
          const item = envCatalog.find((p) => p.presetId === id);
          if (item?.available === false)
            return (
              item.unavailableReason ??
              `${item.name} isn't available right now.`
            );
          return undefined;
        };
        // A preset whose first attempt never finished leaves a half-made row.
        // Starting that preset again picks the row back up instead of failing
        // with "already exists".
        const restart =
          connectorId ??
          (presetId &&
            this.#all().find(
              (c) => c.presetId === presetId && c.status !== "connected",
            )?.id);
        if (restart)
          return await this.#exclusive(restart, async () => {
            const c = this.#load(restart);
            if (c.authType !== "oauth") throw invalid();
            try {
              const reason = blocked(c.presetId);
              if (reason)
                throw new ApiError("connector_oauth_unavailable", reason);
              await this.#remote.clear(c);
              c.revision = newId();
              c.clientId = undefined;
              c.status = "needs_reconnect";
              this.#save(c);
              const flow = await this.#remote.start(c, returnTo);
              c.oauthState = flow.state;
              c.oauthReturnTo = uiReturnTo(returnTo, appOrigin(this.env));
              c.oauthPendingRedeem = undefined;
              c.status = "pending_oauth";
              c.statusMessage = null;
              this.#save(c);
              return flow;
            } catch (e) {
              await this.#dropIfNeverAuthorized(c);
              throw startFailure(e, c.name);
            }
          });
        const preset = envCatalog.find((p) => p.presetId === presetId);
        if (!preset && !serverUrl) throw invalid();
        if (preset) {
          const reason = blocked(preset.presetId);
          if (reason) throw new ApiError("connector_oauth_unavailable", reason);
        }
        const label =
          preset?.name ?? name ?? connectorUrl(serverUrl ?? "").hostname;
        try {
          const created = await this.#create(
            {
              name: label,
              serverUrl: preset?.serverUrl ?? serverUrl ?? "",
              authType: "oauth",
            },
            preset?.presetId,
            returnTo,
          );
          return created.flow;
        } catch (e) {
          throw startFailure(e, label);
        }
      }
      case "callback":
        return { redirect: await this.#callback(a) };
      case "prepare_broker_callback":
        return await this.#prepareBrokerCallback(a.state);
      case "finish_broker_callback":
        return { redirect: await this.#finishBrokerCallback(a) };
      case "broker_refresh_token": {
        const c = this.#load(a.id);
        if (!isStaticOAuthConnectorPreset(c.presetId)) return { token: null };
        const refreshToken = await this.#remote.readBrokerRefreshToken(c);
        if (!refreshToken) return { token: null };
        return {
          token: {
            presetId: c.presetId as StaticOAuthConnectorPreset,
            refreshToken,
          },
        };
      }
      case "save_broker_tokens":
        return await this.#exclusive(a.id, async () => {
          const c = this.#load(a.id);
          await this.#remote.saveBrokerTokens(c, a.tokens, true);
          return { saved: true };
        });
      case "mark_needs_reconnect":
        return await this.#exclusive(a.id, async () => {
          const c = this.#load(a.id);
          c.revision = newId();
          c.status = "needs_reconnect";
          c.statusMessage = "Reconnect this account.";
          this.#clearConnectorGrants(c.id);
          return { connector: this.#save(c) };
        });
      default:
        return await this.#exclusive(a.id, async () => {
          const c = this.#load(a.id);
          switch (a.op) {
            case "delete": {
              await this.#remote.revokeAndClear(c);
              this.#kv.delete(key(c.id));
              this.#clearConnectorGrants(c.id);
              for (const [k] of this.#kv.list({
                prefix: `pending:${c.id}:`,
              }))
                this.#kv.delete(k);
              return { deleted: true, id: c.id };
            }
            case "refresh":
              return this.#refresh(c, a.allowBrokerRefresh === true);
            case "attach": {
              const keys = new Set(c.attachedAssistants);
              if (a.enabled) keys.add(a.key);
              else keys.delete(a.key);
              c.attachedAssistants = [...keys];
              if (!attached(c)) this.#clearConnectorGrants(c.id);
              break;
            }
            case "patch": {
              const p = a.input;
              if (p.name) c.name = p.name;
              if (
                c.authType === "none" &&
                p.writePolicy &&
                p.writePolicy !== "read_only"
              )
                throw invalid();
              if (p.writePolicy) {
                c.writePolicy = p.writePolicy;
                if (p.writePolicy === "read_only") {
                  this.#kv.delete(grantKey(c.id, "write"));
                }
              }
              if (p.attachedAssistants)
                c.attachedAssistants = [...new Set(p.attachedAssistants)];
              if (p.toolOverrides) {
                if (
                  Object.keys(p.toolOverrides).some(
                    (n) => !c.tools.some((t) => t.name === n),
                  )
                )
                  throw invalid();
                c.overrides = { ...c.overrides, ...p.toolOverrides };
              }
              if (p.bearerToken) {
                if (c.authType !== "bearer") throw invalid();
                c.secret = await this.#remote.seal(c.id, {
                  ...(await this.#remote.credentials(c)),
                  bearerToken: p.bearerToken,
                });
              }
              if (p.customHeaders) {
                const prev = await this.#remote.credentials(c);
                const legacyHeaderRow =
                  c.authType === "none" &&
                  !!prev.customHeaders &&
                  Object.keys(prev.customHeaders).length > 0;
                if (c.authType !== "header" && !legacyHeaderRow)
                  throw invalid();
                if (legacyHeaderRow) c.authType = "header";
                c.secret = await this.#remote.seal(c.id, {
                  ...prev,
                  customHeaders: p.customHeaders,
                });
                c.headerName =
                  Object.keys(p.customHeaders)[0] ?? c.headerName ?? null;
              }
              break;
            }
          }
          c.revision = newId();
          return { connector: this.#save(c) };
        });
    }
  }
  async #create(
    input: ConnectorCreateInput,
    presetId?: string,
    returnTo?: string,
  ) {
    const serverUrl = connectorUrl(input.serverUrl).href;
    const baseSlug = presetId ?? slugOf(input.name);
    return await this.#exclusive(`create:${baseSlug}`, async () => {
      const existing = this.#all();
      let slug = baseSlug;
      if (existing.some((c) => c.slug === slug)) {
        if (!presetId) {
          throw new ApiError(
            "connector_exists",
            "This connector already exists.",
          );
        }
        // Directory supports connecting additional accounts for an already-connected preset (#5846).
        let n = 2;
        while (existing.some((c) => c.slug === `${baseSlug}-${n}`)) n++;
        slug = `${baseSlug}-${n}`;
      }
      // Each pending creation (including ours) reserves a slot before any I/O.
      const creating = [...this.#busy].filter((key) =>
        key.startsWith("create:"),
      ).length;
      if (existing.length + creating > MAX_CONNECTORS)
        throw new ApiError(
          "validation_error",
          "Remove a connector before adding another.",
        );
      if (
        input.authType === "none" &&
        input.writePolicy &&
        input.writePolicy !== "read_only"
      )
        throw invalid();
      const id = newId();
      const c: Stored = {
        id,
        slug,
        presetId: presetId ?? null,
        mark:
          catalog.find((p) => p.presetId === presetId)?.mark ??
          slug.slice(0, 2).toUpperCase().padEnd(2, "X"),
        name: input.name,
        scope: "personal",
        authType: input.authType,
        headerName:
          input.authType === "header"
            ? (Object.keys(input.customHeaders ?? {})[0] ?? null)
            : null,
        serverUrl,
        accountLabel: null,
        status: "pending_oauth",
        statusMessage: null,
        writePolicy:
          input.authType === "none"
            ? "read_only"
            : (input.writePolicy ?? "ask_to_write"),
        attachedAssistants: [
          ...new Set(input.attachToAssistants ?? [HOSTED_AI_AGENT_KEY]),
        ],
        tools: [],
        overrides: {},
        revision: newId(),
        createdAt: now(),
        updatedAt: now(),
        lastCheckedAt: null,
        secret: await this.#remote.seal(id, input),
      };
      if (c.authType === "oauth") {
        try {
          const flow = await this.#remote.start(c, returnTo);
          c.oauthState = flow.state;
          c.oauthReturnTo = uiReturnTo(returnTo, appOrigin(this.env));
          c.oauthPendingRedeem = undefined;
          return {
            connector: this.#save(c),
            authorizeUrl: flow.authorizeUrl,
            flow,
          };
        } catch (e) {
          await this.#remote.clear(c);
          throw e;
        }
      }
      c.tools = (await this.#remote.request(c)).tools;
      c.status = "connected";
      c.lastCheckedAt = now();
      return { connector: this.#save(c) };
    });
  }
  async #refresh(c: Stored, allowBrokerRefresh = false) {
    // Refresh can replace the tool catalog or reconnect a different account.
    // Deferring broker refresh or encountering a transient broker failure must
    // not prematurely persist needs_reconnect or wipe connector grants (#6219).
    try {
      if (c.authType === "oauth" && c.status === "pending_oauth")
        throw new ApiError("unauthorized", "Authorization required.");
      c.tools = (await this.#remote.request(c)).tools;
      c.revision = newId();
      c.status = "connected";
      c.statusMessage = null;
      c.lastCheckedAt = now();
      return {
        ok: true,
        connector: this.#save(c),
      };
    } catch (e) {
      if (e instanceof BrokerRefreshTransientError) {
        return {
          ok: false,
          connector: summary(c),
          error: e.message,
        };
      }
      if (
        !(e instanceof BrokerRefreshRevokedError) &&
        allowBrokerRefresh &&
        e instanceof ApiError &&
        e.code === "unauthorized" &&
        isStaticOAuthConnectorPreset(c.presetId) &&
        connectorOAuthConfig(this.env, c.presetId).kind === "broker" &&
        (await this.#remote.readBrokerRefreshToken(c))
      ) {
        return {
          ok: false,
          connector: summary(c),
          error: "Reconnect this account.",
          brokerRefresh: {
            connectorId: c.id,
            presetId: c.presetId,
          },
        };
      }
      c.revision = newId();
      const auth =
        (e instanceof ApiError && e.code === "unauthorized") ||
        e instanceof BrokerRefreshRevokedError;
      c.status = auth ? "needs_reconnect" : "unreachable";
      c.statusMessage = auth
        ? "Reconnect this account."
        : "Could not reach this server.";
      if (e instanceof BrokerRefreshRevokedError) {
        this.#clearConnectorGrants(c.id);
      }
      c.lastCheckedAt = now();
      return {
        ok: false,
        connector: this.#save(c),
        ...(c.statusMessage ? { error: c.statusMessage } : {}),
      };
    }
  }
  /**
   * A connector that never finished authorizing holds no account, no tools and
   * no tokens, so a failed attempt removes it instead of leaving a row that
   * can only say "Needs reconnect". One that was connected once is kept.
   * Callers hold the connector's lock.
   */
  async #dropIfNeverAuthorized(c: Stored) {
    if (c.lastCheckedAt !== null || c.tools.length > 0) return false;
    await this.#remote.clear(c).catch(() => {});
    this.#kv.delete(key(c.id));
    this.#clearConnectorGrants(c.id);
    for (const [k] of this.#kv.list({ prefix: `pending:${c.id}:` }))
      this.#kv.delete(k);
    return true;
  }
  /** Marks a connector that once worked as needing a fresh sign-in, or drops one that never did. */
  async #failAuthorization(c: Stored) {
    if (await this.#dropIfNeverAuthorized(c)) return;
    c.status = "needs_reconnect";
    c.statusMessage = "Reconnect this account.";
    this.#clearConnectorGrants(c.id);
    this.#save(c);
  }
  async #callback(a: Extract<ConnectorAction, { op: "callback" }>) {
    const fail = "/settings/connectors?oauth_error=";
    const safeError =
      a.error && /^[a-z_]{1,64}$/.test(a.error) ? a.error : undefined;
    try {
      const { id, nonce, returnTo, brokerPreset } = await this.#remote.verify(
        a.state,
      );
      return await this.#exclusive(id, async () => {
        const c = this.#kv.get<Stored>(key(id));
        if (!c || c.status !== "pending_oauth" || c.oauthState !== a.state)
          return `${fail}invalid_state`;
        const storedReturnTo = c.oauthReturnTo ?? returnTo;
        c.oauthState = undefined;
        c.oauthReturnTo = undefined;
        c.oauthPendingRedeem = undefined;
        if (brokerPreset) {
          await this.#remote.clearBrokerFlow(c, nonce).catch(() => {});
          await this.#failAuthorization(c);
          return `${fail}${safeError ?? (a.code ? "authorization_failed" : "access_denied")}`;
        }
        try {
          await this.#remote.finish(c, nonce, a.code, a.iss);
        } catch (e) {
          await this.#failAuthorization(c);
          return (
            fail +
            (safeError ?? (a.code ? callbackFailure(e) : "access_denied"))
          );
        }
        c.status = "connected";
        if (!(await this.#refresh(c)).ok) return `${fail}discovery_failed`;
        const dest = uiReturnTo(storedReturnTo, appOrigin(this.env));
        if (dest) return dest;
        return `/settings/connectors?connected=${encodeURIComponent(c.slug)}`;
      });
    } catch {
      return fail + (safeError ?? (a.code ? "invalid_state" : "access_denied"));
    }
  }
  async #prepareBrokerCallback(state: string): Promise<
    | { redirect: string }
    | {
        connectorId: string;
        presetId: StaticOAuthConnectorPreset;
        verifier: string;
        nonce: string;
        flowId: string;
        returnTo?: string;
      }
  > {
    const fail = "/settings/connectors?oauth_error=";
    try {
      const { id, nonce, returnTo, brokerPreset } =
        await this.#remote.verify(state);
      if (!brokerPreset) return { redirect: `${fail}invalid_state` };
      return await this.#exclusive(id, async () => {
        const c = this.#kv.get<Stored>(key(id));
        if (
          !c ||
          c.status !== "pending_oauth" ||
          c.oauthState !== state ||
          c.presetId !== brokerPreset
        )
          return { redirect: `${fail}invalid_state` };
        const storedReturnTo = c.oauthReturnTo ?? returnTo;
        const flowId = newId();
        c.oauthState = undefined;
        c.oauthReturnTo = undefined;
        c.oauthPendingRedeem = flowId;
        try {
          const verifier = await this.#remote.takeBrokerVerifier(c, nonce);
          this.#save(c);
          return {
            connectorId: c.id,
            presetId: brokerPreset,
            verifier,
            nonce,
            flowId,
            returnTo: storedReturnTo,
          };
        } catch {
          c.oauthPendingRedeem = undefined;
          await this.#failAuthorization(c);
          return { redirect: `${fail}invalid_state` };
        }
      });
    } catch {
      return { redirect: `${fail}invalid_state` };
    }
  }
  async #finishBrokerCallback(
    a: Extract<ConnectorAction, { op: "finish_broker_callback" }>,
  ) {
    const fail = "/settings/connectors?oauth_error=";
    return await this.#exclusive(a.connectorId, async () => {
      const c = this.#kv.get<Stored>(key(a.connectorId));
      if (!c || c.oauthPendingRedeem !== a.flowId)
        return `${fail}invalid_state`;
      c.oauthPendingRedeem = undefined;
      if (a.error || !a.tokens) {
        await this.#failAuthorization(c);
        return `${fail}${knownCallbackError(a.error) ?? "authorization_failed"}`;
      }
      try {
        await this.#remote.saveBrokerTokens(c, a.tokens);
      } catch {
        await this.#failAuthorization(c);
        return `${fail}authorization_failed`;
      }
      c.status = "connected";
      if (!(await this.#refresh(c)).ok) return `${fail}discovery_failed`;
      const dest = uiReturnTo(a.returnTo, appOrigin(this.env));
      if (dest) return dest;
      return `/settings/connectors?connected=${encodeURIComponent(c.slug)}`;
    });
  }

  #readGrant(
    connectorId: string,
    access: "read" | "write",
  ): ConnectorGrant | null {
    const k = grantKey(connectorId, access);
    const grant = this.#kv.get<ConnectorGrant>(k);
    if (!grant) return null;
    if (grant.scope === "1h") {
      if (grant.expiresAt === null || Date.now() >= grant.expiresAt) {
        this.#kv.delete(k);
        return null;
      }
      return grant;
    }
    if (grant.scope === "always") return grant;
    this.#kv.delete(k);
    return null;
  }

  #saveGrant(
    connectorId: string,
    access: "read" | "write",
    scope: "1h" | "always",
  ): number | undefined {
    const grantedAt = Date.now();
    const expiresAt = scope === "1h" ? grantedAt + APPROVAL_1H_TTL_MS : null;
    this.#kv.put(grantKey(connectorId, access), {
      scope,
      grantedAt,
      expiresAt,
    } satisfies ConnectorGrant);
    return expiresAt ?? undefined;
  }

  #clearConnectorGrants(connectorId: string) {
    this.#kv.delete(grantKey(connectorId, "read"));
    this.#kv.delete(grantKey(connectorId, "write"));
  }

  #matchesDecisionTarget(pending: Pending, d: Decision): boolean {
    if ("libraryThread" in d && d.libraryThread) {
      if (!("libraryThread" in pending) || !pending.libraryThread) return false;
      if (pending.artifactId || pending.threadId) return false;
      if (!this.#isMember(d.libraryThread.userId)) return false;
      return (
        pending.libraryThread.userId === d.libraryThread.userId &&
        pending.libraryThread.messageId === d.libraryThread.messageId
      );
    }
    if ("libraryThread" in pending && pending.libraryThread) return false;
    return (
      pending.artifactId === d.artifactId && pending.threadId === d.threadId
    );
  }

  async invoke(
    slug: string,
    request?: {
      tool: string;
      args: Record<string, unknown>;
      thread?: Thread;
      /** #6139: main Library conversation target for inline connector approvals. */
      libraryThread?: LibraryApprovalTarget;
      afterRead: boolean;
      revision?: string;
      /** #5425: stateless Library asks never write, whatever the connector allows. */
      readOnly?: boolean;
      /** #5846: let Worker caller refresh an expired brokered token and retry once. */
      allowBrokerRefresh?: boolean;
    },
    /** The turn that can hold a result too large for its prompt (#5664). */
    scratch?: ScratchOwner,
  ): Promise<ToolReply> {
    if (
      request?.libraryThread &&
      !this.#isMember(request.libraryThread.userId)
    ) {
      return { error: "Connector unavailable." };
    }
    const c = this.#all().find((c) => c.slug === slug && attached(c));
    if (c?.status !== "connected") {
      const preset = catalog.find((p) => p.presetId === slug);
      return {
        error: "Connector unavailable.",
        prompt: {
          kind: c ? "expired" : "unconnected",
          connectorName: c?.name ?? preset?.name ?? slug,
          ...(c?.authType === "oauth" ? { connectorId: c.id } : {}),
          presetId: c?.presetId ?? preset?.presetId,
        },
      };
    }
    if (!request)
      return {
        content: await this.#deliver(
          `${c.slug}/tools`,
          c.tools.filter((t) => enabled(c, t)),
          scratch,
        ),
      };
    if (request.revision !== undefined && request.revision !== c.revision)
      return { error: "Connector changed. Search again." };
    const t = c.tools.find((t) => t.name === request.tool && enabled(c, t));
    if (!t) return { error: "Tool unavailable." };
    const call = { tool: t.name, args: request.args, access: t.access };
    if (t.access === "write") {
      if (request.readOnly) return { error: "Writes are disabled." };
      if (c.authType === "none" || c.writePolicy === "read_only")
        return { error: "Writes are disabled." };
      if (
        c.writePolicy === "ask_to_write" ||
        request.afterRead ||
        request.revision !== undefined
      ) {
        const target = request.libraryThread
          ? ({ libraryThread: request.libraryThread } as const)
          : request.thread;
        if (!target) return { error: "Request this write in a page thread." };
        const isLibrary = Boolean(request.libraryThread);
        const once = request.revision !== undefined;
        if (once && !safePreview(call.args))
          return {
            error: "Cannot safely show this entire request for review.",
          };
        const approvalId = newId();
        const expires =
          Date.now() +
          (isLibrary ? LIBRARY_APPROVAL_TTL_MS : once ? 15 * 60000 : 86400000);
        const pending: Pending = {
          ...target,
          revision: c.revision,
          call,
          expires,
          ...(request.afterRead ? { afterRead: true } : {}),
          ...(isLibrary
            ? { libraryState: { state: "proposal" as const } }
            : {}),
          ...(once
            ? {
                once: {
                  host: connectorUrl(c.serverUrl).host,
                  state: "proposal" as const,
                },
              }
            : {}),
        };
        const prefix = `pending:${c.id}:`;
        for (const [k, v] of this.#kv.list<Pending>({ prefix }))
          if (
            v.expires + (v.once || v.libraryState ? 86400000 : 0) <
            Date.now()
          )
            this.#kv.delete(k);
        this.#kv.put(prefix + approvalId, pending);
        return {
          approval: {
            kind: "connector_write",
            approvalId,
            connectorId: c.id,
            connectorName: c.name,
            presetId: c.presetId,
            accountLabel: c.accountLabel,
            toolName: t.name,
            access: "write",
            callCount: 1,
            expiresAt: expires,
            ...(once ? { once: true as const } : {}),
            argsSummary: once ? {} : argsSummary(request.args),
            options: {
              approveOnce: "approve_once",
              // #6139 DoR v3: Library writes are always single-run ("This run only").
              ...(isLibrary || once
                ? {}
                : { approveAndAllow: "approve_and_allow" }),
              cancel: "cancel",
            },
          },
        };
      }
    }
    return this.#execute(
      c,
      call,
      undefined,
      scratch,
      request.allowBrokerRefresh === true,
      request.thread,
      request.revision !== undefined,
      request.libraryThread,
    );
  }
  // One lookup per comments page. Only the user's personal object holds
  // the input and definitive result. Status reads never contact a connector.
  async connectorReviews(
    userId: string,
    refs: { approvalId: string; connectorId: string }[],
  ): Promise<Record<string, ConnectorReview>> {
    if (!this.#isMember(userId)) return {};
    const out: Record<string, ConnectorReview> = {};
    for (const { connectorId, approvalId } of refs) {
      const row = this.#kv.get<Pending>(`pending:${connectorId}:${approvalId}`);
      if (!row?.once || row.expires + 86400000 <= Date.now()) continue;
      const c = this.#kv.get<Stored>(key(connectorId));
      if (!c) continue;
      const input = safePreview(
        row.elicitation
          ? {
              confirmationQuestion: row.elicitation.questionTitle,
              confirmationPrompt: row.elicitation.message,
              arguments: row.call.args,
            }
          : row.call.args,
      );
      if (!input) continue;
      let state = row.once.state;
      if (state === "proposal") {
        if (row.expires <= Date.now()) state = "expired";
        else if (
          c.revision !== row.revision ||
          !attached(c) ||
          c.status !== "connected"
        )
          state = "changed";
      } else if (
        state === "applying" &&
        Date.now() - (row.once.started ?? 0) > 60000
      )
        state = "unknown";
      out[approvalId] = {
        host: row.once.host,
        input,
        state,
        expiresAt: row.expires,
      };
    }
    return out;
  }

  /** #6139: read-only live status lookup for pending Library connector approvals. */
  async libraryApprovalStates(
    userId: string,
    refs: { approvalId: string; connectorId: string }[],
  ): Promise<Record<string, ConnectorReview["state"]>> {
    if (!this.#isMember(userId)) return {};
    const out: Record<string, ConnectorReview["state"]> = {};
    for (const { connectorId, approvalId } of refs) {
      const row = this.#kv.get<Pending>(`pending:${connectorId}:${approvalId}`);
      if (
        !row ||
        !("libraryThread" in row) ||
        !row.libraryThread ||
        row.libraryThread.userId !== userId
      ) {
        out[approvalId] = "expired";
        continue;
      }
      const c = this.#kv.get<Stored>(key(connectorId));
      let state: ConnectorReview["state"] =
        row.libraryState?.state ?? row.once?.state ?? "proposal";
      if (state === "proposal") {
        if (row.expires <= Date.now()) state = "expired";
        else if (
          !c ||
          c.revision !== row.revision ||
          !attached(c) ||
          c.status !== "connected"
        )
          state = "changed";
      } else if (
        state === "applying" &&
        Date.now() - (row.libraryState?.started ?? row.once?.started ?? 0) >
          60000
      ) {
        state = "unknown";
      }
      out[approvalId] = state;
    }
    return out;
  }

  /** #6139: purge any pending Library connector approvals on thread erase. */
  async clearLibraryApprovals(userId: string): Promise<boolean> {
    if (!this.#isMember(userId)) return false;
    for (const [k, v] of this.#kv.list<Pending>({ prefix: "pending:" })) {
      if ("libraryThread" in v && v.libraryThread?.userId === userId) {
        this.#kv.delete(k);
      }
    }
    return true;
  }

  async decide(d: Decision): Promise<string> {
    return (await this.#decide(d, false)).notice;
  }

  async decideOrRefresh(d: Decision): Promise<DecideOutcome> {
    return this.#decide(d, true);
  }

  async #decide(
    d: Decision,
    allowBrokerRefresh: boolean,
  ): Promise<DecideOutcome> {
    const k = `pending:${d.connectorId}:${d.approvalId}`;
    const pending = this.#kv.get<Pending>(k);
    const isLibrary = Boolean(
      pending && "libraryThread" in pending && pending.libraryThread,
    );
    const isWriteCall = pending?.call.access === "write";
    if (
      !pending ||
      !this.#matchesDecisionTarget(pending, d) ||
      !d.yes ||
      (pending.once && pending.once.state !== "proposal") ||
      (pending.libraryState && pending.libraryState.state !== "proposal")
    ) {
      return {
        notice: "Approval unavailable.",
        ...(pending?.libraryState
          ? { state: pending.libraryState.state }
          : pending?.once
            ? { state: pending.once.state }
            : {}),
      };
    }
    if (
      ![
        "approve_once",
        "approve_1h",
        "approve_always",
        "approve_and_allow",
        "cancel",
      ].includes(d.optionId)
    )
      return { notice: "Approval unavailable." };
    const isGrantOption =
      d.optionId === "approve_1h" ||
      d.optionId === "approve_always" ||
      d.optionId === "approve_and_allow";
    if (
      isGrantOption &&
      (pending.once ||
        (isLibrary && isWriteCall) ||
        (pending.elicitation && (isWriteCall || !isLibrary)) ||
        (!isLibrary &&
          (d.optionId === "approve_1h" || d.optionId === "approve_always")))
    ) {
      return { notice: "Approval unavailable." };
    }
    // Consume before external I/O. A retry must never repeat an external write,
    // and a cancel/decline is terminal (a later accept can never overwrite it).
    const record = (
      state: ConnectorReview["state"],
      text: string,
      extra?: Partial<DecideOutcome>,
    ): DecideOutcome => {
      // Never recreate an erased connector's receipt after remote I/O.
      if ((pending.once || pending.libraryState) && this.#kv.get(k)) {
        if (pending.once) pending.once.state = state;
        if (pending.libraryState) pending.libraryState.state = state;
        this.#kv.put(k, pending);
      }
      return {
        notice: text,
        ...(isLibrary ? { state } : {}),
        ...extra,
      };
    };
    if (!pending.once && !pending.libraryState) this.#kv.delete(k);
    if (d.optionId === "cancel") {
      return record(
        "cancelled",
        isWriteCall ? "Write cancelled." : "Action cancelled.",
      );
    }
    // Synchronously claim CAS applying state BEFORE any async work so concurrent
    // double-clicks or replays can never execute twice.
    const startedAt = Date.now();
    if (pending.once) {
      pending.once.state = "applying";
      pending.once.started = startedAt;
    }
    if (pending.libraryState) {
      pending.libraryState.state = "applying";
      pending.libraryState.started = startedAt;
    }
    if (pending.once || pending.libraryState) this.#kv.put(k, pending);

    const c = this.#kv.get<Stored>(key(d.connectorId));
    if (
      !c ||
      pending.expires <= Date.now() ||
      pending.revision !== c.revision ||
      !attached(c) ||
      c.status !== "connected" ||
      (isWriteCall &&
        (c.authType === "none" || c.writePolicy === "read_only")) ||
      !c.tools.some(
        (t) =>
          t.name === pending.call.tool &&
          t.access === pending.call.access &&
          enabled(c, t),
      )
    )
      return record(
        pending.expires <= Date.now() ? "expired" : "changed",
        isWriteCall
          ? "Approval expired. Request the write again."
          : "Approval expired. Request the action again.",
      );
    let elicitationResume: ElicitationResume | undefined;
    let approvedPrompt: ApprovedElicitation | undefined;
    if (pending.elicitation) {
      const currentArgsHash = await sha256Hex(canonicalJson(pending.call.args));
      if (currentArgsHash !== pending.elicitation.argsHash) {
        return record(
          "changed",
          isWriteCall
            ? "Approval expired. Request the write again."
            : "Approval expired. Request the action again.",
        );
      }
      if (
        pending.elicitation.kind !== "approval_choice" ||
        pending.elicitation.decisionFieldKey !== "approval_choice" ||
        pending.elicitation.allowChoice !== "ALLOW_ONCE" ||
        !pending.elicitation.allowedChoices.includes("ALLOW_ONCE")
      ) {
        return record("failed", "Approval unavailable.");
      }
      elicitationResume = {
        requestState: pending.elicitation.requestState,
        inputResponses: buildElicitationInputResponses(
          pending.elicitation,
          "ALLOW_ONCE",
        ),
      };
      approvedPrompt = {
        promptHash: pending.elicitation.promptHash,
        selectedChoice: "ALLOW_ONCE",
      };
    }
    if (d.brokerRefreshFailed) {
      await this.#exclusive(c.id, async () => {
        const current = this.#load(c.id);
        current.revision = newId();
        current.status = "needs_reconnect";
        current.statusMessage = "Reconnect this account.";
        this.#clearConnectorGrants(current.id);
        this.#save(current);
      });
      return record("failed", "Reconnect this account.");
    }
    const grantedScope: "once" | "1h" | "always" =
      d.optionId === "approve_1h"
        ? "1h"
        : d.optionId === "approve_always" || d.optionId === "approve_and_allow"
          ? "always"
          : "once";
    let grantExpiresAt: number | undefined;
    let dispatched = false;
    const pageThread =
      !isLibrary && pending.artifactId && pending.threadId
        ? { artifactId: pending.artifactId, threadId: pending.threadId }
        : undefined;
    const libThread =
      "libraryThread" in pending ? pending.libraryThread : undefined;
    const result = await this.#execute(
      c,
      pending.call,
      {
        beforeCall: () => {
          dispatched = true;
        },
        expires: pending.expires,
        allowFuture:
          (d.optionId === "approve_and_allow" ||
            d.optionId === "approve_always") &&
          isWriteCall &&
          !pending.elicitation,
        grantScope:
          d.optionId === "approve_1h"
            ? "1h"
            : d.optionId === "approve_always" && !isWriteCall
              ? "always"
              : undefined,
        onGrantSaved: (exp) => {
          grantExpiresAt = exp;
        },
        elicitationResume,
        approvedPrompt,
      },
      undefined,
      allowBrokerRefresh,
      pageThread,
      Boolean(pending.once),
      libThread,
    );
    if (!dispatched && result.brokerRefresh) {
      // Restore untouched proposal so the Worker can refresh the broker token
      // and retry this exact decision once.
      if (pending.once) {
        pending.once.state = "proposal";
        pending.once.started = undefined;
      }
      if (pending.libraryState) {
        pending.libraryState.state = "proposal";
        pending.libraryState.started = undefined;
      }
      this.#kv.put(k, pending);
      return {
        notice: result.error ?? "Reconnect this account.",
        brokerRefresh: result.brokerRefresh,
      };
    }
    if (result.approval) {
      // Keep the consumed parent one-use proposal permanently spent so it can
      // never be replayed; the new follow-up card owns the server confirmation.
      return record(
        "changed",
        "Confirm the connector's approval prompt to continue.",
        {
          approval: result.approval,
          ...(isLibrary ? { grantedScope } : {}),
        },
      );
    }
    // A lost response cannot establish whether a connector completed its write.
    return record(
      !result.error
        ? "completed"
        : dispatched
          ? "unknown"
          : pending.expires <= Date.now()
            ? "expired"
            : "failed",
      result.error ?? (isWriteCall ? "Write completed." : "Action completed."),
      isLibrary && !result.error
        ? {
            content: result.content,
            trace: result.trace,
            grantedScope,
            ...(grantExpiresAt !== undefined ? { grantExpiresAt } : {}),
          }
        : undefined,
    );
  }
  async #execute(
    c: Stored,
    call: Invocation,
    approval?: {
      expires: number;
      allowFuture: boolean;
      grantScope?: "1h" | "always";
      onGrantSaved?: (expiresAt?: number) => void;
      beforeCall: () => void;
      elicitationResume?: ElicitationResume;
      approvedPrompt?: ApprovedElicitation;
    },
    scratch?: ScratchOwner,
    allowBrokerRefresh = false,
    thread?: Thread,
    once = false,
    libraryThread?: LibraryApprovalTarget,
  ): Promise<ToolReply> {
    try {
      return await this.#exclusive(c.id, async () => {
        // Acquire the connector before changing policy. A concurrent refresh
        // or removal can own the lock while the previous revision is visible.
        const current = this.#load(c.id);
        const tool = current.tools.find(
          (t) =>
            t.name === call.tool &&
            t.access === call.access &&
            enabled(current, t),
        );
        if (
          current.revision !== c.revision ||
          !attached(current) ||
          current.status !== "connected" ||
          !tool ||
          (approval && approval.expires <= Date.now())
        )
          return { error: "Connector changed. Search again." };
        let dispatched = false;
        try {
          let { output, elicitation } = await this.#remote.request(
            current,
            call,
            {
              tool,
              approvedPrompt: approval?.approvedPrompt,
              elicitationResume: approval?.elicitationResume,
              expires: approval?.expires,
              beforeCall: () => {
                dispatched = true;
                approval?.beforeCall();
                if (!approval?.allowFuture) return;
                current.writePolicy = "allow_writes";
                current.revision = newId();
                this.#save(current);
              },
            },
          );
          // #6139: if this is a READ call with an active per-user+connector read
          // grant (1h unexpired or always), auto-resume validated ALLOW_ONCE
          // elicitations once without prompting again. Never auto-approves writes!
          if (
            elicitation &&
            call.access === "read" &&
            !approval?.elicitationResume &&
            elicitation.kind === "approval_choice" &&
            elicitation.decisionFieldKey === "approval_choice" &&
            elicitation.allowChoice === "ALLOW_ONCE" &&
            elicitation.allowedChoices.includes("ALLOW_ONCE")
          ) {
            const readGrant = this.#readGrant(current.id, "read");
            if (readGrant) {
              const resumed = await this.#remote.request(current, call, {
                tool,
                approvedPrompt: {
                  promptHash: elicitation.promptHash,
                  selectedChoice: "ALLOW_ONCE",
                },
                elicitationResume: {
                  requestState: elicitation.requestState,
                  inputResponses: buildElicitationInputResponses(
                    elicitation,
                    "ALLOW_ONCE",
                  ),
                },
              });
              output = resumed.output;
              elicitation = resumed.elicitation;
            }
          }
          if (elicitation) {
            const target = libraryThread
              ? ({ libraryThread } as const)
              : thread;
            if (!target) {
              return { error: "Request this action in a page thread." };
            }
            const isLibrary = Boolean(libraryThread);
            if (
              once &&
              !safePreview({
                confirmationQuestion: elicitation.questionTitle,
                confirmationPrompt: elicitation.message,
                arguments: call.args,
              })
            ) {
              return {
                error: "Cannot safely show this entire request for review.",
              };
            }
            const argsHash = await sha256Hex(canonicalJson(call.args));
            const approvalId = newId();
            const expires =
              Date.now() + (isLibrary ? LIBRARY_APPROVAL_TTL_MS : 15 * 60_000);
            const pending: Pending = {
              ...target,
              revision: current.revision,
              call,
              expires,
              ...(isLibrary
                ? { libraryState: { state: "proposal" as const } }
                : {}),
              ...(once
                ? {
                    once: {
                      host: connectorUrl(current.serverUrl).host,
                      state: "proposal" as const,
                    },
                  }
                : {}),
              elicitation: {
                requestKey: elicitation.requestKey,
                requestState: elicitation.requestState,
                promptHash: elicitation.promptHash,
                message: elicitation.message,
                questionTitle: elicitation.questionTitle,
                decisionFieldKey: elicitation.decisionFieldKey,
                kind: elicitation.kind,
                allowChoice: elicitation.allowChoice,
                allowLabel: elicitation.allowLabel,
                denyChoice: elicitation.denyChoice,
                denyLabel: elicitation.denyLabel,
                allowedChoices: elicitation.allowedChoices,
                argsHash,
              },
            };
            const prefix = `pending:${current.id}:`;
            for (const [pk, pv] of this.#kv.list<Pending>({ prefix }))
              if (
                pv.expires + (pv.once || pv.libraryState ? 86400000 : 0) <
                Date.now()
              )
                this.#kv.delete(pk);
            this.#kv.put(prefix + approvalId, pending);
            return {
              approval: {
                kind: "connector_write",
                approvalId,
                connectorId: current.id,
                connectorName: current.name,
                presetId: current.presetId,
                accountLabel: current.accountLabel,
                toolName: call.tool,
                access: call.access,
                callCount: 1,
                expiresAt: expires,
                ...(once ? { once: true as const } : {}),
                argsSummary: once ? {} : argsSummary(call.args),
                ...(once
                  ? {}
                  : {
                      items: [elicitation.questionTitle, elicitation.message],
                    }),
                confirmation: {
                  question: elicitation.questionTitle,
                  message: elicitation.message,
                  allowLabel: elicitation.allowLabel,
                  denyLabel: elicitation.denyLabel,
                },
                options: {
                  approveOnce: "approve_once",
                  ...(isLibrary && call.access === "read" && !once
                    ? {
                        approve1h: "approve_1h",
                        approveAlways: "approve_always",
                      }
                    : {}),
                  cancel: "cancel",
                },
              },
            };
          }
          if (output?.isError)
            return { error: "The connector could not complete this action." };
          if (approval?.grantScope) {
            const exp = this.#saveGrant(
              current.id,
              call.access,
              approval.grantScope,
            );
            approval.onGrantSaved?.(exp);
          }
          return {
            content: await this.#deliver(
              `${current.slug}/${call.tool}`,
              output,
              scratch,
            ),
            trace: {
              connectorName: current.name,
              action: call.access,
              summary: call.tool,
            },
          };
        } catch (e) {
          if (e instanceof BrokerRefreshTransientError) {
            return { error: e.message };
          }
          // Save authentication changes under the same lock as the call.
          if (
            (e instanceof ApiError && e.code === "unauthorized") ||
            e instanceof BrokerRefreshRevokedError
          ) {
            if (
              !(e instanceof BrokerRefreshRevokedError) &&
              !dispatched &&
              allowBrokerRefresh &&
              isStaticOAuthConnectorPreset(current.presetId) &&
              connectorOAuthConfig(this.env, current.presetId).kind ===
                "broker" &&
              (await this.#remote.readBrokerRefreshToken(current))
            ) {
              return {
                error: "Reconnect this account.",
                brokerRefresh: {
                  connectorId: current.id,
                  presetId: current.presetId,
                },
                prompt: {
                  kind: "expired" as const,
                  connectorId: current.id,
                  connectorName: current.name,
                  presetId: current.presetId,
                },
              };
            }
            current.revision = newId();
            current.status = "needs_reconnect";
            current.statusMessage = "Reconnect this account.";
            if (e instanceof BrokerRefreshRevokedError) {
              this.#clearConnectorGrants(current.id);
            }
            this.#save(current);
            return {
              error: current.statusMessage,
              prompt: {
                kind: "expired" as const,
                ...(current.authType === "oauth"
                  ? { connectorId: current.id }
                  : {}),
                connectorName: current.name,
                presetId: current.presetId ?? undefined,
              },
            };
          }
          throw e;
        }
      });
    } catch (e) {
      if (e instanceof ApiError && e.code === "forbidden")
        return { error: e.message };
      return { error: "The connector could not complete this action." };
    }
  }
}
