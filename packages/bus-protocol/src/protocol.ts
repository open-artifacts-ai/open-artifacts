import { z } from "zod";
import { CapsSchema, LEGACY_MAX_CAPS, MAX_NEGOTIATED_CAPS } from "./caps.ts";
import { IdSchema, newId } from "./ids.ts";
import { AgentKindSchema, KindTokenSchema } from "./kinds.ts";
import { LIMITS, utf8Exceeds } from "./limits.ts";
import {
  LocalStdioRequestFields,
  LocalStdioResponseFields,
  localStdioRequestValid,
  localStdioResponseValid,
} from "./local-stdio.ts";
import { INSTANCE_SENDER_NAME } from "./meta.ts";
import { BusNameSchema } from "./names.ts";
import { WireNamespaceSchema } from "./namespace.ts";
import {
  MsgIdSchema,
  ReplaceKeySchema,
  receiptReasonMatchesState,
  receiptShape,
} from "./receipts.ts";
import { AgentRefSchema, MachineLabelSchema } from "./refs.ts";
import { FormerNamesSchema, NameKindSchema } from "./rename.ts";
import {
  AgentWaitingInputSchema,
  AgentWaitingSchema,
  IsoTimeSchema,
  StatusLabelSchema,
  StatusStateSchema,
  TurnStateSchema,
} from "./status.ts";

export const PROTOCOL_VERSION = 1;

/** Bare-string keepalive, never a frame: the daemon sends PING, the hub auto-answers PONG. */
export const PING = "ping";
export const PONG = "pong";

/**
 * `String.prototype.isWellFormed` (ES2024; Node 20+ and Workers). Typed here
 * because the package compiles against lib ES2022.
 */
const isWellFormed = (s: string): boolean =>
  (s as string & { isWellFormed(): boolean }).isWellFormed();

/**
 * Free text: a string with no lone surrogates. A lone surrogate survives
 * `JSON.parse` (as `\ud800`) but is not valid UTF-8, so forwarding it kills
 * the recipient's WebSocket (`WS_ERR_INVALID_UTF8`). Only needed on free-form
 * fields: bus names, namespaces, refs and enums are ASCII-only by regex, and
 * `MachineLabelSchema` already rejects `\p{Cs}`.
 */
const WellFormedText = z
  .string()
  .refine(isWellFormed, "not well-formed Unicode");

const FrameIdSchema = z.string().regex(/^[A-Za-z0-9_-]{1,64}$/);
const base = { v: z.literal(1), id: FrameIdSchema } as const;

/** One JSON object per WebSocket message. Bodies are capped in UTF-8 bytes. */
const BodySchema = WellFormedText.refine(
  (s) => !utf8Exceeds(s, LIMITS.maxMessageBytes),
  "body too large",
);
const InlineBodySchema = WellFormedText.refine(
  (s) => !utf8Exceeds(s, LIMITS.inlineBodyBytes),
  "inline body too large",
);
const distinct = (a: string[]) => new Set(a).size === a.length;

const Hello = z.strictObject({
  ...base,
  type: z.literal("hello"),
  machine_label: MachineLabelSchema,
  client_version: WellFormedText.pipe(z.string().min(1).max(64)),
  /**
   * Capability tokens (`BUS_CAPS`, caps.ts): the hub gates new fields on
   * them, e.g. roster `former_names` on `rename`. Unknown tokens are ignored.
   * A hub decoder older than this field refuses a hello carrying it (client
   * frames are strict), so a client sends it only to hubs that accept it.
   */
  caps: CapsSchema.optional(),
});

const AgentUp = z.strictObject({
  ...base,
  type: z.literal("agent_up"),
  agent_ref: AgentRefSchema,
  kind: AgentKindSchema,
  proposed_name: WellFormedText.pipe(z.string().max(256)),
  namespace: WireNamespaceSchema,
  global: z.boolean(),
  /**
   * Whose name `proposed_name` is (#393). Absent means `chosen`. A hub
   * decoder older than this field refuses the unknown key, so a client sends
   * it only to hubs that accept it.
   */
  name_kind: NameKindSchema.optional(),
  /**
   * #2311: the harness says a user or a peer named this session, so the name
   * is never treated as a harness default (not expired, not hidden as
   * unnamed). Sent only to a hub that listed `BUS_CAPS.nameChosen`.
   */
  name_chosen: z.literal(true).optional(),
  session_name: BusNameSchema.optional(),
  /**
   * #1295: the agent_ref this one takes over from, after a /clear: the same
   * live process now reports a new session. The hub honours it only for a
   * socket whose hello listed `BUS_CAPS.mailbox`, when the old ref is an
   * agent of the same machine; the new ref then inherits the old address
   * (name, former names) and its pending mail, instead of `<name>-2`. A hub
   * decoder older than this field refuses the key, so a client sends it only
   * after `hello_ok.caps` listed `mailbox`.
   */
  replaces: AgentRefSchema.optional(),
});

const AgentDown = z.strictObject({
  ...base,
  type: z.literal("agent_down"),
  agent_ref: AgentRefSchema,
});

/**
 * `open` is every session the client holds live on this link; the hub ends any
 * live row of the machine not in `open`.
 */
const Sessions = z
  .strictObject({
    ...base,
    type: z.literal("sessions"),
    open: z.array(AgentRefSchema).max(LIMITS.maxRosterAgents),
    closed: z.array(AgentRefSchema).max(LIMITS.maxRosterAgents),
    /**
     * #3208 (`BUS_CAPS.sessionsGone`): refs of closed sessions that will never
     * reopen (a subset of `closed`). The hub expires their pending mail as
     * `recipient_closed` and drops their away reservations. Sent only after
     * `hello_ok.caps` listed `sessions_gone` (older hubs refuse the key).
     */
    gone: z.array(AgentRefSchema).max(LIMITS.maxRosterAgents).optional(),
  })
  .refine((f) => {
    if (!distinct(f.open) || !distinct(f.closed)) return false;
    const open = new Set(f.open);
    if (f.closed.some((r) => open.has(r))) return false;
    if (f.gone !== undefined) {
      if (!distinct(f.gone)) return false;
      const closed = new Set(f.closed);
      if (f.gone.some((r) => !closed.has(r))) return false;
    }
    return true;
  }, "duplicate, overlapping, or unclosed gone session refs");

/**
 * `to_namespace` names the target only; it never affects the sender's
 * identity, which the daemon attests via `from_ref`. A global sender may
 * target any namespace. A non-global sender may set `to_namespace` to its own
 * (an allowed no-op), or to another namespace ONLY when the name resolves
 * there to a global agent whose home namespace it is; anything else is
 * refused `other_namespace`. The refusal is identical whether or not a
 * non-global agent of that name exists in that namespace, so it cannot be
 * used to probe for existence.
 *
 * Hub resolution:
 * - non-global sender, no `to_namespace`: its own namespace first, then
 *   global agents; a name found in neither is `unknown_agent` even if it is
 *   live in another namespace (other namespaces are invisible). Only an
 *   explicit `to_namespace` is ever refused `other_namespace`.
 * - global sender with `to_namespace`: the name in that namespace.
 * - global sender without it: a global target, or a name matching in exactly
 *   one namespace, resolves; a name matching in two or more is refused
 *   `ambiguous`. Global names are unique, so a global target is never
 *   ambiguous.
 */
const Send = z.strictObject({
  ...base,
  type: z.literal("send"),
  from_ref: AgentRefSchema,
  to_name: BusNameSchema,
  to_namespace: WireNamespaceSchema.optional(),
  /**
   * A reply to one agent: the `from_id` of the mail it answers. The hub
   * delivers only when `to_name` still resolves to that agent; otherwise it
   * refuses `agent_gone`, so an answer never reaches whoever took the name.
   */
  to_id: IdSchema.optional(),
  /**
   * #3539 (`BUS_CAPS.deliveryMeta`): optional sender-chosen key; supersedes
   * earlier pending mail from this sender to the same recipient with the same
   * key. Sent only to hubs that listed `BUS_CAPS.deliveryMeta`.
   */
  replace_key: ReplaceKeySchema.optional(),
  body: BodySchema,
});

const Ack = z.strictObject({
  ...base,
  type: z.literal("ack"),
  msg_id: MsgIdSchema,
});

/**
 * #3539 (`BUS_CAPS.deliveryMeta`): the recipient session is live and accepted
 * the mail into an active turn queue (e.g. Codex `turn/steer`), so it is not
 * yet delivered (idle-started) and not offline. The hub relays a non-final
 * `receipt_update` (`state: "pending", queued: "active_turn"`) to a capable
 * sender socket; the later `ack` still settles the receipt as `delivered`.
 */
const DeliverQueued = z.strictObject({
  ...base,
  type: z.literal("deliver_queued"),
  msg_id: MsgIdSchema,
  reason: z.literal("active_turn"),
});

/**
 * The harness did not take the message (Claude `peer_message_status`, a failed
 * prompt, a dead session). `held` is not a refusal: the daemon sends nothing
 * and keeps waiting. `reason` is fixed to `closed` — the spec's pinned refusal
 * reason for "the session could not take it".
 */
const Refuse = z.strictObject({
  ...base,
  type: z.literal("refuse"),
  msg_id: MsgIdSchema,
  reason: z.literal("closed"),
  detail: z.enum(["denied", "refused", "expired", "dropped"]),
});
const List = z.strictObject({
  ...base,
  type: z.literal("list"),
  from_ref: AgentRefSchema,
});
const Fetch = z.strictObject({
  ...base,
  type: z.literal("fetch"),
  from_ref: AgentRefSchema,
  msg_id: MsgIdSchema,
});

/** Self-reported status. Fire and forget: no reply on success. */
const Status = z.strictObject({
  ...base,
  type: z.literal("status"),
  from_ref: AgentRefSchema,
  state: StatusStateSchema,
  label: StatusLabelSchema.optional(),
});

/**
 * Daemon-set waiting state (#3363, `BUS_CAPS.waitingPermission`). Separate
 * from self-reported `status`; never writable by an agent via `set_status`.
 * `waiting: null` clears it. Fire and forget: no reply on success.
 */
const AgentWaitingFrame = z.strictObject({
  ...base,
  type: z.literal("agent_waiting"),
  from_ref: AgentRefSchema,
  waiting: AgentWaitingInputSchema.nullable(),
});

/**
 * #4179 (`BUS_CAPS.turnState`): a harness hook saw this agent's turn start or
 * keep going (`working`), or end (`idle`). Separate from self-reported
 * `status`, whose label it never writes. Fire and forget: no reply.
 */
const AgentTurnFrame = z.strictObject({
  ...base,
  type: z.literal("agent_turn"),
  from_ref: AgentRefSchema,
  state: TurnStateSchema,
});

/**
 * Rename a live agent (#393). Answered by `renamed`, or `error`
 * (`not_registered`, `rate_limited` with RENAME_MESSAGES.rate or .room, `bad_frame`).
 * The hub names the agent as for `agent_up`, de-collided the same way. A hub
 * decoder older than this frame refuses it.
 */
const Rename = z.strictObject({
  ...base,
  type: z.literal("rename"),
  agent_ref: AgentRefSchema,
  proposed_name: WellFormedText.pipe(z.string().min(1).max(256)),
  /** A tool rename is `chosen`; a harness reverting to its fallback is `default`. Absent means `chosen`. */
  name_kind: NameKindSchema.optional(),
  /**
   * #3143: true when a person chose the name. A different name without
   * this marker clears the session's person-chosen flag. Sent to a hub advertising
   * `BUS_CAPS.nameChosen`.
   */
  name_chosen: z.boolean().optional(),
});

/** An explicit decision subscription is independent of page edits and comments.
 * Keep the original frame and response shapes for ordinary follows. */
export const FollowEventsSchema = z.tuple([z.literal("ask_answered")]);
export type FollowEvents = z.infer<typeof FollowEventsSchema>;

/**
 * What a follow names: a page id/URL, typed scope or GitHub target. The
 * hub passes it to the follows service, which parses it; it never carries an
 * address (the hub takes that from the registered agent, #1317).
 */
const FollowRefSchema = WellFormedText.pipe(z.string().min(1).max(2048));

/**
 * Follow an artifact as the agent `from_ref` (#1317, `BUS_CAPS.follow`).
 * Answered by `followed`, or `error` (`not_found`, `follow_limit`,
 * `not_registered`, `bad_frame`, `internal`). Following again is a no-op.
 */
const Follow = z.strictObject({
  ...base,
  type: z.literal("follow"),
  from_ref: AgentRefSchema,
  artifact: FollowRefSchema,
  events: FollowEventsSchema.optional(),
});

/** Stop following. Answered by `unfollowed`, or `error`. */
const Unfollow = z.strictObject({
  ...base,
  type: z.literal("unfollow"),
  from_ref: AgentRefSchema,
  artifact: FollowRefSchema,
  events: FollowEventsSchema.optional(),
});

/** The agent's own follows. Answered by `follows`, or `error`. */
const Following = z.strictObject({
  ...base,
  type: z.literal("following"),
  from_ref: AgentRefSchema,
});

/**
 * The header a session's /mcp requests carry its link proof in (#1822), and
 * the strict shape of that proof: 43 base64url characters (32 random bytes).
 * Anything else is treated as no proof.
 */
export const LINK_PROOF_HEADER = "X-OA-Agent-Proof-Token";
/**
 * #3290: non-secret header `oa-bus mcp-proof` sends instead of a proof when the
 * local bus daemon matched a live Claude session but could not bind or stash a
 * proof for this instance (unknown/not-added or revoked). Lets the server tell
 * a bus session why linking failed while keeping genuine non-bus users silent.
 */
export const LINK_WHY_HEADER = "X-OA-Agent-Link-Why";
export const LINK_WHY_VALUES = ["not_added", "revoked"] as const;
export const LinkProofReasonSchema = z.enum(LINK_WHY_VALUES);
export type LinkProofReason = z.infer<typeof LinkProofReasonSchema>;
/**
 * #3995: non-secret header `oa-bus mcp-artifacts` sends when it identified a
 * linkable interactive harness session (`claude-code`, `antigravity`,
 * `freehand`, `codex`) so the server can scope `must-link` per
 * `machine:<id>:<kind>` without locking out unrelated unlinked harnesses or
 * headless callers on the same machine. Stripped before MCP handlers run.
 */
export const LINK_KIND_HEADER = "X-OA-Agent-Link-Kind";
/** #1856: the reserved tool argument harnesses that cannot set a header carry the proof in. */
export const LINK_PROOF_ARG = "_oa_agent_proof";
export const LinkProofSchema = z.string().regex(/^[A-Za-z0-9_-]{43}$/);

/** The sha256 hex of a proof: 64 lowercase hex characters. */
export const LinkProofHashSchema = z.string().regex(/^[0-9a-f]{64}$/);

/**
 * Bind a proof to the agent `agent_ref` (#1822, `BUS_CAPS.link`). Only for an
 * agent this socket registered. The hub keeps the hash on the agent row until
 * the session closes; a new bind replaces it. Answered by `link_bound`, or
 * `error` (`not_registered`, `bad_frame`).
 */
const LinkBind = z.strictObject({
  ...base,
  type: z.literal("link_bind"),
  agent_ref: AgentRefSchema,
  hash: LinkProofHashSchema,
});

const LinkBound = z.strictObject({
  ...base,
  type: z.literal("link_bound"),
});

/**
 * #2793 S3b (`BUS_CAPS.guest`): a Claude Code session homed on another
 * instance uses this instance's tools, so it is registered here as a GUEST.
 * Only the name and the kind: no address, folder, namespace, global flag or
 * role. The hub keeps it apart from every roster; a guest is reached only by
 * the three structured deliveries (`meta.guest`). Answered by `agent_ok`.
 */
const GuestUp = z.strictObject({
  ...base,
  type: z.literal("guest_up"),
  agent_ref: AgentRefSchema,
  kind: z.literal("claude-code"),
  proposed_name: WellFormedText.pipe(z.string().min(1).max(256)),
});

/** The guest's session ended (or the person removed the instance). No answer. */
const GuestDown = z.strictObject({
  ...base,
  type: z.literal("guest_down"),
  agent_ref: AgentRefSchema,
});

/**
 * A tools/call carried a proof this hub resolves to no session
 * (`BUS_CAPS.guest`). Sent only to the daemons of the member whose credential
 * made the call. The hash only; the daemon matches it against what it holds
 * for this instance.
 */
const ProofSeen = z.strictObject({
  ...base,
  type: z.literal("proof_seen"),
  hash: LinkProofHashSchema,
});

/**
 * #3108: a Codex thread id (a UUID, as Codex mints it). Hostile input: the
 * daemon builds no path and does no lookup before this matches.
 */
export const CodexThreadIdSchema = z
  .string()
  .regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
/** A code-mode call id: `exec-<uuid>`, one per call an exec makes. */
export const CodexExecCallIdSchema = z
  .string()
  .regex(/^exec-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
/** A direct function call's id, as the Responses API mints it. */
export const CodexDirectCallIdSchema = z
  .string()
  .regex(/^call_[A-Za-z0-9]{8,64}$/);
/** A code-mode exec's item id (`ctc_<hex>`). */
export const CodexItemIdSchema = z.string().regex(/^ctc_[0-9a-f]{16,96}$/);
/** An MCP tool name as Open Artifacts names its tools. */
export const CodexToolNameSchema = z.string().regex(/^[a-z][a-z0-9_]{0,63}$/);

/**
 * #3108 (`BUS_CAPS.codexCheck`): a /mcp tools/call signed in as this member
 * carried no proof but named a Codex thread and call. The daemon says whether
 * that exact call is open in a live Codex thread it holds. `direct`: a plain
 * function_call, bound by tool name and the sha256 of its canonical
 * arguments. `code`: a call inside a code-mode exec, bound by the open exec's
 * item id and the literal tool name in its script. Never logged by the hub.
 * Answered by `codex_call_checked` with `re` set to this frame's id.
 */
const CodexCallCheck = z.strictObject({
  ...base,
  type: z.literal("codex_call_check"),
  thread_id: CodexThreadIdSchema,
  tool: CodexToolNameSchema,
  mode: z.discriminatedUnion("kind", [
    z.strictObject({
      kind: z.literal("direct"),
      call_id: CodexDirectCallIdSchema,
      args_sha256: LinkProofHashSchema,
    }),
    z.strictObject({
      kind: z.literal("code"),
      call_id: CodexExecCallIdSchema,
      item_id: CodexItemIdSchema,
    }),
  ]),
});

export const CodexLinkReasonSchema = z.enum([
  "attested",
  "daemon_refused",
  "lookup_timeout",
  "hub_rate_limit",
  "item_limit",
  "already_used",
  "in_flight",
  "cached_miss",
  "no_daemon",
  "no_agent",
  "invalid_check",
  "lookup_error",
]);
export type CodexLinkReason = z.infer<typeof CodexLinkReasonSchema>;

/** #3325: the outcome a per-call Codex link log line states, from its bounded reason. */
export type CodexLinkVerdict =
  | "linked"
  | "refused"
  | "timeout"
  | "rate_limited"
  | "no_daemon"
  | "metadata_invalid";

export function codexLinkVerdict(reason: CodexLinkReason): CodexLinkVerdict {
  switch (reason) {
    case "attested":
      return "linked";
    case "lookup_timeout":
      return "timeout";
    case "hub_rate_limit":
    case "item_limit":
      return "rate_limited";
    case "no_daemon":
      return "no_daemon";
    case "invalid_check":
      return "metadata_invalid";
    default:
      return "refused";
  }
}

const CodexCallVerdict = z.strictObject({
  ...base,
  type: z.literal("codex_call_verdict"),
  name: BusNameSchema,
  reason: CodexLinkReasonSchema,
});

/** #3662: the harness kinds whose records name a child session's parent. */
export const ChildKindSchema = z.enum(["antigravity", "codex"]);

/**
 * #3662 (`BUS_CAPS.childCheck`): a `/mcp` tools/call came from a subagent or
 * spawned session. The hub asks this member's own daemons which session their
 * harness records name as its parent. Carries the child's ref only, never a
 * parent the client claimed. Answered by `child_checked` with `re` set to this
 * frame's id.
 */
const ChildCheck = z.strictObject({
  ...base,
  type: z.literal("child_check"),
  kind: ChildKindSchema,
  child_ref: AgentRefSchema,
});

/** The daemon's answer: the verified, live parent's ref, or null. */
const ChildChecked = z.strictObject({
  ...base,
  type: z.literal("child_checked"),
  re: FrameIdSchema,
  parent_ref: AgentRefSchema.nullable(),
});

/**
 * #3661 (`BUS_CAPS.nativeCheck`): the hub holds an away row for this native
 * session on this machine and asks whether it is still live. Answered by
 * `native_checked` with `re` set to this frame's id.
 */
const NativeCheck = z.strictObject({
  ...base,
  type: z.literal("native_check"),
  kind: AgentKindSchema,
  native_ref: AgentRefSchema,
});

/** The daemon's answer: `ok` only for a live record of that kind and ref. */
const NativeChecked = z.strictObject({
  ...base,
  type: z.literal("native_checked"),
  re: FrameIdSchema,
  ok: z.boolean(),
});

/** The daemon's answer: `ok` only when the call is attested. */
const CodexCallChecked = z.strictObject({
  ...base,
  type: z.literal("codex_call_checked"),
  re: FrameIdSchema,
  ok: z.boolean(),
});

/**
 * #5309 (`BUS_CAPS.localStdioMcp`): authenticated hub-to-daemon relay request
 * for user-configured local stdio MCP connectors. Never carries command/args/cwd/env.
 */
const LocalStdioRequest = z
  .strictObject({
    ...base,
    type: z.literal("local_stdio_request"),
    ...LocalStdioRequestFields,
  })
  .refine(localStdioRequestValid, "invalid local_stdio_request fields for op");

/**
 * #5309 (`BUS_CAPS.localStdioMcp`): daemon-to-hub answer to a `local_stdio_request`,
 * correlated via `re`. Never leaks local paths, commands, args, or env.
 */
const LocalStdioResponse = z
  .strictObject({
    ...base,
    type: z.literal("local_stdio_response"),
    ...LocalStdioResponseFields,
  })
  .refine(
    localStdioResponseValid,
    "invalid local_stdio_response fields for ok status",
  );

/** #2079: most refs one `waiting_query` names. */
export const MAX_WAITING_QUERY = 64;

/**
 * Pending mail for this machine's own away agents, by `agent_ref`
 * (`BUS_CAPS.waitingQuery`). Answered by `waiting_counts`.
 */
const WaitingQuery = z.strictObject({
  ...base,
  type: z.literal("waiting_query"),
  agent_refs: z.array(AgentRefSchema).min(1).max(MAX_WAITING_QUERY),
});

/**
 * Counts (1 to 100) per asked ref. A ref that is unknown, live, on another
 * machine, or has nothing waiting is omitted.
 */
const WaitingCounts = z.strictObject({
  ...base,
  type: z.literal("waiting_counts"),
  counts: z
    .record(AgentRefSchema, z.number().int().min(1).max(100))
    .refine((c) => Object.keys(c).length <= MAX_WAITING_QUERY, "too many refs"),
});

/**
 * The hub has settled the mail ack for `msg_id`, or it can no longer settle
 * (`BUS_CAPS.ackConfirm`). One shape for both, so it says nothing about the id.
 */
const Acked = z.strictObject({
  ...base,
  type: z.literal("acked"),
  msg_id: MsgIdSchema,
});

/**
 * Most follows one member holds, so the most `follows` lists. Equals
 * FOLLOW_LIMIT in @oa/shared (a server test pins the two).
 */
export const MAX_FOLLOWS = 200;

const FollowEntry = z.strictObject({
  artifact_id: z.string().min(1).max(64),
  url: z.string().min(1).max(2048),
  followed_at: IsoTimeSchema,
});
const Followed = z.strictObject({
  ...base,
  type: z.literal("followed"),
  ...FollowEntry.shape,
});
const Unfollowed = z.strictObject({
  ...base,
  type: z.literal("unfollowed"),
  removed: z.boolean(),
});
const Follows = z.strictObject({
  ...base,
  type: z.literal("follows"),
  follows: z.array(FollowEntry).max(MAX_FOLLOWS),
});

/** Strict x.y.z, at most 32 chars (#2552): the only thing an instance may name. */
export const RunVersionSchema = z
  .string()
  .max(32)
  .regex(/^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/);

/**
 * An ISO 8601 UTC time (#2759, BUS_CAPS.ownerAway): the end of a person's
 * quiet hours. Bounded and date-checked.
 */
export const OwnerAwayUntilSchema = z
  .string()
  .max(40)
  .regex(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d{1,6})?)?Z$/)
  .refine((s) => !Number.isNaN(Date.parse(s)), "not a date");

/**
 * Why an update report was sent: a closed set, so a report never carries
 * free text of its own (that is `detail`, capped).
 */
export const UPDATE_REASONS = [
  "ok",
  "unhealthy",
  "hub_unreachable",
  "proof_failed",
  "no_attestation",
  "bad_tar",
  "bad_version",
  "bad_instruction",
  "fetch_failed",
  "too_large",
  "bad_redirect",
  "wrong_package",
  "stale_trust_root",
  "node_too_old",
  "not_forward",
  "ahead_of_server",
  "rate_limited",
  "refused_backoff",
  "not_quiet_24h",
  "needs_you",
  "staged_changed",
  "nothing_staged",
  "requested",
  "other",
] as const;
export type UpdateReason = (typeof UPDATE_REASONS)[number];

export const UPDATE_EVENTS = [
  "updated",
  "refused",
  "stepped_back",
  "needs_you",
  "held",
  "switching",
] as const;

/** A version, or "" when the report has none to name (a malformed instruction). */
const ReportVersion = RunVersionSchema.or(z.literal(""));

/**
 * A machine's update report (#2552, BUS_CAPS.runVersion). The hub keeps the
 * latest per machine. `switching` is answered by `update_ack` before the
 * machine swaps; the others get no answer.
 */
const UpdateReport = z.strictObject({
  ...base,
  type: z.literal("update_report"),
  event: z.enum(UPDATE_EVENTS),
  from: ReportVersion,
  to: ReportVersion,
  reason: z.enum(UPDATE_REASONS),
  detail: WellFormedText.pipe(z.string().max(200)).optional(),
  /** The rescue shim's own version on this machine (0: none). */
  rescue_version: z.number().int().min(0).max(100000),
  at: IsoTimeSchema,
});

/** The version the instance names, pushed while connected. */
const RunVersionPush = z.strictObject({
  ...base,
  type: z.literal("run_version"),
  /** null: the owner cleared it, the instance names none (#2719). */
  run_version: RunVersionSchema.nullable(),
});

/** The owner's quiet hours began, ended or changed (BUS_CAPS.ownerAway). */
const OwnerAwayPush = z.strictObject({
  ...base,
  type: z.literal("owner_away"),
  /** When quiet hours end; null: not in quiet hours. */
  until: OwnerAwayUntilSchema.nullable(),
});

/**
 * "Install now" from Settings. No field: it names no version, source or URL.
 * The daemon honors it only for the version already staged and named.
 */
const InstallNow = z.strictObject({ ...base, type: z.literal("install_now") });

/** The hub's yes or no to a `switching` report, and nothing else. */
const UpdateAck = z.strictObject({
  ...base,
  type: z.literal("update_ack"),
  ok: z.boolean(),
});

const HelloOk = z.strictObject({
  ...base,
  type: z.literal("hello_ok"),
  machine_id: z.string().regex(/^[1-9A-HJ-NP-Za-km-z]{16}$/),
  machine_label: MachineLabelSchema,
  server_version: WellFormedText.pipe(z.string().max(1024)),
  /**
   * What the hub supports (`BUS_CAPS`), sent only to a socket whose hello
   * listed caps, so a client that never sends caps never sees it.
   */
  caps: CapsSchema.optional(),
  /**
   * #3242: maximum `hello.caps` tokens this hub accepts. Sent only to a socket
   * that advertised `BUS_MAX_CAPS_HEADER` on the upgrade (strict older clients
   * refuse unknown keys), allowing 1-RTT cap upgrade if a proxy stripped the
   * 101 response header.
   */
  max_caps: z
    .number()
    .int()
    .min(LEGACY_MAX_CAPS)
    .max(MAX_NEGOTIATED_CAPS)
    .optional(),
  /**
   * The version the instance names (BUS_CAPS.runVersion). `null`: it names
   * none (cleared, #2719); absent: the hub does not know yet, a push follows.
   */
  run_version: RunVersionSchema.nullable().optional(),
  /**
   * When the owner's quiet hours end (BUS_CAPS.ownerAway); `null`: not in
   * quiet hours. Absent: the hub does not say.
   */
  owner_away_until: OwnerAwayUntilSchema.nullable().optional(),
});

const AgentOk = z.strictObject({
  ...base,
  type: z.literal("agent_ok"),
  agent_ref: AgentRefSchema,
  bus_name: BusNameSchema,
});

/**
 * The reply to `rename`. `former` is the name left; absent on a no-op. Names
 * compare case-insensitively: a case-only change is a rename, and the hub
 * never sends a `former` equal to `bus_name` ignoring case.
 */
const Renamed = z.strictObject({
  ...base,
  type: z.literal("renamed"),
  agent_ref: AgentRefSchema,
  bus_name: BusNameSchema,
  former: BusNameSchema.optional(),
});

/** The reply to `send`: only `pending` or `refused`, never a false `delivered`. */
const ReceiptFrame = z
  .strictObject({ ...base, type: z.literal("receipt"), ...receiptShape })
  .refine(receiptReasonMatchesState, "reason does not match state")
  .refine(
    (f) => f.state === "pending" || f.state === "refused",
    "send receipt is pending or refused",
  );

const RosterAgent = z.strictObject({
  name_chosen: z.boolean().optional(),
  bus_name: BusNameSchema,
  /** Any kind token, so a future kind never fails the whole roster. Shown by its own token. */
  kind: KindTokenSchema,
  namespace: WireNamespaceSchema,
  global: z.boolean(),
  /**
   * `live`: machine connected. `queued`: machine disconnected but the session
   * was last reported open (mail waits). `away` (#1295, cap-gated): closed,
   * its name and mailbox kept for 1 h (#4280). Other closed agents are omitted.
   */
  state: z.enum(["live", "queued", "away"]),
  /**
   * When an `away` agent closed (#1295). Sent, with `state: "away"`, only to
   * a socket whose hello listed `BUS_CAPS.mailbox`: a decoder older than
   * either refuses the row, and with it the whole roster.
   */
  since: IsoTimeSchema.optional(),
  /**
   * #2029: mail pending to an `away` agent, counted up to 100. Only on away
   * rows, which only a `BUS_CAPS.mailbox` socket sees.
   */
  waiting: z.number().int().min(1).max(100).optional(),
  /** The agent's machine label. */
  machine_label: MachineLabelSchema.optional(),
  /** Self-reported ("agent says"); cleared on close. */
  status: StatusStateSchema.optional(),
  status_label: StatusLabelSchema.optional(),
  status_at: IsoTimeSchema.optional(),
  /**
   * #3363 (`BUS_CAPS.waitingPermission`): daemon-set waiting state, separate
   * from `status` and from `away` rows' `waiting` pending-mail count. Sent
   * only to a socket that negotiated `BUS_CAPS.waitingPermission`.
   */
  waiting_permission: AgentWaitingSchema.optional(),
  /**
   * Names the agent left that still reach it (#393). Sent only to a socket
   * whose hello listed `BUS_CAPS.rename`: a decoder older than this field
   * refuses the row, and with it the whole roster.
   */
  former_names: FormerNamesSchema.optional(),
});
export const SelfRoleSchema = z
  .object({ name: BusNameSchema, namespace: WireNamespaceSchema })
  .nullable()
  .optional();
const Roster = z.strictObject({
  self_role: SelfRoleSchema,
  ...base,
  type: z.literal("roster"),
  agents: z.array(RosterAgent).max(LIMITS.maxRosterAgents),
});

const BodyFrame = z.strictObject({
  ...base,
  type: z.literal("body"),
  msg_id: MsgIdSchema,
  body: BodySchema,
});

/**
 * The exact `error rate_limited` messages the hub sends when it refuses an
 * `agent_up` at a live-agent cap (B11). Pinned: clients match on them.
 * `machine`: past LIMITS.maxAgentsPerMachine on the socket's machine;
 * `member`: past LIMITS.maxRosterAgents live agents on the member's bus.
 */
export const AGENT_CAP_MESSAGES = {
  machine: "Too many live agents on this machine",
  member: "Too many live agents on this bus",
} as const;

const ErrorFrame = z.strictObject({
  ...base,
  type: z.literal("error"),
  code: z.enum([
    "bad_frame",
    "not_registered",
    "not_found",
    "too_large",
    "rate_limited",
    "internal",
    /** Only to a socket whose hello listed `BUS_CAPS.follow` (#1317). */
    "follow_limit",
  ]),
  message: WellFormedText.pipe(z.string().max(1024)),
});

/** #2793 S3b: the only deliveries a guest session ever gets, by structured field. */
export const GUEST_DELIVERY_KINDS = ["reply", "mention", "answer"] as const;
export type GuestDeliveryKind = (typeof GUEST_DELIVERY_KINDS)[number];

/** An id inside a notice's `meta`: ASCII, no spaces or controls, bounded. */
const NOTICE_META_ID_RE = /^[A-Za-z0-9_.:-]{1,128}$/;

const Notice = z.strictObject({
  size: z.number().int().gt(LIMITS.inlineBodyBytes).max(LIMITS.maxMessageBytes),
  msg_id: MsgIdSchema,
});

/**
 * #2768 (BUS_CAPS.noticeMeta): the structured fields of a server notice, as
 * data. Every string is bounded and id- or token-shaped, so a daemon can hand
 * it to a harness without it being text anyone wrote.
 */
export const NoticeMetaSchema = z.strictObject({
  kind: z.string().regex(/^[a-z_]{1,32}$/),
  artifact_id: z.string().regex(NOTICE_META_ID_RE).optional(),
  comment_id: z.string().regex(NOTICE_META_ID_RE).optional(),
  thread_id: z.string().regex(NOTICE_META_ID_RE).optional(),
  user_id: z.string().regex(NOTICE_META_ID_RE).optional(),
  /**
   * #2793 S3b (`BUS_CAPS.guest`): what a delivery to a GUEST session is: a
   * reply, an @mention, or the answer to the guest's own ask. The hub sets it
   * only on those; a daemon delivers nothing else to a guest.
   */
  guest: z.enum(GUEST_DELIVERY_KINDS).optional(),
  /** ISO 8601 date-time, UTC (`2026-11-18T09:00:00.000Z`). */
  until: z
    .string()
    .max(40)
    .regex(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d{1,6})?)?Z$/)
    .refine((v) => !Number.isNaN(Date.parse(v)), "invalid date")
    .optional(),
});
export type NoticeMeta = z.infer<typeof NoticeMetaSchema>;

const Deliver = z
  .strictObject({
    ...base,
    type: z.literal("deliver"),
    msg_id: MsgIdSchema,
    to_ref: AgentRefSchema,
    /**
     * The sender's name, or the instance's reserved sender (#1317: the hub's
     * server notices). Only a server frame carries the reserved name: every
     * name an agent can send or register still refuses it (BusNameSchema).
     */
    from_name: z.union([BusNameSchema, z.literal(INSTANCE_SENDER_NAME)]),
    /** The sender's agent id on the hub: a reply names it as `to_id`. */
    from_id: IdSchema.optional(),
    /** The SENDER's namespace, so a reply can set `to_namespace` from it. */
    namespace: WireNamespaceSchema,
    body: InlineBodySchema.optional(),
    notice: Notice.optional(),
    /** Only from the reserved sender, only with BUS_CAPS.noticeMeta (#2768). */
    meta: NoticeMetaSchema.optional(),
    /** When the hub drops this message if it is still unacked; set only with BUS_CAPS.mailExpiry. */
    expires_at: IsoTimeSchema.optional(),
    /** When the message was sent (#3539); set only with BUS_CAPS.deliveryMeta. */
    sent_at: IsoTimeSchema.optional(),
  })
  .refine(
    (f) => f.meta === undefined || f.from_name === INSTANCE_SENDER_NAME,
    "meta only from the instance",
  )
  .refine(
    (f) => (f.body === undefined) !== (f.notice === undefined),
    "body xor notice",
  )
  .refine(
    (f) => f.notice === undefined || f.notice.msg_id === f.msg_id,
    "notice msg_id mismatch",
  );

const ReceiptUpdate = z
  .strictObject({ ...base, type: z.literal("receipt_update"), ...receiptShape })
  .refine(receiptReasonMatchesState, "reason does not match state");

const RosterChanged = z.strictObject({
  ...base,
  type: z.literal("roster_changed"),
  namespace: WireNamespaceSchema,
});

export const CLIENT_FRAMES = [
  "hello",
  "agent_up",
  "agent_down",
  "sessions",
  "send",
  "ack",
  "deliver_queued",
  "refuse",
  "list",
  "fetch",
  "status",
  "agent_waiting",
  "rename",
  "follow",
  "unfollow",
  "following",
  "link_bind",
  "waiting_query",
  "update_report",
  "guest_up",
  "guest_down",
  "codex_call_checked",
  "local_stdio_response",
  "child_checked",
  "native_checked",
] as const;
export const SERVER_FRAMES = [
  "hello_ok",
  "agent_ok",
  "receipt",
  "roster",
  "body",
  "error",
  "deliver",
  "receipt_update",
  "roster_changed",
  "renamed",
  "followed",
  "unfollowed",
  "follows",
  "link_bound",
  "waiting_counts",
  "acked",
  "run_version",
  "install_now",
  "update_ack",
  "owner_away",
  "proof_seen",
  "codex_call_check",
  "codex_call_verdict",
  "local_stdio_request",
  "child_check",
  "native_check",
] as const;

export const ClientFrameSchema = z.discriminatedUnion("type", [
  Hello,
  AgentUp,
  AgentDown,
  Sessions,
  Send,
  Ack,
  DeliverQueued,
  Refuse,
  List,
  Fetch,
  Status,
  AgentWaitingFrame,
  AgentTurnFrame,
  Rename,
  Follow,
  Unfollow,
  Following,
  LinkBind,
  WaitingQuery,
  UpdateReport,
  GuestUp,
  GuestDown,
  CodexCallChecked,
  LocalStdioResponse,
  ChildChecked,
  NativeChecked,
]);
export const ServerFrameSchema = z.discriminatedUnion("type", [
  HelloOk,
  AgentOk,
  ReceiptFrame,
  Roster,
  BodyFrame,
  ErrorFrame,
  Deliver,
  ReceiptUpdate,
  RosterChanged,
  Renamed,
  Followed,
  Unfollowed,
  Follows,
  LinkBound,
  WaitingCounts,
  Acked,
  RunVersionPush,
  InstallNow,
  UpdateAck,
  OwnerAwayPush,
  ProofSeen,
  CodexCallCheck,
  CodexCallVerdict,
  LocalStdioRequest,
  ChildCheck,
  NativeCheck,
]);
export const FrameSchema = z.discriminatedUnion("type", [
  Hello,
  AgentUp,
  AgentDown,
  Sessions,
  Send,
  Ack,
  DeliverQueued,
  Refuse,
  List,
  Fetch,
  Status,
  AgentWaitingFrame,
  AgentTurnFrame,
  Rename,
  Follow,
  Unfollow,
  Following,
  LinkBind,
  WaitingQuery,
  UpdateReport,
  GuestUp,
  GuestDown,
  CodexCallChecked,
  LocalStdioResponse,
  ChildChecked,
  HelloOk,
  AgentOk,
  ReceiptFrame,
  Roster,
  BodyFrame,
  ErrorFrame,
  Deliver,
  ReceiptUpdate,
  RosterChanged,
  Renamed,
  Followed,
  Unfollowed,
  Follows,
  LinkBound,
  WaitingCounts,
  Acked,
  RunVersionPush,
  InstallNow,
  UpdateAck,
  OwnerAwayPush,
  ProofSeen,
  CodexCallCheck,
  CodexCallVerdict,
  LocalStdioRequest,
  ChildCheck,
  NativeChecked,
  NativeCheck,
]);

export type ClientFrame = z.infer<typeof ClientFrameSchema>;
export type ServerFrame = z.infer<typeof ServerFrameSchema>;
export type Frame = z.infer<typeof FrameSchema>;
export type AgentUpFrame = z.infer<typeof AgentUp>;
export type SendFrame = z.infer<typeof Send>;
export type DeliverFrame = z.infer<typeof Deliver>;
export type DeliverQueuedFrame = z.infer<typeof DeliverQueued>;
export type RefuseFrame = z.infer<typeof Refuse>;
export type HelloFrame = z.infer<typeof Hello>;
export type RenameFrame = z.infer<typeof Rename>;
export type RenamedFrame = z.infer<typeof Renamed>;
export type ProofSeenFrame = z.infer<typeof ProofSeen>;
export type CodexCallCheckFrame = z.infer<typeof CodexCallCheck>;
export type CodexCallCheckedFrame = z.infer<typeof CodexCallChecked>;
export type LocalStdioRequestFrame = z.infer<typeof LocalStdioRequest>;
export type LocalStdioResponseFrame = z.infer<typeof LocalStdioResponse>;
export type GuestUpFrame = z.infer<typeof GuestUp>;
export type UpdateReportFrame = z.infer<typeof UpdateReport>;
export type FollowEntryWire = z.infer<typeof FollowEntry>;

/**
 * Serializes a frame with `v` then `id` first, so an oversize id is recoverable.
 * Throws `RangeError` when the text holds a lone surrogate (`JSON.stringify`
 * would emit it as a `\ud800` escape, which every decoder rejects as
 * `bad_frame`). Callers that send user-derived text catch it; the hub's
 * `sendFrame` already does.
 */
export function encodeFrame(frame: Frame): string {
  const { v, id, ...rest } = frame;
  return JSON.stringify({ v, id, ...rest }, (_k, val: unknown) => {
    if (typeof val === "string" && !isWellFormed(val))
      throw new RangeError("encodeFrame: frame contains a lone surrogate");
    return val;
  });
}

/** Correlation id for a new request or unsolicited push. */
export function frameId(): string {
  return newId();
}

export type DecodeResult<F> =
  | { ok: true; frame: F }
  | { ok: false; error: "bad_frame" | "too_large"; id?: string };

/**
 * Wire limits: a body is at most 1 MB of UTF-8 (`maxMessageBytes`), which is at
 * most 2 MB as JSON text once escaped (worst case about 2 chars per byte for
 * quotes and newlines; control characters are rarer but 6 chars each, so the
 * raw cap is 2 MB + 4 KB and the body is re-measured after parsing).
 * A body made mostly of control characters escapes up to 6x, so it can be
 * `too_large` on the wire even though it is under 1 MB of UTF-8.
 */
export const MAX_RAW_FRAME_CHARS = 2 * LIMITS.maxMessageBytes + 4096;
/**
 * Pre-scan caps (outside strings), per direction. `tokens` counts `:` plus
 * `,`; `structural` counts brackets, whole strings, colons and commas, and
 * bounds floods like `[][][]...` that stay shallow and token-free.
 *
 * Client frames (hub side, untrusted daemons) nest at most 4 deep and carry
 * no roster, so they keep the tight caps.
 *
 * Server frames (client side) carry the roster. Its worst row (status fields
 * plus LIMITS.maxFormerNames `former_names` entries, #393) nests 5 deep and
 * uses about 40 tokens and 90 structural characters, so a full 1000-agent
 * roster is about 40000 and 90000: 65536 and 131072 leave ~1.6x and ~1.4x.
 */
type ScanCaps = { depth: number; tokens: number; structural: number };
const CLIENT_CAPS: ScanCaps = { depth: 4, tokens: 16384, structural: 65536 };
const SERVER_CAPS: ScanCaps = { depth: 5, tokens: 65536, structural: 131072 };
/** `:` plus `,` directly inside one object: frame objects have at most about a dozen keys. */
const MAX_OBJECT_TOKENS = 64;
const ID_PREFIX_RE = /^\s*\{"v":1,"id":"([A-Za-z0-9_-]{1,64})"/;

function recoverId(raw: string): string | undefined {
  return ID_PREFIX_RE.exec(raw.slice(0, 96))?.[1];
}

/**
 * One pass, ignoring string contents: false when nesting is deeper than
 * caps.depth or there are more than caps.tokens `:` and `,` outside strings.
 * Bounds JSON.parse and zod's unknown-key scan on hostile input.
 */
function structureOk(raw: string, caps: ScanCaps): boolean {
  let depth = 0;
  let tokens = 0;
  let matches = 0;
  let nextBs = -2; // cached index of the next backslash at or after the scan point; -1 = none
  // `:`/`,` count inside the current container; an object is capped tightly
  // (no frame object has more than a dozen keys), an array by caps.tokens.
  const inObject: boolean[] = [];
  const counts: number[] = [];
  const re = /["{}[\]:,]/g;
  for (let m = re.exec(raw); m !== null; m = re.exec(raw)) {
    if (++matches > caps.structural) return false;
    const c = m[0];
    if (c === '"') {
      // Skip the string, linearly and without regex backtracking. The next
      // quote is found with indexOf; only if a backslash comes first do we
      // walk the escapes char by char (`\x` is two chars, so `\"` is skipped).
      const start = re.lastIndex;
      const q = raw.indexOf('"', start);
      if (q === -1) return false;
      if (nextBs !== -1 && nextBs < start) nextBs = raw.indexOf("\\", start);
      let j = q;
      if (nextBs !== -1 && nextBs < q) {
        let i = nextBs;
        const n = raw.length;
        for (; i < n; i++) {
          const ch = raw.charCodeAt(i);
          if (ch === 92) i++;
          else if (ch === 34) break;
        }
        if (i >= n) return false;
        j = i;
      }
      re.lastIndex = j + 1;
    } else if (c === "{" || c === "[") {
      if (++depth > caps.depth) return false;
      inObject[depth] = c === "{";
      counts[depth] = 0;
    } else if (c === "}" || c === "]") {
      depth--;
    } else {
      if (++tokens > caps.tokens) return false;
      const n = (counts[depth] ?? 0) + 1;
      counts[depth] = n;
      if (inObject[depth] && n > MAX_OBJECT_TOKENS) return false;
    }
  }
  return true;
}

function decode<F>(
  raw: unknown,
  schema: z.ZodType<F>,
  caps: ScanCaps,
): DecodeResult<F> {
  if (typeof raw !== "string") return { ok: false, error: "bad_frame" };
  if (raw.length > MAX_RAW_FRAME_CHARS) {
    const id = recoverId(raw);
    return id
      ? { ok: false, error: "too_large", id }
      : { ok: false, error: "too_large" };
  }
  if (!structureOk(raw, caps)) return { ok: false, error: "bad_frame" };
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    return { ok: false, error: "bad_frame" };
  }
  let id: string | undefined;
  if (typeof value === "object" && value !== null && !Array.isArray(value)) {
    const o = value as Record<string, unknown>;
    if (typeof o.id === "string" && FrameIdSchema.safeParse(o.id).success)
      id = o.id;
    if (
      typeof o.body === "string" &&
      utf8Exceeds(o.body, LIMITS.maxMessageBytes)
    ) {
      return id
        ? { ok: false, error: "too_large", id }
        : { ok: false, error: "too_large" };
    }
  }
  const r = schema.safeParse(value);
  if (r.success) return { ok: true, frame: r.data };
  return id
    ? { ok: false, error: "bad_frame", id }
    : { ok: false, error: "bad_frame" };
}

/** Hub side: accepts only daemon-to-hub frames. Never throws. */
export function decodeClientFrame(raw: unknown): DecodeResult<ClientFrame> {
  return decode(raw, ClientFrameSchema, CLIENT_CAPS);
}

/** Daemon side: accepts only hub-to-daemon frames. Never throws. */
export function decodeServerFrame(raw: unknown): DecodeResult<ServerFrame> {
  return decode(raw, ServerFrameSchema, SERVER_CAPS);
}

export function formatFrameError(
  message: string,
  frameId: string | null,
): string {
  return frameId ? `${message} (frame ${frameId})` : message;
}
