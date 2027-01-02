import {
  ADAPTER_CAPS,
  type AdapterFrame,
  type AgentCap,
  type AgentInfo,
  BUS_RECOVERY,
  CAP_COPY,
  type ConfigFile,
  type DaemonFrame,
  FOLLOW_COPY,
  FOLLOW_DAEMON_BAD_FRAME,
  type Hello,
  type LinkProofReply,
  type Unframed,
} from "@oa/bus-ipc";
import {
  AGENT_CAP_MESSAGES,
  BRIEF_RULES,
  type ClientFrame,
  ClientFrameSchema,
  frameId,
  type ServerFrame,
} from "@oa/bus-protocol";
import type { z } from "zod";
import type { AgentRecord, AgentTable } from "./agents.ts";
import { isSocketOpenCodeHello } from "./attest.ts";
import type { HubConnection } from "./hub.ts";
import { REACH_COPY, type ReachResult } from "./reach.ts";
import type { Timer } from "./sent.ts";
import { STATUS_COPY } from "./status.ts";

export type HubReply = Extract<
  ServerFrame,
  {
    type:
      | "receipt"
      | "roster"
      | "body"
      | "error"
      | "followed"
      | "unfollowed"
      | "follows";
  }
>;

type Waiter = {
  localId: string;
  /** False when the request's connection is gone: nothing was written. */
  reply: (f: DaemonFrame) => unknown;
  /** Cancels the timeout. */
  stop: () => void;
};

const unrefTimer: Timer = (ms, fn) => {
  const t = setTimeout(fn, ms);
  t.unref();
  return () => clearTimeout(t);
};

/**
 * Local requests waiting on the hub. Each gets a fresh hub id, so two adapters
 * reusing a local id never receive each other's answers.
 */
export class Pending {
  #byHubId = new Map<string, Waiter>();
  /** Requests still waiting for the hub's answer. */
  get size(): number {
    return this.#byHubId.size;
  }
  constructor(
    private readonly timeoutMs = 10_000,
    /**
     * A request given up on: its frame, if still queued, must not go out late.
     * What it returns, if anything, answers the request instead of `timeout`.
     */
    private readonly onTimeout?: (hubId: string) => Unframed | undefined,
    /** The clock for the timeout; tests bring a fake one. */
    private readonly after: Timer = unrefTimer,
    /** Called after an entry leaves the map. */
    private readonly onChange?: () => void,
  ) {}

  open(localId: string, reply: (f: DaemonFrame) => unknown): string {
    const hubId = frameId();
    const stop = this.after(this.timeoutMs, () => {
      const instead = this.onTimeout?.(hubId);
      if (!instead || !this.reply(hubId, instead))
        this.#fail(hubId, "timeout", BUS_RECOVERY.instance);
    });
    this.#byHubId.set(hubId, { localId, reply, stop });
    return hubId;
  }

  settle(frame: HubReply): boolean {
    const w = this.#take(frame.id);
    if (!w) return false;
    this.#answer(w, frame);
    return true;
  }

  /** Takes the request off the clock: the caller answers it later, once; false if nothing was written. */
  hold(hubId: string): ((frame: HubReply) => boolean) | undefined {
    const w = this.#take(hubId);
    return w && ((frame) => this.#answer(w, frame));
  }

  #answer(w: Waiter, frame: HubReply): boolean {
    if (frame.type === "error") {
      const ok = w.reply({
        v: 1,
        id: w.localId,
        type: "error",
        code: frame.code,
        message:
          frame.code === "not_registered"
            ? BUS_RECOVERY.unregistered
            : frame.message,
      });
      return ok !== false;
    }
    // The hub's roster names agents `bus_name`; adapters see `name`, `state` and `live`.
    const ok = w.reply(
      frame.type === "roster"
        ? {
            ...frame,
            id: w.localId,
            agents: frame.agents.map(({ bus_name, ...a }) => {
              const state = a.state;
              return { ...a, name: bus_name, state, live: state === "live" };
            }),
          }
        : { ...frame, id: w.localId },
    );
    return ok !== false;
  }

  /** Answers a waiting request with the daemon's own frame; false when none waits or nothing was written. */
  reply(hubId: string, f: Unframed): boolean {
    const w = this.#take(hubId);
    return (
      !!w && w.reply({ ...f, v: 1, id: w.localId } as DaemonFrame) !== false
    );
  }

  has(hubId: string): boolean {
    return this.#byHubId.has(hubId);
  }

  cancel(hubId: string): void {
    this.#take(hubId);
  }

  /** Answers one waiting request with an error; false when none waits under that id. */
  fail(hubId: string, code: string, message: string): boolean {
    if (!this.#byHubId.has(hubId)) return false;
    this.#fail(hubId, code, message);
    return true;
  }

  /** `keep`: requests that still wait (a send that will be resent). */
  failAll(
    code: string,
    message: string,
    keep: (hubId: string) => boolean = () => false,
  ): void {
    for (const hubId of [...this.#byHubId.keys()])
      if (!keep(hubId)) this.#fail(hubId, code, message);
  }

  #fail(hubId: string, code: string, message: string): void {
    const w = this.#take(hubId);
    w?.reply({ v: 1, id: w.localId, type: "error", code, message });
  }

  #take(hubId: string): Waiter | undefined {
    const w = this.#byHubId.get(hubId);
    if (!w) return undefined;
    this.#byHubId.delete(hubId);
    w.stop();
    this.onChange?.();
    return w;
  }
}

export {
  type AgentCap,
  CAP_COPY,
  FOLLOW_COPY,
  MACHINE_CAP_COPY,
  MEMBER_CAP_COPY,
} from "@oa/bus-ipc";

/** Which cap a `rate_limited` agent_up message names; an unknown message counts as the machine's. */
export function capOf(message: string): AgentCap {
  return message === AGENT_CAP_MESSAGES.member ? "member" : "machine";
}

type ToolError = Extract<Unframed, { type: "error" }>;

export type RouteCtx = {
  agents: AgentTable;
  hub: Pick<HubConnection, "send">;
  pending: Pending;
  /** Acks msg_id if it is being delivered to ref right now; false otherwise. */
  confirm: (msgId: string, ref: string) => boolean;
  /** The cap while the hub refuses to register ref (`rate_limited` agent_up). */
  limited?: (ref: string) => AgentCap | undefined;
  /** set_status; without it, refused `hub_unavailable`. */
  setStatus?: (
    frame: Extract<AdapterFrame, { type: "set_status" }>,
    ref: string,
    reply: (f: Unframed) => unknown,
  ) => Unframed | undefined;
  /**
   * Whether the hub link can take follow frames (#1317): `ok`, `old_hub` (its
   * hello_ok did not list `follow`) or `down` (no link, or no hello_ok yet).
   * Without it, refused as `down`.
   */
  followSupport?: (ref: string) => "ok" | "old_hub" | "down";
  /** #3539: whether `ref`'s hub negotiated `BUS_CAPS.deliveryMeta` (accepts `send.replace_key`). */
  replaceKeySupport?: (ref: string) => boolean;
  /**
   * Asks the hub, over HTTP with the machine's token, that `ref`'s role reach
   * `namespaces` (#1346). `ref` is always the attested connection's, never
   * from a frame. Without it, refused as `hub_unavailable`.
   */
  proposeReach?: (ref: string, namespaces: string[]) => Promise<ReachResult>;
  /**
   * link_proof (#1856): the proof hash of the agent `ref`, taken from its own
   * hello'd connection. True when a live record took it.
   */
  /** #3593: a promise answers once the hub said `link_bound` (or refused, or did not answer in time). */
  linked?: (
    ref: string,
    hash: string,
    expectedOrigin?: string,
    instance?: string,
  ) => boolean | LinkProofReply | Promise<boolean | LinkProofReply>;
  /**
   * #3043: the habits a session is told at start: the one short text the bus
   * pushes, or null when this install opted out. Without it, the bundled text
   * answers (a daemon too old to know the opt-out).
   */
  habits?: () => string | null;
  /** rename (#1635): the session's new name, from an adapter that listed the cap. */
  renamed?: (ref: string, name: string, chosen: boolean) => void;
  /** A tool must use the attested session's own instance, even after a mapping change. */
  instanceError?: (agent: AgentRecord) => ToolError | undefined;
  /** Config files refused or noted on this agent's folder chain, plus the allowlist, for `self` with `row` (#1527). */
  configFiles?: (cwd: string, pending?: boolean) => ConfigFile[];
  /**
   * When the owner's quiet hours end, while they last (#2759). Every agent on
   * this daemon is its member's own, so `self` may say it.
   */
  ownerAwayUntil?: () => string | undefined;
  codexPendingLocal?: (ref: string) => number;
  /** The daemon's version, reported by `self`. */
  version?: string;
  /**
   * #3289: plain link-failure detail for a live Claude Code session's `self`
   * with `row`, when automatic retry could not link it. Undefined when linked.
   */
  linkIssue?: (ref: string) => { reason: string; action: string } | undefined;
  /**
   * The agent's own hub roster row, for `self` with `row`: its role and status.
   * A disconnected instance or explicit registration refusal is an error.
   * A slow roster omits both fields.
   */
  ownRow?: (
    ref: string,
  ) => Promise<SelfFields | ToolError | undefined> | undefined;
};

/** Hub fields for the self tool. */
type SelfFields = Pick<
  z.infer<typeof AgentInfo>,
  "role" | "status" | "status_label" | "status_at"
>;

/** Only the role and status fields a row carries, none undefined. */
const selfFields = (row: SelfFields | undefined): SelfFields =>
  Object.fromEntries(
    (["role", "status", "status_label", "status_at"] as const).flatMap((k) =>
      row?.[k] === undefined ? [] : [[k, row[k]]],
    ),
  );

/** What an adapter that did not list `mailbox` is shown for the new refusals. */
const OLD_REASON = {
  mailbox_full: "inbox_full",
  reserved_name: "unknown_agent",
} as const;

/**
 * #1295: a reply as an adapter without the `mailbox` cap can decode it: no
 * away rows, no `since` or `queued`, and the new refusals as the reasons they
 * replace (as the hub does for a socket without the cap).
 */
function forOldAdapter(f: DaemonFrame): DaemonFrame {
  if (f.type === "roster")
    return {
      ...f,
      agents: f.agents
        .filter((a) => a.state !== "away")
        .map(({ since: _since, ...a }) => a),
    };
  if (f.type === "receipt") {
    const {
      queued: _q,
      since: _s,
      ...r
    } = f as typeof f & {
      queued?: unknown;
      since?: unknown;
    };
    const reason =
      r.reason !== undefined && r.reason in OLD_REASON
        ? OLD_REASON[r.reason as keyof typeof OLD_REASON]
        : r.reason;
    return { ...r, ...(reason === undefined ? {} : { reason }) } as DaemonFrame;
  }
  return f;
}

/** A local request is attributed to the connection's attested agent, never to a frame field. */
export function routeLocal(
  frame: Exclude<AdapterFrame, { type: "hello" }>,
  hello: Hello,
  reply: (f: DaemonFrame) => unknown,
  ctx: RouteCtx,
): Unframed | undefined {
  const agent = ctx.agents.byRef(hello.agent_ref);
  if (!agent)
    return {
      type: "error",
      code: "unauthorized",
      message: BUS_RECOVERY.unregistered,
    };
  const ref = agent.ref;

  // Internal calls (especially a link proof for a guest) stay local. The
  // public self tool asks for a row, unlike a local identity lookup.
  const local =
    frame.type === "ack" ||
    frame.type === "agy_failed" ||
    frame.type === "habits" ||
    frame.type === "rename" ||
    frame.type === "link_proof";
  const instanceError = local ? undefined : ctx.instanceError?.(agent);
  if (!local && (frame.type !== "self" || frame.row)) {
    if (instanceError) return instanceError;
    // The hub would answer not_registered. Tell the session which cap it hit.
    const cap = ctx.limited?.(ref);
    if (cap)
      return { type: "error", code: "rate_limited", message: CAP_COPY[cap] };
  }

  switch (frame.type) {
    case "self": {
      const files = frame.row
        ? (ctx.configFiles?.(
            agent.cwd,
            hello.caps?.includes(ADAPTER_CAPS.pending),
          ) ?? [])
        : [];
      const away = ctx.ownerAwayUntil?.();
      const linkIssue = frame.row ? ctx.linkIssue?.(ref) : undefined;
      const localQueue = () =>
        frame.row && agent.kind === "codex" && ctx.codexPendingLocal
          ? { codex_pending_local: ctx.codexPendingLocal(ref) }
          : {};
      const self = {
        type: "agent",
        agent: {
          name: agent.busName,
          namespace: agent.namespace,
          ...(agent.namespaceSource
            ? { namespace_source: agent.namespaceSource }
            : {}),
          kind: agent.kind,
          live: agent.live && !instanceError,
          global: agent.global,
          ...(files.length > 0 ? { config_files: files } : {}),
          ...(away === undefined ? {} : { owner_away_until: away }),
          ...(linkIssue ? { link_issue: linkIssue } : {}),
        },
      } as const;
      // Only the self tool needs the hub's role and status.
      const own = frame.row ? ctx.ownRow?.(ref) : undefined;
      if (!own) return { ...self, agent: { ...self.agent, ...localQueue() } };
      const answer = (row: SelfFields | ToolError | undefined) => {
        if (row && "type" in row) return reply({ ...row, v: 1, id: frame.id });
        return reply({
          ...self,
          agent: { ...self.agent, ...selfFields(row), ...localQueue() },
          v: 1,
          id: frame.id,
        });
      };
      own.then(answer, () => answer(undefined));
      return undefined;
    }
    case "ack":
      // The hub's ack carries no sender, so only the delivery's own agent may send one.
      if (ctx.confirm(frame.msg_id, ref)) return undefined;
      return {
        type: "error",
        code: "unauthorized",
        message: "not a delivery to this agent",
      };
    case "rename":
      // An adapter that did not list the cap was never told to send one.
      if (
        (hello.kind !== "pi" &&
          hello.kind !== "omp" &&
          hello.kind !== "cyberstrike" &&
          !isSocketOpenCodeHello(hello)) ||
        !hello.caps?.includes(ADAPTER_CAPS.rename) ||
        !ctx.renamed
      )
        return {
          type: "error",
          code: "bad_frame",
          message: "rename is not supported on this connection",
        };
      // #3652: the frame's own flag decides, for every adapter allowed to
      // send one. Only pi used to be honoured, so a CyberStrike/OpenCode
      // rename that said `name_chosen` was stored as a harness default.
      ctx.renamed(ref, frame.name, frame.name_chosen === true);
      return undefined;
    case "link_proof":
      // Bound to the connection's own agent: the frame names none. An adapter
      // that did not list the cap was never told to send one.
      if (!hello.caps?.includes(ADAPTER_CAPS.link) || !ctx.linked)
        return {
          type: "error",
          code: "bad_frame",
          message: "link_proof is not supported on this connection",
        };
      {
        const toProofed = (res: boolean | LinkProofReply) =>
          typeof res === "boolean"
            ? { type: "link_proofed" as const, bound: res }
            : {
                type: "link_proofed" as const,
                bound: res.bound,
                ...(res.reason === undefined ? {} : { reason: res.reason }),
                ...(res.active_instance === undefined
                  ? {}
                  : { active_instance: res.active_instance }),
                ...(res.active_origin === undefined
                  ? {}
                  : { active_origin: res.active_origin }),
                ...(res.target_instance === undefined
                  ? {}
                  : { target_instance: res.target_instance }),
                ...(res.target_origin === undefined
                  ? {}
                  : { target_origin: res.target_origin }),
              };
        const bound = ctx.linked(ref, frame.hash, frame.origin, frame.instance);
        if (typeof bound === "boolean" || !("then" in bound))
          return toProofed(bound);
        const answer = (res: boolean | LinkProofReply) =>
          reply({ ...toProofed(res), v: 1, id: frame.id });
        bound.then(answer, () => answer(false));
        return undefined;
      }
    case "habits": {
      // Not `??`: null is the opt-out's answer, not a missing one.
      const rules = ctx.habits ? ctx.habits() : BRIEF_RULES;
      return { type: "habits", rules };
    }
    case "set_status": {
      if (!ctx.setStatus)
        return {
          type: "error",
          code: "hub_unavailable",
          message: STATUS_COPY.hub_unavailable,
        };
      return ctx.setStatus(frame, ref, (f) =>
        reply({ ...f, v: 1, id: frame.id } as DaemonFrame),
      );
    }
    case "follow":
    case "unfollow":
    case "following": {
      // An adapter that did not list the cap was never told it could.
      if (!hello.caps?.includes(ADAPTER_CAPS.follow))
        return {
          type: "error",
          code: "bad_frame",
          message: FOLLOW_DAEMON_BAD_FRAME.noCap,
        };
      const support = ctx.followSupport?.(ref) ?? "down";
      if (support !== "ok")
        return {
          type: "error",
          code: support === "old_hub" ? "unsupported" : "hub_unavailable",
          message: FOLLOW_COPY[support],
        };
      const build = (id: string): ClientFrame =>
        frame.type === "following"
          ? { v: 1, id, type: "following", from_ref: ref }
          : {
              v: 1,
              id,
              type: frame.type,
              from_ref: ref,
              artifact: frame.artifact,
              ...(frame.events ? { events: frame.events } : {}),
            };
      if (!ClientFrameSchema.safeParse(build("probe")).success)
        return {
          type: "error",
          code: "bad_frame",
          message: FOLLOW_DAEMON_BAD_FRAME.wire,
        };
      const id = ctx.pending.open(frame.id, reply);
      if (ctx.hub.send(build(id))) return undefined;
      ctx.pending.cancel(id);
      return {
        type: "error",
        code: "hub_unavailable",
        message: FOLLOW_COPY.down,
      };
    }
    case "propose_reach": {
      // An adapter that did not list the cap was never told it could.
      if (!hello.caps?.includes(ADAPTER_CAPS.reach))
        return {
          type: "error",
          code: "bad_frame",
          message: "reach is not supported on this connection",
        };
      if (!ctx.proposeReach)
        return {
          type: "error",
          code: "hub_unavailable",
          message: REACH_COPY.down,
        };
      const answer = (f: Unframed) =>
        reply({ ...f, v: 1, id: frame.id } as DaemonFrame);
      ctx.proposeReach(ref, frame.namespaces).then(
        (r) =>
          answer(
            r.ok
              ? {
                  type: "reach_proposed",
                  confirm_url: r.confirmUrl,
                  expires_at: r.expiresAt,
                }
              : { type: "error", code: r.code, message: r.message },
          ),
        () =>
          answer({
            type: "error",
            code: "hub_unavailable",
            message: REACH_COPY.down,
          }),
      );
      return undefined;
    }
    case "list":
    case "send":
    case "fetch": {
      const build = (id: string): ClientFrame =>
        frame.type === "list"
          ? { v: 1, id, type: "list", from_ref: ref }
          : frame.type === "send"
            ? {
                v: 1,
                id,
                type: "send",
                from_ref: ref,
                to_name: frame.to,
                ...(frame.namespace ? { to_namespace: frame.namespace } : {}),
                ...(frame.replace_key && ctx.replaceKeySupport?.(ref)
                  ? { replace_key: frame.replace_key }
                  : {}),
                body: frame.body,
              }
            : { v: 1, id, type: "fetch", from_ref: ref, msg_id: frame.msg_id };
      // Never forward what the hub's decoder would reject.
      if (!ClientFrameSchema.safeParse(build("probe")).success)
        return {
          type: "error",
          code: "bad_frame",
          message: "the frame is not valid on the hub wire",
        };
      const gated = hello.caps?.includes(ADAPTER_CAPS.mailbox)
        ? reply
        : (f: DaemonFrame) => reply(forOldAdapter(f));
      const id = ctx.pending.open(frame.id, gated);
      if (ctx.hub.send(build(id))) return undefined;
      ctx.pending.cancel(id);
      return {
        type: "error",
        code: "hub_unavailable",
        message: BUS_RECOVERY.instance,
      };
    }
  }
}
