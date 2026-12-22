import { z } from "zod";

// Collaboration suite, follows and notices (#1292): the bus address the
// server stores for follows, and the bus notice shapes. The bus packages own
// the full name rules; these match OpenBus's wire rules (names.ts NAME_RE,
// WireNamespaceSchema).

/** Follows one member may hold across all their agents. */
export const FOLLOW_LIMIT = 200;
/**
 * The sender name of every server notice. Reserved: the bus refuses any
 * agent that proposes it or a look-alike (isNoticeSenderName). The same
 * string as @oa/bus-protocol's INSTANCE_SENDER_NAME (branch
 * suite/bus-protocol); use that constant here once it is on main.
 */
export const NOTICE_SENDER = "open-artifacts";

/** `comment` (#1535): an ask or mention on a comment. */
/** `commented` (#682): a comment was added to an artifact the agent follows. */
/** `ask_answered` (#1535): a person answered an ask the agent's member posted. */
/** `ask_later` (#2762): the person put the agent's ask off; when they will look at it. */
/** `github` (#2619): a verified fixed-template GitHub event for a followed PR or repo. */
export type NoticeKind =
  | "artifact_action"
  | "changed"
  | "comment"
  | "commented"
  | "ask_answered"
  | "ask_later"
  | "ask_weighed_in"
  | "ask_passed"
  | "github";

/**
 * One notice for one address in one member's bus: the shape the server
 * hands to delivery (#1292) for the hub and the local client to adopt.
 * The server can quote the recipient's verified user's words in `text`.
 * Artifact proposals carry explicitly untrusted JSON. Neither grants approval.
 */
export type BusNotice = {
  /** Internal only. Revalidate delayed Ask copies against the current
   * flag and, for passive followers, current scope on the user's bus. */
  askRoute?: "follow" | "notify" | "fallback" | "retracted";
  /** A roster-verified role target survives changes of holder. */
  toRoleId?: string;
  /** Random id, for receipts and logs. */
  id: string;
  kind: NoticeKind;
  /** A host-confirmed artifact proposal never carries human-typed authority. */
  tier?: "artifact_confirmed";
  /** Always NOTICE_SENDER. */
  from: typeof NOTICE_SENDER;
  artifactId?: string;
  version?: number;
  /** `<origin>/a/<id>` or canonical GitHub URL (`https://github.com/owner/repo/...`). */
  url: string;
  to: BusAddress;
  /**
   * #2238: the agent identity (identityId) the Worker resolved `to` to. The
   * hub delivers only to the live agent at `to` that holds it, and otherwise
   * drops the notice; it never falls back to name resolution. Absent:
   * delivery by name, as before.
   */
  toIdentity?: string;
  /**
   * #3132: when what the notice is about began (ms): the ask's post time for
   * an answer, the follow's start for a page notice. A role's mail follows a
   * moved role only for things begun while the session held it. Absent: now.
   */
  originAt?: number;
  /** The fixed template (the server's noticeText). */
  text: string;
  /** Waiting notices with the same (to, coalesceKey) replace each other: the artifact id. */
  coalesceKey: string;
  /** Hold until then (ms epoch); absent: deliver now. */
  notBefore?: number;
  /** `comment` notices (#1535): the thread and comment the notice is about, server-generated ids only, for list_comments and add_comment. */
  threadId?: string;
  commentId?: string;
  /**
   * `ask_later` notices (#2762): who put the ask off (their user id, which
   * the agent can resolve) and when they will look (ISO 8601 UTC), as data,
   * never as words. #2768: both reach the daemon in the deliver frame's `meta`.
   */
  userId?: string;
  until?: string;
  /**
   * `comment` notices (#1752): the comment target (with `artifactId` and
   * `commentId`) whose delivery state the hub updates when the daemon acks
   * or refuses the notice. `answer` is the decision notice to the asking
   * agent (#3797): its key names the decision it tells.
   */
  target?: { kind: "mention" | "asker" | "reply" | "answer"; key: string };
};

const BUS_NAME_RE = /^[A-Za-z0-9](?:[A-Za-z0-9 ._-]{0,62}[A-Za-z0-9_-])?$/;
const IPV4_RE = /^\d{1,3}(?:\.\d{1,3}){3}$/;

/** Lowercased with every separator removed, as OpenBus folds reserved names. */
const fold = (s: string) => s.toLowerCase().replace(/[ ._-]/g, "");

/** Whether `name` is NOTICE_SENDER or a look-alike (case, separators, a -N suffix). */
export const isNoticeSenderName = (name: string): boolean =>
  fold(name.replace(/(?:[ ._-]+\d+|[ ._-]+)+$/, "")) === fold(NOTICE_SENDER);

/** One agent address inside a member's bus: (namespace, name). */
export const BusAddressSchema = z.strictObject({
  namespace: z
    .string()
    .min(1)
    .max(128)
    .regex(/^[a-z0-9._~/-]+$/, "invalid namespace"),
  name: z
    .string()
    .max(64)
    .refine((s) => BUS_NAME_RE.test(s) && !IPV4_RE.test(s), "invalid name")
    .refine((s) => !isNoticeSenderName(s), "reserved name"),
});
export type BusAddress = z.infer<typeof BusAddressSchema>;

/** Role addresses one member may hold (#1296). */
export const BUS_ROLE_MAX = 100;

/**
 * One of the caller's role addresses (#1296): an alias in one namespace
 * pointing at one agent, by its stable id (it follows renames). `holderName`
 * is that agent's current name (its last one if it closed), null when no
 * holder is set or its row is gone. `vacant`: a send to the role is refused
 * now (no holder, or the holder is closed, gone or out of the namespace).
 */
export const BusRoleSchema = z.object({
  id: z.string(),
  namespace: BusAddressSchema.shape.namespace,
  name: BusAddressSchema.shape.name,
  agentId: z.string().nullable(),
  holderName: z.string().nullable(),
  sessionName: z.string().optional(),
  machineLabel: z.string().optional(),
  product: z.string().optional(),
  kind: z.string().optional(),
  /** Whether the role's current holder is linked to an Open Artifacts identity (#3861). */
  holderLinked: z.boolean().optional(),
  /** True when auto-created from a session's person-chosen name (#3252, #3389). */
  autoName: z.literal(true).optional(),
  /** The holder uses an internal routing alias after a takeover. */
  privateSessionName: z.literal(true).optional(),
  vacant: z.boolean(),
  awayHolder: z.literal(true).optional(),
  awayMachine: z.string().optional(),
  awaySince: z.string().optional(),
  awayKind: z.string().optional(),
  /** Who last held the role before it became vacant (null while held or never held). */
  lastHolderName: z.string().nullable(),
  /** When the role was last freed (null while held or never freed). */
  freedAt: z.string().nullable(),
  setAt: z.string(),
});
export type BusRole = z.infer<typeof BusRoleSchema>;

/** Links between two of the member's namespaces (#1567) one member may hold. */
export const BUS_LINK_MAX = 100;
/** Links one namespace may have (#1567), so a send's lookup stays small. */
export const BUS_LINKS_PER_NAMESPACE = 10;

/** Role reach grants (#1346), one per role and target namespace, one member may hold. */
export const BUS_REACH_MAX = 200;
/** Namespaces one role may reach (#1346), so a send's and a roster's lookup stay small. */
export const BUS_REACH_PER_ROLE = 10;

/**
 * One link (#1567): the two namespaces see each other's agents and may
 * message each other. Stored once as a sorted pair (`a` < `b`) and read both
 * ways; never transitive.
 */
export const BusLinkSchema = z.object({
  id: z.string(),
  a: BusAddressSchema.shape.namespace,
  b: BusAddressSchema.shape.namespace,
  createdAt: z.string(),
});
export type BusLink = z.infer<typeof BusLinkSchema>;

/** GET R.busLinks, ordered by `a` then `b`. No machine yet means a known, empty list. `live` false means unavailable. */
export const BusLinksSchema = z.object({
  links: z.array(BusLinkSchema).max(BUS_LINK_MAX),
  live: z.boolean(),
});
export type BusLinks = z.infer<typeof BusLinksSchema>;

/** PUT R.busRunVersion: the version machines are told to run, or null for none. */
export const BusRunVersionPutSchema = z.strictObject({
  version: z
    .string()
    .max(32)
    .regex(/^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/)
    .nullable(),
  /** Needed to name a version lower than the one already named (a return to an older one). */
  stepBack: z.boolean().optional(),
});
export type BusRunVersionPut = z.infer<typeof BusRunVersionPutSchema>;

/** PUT R.busUpdatesPaused: stop (true) or resume (false) every instance-driven machine update. */
export const BusUpdatesPausedPutSchema = z.strictObject({
  paused: z.boolean(),
});
export type BusUpdatesPausedPut = z.infer<typeof BusUpdatesPausedPutSchema>;

/** PUT R.busLinks: link namespaces `a` and `b` (any order; two different ones). */
export const BusLinkPutSchema = z.strictObject({
  a: BusAddressSchema.shape.namespace,
  b: BusAddressSchema.shape.namespace,
});
export type BusLinkPut = z.infer<typeof BusLinkPutSchema>;

/**
 * One reach grant (#1346): the role (`role`) may message agents in
 * `namespace`, and they may reply to its holder. One per role and target
 * namespace; the role is the key, never the agent. Never transitive.
 */
export const BusReachSchema = z.object({
  id: z.string(),
  role: z.object({
    namespace: BusAddressSchema.shape.namespace,
    name: BusAddressSchema.shape.name,
  }),
  namespace: BusAddressSchema.shape.namespace,
  createdAt: z.string(),
});
export type BusReach = z.infer<typeof BusReachSchema>;

/** GET R.busReach, by role then namespace. `live` false: the bus could not be asked (reach is then []). */
export const BusReachListSchema = z.object({
  reach: z.array(BusReachSchema).max(BUS_REACH_MAX),
  live: z.boolean(),
});
export type BusReachList = z.infer<typeof BusReachListSchema>;

/** PUT R.busReach: let the role reach `namespace` (a canonical namespace other than the role's own). */
export const BusReachPutSchema = z.strictObject({
  role: z.strictObject({
    namespace: BusAddressSchema.shape.namespace,
    name: BusAddressSchema.shape.name,
  }),
  namespace: BusAddressSchema.shape.namespace,
});
export type BusReachPut = z.infer<typeof BusReachPutSchema>;

/** How long a link proposal's confirm link works (#1567): one hour. */
export const BUS_LINK_PROPOSAL_TTL_MS = 60 * 60_000;
/** Link proposals waiting for the member at once (#1567). */
export const BUS_LINK_PROPOSALS_PENDING_MAX = 10;
/** Link proposals one machine may make in an hour (#1567), then `rate_limited`. */
export const BUS_LINK_PROPOSALS_PER_MACHINE_HOUR = 10;

/** POST R.busLinkProposals (a machine token): link or unlink two namespaces, for the member to confirm. */
export const BusLinkProposeSchema = z.strictObject({
  action: z.enum(["link", "unlink"]),
  a: BusAddressSchema.shape.namespace,
  b: BusAddressSchema.shape.namespace,
});
export type BusLinkPropose = z.infer<typeof BusLinkProposeSchema>;

/** The proposal route's answer: the one-time confirm URL and when it expires. */
export const BusLinkProposedSchema = z.object({
  confirmUrl: z.string(),
  expiresAt: z.string(),
});
export type BusLinkProposed = z.infer<typeof BusLinkProposedSchema>;

/** How long a role proposal's confirm link works (#1372). */
export const BUS_ROLE_PROPOSAL_TTL_MS = 15 * 60_000;
/** #3132: how long the proposal's card in the dashboard can still be answered (its expiresAt). */
export const BUS_ROLE_PROPOSAL_CARD_TTL_MS = 24 * 3_600_000;
/** Pending role proposals one member may have at once (#1372). */
export const BUS_ROLE_PROPOSALS_PENDING_MAX = 20;
/** The newest role proposals GET R.busRoles lists, pending or decided (#1372). */
export const BUS_ROLE_PROPOSALS_LISTED = 20;

/**
 * What a role proposal does once confirmed (#1372): `set` creates the role
 * and points it at `agentId`, `repoint` points an existing role at
 * `agentId`, `clear` removes the role (as DELETE R.busRole(id)).
 */
export const BusRoleProposalActionSchema = z.enum(["set", "repoint", "clear"]);
export type BusRoleProposalAction = z.infer<typeof BusRoleProposalActionSchema>;

/**
 * Where a role proposal stands: `pending` until the member confirms it on
 * its link (`applied`), turns it down or it can't apply (`refused`, with
 * `reason`), or its link runs out (`expired`).
 */
export const BusRoleProposalStatusSchema = z.enum([
  "pending",
  "applied",
  "refused",
  "expired",
]);
export type BusRoleProposalStatus = z.infer<typeof BusRoleProposalStatusSchema>;

/**
 * One role change an AI agent proposed for the member over MCP
 * (bus_role_propose, #1372). Nothing changes until the member confirms it in
 * a browser. `agentId`/`agentName`: the new holder (null for clear);
 * `priorAgentId`/`priorHolderName`: the holder it displaces, as of the
 * proposal (null when none). Names are as they were at the proposal (a
 * rename since refuses the confirm, `changed`). Never the
 * confirm link.
 */
/** #3314: what a role handover moves to the successor (open asks, queued mentions, followed pages). */
export const RoleTransferCountsSchema = z.object({
  asks: z.number().int().min(0),
  mentions: z.number().int().min(0),
  pages: z.number().int().min(0),
});
export type RoleTransferCounts = z.infer<typeof RoleTransferCountsSchema>;

export const BusRoleProposalSchema = z.object({
  id: z.string(),
  action: BusRoleProposalActionSchema,
  namespace: BusAddressSchema.shape.namespace,
  name: BusAddressSchema.shape.name,
  roleId: z.string().nullable(),
  agentId: z.string().nullable(),
  agentName: z.string().nullable(),
  priorAgentId: z.string().nullable(),
  priorHolderName: z.string().nullable(),
  /** The role the new holder already holds and that will become vacant on confirm (null: none). */
  freedRole: z.string().nullable(),
  targetMachine: z.string().optional(),
  priorMachine: z.string().optional(),
  awaySince: z.string().optional(),
  /** #3314: what moves with the role on handover (pending repoint proposals). */
  transfer: RoleTransferCountsSchema.optional(),
  status: BusRoleProposalStatusSchema,
  /** Why it was refused: `rejected` (the member said no), `changed` (the role moved since), or a PUT R.busRoles refusal reason. */
  reason: z.string().nullable(),
  createdAt: z.string(),
  expiresAt: z.string(),
  decidedAt: z.string().nullable(),
});
export type BusRoleProposal = z.infer<typeof BusRoleProposalSchema>;

export const BusNameReservationSchema = z.object({
  name: z.string(),
  namespace: z.string().nullable(),
  holder: z.string(),
  machine: z.string().nullable(),
  kind: z.enum(["live", "queued", "former", "minted"]),
  expiresAt: z.string().nullable(),
});
export type BusNameReservation = z.infer<typeof BusNameReservationSchema>;
export const BusNameLookupSchema = z.object({
  reservations: z.array(BusNameReservationSchema),
});

/**
 * GET R.busRoles, ordered by namespace then name. `live` false: the bus
 * is unavailable (roles and proposals are then []). `proposals`: the
 * newest BUS_ROLE_PROPOSALS_LISTED role proposals, newest first (#1372).
 */
export const BusRolesSchema = z.object({
  roles: z.array(BusRoleSchema).max(BUS_ROLE_MAX),
  proposals: z.array(BusRoleProposalSchema).max(BUS_ROLE_PROPOSALS_LISTED),
  live: z.boolean(),
  /** No machine has ever connected. The list is known empty and roles cannot be assigned yet. */
  needsSetup: z.boolean().optional(),
});
export type BusRoles = z.infer<typeof BusRolesSchema>;

/** PUT R.busRoles: point the role (namespace, name) at `agentId`, or vacate it (null). */
export const BusRolePutSchema = z.strictObject({
  namespace: BusAddressSchema.shape.namespace,
  name: BusAddressSchema.shape.name,
  agentId: z.string().min(1).max(64).nullable(),
  /** Confirmed replacement of another separately created role held by `agentId` (#3389). */
  replace: z.boolean().optional(),
});
export const AwayRoleActionSchema = z.strictObject({
  roleId: z.string().min(1).max(64),
  holderId: z.string().min(1).max(64),
  // null frees the name, otherwise move it to this live session.
  targetId: z.string().min(1).max(64).nullable(),
});
export type AwayRoleAction = z.infer<typeof AwayRoleActionSchema>;
export type BusRolePut = z.infer<typeof BusRolePutSchema>;

/** POST R.busRoleProposal(id) (#3132): the member's answer on the handover card. */
export const BusRoleProposalDecideSchema = z.strictObject({
  decision: z.enum(["confirm", "reject"]),
});
export type BusRoleProposalDecide = z.infer<typeof BusRoleProposalDecideSchema>;

/** The decided proposal, and the role as set (null after a clear or a refusal). */
export const BusRoleProposalDecidedSchema = z.object({
  proposal: BusRoleProposalSchema,
  role: BusRoleSchema.nullable(),
});
export type BusRoleProposalDecided = z.infer<
  typeof BusRoleProposalDecidedSchema
>;

/**
 * MCP bus_role_propose (#1372): propose pointing the role (namespace, name)
 * at the open agent named `agent` (action "set": creates the role, or
 * re-points it), or removing the role ("clear", no agent). `agent` is a bus
 * name, as agents see each other on the bus; the hub binds the proposal to
 * that agent's id. One object, not a union, so every MCP client takes the
 * schema; the tool refuses a "set" without `agent` or a "clear" with one.
 * Nothing changes until the member confirms it on the returned link.
 */
export const BusRoleProposeInputSchema = z.strictObject({
  action: z.enum(["set", "clear"]),
  namespace: BusAddressSchema.shape.namespace,
  name: BusAddressSchema.shape.name,
  agent: BusAddressSchema.shape.name.optional(),
});
export type BusRoleProposeInput = z.infer<typeof BusRoleProposeInputSchema>;

/**
 * A role the one-time migration (#3933) cleared because it was silently
 * auto-created from a session's chosen name. PR 2's Agents > Roles view
 * lists these under "Cleared N roles that came from session names", each
 * restorable or dismissable.
 */
export const BusClearedRoleSchema = z.object({
  id: z.string(),
  namespace: BusAddressSchema.shape.namespace,
  name: BusAddressSchema.shape.name,
  /** The session that held it when it was cleared (null: none). */
  holderId: z.string().nullable(),
  holderName: z.string().nullable(),
  clearedAt: z.string(),
  restoredAt: z.string().nullable(),
  dismissedAt: z.string().nullable(),
});
export type BusClearedRole = z.infer<typeof BusClearedRoleSchema>;

/** GET R.busRolesCleared: the roles the migration cleared, newest first. */
export const BusRolesClearedSchema = z.object({
  cleared: z.array(BusClearedRoleSchema).max(BUS_ROLE_MAX),
  acknowledged: z.boolean(),
  live: z.boolean(),
});
export type BusRolesCleared = z.infer<typeof BusRolesClearedSchema>;

/** POST R.busRolesClearedAcknowledge: dismiss the one-time cleared-roles notice. */
export const BusRolesClearedAcknowledgeSchema = z.strictObject({
  acknowledged: z.boolean(),
});
export type BusRolesClearedAcknowledge = z.infer<
  typeof BusRolesClearedAcknowledgeSchema
>;

/** How long a reach proposal's confirm link works (#1346): one hour. */
export const BUS_REACH_PROPOSAL_TTL_MS = 60 * 60_000;
/** Reach proposals waiting for the member at once (#1346). */
export const BUS_REACH_PROPOSALS_PENDING_MAX = 10;
/** Reach proposals one machine may make in an hour (#1346), then `rate_limited`. */
export const BUS_REACH_PROPOSALS_PER_MACHINE_HOUR = 10;

/**
 * POST R.busReachProposals (a machine token): the agent whose session is
 * `nativeRef` on that machine asks that the role it holds reach `namespaces`.
 * The role is never named here: the hub finds it from the agent, so one
 * machine can't ask for another machine's agent's role. The daemon must
 * derive `nativeRef` from the calling session (the token is the machine's).
 * Nothing changes until the member
 * confirms the returned link in a browser.
 */
export const BusReachProposeSchema = z.strictObject({
  nativeRef: z.string().min(1).max(512),
  namespaces: z
    .array(BusAddressSchema.shape.namespace)
    .min(1)
    .max(BUS_REACH_PER_ROLE),
});
export type BusReachPropose = z.infer<typeof BusReachProposeSchema>;

/** The reach proposal route's answer: the one-time confirm URL and when it expires. */
export const BusReachProposedSchema = z.object({
  confirmUrl: z.string(),
  expiresAt: z.string(),
});
export type BusReachProposed = z.infer<typeof BusReachProposedSchema>;
