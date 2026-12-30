import {
  type AgentKind,
  AgentKindSchema,
  AgentRefSchema,
  CODEX_SPAWNED_SOURCES,
  CodexDirectCallIdSchema,
  CodexExecCallIdSchema,
  CodexItemIdSchema,
  type CodexLinkReason,
  CodexThreadIdSchema,
  CodexToolNameSchema,
  canonicalArgsSha256,
  codexLinkVerdict,
  LINK_KIND_HEADER,
  LINK_PROOF_ARG,
  LINK_PROOF_HEADER,
  LINK_WHY_HEADER,
  LinkProofReasonSchema,
  LinkProofSchema,
  type LocalStdioAdvertisedConnector,
  type LocalStdioErrorCode,
  type LocalStdioWireTool,
  semverGte,
} from "@oa/bus-protocol";
import {
  AuditCredKindSchema,
  type AwayRoleAction,
  BUS_ROLE_PROPOSAL_TTL_MS,
  type BusAgent,
  type BusClearedRole,
  type BusLink,
  type BusLinkProposed,
  type BusMachine,
  type BusNameReservation,
  type BusNotice,
  type BusReach,
  type BusReachProposed,
  type BusRole,
  type BusRoleProposal,
  type BusRoleProposalDecided,
  type BusRoleProposeInput,
  type BusRoles,
  HOSTED_AI_IDENTITY_ID,
  parseFeatures,
  type RoleCard,
  type RoleTransferCounts,
} from "@oa/shared";
import { activeRoleSource, roleSource } from "../ai/bus-role-access.js";
import type { Cred } from "../auth/cred.js";
import type { LinkReport, LinkVerdictArgs } from "../bus/link-creds.js";
import type {
  LinkDecideResult,
  LinkProposalAction,
  LinkProposalView,
  LinkProposeResult,
  LinkViewResult,
  ProposalKey,
} from "../bus/link-proposals.js";
import type { PutReachResult, ReachGrant } from "../bus/reach.js";
import type {
  ReachAudit,
  ReachDecideResult,
  ReachProposalView,
  ReachProposeResult,
  ReachViewResult,
} from "../bus/reach-proposals.js";
import type {
  DecideResult,
  ProposalAudit,
  ProposalRefusalReason,
  ProposeInput,
  ProposeResult,
  ViewResult,
} from "../bus/role-proposals.js";
import type {
  AgentNameRow,
  HandOverResult,
  MoveAudit,
  PutRoleResult,
  RoleAskOwner,
  RoleFaceRow,
  RoleMove,
} from "../bus/roles.js";
import {
  RUN_VERSION_KEY,
  readRunVersion,
  UPDATES_PAUSED_KEY,
} from "../bus/updates.js";
import { stmt } from "../db/stmt.js";
import { insertSystemAsks } from "../db/system-asks.js";
import type { Env } from "../env.js";
import { ApiError, appOrigin } from "../http/errors.js";
import { logError, logInfo, logWarn } from "../log.js";
import { lookupActiveGatewayGrant, lookupUserGrant } from "../mcp/oauth-api.js";
import { MEMORY_WRITE_TOOLS, WRITE_TOOLS } from "../mcp/write-tools.js";
import { b64urlEncode, sha256Hex } from "../util/crypto.js";
import { VERSION } from "../version.gen.js";
import {
  type AgentIdentity,
  type LateVersion,
  NAMES_OF_MAX,
  type UnlinkedWhy,
  type Via,
  viaKey,
} from "./agent-usage.js";
import {
  type AuditActor,
  audit,
  auditText,
  credOf,
  userActor,
} from "./audit.js";
import type {
  DeliveryOutcome,
  DeliveryScope,
  NoticeDelivery,
} from "./bus-delivery.js";
import { deliverPushEvent, systemPushItem } from "./push.js";
import {
  busBinding,
  roleBinding,
  systemAsksOn,
} from "./system-ask-bindings.js";
import {
  invalidateWorkspaceBusRoleSync,
  syncWorkspaceBusRolesForUser,
} from "./workspace-bus-roles.js";

// The bus's D1 side and the dashboard's reads of a member's BusHub (#1291).
// A BusHub exists only for a member with a machine that has connected at
// least once (last_used_at set at /bus/connect): every call here checks D1
// first, so a member without one never gets a DO (Decision 20).

/** How long a page or route waits for the member's BusHub before showing D1 only. */
export const BUS_HUB_TIMEOUT_MS = 2000;
/** Active (unrevoked) machines per member; equal to the list cap so every active one is listed. */
export const MAX_ACTIVE_MACHINES = 100;
const MAX_LISTED = 100;
/** #3123: how long a revoked machine stays in the list (greyed) before leaving. */
export const REVOKED_MACHINE_VISIBLE_MS = 24 * 60 * 60 * 1000;

/**
 * #1350: what a closeAll means for the member's machines. "access": a
 * transient change (a space role, a restore); the daemons reconnect within
 * seconds. "revoked": the member can no longer connect (status, role, cap,
 * erase, install suspend), so their machines never come back; the hub starts
 * their offline clock and the 24 h reap closes their agents.
 */
export type BusCloseKind = "access" | "revoked";

/**
 * revokeUserLive reasons (and closeInstall's) that leave canConnect as it
 * was: bus access is per member, never per space. Every other reason, and
 * any new one, is "revoked": fails safe toward cleanup, and harmless for a
 * transient change, since a reconnect clears the clock.
 */
const ACCESS_REASONS: ReadonlySet<string> = new Set([
  "token_revoked",
  "session_logout",
  "space role lowered",
  "removed from space",
  "space mapping lowered",
  "space mapping removed",
  "every-space mapping lowered",
  "every-space mapping removed",
  "frozen edit undone",
  "artifacts transferred",
  "member restored",
  "member revived",
]);

export const busCloseKind = (reason: string): BusCloseKind =>
  ACCESS_REASONS.has(reason) ? "access" : "revoked";

/** A dated action follows the role its author held at the time (#3132). */
export type PresenceTarget = { identityId: string; originAt: number };
export type AgentPresence =
  | { state: "live" }
  | { state: "away"; awaySince: number };

export type AssistantSendState =
  | "delivered"
  | "pending"
  | "queued"
  | "refused"
  | "expired";

/** #4138: a connected session can be idle. Only fresh work carries a time range. */
export type DeliveryPresence = {
  offline?: true;
  since?: number;
  until?: number;
};

export type BusyAgents = {
  identities: ({ id: string } & DeliveryPresence)[];
  roles: ({ id: string } & DeliveryPresence)[];
  names: ({ name: string } & DeliveryPresence)[];
};

/** What the Worker calls on a member's BusHub (bus/hub.ts), typed here so callers need not load the DO. */
export type BusHubRpc = {
  /** #2552: sockets of one machine that took an `install_now` frame. */
  installNow(machineId: string): Promise<number>;
  /** #2552: the instance's named version changed; push it to this hub's sockets. */
  runVersionChanged(): Promise<void>;
  /** #2759: the member saved their prefs; tell their cap'd sockets when quiet hours end. */
  ownerAwayChanged(): Promise<void>;
  /** #5309: fans out local stdio connector discovery to live capable machines of this member. */
  listLocalStdioConnectors(timeoutMs?: number): Promise<{
    machinesOnline: number;
    connectors: Array<
      LocalStdioAdvertisedConnector & {
        machineId: string;
        machineLabel: string;
      }
    >;
    rateLimited?: boolean;
  }>;
  /** #5309: dispatches a local stdio list_tools or call_tool request to one authenticated machine. */
  localStdioRequest(req: {
    op: "list_tools" | "call_tool";
    connectorId: string;
    machineId?: string;
    tool?: string;
    argumentsJson?: string;
    timeoutMs?: number;
  }): Promise<{
    ok: boolean;
    machineId?: string;
    machineLabel?: string;
    tools?: LocalStdioWireTool[];
    resultJson?: string;
    errorCode?: LocalStdioErrorCode;
    error?: string;
  }>;
  /** #3108: the Codex session a proof-less tools/call came from, asked of this member's daemons; null when none vouches. */
  codexCallCheck(check: unknown): Promise<AgentIdentity | null>;
  codexVersionTarget(
    ticket: string,
    target: { artifactId: string; version: number } | null,
  ): Promise<void>;
  codexCallDecision(
    check: unknown,
    ticket?: string,
  ): Promise<{ identity: AgentIdentity | null; reason: CodexLinkReason }>;
  codexCallVerdict(thread: string, reason: CodexLinkReason): Promise<boolean>;
  childCallDecision(
    kind: "antigravity" | "codex",
    childRef: string,
    claimedParent?: string,
  ): Promise<{ identity: AgentIdentity | null; why?: UnlinkedWhy }>;
  /** #3593: records whether a call of credential `cred` linked; answers whether it is must-link. */
  linkVerdict(args: LinkVerdictArgs): Promise<{ mustLink: boolean }>;
  /** #3593: the credentials that linked and the recent proof-less write calls. */
  linkReport(): Promise<LinkReport>;
  /** True; reads no member data and arms no alarm (the reserved ping hub). */
  ping(): Promise<true>;
  /** #1317: one server notice for one address, sent as the reserved sender; see services/bus-delivery.ts. */
  deliverNotice(notice: BusNotice): Promise<DeliveryOutcome>;
  /** #6024: live receipt/presence state for unresolved Library @Assistant bus sends. */
  assistantSendStates(
    userId: string,
    sends: readonly { chainId: string; agent: string }[],
  ): Promise<Record<string, AssistantSendState>>;
  /** #2175: drop the notices still held for an agent removed from thread `threadId` (its thread_reply and asker rows, and `commentIds`' targets); returns the withdrawn targets (not settled). */
  withdrawHeld(
    args:
      | {
          namespace: string;
          name: string;
          identityId?: string;
          roleId?: string;
          artifactId: string;
          threadId: string;
          commentIds: string[];
        }
      | { artifactId: string; runId: string },
  ): Promise<{
    withdrawn: Array<{ commentId: string; kind: string; key: string }>;
  }>;
  /** #1822: the live session whose proof hashes to `hash`, in this member's own hub; else null. */
  agentByProof(hash: string): Promise<AgentIdentity | null>;
  /** #3393: the single live eligible session for `(kind, nativeRef)`, in this member's own hub. */
  /** #3661: the daemon holding an away row says whether its session is live. */
  confirmNativeRef(
    kind: string,
    nativeRef: string,
  ): Promise<{
    identity: AgentIdentity | null;
    why?: "refused" | "timeout" | "unsupported";
  }>;
  agentByNativeRef(
    kind: string,
    nativeRef: string,
  ): Promise<{
    identity: AgentIdentity | null;
    why?: "unbound" | "closed" | "revoked" | "ambiguous" | "away" | "other";
    waited?: true;
  }>;
  /** #2793 S3b: tell this member's own daemons a tools/call carried a proof no session holds here (hub.ts). */
  proofSeen(hash: string): Promise<number>;
  /** #3290: send proof_seen and wait event-driven for guest/session link_bind (hub.ts). */
  awaitProofLink(hash: string): Promise<{
    identity: AgentIdentity | null;
    sent: number;
    waited?: true;
  }>;
  /** Why a proof resolved to no session, for the log only (hub.ts). */
  proofMissReason(
    hash: string,
  ): Promise<
    "unbound" | "closed" | "unlinked" | "revoked" | "daemon_offline" | "other"
  >;
  /** #1890: the identity id and kind of this member's agent at the address (live or away), else null. */
  identityOf(
    namespace: string,
    name: string,
  ): Promise<{ identityId: string; kind: string } | null>;
  /** #1889: the current bus name of each agent identity in this member's own hub, with its role (#3132). */
  namesOf(identityIds: string[]): Promise<AgentNameRow[]>;
  ownedProfile(
    id: string,
    role: boolean,
  ): Promise<{ session: BusAgent; identityId: string | null } | null>;
  profileOf(identityId: string): Promise<BusAgent | null>;
  /** #3335: the current name and holder of each role id in this member's own hub. */
  rolesOf(roleIds: string[]): Promise<RoleFaceRow[]>;
  /** #3132: the live holder the session `identityId` handed its role to, for what it began at `originAt`. */
  roleHolderFor(
    identityId: string,
    originAt: number,
  ): Promise<{ namespace: string; name: string; identityId?: string } | null>;
  /** #3973: whether an ask posted by `identityId` at `originAt` moved with a role handover, and its current live holder's identity id. */
  roleAskOwner(identityId: string, originAt: number): Promise<RoleAskOwner>;
  /** #2512: which of this member's agent identities wait on their owner, and since when (ms). */
  waitingOf(
    identityIds: string[],
  ): Promise<{ identityId: string; since: number }[]>;
  /** #4904: current presence in request order. Null means no evidence either way. */
  presenceOf(targets: PresenceTarget[]): Promise<(AgentPresence | null)[]>;
  /** #3425, #4138: delivery presence and the lifetime of any fresh work. */
  busyOf(query: {
    identities?: string[];
    roles?: string[];
    names?: string[];
  }): Promise<BusyAgents>;
  /** The machines with a live socket now, and the open agents, in one read. */
  snapshot(opts?: {
    away?: boolean;
    roles?: boolean;
  }): Promise<{ connected: string[]; agents: BusAgent[]; roles?: BusRole[] }>;
  /** Closes the machine's sockets and drains its agents; false when unknown or already revoked. */
  revokeMachine(id: string): Promise<boolean>;
  /**
   * Records revokedAt, then closes every daemon socket (1012 for transient
   * "access" changes, 4403 for "revoked"). Returns how many. "revoked" also
   * starts the offline clock (#1350); the default kind is busCloseKind(reason).
   */
  closeAll(reason: string, kind?: BusCloseKind): Promise<number>;
  /** Closes every socket and deletes all of the hub's storage (erase). */
  wipe(): Promise<void>;
  /** #1296: the member's role addresses. */
  listRoles(): Promise<BusRole[]>;
  /** #3933: the roles the migration cleared from session names. */
  listClearedRoles(): Promise<BusClearedRole[]>;
  /** #3933: whether the member dismissed the cleared-roles notice. */
  clearedRolesAcknowledged(): Promise<boolean>;
  /** #3933: restores one cleared role; null when none or it can't apply. */
  restoreClearedRole(id: string): Promise<BusRole | null>;
  /** #3933: dismisses one cleared role; false when unknown. */
  dismissClearedRole(id: string): Promise<boolean>;
  /** #3933: sets (or clears) the cleared-roles notice dismissal. */
  setClearedRolesAcknowledged(acknowledged: boolean): Promise<void>;
  nameReservations(name: string): Promise<BusNameReservation[]>;
  actOnAwayRole(
    action: AwayRoleAction,
  ): Promise<{ ok: boolean; moved: RoleMove | null }>;
  /** #1296: sets, re-points or (null) vacates a role; see bus/roles.ts putRole. */
  putRole(
    namespace: string,
    name: string,
    agentId: string | null,
    opts?: { replace?: boolean },
  ): Promise<PutRoleResult>;
  /** #3132: the holder hands a role on at once; null when the caller isn't its holder. */
  handOverRole(
    identityId: string,
    namespace: string,
    name: string,
    agent: string,
  ): Promise<HandOverResult>;
  /** #3132: role moves whose audit row D1 does not have yet, oldest first. */
  pendingRoleMoveAudits(max?: number): Promise<MoveAudit[]>;
  /** #3132: marks move audits written (done) or keeps a failed write's credential (held). */
  settleRoleMoveAudits(
    done: string[],
    held: { id: string; cred: { kind: string; id: string | null } | null }[],
  ): Promise<void>;
  /** #1296: removes a role; false when unknown. */
  deleteRole(id: string): Promise<boolean>;
  /** #1567: the member's links between namespaces. */
  listLinks(): Promise<BusLink[]>;
  /** #1567: links two namespaces (idempotent); see bus/links.ts addLink. */
  putLink(
    a: string,
    b: string,
  ): Promise<
    | { ok: true; link: BusLink }
    | { ok: false; reason: "invalid"; field: "a" | "b" | "namespaces" }
    | { ok: false; reason: "link_limit" }
  >;
  /** #1567: removes a link; false when unknown. */
  deleteLink(id: string): Promise<boolean>;
  /** #1346: the member's role reach grants. */
  listReach(): Promise<ReachGrant[]>;
  /** #1346: lets a role reach a namespace (idempotent); see bus/reach.ts addReach. */
  putReach(
    roleNamespace: string,
    roleName: string,
    target: string,
  ): Promise<PutReachResult>;
  /** #1346: removes a reach grant; false when unknown. */
  deleteReach(id: string): Promise<boolean>;
  pendingNamespaceProposals(): Promise<
    (LinkProposalView | ReachProposalView)[]
  >;
  /** #1346: records a reach proposal from a machine's agent under its link's hash; grants nothing. */
  proposeReach(
    input: { nativeRef: string; namespaces: string[] },
    machineId: string,
    tokenHash: string,
  ): Promise<ReachProposeResult>;
  /** #1346: the reach proposal behind a link's hash, for the confirm page. */
  viewReachProposal(tokenHash: ProposalKey): Promise<ReachViewResult>;
  /** #1346: confirms (applies) or rejects the reach proposal behind a link's hash, once. */
  decideReachProposal(
    tokenHash: ProposalKey,
    decision: "confirm" | "reject",
  ): Promise<ReachDecideResult>;
  /** #1567: records a link proposal under its link's hash; links nothing. */
  proposeLink(
    input: { action: LinkProposalAction; a: string; b: string },
    machineId: string,
    tokenHash: string,
  ): Promise<LinkProposeResult>;
  /** #1567: the link proposal behind a link's hash, for the confirm page. */
  viewLinkProposal(tokenHash: ProposalKey): Promise<LinkViewResult>;
  /** #1567: confirms (applies) or rejects the proposal behind a link's hash, once. */
  decideLinkProposal(
    tokenHash: ProposalKey,
    decision: "confirm" | "reject",
  ): Promise<LinkDecideResult>;
  /** #1372: records a role proposal under its link's hash; changes no role. */
  proposeRole(input: ProposeInput, tokenHash: string): Promise<ProposeResult>;
  /** #1372: the proposal behind a link's hash, for the confirm page. */
  viewRoleProposal(tokenHash: string): Promise<ViewResult>;
  /** #1372: confirms (applies) or rejects the proposal behind a link's hash, once. */
  decideRoleProposal(
    tokenHash: string,
    decision: "confirm" | "reject",
  ): Promise<DecideResult>;
  /** #3132: confirms or rejects role proposal `id` (the dashboard card), once. */
  decideRoleProposalById(
    id: string,
    decision: "confirm" | "reject",
  ): Promise<DecideResult>;
  /** #1403: the credentials and machines behind the pending proposals. */
  pendingProposalSources(): Promise<{
    credentials: string[];
    machines: string[];
  }>;
  /** #1403: expires a machine's pending link and reach proposals; returns the reach ones for audit. */
  expireLinkProposalsOf(machineId: string): Promise<ReachAudit[]>;
  /** #1403: expires the pending role proposals a PAT or OAuth grant made (`t:<id>` / `g:<id>`). */
  expireRoleProposalsOf(credential: string): Promise<ProposalAudit[]>;
  /** #1372: the newest role proposals. */
  listRoleProposals(): Promise<{
    proposals: BusRoleProposal[];
    expired: ProposalAudit[];
    /** #3132: the current holder of each pending proposal: live, or away since (ms). */
    holders: Record<string, { live: boolean; since: number | null }>;
    /** #3314: hub-side move context per pending repoint proposal, for handover transfer counts. */
    transferContext?: Record<string, RoleTransferContext>;
  }>;
};

type RoleTransferContext = {
  roleId: string;
  namespace: string;
  priorName: string;
  priorNamespace: string;
  priorIdentity: string | null;
  heldFrom: number;
  carriedPages: string[];
  priorMoves: {
    fromNs: string;
    fromLname: string;
    fromIdentity: string | null;
    heldFrom: number;
    at: number;
  }[];
  mentions: number;
};

/**
 * True when the bus routes answer: BUS_HUB bound, and not a hosted install
 * (until #1299), unless the install's provisioned FEATURES carry "bus" (the
 * interim switch for staging and the red line; dropped at the gate lift).
 */
export const busOn = (
  env: Pick<Env, "BUS_HUB" | "HOSTED" | "FEATURES">,
): boolean =>
  env.BUS_HUB !== undefined &&
  (env.HOSTED !== "1" || parseFeatures(env.FEATURES).includes("bus"));

/** The member's BusHub, or null without the binding. Never call before a D1 check (see above). */
export function busHub(
  env: Pick<Env, "BUS_HUB">,
  userId: string,
): BusHubRpc | null {
  const ns = env.BUS_HUB;
  if (!ns) return null;
  return ns.get(ns.idFromName(`bus:${userId}`)) as unknown as BusHubRpc;
}

/**
 * #1299: the reserved hub the PAT-callable ping touches. Never a member's:
 * a user id is never "~ping", so `bus:${userId}` cannot equal it.
 */
export const BUS_PING_HUB_NAME = "bus:~ping";

/**
 * #1299: whether the reserved ping hub (never a member's) answers within
 * BUS_HUB_TIMEOUT_MS. Throws not_found while the bus is off.
 */
export async function busPing(env: Env): Promise<boolean> {
  if (!busOn(env)) throw new ApiError("not_found", "Not found");
  const ns = env.BUS_HUB;
  if (!ns) throw new ApiError("not_found", "Not found");
  const hub = ns.get(ns.idFromName(BUS_PING_HUB_NAME)) as unknown as BusHubRpc;
  return (await within(hub.ping(), BUS_HUB_TIMEOUT_MS)) === true;
}

/**
 * #3593: the most the link verdict RPC may delay a request. The proof
 * lookup's own bound: under CI load 400 ms made "unknown" verdicts, which
 * refuse writes. Paid only when the hub is slow.
 */
export const LINK_VERDICT_MS = 1_500;

/** #3593: what the hub said about a credential: linked before, never linked, or no answer. */
export type LinkVerdict = "must" | "never" | "unknown";

/**
 * #3593: tells the member's hub whether this call of credential `cred`
 * ("grant:<id>" or "token:<id>") linked, and whether the credential is
 * must-link (it has linked before). One RPC per request, skipped when there
 * is nothing to record (not linked and not a write call). Never throws.
 * A hub that does not answer (timeout, error) is "unknown", never "never":
 * an unproven write is then refused as retryable, unless the member has no
 * bus machine on this instance (nothing could ever have linked).
 */
export async function reportLink(
  env: Env,
  userId: string,
  cred: string,
  link: { identity?: AgentIdentity; why?: UnlinkedWhy; writeCall?: boolean },
): Promise<LinkVerdict> {
  if (!busOn(env)) return "never";
  const linked = link.identity !== undefined;
  const call = link.writeCall === true;
  if (!linked && !call) return "never";
  let answer: { mustLink: boolean } | null = null;
  try {
    const hub = busHub(env, userId);
    if (!hub) return "never";
    answer = await within(
      hub.linkVerdict({
        cred,
        linked,
        call,
        ...(link.identity ? { ref: link.identity.identityId } : {}),
        ...(link.why ? { why: link.why } : {}),
      }),
      lookupBounds.verdict,
    );
  } catch (e) {
    logError("bus_link_verdict_failed", e);
  }
  if (answer) return answer.mustLink ? "must" : "never";
  // A linked call needs no verdict to go ahead.
  if (linked) return "unknown";
  try {
    return (await machineLinkState(env, userId)) === "none"
      ? "never"
      : "unknown";
  } catch (e) {
    logError("bus_link_state_failed", e);
    return "unknown";
  }
}

/** #3593: the member's link report (credentials that linked, recent proof-less writes), or null without the bus. */
export async function linkReportOf(
  env: Env,
  userId: string,
): Promise<LinkReport | null> {
  if (!busOn(env)) return null;
  const hub = busHub(env, userId);
  return hub ? await hub.linkReport() : null;
}

/**
 * `p`, or null once `ms` passes (the promise keeps running; its rejection is
 * logged). `ms` null awaits `p` itself with no deadline (tests only, #2700).
 */
export async function within<T>(
  p: Promise<T>,
  ms: number | null,
): Promise<T | null> {
  if (ms === null) return await p;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<null>((r) => {
    timer = setTimeout(() => r(null), ms);
  });
  try {
    return await Promise.race([p, late]);
  } finally {
    clearTimeout(timer);
  }
}

type MachineDbRow = {
  busVersion?: string | null;
  id: string;
  label: string;
  createdAt: number;
  lastUsedAt: number | null;
  revokedAt: number | null;
};

const MACHINES_OF = `select id, label, bus_version as busVersion, created_at as createdAt, last_used_at as lastUsedAt,
    revoked_at as revokedAt from bus_machines
  where user_id = ?1 and (revoked_at is null or revoked_at > ?2)
  order by (revoked_at is null) desc, created_at desc, rowid desc limit ?3`;

const iso = (ms: number) => new Date(ms).toISOString();

/** The member's hub snapshot when one exists and answers within BUS_HUB_TIMEOUT_MS; else null. */
async function hubSnapshot(
  env: Env,
  userId: string,
  everConnected: boolean,
  opts: { away?: boolean; roles?: boolean } = {},
): Promise<{
  connected: Set<string>;
  agents: BusAgent[];
  roles?: BusRole[];
} | null> {
  if (!busOn(env) || !everConnected) return null;
  const hub = busHub(env, userId);
  if (!hub) return null;
  try {
    const s = await within(
      hub.snapshot(opts.away || opts.roles ? opts : undefined),
      BUS_HUB_TIMEOUT_MS,
    );
    return (
      s && { connected: new Set(s.connected), agents: s.agents, roles: s.roles }
    );
  } catch (e) {
    logError("bus_snapshot_failed", e);
    return null;
  }
}

const ASSISTANT_SEND_STATES_BATCH = 50;

export type AssistantSendStatesResult =
  | { kind: "ok"; states: Record<string, AssistantSendState> }
  | { kind: "offline" }
  | { kind: "unavailable"; states: Record<string, AssistantSendState> };

/**
 * #6024: reconciles unresolved Library @Assistant bus sends against the
 * member's BusHub (receipt ack state + live agent/role presence) in bounded
 * batches of 50. Never creates a DO when the member has no active non-revoked
 * connected machine, and never throws on hub error.
 */
export async function assistantSendStates(
  env: Env,
  userId: string,
  sends: readonly { chainId: string; agent: string }[],
): Promise<AssistantSendStatesResult | null> {
  if (!busOn(env) || sends.length === 0) return null;
  const active = await stmt(
    env.DB,
    "select 1 as ok from bus_machines where user_id = ? and last_used_at is not null and revoked_at is null limit 1",
  )
    .bind(userId)
    .first<{ ok: number }>();
  if (!active) return { kind: "offline" };
  const hub = busHub(env, userId);
  if (!hub) return { kind: "unavailable", states: {} };
  const states: Record<string, AssistantSendState> = {};
  let failed = false;
  for (let i = 0; i < sends.length; i += ASSISTANT_SEND_STATES_BATCH) {
    const chunk = sends.slice(i, i + ASSISTANT_SEND_STATES_BATCH);
    try {
      const part = await within(
        hub.assistantSendStates(userId, chunk),
        BUS_HUB_TIMEOUT_MS,
      );
      if (part) Object.assign(states, part);
      else failed = true;
    } catch (e) {
      logError("bus_assistant_send_states_failed", e);
      failed = true;
    }
  }
  return failed ? { kind: "unavailable", states } : { kind: "ok", states };
}

export type BusView = {
  roles?: BusRole[];
  machines: BusMachine[];
  agents: BusAgent[];
  /**
   * Whether the hub's state is known. True when the hub was read, or when no
   * unrevoked machine ever connected (none can be connected: agents [] and
   * every `connected` false). False when the bus is off (unbound or hosted),
   * or when a machine has connected but the hub read failed or timed out
   * (`connected` then null for it).
   */
  live: boolean;
  /** The hub itself answered this read (so an agent it does not list is positively not there). */
  read: boolean;
};

/**
 * The member's machines (D1) and agents (their BusHub, one read, at most
 * BUS_HUB_TIMEOUT_MS). Never throws on the hub side: an unbound, hosted,
 * slow or failing hub gives the D1 rows with `connected` null. A member with
 * no machine that ever connected never reaches a DO.
 */
export async function busView(
  env: Env,
  userId: string,
  /** Also the agents away (closed, name kept): the @ menu lists them as away. */
  opts: { away?: boolean; roles?: boolean; versions?: boolean } = {},
): Promise<BusView> {
  const { results } = await stmt(env.DB, MACHINES_OF)
    .bind(userId, Date.now() - REVOKED_MACHINE_VISIBLE_MS, MAX_LISTED)
    .all<MachineDbRow>();
  const snap = await hubSnapshot(
    env,
    userId,
    results.some((m) => m.lastUsedAt !== null),
    opts,
  );
  const machines = results.map((m) => ({
    ...machineOf(m, snap?.connected ?? null),
    ...(opts.versions ? { busVersion: m.busVersion ?? null } : {}),
  }));
  // Every active machine is listed (MAX_ACTIVE_MACHINES == MAX_LISTED).
  const mayBeLive = results.some(
    (m) => m.revokedAt === null && m.lastUsedAt !== null,
  );
  return {
    machines,
    agents: snap?.agents ?? [],
    ...(opts.roles ? { roles: snap?.roles ?? [] } : {}),
    live: snap !== null || (busOn(env) && !mayBeLive),
    read: snap !== null,
  };
}

/** A D1 row as the API shape; `connected` null when the hub wasn't read (or couldn't be) and it may be connected. */
function machineOf(m: MachineDbRow, connected: Set<string> | null): BusMachine {
  return {
    id: m.id,
    label: m.label,
    createdAt: iso(m.createdAt),
    lastUsedAt: m.lastUsedAt === null ? null : iso(m.lastUsedAt),
    revokedAt: m.revokedAt === null ? null : iso(m.revokedAt),
    connected:
      m.revokedAt !== null
        ? false
        : connected === null
          ? m.lastUsedAt === null
            ? false
            : null
          : connected.has(m.id),
  };
}

const MACHINE_OF = `select id, label, created_at as createdAt, last_used_at as lastUsedAt,
    revoked_at as revokedAt from bus_machines where id = ?1 and user_id = ?2`;

/**
 * The member's machine `id` (revoked or not) from D1 alone, or null when it
 * is unknown or another member's. No hub read: `connected` is false when it
 * can't be connected, else null.
 */
export async function busMachine(
  env: Env,
  userId: string,
  id: string,
): Promise<BusMachine | null> {
  const m = await stmt(env.DB, MACHINE_OF)
    .bind(id, userId)
    .first<MachineDbRow>();
  return m ? machineOf(m, null) : null;
}

/** The member's machines, newest active first, then revoked (at most 100). */
export async function listBusMachines(
  env: Env,
  userId: string,
  versions = false,
): Promise<BusMachine[]> {
  return (await busView(env, userId, { versions })).machines;
}

/** The member's open agents and, on request, retained away sessions.
 * Returns [] with live false when the hub can't be read. */
export async function listBusAgents(
  env: Env,
  userId: string,
  opts: { away?: boolean } = {},
): Promise<{ agents: BusAgent[]; live: boolean }> {
  const v = await busView(env, userId, opts);
  return { agents: v.agents, live: v.live };
}

const REVOKE_ONE = `update bus_machines set revoked_at = ?3
  where id = ?1 and user_id = ?2 and revoked_at is null`;
const ONE_OF = `select last_used_at as lastUsedAt, revoked_at as revokedAt
  from bus_machines where id = ?1 and user_id = ?2`;

/**
 * Revokes the member's machine `id` (D1, so its token is refused at once),
 * then closes its sockets on their BusHub. Idempotent: an already revoked
 * machine of theirs is closed again and resolves true. False (the route's
 * 404) when the id is unknown or another member's. Throws 503
 * revoke_not_closed when the hub could not close the sockets (the token is
 * already refused): retrying is safe.
 */
export async function revokeBusMachine(
  env: Env,
  userId: string,
  id: string,
): Promise<boolean> {
  // machine.revoke: the machine's state is this D1 row (the hub only closes
  // sockets), so the audit row shares the batch and lands only when the
  // revoke changed a row: a repeat, or another member's id, writes none.
  const was = await stmt(
    env.DB,
    "select label from bus_machines where id = ?1 and user_id = ?2",
  )
    .bind(id, userId)
    .first<{ label: string }>();
  const [, , row] = await env.DB.batch([
    stmt(env.DB, REVOKE_ONE).bind(id, userId, Date.now()),
    audit(
      env,
      "machine.revoke",
      { type: "bus_machine", id },
      userActor(userId),
      {
        when: { sql: "changes() > 0", args: [] },
        detail: { label: auditText(was?.label ?? "") },
      },
    ),
    stmt(env.DB, ONE_OF).bind(id, userId),
  ]);
  const m = row?.results[0] as
    | { lastUsedAt: number | null; revokedAt: number | null }
    | undefined;
  if (!m) return false;
  // Never connected: no hub holds a socket for it (and none is created).
  if (m.lastUsedAt === null) return true;
  const hub = busHub(env, userId);
  if (!hub) return true;
  try {
    const done = await within(hub.revokeMachine(id), BUS_HUB_TIMEOUT_MS * 5);
    if (done === null) throw new Error("bus hub timed out");
  } catch (e) {
    logError("bus_revoke_close_failed", e);
    throw new ApiError(
      "revoke_not_closed",
      "The machine is revoked, but its connection could not be closed yet. Try again.",
    );
  }
  return true;
}

// #4270: a desktop sign-in enrolls one machine, tied to the token it minted
// (bus_machines.desktop_token_id). The bound is a ceiling, not a page.
const DESKTOP_MACHINES_MAX = 10;
const DESKTOP_MACHINES = `select id, label from bus_machines
  where desktop_token_id = ?1 and user_id = ?2 and revoked_at is null
  order by created_at limit ?3`;
// Only once that token is revoked, so it lands in the batch that revokes it
// and never on a revoke that changed nothing of the caller's.
const REVOKE_WITH_TOKEN = `update bus_machines set revoked_at = ?3
  where id = ?1 and user_id = ?2 and revoked_at is null and desktop_token_id = ?4
    and exists (select 1 from tokens t
      where t.id = ?4 and t.user_id = ?2 and t.revoked_at is not null)`;

/** A machine a desktop sign-in enrolled, as its token's revoke needs it. */
export type DesktopMachine = { id: string; label: string };

/** The member's live machines that the desktop sign-in of token `tokenId` enrolled (#4270). */
export async function desktopMachinesOfToken(
  env: Pick<Env, "DB">,
  userId: string,
  tokenId: string,
): Promise<DesktopMachine[]> {
  const r = await stmt(env.DB, DESKTOP_MACHINES)
    .bind(tokenId, userId, DESKTOP_MACHINES_MAX)
    .all<DesktopMachine>();
  return r.results;
}

/**
 * #4270: statements for the batch that revokes token `tokenId`, placed after
 * its revoke: each machine that sign-in enrolled is revoked in D1 (its token
 * is refused at once) with its machine.revoke audit row, and only when the
 * token is revoked. Close their sockets with closeDesktopMachines after.
 */
export function revokeDesktopMachinesWithToken(
  env: Env,
  userId: string,
  tokenId: string,
  machines: readonly DesktopMachine[],
  now: number,
): D1PreparedStatement[] {
  return machines.flatMap((m) => [
    stmt(env.DB, REVOKE_WITH_TOKEN).bind(m.id, userId, now, tokenId),
    audit(
      env,
      "machine.revoke",
      { type: "bus_machine", id: m.id },
      userActor(userId),
      {
        when: { sql: "changes() > 0", args: [] },
        detail: { label: auditText(m.label), via: "desktop_sign_out" },
      },
    ),
  ]);
}

/**
 * #4270: closes the sockets of machines revokeDesktopMachinesWithToken
 * revoked, on the member's BusHub (as revokeBusMachine does; the D1 revoke
 * there is a no-op now). Never throws: the tokens are already refused, and a
 * hub that could not be reached drops the socket at its next authz.
 */
export async function closeDesktopMachines(
  env: Env,
  userId: string,
  machines: readonly DesktopMachine[],
): Promise<void> {
  for (const m of machines) {
    try {
      await revokeBusMachine(env, userId, m.id);
    } catch (e) {
      logError("bus_desktop_machine_close_failed", e);
    }
  }
}

/** Whether `userId` has a machine that ever connected (so a BusHub may exist). */
export async function hasConnectedMachine(
  env: Pick<Env, "DB">,
  userId: string,
): Promise<boolean> {
  const r = await stmt(
    env.DB,
    "select 1 as x from bus_machines where user_id = ?1 and last_used_at is not null limit 1",
  )
    .bind(userId)
    .first<{ x: number }>();
  return r !== null;
}

/**
 * #3290: coarse machine-connection state for `userId` on this instance, in one
 * indexed D1 read:
 * - `none`: never approved a bus machine on this instance
 * - `revoked`: approved machine(s) exist, all revoked
 * - `pending`: at least one active machine exists, none ever connected yet
 * - `connected`: at least one active machine has connected
 */
export async function machineLinkState(
  env: Pick<Env, "DB">,
  userId: string,
): Promise<"none" | "connected" | "pending" | "revoked"> {
  const r = await stmt(
    env.DB,
    `select count(*) as total,
            sum(case when revoked_at is null then 1 else 0 end) as active,
            sum(case when revoked_at is null and last_used_at is not null then 1 else 0 end) as connected
       from bus_machines where user_id = ?1`,
  )
    .bind(userId)
    .first<{
      total: number;
      active: number | null;
      connected: number | null;
    }>();
  if (!r || r.total === 0) return "none";
  if ((r.active ?? 0) === 0) return "revoked";
  if ((r.connected ?? 0) === 0) return "pending";
  return "connected";
}

/**
 * #1890: the identity of `userId`'s own agent at `address`, from that member's
 * hub only (the caller takes `userId` from a roster entry the server
 * validated, never from client input). A miss, a slow or failing hub give
 * null; this never throws.
 */
export async function agentIdentityOf(
  env: Env,
  userId: string,
  address: { namespace: string; name: string },
): Promise<{ identityId: string; kind: string } | null> {
  try {
    if (!busOn(env)) return null;
    return await within(
      (async () => {
        if (!(await hasConnectedMachine(env, userId))) return null;
        const hub = busHub(env, userId);
        return hub
          ? await hub.identityOf(address.namespace, address.name)
          : null;
      })(),
      lookupBounds.link,
    );
  } catch (e) {
    logError("bus_identity_lookup_failed", e);
    return null;
  }
}

/**
 * #1889: the current bus names of `userId`'s own agents by identity id, from
 * that member's hub only (the caller takes `userId` from the stored owner of a
 * comment or party). More than NAMES_OF_MAX ids go in several hub calls of
 * that size, all under the one LINK_LOOKUP_MS bound. The hasConnectedMachine
 * gate means "ever connected": a member whose machine never connected has no
 * hub to ask. A miss, a slow or failing hub give an empty map (the caller keeps
 * the stored name); never throws.
 */
export async function agentNamesOf(
  env: Env,
  userId: string,
  identityIds: string[],
): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  for (const [id, f] of await agentFacesOf(env, userId, identityIds))
    if (f.name) out.set(id, f.name);
  return out;
}

/** Server-only profile. A timeout is not evidence that a session went away. */
export async function agentSessionOf(
  env: Env,
  owner: string,
  identityId: string,
) {
  try {
    if (!busOn(env)) return undefined;
    if (!(await hasConnectedMachine(env, owner))) return null;
    const hub = busHub(env, owner);
    if (!hub || typeof hub.profileOf !== "function") return undefined;
    const result = await within(
      hub.profileOf(identityId).then((session) => ({ session })),
      lookupBounds.link,
    );
    return result?.session;
  } catch (e) {
    logError("bus_profile_lookup_failed", e);
    return undefined;
  }
}

/** An agent identity's current bus name and role (#3132), as namesOf reads them. */
export type AgentFaceRow = Omit<AgentNameRow, "identityId">;

/**
 * #1889 agentNamesOf, with each identity's role (#3132): the role its
 * session holds, or the role it handed on and who holds that now.
 */
export async function agentFacesOf(
  env: Env,
  userId: string,
  identityIds: string[],
): Promise<Map<string, AgentFaceRow>> {
  const out = new Map<string, AgentFaceRow>();
  try {
    const busIds = identityIds.filter((id) => id !== HOSTED_AI_IDENTITY_ID);
    if (!busOn(env) || busIds.length === 0) return out;
    const rows = await within(
      (async () => {
        if (!(await hasConnectedMachine(env, userId))) return null;
        const hub = busHub(env, userId);
        if (!hub) return null;
        const chunks: string[][] = [];
        for (let i = 0; i < busIds.length; i += NAMES_OF_MAX)
          chunks.push(busIds.slice(i, i + NAMES_OF_MAX));
        return (
          await Promise.all(chunks.map((ids) => hub.namesOf(ids)))
        ).flat();
      })(),
      lookupBounds.face,
    );
    for (const { identityId, ...face } of rows ?? []) out.set(identityId, face);
  } catch (e) {
    logError("bus_names_lookup_failed", e);
  }
  return out;
}

export type { RoleFaceRow };

/**
 * #3335: the current name and holder of `userId`'s own roles by role id, from
 * that member's hub only. Same bounds and fail-soft rules as `agentFacesOf`.
 * `onMiss`: the hub was asked and did not answer (slow, failing or unbound),
 * which an empty map alone cannot say: a role the answer lacks is gone.
 */
export async function roleFacesOf(
  env: Env,
  userId: string,
  roleIds: string[],
  onMiss?: () => void,
): Promise<Map<string, RoleFaceRow>> {
  const out = new Map<string, RoleFaceRow>();
  try {
    if (!busOn(env) || roleIds.length === 0) return out;
    const rows = await within(
      (async () => {
        if (!(await hasConnectedMachine(env, userId))) return [];
        const hub = busHub(env, userId);
        if (!hub || typeof hub.rolesOf === "undefined") return null;
        const chunks: string[][] = [];
        for (let i = 0; i < roleIds.length; i += NAMES_OF_MAX)
          chunks.push(roleIds.slice(i, i + NAMES_OF_MAX));
        return (
          await Promise.all(chunks.map((ids) => hub.rolesOf(ids)))
        ).flat();
      })(),
      lookupBounds.face,
    );
    if (!rows) onMiss?.();
    for (const r of rows ?? []) out.set(r.roleId, r);
  } catch (e) {
    logError("bus_roles_lookup_failed", e);
    onMiss?.();
  }
  return out;
}

/**
 * #3132: the live holder of the role the session `identityId` handed on, for
 * something it began at `originAt` while it held it (bus/roles.ts
 * roleForward), as an asker address, or null: no such move, no live holder,
 * or the hub didn't answer (fail closed, #2224). Never throws.
 */
export async function roleHolderFor(
  env: Env,
  userId: string,
  identityId: string,
  originAt: number,
): Promise<{ namespace: string; name: string; identityId?: string } | null> {
  try {
    if (!busOn(env)) return null;
    return await within(
      (async () => {
        if (!(await hasConnectedMachine(env, userId))) return null;
        const hub = busHub(env, userId);
        if (!hub) return null;
        return hub.roleHolderFor(identityId, originAt);
      })(),
      lookupBounds.link,
    );
  } catch (e) {
    logError("bus_role_holder_lookup_failed", e);
    return null;
  }
}

/**
 * #3973: whether an ask posted by `identityId` at `originAt` moved with a role
 * handover (roles.ts `roleAskOwner`), and the current live holder's identity id
 * if any. Returns `{ moved: false }` when the bus is off or the user has never
 * connected a machine; returns `null` when the hub lookup fails or times out so
 * callers fail closed. Never throws.
 */
export async function roleAskOwnerFor(
  env: Env,
  userId: string,
  identityId: string,
  originAt: number,
): Promise<RoleAskOwner | null> {
  try {
    if (!busOn(env)) return { moved: false };
    return await within(
      (async () => {
        if (!(await hasConnectedMachine(env, userId))) return { moved: false };
        const hub = busHub(env, userId);
        if (!hub || typeof hub.roleAskOwner === "undefined") return null;
        return await hub.roleAskOwner(identityId, originAt);
      })(),
      lookupBounds.link,
    );
  } catch (e) {
    logError("bus_role_ask_owner_lookup_failed", e);
    return null;
  }
}

/**
 * #2512: which of `userId`'s own agents (identity ids) wait on their owner now,
 * with the time (ms) they started, from that member's hub only. A miss, a slow
 * or failing hub give an empty map; never throws.
 */
export async function agentsWaitingOn(
  env: Env,
  userId: string,
  identityIds: string[],
): Promise<Map<string, number>> {
  const out = new Map<string, number>();
  try {
    const busIds = identityIds.filter((id) => id !== HOSTED_AI_IDENTITY_ID);
    if (!busOn(env) || busIds.length === 0) return out;
    const rows = await within(
      (async () => {
        if (!(await hasConnectedMachine(env, userId))) return null;
        const hub = busHub(env, userId);
        if (!hub) return null;
        const chunks: string[][] = [];
        for (let i = 0; i < busIds.length; i += NAMES_OF_MAX)
          chunks.push(busIds.slice(i, i + NAMES_OF_MAX));
        return (
          await Promise.all(chunks.map((ids) => hub.waitingOf(ids)))
        ).flat();
      })(),
      lookupBounds.link,
    );
    for (const r of rows ?? []) out.set(r.identityId, r.since);
  } catch (e) {
    logError("bus_waiting_lookup_failed", e);
  }
  return out;
}

/** #4904: batch all of the caller's sessions under one deadline, including D1.
 * A missing hub, timeout or failure must never be treated as a disconnect. */
export async function agentPresenceOf(
  env: Env,
  userId: string,
  targets: PresenceTarget[],
): Promise<(AgentPresence | null)[]> {
  if (!busOn(env) || !targets.length) return [];
  try {
    const rows = await within(
      (async () => {
        if (!(await hasConnectedMachine(env, userId))) return [];
        const hub = busHub(env, userId);
        if (!hub) return [];
        const chunks = [];
        for (let i = 0; i < targets.length; i += NAMES_OF_MAX)
          chunks.push(hub.presenceOf(targets.slice(i, i + NAMES_OF_MAX)));
        return (await Promise.all(chunks)).flat();
      })(),
      lookupBounds.link,
    );
    return rows ?? [];
  } catch (e) {
    logError("bus_presence_lookup_failed", e);
    return [];
  }
}

export type BusyLookupResult = {
  identities: Map<string, DeliveryPresence>;
  roles: Map<string, DeliveryPresence>;
  names: Map<string, DeliveryPresence>;
};

/**
 * #3425: delivery presence for queued notices. A missing row, failed lookup
 * or timeout gives no evidence that the agent is busy or offline.
 */
export async function agentsBusyOn(
  env: Env,
  userId: string,
  query: { identities?: string[]; roles?: string[]; names?: string[] },
): Promise<BusyLookupResult> {
  const out: BusyLookupResult = {
    identities: new Map(),
    roles: new Map(),
    names: new Map(),
  };
  try {
    const identities = query.identities ?? [];
    const roles = query.roles ?? [];
    const names = query.names ?? [];
    if (
      !busOn(env) ||
      (identities.length === 0 && roles.length === 0 && names.length === 0)
    )
      return out;
    const res = await within(
      (async () => {
        if (!(await hasConnectedMachine(env, userId))) return null;
        const hub = busHub(env, userId);
        if (!hub) return null;
        return hub.busyOf({ identities, roles, names });
      })(),
      lookupBounds.link,
    );
    if (!res) return out;
    for (const r of res.identities) out.identities.set(r.id, r);
    for (const r of res.roles) out.roles.set(r.id, r);
    for (const r of res.names) out.names.set(r.name, r);
  } catch (e) {
    logError("bus_busy_lookup_failed", e);
  }
  return out;
}

/** #1822: how long an identity or name lookup waits before it gives up. */
export const LINK_LOOKUP_MS = 300;

/**
 * #5687: how long a current agent or role face lookup waits, as
 * PROOF_LOOKUP_MS does. A view is often read right after a delivery to the
 * same hub, and 300 ms dropped the face of a live, linked role.
 */
export const FACE_LOOKUP_MS = 1500;

/**
 * Production deadlines for identity lookups, face lookups and credential link
 * verdicts. Tests can set the relevant bound to null to await the real hub
 * response. The test runner still bounds a hung RPC.
 */
export const lookupBounds: {
  link: number | null;
  face: number | null;
  verdict: number | null;
} = {
  link: LINK_LOOKUP_MS,
  face: FACE_LOOKUP_MS,
  verdict: LINK_VERDICT_MS,
};

/**
 * #2110: the most /mcp waits for a proof lookup (lookupProof only) before the
 * request goes on unlinked. 300 ms cut off slow successes (a cold hub, a busy
 * one); a lookup that answers sooner still costs only its own time (within).
 */
export const PROOF_LOOKUP_MS = 1500;

/**
 * #3393: how long `BusHub.agentByNativeRef` waits event-driven for a connected
 * daemon's `agent_up` when a well-formed native session ID is not registered yet.
 */
export const NATIVE_ARRIVE_WAIT_MS = 2000;

/**
 * #3393: Worker-side timeout wrapping `lookupNativeSession` (D1 machine check +
 * `BusHub.agentByNativeRef` wait), strictly above `NATIVE_ARRIVE_WAIT_MS` so
 * the hub's own deadline settles as `unbound` rather than a Worker timeout.
 */
export const NATIVE_LOOKUP_MS = 3000;

/** #3661: how long a daemon has to confirm an away native session. */
export const NATIVE_CONFIRM_MS = 2000;

/** #2110: a successful lookup at least this slow is logged (bus_link_lookup_ok). */
export const LINK_LOOKUP_SLOW_MS = 150;

/**
 * #1822: the one lookup: asks ONLY the hub of `userId`, the owner of the
 * request's credential, which session `proof` belongs to. Person-scoped by
 * construction: another member's proof is not in this member's hub. A miss, a
 * malformed value, a slow or failing hub all give null; this never throws.
 */
async function lookupProof(
  env: Env,
  userId: string,
  proof: unknown,
  /** #2793 S3b: whether the request is a tools/call (read lazily, only on a miss). */
  isToolsCall: () => boolean = () => false,
  ctx?: Pick<ExecutionContext, "waitUntil">,
): Promise<{
  identity?: AgentIdentity;
  why?: UnlinkedWhy;
  late?: LateVersion;
}> {
  const t0 = Date.now();
  // #2110: one line per lookup that gives no identity, so a flapping link is
  // visible. Reason and elapsed ms only: never the proof, its hash or a token.
  const none = (
    reason: "timeout" | "miss" | "no_machine" | "error" | "malformed",
    why?: string,
  ): { why: UnlinkedWhy } => {
    logInfo("bus_link_lookup_none", {
      reason,
      ...(why ? { why } : {}),
      ms: Date.now() - t0,
    });
    // The tool result's note (#2688, #3290): a miss's own reason, else the failure's.
    const known = [
      "unbound",
      "closed",
      "unlinked",
      "revoked",
      "not_added",
      "daemon_offline",
      "other",
      "no_hub",
    ];
    return {
      why:
        reason === "miss"
          ? ((known.includes(why ?? "") ? why : "other") as UnlinkedWhy)
          : (reason as UnlinkedWhy),
    };
  };
  try {
    const p = LinkProofSchema.safeParse(proof);
    if (!busOn(env)) return {};
    // A proof that is not one (a helper's output changed, a header mangled on
    // the way): logged with its shape only, never its value.
    if (!p.success)
      return none(
        "malformed",
        typeof proof === "string"
          ? `string_len_${Math.min(proof.length, 512)}`
          : typeof proof,
      );
    // One bound for the machine read + agentByProof lookup (PROOF_LOOKUP_MS),
    // so a slow D1 read or hung hub still times out at 1.5 s. If agentByProof
    // answered null on a tools/call, awaitProofLink runs under its own bounded
    // window (strictly above PROOF_GUEST_WAIT_MS = 1.8 s) so a peer guest can
    // flush its transcript and bind on its very first write (#3290).
    const fast = await within(
      (async (): Promise<{
        id: AgentIdentity | null;
        why?: string;
        hub?: ReturnType<typeof busHub>;
        hash?: string;
      }> => {
        const state = await machineLinkState(env, userId);
        if (state === "none") return { id: null, why: "not_added" };
        if (state === "revoked") return { id: null, why: "revoked" };
        if (state === "pending") return { id: null, why: "daemon_offline" };
        const hub = busHub(env, userId);
        if (!hub) return { id: null, why: "no_hub" };
        const hash = await sha256Hex(p.data);
        const id = await hub.agentByProof(hash);
        if (id) return { id };
        return { id: null, hub, hash };
      })(),
      PROOF_LOOKUP_MS,
    );
    if (fast === null) return none("timeout");
    let r: { id: AgentIdentity | null; why?: string } | null = fast;
    if (fast.id === null && fast.hub && fast.hash !== undefined) {
      const hub = fast.hub;
      const hash = fast.hash;
      const toolsCall = isToolsCall();
      const guestBound =
        toolsCall && typeof hub.awaitProofLink === "function"
          ? 2_200
          : PROOF_LOOKUP_MS;
      r = await within(
        (async (): Promise<{ id: AgentIdentity | null; why?: string }> => {
          if (toolsCall) {
            if (typeof hub.awaitProofLink === "function") {
              const linked = await hub.awaitProofLink(hash);
              if (linked.identity) return { id: linked.identity };
            } else {
              const pr = Promise.resolve()
                .then(() => hub.proofSeen(hash))
                .catch((e) => logError("bus_proof_seen_failed", e));
              ctx?.waitUntil(pr);
            }
          }
          let why: string;
          try {
            why = await hub.proofMissReason(hash);
          } catch {
            why = "error";
          }
          return { id: null, why };
        })(),
        guestBound,
      );
    }
    if (r === null) return none("timeout");
    if (r.id === null) return none("miss", r.why);
    const ms = Date.now() - t0;
    if (ms >= LINK_LOOKUP_SLOW_MS) logInfo("bus_link_lookup_ok", { ms });
    return { identity: r.id };
  } catch (e) {
    logError("bus_link_lookup_failed", e);
    return none("error");
  }
}

/**
 * #1856: takes the reserved proof argument out of a tools/call body, so no
 * schema check, handler, audit row or error text ever sees it. Returns the body
 * to forward (the original bytes when nothing was removed) and the proof the
 * call(s) carried: undefined when none carried one. In a JSON-RPC batch every
 * tools/call must carry the SAME value (a missing one counts as a different
 * value), else the whole request is unlinked (`proof: null`); other methods
 * are never read or changed. A body that is not JSON is left as it is.
 */
function takeProofArg(text: string): {
  text: string;
  proof?: unknown;
  poisoned?: true;
} {
  // The key could be written with JSON escapes (\u005f), so a body is only
  // parsed when it names the key or has any \u escape: ordinary bodies are not.
  if (!text.includes(LINK_PROOF_ARG) && !text.includes("\\u")) return { text };
  let msg: unknown;
  try {
    msg = JSON.parse(text);
  } catch {
    return { text };
  }
  const items = Array.isArray(msg) ? msg : [msg];
  const MISSING = Symbol("missing");
  const seen: unknown[] = [];
  let removed = false;
  for (const m of items) {
    const rec = m as { method?: unknown; params?: { arguments?: unknown } };
    if (rec === null || typeof rec !== "object" || rec.method !== "tools/call")
      continue;
    const args = rec.params?.arguments;
    if (args !== null && typeof args === "object" && LINK_PROOF_ARG in args) {
      seen.push((args as Record<string, unknown>)[LINK_PROOF_ARG]);
      delete (args as Record<string, unknown>)[LINK_PROOF_ARG];
      removed = true;
    } else seen.push(MISSING);
  }
  if (!removed) return { text };
  const first = seen[0];
  const same =
    first !== MISSING &&
    seen.every((v) => typeof v === "string" && v === first);
  try {
    return { text: JSON.stringify(msg), proof: same ? first : null };
  } catch (e) {
    // workerd parses deeper nesting than it can stringify. The key was seen
    // and removed from the parsed copy, so the original bytes must not go on:
    // fail closed with a body the handler refuses (-32700), unlinked.
    logError("bus_link_reencode_failed", e);
    return { text: UNPARSEABLE, proof: null, poisoned: true };
  }
}

/** Only the envelope facts needed by the stateless MCP transport. */
export type McpEnvelope = {
  initializeVersion?: string;
  perRequest?: true;
};

/** Reuse the write-tool check's parse for presence instead of cloning and
 * decoding the same POST body again. No arguments or proof leave this check. */
function bodyFacts(
  text: string | undefined,
): McpEnvelope & { writeCall: boolean } {
  if (text === undefined) return { writeCall: false };
  try {
    const msg: unknown = JSON.parse(text);
    const writeCall = (Array.isArray(msg) ? msg : [msg]).some((m) => {
      if (m === null || typeof m !== "object") return false;
      const r = m as { method?: unknown; params?: { name?: unknown } };
      return (
        r.method === "tools/call" &&
        typeof r.params?.name === "string" &&
        (WRITE_TOOLS.has(r.params.name) ||
          MEMORY_WRITE_TOOLS.has(r.params.name))
      );
    });
    const facts: McpEnvelope & { writeCall: boolean } = { writeCall };
    if (msg && typeof msg === "object" && !Array.isArray(msg)) {
      const m = msg as {
        method?: unknown;
        id?: unknown;
        params?: { protocolVersion?: unknown; _meta?: Record<string, unknown> };
      };
      if (
        m.params?._meta?.["io.modelcontextprotocol/protocolVersion"] !==
        undefined
      )
        facts.perRequest = true;
      if (
        m.method === "initialize" &&
        (typeof m.id === "number" || typeof m.id === "string") &&
        typeof m.params?.protocolVersion === "string"
      )
        facts.initializeVersion = m.params.protocolVersion;
    }
    return facts;
  } catch {
    return { writeCall: false };
  }
}

/** #2793 S3b: whether a JSON-RPC body (one message or a batch) holds a `tools/call`. Never throws. */
function bodyHasToolsCall(text: string | undefined): boolean {
  if (text === undefined) return false;
  try {
    const msg: unknown = JSON.parse(text);
    return (Array.isArray(msg) ? msg : [msg]).some(
      (m) =>
        m !== null &&
        typeof m === "object" &&
        (m as { method?: unknown }).method === "tools/call",
    );
  } catch {
    return false;
  }
}

/** Not JSON: the handler answers it with its usual parse error. */
const UNPARSEABLE = "{";

const asRecord = (v: unknown): Record<string, unknown> | null =>
  v !== null && typeof v === "object" && !Array.isArray(v)
    ? (v as Record<string, unknown>)
    : null;

type NativeSession = {
  kind: "antigravity" | "codex" | "opencode";
  ref: string;
};

type NativeSessionParse =
  | { status: "ok"; session: NativeSession }
  | { status: "none" }
  | { status: "refused" }
  | {
      /** #3662: a subagent or spawned session; only a daemon can name its parent. */
      status: "child";
      kind: "antigravity" | "codex";
      ref: string;
      claimedParent?: string;
    };

/**
 * #3393: extracts the harness-set session identifier from a single `tools/call`
 * request's `_meta` (never a batch, never tool arguments). Returns `refused`
 * (fail closed, no challenge fallback) when more than one harness's metadata
 * keys appear, when a guardian or memory thread is indicated, or when Codex
 * turn metadata contradicts `threadId`; returns `child` for a subagent or
 * spawned session; returns `none` when no usable native
 * metadata is present. Never logs any `_meta` value.
 */
function nativeSessionOf(bodyText: string | undefined): NativeSessionParse {
  if (bodyText === undefined) return { status: "none" };
  let msg: unknown;
  try {
    msg = JSON.parse(bodyText);
  } catch {
    return { status: "none" };
  }
  const m = asRecord(msg);
  if (m?.method !== "tools/call") return { status: "none" };
  const params = asRecord(m.params);
  const meta = asRecord(params?._meta);
  if (!params || !meta) return { status: "none" };

  const hasAgy =
    Object.hasOwn(meta, "antigravity.google/conversation_id") ||
    Object.hasOwn(meta, "antigravity.google/root_conversation_id");
  const hasCodex =
    Object.hasOwn(meta, "threadId") ||
    Object.hasOwn(meta, "x-codex-turn-metadata");
  const hasOpencode = Object.hasOwn(meta, "ai.opencode/sessionID");

  const present = Number(hasAgy) + Number(hasCodex) + Number(hasOpencode);
  if (present === 0) return { status: "none" };
  if (present > 1) return { status: "refused" };

  if (hasAgy) {
    const conv = AgentRefSchema.safeParse(
      meta["antigravity.google/conversation_id"],
    );
    if (!conv.success) return { status: "none" };
    const root = meta["antigravity.google/root_conversation_id"];
    if (root !== undefined && root !== conv.data) {
      const claimed = AgentRefSchema.safeParse(root);
      if (!claimed.success) return { status: "refused" };
      return {
        status: "child",
        kind: "antigravity",
        ref: conv.data,
        claimedParent: claimed.data,
      };
    }
    return { status: "ok", session: { kind: "antigravity", ref: conv.data } };
  }

  if (hasCodex) {
    const thread = CodexThreadIdSchema.safeParse(meta.threadId);
    if (!thread.success) return { status: "none" };
    let turn: unknown = meta["x-codex-turn-metadata"];
    if (turn === undefined) return { status: "none" };
    if (typeof turn === "string")
      try {
        turn = JSON.parse(turn);
      } catch {
        return { status: "none" };
      }
    const t = asRecord(turn);
    if (!t) return { status: "none" };
    if (t.thread_id !== thread.data) return { status: "refused" };
    if (t.thread_source === "subagent")
      return { status: "child", kind: "codex", ref: thread.data };
    if (
      typeof t.thread_source === "string" &&
      CODEX_SPAWNED_SOURCES.has(t.thread_source)
    )
      return { status: "refused" };
    return { status: "ok", session: { kind: "codex", ref: thread.data } };
  }

  const ses = AgentRefSchema.safeParse(meta["ai.opencode/sessionID"]);
  return ses.success
    ? { status: "ok", session: { kind: "opencode", ref: ses.data } }
    : { status: "none" };
}

/**
 * #3393: resolves a proof-less `/mcp` `tools/call` by its harness-set `_meta`
 * session ID in the signed-in member's own hub. Fails closed unless exactly one
 * live eligible session matches. Never logs any `_meta` value or argument.
 */
async function lookupNativeSession(
  env: Env,
  userId: string,
  session: NativeSession,
): Promise<{
  identity?: AgentIdentity;
  why?: UnlinkedWhy;
  late?: LateVersion;
  away?: true;
}> {
  const t0 = Date.now();
  const none = (
    reason: "timeout" | "miss" | "no_machine" | "error",
    why?: string,
  ): { why: UnlinkedWhy; away?: true } => {
    logInfo("bus_link_lookup_none", {
      reason,
      harness: session.kind,
      ...(why ? { why } : {}),
      ms: Date.now() - t0,
    });
    const known = ["unbound", "closed", "revoked", "other", "no_hub"];
    // #3593: "away" (only a row inside the away grace matched) is unresolved
    // here: a miss reported as closed, flagged so the caller may ask the daemon.
    const missWhy = why === "away" ? "closed" : why;
    return {
      why:
        reason === "miss"
          ? ((known.includes(missWhy ?? "") ? missWhy : "other") as UnlinkedWhy)
          : (reason as UnlinkedWhy),
      ...(why === "away" ? { away: true as const } : {}),
    };
  };
  try {
    const r = await within(
      (async (): Promise<
        | { identity: AgentIdentity | null; why?: string; waited?: true }
        | "no_machine"
        | "no_hub"
      > => {
        if (!(await hasConnectedMachine(env, userId))) return "no_machine";
        const hub = busHub(env, userId);
        if (!hub) return "no_hub";
        return hub.agentByNativeRef(session.kind, session.ref);
      })(),
      NATIVE_LOOKUP_MS,
    );
    if (r === null) return none("timeout");
    if (r === "no_machine") return none("no_machine");
    if (r === "no_hub") return none("miss", "no_hub");
    if (r.identity === null) return none("miss", r.why);
    logInfo("bus_link_lookup_ok", {
      via: "native",
      harness: session.kind,
      ...(r.waited ? { waited: true } : {}),
      ms: Date.now() - t0,
    });
    return { identity: r.identity };
  } catch (e) {
    logError("bus_link_lookup_failed", e);
    return none("error");
  }
}

/**
 * #3661: asks the daemon that holds an away row to vouch for it. Null when no
 * daemon could be asked (none connected, or too old for the frame).
 */
async function confirmNativeSession(
  env: Env,
  userId: string,
  session: NativeSession,
): Promise<{ identity?: AgentIdentity; why?: UnlinkedWhy } | null> {
  const t0 = Date.now();
  try {
    const hub = busHub(env, userId);
    if (!hub) return null;
    const r = await within(
      Promise.resolve(hub.confirmNativeRef(session.kind, session.ref)),
      NATIVE_CONFIRM_MS,
    );
    if (r?.why === "unsupported") return null;
    if (r?.identity) {
      logInfo("bus_link_lookup_ok", {
        via: "confirm",
        harness: session.kind,
        ms: Date.now() - t0,
      });
      return { identity: r.identity };
    }
    const why = r?.why ?? "timeout";
    logInfo("bus_link_lookup_none", {
      reason: why === "timeout" ? "timeout" : "miss",
      harness: session.kind,
      why,
      ms: Date.now() - t0,
    });
    return { why };
  } catch (e) {
    logError("bus_link_lookup_failed", e);
    return { why: "error" };
  }
}

/**
 * #3108: the check a proof-less /mcp body asks of the member's daemons, or
 * null. Kept as fallback until #3393 native lookup is proven live.
 */
async function codexCheckOf(
  bodyText: string | undefined,
): Promise<{ thread_id: string; tool: string; mode: object } | null> {
  if (bodyText === undefined) return null;
  let msg: unknown;
  try {
    msg = JSON.parse(bodyText);
  } catch {
    return null;
  }
  const m = asRecord(msg);
  if (m?.method !== "tools/call") return null;
  const params = asRecord(m.params);
  const meta = asRecord(params?._meta);
  if (!params || !meta) return null;
  const thread = CodexThreadIdSchema.safeParse(meta.threadId);
  const tool = CodexToolNameSchema.safeParse(params.name);
  if (!thread.success || !tool.success) return null;
  let turn: unknown = meta["x-codex-turn-metadata"];
  if (typeof turn === "string")
    try {
      turn = JSON.parse(turn);
    } catch {
      return null;
    }
  const t = asRecord(turn);
  if (!t || t.thread_id !== thread.data) return null;
  if (
    typeof t.thread_source === "string" &&
    CODEX_SPAWNED_SOURCES.has(t.thread_source)
  )
    return null;
  const exec = CodexExecCallIdSchema.safeParse(meta.callId);
  const item = CodexItemIdSchema.safeParse(meta.itemId);
  if (exec.success && item.success)
    return {
      thread_id: thread.data,
      tool: tool.data,
      mode: { kind: "code", call_id: exec.data, item_id: item.data },
    };
  const direct = CodexDirectCallIdSchema.safeParse(meta.callId);
  if (!direct.success) return null;
  const args_sha256 = await canonicalArgsSha256(params.arguments ?? {});
  if (!args_sha256) return null;
  return {
    thread_id: thread.data,
    tool: tool.data,
    mode: { kind: "direct", call_id: direct.data, args_sha256 },
  };
}

/** Legacy per-call Codex daemon challenge fallback (#3108), kept until Codex native lookup is proven on a hosted install (#3393). */
async function codexCallLink(
  env: Env,
  userId: string,
  bodyText: string | undefined,
  ctx?: Pick<ExecutionContext, "waitUntil">,
): Promise<{
  identity?: AgentIdentity;
  why?: UnlinkedWhy;
  late?: LateVersion;
  attempted: boolean;
  /** #3325: the check's bounded outcome; absent when no check could be built. */
  reason?: CodexLinkReason;
}> {
  const t0 = Date.now();
  let attempted = false;
  try {
    const check = await codexCheckOf(bodyText);
    if (!check) return { why: "no_proof", attempted: false };
    attempted = true;
    const hub = busHub(env, userId);
    if (!hub) return { why: "no_hub", attempted: true, reason: "no_daemon" };
    const ticket =
      check.tool === "publish_artifact" ? crypto.randomUUID() : undefined;
    const lookup = (async () => {
      if (!(await hasConnectedMachine(env, userId)))
        return { identity: null, reason: "no_daemon" as const };
      return ticket
        ? hub.codexCallDecision(check, ticket)
        : hub.codexCallDecision(check);
    })().catch((e) => {
      logError("bus_codex_link_failed", e);
      return { identity: null, reason: "lookup_error" as const };
    });
    const decision = await within(lookup, PROOF_LOOKUP_MS);
    let settled = false;
    const late = ticket
      ? {
          ticket,
          settle(target: { artifactId: string; version: number } | null) {
            if (settled) return;
            settled = true;
            const work = lookup
              .then(() => hub.codexVersionTarget(ticket, target))
              .catch((e) => logError("bus_codex_version_failed", e));
            ctx?.waitUntil(work);
          },
        }
      : undefined;
    if (decision?.identity) late?.settle(null);
    const reason = decision?.reason ?? "lookup_timeout";
    if (decision?.identity) {
      logInfo("bus_link_lookup_ok", {
        via: "challenge",
        harness: "codex",
        ms: Date.now() - t0,
      });
      return { identity: decision.identity, attempted: true, reason };
    }
    const miss = (why: UnlinkedWhy) => ({ why, attempted: true, reason });
    switch (reason) {
      case "lookup_timeout":
        return { ...miss("timeout"), ...(late ? { late } : {}) };
      case "no_daemon":
        return miss("no_hub");
      case "lookup_error":
        return miss("error");
      case "hub_rate_limit":
      case "item_limit":
        return miss("rate_limited");
      default:
        return miss("refused");
    }
  } catch (e) {
    logError("bus_codex_link_failed", e);
    return {
      why: "error",
      attempted,
      ...(attempted ? { reason: "lookup_error" as const } : {}),
    };
  }
}

/**
 * #3662: links a child session's call to its parent only on a daemon's word,
 * from the harness's own records. Never logs any `_meta` value.
 */
async function childLink(
  env: Env,
  userId: string,
  child: Extract<NativeSessionParse, { status: "child" }>,
): Promise<{ identity?: AgentIdentity; why?: UnlinkedWhy }> {
  const t0 = Date.now();
  try {
    const r = await within(
      (async () => {
        const hub = busHub(env, userId);
        if (!hub || !(await hasConnectedMachine(env, userId)))
          return { identity: null, why: "no_proof" as const };
        return hub.childCallDecision(
          child.kind,
          child.ref,
          child.claimedParent,
        );
      })(),
      NATIVE_LOOKUP_MS,
    );
    if (!r?.identity) return { why: r?.why ?? "timeout" };
    logInfo("bus_link_lookup_ok", {
      via: "child",
      harness: child.kind,
      ms: Date.now() - t0,
    });
    return { identity: r.identity };
  } catch (e) {
    logError("bus_link_lookup_failed", e);
    return { why: "error" };
  }
}

/**
 * #3393: tries direct native-ID lookup first, falling back to the legacy
/**
 * #3325: the Codex `tools/call` in this body, if it is one: any Codex `_meta`
 * key marks it. `thread` only when `threadId` is a well-formed id.
 */
function codexCallIn(bodyText: string | undefined): { thread?: string } | null {
  if (bodyText === undefined) return null;
  let msg: unknown;
  try {
    msg = JSON.parse(bodyText);
  } catch {
    return null;
  }
  const m = asRecord(msg);
  if (m?.method !== "tools/call") return null;
  const meta = asRecord(asRecord(m.params)?._meta);
  if (
    !meta ||
    !(
      Object.hasOwn(meta, "threadId") ||
      Object.hasOwn(meta, "x-codex-turn-metadata")
    )
  )
    return null;
  const thread = CodexThreadIdSchema.safeParse(meta.threadId);
  return thread.success ? { thread: thread.data } : {};
}

/** #3325: the reason for an outcome reached without a daemon call-check. */
function reasonOfWhy(r: {
  identity?: AgentIdentity;
  why?: UnlinkedWhy;
}): CodexLinkReason {
  if (r.identity) return "attested";
  switch (r.why) {
    case "timeout":
      return "lookup_timeout";
    case "error":
      return "lookup_error";
    case "rate_limited":
      return "hub_rate_limit";
    case "refused":
      return "daemon_refused";
    case "no_hub":
    case "no_machine":
    case "daemon_offline":
      return "no_daemon";
    default:
      return "no_agent";
  }
}

/**
 * #3325: one verdict per identifiable Codex link check, to the bus log of the
 * machine that holds the thread; when none can be reached, a server line. Both
 * carry only the bounded reason: never a `_meta` value, argument or content.
 */
async function reportCodexVerdict(
  env: Env,
  userId: string,
  thread: string | undefined,
  outcome: CodexLinkReason,
): Promise<void> {
  let reason = outcome;
  try {
    if (thread !== undefined) {
      // Never creates a hub for a member whose machine never connected.
      if (await hasConnectedMachine(env, userId)) {
        const hub = busHub(env, userId);
        if (hub && (await hub.codexCallVerdict(thread, reason))) return;
      } else if (reason !== "invalid_check") reason = "no_daemon";
    }
  } catch (e) {
    logError("bus_codex_verdict_failed", e);
  }
  logInfo("bus_codex_link_verdict", {
    verdict: codexLinkVerdict(reason),
    reason,
  });
}

/**
 * #3393: tries direct native-ID lookup first. #3661: an away row is confirmed
 * by its daemon, whatever the kind. Falls back to the legacy
 * Codex per-call daemon challenge when no usable native metadata is present or
 * when the native lookup returns `unbound`, or is `away` and no daemon knows
 * the confirm frame. Refused metadata and closed/revoked/
 * ambiguous sessions fail closed without invoking the challenge path.
 * #3325: every identifiable Codex call reports its one final verdict.
 */
async function linkWithoutProof(
  env: Env,
  userId: string,
  bodyText: string | undefined,
  ctx?: Pick<ExecutionContext, "waitUntil">,
): Promise<{
  identity?: AgentIdentity;
  why?: UnlinkedWhy;
  late?: LateVersion;
}> {
  const { reason, ...out } = await resolveWithoutProof(
    env,
    userId,
    bodyText,
    ctx,
  );
  const call = codexCallIn(bodyText);
  if (call) {
    const report = reportCodexVerdict(env, userId, call.thread, reason);
    ctx?.waitUntil(report);
  }
  return out;
}

async function resolveWithoutProof(
  env: Env,
  userId: string,
  bodyText: string | undefined,
  ctx?: Pick<ExecutionContext, "waitUntil">,
): Promise<{
  identity?: AgentIdentity;
  why?: UnlinkedWhy;
  late?: LateVersion;
  reason: CodexLinkReason;
}> {
  const strip = (r: Awaited<ReturnType<typeof codexCallLink>>) => ({
    ...(r.identity ? { identity: r.identity } : {}),
    ...(r.why ? { why: r.why } : {}),
    ...(r.late ? { late: r.late } : {}),
    // No check could be built: the call's metadata is unusable.
    reason: r.reason ?? (r.why === "error" ? "lookup_error" : "invalid_check"),
  });
  const judged = <T extends { identity?: AgentIdentity; why?: UnlinkedWhy }>(
    r: T,
  ) => ({ ...r, reason: reasonOfWhy(r) });
  const parsed = nativeSessionOf(bodyText);
  if (parsed.status === "refused")
    return { why: "no_proof", reason: "invalid_check" };
  if (parsed.status === "child")
    return judged(await childLink(env, userId, parsed));
  if (parsed.status === "ok") {
    const native = await lookupNativeSession(env, userId, parsed.session);
    if (native.identity || (native.why !== "unbound" && !native.away))
      return judged(native);
    // #3593: "away" (only a row inside the away grace matches) never resolves
    // from the ref alone: the daemon must vouch for the session.
    if (native.away) {
      const confirmed = await confirmNativeSession(env, userId, parsed.session);
      if (confirmed) return judged(confirmed);
    }
    const fallback = await codexCallLink(env, userId, bodyText, ctx);
    if (fallback.identity || fallback.attempted) return strip(fallback);
    const { away: _away, ...rest } = native;
    return judged(rest);
  }
  return strip(await codexCallLink(env, userId, bodyText, ctx));
}

/**
 * #1822: the /mcp auth step's one link function. Takes the proof header off
 * the request (always, so no tool or handler ever sees it); #1856: also takes
 * the reserved proof argument off a tools/call body. When a proof is present,
 * the header wins over the argument and is looked up via `lookupProof` (never
 * falling back to native metadata). Otherwise, #3393 resolves harness-set
 * `_meta` session IDs (agy, Codex, OpenCode) in the owner's hub, falling back
 * to the legacy Codex per-call check only when metadata is unusable or `unbound`.
 * Every miss gives `identity` undefined; this never throws.
 */
export async function linkRequest(
  env: Env,
  userId: string,
  req: Request,
  ctx?: Pick<ExecutionContext, "waitUntil">,
): Promise<
  McpEnvelope & {
    req: Request;
    identity?: AgentIdentity;
    why?: UnlinkedWhy;
    late?: LateVersion;
    /** #3593: the body holds a tools/call of a write tool. */
    writeCall?: boolean;
    /** #3995: true when the caller explicitly presented a proof token/arg. */
    proofAttempted?: boolean;
    /** #3995: validated harness kind from X-OA-Agent-Link-Kind (stripped from req). */
    linkKind?: AgentKind;
  }
> {
  const header = req.headers.get(LINK_PROOF_HEADER);
  const rawLinkWhy = req.headers.get(LINK_WHY_HEADER);
  const rawLinkKind = req.headers.get(LINK_KIND_HEADER);
  const parsedLinkWhy =
    rawLinkWhy !== null ? LinkProofReasonSchema.safeParse(rawLinkWhy) : null;
  const linkWhy = parsedLinkWhy?.success ? parsedLinkWhy.data : undefined;
  const parsedLinkKind =
    rawLinkKind !== null ? AgentKindSchema.safeParse(rawLinkKind) : null;
  const linkKind = parsedLinkKind?.success ? parsedLinkKind.data : undefined;
  let out = req;
  let argProof: unknown;
  let poisoned = false;
  let bodyText: string | undefined;
  try {
    if (header !== null || rawLinkWhy !== null || rawLinkKind !== null) {
      const headers = new Headers(req.headers);
      headers.delete(LINK_PROOF_HEADER);
      headers.delete(LINK_WHY_HEADER);
      headers.delete(LINK_KIND_HEADER);
      out = new Request(req, { headers });
    }
    if (req.method === "POST" && req.body) {
      const text = await out.clone().text();
      bodyText = text;
      const taken = takeProofArg(text);
      poisoned = taken.poisoned === true;
      argProof = taken.proof;
      if (taken.text !== text) {
        const headers = new Headers(out.headers);
        headers.set(
          "content-length",
          String(new TextEncoder().encode(taken.text).byteLength),
        );
        out = new Request(out.url, {
          method: out.method,
          headers,
          body: taken.text,
        });
      }
    }
  } catch (e) {
    logError("bus_link_body_failed", e);
    // Any failure after the key may have been seen: never forward the
    // original bytes. Unlinked, with a body the handler refuses.
    if (req.method === "POST" && req.body) {
      poisoned = true;
      out = new Request(out.url, { method: out.method, body: UNPARSEABLE });
    }
  }
  if (poisoned)
    return { req: out, ...(busOn(env) ? { why: "error" as const } : {}) };
  const { writeCall, ...envelope } = bodyFacts(bodyText);
  const proof = header !== null ? header : argProof;
  const fields = {
    req: out,
    ...envelope,
    ...(linkKind !== undefined ? { linkKind } : {}),
  };
  if (proof === undefined) {
    if (busOn(env)) {
      const r = await linkWithoutProof(env, userId, bodyText, ctx);
      if (!r.identity && linkWhy !== undefined)
        return { ...fields, why: linkWhy, writeCall };
      return { ...fields, ...r, writeCall };
    }
    return fields;
  }
  const r = await lookupProof(
    env,
    userId,
    proof,
    () => bodyHasToolsCall(bodyText),
    ctx,
  );
  return { ...fields, ...r, writeCall, proofAttempted: true };
}

/**
 * #1317: the Worker's NoticeDelivery: carries one notice to the member's
 * BusHub. "dropped" without touching a hub when the bus is off, the member
 * has no machine that ever connected (so no hub is created for them), the
 * hub is slow (BUS_HUB_TIMEOUT_MS) or it fails. A plan cap (#1299) does not
 * stop it: capped members' machines keep receiving; a suspended member's
 * machines cannot connect, so their notices wait out the hold and expire.
 */
export const hubNoticeDelivery: NoticeDelivery = {
  async deliver(env, userId, notice, scope?: DeliveryScope) {
    if (!busOn(env)) return "dropped";
    let has = scope?.hasBus.get(userId);
    if (!has) {
      has = hasConnectedMachine(env, userId);
      scope?.hasBus.set(userId, has);
    }
    if (!(await has)) return "dropped";
    const hub = busHub(env, userId);
    if (!hub) return "dropped";
    try {
      return (
        (await within(hub.deliverNotice(notice), BUS_HUB_TIMEOUT_MS)) ??
        "dropped"
      );
    } catch (e) {
      logError("bus_notice_failed", e);
      return "dropped";
    }
  },
};

/**
 * Erase (#1204): deletes everything the member's BusHub holds (machine
 * labels, agents, mail). Only when one may exist (a machine that ever
 * connected; erase keeps those rows, emptied). Throws on failure, so the
 * erase call fails and its retry wipes again.
 */
export async function wipeUserBus(
  env: Pick<Env, "DB" | "BUS_HUB">,
  userId: string,
): Promise<void> {
  if (!env.BUS_HUB) return;
  if (!(await hasConnectedMachine(env, userId))) return;
  await busHub(env, userId)?.wipe();
}

/**
 * Closes every bus socket `userId` holds (UserPresence.closeAll calls this,
 * so it runs wherever a user's live access is revoked: status, role,
 * restriction, space or erase). No BusHub is touched for a member without a
 * machine that ever connected. Throws when the hub call fails, so the
 * caller's retry runs.
 */
export async function closeUserBus(
  env: Pick<Env, "DB" | "BUS_HUB">,
  userId: string,
  reason: string,
): Promise<number> {
  if (!env.BUS_HUB) return 0;
  if (!(await hasConnectedMachine(env, userId))) return 0;
  return (
    (await busHub(env, userId)?.closeAll(reason, busCloseKind(reason))) ?? 0
  );
}

// ------------------------------------------------------------ role addresses

/** Why a role write was refused (#1296, #3389): the 409's details.reason. */
export type RoleRefusal =
  | "name_taken"
  | "agent_not_open"
  | "holds_role"
  | "role_limit"
  | "no_bus";

const ROLE_REFUSALS: Record<RoleRefusal, string> = {
  name_taken: "An agent or a reserved name already uses that name there",
  agent_not_open: "No open agent with that id in that namespace",
  holds_role: "That session already holds another role",
  role_limit: "Too many role addresses",
  no_bus: "Connect a machine to the bus first",
};

/** A hub call for a role write: ApiError internal when it fails or times out (retrying is safe). */
async function roleCall<T>(p: Promise<T>): Promise<T> {
  try {
    const r = await within(p, BUS_HUB_TIMEOUT_MS * 5);
    if (r === null) throw new Error("bus hub timed out");
    return r;
  } catch (e) {
    logError("bus_role_failed", e);
    throw new ApiError("internal", "The bus could not be reached. Try again.");
  }
}

export async function lookupBusName(env: Env, userId: string, name: string) {
  if (!busOn(env) || !(await hasConnectedMachine(env, userId))) return [];
  const hub = busHub(env, userId);
  return hub ? roleCall(hub.nameReservations(name)) : [];
}

async function nameConflict(hub: BusHubRpc, namespace: string, name: string) {
  // Preserve the original conflict if its follow-up explanation is temporarily unavailable.
  const rows = await roleCall(hub.nameReservations(name)).catch(() => []);
  const reservations = rows.filter(
    (r) => r.namespace === null || r.namespace === namespace,
  );
  const owners = reservations.map((r) => {
    const holder = r.machine ? `${r.holder} on ${r.machine}` : r.holder;
    if (r.expiresAt) return `Reserved for ${holder} until ${r.expiresAt}.`;
    if (r.kind === "minted") return `Reserved for ${holder} with no expiry.`;
    if (r.kind === "queued")
      return `Held by offline (queued) session ${holder}.`;
    return `In use by ${holder} while live.`;
  });
  return new ApiError(
    "conflict",
    [ROLE_REFUSALS.name_taken + ".", ...owners].join(" "),
    { reason: "name_taken", reservations },
  );
}

/**
 * #1296: the member's role addresses. As for agents, a machine that has
 * never connected cannot have created a hub. Its empty state is known
 * without a hub read. Only an unavailable bus returns live false.
 */
export async function listBusRoles(
  env: Env,
  userId: string,
): Promise<BusRoles> {
  const none = { roles: [], proposals: [], live: false };
  if (!busOn(env)) return none;
  if (!(await hasConnectedMachine(env, userId)))
    return { ...none, live: true, needsSetup: true };
  const hub = busHub(env, userId);
  if (!hub) return none;
  // #3132: a Roles read retries move audits a failed write left behind.
  await auditRoleMoves(env, userId, hub, null);
  try {
    await sweepRevokedProposers(env, userId, hub);
    const r = await within(
      Promise.all([hub.listRoles(), hub.listRoleProposals()]),
      BUS_HUB_TIMEOUT_MS,
    );
    if (r === null) return none;
    const [roles, { proposals, expired, transferContext }] = r;
    await auditExpired(env, userId, expired);
    const counts = await transferCountsFor(
      env,
      userId,
      proposals,
      transferContext,
    );
    return {
      roles,
      proposals: proposals.map((p) => {
        const transfer = counts.get(p.id);
        return transfer ? { ...p, transfer } : p;
      }),
      live: true,
    };
  } catch (e) {
    logError("bus_roles_failed", e);
    return none;
  }
}

async function syncUserBusRolesIndex(
  env: Env,
  userId: string,
  hub: BusHubRpc,
): Promise<void> {
  try {
    const roles = await within(hub.listRoles(), BUS_HUB_TIMEOUT_MS);
    if (roles) {
      await syncWorkspaceBusRolesForUser(env, userId, roles);
      return;
    }
  } catch (err) {
    logWarn("workspace_bus_roles_sync_failed", err);
  }
  await invalidateWorkspaceBusRoleSync(env, userId).catch(() => {});
}

/**
 * #1296: sets, re-points or (agentId null) vacates the member's role. The
 * route validated the body; the hub checks again. 409 conflict with details
 * { reason } on a refusal; `no_bus` before any machine connected (no BusHub
 * is created for it). 404 while the bus is off.
 */
export async function putBusRole(
  env: Env,
  userId: string,
  namespace: string,
  name: string,
  agentId: string | null,
  replace?: boolean,
): Promise<BusRole> {
  const refuse = (reason: RoleRefusal) =>
    new ApiError("conflict", ROLE_REFUSALS[reason], { reason });
  if (!busOn(env)) throw new ApiError("not_found", "Not found");
  if (!(await hasConnectedMachine(env, userId))) throw refuse("no_bus");
  const hub = busHub(env, userId);
  if (!hub) throw refuse("no_bus");
  const r = await roleCall(
    hub.putRole(
      namespace,
      name,
      agentId,
      replace ? { replace: true } : undefined,
    ),
  );
  if (r.ok) {
    if (r.moved !== null) await auditRoleMoves(env, userId, hub, r.moved);
    await syncUserBusRolesIndex(env, userId, hub);
    return r.role;
  }
  if (r.reason === "invalid")
    throw new ApiError("bad_request", `Invalid ${r.field}`, {
      field: r.field,
    });
  if (r.reason === "holds_role")
    throw new ApiError("conflict", ROLE_REFUSALS.holds_role, {
      reason: r.reason,
      currentRole: r.currentRole,
    });
  if (r.reason === "name_taken") throw await nameConflict(hub, namespace, name);
  throw refuse(r.reason);
}

/**
 * #3132 MCP bus_role_propose by a linked session: when that session is the
 * role's live holder, it hands the role to its open agent `agent` at once,
 * audited as bus.role.moved. Null when it is not the holder (or the bus is
 * off or has no machine): the caller then only proposes. Refusals as
 * putBusRole, plus 409 ambiguous.
 */
export async function handOverBusRole(
  env: Env,
  userId: string,
  identityId: string,
  input: { namespace: string; name: string; agent: string },
): Promise<BusRole | null> {
  if (!busOn(env) || !(await hasConnectedMachine(env, userId))) return null;
  const hub = busHub(env, userId);
  if (!hub) return null;
  const r = await roleCall(
    hub.handOverRole(identityId, input.namespace, input.name, input.agent),
  );
  if (r.ok) {
    if (r.moved !== null) await auditRoleMoves(env, userId, hub, r.moved);
    await syncUserBusRolesIndex(env, userId, hub);
    return r.role;
  }
  if (r.reason === "not_holder") return null;
  if (r.reason === "invalid")
    throw new ApiError("bad_request", `Invalid ${r.field}`, {
      field: r.field,
    });
  if (r.reason === "ambiguous")
    throw new ApiError("conflict", PROPOSAL_REFUSALS.ambiguous, {
      reason: r.reason,
    });
  if (r.reason === "holds_role")
    throw new ApiError("conflict", ROLE_REFUSALS.holds_role, {
      reason: r.reason,
      currentRole: r.currentRole,
    });
  if (r.reason === "name_taken")
    throw await nameConflict(hub, input.namespace, input.name);
  throw new ApiError("conflict", ROLE_REFUSALS[r.reason], {
    reason: r.reason,
  });
}

export async function actOnAwayBusRole(
  env: Env,
  userId: string,
  action: AwayRoleAction,
): Promise<void> {
  if (!busOn(env)) throw new ApiError("not_found", "Not found");
  if (!(await hasConnectedMachine(env, userId)))
    throw new ApiError("conflict", ROLE_REFUSALS.no_bus);
  const hub = busHub(env, userId);
  if (!hub) throw new ApiError("storage_unavailable", "Bus unavailable");
  const result = await roleCall(hub.actOnAwayRole(action));
  if (!result.ok)
    throw new ApiError(
      "conflict",
      "The holder or destination has changed. Choose again.",
    );
  if (result.moved) await auditRoleMoves(env, userId, hub, result.moved);
  await syncUserBusRolesIndex(env, userId, hub);
}

/** #1296: removes the member's role `id`. Idempotent: unknown is fine. */
export async function deleteBusRole(
  env: Env,
  userId: string,
  id: string,
): Promise<void> {
  if (!busOn(env)) throw new ApiError("not_found", "Not found");
  if (!(await hasConnectedMachine(env, userId))) return;
  const hub = busHub(env, userId);
  if (!hub) return;
  await roleCall(hub.deleteRole(id));
  await syncUserBusRolesIndex(env, userId, hub);
}

// ------------------------------------------------------- cleared roles

/** #3933: the roles the migration cleared, plus the member's acknowledge flag. */
export async function listClearedBusRoles(
  env: Env,
  userId: string,
): Promise<{
  cleared: BusClearedRole[];
  acknowledged: boolean;
  live: boolean;
}> {
  const none = { cleared: [], acknowledged: false, live: false };
  if (!busOn(env) || !(await hasConnectedMachine(env, userId))) return none;
  const hub = busHub(env, userId);
  if (!hub) return none;
  try {
    const r = await within(
      Promise.all([hub.listClearedRoles(), hub.clearedRolesAcknowledged()]),
      BUS_HUB_TIMEOUT_MS,
    );
    if (r === null) return none;
    const [cleared, acknowledged] = r;
    return { cleared, acknowledged, live: true };
  } catch (e) {
    logError("bus_cleared_roles_failed", e);
    return none;
  }
}

/** #3933: restores one cleared role. Null when there is none (or it can't apply). */
export async function restoreClearedBusRole(
  env: Env,
  userId: string,
  id: string,
): Promise<BusRole | null> {
  if (!busOn(env) || !(await hasConnectedMachine(env, userId))) return null;
  const hub = busHub(env, userId);
  if (!hub) return null;
  const restored = await roleCall(hub.restoreClearedRole(id));
  if (restored) await syncUserBusRolesIndex(env, userId, hub);
  return restored;
}

/** #3933: dismisses one cleared role. Idempotent: unknown is fine. */
export async function dismissClearedBusRole(
  env: Env,
  userId: string,
  id: string,
): Promise<void> {
  if (!busOn(env) || !(await hasConnectedMachine(env, userId))) return;
  const hub = busHub(env, userId);
  if (!hub) return;
  await roleCall(hub.dismissClearedRole(id));
}

/** #3933: sets (or clears) the member's dismissal of the cleared-roles notice. */
export async function acknowledgeClearedBusRoles(
  env: Env,
  userId: string,
  acknowledged: boolean,
): Promise<void> {
  if (!busOn(env) || !(await hasConnectedMachine(env, userId))) return;
  const hub = busHub(env, userId);
  if (!hub) return;
  await roleCall(hub.setClearedRolesAcknowledged(acknowledged));
}

// ------------------------------------------------------- project links

/** Why a link write was refused (#1567): the 409's details.reason. */
export type LinkRefusal = "link_limit" | "no_bus";

const LINK_REFUSALS: Record<LinkRefusal, string> = {
  link_limit: "Too many links",
  no_bus: "Connect a machine to the bus first",
};

/** A hub call for a link write: ApiError internal when it fails or times out (retrying is safe). */
async function linkCall<T>(p: Promise<T>): Promise<T> {
  try {
    const r = await within(p, BUS_HUB_TIMEOUT_MS * 5);
    if (r === null) throw new Error("bus hub timed out");
    return r;
  } catch (e) {
    logError("bus_link_failed", e);
    throw new ApiError("internal", "The bus could not be reached. Try again.");
  }
}

/** #1567: like roles, links are known empty until the first machine connects. */
export async function listBusLinks(
  env: Env,
  userId: string,
): Promise<{ links: BusLink[]; live: boolean }> {
  const none = { links: [], live: false };
  if (!busOn(env)) return none;
  if (!(await hasConnectedMachine(env, userId))) return { ...none, live: true };
  const hub = busHub(env, userId);
  if (!hub) return none;
  try {
    const links = await within(hub.listLinks(), BUS_HUB_TIMEOUT_MS);
    return links === null ? none : { links, live: true };
  } catch (e) {
    logError("bus_links_failed", e);
    return none;
  }
}

/**
 * #1567: links two namespaces. The route validated the body; the hub checks
 * again. 409 conflict with details { reason } on a refusal; `no_bus` before
 * any machine connected (no BusHub is created for it).
 */
export async function putBusLink(
  env: Env,
  userId: string,
  a: string,
  b: string,
): Promise<BusLink> {
  const refuse = (reason: LinkRefusal) =>
    new ApiError("conflict", LINK_REFUSALS[reason], { reason });
  if (!busOn(env)) throw new ApiError("not_found", "Not found");
  if (!(await hasConnectedMachine(env, userId))) throw refuse("no_bus");
  const hub = busHub(env, userId);
  if (!hub) throw refuse("no_bus");
  const r = await linkCall(hub.putLink(a, b));
  if (r.ok) return r.link;
  if (r.reason === "invalid")
    throw new ApiError("bad_request", `Invalid ${r.field}`, {
      field: r.field,
    });
  throw refuse(r.reason);
}

/** #1567: removes the member's link `id`. Idempotent: unknown is fine. */
export async function deleteBusLink(
  env: Env,
  userId: string,
  id: string,
): Promise<void> {
  if (!busOn(env)) throw new ApiError("not_found", "Not found");
  if (!(await hasConnectedMachine(env, userId))) return;
  const hub = busHub(env, userId);
  if (!hub) return;
  await linkCall(hub.deleteLink(id));
}

// ----------------------------------------------------------- role reach

/** Why a reach write was refused (#1346): the 409's details.reason. */
export type ReachRefusal = "role_unknown" | "reach_limit" | "no_bus";

const REACH_REFUSALS: Record<ReachRefusal, string> = {
  role_unknown: "Set the role first",
  reach_limit: "Too many reach grants",
  no_bus: "Connect a machine to the bus first",
};

const toBusReach = (g: ReachGrant): BusReach => ({
  id: g.id,
  role: { namespace: g.roleNamespace, name: g.roleName },
  namespace: g.namespace,
  createdAt: new Date(g.createdAt).toISOString(),
});

/** A hub call for a reach write: ApiError internal when it fails or times out (retrying is safe). */
async function reachCall<T>(p: Promise<T>): Promise<T> {
  try {
    const r = await within(p, BUS_HUB_TIMEOUT_MS * 5);
    if (r === null) throw new Error("bus hub timed out");
    return r;
  } catch (e) {
    logError("bus_reach_failed", e);
    throw new ApiError("internal", "The bus could not be reached. Try again.");
  }
}

/** #1346: the member's reach grants, or [] with live false when the hub can't be read (or none can exist yet). */
export async function listBusReach(
  env: Env,
  userId: string,
): Promise<{ reach: BusReach[]; live: boolean }> {
  const none = { reach: [], live: false };
  if (!busOn(env) || !(await hasConnectedMachine(env, userId))) return none;
  const hub = busHub(env, userId);
  if (!hub) return none;
  try {
    const grants = await within(hub.listReach(), BUS_HUB_TIMEOUT_MS);
    return grants === null
      ? none
      : { reach: grants.map(toBusReach), live: true };
  } catch (e) {
    logError("bus_reach_list_failed", e);
    return none;
  }
}

/**
 * #1346: lets the role (`roleNamespace`, `roleName`) reach `target`. The
 * route validated the body; the hub checks again. 409 conflict with details
 * { reason } on a refusal; `no_bus` before any machine connected (no BusHub
 * is created for it).
 */
export async function putBusReach(
  env: Env,
  userId: string,
  roleNamespace: string,
  roleName: string,
  target: string,
): Promise<BusReach> {
  const refuse = (reason: ReachRefusal) =>
    new ApiError("conflict", REACH_REFUSALS[reason], { reason });
  if (!busOn(env)) throw new ApiError("not_found", "Not found");
  if (!(await hasConnectedMachine(env, userId))) throw refuse("no_bus");
  const hub = busHub(env, userId);
  if (!hub) throw refuse("no_bus");
  const r = await reachCall(hub.putReach(roleNamespace, roleName, target));
  if (r.ok) return toBusReach(r.grant);
  if (r.reason === "invalid")
    throw new ApiError("bad_request", `Invalid ${r.field}`, {
      field: r.field,
    });
  throw refuse(r.reason);
}

/** #1346: removes the member's reach grant `id`. Idempotent: unknown is fine. */
export async function deleteBusReach(
  env: Env,
  userId: string,
  id: string,
): Promise<void> {
  if (!busOn(env)) throw new ApiError("not_found", "Not found");
  if (!(await hasConnectedMachine(env, userId))) return;
  const hub = busHub(env, userId);
  if (!hub) return;
  await reachCall(hub.deleteReach(id));
}

/** The link confirm page's path; the URL is `<origin>${LINK_CONFIRM_PATH}#<secret>` (the fragment never reaches a server or a log, #1426). */
export const LINK_CONFIRM_PATH = "/bus/links/confirm";

const LINK_PROPOSAL_REFUSALS = {
  rate_limited: "This machine made too many link proposals. Try again later",
  proposal_limit:
    "Too many link changes are waiting for the member. Confirm or let them expire first",
  no_bus: "Connect a machine to the bus first",
} as const;

/** The hub already owns the pending proposal. Losing the projection must
 * not lose its one-time URL. Inbox and the original form can both adopt it.
 * The hub handles handover pushes because it knows if the holder is live. */
export async function recordBusSystemAsk(
  env: Env,
  userId: string,
  p: BusRoleProposal | LinkProposalView | ReachProposalView,
) {
  try {
    if (!(await systemAsksOn(env, userId))) return;
    const card =
      "freedRole" in p
        ? roleBinding(userId, p, p.createdAt)
        : busBinding(userId, p);
    const inserted = await insertSystemAsks(env, [card]).run();
    if (inserted.meta.changes && card.kind !== "bus_role_handover")
      await deliverPushEvent(env, [userId], systemPushItem(card));
  } catch (e) {
    logWarn("bus_system_ask_failed", e, { proposalId: p.id });
  }
}

/**
 * The machine-token route's proposal (#1567): records a link or unlink in
 * the member's own hub and returns its one-time confirm URL (the only copy
 * of the secret; the hub keeps its sha256). Links nothing. 400 bad_request
 * (a namespace), 409 conflict with details { reason }.
 */
export async function proposeBusLink(
  env: Env,
  userId: string,
  machineId: string,
  input: { action: LinkProposalAction; a: string; b: string },
): Promise<BusLinkProposed> {
  if (!busOn(env)) throw new ApiError("not_found", "Not found");
  const refuse = (reason: keyof typeof LINK_PROPOSAL_REFUSALS) =>
    new ApiError("conflict", LINK_PROPOSAL_REFUSALS[reason], { reason });
  if (!(await hasConnectedMachine(env, userId))) throw refuse("no_bus");
  const hub = busHub(env, userId);
  if (!hub) throw refuse("no_bus");
  const secret = b64urlEncode(crypto.getRandomValues(new Uint8Array(32)));
  const r = await linkCall(
    hub.proposeLink(input, machineId, await sha256Hex(secret)),
  );
  if (!r.ok) {
    if (r.reason === "invalid")
      throw new ApiError("bad_request", `Invalid ${r.field}`, {
        field: r.field,
      });
    throw refuse(r.reason);
  }
  await recordBusSystemAsk(env, userId, r.proposal);
  return {
    confirmUrl: `${appOrigin(env)}${LINK_CONFIRM_PATH}#${secret}`,
    expiresAt: new Date(r.proposal.expiresAt).toISOString(),
  };
}

/** As on the one-time links, a revoked machine cannot leave a live prompt. */
export async function pendingNamespaceProposals(env: Env, userId: string) {
  if (!busOn(env) || !(await hasConnectedMachine(env, userId))) return [];
  const hub = busHub(env, userId);
  if (!hub) return [];
  await sweepRevokedProposers(env, userId, hub);
  return linkCall(hub.pendingNamespaceProposals());
}

/** The link confirm page's read of the proposal behind `secret`, in the member's own hub only. null without a hub. */
export async function viewBusLinkProposal(
  env: Env,
  userId: string,
  secret: ProposalKey,
): Promise<LinkViewResult | null> {
  if (!busOn(env) || !(await hasConnectedMachine(env, userId))) return null;
  const hub = busHub(env, userId);
  if (!hub) return null;
  await sweepRevokedProposers(env, userId, hub);
  return linkCall(
    hub.viewLinkProposal(
      typeof secret === "string" ? await sha256Hex(secret) : secret,
    ),
  );
}

/** The link confirm page's POST: decides the proposal behind `secret`, once. null without a hub. */
export async function decideBusLinkProposal(
  env: Env,
  userId: string,
  secret: ProposalKey,
  decision: "confirm" | "reject",
): Promise<LinkDecideResult | null> {
  if (!busOn(env) || !(await hasConnectedMachine(env, userId))) return null;
  const hub = busHub(env, userId);
  if (!hub) return null;
  await sweepRevokedProposers(env, userId, hub);
  return linkCall(
    hub.decideLinkProposal(
      typeof secret === "string" ? await sha256Hex(secret) : secret,
      decision,
    ),
  );
}

// ---------------------------------------------------------- role proposals
//
// #1372, the user's guardrail ("Let's do B", then "1, propose via MCP, I
// confirm by link"): an AI agent proposes a role change over MCP
// (bus_role_propose); nothing changes until the member confirms it on a
// one-time link in a browser (bus/role-confirm.ts). Every proposal and
// decision, and each expiry the hub notices, is an audit row (ids and enums
// only: never the role name, the namespace or the link).

/** The confirm page's path; the link is `<origin>${ROLE_CONFIRM_PATH}#<secret>` (the fragment never reaches a server or a log, #1426). */
export const ROLE_CONFIRM_PATH = "/bus/roles/confirm";
/** A link's secret: 32 random bytes, base64url (43 characters). */
export const ROLE_TOKEN = /^[A-Za-z0-9_-]{43}$/;

/** Why a proposal was refused at propose time: the tool's `conflict` details.reason. */
export type ProposalRefusal =
  | RoleRefusal
  | "no_role"
  | "unchanged"
  | "ambiguous"
  | "proposal_limit";

const PROPOSAL_REFUSALS: Record<
  Exclude<ProposalRefusal, RoleRefusal>,
  string
> = {
  no_role: "There is no role with that name in that namespace",
  unchanged: "The role already points at that agent",
  ambiguous: "More than one open agent has that name there",
  proposal_limit:
    "Too many role changes are waiting for the member. Ask them to confirm or let them expire first",
};

const auditTarget = (userId: string) => ({ type: "user" as const, id: userId });

/**
 * #3132: a role moved between sessions, by the member or its holder. Ids
 * only. The move has happened by now: a failed write is logged, never
 * reported as nothing changed.
 */
/**
 * #3132 "Every move is in the audit log": writes bus.role.moved for `fresh`
 * (the move this request just made) and for every earlier move whose row D1
 * does not have yet. The hub records each move unaudited (role_moves); a row
 * D1 accepted is settled there, so a failed write is retried on the next role
 * write or Roles read. The audit row's id is the move's, so a retry after a
 * write whose answer was lost adds nothing. The actor is the member, with the
 * moving request's credential (a holder's hand-over: its MCP token or grant;
 * kept in the hub when the first write fails), and detail.by says who moved
 * it: member (a browser or API write) or holder (the holding session handed
 * it over, with its link identity). A retry that lost the credential records
 * a system one. Never throws: the move stands either way.
 */
async function auditRoleMoves(
  env: Env,
  userId: string,
  hub: BusHubRpc,
  fresh: RoleMove | null,
): Promise<void> {
  let pending: MoveAudit[] = [];
  try {
    pending =
      (await within(hub.pendingRoleMoveAudits(), BUS_HUB_TIMEOUT_MS)) ?? [];
  } catch (e) {
    logError("bus_role_move_audit_read_failed", e);
  }
  if (fresh !== null && !pending.some((p) => p.id === fresh.id))
    pending.unshift({ ...fresh, cred: null });
  if (pending.length === 0) return;
  const mine = fresh === null ? null : credOf(userActor(userId));
  const stmts = pending.map((p) => {
    const kept = AuditCredKindSchema.safeParse(p.cred?.kind);
    const cred: Cred | null = kept.success
      ? { kind: kept.data, id: p.cred?.id ?? null }
      : p.id === fresh?.id
        ? mine
        : null;
    return audit(
      env,
      "bus.role.moved",
      auditTarget(userId),
      { kind: "user", id: userId, cred: cred ?? { kind: "system", id: null } },
      {
        id: p.id,
        detail: {
          roleId: p.roleId,
          fromAgentId: p.fromAgentId,
          toAgentId: p.toAgentId,
          by: p.by,
          movedAt: p.at,
          ...(p.by === "holder" && p.fromIdentity !== null
            ? { identityId: p.fromIdentity }
            : {}),
        },
      },
    );
  });
  let written = false;
  try {
    await env.DB.batch(stmts);
    written = true;
  } catch (e) {
    logError("bus_role_move_audit_failed", e);
  }
  try {
    await within(
      written
        ? hub.settleRoleMoveAudits(
            pending.map((p) => p.id),
            [],
          )
        : hub.settleRoleMoveAudits(
            [],
            fresh === null ? [] : [{ id: fresh.id, cred: mine }],
          ),
      BUS_HUB_TIMEOUT_MS,
    );
  } catch (e) {
    logError("bus_role_move_audit_settle_failed", e);
  }
}

/** An audit row's detail: ids and enums, the absent ones left out. */
const detailOf = (a: ProposalAudit, why?: string) => ({
  proposalId: a.proposalId,
  action: a.action,
  ...(a.roleId ? { roleId: a.roleId } : {}),
  ...(a.agentId ? { agentId: a.agentId } : {}),
  ...(a.priorAgentId ? { priorAgentId: a.priorAgentId } : {}),
  ...(why ? { why } : {}),
});

/** A reach audit row's detail: ids and enums only (never the role name or a namespace). */
const reachDetailOf = (a: ReachAudit, why?: string) => ({
  proposalId: a.proposalId,
  roleId: a.roleId,
  agentId: a.agentId,
  machineId: a.machineId,
  ...(why ? { why } : {}),
});

/** bus.role.expired rows for proposals the hub just found overdue (system actor). */
async function auditExpired(
  env: Env,
  userId: string,
  expired: ProposalAudit[],
): Promise<void> {
  if (expired.length === 0) return;
  const system: AuditActor = { kind: "system", id: null };
  await env.DB.batch(
    expired.map((a) =>
      audit(env, "bus.role.expired", auditTarget(userId), system, {
        detail: detailOf(a),
      }),
    ),
  );
}

/**
 * #1403: a PAT or OAuth grant was revoked: its pending role proposals expire
 * at once, each audited bus.role.expired with why `credential_revoked`. A
 * best effort after the revoke itself (which already refuses the credential):
 * a hub that can't be reached is logged, and the proposals still lapse at
 * their TTL. No hub (no machine ever connected) holds none.
 */
/** Credential that proposed a bus role change (#1403, cloud#869). */
export type ProposalVia = Via | { kind: "gateway"; id: string };

/** Storage key for a bus role proposal credential (`t:<id>`, `g:<id>`, `m:<id>`, or `gw:<id>`). */
export const proposalViaKey = (v: ProposalVia): string =>
  v.kind === "gateway" ? `gw:${v.id}` : viaKey(v);

export async function expireBusRoleProposalsOf(
  env: Env,
  userId: string,
  via: ProposalVia,
): Promise<void> {
  try {
    if (!busOn(env) || !(await hasConnectedMachine(env, userId))) return;
    const hub = busHub(env, userId);
    if (!hub) return;
    await expireCredential(env, userId, hub, proposalViaKey(via));
  } catch (e) {
    logError("bus_credential_expire_failed", e);
  }
}

/** Expires `credential`'s pending role proposals in `hub` and audits each (system actor, credential_revoked). */
async function expireCredential(
  env: Env,
  userId: string,
  hub: BusHubRpc,
  credential: string,
): Promise<void> {
  const expired = await roleCall(hub.expireRoleProposalsOf(credential));
  if (expired.length === 0) return;
  const system: AuditActor = { kind: "system", id: null };
  await env.DB.batch(
    expired.map((a) =>
      audit(env, "bus.role.expired", auditTarget(userId), system, {
        detail: detailOf(a, "credential_revoked"),
      }),
    ),
  );
}

/** bus.reach.expired rows (system actor) for reach proposals the hub just expired; `why` when a revoke caused it. */
async function auditReachExpired(
  env: Env,
  userId: string,
  expired: ReachAudit[],
  why?: string,
): Promise<void> {
  if (expired.length === 0) return;
  const system: AuditActor = { kind: "system", id: null };
  await env.DB.batch(
    expired.map((a) =>
      audit(env, "bus.reach.expired", auditTarget(userId), system, {
        detail: reachDetailOf(a, why),
      }),
    ),
  );
}

/** Whether the credential (`t:<id>` PAT, `g:<id>` OAuth grant, or `gw:<id>` gateway grant) of member `userId` is gone or revoked. */
async function credentialGone(
  env: Env,
  userId: string,
  credential: string,
): Promise<boolean> {
  if (credential.startsWith("a:"))
    return !(await activeRoleSource(env, userId, credential));
  if (credential.startsWith("gw:"))
    return (
      (await lookupActiveGatewayGrant(env, userId, credential.slice(3))) ===
      null
    );
  const id = credential.slice(2);
  if (credential.startsWith("t:")) {
    const row = await stmt(
      env.DB,
      "select revoked_at as revokedAt from tokens where id = ?1 and user_id = ?2",
    )
      .bind(id, userId)
      .first<{ revokedAt: number | null }>();
    return row === null || row.revokedAt !== null;
  }
  if (credential.startsWith("g:"))
    return (await lookupUserGrant(env, userId, id)) === null;
  return false;
}

/**
 * #1403: before a confirm page shows or decides a proposal, expires the
 * pending ones whose proposer is gone: a PAT revoked or a grant ended, or a
 * machine revoked, by any path (a bulk revoke such as an identity reset or a
 * suspension never calls the per-credential hook, and the member may be
 * active again inside the TTL). Role expiries are audited
 * `credential_revoked`; link proposals have no audit rows yet (#1580). Fails
 * closed: an error is a 500 internal (retry is safe), never a stale link.
 */
async function sweepRevokedProposers(
  env: Env,
  userId: string,
  hub: BusHubRpc,
): Promise<void> {
  try {
    const { credentials, machines } = await hub.pendingProposalSources();
    for (const c of credentials)
      if (await credentialGone(env, userId, c))
        await expireCredential(env, userId, hub, c);
    for (const m of machines) {
      const row = await stmt(
        env.DB,
        "select revoked_at as revokedAt from bus_machines where id = ?1 and user_id = ?2",
      )
        .bind(m, userId)
        .first<{ revokedAt: number | null }>();
      if (row === null || row.revokedAt !== null)
        await auditReachExpired(
          env,
          userId,
          await hub.expireLinkProposalsOf(m),
          "machine_revoked",
        );
    }
  } catch (e) {
    logError("bus_proposal_sweep_failed", e);
    throw new ApiError("internal", "The bus could not be reached. Try again.");
  }
}

/** The member's hub for a proposal call, or a `no_bus` conflict (404 while the bus is off). */
async function proposalHub(env: Env, userId: string): Promise<BusHubRpc> {
  if (!busOn(env)) throw new ApiError("not_found", "Not found");
  const refuse = () =>
    new ApiError("conflict", ROLE_REFUSALS.no_bus, { reason: "no_bus" });
  if (!(await hasConnectedMachine(env, userId))) throw refuse();
  const hub = busHub(env, userId);
  if (!hub) throw refuse();
  return hub;
}

/**
 * MCP bus_role_propose: records the proposal in the member's own hub and
 * returns it with its confirm link (the only copy of the secret; the hub
 * keeps its sha256). Changes no role. Audited bus.role.proposed with the
 * request's credential (the agent's PAT or OAuth grant). Refusals: 400
 * bad_request (shape, name or namespace), 409 conflict with details
 * { reason } (RoleRefusal, no_role, unchanged, ambiguous, proposal_limit).
 */
export async function proposeBusRole(
  env: Env,
  userId: string,
  input: BusRoleProposeInput,
  /** The PAT, OAuth grant, or gateway grant the request authenticated with (#1403, cloud#869): revoking it expires the proposal. */
  via?: ProposalVia,
  assistant?: { page: string; epoch: number; committed(): void },
): Promise<{ proposal: BusRoleProposal; confirmUrl: string }> {
  if (input.action === "set" && input.agent === undefined)
    throw new ApiError("bad_request", "agent is required to set a role", {
      field: "agent",
    });
  if (input.action === "clear" && input.agent !== undefined)
    throw new ApiError("bad_request", "agent is not taken to clear a role", {
      field: "agent",
    });
  const hub = await proposalHub(env, userId);
  await sweepRevokedProposers(env, userId, hub);
  const key = assistant
    ? roleSource(assistant.epoch, assistant.page, input.namespace)
    : undefined;
  if (key && (via || !(await activeRoleSource(env, userId, key))))
    throw new ApiError("not_found", "Not found");
  const secret = b64urlEncode(crypto.getRandomValues(new Uint8Array(32)));
  const r = await roleCall(
    hub.proposeRole(
      {
        action: input.action,
        namespace: input.namespace,
        name: input.name,
        agent: input.agent ?? null,
        credential: key ?? (via ? proposalViaKey(via) : null),
      },
      await sha256Hex(secret),
    ),
  );
  if (r.ok) assistant?.committed();
  await auditExpired(env, userId, r.expired);
  if (!r.ok) {
    if (r.reason === "invalid")
      throw new ApiError("bad_request", `Invalid ${r.field}`, {
        field: r.field,
      });
    if (r.reason === "name_taken")
      throw await nameConflict(hub, input.namespace, input.name);
    throw new ApiError(
      "conflict",
      r.reason in ROLE_REFUSALS
        ? ROLE_REFUSALS[r.reason as RoleRefusal]
        : PROPOSAL_REFUSALS[r.reason as keyof typeof PROPOSAL_REFUSALS],
      { reason: r.reason },
    );
  }
  const p = r.proposal;
  await audit(
    env,
    "bus.role.proposed",
    auditTarget(userId),
    userActor(userId),
    {
      detail: detailOf({
        proposalId: p.id,
        action: p.action,
        roleId: p.roleId,
        agentId: p.agentId,
        priorAgentId: p.priorAgentId,
      }),
    },
  ).run();
  await recordBusSystemAsk(env, userId, p);
  return {
    proposal: p,
    confirmUrl: assistant
      ? ""
      : `${appOrigin(env)}${ROLE_CONFIRM_PATH}#${secret}`,
  };
}

/** How long a confirm link works, in whole minutes (the tool's and page's copy). */
export const ROLE_PROPOSAL_TTL_MIN = Math.round(
  BUS_ROLE_PROPOSAL_TTL_MS / 60_000,
);

/**
 * The confirm page's read of the proposal behind link `secret`, in the
 * member's own hub only: another member's link is `unknown` there. null
 * when the member has no hub (nothing to confirm).
 */
export async function viewBusRoleProposal(
  env: Env,
  userId: string,
  secret: string,
): Promise<(ViewResult & { conflictMessage?: string }) | null> {
  if (!busOn(env) || !(await hasConnectedMachine(env, userId))) return null;
  const hub = busHub(env, userId);
  if (!hub) return null;
  await sweepRevokedProposers(env, userId, hub);
  const r = await roleCall(hub.viewRoleProposal(await sha256Hex(secret)));
  await auditExpired(env, userId, r.expired);
  if (!r.ok && r.reason === "name_taken" && r.proposal)
    return {
      ...r,
      conflictMessage: (
        await nameConflict(hub, r.proposal.namespace, r.proposal.name)
      ).message,
    };
  return r;
}

/**
 * The confirm page's POST: decides the proposal behind link `secret` in the
 * member's own hub, once. Audited bus.role.confirmed, or bus.role.refused
 * with `why` (a rejection, a changed role, putRole's refusal, or a link
 * already used or expired), with the request's credential: the member's
 * browser session (the page refuses every other). null without a hub.
 */
export async function decideBusRoleProposal(
  env: Env,
  userId: string,
  secret: ProposalKey,
  decision: "confirm" | "reject",
): Promise<(DecideResult & { conflictMessage?: string }) | null> {
  if (!busOn(env) || !(await hasConnectedMachine(env, userId))) return null;
  const hub = busHub(env, userId);
  if (!hub) return null;
  await sweepRevokedProposers(env, userId, hub);
  const r = await roleCall(
    typeof secret === "string"
      ? hub.decideRoleProposal(await sha256Hex(secret), decision)
      : hub.decideRoleProposalById(secret.id, decision),
  );
  await auditExpired(env, userId, r.expired);
  const actor = userActor(userId);
  if (r.ok) {
    await audit(env, "bus.role.confirmed", auditTarget(userId), actor, {
      detail: detailOf(r.audit),
    }).run();
    if (r.moved !== null) await auditRoleMoves(env, userId, hub, r.moved);
    await syncUserBusRolesIndex(env, userId, hub);
  } else if (r.proposal !== null)
    // A link already used or expired is a refusal too; an unknown one has
    // nothing to name (the page answers the same).
    await audit(env, "bus.role.refused", auditTarget(userId), actor, {
      detail: detailOf(
        r.audit ?? {
          proposalId: r.proposal.id,
          action: r.proposal.action,
          roleId: r.proposal.roleId,
          agentId: r.proposal.agentId,
          priorAgentId: r.proposal.priorAgentId,
        },
        r.reason,
      ),
    }).run();
  if (!r.ok && r.reason === "name_taken" && r.proposal)
    return {
      ...r,
      conflictMessage: (
        await nameConflict(hub, r.proposal.namespace, r.proposal.name)
      ).message,
    };
  return r;
}

/** Look up a single owner's proposal, including its recorded disposition.
 * The card lasts longer than the secret URL. Do not extend the latter. */
export async function roleProposalForAsk(env: Env, userId: string, id: string) {
  if (!busOn(env) || !(await hasConnectedMachine(env, userId))) return;
  const hub = busHub(env, userId);
  if (!hub) return;
  await sweepRevokedProposers(env, userId, hub);
  const { proposals, expired } = await roleCall(hub.listRoleProposals());
  await auditExpired(env, userId, expired);
  return proposals.find((p) => p.id === id);
}

/**
 * #3132: the answer on the handover card (POST R.busRoleProposal(id)): the
 * member's browser session decides proposal `id` in their own hub, once. The
 * route took only that session; audits as the link's decision does
 * (bus.role.confirmed or bus.role.refused, plus bus.role.moved when a role
 * moved). 404 for an unknown proposal; 409 conflict with details { reason }
 * when it can't apply (used, expired, changed, a putRole refusal; the
 * proposal is then refused). A reject answers with the refused proposal.
 */
export async function decideBusRoleProposalById(
  env: Env,
  userId: string,
  id: string,
  decision: "confirm" | "reject",
): Promise<BusRoleProposalDecided> {
  return roleDecisionResult(
    await decideBusRoleProposal(env, userId, { id }, decision),
  );
}

export function roleDecisionResult(
  r: Awaited<ReturnType<typeof decideBusRoleProposal>>,
): BusRoleProposalDecided {
  if (!r || r.proposal === null) throw new ApiError("not_found", "Not found");
  if (r.ok || r.reason === "rejected")
    return { proposal: r.proposal, role: r.ok ? r.role : null };
  throw new ApiError(
    "conflict",
    r.conflictMessage ?? DECIDE_REFUSALS[r.reason],
    { reason: r.reason },
  );
}

const DECIDE_REFUSALS: Record<ProposalRefusalReason, string> = {
  unknown: "Not found",
  used: "This was already decided",
  expired: "This ask has expired. Ask the agent to propose it again",
  changed: "The role changed since this was asked, so nothing was moved",
  invalid: "That role name isn't valid",
  name_taken: ROLE_REFUSALS.name_taken,
  agent_not_open: "That agent isn't open anymore, so nothing was moved",
  holds_role: ROLE_REFUSALS.holds_role,
  role_limit: ROLE_REFUSALS.role_limit,
};

/**
 * #3314: computes how many open asks, queued mentions, and followed pages a
 * pending repoint proposal moves to the successor, using the same ownership
 * rules as the actual handover (moveFollows + roleForward).
 */
async function transferCountsFor(
  env: Env,
  userId: string,
  proposals: readonly BusRoleProposal[],
  contexts?: Record<string, RoleTransferContext>,
): Promise<Map<string, RoleTransferCounts>> {
  const out = new Map<string, RoleTransferCounts>();
  if (!contexts) return out;
  const entries = proposals
    .map((p) => [p.id, contexts[p.id]] as const)
    .filter((x): x is readonly [string, RoleTransferContext] => Boolean(x[1]));
  if (entries.length === 0) return out;

  // Read open, non-held asks on live artifacts once for all pending cards.
  const { results: askRows } = await stmt(
    env.DB,
    `select distinct k.artifact_id, k.comment_id, k.asker, k.asked_at
       from artifact_asks k
       join artifacts a on a.id = k.artifact_id and a.deleted_at is null
      where k.open = 1 and k.held = 0 and k.asker is not null`,
  ).all<{
    artifact_id: string;
    comment_id: string;
    asker: string;
    asked_at: string | null;
  }>();
  const parsedAsks: {
    ref: string;
    identityId: string;
    askedMs: number;
  }[] = [];
  for (const row of askRows) {
    try {
      const actor = JSON.parse(row.asker) as {
        kind?: string;
        ref?: string;
        agent?: {
          name?: string;
          identity?: { identityId?: string };
        };
      };
      if (actor.kind !== "user" || actor.ref !== userId || !actor.agent)
        continue;
      // askingAddress() only delivers answers for asks with a verified bus
      // identity; unlinked asks never reach any agent or forward on handover.
      const identityId = actor.agent.identity?.identityId;
      if (!identityId) continue;
      const askedMs = row.asked_at ? Date.parse(row.asked_at) : Number.NaN;
      if (!Number.isFinite(askedMs)) continue;
      parsedAsks.push({
        ref: actor.ref,
        identityId,
        askedMs,
      });
    } catch {
      // ignore malformed asker JSON
    }
  }

  // Match roleForward's identity rule: an ask with a verified identity matches
  // only that exact identity (never falling back to a display name).
  const matchesOwner = (
    a: { identityId: string },
    ownerIdentity: string | null,
  ): boolean => ownerIdentity !== null && a.identityId === ownerIdentity;

  for (const [proposalId, ctx] of entries) {
    let asks = 0;
    for (const a of parsedAsks) {
      const inCurrent =
        a.askedMs >= ctx.heldFrom && matchesOwner(a, ctx.priorIdentity);
      const inPriorMove =
        !inCurrent &&
        ctx.priorMoves.some(
          (m) =>
            m.heldFrom <= a.askedMs &&
            a.askedMs < m.at &&
            matchesOwner(a, m.fromIdentity),
        );
      if (inCurrent || inPriorMove) asks++;
    }

    const { results: followRows } = await stmt(
      env.DB,
      `select distinct a.id as id
         from artifacts a
        where a.deleted_at is null
          and (
            a.id in (select value from json_each(?5))
            or exists (
              select 1 from follows f
               where f.user_id = ?1 and f.artifact_id = a.id
                 and f.namespace = ?2 and f.agent_name = ?3
                 and f.created_at >= ?4
            )
          )`,
    )
      .bind(
        userId,
        ctx.priorNamespace,
        ctx.priorName,
        ctx.heldFrom,
        JSON.stringify(ctx.carriedPages),
      )
      .all<{ id: string }>();

    out.set(proposalId, {
      asks,
      mentions: ctx.mentions,
      pages: followRows.length,
    });
  }
  return out;
}

/**
 * #3132: the member's pending role proposals as handover cards, for For you
 * (services/inbox.ts): newest first. Reads their own hub once, within
 * BUS_HUB_TIMEOUT_MS; [] when the bus is off, no machine ever connected, or
 * the read fails or times out.
 */
export async function pendingRoleCards(
  env: Env,
  userId: string,
  now = Date.now(),
): Promise<{ card: RoleCard; createdAt: string }[]> {
  if (!busOn(env) || !(await hasConnectedMachine(env, userId))) return [];
  const hub = busHub(env, userId);
  if (!hub) return [];
  try {
    await sweepRevokedProposers(env, userId, hub);
    const r = await within(hub.listRoleProposals(), BUS_HUB_TIMEOUT_MS);
    if (r === null) return [];
    await auditExpired(env, userId, r.expired);
    const visible = r.proposals.filter(
      (p) => p.status === "pending" && Date.parse(p.expiresAt) > now,
    );
    const counts = await transferCountsFor(
      env,
      userId,
      visible,
      r.transferContext,
    );
    return visible.map((p) => {
      const h = p.priorAgentId ? r.holders[p.priorAgentId] : undefined;
      const transfer = counts.get(p.id);
      return {
        createdAt: p.createdAt,
        card: {
          proposalId: p.id,
          action: p.action,
          name: p.name,
          namespace: p.namespace,
          agentName: p.agentName,
          priorHolderName: p.priorHolderName,
          targetMachine: p.targetMachine,
          priorMachine: p.priorMachine,
          holder: h
            ? {
                state: h.live ? ("live" as const) : ("away" as const),
                since:
                  h.since === null ? null : new Date(h.since).toISOString(),
              }
            : null,
          ...(transfer ? { transfer } : {}),
          expiresAt: p.expiresAt,
        },
      };
    });
  } catch (e) {
    logError("bus_role_cards_failed", e);
    return [];
  }
}

// ---------------------------------------------------------- reach proposals
//
// #1346: the agent that holds a role asks, with its machine's token, that the
// role reach other namespaces; nothing changes until the member confirms the
// one-time link in a browser (bus/reach-confirm.ts). Every proposal and
// decision, and each expiry, is an audit row (ids and enums only: never the
// role name, a namespace or the link).

/** The reach confirm page's path; the URL is `<origin>${REACH_CONFIRM_PATH}#<secret>` (the fragment never reaches a server or a log, #1426). */
export const REACH_CONFIRM_PATH = "/bus/reach/confirm";

const REACH_PROPOSAL_REFUSALS = {
  no_role:
    "This agent holds no role. Ask the person to give it a role first, then ask again",
  ambiguous:
    "This agent holds more than one role, so it is not clear which should reach",
  rate_limited: "This machine made too many reach proposals. Try again later",
  proposal_limit:
    "Too many reach changes are waiting for the member. Confirm or let them expire first",
  no_bus: "Connect a machine to the bus first",
} as const;

/**
 * The machine-token route's proposal (#1346): records a reach request for
 * the role agent `input.nativeRef` of `machineId` holds, in the member's
 * own hub, and returns its one-time confirm URL (the only copy of the
 * secret; the hub keeps its sha256). Grants nothing. Audited
 * bus.reach.proposed. 400 bad_request (a namespace), 409 conflict with
 * details { reason }.
 */
export async function proposeBusReach(
  env: Env,
  userId: string,
  machineId: string,
  input: { nativeRef: string; namespaces: string[] },
): Promise<BusReachProposed> {
  if (!busOn(env)) throw new ApiError("not_found", "Not found");
  const refuse = (reason: keyof typeof REACH_PROPOSAL_REFUSALS) =>
    new ApiError("conflict", REACH_PROPOSAL_REFUSALS[reason], { reason });
  if (!(await hasConnectedMachine(env, userId))) throw refuse("no_bus");
  const hub = busHub(env, userId);
  if (!hub) throw refuse("no_bus");
  // A revoked machine's pending proposals expire (audited) before they
  // count toward the pending limit.
  await sweepRevokedProposers(env, userId, hub);
  const secret = b64urlEncode(crypto.getRandomValues(new Uint8Array(32)));
  const r = await reachProposalCall(
    hub.proposeReach(input, machineId, await sha256Hex(secret)),
  );
  await auditReachExpired(env, userId, r.expired);
  if (!r.ok) {
    if (r.reason === "invalid")
      throw new ApiError("bad_request", `Invalid ${r.field}`, {
        field: r.field,
      });
    throw refuse(r.reason);
  }
  const p = r.proposal;
  await audit(
    env,
    "bus.reach.proposed",
    auditTarget(userId),
    userActor(userId),
    {
      detail: reachDetailOf({
        proposalId: p.id,
        roleId: p.roleId,
        agentId: p.agentId,
        machineId: p.machineId,
      }),
    },
  ).run();
  await recordBusSystemAsk(env, userId, p);
  return {
    confirmUrl: `${appOrigin(env)}${REACH_CONFIRM_PATH}#${secret}`,
    expiresAt: new Date(p.expiresAt).toISOString(),
  };
}

/** A hub call for a reach proposal: ApiError internal when it fails or times out. */
async function reachProposalCall<T>(p: Promise<T>): Promise<T> {
  try {
    const r = await within(p, BUS_HUB_TIMEOUT_MS * 5);
    if (r === null) throw new Error("bus hub timed out");
    return r;
  } catch (e) {
    logError("bus_reach_proposal_failed", e);
    throw new ApiError("internal", "The bus could not be reached. Try again.");
  }
}

/** The reach confirm page's read of the proposal behind `secret`, in the member's own hub only. null without a hub. */
export async function viewBusReachProposal(
  env: Env,
  userId: string,
  secret: ProposalKey,
): Promise<ReachViewResult | null> {
  if (!busOn(env) || !(await hasConnectedMachine(env, userId))) return null;
  const hub = busHub(env, userId);
  if (!hub) return null;
  await sweepRevokedProposers(env, userId, hub);
  const r = await reachProposalCall(
    hub.viewReachProposal(
      typeof secret === "string" ? await sha256Hex(secret) : secret,
    ),
  );
  await auditReachExpired(env, userId, r.expired);
  return r;
}

/**
 * The reach confirm page's POST: decides the proposal behind `secret` in
 * the member's own hub, once. Audited bus.reach.confirmed, or
 * bus.reach.refused with `why`, with the member's browser session (the page
 * refuses every other). null without a hub.
 */
export async function decideBusReachProposal(
  env: Env,
  userId: string,
  secret: ProposalKey,
  decision: "confirm" | "reject",
): Promise<ReachDecideResult | null> {
  if (!busOn(env) || !(await hasConnectedMachine(env, userId))) return null;
  const hub = busHub(env, userId);
  if (!hub) return null;
  await sweepRevokedProposers(env, userId, hub);
  const r = await reachProposalCall(
    hub.decideReachProposal(
      typeof secret === "string" ? await sha256Hex(secret) : secret,
      decision,
    ),
  );
  const actor = userActor(userId);
  // The decision is made: an audit write that fails is logged and rethrown
  // so the page says it could not confirm, never "nothing changed".
  try {
    await auditReachExpired(env, userId, r.expired);
    await auditReachDecision(env, userId, r, actor);
  } catch (e) {
    const a = r.audit ?? r.proposal;
    logError("bus_reach_audit_failed", e, {
      proposalId: a ? ("proposalId" in a ? a.proposalId : a.id) : null,
      roleId: a?.roleId,
      machineId: a?.machineId,
    });
    throw e;
  }
  return r;
}

/** The audit row of a decided (or already-spent) reach proposal. */
async function auditReachDecision(
  env: Env,
  userId: string,
  r: ReachDecideResult,
  actor: AuditActor,
): Promise<void> {
  if (r.ok)
    await audit(env, "bus.reach.confirmed", auditTarget(userId), actor, {
      detail: reachDetailOf(r.audit),
    }).run();
  else if (r.audit !== null)
    await audit(env, "bus.reach.refused", auditTarget(userId), actor, {
      detail: reachDetailOf(r.audit, r.reason),
    }).run();
  else if (r.proposal !== null)
    // A link already used or expired is a refusal too; an unknown one has nothing to name.
    await audit(env, "bus.reach.refused", auditTarget(userId), actor, {
      detail: reachDetailOf(
        {
          proposalId: r.proposal.id,
          roleId: r.proposal.roleId,
          agentId: r.proposal.agentId,
          machineId: r.proposal.machineId,
        },
        r.reason,
      ),
    }).run();
}

/**
 * #2552: the owner names the version the instance's machines run, or clears
 * it. Audited bus.run_version.set (the new value, or null). The owner's own
 * hub, and every other member's hub that has a machine, are told at once so
 * connected machines hear it.
 */
export async function setBusRunVersion(
  env: Env,
  ownerId: string,
  version: string | null,
  stepBack = false,
  page = RUN_VERSION_FANOUT_PAGE,
): Promise<void> {
  if (version !== null) {
    // Never ahead of this server: it could not vouch for a release it has not met.
    if (!semverGte(VERSION, version))
      throw new ApiError("conflict", "That version is newer than this server", {
        reason: "ahead_of_server",
      });
    // Lower than the one named: only as a deliberate step back.
    const named = await readRunVersion(env);
    if (named !== null && !stepBack && !semverGte(version, named))
      throw new ApiError(
        "conflict",
        "That version is older than the one named",
        { reason: "older_version" },
      );
  }
  await env.DB.batch([
    version === null
      ? stmt(env.DB, "delete from settings where key = ?").bind(RUN_VERSION_KEY)
      : stmt(
          env.DB,
          "insert into settings (key, value) values (?, ?) on conflict(key) do update set value = excluded.value",
        ).bind(RUN_VERSION_KEY, version),
    audit(
      env,
      "bus.run_version.set",
      { type: "settings", id: RUN_VERSION_KEY },
      userActor(ownerId),
      { detail: { version, stepBack: stepBack === true } },
    ),
  ]);
  // The owner's hub first (even with no machine), then the first page of
  // members; a cursor carries the rest to the recovery cron (#2719).
  await pushRunVersion(env, [ownerId]);
  await fanOutRunVersion(env, null, ownerId, page);
}

/**
 * #2552: the owner pauses or resumes every instance-driven update. Audited
 * bus.updates_paused.set. While paused no machine swaps (every hub pushes
 * the cleared target, the update_ack veto refuses); resuming pushes each
 * machine its target again. Same fan-out as the named version, with the
 * same paging and recovery cron.
 */
export async function setBusUpdatesPaused(
  env: Env,
  ownerId: string,
  paused: boolean,
  page = RUN_VERSION_FANOUT_PAGE,
): Promise<void> {
  await env.DB.batch([
    paused
      ? stmt(
          env.DB,
          "insert into settings (key, value) values (?, ?) on conflict(key) do update set value = excluded.value",
        ).bind(UPDATES_PAUSED_KEY, "1")
      : stmt(env.DB, "delete from settings where key = ?").bind(
          UPDATES_PAUSED_KEY,
        ),
    audit(
      env,
      "bus.updates_paused.set",
      { type: "settings", id: UPDATES_PAUSED_KEY },
      userActor(ownerId),
      { detail: { paused } },
    ),
  ]);
  await pushRunVersion(env, [ownerId]);
  await fanOutRunVersion(env, null, ownerId, page);
}

/**
 * The members one request or cron tick tells. Each push is a Worker
 * subrequest (about 1000 allowed per invocation, shared with D1 calls and
 * the route's own), so a page stays well under that: 200 leaves room for
 * the owner's push, the settings and audit writes and the member read.
 */
export const RUN_VERSION_FANOUT_PAGE = 200;
/** settings row: { after, gen } while members past the first page await a push. */
export const RUN_VERSION_FANOUT_KEY = "bus_run_version_fanout";

async function pushRunVersion(env: Env, users: string[]): Promise<void> {
  await Promise.all(
    users.map(async (u) => {
      const hub = busHub(env, u);
      if (!hub) return;
      try {
        await within(hub.runVersionChanged(), BUS_HUB_TIMEOUT_MS);
      } catch (e) {
        logError("bus_run_version_push_failed", e);
      }
    }),
  );
}

/**
 * Pushes one page of members (by user_id, after `after`) and moves the
 * cursor on. `cursor` null: a new change, which overwrites any older
 * cursor; else the raw stored cursor, and a write that finds it replaced by
 * a newer change leaves the newer one alone. A repeat push is harmless: a
 * hub's runVersionChanged only re-reads the setting and re-sends it.
 */
async function fanOutRunVersion(
  env: Env,
  cursor: { raw: string; after: string; gen: string } | null,
  skip: string | null,
  page: number,
): Promise<void> {
  let ids: string[] = [];
  try {
    const r = await stmt(
      env.DB,
      `select distinct user_id as id from bus_machines
       where revoked_at is null and user_id > ?1 and user_id != ?2
       order by user_id limit ?3`,
    )
      .bind(cursor?.after ?? "", skip ?? "", page + 1)
      .all<{ id: string }>();
    ids = r.results.map((x) => x.id);
  } catch (e) {
    logError("bus_run_version_members_failed", e);
    // A new change whose first read failed: the cron starts it from the
    // beginning, replacing any older change's cursor.
    if (cursor === null)
      try {
        await stmt(
          env.DB,
          "insert into settings (key, value) values (?, ?) on conflict(key) do update set value = excluded.value",
        )
          .bind(
            RUN_VERSION_FANOUT_KEY,
            JSON.stringify({ after: "", gen: crypto.randomUUID() }),
          )
          .run();
      } catch (e2) {
        logError("bus_run_version_cursor_failed", e2);
      }
    return;
  }
  const more = ids.length > page;
  const now = ids.slice(0, page);
  await pushRunVersion(env, now);
  try {
    const gen = cursor?.gen ?? crypto.randomUUID();
    const last = now[now.length - 1];
    if (more && last !== undefined) {
      const value = JSON.stringify({ after: last, gen });
      if (cursor === null)
        await stmt(
          env.DB,
          "insert into settings (key, value) values (?, ?) on conflict(key) do update set value = excluded.value",
        )
          .bind(RUN_VERSION_FANOUT_KEY, value)
          .run();
      else
        await stmt(
          env.DB,
          "update settings set value = ? where key = ? and value = ?",
        )
          .bind(value, RUN_VERSION_FANOUT_KEY, cursor.raw)
          .run();
    } else if (cursor === null)
      await stmt(env.DB, "delete from settings where key = ?")
        .bind(RUN_VERSION_FANOUT_KEY)
        .run();
    else
      await stmt(env.DB, "delete from settings where key = ? and value = ?")
        .bind(RUN_VERSION_FANOUT_KEY, cursor.raw)
        .run();
  } catch (e) {
    logError("bus_run_version_cursor_failed", e);
  }
}

/**
 * The recovery cron's tick (#2719): pushes the next page of members a
 * setBusRunVersion left behind. One read when there is none.
 */
export async function drainRunVersionFanout(
  env: Env,
  page = RUN_VERSION_FANOUT_PAGE,
): Promise<void> {
  const row = await stmt(env.DB, "select value from settings where key = ?")
    .bind(RUN_VERSION_FANOUT_KEY)
    .first<{ value: string }>();
  if (!row) return;
  let c: { after?: unknown; gen?: unknown } | null;
  try {
    c = JSON.parse(row.value) as { after?: unknown; gen?: unknown } | null;
  } catch {
    c = null;
  }
  if (typeof c?.after !== "string" || typeof c.gen !== "string") {
    await stmt(env.DB, "delete from settings where key = ? and value = ?")
      .bind(RUN_VERSION_FANOUT_KEY, row.value)
      .run();
    return;
  }
  await fanOutRunVersion(
    env,
    { raw: row.value, after: c.after, gen: c.gen },
    null,
    page,
  );
}

/**
 * #2552 "Install now": a fieldless frame to the member's own machine. The
 * caller is a signed-in member in a browser session (the route checks); the
 * machine must be theirs and not revoked. Audited bus.install_now. Returns
 * "machine_unknown" (the route's 404), "offline" (no socket took it) or "sent".
 */
export async function installNowOnMachine(
  env: Env,
  userId: string,
  machineId: string,
): Promise<"sent" | "offline" | "machine_unknown"> {
  const row = await stmt(
    env.DB,
    "select label from bus_machines where id = ?1 and user_id = ?2 and revoked_at is null",
  )
    .bind(machineId, userId)
    .first<{ label: string }>();
  if (!row) return "machine_unknown";
  await audit(
    env,
    "bus.install_now",
    { type: "bus_machine", id: machineId },
    userActor(userId),
    { detail: { label: auditText(row.label) } },
  ).run();
  const hub = busHub(env, userId);
  if (!hub) return "offline";
  try {
    const n = await within(hub.installNow(machineId), BUS_HUB_TIMEOUT_MS);
    return n !== null && n > 0 ? "sent" : "offline";
  } catch (e) {
    logError("bus_install_now_failed", e);
    return "offline";
  }
}
