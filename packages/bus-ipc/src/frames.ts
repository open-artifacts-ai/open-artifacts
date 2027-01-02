import {
  type AgentKind,
  AgentKindSchema,
  AgentRefSchema,
  AgentWaitingInputSchema,
  AgentWaitingSchema,
  BusNameSchema,
  CODEX_SPAWNED_SOURCES,
  FollowEventsSchema,
  IsoTimeSchema,
  KindTokenSchema,
  LinkProofHashSchema,
  MachineLabelSchema,
  MsgIdSchema,
  NoticeMetaSchema,
  QueuedReasonSchema,
  REACH_PROPOSAL_MAX,
  ReceiptReasonSchema,
  RefusalReasonSchema,
  ReplaceKeySchema,
  SelfRoleSchema,
  StatusLabelSchema,
  StatusStateSchema,
  TurnStateSchema,
  WireNamespaceSchema,
} from "@oa/bus-protocol";
import { z } from "zod";

export const V = 1 as const;
export const MAX_BODY_BYTES = 1024 * 1024;
export const MAX_LINE_BYTES = 4 * 1024 * 1024;
export const INLINE_CAP_BYTES = 32 * 1024;

export const KIND = AgentKindSchema;
export type Kind = AgentKind;
/** A kind the daemon reports (roster, self, status): any token, shown via displayKind. */
export const KIND_TOKEN = KindTokenSchema;

/** Stable per-session handle: Claude sessionId, OpenCode root ses_, Pi session id. */
export const AGENT_REF = AgentRefSchema;
export const REFUSAL = RefusalReasonSchema;

const base = { v: z.literal(V), id: z.string().min(1).max(64) };
/**
 * On a reply to an agent's request: notices of its messages the hub delivered
 * after send_message stopped waiting, each sent once. The adapter appends them
 * to the tool result.
 */
const late = { late: z.array(z.string().min(1)).optional() };

/** No lone surrogates: text the hub, and a WebSocket, can carry. */
export const isWellFormed = (s: string): boolean =>
  (s as string & { isWellFormed(): boolean }).isWellFormed();
const WELL_FORMED = { message: "text is not well-formed unicode" };

/** The package version an adapter or CLI was built with, set by the bundler (packages/cli/scripts/bundle.mjs). */
declare const __OA_BUS_VERSION__: string | undefined;
export const CLIENT_VERSION: string =
  typeof __OA_BUS_VERSION__ === "string" ? __OA_BUS_VERSION__ : "0.0.0";

/** The adapter's or CLI's build version, for logs. The daemon never gates on it. */
const clientVersion = {
  client_version: z.string().min(1).max(64).optional(),
};

/**
 * What an adapter tells the daemon it can decode, in `hello.caps` (#1295).
 * `mailbox`: roster rows with `state: "away"` and `since`, and the
 * `mailbox_full` and `reserved_name` refusals. The daemon sends those only to
 * an adapter that listed it; an older one would fail to decode them.
 */
export const ADAPTER_CAPS = {
  mailbox: "mailbox",
  /**
   * `pending` (#1525): a `config_files` entry with `state: "pending"`, a
   * namespace waiting for the user's approval. An older strict decoder would
   * reject the whole frame on it, so the daemon sends it only to a client that
   * listed this.
   */
  pending: "pending",
  /**
   * `rename` (#1635): the adapter may send a `rename` frame when its session
   * is renamed. The daemon lists `rename` in `welcome.caps` only for an
   * adapter that listed it, and an adapter sends the frame only to a daemon
   * whose welcome listed it, so neither side meets a frame its decoder lacks.
   */
  rename: "rename",
  /**
   * `follow` (#1317): the adapter may send `follow`, `unfollow` and
   * `following`. The daemon lists `follow` in `welcome.caps` only for an
   * adapter that listed it, and an adapter sends the frames only to a daemon
   * whose welcome listed it. The adapter tools are offered either way: a
   * daemon without it answers them with a plain "update" error instead.
   */
  follow: "follow",
  /**
   * `reach` (#1346): the adapter may send `propose_reach`. The daemon lists
   * `reach` in `welcome.caps` only for an adapter that listed it. The adapter
   * tool is offered either way: a daemon without it answers with a plain
   * "update" error. The request goes to the hub over HTTP, so there is no
   * hub cap: a hub without the route answers 404.
   */
  reach: "reach",
  /**
   * `link` (#1856): the adapter may send a hello'd `link_proof` (its root's
   * proof hash, no pid) and decodes `link_proofed`. The daemon lists `link` in
   * `welcome.caps` only for an adapter that listed it, and an adapter sends
   * the frame only to a daemon whose welcome listed it.
   */
  link: "link",
  /** The daemon enforces the requested origin on a link_proof. */
  linkOrigin: "link_origin",
  /**
   * `agy_watch` (agy S3): this antigravity connection is the watcher of one
   * agy process, not a conversation. Its hello names the watcher's own pid
   * and the agy process's start time; the daemon walks the watcher's parents
   * to that agy process and pushes it `agy_deliver` frames, which it answers
   * with `ack` or `agy_failed`. Any other request on it is refused.
   */
  agyWatch: "agy_watch",
} as const;

export { REACH_PROPOSAL_MAX };

/** agy S3: the daemon's refusal of a second watcher for one agy process. */
export const AGY_WATCHER_RUNNING =
  "an oa-bus watcher already runs for this agy process";
/** agy S3: the daemon's refusal of a watcher whose agy process has no conversation on the bus. */
export const AGY_NO_SESSION =
  "no conversation of this agy process is on the bus yet";

/** Only these Codex tools can share an exec. Fetch consumes mail. */
export const CodexReadTool = z.enum(["self", "list_agents", "following"]);

export const Hello = z.object({
  ...base,
  ...clientVersion,
  type: z.literal("hello"),
  kind: KIND,
  agent_ref: AGENT_REF,
  /** The adapter process. The daemon walks its ancestry; it is never trusted alone. */
  pid: z.number().int().positive(),
  /**
   * Optional only for codex, whose cwd the daemon reads from the rollout
   * (C26j); the daemon refuses any other kind without one.
   */
  cwd: z.string().min(1).max(4096).optional(),
  proposed_name: z
    .string()
    .min(1)
    .max(64)
    .refine(isWellFormed, WELL_FORMED)
    .optional(),
  /** Pi observed a person choose the proposed name. */
  name_chosen: z.literal(true).optional(),
  /** What this adapter can decode (ADAPTER_CAPS); absent means none. */
  caps: z.array(z.string().max(32)).max(16).optional(),
  /**
   * #1608: the token the daemon's first welcome for this ref issued. A pi-like
   * ref stays bound to its first claimant after the link closes; a later hello
   * proves it is the same adapter by echoing this. Memory only, never logged.
   */
  bind_token: z.string().min(16).max(128).optional(),
  /** What the harness told the adapter, re-checked by the daemon. */
  attest: z
    .object({
      session_id: z.string().optional(),
      socket_path: z.string().optional(),
      proc_start: z.string().optional(),
      tui_pids: z.array(z.number().int().positive()).optional(),
    })
    .default({}),
  /**
   * What a Codex tools/call carried in `_meta` (C26b): Codex gives its MCP
   * server no session env, so identity arrives per call, and each call
   * re-proves itself. Optional: other kinds never send it, and older daemons
   * strip it.
   */
  codex: z
    .object({
      thread_id: AGENT_REF,
      call_id: z.string().min(1).max(256),
      /** The adapter's parent: the codex process hosting the thread. */
      ppid: z.number().int().positive(),
      /**
       * The turn metadata's `thread_source`, as Codex sent it: the daemon
       * decides what it admits. Absent when Codex sent none (an app-server
       * thread started without threadSource, C26j).
       */
      thread_source: z.string().min(1).max(64).optional(),
      /**
       * Code mode (C27): `_meta.itemId`, the outer `exec` custom_tool_call's
       * item id, which the rollout has when the call is made; `call_id` is
       * then a fresh `exec-<uuid>` that it never has. Older daemons strip it.
       */
      item_id: z.string().min(1).max(256).optional(),
      /** Restricts this connection to the matching IPC request. */
      read_tool: CodexReadTool.optional(),
      /** The turn metadata's `turn_id`: a code-mode call must be in it. */
      turn_id: z.string().min(1).max(256).optional(),
    })
    .optional(),
  /**
   * #4110: T3 Code thread identity when a provider runtime runs inside T3 Code
   * (`T3CODE_THREAD_ID`). Optional: other kinds never send it.
   */
  t3code: z
    .object({
      thread_id: AGENT_REF,
      /** Underlying provider runtime (e.g. "claude-code", "codex", "pi", "antigravity"). */
      provider: z.string().min(1).max(64).optional(),
    })
    .optional(),
});
export type Hello = z.infer<typeof Hello>;

/**
 * The Codex `thread_source` values that mark a thread Codex spawned itself,
 * not the user's (codex-rs `ThreadSource`, all present in the 0.165 binary).
 * The adapter refuses them; the daemon decides from Codex's own state.
 */
export const SPAWNED_SOURCES: ReadonlySet<string> = CODEX_SPAWNED_SOURCES;

/** A tool call's request: its reply carries the agent's late-delivery notices. */
const optIn = { late: z.literal(true).optional() };

export const Send = z.object({
  ...base,
  ...optIn,
  type: z.literal("send"),
  to: BusNameSchema.refine(isWellFormed, WELL_FORMED),
  /** The target's namespace, for a global sender; forwarded as `to_namespace`. */
  namespace: WireNamespaceSchema.refine(isWellFormed, WELL_FORMED).optional(),
  /** #3539: optional sender-chosen key; supersedes earlier pending mail under the same key. */
  replace_key: ReplaceKeySchema.optional(),
  body: z
    .string()
    .min(1)
    .refine((b) => Buffer.byteLength(b, "utf8") <= MAX_BODY_BYTES, {
      message: `body exceeds ${MAX_BODY_BYTES} bytes`,
    })
    .refine(isWellFormed, WELL_FORMED),
});
export const List = z.object({ ...base, ...optIn, type: z.literal("list") });
/**
 * #3043: the habits the bus pushes at session start, as one short text. One
 * source: every adapter and extension asks the daemon rather than carrying a
 * copy, so what a session is told is what the running bus says.
 */
export const Habits = z.object({
  ...base,
  ...optIn,
  type: z.literal("habits"),
  /**
   * #3393: Codex's SessionStart hook (`oa-bus rules codex-hook`) passes the
   * thread's `session_id` from stdin so the daemon discovers and registers it
   * immediately before the first OA write (verified against lock + rollout).
   */
  codex_thread: AGENT_REF.optional(),
});
export type HabitsRequest = z.infer<typeof Habits>;
export const Self = z.object({
  ...base,
  ...optIn,
  type: z.literal("self"),
  /**
   * The `self` tool: also look up this agent's own roster row, for its status.
   * Costs a hub round trip, so internal lookups leave it out.
   */
  row: z.literal(true).optional(),
});
export const Fetch = z.object({
  ...base,
  ...optIn,
  type: z.literal("fetch"),
  msg_id: MsgIdSchema,
});
export const Ack = z.object({
  ...base,
  type: z.literal("ack"),
  msg_id: MsgIdSchema,
});

/** The agent's own status claim: the daemon sends it to the hub as a `status` frame. */
export const SetStatus = z.object({
  ...base,
  ...optIn,
  type: z.literal("set_status"),
  state: StatusStateSchema,
  label: StatusLabelSchema.optional(),
});
/**
 * The session was renamed (#1635): the new bus name, already a slug. Fire and
 * forget; the daemon tells the hub once and answers only a refusal.
 */
export const Rename = z.object({
  ...base,
  ...optIn,
  type: z.literal("rename"),
  name: z.string().min(1).max(64).refine(isWellFormed, WELL_FORMED),
  /** Pi observed a person choose this name. */
  name_chosen: z.literal(true).optional(),
});
/**
 * Follow, unfollow or list follows (#1317). The agent is the connection's
 * attested one and the member is the machine's: the frames name neither. The
 * daemon forwards them to the hub only when its hello_ok listed `follow`.
 */
export const Follow = z.object({
  ...base,
  ...optIn,
  type: z.literal("follow"),
  artifact: z.string().min(1).max(2048).refine(isWellFormed, WELL_FORMED),
  events: FollowEventsSchema.optional(),
});
export const Unfollow = z.object({
  ...base,
  ...optIn,
  type: z.literal("unfollow"),
  artifact: z.string().min(1).max(2048).refine(isWellFormed, WELL_FORMED),
  events: FollowEventsSchema.optional(),
});
export const Following = z.object({
  ...base,
  ...optIn,
  type: z.literal("following"),
});
/**
 * Ask that the role this agent holds reach more namespaces (#1346). The agent
 * is the connection's attested one: the frame names no session, role or
 * address. Answered by `reach_proposed`, or `error`.
 */
export const ProposeReach = z.object({
  ...base,
  ...optIn,
  type: z.literal("propose_reach"),
  namespaces: z.array(WireNamespaceSchema).min(1).max(REACH_PROPOSAL_MAX),
});
/**
 * A local CLI asking the daemon how it is (`oa-bus status`, `install`). No
 * hello: the socket is the user's own (0600). `cwd` picks the namespace.
 */
export const StatusRequest = z.object({
  ...base,
  ...clientVersion,
  type: z.literal("status"),
  cwd: z.string().min(1).max(4096).optional(),
  /** Desktop just enrolled this name. Only the daemon's private instance
   * file can supply the hub and credential. Older daemons ignore it. */
  attach_instance: z
    .string()
    .regex(/^[a-z0-9-]{1,32}$/)
    .optional(),
  /** What this client can decode (ADAPTER_CAPS); absent means none. */
  caps: z.array(z.string().max(32)).max(16).optional(),
  /** #4274: optional hex challenge nonce for authenticating a Windows named-pipe daemon probe. */
  nonce: z
    .string()
    .regex(/^[0-9a-f]{32,64}$/)
    .optional(),
});
export type StatusRequest = z.infer<typeof StatusRequest>;

/**
 * `oa-bus mcp-proof` telling the daemon a Claude process's proof hash (#1822).
 * No hello, like `status`: the socket is the user's own (0600). `pid` is the
 * Claude process the helper found; the daemon binds the hash only to a live
 * Claude record it attested for that pid.
 */
export const LinkProofRequest = z.object({
  ...base,
  type: z.literal("link_proof"),
  pid: z.number().int().positive(),
  hash: LinkProofHashSchema,
  /**
   * #2793 S4: the instance this proof is for (a local name). Absent means
   * main, so an older helper's frame is unchanged. The daemon binds it only on
   * that instance's hub, and only for a session homed there.
   */
  instance: z
    .string()
    .regex(/^[a-z0-9-]{1,32}$/)
    .optional(),
});
export type LinkProofRequest = z.infer<typeof LinkProofRequest>;

/**
 * #3363: harness hook or local helper telling the daemon a live agent is
 * waiting on a permission prompt (or cleared it with `waiting: null`).
 * No hello, like `link_proof`: the socket is the user's own (0600).
 * Agents cannot set this via `set_status`.
 */
export const SetWaitingRequest = z.strictObject({
  ...base,
  type: z.literal("set_waiting"),
  agent_ref: AGENT_REF,
  waiting: AgentWaitingInputSchema.nullable(),
  /**
   * #5704: Hook-process start time in epoch ms (never prompt content). Used by
   * the daemon to drop a late async clear that predates a newer permission wait.
   */
  at_ms: z.number().finite().nonnegative().optional(),
  /**
   * #5704: Optional monotonic Linux `/proc/self/stat` field 22 (`starttime`)
   * ticks of the hook process (same host/boot as the daemon). Stamped by the
   * kernel at fork() and immune to NTP jumps and Node startup delay.
   */
  start_ticks: z.string().regex(/^\d+$/).max(32).optional(),
});
export type SetWaitingRequest = z.infer<typeof SetWaitingRequest>;

/**
 * #4179: a harness hook telling the daemon a live agent's turn started or goes
 * on (`working`) or ended (`idle`). No hello, as `set_waiting`.
 */
export const SetTurnRequest = z.strictObject({
  ...base,
  type: z.literal("set_turn"),
  agent_ref: AGENT_REF,
  state: TurnStateSchema,
  /** Hook-process order metadata, as `set_waiting`. */
  at_ms: z.number().finite().nonnegative().optional(),
  start_ticks: z.string().regex(/^\d+$/).max(32).optional(),
});
export type SetTurnRequest = z.infer<typeof SetTurnRequest>;

/** Harnesses supported by terminal `oa-bus restore` and `oa-bus start` (#3530). */
export const RestorableKindSchema = z.enum(["claude-code", "codex", "pi"]);
export type RestorableKind = z.infer<typeof RestorableKindSchema>;

/** OpenCode and T3 Code launch names are persisted for reconnect, without offering terminal restore. */
export const StartableKindSchema = z.enum([
  ...RestorableKindSchema.options,
  "opencode",
  "t3code",
]);
export type StartableKind = z.infer<typeof StartableKindSchema>;

/**
 * #3530: local CLI (`oa-bus restore` / `oa-bus start`) asking the daemon for
 * live count, saved restorable sessions, and existing role names. No hello:
 * the socket is the user's own (0600), and no remote hub frame can trigger it.
 */
export const RestoreStateRequest = z.strictObject({
  ...base,
  type: z.literal("restore_state"),
  cwd: z.string().min(1).max(4096).optional(),
});
export type RestoreStateRequest = z.infer<typeof RestoreStateRequest>;

/**
 * #3530: local CLI registering a short-lived local launch handover before
 * opening a terminal tab for `"Start replacement"` or `oa-bus start`.
 */
export const RegisterLaunchRequest = z
  .strictObject({
    ...base,
    type: z.literal("register_launch"),
    mode: z.enum(["replace", "start"]),
    kind: StartableKindSchema,
    role_name: BusNameSchema.refine(isWellFormed, WELL_FORMED),
    cwd: z.string().min(1).max(4096),
    /** Required when `mode === "replace"`: the saved session ref to take over. */
    replaces_ref: AGENT_REF.optional(),
  })
  .refine(
    (r) => r.mode === "start" || (r.kind !== "opencode" && r.kind !== "t3code"),
  );
export type RegisterLaunchRequest = z.infer<typeof RegisterLaunchRequest>;

/**
 * #4110: local CLI releasing a pending launch reservation when the harness
 * launch fails so an immediate retry with the same role name is not blocked.
 */
export const CancelLaunchRequest = z.strictObject({
  ...base,
  type: z.literal("cancel_launch"),
  mode: z.enum(["replace", "start"]),
  kind: StartableKindSchema,
  role_name: BusNameSchema.refine(isWellFormed, WELL_FORMED),
  cwd: z.string().min(1).max(4096),
  replaces_ref: AGENT_REF.optional(),
});
export type CancelLaunchRequest = z.infer<typeof CancelLaunchRequest>;

/**
 * A harness adapter telling the daemon its root's proof hash on its own
 * hello'd link (#1856, `ADAPTER_CAPS.link`). It names no agent and no pid: the
 * daemon binds the hash to the agent this connection's hello attested, so a
 * link cannot speak for any other. Strict, so a frame that tries is refused.
 */
export const AdapterLinkProof = z
  .object({
    ...base,
    type: z.literal("link_proof"),
    hash: LinkProofHashSchema,
    /**
     * #3995: expected Open Artifacts instance origin (`https://host[:port]` or
     * loopback `http://`). When present, the daemon binds the proof ONLY if the
     * agent's lane hub origin matches `origin`; otherwise it replies
     * `bound: false` without binding on the wrong instance.
     */
    origin: z.string().min(1).max(256).optional(),
    instance: LinkProofRequest.shape.instance,
  })
  .strict();
export type AdapterLinkProof = z.infer<typeof AdapterLinkProof>;

/**
 * agy S3: the watcher could not hand `msg_id` to agy (`agentapi
 * send-message` failed). Nothing reached the session, so the daemon may try
 * again; a watcher answers each push with this or with `ack` (an ack means
 * agy said it took the message). `outcome: "unknown"`: an earlier hand-off
 * may have reached agy and agy's mailbox cannot say, so the watcher neither
 * sends it again nor calls it delivered; the receipt stays pending.
 */
export const AgyFailed = z.object({
  ...base,
  type: z.literal("agy_failed"),
  msg_id: MsgIdSchema,
  outcome: z.literal("unknown").optional(),
});

export const AdapterFrame = z.discriminatedUnion("type", [
  Hello,
  Send,
  List,
  Self,
  Fetch,
  Ack,
  SetStatus,
  Rename,
  Follow,
  Unfollow,
  Following,
  ProposeReach,
  Habits,
  AdapterLinkProof,
  AgyFailed,
]);
export type AdapterFrame = z.infer<typeof AdapterFrame>;

/**
 * A config file the daemon refused or noted (#1527). `reason` completes
 * "<file> …"; `fix` is the exact step. `pending` (#1525): a namespace waiting for approval.
 */
export const ConfigFile = z.object({
  file: z.string(),
  /** `pending` (#1525) goes only to clients that listed ADAPTER_CAPS.pending. */
  state: z.enum(["refused", "noted", "pending"]),
  reason: z.string(),
  fix: z.string(),
});
export type ConfigFile = z.infer<typeof ConfigFile>;

/** Where a namespace came from (#1570): an approved `.oa-bus.json`, the git remote, the git folder's name, or the cwd's. */
export const NamespaceSource = z.enum(["config", "git", "dir", "cwd"]);

export const AgentInfo = z.object({
  name: z.string(),
  namespace: z.string(),
  /** `self` only (#1570). */
  namespace_source: NamespaceSource.optional(),
  role: SelfRoleSchema,
  /** Codex self: local delivery attempts awaiting a turn; excludes mail still at the hub. */
  codex_pending_local: z.number().int().nonnegative().optional(),
  kind: KIND_TOKEN,
  /** `state === "live"`; kept for older adapters. */
  live: z.boolean(),
  /**
   * Roster entries only: `queued` means the agent's machine is disconnected;
   * `away` (#1295) means it is closed and its mailbox is kept, with `since`.
   */
  state: z.enum(["live", "queued", "away"]).optional(),
  /** When an `away` agent closed. */
  since: IsoTimeSchema.optional(),
  /** #2029: mail pending to an `away` agent, capped at 100. */
  waiting: z.number().int().min(1).max(100).optional(),
  global: z.boolean(),
  name_chosen: z.boolean().optional(),
  /** The agent's machine (B13); absent when the hub is older. */
  machine_label: MachineLabelSchema.optional(),
  /** The agent's own status claim, from the hub. */
  status: StatusStateSchema.optional(),
  status_label: StatusLabelSchema.optional(),
  status_at: IsoTimeSchema.optional(),
  /** #3363: daemon-set waiting state, separate from `status` and from away `waiting` count. */
  waiting_permission: AgentWaitingSchema.optional(),
  /** `self` with `row` only: config files refused or noted. Older adapters ignore it. */
  config_files: z.array(ConfigFile).optional(),
  /** `self` only (#2759): when the owner's quiet hours end, ISO UTC, while they last. */
  owner_away_until: z.string().max(40).optional(),
  /**
   * `self` with `row` only (#3289): why a Claude Code session still cannot
   * link to its Open Artifacts MCP connection, and what to do.
   */
  link_issue: z
    .object({
      reason: z.string().min(1).max(200),
      action: z.string().min(1).max(300),
    })
    .optional(),
});

export const Welcome = z.object({
  ...base,
  type: z.literal("welcome"),
  agent_ref: AGENT_REF,
  bus_name: z.string(),
  namespace: z.string(),
  global: z.boolean(),
  /** What this daemon accepts (ADAPTER_CAPS), only for an adapter that listed `rename` or `follow`. */
  caps: z.array(z.string().max(32)).max(16).optional(),
  /** #1608: pi-like kinds only. Echo it in every later hello for this ref. */
  bind_token: z.string().min(16).max(128).optional(),
});
export const Receipt = z.object({
  ...base,
  type: z.literal("receipt"),
  msg_id: z.string(),
  state: z.enum(["pending", "delivered", "expired", "refused"]),
  reason: ReceiptReasonSchema.optional(),
  /** #1295 / #3539: why a pending receipt is queued (`away`, `offline`, or `active_turn`). */
  queued: QueuedReasonSchema.optional(),
  /** #1295: when the recipient went away or offline (ISO time). */
  since: IsoTimeSchema.optional(),
  /**
   * The daemon answered for a send it holds for resend (C16): `msg_id` is its
   * frame id, not a hub msg_id, so never show it or `fetch` it.
   */
  held: z.literal(true).optional(),
  /** The daemon's own copy for this result: shown as-is, never as an error. */
  text: z.string().min(1).optional(),
  ...late,
});
export const Roster = z.object({
  ...base,
  type: z.literal("roster"),
  agents: z.array(AgentInfo),
  self_role: SelfRoleSchema,
  ...late,
});
export const Agent = z.object({
  ...base,
  type: z.literal("agent"),
  agent: AgentInfo.nullable(),
  ...late,
});
/** set_status was taken; the hub answers nothing on success. */
export const StatusSet = z.object({
  ...base,
  type: z.literal("status_set"),
  /** An earlier status the hub refused, or that never reached it: show it with this result. */
  earlier: z.object({ code: z.string(), message: z.string() }).optional(),
  ...late,
});
/** One followed artifact, as the hub lists it. */
const FollowEntry = z.object({
  artifact_id: z.string(),
  url: z.string(),
  followed_at: z.string(),
});
/** The reply to `follow`. */
export const Followed = z.object({
  ...base,
  type: z.literal("followed"),
  ...FollowEntry.shape,
  ...late,
});
/** The reply to `unfollow`. */
export const Unfollowed = z.object({
  ...base,
  type: z.literal("unfollowed"),
  removed: z.boolean(),
  ...late,
});
/** The reply to `following`, newest first. */
export const Follows = z.object({
  ...base,
  type: z.literal("follows"),
  follows: z.array(FollowEntry),
  ...late,
});
/** The reply to `propose_reach`: the one-time link for the member, and when it expires. */
export const ReachProposed = z.object({
  ...base,
  type: z.literal("reach_proposed"),
  confirm_url: z.string(),
  expires_at: z.string(),
  ...late,
});
export const Body = z.object({
  ...base,
  type: z.literal("body"),
  msg_id: z.string(),
  body: z.string(),
  ...late,
});
export const Deliver = z
  .object({
    ...base,
    type: z.literal("deliver"),
    msg_id: z.string(),
    from_name: z.string(),
    namespace: z.string(),
    body: z.string().optional(),
    notice: z.object({ size: z.number(), msg_id: z.string() }).optional(),
    /** #2768: a server notice's structured fields, as data beside the body. */
    meta: z.object(NoticeMetaSchema.shape).optional(),
    /** #3539: when the message was sent (ISO time), for age-stamping delayed deliveries. */
    sent_at: IsoTimeSchema.optional(),
  })
  .refine((d) => (d.body === undefined) !== (d.notice === undefined), {
    message: "deliver needs exactly one of body or notice",
  });
/**
 * agy S3: one bus message for the watcher to hand to agy with `agentapi
 * send-message <conversation_id> <text>`. `text` is the framed message, as
 * every harness reads a peer's (header, then the body as data); the watcher
 * passes it as one argument and never reads it.
 */
export const AgyDeliver = z.object({
  ...base,
  type: z.literal("agy_deliver"),
  msg_id: MsgIdSchema,
  conversation_id: AGENT_REF,
  text: z.string().min(1),
});
/** A short local notice from Open Artifacts bus (the sender's mail expired or was refused); never a message. */
export const Notice = z.object({
  ...base,
  type: z.literal("notice"),
  text: z.string().min(1),
  /** The message the notice is about. */
  msg_id: z.string().optional(),
});
export const ErrorFrame = z.object({
  ...base,
  type: z.literal("error"),
  code: z.string(),
  message: z.string(),
  /** Only the calling session's folder and local aliases. Older adapters read message. */
  unmapped: z
    .object({
      cwd: z.string(),
      instances: z.array(z.string().regex(/^[a-z0-9-]{1,32}$/)),
    })
    .optional(),
  ...late,
});

export const StatusReply = z.object({
  ...base,
  type: z.literal("status"),
  pid: z.number().int().positive(),
  version: z.string(),
  label: z.string(),
  /** Non-secret identity used by Desktop when attaching to an existing daemon. */
  machine_id: z.string().optional(),
  hub: z.enum(["connected", "connecting"]),
  /** Why the hub link is down: a Node error code, `timeout` or `HTTP 502`. */
  hub_error: z.string().optional(),
  /** The link has been open at least once since the daemon started. Older daemons omit it. */
  hub_ever: z.boolean().optional(),
  /** Ms epoch of the last drop, while the link is down after being up. Older daemons omit it. */
  hub_since: z.number().optional(),
  /** The hub's `server_version` from its last `hello_ok`. Absent before one, and from older daemons. */
  hub_version: z.string().optional(),
  /** The owner's quiet hours end (ISO UTC), only while they last (#2759). Older daemons omit it. */
  owner_away_until: z.string().max(40).optional(),
  /** This daemon takes `link_proof` (#1822). Older daemons omit it. */
  link: z.boolean().optional(),
  /** The namespace `cwd` resolves to, when the request named one. */
  namespace: z.string().optional(),
  /** One roster per namespace: this machine's sessions', or only `cwd`'s. */
  namespaces: z.array(
    z.object({
      namespace: z.string(),
      /** Where it came from (#1570); absent from older daemons. */
      source: NamespaceSource.optional(),
      agents: z.array(
        z.object({
          name: z.string(),
          kind: KIND_TOKEN,
          name_chosen: z.boolean().optional(),
          /** Empty when the hub does not say which machine. */
          machine: z.string(),
          state: z.enum(["live", "queued"]),
          status: StatusStateSchema.optional(),
          status_label: StatusLabelSchema.optional(),
          status_at: IsoTimeSchema.optional(),
          /** #3363: daemon-set waiting state, separate from self-reported status. */
          waiting: AgentWaitingSchema.optional(),
        }),
      ),
    }),
  ),
  /** Local live Codex writers outside the managed daemon. */
  codex_in_process: z.array(z.string()).optional(),
  /** Config files refused or noted (#1527). Absent from older daemons, and when there are none. */
  config_files: z.array(ConfigFile).optional(),
  /**
   * #2793: one row per instance link, only while the daemon runs more than
   * one. `agents` counts the live sessions registered on that hub.
   */
  instances: z
    .array(
      z.object({
        name: z.string().max(64),
        machine_id: z.string().max(64).optional(),
        link: z.enum(["connected", "not_connected"]),
        revoked: z.boolean(),
        agents: z.number().int().min(0),
        /** #2793 S3b: guest sessions on this instance (their names there); absent from an older daemon. */
        guests: z
          .array(z.object({ name: z.string().max(256) }))
          .max(64)
          .optional(),
      }),
    )
    .max(64)
    .optional(),
  /**
   * #2688: each live Claude session and whether its `mcp-proof` helper linked it.
   * Names, folders and cause codes only; never a proof, a hash or a header.
   * Absent from older daemons.
   */
  claude_sessions: z
    .array(
      z.object({
        name: z.string(),
        cwd: z.string(),
        /** `linked`, `unlinked`, or `starting` (seen only moments ago, so its helper may not have run yet). Strings, so a newer daemon's new value still parses. */
        state: z.string(),
        /** Why an `unlinked` session is: the helper never called, or its proof expired or was refused. */
        cause: z.string().optional(),
        /** #6213: session's active bus lane/origin vs requested target instance/origin when known. */
        active_instance: z.string().max(64).optional(),
        active_origin: z.string().max(256).optional(),
        target_instance: z.string().max(64).optional(),
        target_origin: z.string().max(256).optional(),
        /** #3593: the session's process. Never a proof, a hash or a header. */
        pid: z.number().optional(),
        /** #3593: when the session last took a proof (ms since epoch). */
        linked_at: z.number().optional(),
      }),
    )
    .optional(),
  /** #2688: the daemon's recent `mcp-proof` calls that could not bind a session, newest last (a few). */
  unbound_proofs: z
    .array(
      z.object({
        at: z.number(),
        cause: z.string(),
        /** #3593: the process whose proof attempt failed. */
        pid: z.number().optional(),
        /** #6213: session's active bus lane/origin vs requested target instance/origin when known. */
        active_instance: z.string().max(64).optional(),
        active_origin: z.string().max(256).optional(),
        target_instance: z.string().max(64).optional(),
        target_origin: z.string().max(256).optional(),
      }),
    )
    .optional(),
  /** Messages sent from this machine the hub delivered after the 5 s window, within the last hour. */
  late: z
    .array(
      z.object({
        from: z.string(),
        to: z.string(),
        /** `excerptOf` the body; absent when unknown. */
        excerpt: z.string().optional(),
        /** When it was delivered, ms since the epoch. */
        at: z.number(),
        /** Delivery delay in ms (deliveredAt - sentAt); absent from older daemons (#3328 S2). */
        delay_ms: z.number().int().nonnegative().optional(),
      }),
    )
    .optional(),
  /**
   * #3880: set when `fs.watch` failed with EMFILE or ENOSPC and the daemon fell
   * back to polling. Absent from older daemons and when native watching works.
   */
  watch_fallback: z
    .object({
      code: z.enum(["EMFILE", "ENOSPC"]),
      path: z.string().optional(),
    })
    .optional(),
  /** #4274: HMAC-SHA256(pipeSecret, "oa-bus-status:" + nonce) proving the listener owns pipe-secret. */
  proof: z
    .string()
    .regex(/^[0-9a-f]{64}$/)
    .optional(),
});
export type StatusReply = z.infer<typeof StatusReply>;

const LOOPBACK_ORIGINS = new Set(["localhost", "127.0.0.1", "[::1]"]);

/**
 * #6213: validates and canonicalizes an Open Artifacts instance origin before
 * recording or exposing it in `link_proofed`, `status`, `doctor`, or MCP error
 * responses. Accepts only `https://host[:port]` or loopback
 * `http://(localhost|127.0.0.1|[::1])[:port]` with no credentials, path,
 * trailing slash, query, fragment, whitespace, or control characters.
 */
export function validatedInstanceOrigin(
  raw: string | undefined,
): string | undefined {
  if (raw === undefined || raw.length === 0 || raw.length > 256)
    return undefined;
  for (let i = 0; i < raw.length; i += 1) {
    const c = raw.charCodeAt(i);
    if (c <= 0x20 || (c >= 0x7f && c <= 0x9f) || c === 0x2028 || c === 0x2029)
      return undefined;
  }
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    return undefined;
  }
  const local = u.protocol === "http:" && LOOPBACK_ORIGINS.has(u.hostname);
  if (u.protocol !== "https:" && !local) return undefined;
  if (u.username || u.password) return undefined;
  if (u.pathname !== "/" || raw.endsWith("/") || u.search || u.hash)
    return undefined;
  if (u.origin === "null" || u.origin.length > 256) return undefined;
  return u.origin;
}

/** The reply to `link_proof` (either form): whether a live record took the hash. */
export const LinkProofed = z.object({
  ...base,
  type: z.literal("link_proofed"),
  bound: z.boolean(),
  /** #3289 / #3290: why `bound` is false (e.g. `no_process_start`, `process_mismatch`, `wrong_instance`, `not_added`, `revoked`). Absent from older daemons. */
  reason: z.string().max(64).optional(),
  /** #6213: session's active bus lane name, when refused due to instance mismatch/not_added/revoked. */
  active_instance: z.string().max(64).optional(),
  /** #6213: session's active bus lane hub origin, when refused due to instance mismatch/not_added/revoked. */
  active_origin: z.string().max(256).optional(),
  /** #6213: requested target instance name, when known. */
  target_instance: z.string().max(64).optional(),
  /** #6213: requested target instance origin, when known. */
  target_origin: z.string().max(256).optional(),
});

/** The reply to `set_waiting` (#3363): whether a live agent's waiting state was forwarded. */
export const WaitingSet = z.object({
  ...base,
  type: z.literal("waiting_set"),
  applied: z.boolean(),
});

/** The reply to `set_turn` (#4179): whether a live agent's turn state was taken. */
export const TurnSet = z.object({
  ...base,
  type: z.literal("turn_set"),
  applied: z.boolean(),
});

/** The reply to `habits`: the rules, or null when this install opted out. */
export const HabitsReply = z.object({
  ...base,
  type: z.literal("habits"),
  rules: z.string().nullable(),
});

/** One saved session from this machine that can be restored (#3530). */
export const SavedSessionInfo = z.strictObject({
  ref: AGENT_REF,
  kind: RestorableKindSchema,
  name: z.string().min(1).max(64),
  cwd: z.string().min(1).max(4096),
  namespace: z.string().min(1).max(256),
  global: z.boolean(),
  instance: z
    .string()
    .regex(/^[a-z0-9-]{1,32}$/)
    .optional(),
  name_chosen: z.boolean().optional(),
  saved_at: z.number().int().nonnegative(),
});
export type SavedSessionInfo = z.infer<typeof SavedSessionInfo>;

/** The reply to `restore_state` (#3530). */
export const RestoreStateReply = z.strictObject({
  ...base,
  type: z.literal("restore_state"),
  machine: z.string(),
  running: z.number().int().nonnegative(),
  saved: z.array(SavedSessionInfo),
  existing_names: z.array(
    z.strictObject({
      name: z.string().min(1).max(64),
      namespace: z.string().min(1).max(256),
      global: z.boolean(),
    }),
  ),
  cwd_namespace: z.string().min(1).max(256).optional(),
  cwd_global: z.boolean().optional(),
});
export type RestoreStateReply = z.infer<typeof RestoreStateReply>;

/** The reply to `register_launch` (#3530). */
export const LaunchRegisteredReply = z.strictObject({
  ...base,
  type: z.literal("launch_registered"),
  ok: z.boolean(),
  reason: z.enum(["role_exists", "bad_cwd", "missing_replaces"]).optional(),
});
export type LaunchRegisteredReply = z.infer<typeof LaunchRegisteredReply>;

/** The reply to `cancel_launch` (#4110). */
export const LaunchCanceledReply = z.strictObject({
  ...base,
  type: z.literal("launch_canceled"),
  removed: z.boolean(),
});
export type LaunchCanceledReply = z.infer<typeof LaunchCanceledReply>;

export const DaemonFrame = z.discriminatedUnion("type", [
  LinkProofed,
  WaitingSet,
  TurnSet,
  Welcome,
  Receipt,
  Roster,
  Agent,
  Body,
  Deliver,
  AgyDeliver,
  Notice,
  ErrorFrame,
  StatusReply,
  StatusSet,
  Followed,
  Unfollowed,
  Follows,
  ReachProposed,
  HabitsReply,
  RestoreStateReply,
  LaunchRegisteredReply,
  LaunchCanceledReply,
]);
export type DaemonFrame = z.infer<typeof DaemonFrame>;
