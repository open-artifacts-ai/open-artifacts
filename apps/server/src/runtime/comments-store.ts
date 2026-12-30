import {
  type Anchor,
  type AskOption,
  COMMENT_BODY_MAX,
  COMMENT_REACTION_EMOJIS,
  type CommentReactionEmoji,
  type MemoryProposalMeta,
  newId,
} from "@oa/shared";
import type { Approval } from "../ai/assistant-agent.js";
import {
  HOSTED_AI_PARTICIPANT_KEY_PREFIX,
  hostedAiParticipantKey,
  isHostedAiAgentKey,
  isHostedAiIdentity,
  isHostedAiParticipantKey,
} from "../ai/identity.js";
import {
  COMMENTS_MAX_BYTES,
  COMMENTS_MAX_REPLIES,
  COMMENTS_MAX_THREADS,
  COMMENTS_MAX_TOTAL,
  type CommentStatus,
} from "../services/comment-rules.js";

// The comments tables of the ArtifactRuntime DO (#682): its own SQLite,
// beside docs and storage, never in the page data budget and never reachable
// from the page's runtime calls. Plain functions over SqlStorage so the DO
// keeps its clock, its transactions and its sockets.

export const COMMENTS_SCHEMA = `
create table if not exists comment_threads (
  id text primary key, anchor text not null, version integer not null,
  status text not null, resolved_by text, resolved_at text,
  created_at text not null, activity_at text not null
);
create index if not exists comment_threads_activity on comment_threads (activity_at, id);
create index if not exists comment_threads_status on comment_threads (status, activity_at);
create table if not exists comments (
  id text primary key, thread_id text not null, body text not null,
  author text not null, created_at text not null, edited_at text, recorded_at text, deleted_at text
);
create index if not exists comments_thread on comments (thread_id, created_at);
create table if not exists assistant_asks (
  comment_id text primary key references comments(id) on delete cascade,
  task text not null, consumed integer not null default 0
);
create table if not exists comment_asks (
  comment_id text primary key, thread_id text not null, question text not null,
  options text not null, recommended text, addressees text not null, answer text,
  shape text, confirm text, decider text, chosen_reason text, handoffs text, replaces text, withdrawn text, signoff_action text, memory_proposal text, connector_approval text, irreversible integer, notify text
);
create index if not exists comment_asks_thread on comment_asks (thread_id);
create table if not exists comment_ask_picks (
  seq integer primary key autoincrement, comment_id text not null,
  user_id text not null, option_id text not null, by text not null,
  at text not null, typed integer not null default 0, verified text,
  guest integer not null default 0, decision integer not null default 0,
  reason text, own_words text, retracted integer not null default 0
);
create index if not exists comment_ask_picks_person on comment_ask_picks (comment_id, user_id, at, seq);
create table if not exists comment_targets (
  comment_id text not null, thread_id text not null, kind text not null,
  key text not null, name text not null, state text not null, owner text, identity text,
  primary key (comment_id, kind, key)
);
create index if not exists comment_targets_thread on comment_targets (thread_id);
create table if not exists comment_asker_notices (
  thread_id text primary key, last_at text not null, prev_at text, n integer not null
);
create table if not exists comment_email_notices (
  thread_id text not null, user_id text not null, last_at text not null, prev_at text,
  primary key (thread_id, user_id)
);
create table if not exists comment_participants (
  thread_id text not null, key text not null, name text not null, owner text not null,
  namespace text not null, page integer not null default 0, primary key (thread_id, key)
);
create table if not exists comment_reply_notices (
  thread_id text not null, key text not null, last_at text not null, prev_at text, n integer not null,
  primary key (thread_id, key)
);
create table if not exists comment_limits (
  id integer primary key check (id = 1), day integer not null, n integer not null
);
create table if not exists comment_reactions (
  comment_id text not null, thread_id text not null, actor_key text not null,
  actor_name text not null, emoji text not null, created_at text not null,
  primary key (comment_id, actor_key, emoji)
);
create index if not exists comment_reactions_thread_comment on comment_reactions (thread_id, comment_id);
create table if not exists comment_answer_locks (
  comment_id text primary key, thread_id text not null, lock_id text not null,
  option_id text not null default '',
  expires_at integer not null
);
create index if not exists comment_answer_locks_thread on comment_answer_locks (thread_id);
`;

/**
 * Who wrote a comment, as stored: `ref` is the user id (users) or the
 * per-artifact anonymous id (guests). A user's name is read from the user
 * row when shown, never stored; a guest's is the name they gave. `agent` is
 * the connection's label and the grant or token behind it (`via`, as
 * versions.agent_via), so the label's privacy follows agent-display.ts.
 */
/** #6108: author-time snapshot of a member's personalized Assistant handle and avatar mark. */
export type StoredAssistantPersonalization = {
  handle: string | null;
  avatar:
    | { kind: "default" }
    | { kind: "animal"; animal: string; color: number }
    | { kind: "upload"; version: number };
};

export type StoredActor = {
  kind: "user" | "guest";
  ref: string;
  name?: string;
  agent?: {
    name: string;
    via: string | null;
    /** #5211: server-verified hosted built-in agent flag. */
    hosted?: true;
    /** #5211: server-verified Workers AI model identifier. */
    model?: string;
    /** #6108: author-time Assistant handle & avatar snapshot (immutable across later renames). */
    personalization?: StoredAssistantPersonalization;
    /** The bus session the connection proved (#1822), set by the server at write time. */
    identity?: {
      identityId: string;
      name: string;
      kind: string;
      /** Verified role held at posting, retained for deferred notifications. */
      roleName?: string;
      /** #4600: proved project at write time. Absent on older comments. */
      namespace?: string;
    };
  };
  /**
   * #1797: written from a browser session (a person typing in the web app),
   * set by the route from the credential kind. Absent on older rows: not typed.
   * Only a user can carry it.
   */
  typed?: true;
  /** Set only on a directly inserted browser comment; old imports preserved typed. */
  typedHere?: true;
  origin?: "copy";
  /** #3882: mirror reply written by answerAsk for an own-words decision; already indexed as own_words_answer. */
  ownWordsMirror?: true;
};

/**
 * Someone an ask or mention names (#1535). A person is their user
 * id (`key`; the name is read from the user row when shown). An agent is an
 * opaque key from the artifact's roster, its display `name`, and `owner`, the
 * member whose agent it is (never shown; it decides who may answer for it).
 */
export type StoredParty =
  | { kind: "user"; key: string }
  | {
      kind: "agent";
      key: string;
      name: string;
      owner: string;
      identity?: StoredIdentity;
      /** #5687: a role's holder face when the row was written; null clears a participant's older one. */
      lastFace?: StoredFace | null;
    };

/** #5687: the linked face of a role's holder, shown only when its hub does not answer. */
export type StoredFace = {
  product?: string;
  appKind?: string;
  animal?: { id: string; color: number };
};

/** #1890: the bus identity of a named agent, resolved at write time from the owner's hub. Never a name: names can be reclaimed. */
export type StoredIdentity = { identityId: string; kind: string };

export type MentionState =
  | "delivered"
  | "queued"
  | "seen"
  | "gone"
  | "withdrawn";

/** #2381: one pick, kept for good. `guest`: the picker was a guest-role member then. */
export type StoredPick = {
  retracted?: true;
  reason?: string;
  /** "" when the pick is the person's own words (#2895): no option. */
  optionId: string;
  /** #2895: "Something else": the person's own words, with no option. */
  ownWords?: string;
  by: StoredActor;
  at: string;
  verified?: "passkey";
  guest?: boolean;
  /** Made as the decider (it set the decision), not a weigh-in made before they decided (#2381 S2: "Was"). */
  decision?: true;
};

/** How the picker distinguished the recipient, never a snapshot of a name or address. */
export type PassLabel = "handle" | number;

export type StoredAsk = {
  irreversible?: true;
  shape?: "signoff";
  /** #3798: sign-off only; what a Ready does not do. Set once at post time, never changed. */
  signoffAction?: string;
  /** #3846/#1218: server-authored always-on global memory rule proposal metadata. */
  memoryProposal?: MemoryProposalMeta;
  connectorApproval?: Approval;
  question: string;
  options: AskOption[];
  recommended?: { optionId: string; why: string };
  to: StoredParty[];
  /** Immutable same-member roster entries. Never addressees or participants. */
  notify?: StoredAgent[];
  answer?: {
    /** A notification pick cannot start a continuation, even if it races settlement. */
    notificationApproval?: true;
    /** IDs the bus accepted for this decision, for unsend and work choices. */
    recipients?: string[];
    optionId: string;
    /** #2895: the decision is the decider's own words (optionId is ""). */
    ownWords?: string;
    startedFromOptionId?: string;
    by: StoredActor;
    at: string;
    /** #2263: a passkey assertion for this pick verified. Set by the server only. */
    verified?: "passkey";
  };
  /** #2263: a pick needs the picker's passkey. Set by the server when the ask is created; never changes. */
  confirm?: "passkey";
  /** #2381: the user id who decides when the asker named someone else; absent: the asker's own user. Taking the decision back clears it. */
  decider?: string;
  /** #3801: why the asker named `decider`. Set once when the ask is posted; no later write changes it. */
  chosenReason?: string;
  handoffs?: {
    from: string;
    to: string;
    toLabel?: PassLabel;
    at: string;
    reason?: string;
    takeBack?: true;
  }[];
  /** #2323: the comment id of the ask this one replaces. */
  replaces?: string;
  /** #2323: the comment id of the ask that replaces this one (read from the other row, never stored here). */
  replacedBy?: string;
  /** #2511: withdrawn by its asker before any decision. `replacedBy` names the card that replaces it on another artifact. */
  withdrawn?: {
    at: string;
    by: StoredActor;
    replacedBy?: { artifactId: string; threadId: string; commentId: string };
  };
  /** #2381: every pick in order, append-only (a change is a new entry); a legacy ask's lone answer reads as one. */
  history?: StoredPick[];
  /** The thread is resolved. */
  closed: boolean;
};

/** `owner`: the member whose agent it is (#1822; absent on rows from before). */
export type StoredTarget = {
  key: string;
  name: string;
  state: string;
  owner?: string;
  identity?: StoredIdentity;
  /** #5687: see StoredParty. */
  lastFace?: StoredFace;
  /** #2577: the bus had this agent recorded as away when the notice was accepted to wait for it (comment_targets kind "away"). Only read while `state` is still queued. */
  away?: true;
  /** #5779: the notice dropped immediately instead of expiring while queued (comment_targets kind "dropped"). Only read while `state` is still gone. */
  dropped?: true;
};

export type StoredReactionRow = {
  actorKey: string;
  actorName: string;
  emoji: CommentReactionEmoji;
  createdAt: string;
};

// A static "Approve" button must never guess from order, recommendation
// or option id. Rich, multi-party and server-action cards need the page.
export function notificationOption(ask: StoredAsk): string | undefined {
  if (
    ask.answer ||
    ask.closed ||
    ask.confirm ||
    ask.withdrawn ||
    ask.replacedBy ||
    ask.shape ||
    ask.irreversible ||
    ask.memoryProposal ||
    ask.options.length !== 2 ||
    ask.options.some((o) => o.action || o.picture || o.detail)
  )
    return;
  const approve = ask.options.filter(
    (o) => o.label.toLowerCase() === "approve",
  );
  return approve.length === 1 ? approve[0]?.id : undefined;
}

export type StoredComment = {
  id: string;
  body: string;
  author: StoredActor;
  createdAt: string;
  editedAt: string | null;
  deleted?: true;
  ask?: StoredAsk;
  mentions?: StoredTarget[];
  /** #2577: agents a direct ask (`ask.to`) was sent to, with their delivery state (comment_targets kind "asked"). Internal bookkeeping: never in `mentions`, never on the wire. */
  asked?: StoredTarget[];
  /** #3797: the decision notice to the asking agent (comment_targets kind "answer"): `key` names the decision it tells, `at` is when the daemon acked it (only once delivered). Internal: the view shows it only for the current decision. */
  answerNotice?: { key: string; state: string; at?: string };
  /** #2770: the people this comment @mentions, by user id (comment_targets kind "person"). */
  people?: string[];
  personLabels?: Record<string, string>;
  /** #2035: the participant agents a person's reply also told (comment_targets kind "reply"). */
  notified?: StoredTarget[];
  /** #2577: agents of other people this comment's delivery is held for (comment_targets kind "held"): `held` until their person allows it, `releasing` between the allow and the notice. */
  held?: { key: string; owner: string; state: string; way: string }[];
  /** #2577: the request this reply answers, as verified when it was written (comment_targets kind "askedby"): `commentId` the asking comment in the same thread, `userId` its author. */
  askedBy?: { commentId: string; userId: string };
  /** #5424/#5368: roster key notified implicitly as the page agent (comment_targets kind "page"). Internal only: never on the wire. */
  pageAgentKey?: string;
  /** #3999: emoji reactions on this comment; absent when empty. */
  reactions?: StoredReactionRow[];
};

/** #2577: an agent of another person, as a held delivery needs it: its roster key, name, owner and bus namespace. */
export type HeldAgent = {
  key: string;
  name: string;
  owner: string;
  namespace: string;
  /** The bus identity the hub proved for the address when it was asked; the proof an askedBy needs. */
  identityId?: string;
};

/** What a new comment carries besides its text (#1535). */
export type StoredAgent = Extract<StoredParty, { kind: "agent" }>;
export type NewExtras = {
  reaskSplit?: boolean;
  /** #3973: verified by the service that the caller is the current live holder of the role that owns `ask.replaces`. */
  replacesByRole?: boolean;
  ask?: Omit<
    StoredAsk,
    "answer" | "closed" | "history" | "replacedBy" | "withdrawn" | "handoffs"
  >;
  mentions?: StoredAgent[];
  /** #2577: the agents a direct ask is delivered to now (not held, not refused), stored as kind "asked": state only, apart from the public mentions. */
  asked?: StoredAgent[];
  /** People mentioned by user id. */
  unsharedPeople?: string[];
  people?: string[];
  personLabels?: Record<string, string>;
  /** A reply addressed to the ask's author (#1614): stored as a mention of its agents, under its own kind so the notice can be bounded. */
  asker?: StoredAgent[];
  /** #2577: held for the agent's person; the words stay, undelivered, and agents of that person read a placeholder. `way`: mention | reply | ask | page. */
  held?: { agent: HeldAgent; way: string }[];
  /** #2577: verified by the service before the write; never from a client. */
  askedBy?: { commentId: string; userId: string };
  /** #5424/#5368: roster key notified implicitly as the page agent (stored as comment_targets kind "page"). */
  pageAgentKey?: string;
};

/**
 * #1900: an agent that joined a thread (mentioned, asked, or
 * commented as a verified identity). `key` is the roster key (artifact, member,
 * bus address); `namespace` and `name` are the bus address a notice goes to;
 * `owner` the member whose agent it is.
 */
export type StoredParticipant = StoredAgent & {
  namespace: string;
  /** #2035: an @-mention or ask brought it in: it also puts back one a person removed. */
  readd?: true;
  /** #1968: joined only because it published the page a page-wide thread is on; any other reason clears it. */
  page?: true;
  /** #3132: when it joined the thread (ISO), as a reply's notice reads it; never stored from here. */
  joinedAt?: string;
};

export type StoredThread = {
  id: string;
  anchor: Anchor;
  version: number;
  status: CommentStatus;
  resolvedBy: StoredActor | null;
  resolvedAt: string | null;
  createdAt: string;
  comments: StoredComment[];
};

export type StoredList = {
  threads: StoredThread[];
  open: number;
  truncated: boolean;
  /** #3168: the newest change instant and its count, for the list_comments cursor. */
  latest: LatestActivity;
};

type ThreadRow = {
  id: string;
  anchor: string;
  version: number;
  status: string;
  resolved_by: string | null;
  resolved_at: string | null;
  created_at: string;
};
type CommentRow = {
  id: string;
  thread_id: string;
  body: string;
  author: string;
  created_at: string;
  edited_at: string | null;
  deleted_at: string | null;
};

const toComment = (r: CommentRow): StoredComment => ({
  id: r.id,
  body: r.body,
  author: JSON.parse(r.author) as StoredActor,
  createdAt: r.created_at,
  editedAt: r.edited_at,
  ...(r.deleted_at ? { deleted: true as const } : {}),
});
const toThread = (r: ThreadRow, comments: StoredComment[]): StoredThread => ({
  id: r.id,
  anchor: JSON.parse(r.anchor) as Anchor,
  version: r.version,
  status: r.status === "resolved" ? "resolved" : "open",
  resolvedBy: r.resolved_by ? (JSON.parse(r.resolved_by) as StoredActor) : null,
  resolvedAt: r.resolved_at,
  createdAt: r.created_at,
  comments,
});

const THREAD_COLS =
  "id, anchor, version, status, resolved_by, resolved_at, created_at";

/** Open threads (the live signal's number). */
export const openCount = (sql: SqlStorage): number =>
  sql
    .exec<{ n: number }>(
      "select count(*) as n from comment_threads where status = 'open'",
    )
    .one().n;

/**
 * #3168: the newest change instant on this artifact (thread activity: a new
 * comment, an answer, a withdraw, a resolve; or a comment edit) and how many
 * changes carry exactly that instant. The count lets a cursor tell a later
 * change in the same millisecond from the ones it already saw.
 */
export type LatestActivity = { at: string | null; n: number };

/** #3168: how many thread activities and comment edits carry exactly `at`. */
const changesAt = (sql: SqlStorage, at: string): number =>
  sql
    .exec<{ n: number }>(
      `select (select count(*) from comment_threads where activity_at = ?1)
            + (select count(*) from comments where edited_at = ?1) as n`,
      at,
    )
    .one().n;

export function latestActivity(sql: SqlStorage): LatestActivity {
  const at = sql
    .exec<{ latest: string | null }>(
      `select max(t) as latest from (
         select max(activity_at) as t from comment_threads
         union all
         select max(edited_at) as t from comments where edited_at is not null
       )`,
    )
    .one().latest;
  return { at, n: at === null ? 0 : changesAt(sql, at) };
}

/**
 * Threads by newest activity, at most COMMENTS_MAX_THREADS and at most
 * COMMENTS_MAX_TOTAL comments and COMMENTS_MAX_BYTES of bodies across them (the list stops at the first thread
 * that would pass it, truncated), each with its root and at most
 * COMMENTS_MAX_REPLIES replies. `open` counts every open
 * thread, whatever the filter.
 */
export function listThreads(
  sql: SqlStorage,
  status: CommentStatus | "all",
  /** Bounds the answer by body bytes; injectable for tests. */
  maxBytes: number = COMMENTS_MAX_BYTES,
  /** #3168: when set, only threads with a change after this cursor point. */
  since?: LatestActivity,
): StoredList {
  const conds: string[] = [];
  const args: unknown[] = [];
  if (status !== "all") {
    conds.push("status = ?");
    args.push(status);
  }
  if (since?.at) {
    // Strictly after the cursor's instant, unless a change has landed at that
    // very instant since the cursor was made (its count grew): then that
    // instant is included, so a same-millisecond write is never missed.
    const op = changesAt(sql, since.at) > since.n ? ">=" : ">";
    conds.push(
      `(activity_at ${op} ? or exists (select 1 from comments c where c.thread_id = comment_threads.id and c.edited_at ${op} ?))`,
    );
    args.push(since.at, since.at);
  }
  const where = conds.length > 0 ? `where ${conds.join(" and ")}` : "";
  const rows = sql
    .exec<ThreadRow>(
      `select ${THREAD_COLS} from comment_threads ${where}
       order by activity_at desc, id desc limit ${COMMENTS_MAX_THREADS + 1}`,
      ...args,
    )
    .toArray();
  let truncated = rows.length > COMMENTS_MAX_THREADS;
  const cand = rows.slice(0, COMMENTS_MAX_THREADS);
  // How many comments each thread would return (its root and at most
  // COMMENTS_MAX_REPLIES replies), so the whole answer can be bounded.
  const counts = new Map<string, { n: number; bytes: number }>();
  if (cand.length > 0)
    for (const r of sql.exec<{ thread_id: string; n: number; b: number }>(
      `select thread_id, count(*) as n, sum(length(cast(body as blob))) as b from comments
       where thread_id in (select value from json_each(?)) group by thread_id`,
      JSON.stringify(cand.map((t) => t.id)),
    ))
      counts.set(r.thread_id, {
        n: Math.min(r.n, COMMENTS_MAX_REPLIES + 1),
        bytes: r.b,
      });
  if (cand.length > 0)
    for (const r of sql.exec<{ thread_id: string; b: number }>(
      `select thread_id, sum(length(question) + length(options) + length(addressees)
         + length(coalesce(recommended, '')) + length(coalesce(answer, ''))) as b
       from comment_asks where thread_id in (select value from json_each(?)) group by thread_id`,
      JSON.stringify(cand.map((t) => t.id)),
    )) {
      const c = counts.get(r.thread_id);
      if (c) c.bytes += r.b;
    }
  const anchorEncoder = new TextEncoder();
  const kept: ThreadRow[] = [];
  let total = 0;
  let bytes = 0;
  for (const t of cand) {
    const c = counts.get(t.id) ?? { n: 0, bytes: 0 };
    // #1468: drawing anchors carry stroke payloads (up to 16 KiB each), so count
    // their bytes toward the list budget without changing note/text/pin totals.
    const anchorBytes = t.anchor.includes('"kind":"drawing"')
      ? anchorEncoder.encode(t.anchor).byteLength
      : 0;
    const threadBytes = c.bytes + anchorBytes;
    if (total + c.n > COMMENTS_MAX_TOTAL || bytes + threadBytes > maxBytes) {
      truncated = true;
      break;
    }
    total += c.n;
    bytes += threadBytes;
    kept.push(t);
  }
  const byThread = new Map<string, StoredComment[]>();
  if (kept.length > 0) {
    // One statement: a DO binds at most 100 parameters, so ids go as JSON.
    const cs = sql
      .exec<CommentRow>(
        `select id, thread_id, body, author, created_at, edited_at, deleted_at from (
           select c.*, row_number() over (partition by c.thread_id order by c.created_at, c.rowid) as rn
           from comments c
           where c.thread_id in (select value from json_each(?))
         ) where rn <= ${COMMENTS_MAX_REPLIES + 1}
         order by thread_id, rn`,
        JSON.stringify(kept.map((t) => t.id)),
      )
      .toArray();
    for (const c of cs) {
      const list = byThread.get(c.thread_id) ?? [];
      list.push(toComment(c));
      byThread.set(c.thread_id, list);
    }
  }
  attachExtras(
    sql,
    kept.map((t) => t.id),
    [...byThread.values()].flat(),
  );
  return {
    threads: kept.map((r) => toThread(r, byThread.get(r.id) ?? [])),
    open: openCount(sql),
    truncated,
    latest: latestActivity(sql),
  };
}

type AskRow = {
  shape: string | null;
  comment_id: string;
  question: string;
  options: string;
  recommended: string | null;
  addressees: string;
  notify: string | null;
  answer: string | null;
  confirm: string | null;
  decider: string | null;
  chosen_reason: string | null;
  handoffs: string | null;
  replaces: string | null;
  withdrawn: string | null;
  signoff_action: string | null;
  memory_proposal: string | null;
  connector_approval: string | null;
  irreversible: number | null;
  status: string;
};
export function signoffState(ask: StoredAsk): "waiting" | "ready" | "split" {
  if (ask.answer) return "ready";
  const latest = new Map((ask.history ?? []).map((p) => [p.by.ref, p]));
  const picks = [...latest.values()];
  return picks.some((p) => p.optionId === "ready") &&
    picks.some((p) => p.optionId === "not_yet")
    ? "split"
    : "waiting";
}

/** People already on an ask, including an implicit decider and the owners of named agents. */
export function askMembers(ask: StoredAsk, asker: string): Set<string> {
  // Keep the append-only addressee order for stable hand-off labels. Moving
  // the current decider to the front would renumber people on every pass.
  return new Set([
    asker,
    ...ask.to.map((p) => (p.kind === "user" ? p.key : p.owner)),
    ask.decider ?? asker,
  ]);
}

type TargetRow = {
  comment_id: string;
  kind: string;
  key: string;
  name: string;
  state: string;
  owner: string | null;
  identity: string | null;
  lastFace: string | null;
};

type PickRow = {
  retracted: number;
  comment_id: string;
  option_id: string;
  by: string;
  at: string;
  verified: string | null;
  guest: number;
  decision: number;
  reason: string | null;
  own_words: string | null;
};
const pickOf = (r: PickRow): StoredPick => ({
  ...(r.retracted ? { retracted: true } : {}),
  ...(r.reason ? { reason: r.reason } : {}),
  optionId: r.option_id,
  ...(r.own_words !== null ? { ownWords: r.own_words } : {}),
  by: JSON.parse(r.by) as StoredActor,
  at: r.at,
  ...(r.verified === "passkey" ? { verified: "passkey" as const } : {}),
  ...(r.guest ? { guest: true } : {}),
  ...(r.decision ? { decision: true as const } : {}),
});

function pickRows(sql: SqlStorage, commentId: string): StoredPick[] {
  return sql
    .exec<PickRow>(
      "select comment_id, option_id, by, at, verified, guest, decision, reason, own_words, retracted from comment_ask_picks where comment_id = ? order by seq",
      commentId,
    )
    .toArray()
    .map(pickOf);
}

/** #2381: the latest pick of each person, oldest first by their last change. */
export const latestPicks = (h: readonly StoredPick[]): StoredPick[] => {
  const last = new Map<string, StoredPick>();
  for (const p of h) {
    last.delete(p.by.ref);
    if (!p.retracted) last.set(p.by.ref, p);
  }
  return [...last.values()];
};

/** Unsend leaves the decision in history. Only current picks can block withdrawal or replacement. */
export const hasDecisionPick = (history: readonly StoredPick[] = []) =>
  latestPicks(history).some((p) => p.decision);

/** An ask answered before #2381 has no pick rows: its answer is its one pick. */
const withLegacy = (
  ask: StoredAsk,
  rows: StoredPick[],
  author: string,
): StoredPick[] => {
  if (ask.shape === "signoff") return rows;
  const legacy: StoredPick | undefined = ask.answer
    ? { ...ask.answer, decision: true }
    : undefined;
  // Before deciders anyone asked could answer: only the decider's own answer
  // (the asker's own user's, unless another was named) is the decision now. A
  // stored answer by anyone else reads as their weigh-in, with or without pick rows.
  if (ask.answer && ask.answer.by.ref !== (ask.decider ?? author)) {
    delete ask.answer;
    if (legacy) delete legacy.decision;
  }
  return rows.length || !legacy ? rows : [legacy];
};

const askOf = (r: AskRow): StoredAsk => ({
  ...(r.irreversible ? { irreversible: true as const } : {}),
  ...(r.shape === "signoff" ? { shape: "signoff" } : {}),
  ...(r.shape === "signoff" && r.signoff_action
    ? { signoffAction: r.signoff_action }
    : {}),
  ...(r.connector_approval
    ? { connectorApproval: JSON.parse(r.connector_approval) as Approval }
    : {}),
  ...(r.memory_proposal
    ? { memoryProposal: JSON.parse(r.memory_proposal) as MemoryProposalMeta }
    : {}),
  question: r.question,
  options: JSON.parse(r.options) as AskOption[],
  ...(r.recommended
    ? {
        recommended: JSON.parse(r.recommended) as {
          optionId: string;
          why: string;
        },
      }
    : {}),
  to: JSON.parse(r.addressees) as StoredParty[],
  ...(r.notify ? { notify: JSON.parse(r.notify) as StoredAgent[] } : {}),
  ...(r.handoffs
    ? { handoffs: JSON.parse(r.handoffs) as StoredAsk["handoffs"] }
    : {}),
  ...(r.decider ? { decider: r.decider } : {}),
  ...(r.decider && r.chosen_reason ? { chosenReason: r.chosen_reason } : {}),
  ...(r.replaces ? { replaces: r.replaces } : {}),
  ...(r.withdrawn
    ? {
        withdrawn: JSON.parse(r.withdrawn) as NonNullable<
          StoredAsk["withdrawn"]
        >,
      }
    : {}),
  ...(r.answer
    ? { answer: JSON.parse(r.answer) as NonNullable<StoredAsk["answer"]> }
    : {}),
  closed: r.status === "resolved" || (r.shape === "signoff" && !!r.answer),
});

/** Sets ask and mentions on `comments` (of the threads `threadIds`) from their tables. */
function attachExtras(
  sql: SqlStorage,
  threadIds: string[],
  comments: StoredComment[],
): void {
  if (threadIds.length === 0 || comments.length === 0) return;
  const ids = JSON.stringify(threadIds);
  const byId = new Map(comments.map((c) => [c.id, c]));
  for (const r of sql.exec<AskRow>(
    `select a.comment_id, a.question, a.shape, a.options, a.recommended, a.addressees, a.answer, a.confirm, a.decider, a.chosen_reason, a.handoffs, a.replaces, a.withdrawn, a.signoff_action, a.memory_proposal, a.connector_approval, a.irreversible, a.notify, t.status
     from comment_asks a join comment_threads t on t.id = a.thread_id
     where a.thread_id in (select value from json_each(?))`,
    ids,
  )) {
    const c = byId.get(r.comment_id);
    if (c) c.ask = askOf(r);
  }
  const asked = comments.filter((c) => c.ask).map((c) => c.id);
  if (asked.length) {
    for (const r of sql.exec<{ comment_id: string; replaces: string }>(
      "select comment_id, replaces from comment_asks where replaces in (select value from json_each(?))",
      JSON.stringify(asked),
    )) {
      const old = comments.find((c) => c.id === r.replaces);
      if (old?.ask) old.ask.replacedBy = r.comment_id;
    }
    const hist = new Map<string, StoredPick[]>();
    for (const r of sql.exec<PickRow>(
      `select comment_id, option_id, by, at, verified, guest, decision, reason, own_words, retracted from comment_ask_picks
       where comment_id in (select value from json_each(?)) order by seq`,
      JSON.stringify(asked),
    )) {
      const l = hist.get(r.comment_id) ?? [];
      l.push(pickOf(r));
      hist.set(r.comment_id, l);
    }
    for (const c of comments)
      if (c.ask)
        c.ask.history = withLegacy(c.ask, hist.get(c.id) ?? [], c.author.ref);
  }
  const away = new Set<string>();
  const dropped = new Set<string>();
  for (const r of sql.exec<TargetRow>(
    `select g.comment_id, g.kind, g.key, g.name, g.state, g.owner, g.identity, g.last_face as lastFace
     from comment_targets g
     where g.kind in ('mention', 'asker', 'reply', 'held', 'person', 'askedby', 'away', 'dropped', 'asked', 'answer', 'page') and g.thread_id in (select value from json_each(?)) order by g.rowid`,
    ids,
  )) {
    const c = byId.get(r.comment_id);
    if (!c) continue;
    if (r.kind === "person") {
      if (r.name) {
        c.personLabels ??= {};
        c.personLabels[r.key] = r.name;
      }
      c.people = [...(c.people ?? []), r.key];
      continue;
    }
    if (r.kind === "askedby") {
      if (r.owner) c.askedBy = { commentId: r.key, userId: r.owner };
      continue;
    }
    if (r.kind === "answer") {
      c.answerNotice = {
        key: r.key,
        state: r.state,
        ...(r.state === "delivered" && r.name ? { at: r.name } : {}),
      };
      continue;
    }
    if (r.kind === "away") {
      away.add(`${r.comment_id}\n${r.key}`);
      continue;
    }
    if (r.kind === "dropped") {
      dropped.add(`${r.comment_id}\n${r.key}`);
      continue;
    }
    if (r.kind === "page") {
      c.pageAgentKey = r.key;
      continue;
    }
    if (r.kind === "held") {
      c.held = [
        ...(c.held ?? []),
        {
          key: r.key,
          owner: r.owner ?? "",
          state: r.state,
          way: r.name,
        },
      ];
      continue;
    }
    const t: StoredTarget = {
      key: r.key,
      name: r.name,
      state: r.state,
      ...(r.owner ? { owner: r.owner } : {}),
      // #2577: an asker row's identity is internal proof (askedByOf reads it from the table), never projected into the public mentions.
      ...(r.identity && r.kind !== "asker"
        ? { identity: JSON.parse(r.identity) as StoredIdentity }
        : {}),
      ...(r.lastFace ? { lastFace: JSON.parse(r.lastFace) as StoredFace } : {}),
    };
    if (r.kind === "reply") c.notified = [...(c.notified ?? []), t];
    else if (r.kind === "asked") c.asked = [...(c.asked ?? []), t];
    else c.mentions = [...(c.mentions ?? []), t];
  }
  // The away evidence counts for a target that is still queued, nothing else.
  // The dropped marker counts for a reply target that is still gone, nothing else (#5779).
  for (const c of comments) {
    for (const m of [...(c.mentions ?? []), ...(c.asked ?? [])])
      if (m.state === "queued" && away.has(`${c.id}\n${m.key}`)) m.away = true;
    for (const m of c.notified ?? [])
      if (m.state === "gone" && dropped.has(`${c.id}\n${m.key}`))
        m.dropped = true;
  }
  // #3999: attach reactions ordered by creation time.
  const allowedEmojis: ReadonlySet<string> = new Set(COMMENT_REACTION_EMOJIS);
  for (const r of sql.exec<{
    comment_id: string;
    actor_key: string;
    actor_name: string;
    emoji: string;
    created_at: string;
  }>(
    `select comment_id, actor_key, actor_name, emoji, created_at
     from comment_reactions
     where thread_id in (select value from json_each(?))
     order by created_at asc, actor_key asc`,
    ids,
  )) {
    const c = byId.get(r.comment_id);
    if (!c || !allowedEmojis.has(r.emoji)) continue;
    c.reactions = [
      ...(c.reactions ?? []),
      {
        actorKey: r.actor_key,
        actorName: r.actor_name,
        emoji: r.emoji as CommentReactionEmoji,
        createdAt: r.created_at,
      },
    ];
  }
}

/** `c` with its ask and mentions read back. */
export function withExtras(
  sql: SqlStorage,
  threadId: string,
  c: StoredComment,
): StoredComment {
  attachExtras(sql, [threadId], [c]);
  return c;
}

/** Who is behind an actor: null for a person, else the agent's identity (or its name and via when it has none). */
const agentKey = (a: StoredActor): string | null =>
  a.agent
    ? (a.agent.identity?.identityId ?? `${a.agent.name}|${a.agent.via}`)
    : null;

/** The same asker: the same person, and either both are people or both the same agent. */
const same = (a: StoredActor, b: StoredActor): boolean =>
  a.kind === "user" &&
  b.kind === "user" &&
  a.ref === b.ref &&
  agentKey(a) === agentKey(b);

/**
 * #4333: a memory_always_on confirmation card (`ask.memoryProposal`) is the
 * server's, bound to a pending D1 proposal row. Nobody withdraws, replaces or
 * edits it; only the owner answers it, and only the server's own rollback
 * withdraws it.
 */
export const MEMORY_CARD_LOCKED =
  "This is a memory confirmation card, so it can't be withdrawn, replaced or edited. Only its owner answers it, in the browser.";

export const CONNECTOR_CARD_LOCKED =
  "Connector approval cards cannot be edited, replaced or withdrawn.";

/**
 * #2323: `replaces` must name an ask of this artifact, posted by the same
 * asker (the same person, and the same agent when an agent posted it), not the
 * new comment itself and not already replaced by another ask. Thrown inside the
 * caller's transaction, so a refusal writes nothing.
 */
// comment_asks.replaces has no index on purpose: `taken` below and the replacedBy
// read in attachExtras each scan the table, which holds one row per ask of one
// page. Index it if a page ever holds enough asks for that to show.
function checkReplaces(
  sql: SqlStorage,
  commentId: string,
  old: string,
  reaskSplit = false,
  replacesByRole = false,
): void {
  const refuse = (code: string, why: string): never => {
    throw new Error(`oa:${code}:${why}`);
  };
  if (old === commentId) refuse("bad_request", "An ask cannot replace itself");
  const row = sql
    .exec<{
      author: string;
      answer: string | null;
      withdrawn: string | null;
      memory_proposal: string | null;
      connector_approval: string | null;
    }>(
      "select c.author as author, a.answer as answer, a.withdrawn as withdrawn, a.memory_proposal as memory_proposal, a.connector_approval as connector_approval from comment_asks a join comments c on c.id = a.comment_id where a.comment_id = ?",
      old,
    )
    .toArray()[0];
  if (!row) refuse("bad_request", "`replaces` must be an ask on this artifact");
  if (row?.connector_approval) refuse("forbidden", CONNECTOR_CARD_LOCKED);
  if (row?.memory_proposal) refuse("forbidden", MEMORY_CARD_LOCKED);
  const me = sql
    .exec<{ author: string }>(
      "select author from comments where id = ?",
      commentId,
    )
    .toArray()[0];
  const original = JSON.parse(
    (row as { author: string }).author,
  ) as StoredActor;
  const next = me && (JSON.parse(me.author) as StoredActor);
  const askerReasking =
    reaskSplit &&
    next?.kind === "user" &&
    next.typed &&
    !next.agent &&
    original.kind === "user" &&
    original.ref === next.ref;
  const roleSuccessor =
    replacesByRole &&
    next?.kind === "user" &&
    original.kind === "user" &&
    original.ref === next.ref &&
    !!original.agent &&
    !!next.agent;
  if (!next || (!same(original, next) && !askerReasking && !roleSuccessor))
    refuse("bad_request", "`replaces` must be an ask you posted yourself");
  const taken = sql
    .exec<{ n: number }>(
      "select count(*) as n from comment_asks where replaces = ?",
      old,
    )
    .one().n;
  if (taken > 0) refuse("already_replaced", "That ask is already replaced");
  // #2511: an answered card's pick is the record; a withdrawn one is already gone.
  if (
    (row as { answer: string | null }).answer ||
    hasDecisionPick(pickRows(sql, old))
  )
    refuse(
      "already_answered",
      "That ask is answered: post a new ask instead of replacing it",
    );
  if ((row as { withdrawn: string | null }).withdrawn)
    refuse("withdrawn", "That ask was withdrawn");
}

/**
 * #2511: withdraws the ask on `commentId` (its asker's check is the service's).
 * Refused 409 `already_answered` while it has a decision. Idempotent: a repeat
 * returns the same state, and a repeat that names the card that replaces it
 * fills that in (the retry of a cross-page replace); a different one is
 * `already_replaced`. Returns whether anything changed. A memory confirmation
 * card is refused 403 (#4333) unless `memoryProposalRollback`: the server
 * withdrawing the card it just failed to post.
 */
export function withdrawAsk(
  sql: SqlStorage,
  threadId: string,
  commentId: string,
  by: StoredActor,
  now: string,
  replacedBy?: { artifactId: string; threadId: string; commentId: string },
  memoryProposalRollback = false,
): boolean {
  const r = askRow(sql, threadId, commentId);
  if (!r) throw new Error("oa:not_found:Not found");
  if (r.ask.connectorApproval)
    throw new Error(`oa:forbidden:${CONNECTOR_CARD_LOCKED}`);
  if (r.ask.memoryProposal && !memoryProposalRollback)
    throw new Error(`oa:forbidden:${MEMORY_CARD_LOCKED}`);
  const w = r.ask.withdrawn;
  if (w) {
    const have = w.replacedBy;
    if (!replacedBy) return false;
    if (
      have &&
      (have.artifactId !== replacedBy.artifactId ||
        have.threadId !== replacedBy.threadId ||
        have.commentId !== replacedBy.commentId)
    )
      throw new Error("oa:already_replaced:That ask is already replaced");
    if (have) return false;
    sql.exec(
      "update comment_asks set withdrawn = ? where comment_id = ?",
      JSON.stringify({ ...w, replacedBy }),
      commentId,
    );
    return true;
  }
  if (r.ask.answer || hasDecisionPick(r.ask.history))
    throw new Error(
      "oa:already_answered:That ask is answered: post a new ask instead of withdrawing it",
    );
  if (r.ask.replacedBy)
    throw new Error("oa:already_replaced:That ask is already replaced");
  sql.exec(
    "update comment_asks set withdrawn = ? where comment_id = ?",
    JSON.stringify({ at: now, by, ...(replacedBy ? { replacedBy } : {}) }),
    commentId,
  );
  return true;
}

/** Stores the ask and mentions of a new comment, in the caller's transaction. */
export function insertExtras(
  sql: SqlStorage,
  threadId: string,
  commentId: string,
  x: NewExtras,
): void {
  if (x.ask?.replaces) {
    if (x.reaskSplit) {
      // The final signer's Ready and the asker's replacement must serialize.
      const prior = askRow(sql, threadId, x.ask.replaces);
      if (
        prior?.ask.shape !== "signoff" ||
        prior.ask.closed ||
        prior.ask.withdrawn ||
        prior.ask.replacedBy ||
        signoffState(prior.ask) !== "split"
      )
        throw new Error("oa:conflict:Only an open split can be re-asked");
    }
    checkReplaces(
      sql,
      commentId,
      x.ask.replaces,
      x.reaskSplit,
      x.replacesByRole,
    );
  }
  if (x.ask)
    sql.exec(
      `insert into comment_asks (comment_id, thread_id, question, options, recommended, addressees, confirm, decider, chosen_reason, replaces, shape, signoff_action, memory_proposal, connector_approval, irreversible, notify)
       values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      commentId,
      threadId,
      x.ask.question,
      JSON.stringify(x.ask.options),
      x.ask.recommended ? JSON.stringify(x.ask.recommended) : null,
      JSON.stringify(x.ask.to),
      x.ask.confirm === "passkey" ? "passkey" : null,
      x.ask.decider ?? null,
      x.ask.decider ? (x.ask.chosenReason ?? null) : null,
      x.ask.replaces ?? null,
      x.ask.shape ?? null,
      x.ask.shape === "signoff" ? (x.ask.signoffAction ?? null) : null,
      x.ask.memoryProposal ? JSON.stringify(x.ask.memoryProposal) : null,
      x.ask.connectorApproval ? JSON.stringify(x.ask.connectorApproval) : null,
      x.ask.irreversible ? 1 : null,
      x.ask.notify ? JSON.stringify(x.ask.notify) : null,
    );
  const put = (kind: "mention" | "asker" | "asked", p: StoredAgent) =>
    sql.exec(
      `insert or ignore into comment_targets (comment_id, thread_id, kind, key, name, state, owner, identity, last_face)
       values (?, ?, ?, ?, ?, 'queued', ?, ?, ?)`,
      commentId,
      threadId,
      kind,
      p.key,
      p.name,
      p.owner,
      p.identity ? JSON.stringify(p.identity) : null,
      p.lastFace ? JSON.stringify(p.lastFace) : null,
    );
  for (const m of x.mentions ?? []) put("mention", m);
  for (const m of x.asker ?? []) put("asker", m);
  for (const m of x.asked ?? []) put("asked", m);
  for (const id of x.people ?? [])
    sql.exec(
      `insert or ignore into comment_targets (comment_id, thread_id, kind, key, name, state, owner, identity)
       values (?, ?, 'person', ?, ?, ?, null, null)`,
      commentId,
      threadId,
      id,
      x.personLabels?.[id] ?? "",
      x.unsharedPeople?.includes(id) ? "deferred" : "readable",
    );
  for (const h of x.held ?? [])
    addHeld(sql, threadId, commentId, h.agent, h.way);
  if (x.askedBy)
    sql.exec(
      `insert or ignore into comment_targets (comment_id, thread_id, kind, key, name, state, owner, identity)
       values (?, ?, 'askedby', ?, '', 'noted', ?, null)`,
      commentId,
      threadId,
      x.askedBy.commentId,
      x.askedBy.userId,
    );
  if (x.pageAgentKey)
    sql.exec(
      `insert or ignore into comment_targets (comment_id, thread_id, kind, key, name, state, owner, identity)
       values (?, ?, 'page', ?, '', 'noted', null, null)`,
      commentId,
      threadId,
      x.pageAgentKey,
    );
}

const ROLE_KEY_RE = /^role:[1-9A-HJ-NP-Za-km-z]{16}:[0-9a-f]{32}$/;

/**
 * #2577: who asked the request an agent's reply answers, or undefined. Run in
 * the reply's own transaction, so an edit or re-hold cannot slip in between.
 * `actor` and `key` are the reply's verified agent and its roster key. The
 * asking comment (same thread) must be a person's typed one, and this exact
 * agent (owner and identity id, never a name) must have it as an acknowledged
 * notice, or as a hold every row of which was allowed. Rows without an
 * identity id (older ones) prove nothing.
 */
export function askedByOf(
  sql: SqlStorage,
  threadId: string,
  requestId: string,
  actor: StoredActor,
  key: string,
  sessionKey?: string,
): { commentId: string; userId: string } | undefined {
  const id = actor.agent?.identity?.identityId;
  if (!id) return undefined;
  const src = sql
    .exec<{ author: string }>(
      "select author from comments where id = ? and thread_id = ?",
      requestId,
      threadId,
    )
    .toArray()[0];
  const by = src && (JSON.parse(src.author) as StoredActor);
  if (!by || by.kind !== "user" || by.typed !== true || by.agent)
    return undefined;
  const check = (targetKey: string, allowRole: boolean): boolean => {
    const rows = sql
      .exec<{
        kind: string;
        state: string;
        owner: string | null;
        identity: string | null;
      }>(
        "select kind, state, owner, identity from comment_targets where comment_id = ? and key = ? and kind in ('mention', 'asker', 'reply', 'held', 'asked')",
        requestId,
        targetKey,
      )
      .toArray();
    const roleKey = allowRole && ROLE_KEY_RE.test(targetKey);
    const mine = (r: (typeof rows)[number]) =>
      r.owner === actor.ref &&
      (roleKey ||
        (JSON.parse(r.identity ?? "{}") as { identityId?: string })
          .identityId === id);
    const holds = rows.filter((r) => r.kind === "held");
    const released =
      holds.length > 0 && holds.every((h) => h.state === "allowed" && mine(h));
    const delivered =
      holds.length === 0 &&
      rows.some(
        (r) => mine(r) && (r.state === "delivered" || r.state === "seen"),
      );
    return released || delivered;
  };
  return check(key, true) ||
    (sessionKey !== undefined && sessionKey !== key && check(sessionKey, false))
    ? { commentId: requestId, userId: by.ref }
    : undefined;
}

/** #2577: holds the delivery to an agent of another person (kind "held": `name` carries the way in; the identity column its address and, when known, `identityId`). */
export function addHeld(
  sql: SqlStorage,
  threadId: string,
  commentId: string,
  p: HeldAgent,
  way: string,
): void {
  sql.exec(
    `insert or ignore into comment_targets (comment_id, thread_id, kind, key, name, state, owner, identity)
     values (?, ?, 'held', ?, ?, 'held', ?, ?)`,
    commentId,
    threadId,
    p.key,
    way,
    p.owner,
    JSON.stringify({
      namespace: p.namespace,
      name: p.name,
      ...(p.identityId ? { identityId: p.identityId } : {}),
    }),
  );
}

/** #2733: lets go of the holds a reply took up front for agents it may deliver to (only holds still in state "held"). */
export function releaseHeldTargets(
  sql: SqlStorage,
  commentId: string,
  keys: string[],
): void {
  for (const key of keys)
    sql.exec(
      "delete from comment_targets where comment_id = ? and kind = 'held' and key = ? and state = 'held'",
      commentId,
      key,
    );
}

/**
 * #2577: everything the placeholder hides, as one string: the comment's words,
 * an ask's question, options and recommendation, the thread's quote and the
 * mention names. The service hashes it; an allow carries that hash, and the
 * release below compares the string itself inside the transaction, so an edit
 * between the notice and the allow is never delivered.
 */
export function heldContent(
  sql: SqlStorage,
  threadId: string,
  commentId: string,
): { canon: string; editedAt: string | null } | null {
  const c = sql
    .exec<{ body: string; anchor: string; editedAt: string | null }>(
      `select c.body, t.anchor, c.edited_at as editedAt from comments c join comment_threads t on t.id = c.thread_id
       where c.id = ? and c.thread_id = ?`,
      commentId,
      threadId,
    )
    .toArray()[0];
  if (!c) return null;
  const ask = sql
    .exec<{ question: string; options: string; recommended: string | null }>(
      "select question, options, recommended from comment_asks where comment_id = ?",
      commentId,
    )
    .toArray()[0];
  const names = sql
    .exec<{ name: string }>(
      "select name from comment_targets where comment_id = ? and kind = 'mention' order by key",
      commentId,
    )
    .toArray()
    .map((n) => n.name);
  return {
    canon: JSON.stringify([c.body, c.anchor, ask ?? null, names]),
    editedAt: c.editedAt,
  };
}

/** #2851: where a held-target scan left off. */
export type HeldScanCursor = { at: string; commentId: string; key: string };

/**
 * #2851: the targets still held in this page's comments, oldest comment first,
 * with who wrote the comment and when. For the sweep that finds a held target
 * whose D1 request row never got written. Ids, keys and times only.
 */
export function heldScan(
  sql: SqlStorage,
  limit: number,
  /** The last target of the previous page: the next page starts after it (oldest comment first, then comment id, then key: a stable order). */
  after?: HeldScanCursor | null,
): {
  commentId: string;
  threadId: string;
  key: string;
  way: string;
  owner: string;
  namespace: string;
  name: string;
  at: string;
  author: string;
}[] {
  return sql
    .exec<{
      comment_id: string;
      thread_id: string;
      key: string;
      way: string;
      owner: string | null;
      identity: string | null;
      at: string;
      author: string;
    }>(
      `select t.comment_id, t.thread_id, t.key, t.name as way, t.owner, t.identity, c.created_at as at, c.author
         from comment_targets t join comments c on c.id = t.comment_id
        where t.kind = 'held' and t.state = 'held' and t.owner is not null
          ${after ? "and (c.created_at, t.comment_id, t.key) > (?, ?, ?)" : ""}
        order by c.created_at, t.comment_id, t.key limit ?`,
      ...(after ? [after.at, after.commentId, after.key] : []),
      limit,
    )
    .toArray()
    .map((r) => {
      const a = JSON.parse(r.identity ?? "{}") as {
        namespace?: string;
        name?: string;
      };
      return {
        commentId: r.comment_id,
        threadId: r.thread_id,
        key: r.key,
        way: r.way,
        owner: r.owner as string,
        namespace: a.namespace ?? "",
        name: a.name ?? "",
        at: r.at,
        author: r.author,
      };
    });
}

/** The held targets of a comment, optionally for one owner. */
export function heldOf(
  sql: SqlStorage,
  commentId: string,
  owner?: string,
): {
  key: string;
  owner: string;
  state: string;
  way: string;
  namespace: string;
  name: string;
}[] {
  return sql
    .exec<{
      key: string;
      owner: string;
      state: string;
      name: string;
      identity: string | null;
    }>(
      `select key, owner, state, name, identity from comment_targets where comment_id = ? and kind = 'held'${owner ? " and owner = ?" : ""}`,
      ...(owner ? [commentId, owner] : [commentId]),
    )
    .toArray()
    .map((r) => {
      const a = JSON.parse(r.identity ?? "{}") as {
        namespace?: string;
        name?: string;
      };
      return {
        key: r.key,
        owner: r.owner,
        state: r.state,
        way: r.name,
        namespace: a.namespace ?? "",
        name: a.name ?? "",
      };
    });
}

/**
 * Moves the held targets of `owner` on a comment to "releasing", only if the
 * words are still exactly `expect`. False: they changed (stay held).
 */
export function releaseHeld(
  sql: SqlStorage,
  threadId: string,
  commentId: string,
  owner: string,
  expect: string,
): boolean {
  if (heldContent(sql, threadId, commentId)?.canon !== expect) return false;
  sql.exec(
    "update comment_targets set state = 'releasing' where comment_id = ? and kind = 'held' and owner = ? and state = 'held'",
    commentId,
    owner,
  );
  return true;
}

/** The notices went out: these keys are allowed. The row stays, so an edit of the words can send it back to held. */
export function finishHeld(
  sql: SqlStorage,
  commentId: string,
  keys: string[],
): void {
  for (const k of keys)
    sql.exec(
      "update comment_targets set state = 'allowed' where comment_id = ? and kind = 'held' and key = ?",
      commentId,
      k,
    );
}

/**
 * The bound on notices to an ask's author's agents (#1614), kept per thread
 * in its own row: deleting a reply never gives it back. `due`: none within
 * `sinceIso` and fewer than `max` in all. `spendAsker` records one notice at
 * `at` (the reply's time), keeping the earlier time so a refund can restore it.
 */
export function askerNoticeDue(
  sql: SqlStorage,
  threadId: string,
  sinceIso: string,
  max: number,
): boolean {
  const r = sql
    .exec<{ last_at: string; n: number }>(
      "select last_at, n from comment_asker_notices where thread_id = ?",
      threadId,
    )
    .toArray()[0];
  return !r || (r.last_at < sinceIso && r.n < max);
}

export function spendAsker(
  sql: SqlStorage,
  threadId: string,
  at: string,
): void {
  sql.exec(
    `insert into comment_asker_notices (thread_id, last_at, prev_at, n) values (?, ?, null, 1)
     on conflict (thread_id) do update set prev_at = last_at, last_at = excluded.last_at, n = n + 1`,
    threadId,
    at,
  );
}

/** Gives back the notice spent at `at` (only while it is still the last one). */
export function refundAsker(
  sql: SqlStorage,
  threadId: string,
  at: string,
): void {
  sql.exec(
    `update comment_asker_notices set last_at = coalesce(prev_at, '0'), prev_at = null, n = n - 1
     where thread_id = ? and last_at = ? and n > 0`,
    threadId,
    at,
  );
}

/**
 * Comment emails (#1467): at most one per (thread, person) per window. Claims
 * the slot for each of `userIds` that has none since `sinceIso` and returns
 * those; `at` is the time recorded. `refundEmail` gives one back when the
 * send failed (only while `at` is still the last).
 */
export function claimEmail(
  sql: SqlStorage,
  threadId: string,
  userIds: string[],
  sinceIso: string,
  at: string,
): string[] {
  const won: string[] = [];
  for (const u of userIds) {
    const r = sql
      .exec<{ user_id: string }>(
        `insert into comment_email_notices (thread_id, user_id, last_at, prev_at) values (?1, ?2, ?3, null)
         on conflict (thread_id, user_id) do update set prev_at = last_at, last_at = excluded.last_at
         where comment_email_notices.last_at <= ?4
         returning user_id`,
        threadId,
        u,
        at,
        sinceIso,
      )
      .toArray();
    if (r.length) won.push(u);
  }
  return won;
}

export function refundEmail(
  sql: SqlStorage,
  threadId: string,
  userId: string,
  at: string,
): void {
  sql.exec(
    `update comment_email_notices set last_at = coalesce(prev_at, ''), prev_at = null
     where thread_id = ? and user_id = ? and last_at = ?`,
    threadId,
    userId,
    at,
  );
}

function isHostedAiRow(r: { key: string; identity: string | null }): boolean {
  if (isHostedAiParticipantKey(r.key)) return true;
  if (!r.identity) return false;
  try {
    return isHostedAiIdentity(JSON.parse(r.identity) as StoredIdentity);
  } catch {
    return false;
  }
}

/**
 * Records the agents that joined a thread (#1900); one already there stays as
 * it was. #2035: one a person removed stays removed, unless this comment
 * @-mentions or asks it (`readd`). #5586: hosted @Assistant participation is
 * stored per `(thread_id, owner)` under `hosted:assistant:<userId>`.
 */
export function addParticipants(
  sql: SqlStorage,
  threadId: string,
  ps: StoredParticipant[],
): void {
  for (const p of ps) {
    const isHosted =
      isHostedAiParticipantKey(p.key) || isHostedAiIdentity(p.identity);
    const key = isHosted ? hostedAiParticipantKey(p.owner) : p.key;
    // Never resurrect a removed @Assistant for this owner on a non-readd write
    // (e.g. an in-flight error reply) (#5415, #5586).
    let initialRemoved = 0;
    if (!p.readd && isHosted) {
      const existingHosted = sql
        .exec<{ key: string; removed: number; identity: string | null }>(
          "select key, removed, identity from comment_participants where thread_id = ? and owner = ?",
          threadId,
          p.owner,
        )
        .toArray()
        .filter((r) => isHostedAiRow(r));
      const authoritative =
        existingHosted.find((r) => r.key === key) ??
        existingHosted.find((r) => isHostedAiAgentKey(r.key));
      if (authoritative) {
        if (authoritative.removed === 1) initialRemoved = 1;
      } else if (
        existingHosted.length > 0 &&
        existingHosted.every((r) => r.removed === 1)
      ) {
        initialRemoved = 1;
      }
    }
    sql.exec(
      `insert into comment_participants (thread_id, key, name, owner, namespace, page, removed, identity, joined_at)
       values (?, ?, ?, ?, ?, ?, ?, ?, ?)
       on conflict (thread_id, key) do update set page = 0 where excluded.page = 0`,
      threadId,
      key,
      p.name,
      p.owner,
      p.namespace,
      p.page ? 1 : 0,
      initialRemoved,
      p.identity ? JSON.stringify(p.identity) : null,
      new Date().toISOString(),
    );
    // A later comment may know the identity an earlier one did not.
    if (p.identity)
      sql.exec(
        "update comment_participants set identity = ? where thread_id = ? and key = ? and identity is null",
        JSON.stringify(p.identity),
        threadId,
        key,
      );
    // #5687: the latest holder's face replaces the earlier one.
    if (p.lastFace !== undefined)
      sql.exec(
        "update comment_participants set last_face = ? where thread_id = ? and key = ?",
        p.lastFace ? JSON.stringify(p.lastFace) : null,
        threadId,
        key,
      );
    if (p.readd) {
      if (isHosted) {
        const ownerHostedKeys = hostedAiKeysOf(sql, threadId, p.owner);
        if (ownerHostedKeys.length > 0) {
          sql.exec(
            "update comment_participants set removed = 0 where thread_id = ? and owner = ? and key in (select value from json_each(?))",
            threadId,
            p.owner,
            JSON.stringify(ownerHostedKeys),
          );
        }
      } else {
        sql.exec(
          "update comment_participants set removed = 0 where thread_id = ? and key = ?",
          threadId,
          key,
        );
      }
    }
  }
}

/** A thread's participant as stored, with whether a person removed it. */
export type ParticipantRow = StoredParticipant & { removed: boolean };

type ParticipantSql = {
  key: string;
  name: string;
  owner: string;
  namespace: string;
  page: number;
  removed: number;
  identity: string | null;
  lastFace: string | null;
  joinedAt?: string | null;
};

const participantOfRow = (r: ParticipantSql): ParticipantRow => ({
  kind: "agent",
  key: r.key,
  name: r.name,
  owner: r.owner,
  namespace: r.namespace,
  ...(r.page === 1 ? { page: true as const } : {}),
  ...(r.identity ? { identity: JSON.parse(r.identity) as StoredIdentity } : {}),
  ...(r.lastFace ? { lastFace: JSON.parse(r.lastFace) as StoredFace } : {}),
  ...(r.joinedAt ? { joinedAt: r.joinedAt } : {}),
  removed: r.removed === 1,
});

/** The participants of `threadIds`, by thread (#2035). */
export function participantsOf(
  sql: SqlStorage,
  threadIds: string[],
  openOnly = false,
): Map<string, ParticipantRow[]> {
  const out = new Map<string, ParticipantRow[]>();
  if (threadIds.length === 0) return out;
  for (const r of sql.exec<ParticipantSql & { thread_id: string }>(
    `select p.thread_id, p.key, p.name, p.owner, p.namespace, p.page, p.removed, p.identity, p.last_face as lastFace,
       coalesce(p.joined_at, (select min(c.created_at) from comments c where c.thread_id = p.thread_id)) as joinedAt
     from comment_participants p
     ${openOnly ? "join comment_threads t on t.id = p.thread_id and t.status = 'open'" : ""}
     where p.thread_id in (select value from json_each(?)) order by p.key`,
    JSON.stringify(threadIds),
  )) {
    const list = out.get(r.thread_id) ?? [];
    list.push(participantOfRow(r));
    out.set(r.thread_id, list);
  }
  return out;
}

function hostedAiKeysOf(
  sql: SqlStorage,
  threadId: string,
  owner?: string,
): string[] {
  const rows =
    owner !== undefined
      ? sql
          .exec<{ key: string; identity: string | null }>(
            "select key, identity from comment_participants where thread_id = ? and owner = ?",
            threadId,
            owner,
          )
          .toArray()
      : sql
          .exec<{ key: string; identity: string | null }>(
            "select key, identity from comment_participants where thread_id = ?",
            threadId,
          )
          .toArray();
  return rows.filter((r) => isHostedAiRow(r)).map((r) => r.key);
}

/** Removes (or puts back) one participant (#2035, #5586). False when the thread has no such agent. */
export function setParticipantRemoved(
  sql: SqlStorage,
  threadId: string,
  key: string,
  removed: boolean,
  owner?: string,
): boolean {
  // Removing or restoring @Assistant updates every hosted-AI row for that owner atomically (#5415, #5586).
  if (isHostedAiParticipantKey(key)) {
    const isScoped = key.startsWith(HOSTED_AI_PARTICIPANT_KEY_PREFIX);
    const keyOwner = isScoped
      ? key.slice(HOSTED_AI_PARTICIPANT_KEY_PREFIX.length)
      : undefined;
    if (
      isScoped &&
      (!keyOwner || (owner !== undefined && owner !== keyOwner))
    ) {
      return false;
    }
    const targetOwner = owner ?? keyOwner;
    const hostedKeys = hostedAiKeysOf(sql, threadId, targetOwner);
    if (hostedKeys.length === 0) return false;
    if (targetOwner !== undefined) {
      sql.exec(
        "update comment_participants set removed = ? where thread_id = ? and owner = ? and key in (select value from json_each(?))",
        removed ? 1 : 0,
        threadId,
        targetOwner,
        JSON.stringify(hostedKeys),
      );
    } else {
      sql.exec(
        "update comment_participants set removed = ? where thread_id = ? and key in (select value from json_each(?))",
        removed ? 1 : 0,
        threadId,
        JSON.stringify(hostedKeys),
      );
    }
    return true;
  }
  const row = sql
    .exec<{ key: string; owner: string; identity: string | null }>(
      "select key, owner, identity from comment_participants where thread_id = ? and key = ?",
      threadId,
      key,
    )
    .toArray()[0];
  if (!row) return false;
  if (isHostedAiRow(row)) {
    if (owner !== undefined && row.owner !== owner) return false;
    const targetOwner = owner ?? row.owner;
    const hostedKeys = hostedAiKeysOf(sql, threadId, targetOwner);
    sql.exec(
      "update comment_participants set removed = ? where thread_id = ? and owner = ? and key in (select value from json_each(?))",
      removed ? 1 : 0,
      threadId,
      targetOwner,
      JSON.stringify(hostedKeys),
    );
    return true;
  }
  sql.exec(
    "update comment_participants set removed = ? where thread_id = ? and key = ?",
    removed ? 1 : 0,
    threadId,
    key,
  );
  return true;
}

/** Records who a person's reply also told, with how it went (#2035). */
export function recordReplyTargets(
  sql: SqlStorage,
  threadId: string,
  commentId: string,
  ts: { p: StoredParticipant; state: string }[],
): void {
  for (const { p, state } of ts)
    sql.exec(
      `insert or ignore into comment_targets (comment_id, thread_id, kind, key, name, state, owner, identity, last_face)
       values (?, ?, 'reply', ?, ?, ?, ?, ?, ?)`,
      commentId,
      threadId,
      p.key,
      p.name,
      state,
      p.owner,
      p.identity ? JSON.stringify(p.identity) : null,
      p.lastFace ? JSON.stringify(p.lastFace) : null,
    );
}

/**
 * The participants a person's reply tells (#1900), minus `exclude` (agents the
 * same comment already reached), and records one notice for each at `at`. The
 * thread stops at `max` notices in all; replies that arrive while an agent's
 * notice is unread are not dropped: the hub replaces the waiting notice. The bound lives in its own rows: deleting a reply never
 * gives it back. A resolved thread tells nobody. Returns the agents told.
 */
export function takeThreadReply(
  sql: SqlStorage,
  threadId: string,
  exclude: Set<string>,
  at: string,
  max: number,
  /** The comment @-mentions someone: agents that joined only as the page's publisher are skipped (#1968). */
  skipPage = false,
  /**
   * #2733: fail closed. Every participant that belongs to another person than
   * `author` is held for this comment in the same step that takes them, so the
   * words are masked for them from the moment the reply is told about; the
   * service then lets go (releaseHeldTargets) of the ones it may deliver to.
   */
  hold?: { commentId: string; author: string },
): StoredParticipant[] {
  if (threadStatus(sql, threadId) !== "open") return [];
  const total =
    sql
      .exec<{ n: number | null }>(
        "select sum(n) as n from comment_reply_notices where thread_id = ?",
        threadId,
      )
      .toArray()[0]?.n ?? 0;
  let room = max - total;
  const out: StoredParticipant[] = [];
  const rows = sql
    .exec<ParticipantSql>(
      `select key, name, owner, namespace, page, removed, identity, last_face as lastFace,
         coalesce(joined_at, (select min(c.created_at) from comments c where c.thread_id = p.thread_id)) as joinedAt
       from comment_participants p
       where thread_id = ? and removed = 0 order by key`,
      threadId,
    )
    .toArray();
  for (const r of rows) {
    if (room <= 0) break;
    if (exclude.has(r.key) || (skipPage && r.page === 1)) continue;
    const identity = r.identity
      ? (JSON.parse(r.identity) as StoredIdentity)
      : undefined;
    // Assistant runs directly on the hosted runtime. Its replies spend no reply quota and need no hold.
    if (isHostedAiParticipantKey(r.key) || isHostedAiIdentity(identity))
      continue;
    sql.exec(
      `insert into comment_reply_notices (thread_id, key, last_at, prev_at, n) values (?, ?, ?, null, 1)
       on conflict (thread_id, key) do update set prev_at = last_at, last_at = excluded.last_at, n = n + 1`,
      threadId,
      r.key,
      at,
    );
    room--;
    if (hold && r.owner !== hold.author)
      addHeld(
        sql,
        threadId,
        hold.commentId,
        {
          key: r.key,
          name: r.name,
          owner: r.owner,
          namespace: r.namespace,
          ...(identity ? { identityId: identity.identityId } : {}),
        },
        "reply",
      );
    out.push({
      kind: "agent",
      key: r.key,
      name: r.name,
      owner: r.owner,
      namespace: r.namespace,
      ...(identity ? { identity } : {}),
      ...(r.lastFace ? { lastFace: JSON.parse(r.lastFace) as StoredFace } : {}),
      ...(r.joinedAt ? { joinedAt: r.joinedAt } : {}),
    });
  }
  return out;
}

/** Gives back the notices spent at `at` for `keys` (only while still the last). */
export function refundThreadReply(
  sql: SqlStorage,
  threadId: string,
  keys: string[],
  at: string,
): void {
  for (const key of keys)
    sql.exec(
      `update comment_reply_notices set last_at = coalesce(prev_at, '0'), prev_at = null, n = n - 1
       where thread_id = ? and key = ? and last_at = ? and n > 0`,
      threadId,
      key,
      at,
    );
}

/**
 * #2197: gives back one notice for `key` when its target settled gone. The
 * state move already makes this once-only, so `n` is refunded whatever order
 * the targets settle in; the pacing timestamps roll back only while `at` is
 * still the last (SET expressions read the old row).
 */
export function refundThreadReplyCount(
  sql: SqlStorage,
  threadId: string,
  key: string,
  at: string,
): void {
  sql.exec(
    `update comment_reply_notices set n = n - 1,
       last_at = case when last_at = ? then coalesce(prev_at, '0') else last_at end,
       prev_at = case when last_at = ? then null else prev_at end
     where thread_id = ? and key = ? and n > 0`,
    at,
    at,
    threadId,
    key,
  );
}

/**
 * #3797: the decision notice to the asking agent, one row per ask comment.
 * `key` names the decision (its time), so a late ack of an older decision's
 * notice finds no row. Older rows go (a late older run is ignored): the fact belongs to the current decision.
 */
export function recordAnswerNotice(
  sql: SqlStorage,
  commentId: string,
  threadId: string,
  key: string,
): boolean {
  // A retraction can win the race with a background answer notice. Never
  // enqueue the old answer after the agent was told to stop.
  if (
    !sql
      .exec(
        "select 1 from comment_asks where comment_id = ? and thread_id = ? and answer is not null",
        commentId,
        threadId,
      )
      .toArray().length
  )
    return false;
  // Keys are ISO times: an older decision's late run never deletes or
  // replaces a newer decision's row.
  sql.exec(
    "delete from comment_targets where comment_id = ? and kind = 'answer' and key < ?",
    commentId,
    key,
  );
  const newer = sql
    .exec(
      "select 1 from comment_targets where comment_id = ? and kind = 'answer' and key > ? limit 1",
      commentId,
      key,
    )
    .toArray();
  if (newer.length > 0) return false;
  // The notice may have been acked before this runs: never undo a settled row.
  sql.exec(
    `insert into comment_targets (comment_id, thread_id, kind, key, name, state, owner, identity)
     values (?, ?, 'answer', ?, ?, ?, null, null)
     on conflict (comment_id, kind, key) do update set state = excluded.state, name = excluded.name
     where comment_targets.state = 'queued'`,
    commentId,
    threadId,
    key,
    "",
    "queued",
  );
  return true;
}

/** Sets one mention's state. */
export function setTargetState(
  sql: SqlStorage,
  commentId: string,
  kind: "mention" | "asker" | "reply" | "asked",
  key: string,
  state: string,
  /** #2577: the bus had recorded the agent as away and accepted the notice to wait. Kept only for a mention or ask target that is (still) queued. */
  away = false,
  /** #5779: the reply notice dropped immediately rather than expiring while queued. Kept only for a reply target that is (still) gone. */
  dropped = false,
): void {
  if (away && state === "queued" && (kind === "mention" || kind === "asked"))
    sql.exec(
      `insert or ignore into comment_targets (comment_id, thread_id, kind, key, name, state, owner, identity)
       select comment_id, thread_id, 'away', key, '', 'noted', null, null from comment_targets
        where comment_id = ? and kind = ? and key = ? and state = 'queued'`,
      commentId,
      kind,
      key,
    );
  if (dropped && state === "gone" && kind === "reply")
    sql.exec(
      `insert or ignore into comment_targets (comment_id, thread_id, kind, key, name, state, owner, identity)
       select comment_id, thread_id, 'dropped', key, '', 'noted', null, null from comment_targets
        where comment_id = ? and kind = ? and key = ? and state in ('queued', 'gone')`,
      commentId,
      kind,
      key,
    );
  else if (kind === "reply" && (state === "delivered" || state === "seen"))
    sql.exec(
      "delete from comment_targets where comment_id = ? and kind = 'dropped' and key = ?",
      commentId,
      key,
    );
  // A late write never undoes a daemon's ack that landed first (#1752):
  // "queued" only replaces queued, "gone" never replaces delivered or seen,
  // and nothing replaces seen.
  sql.exec(
    `update comment_targets set state = ? where comment_id = ? and kind = ? and key = ?
     and case ? when 'queued' then state = 'queued'
                when 'gone' then state in ('queued', 'gone')
                else state != 'seen' end`,
    state,
    commentId,
    kind,
    key,
    state,
  );
}

/**
 * #1752/#2062: a daemon's ack ("delivered") or refusal ("gone") of a notice, or
 * a send to a socket without notice_ack. Moves a queued target to `state`. A
 * late "delivered" also lifts a "gone" target (a notice held past the Worker's
 * budget); "seen" and "delivered" stay final. The asker bound refunded when
 * the target went gone is NOT re-spent: one extra ask is accepted. Only
 * queued->gone refunds, so no path refunds twice. True when it moved.
 */
export function settleTarget(
  sql: SqlStorage,
  commentId: string,
  kind: "mention" | "asker" | "reply" | "answer",
  key: string,
  state: "delivered" | "gone",
): boolean {
  // #3797: the decision notice's row keeps the time of the ack in `name`.
  if (kind === "answer")
    return (
      sql.exec(
        "update comment_targets set state = ?, name = ? where comment_id = ? and kind = 'answer' and key = ? and (state = 'queued' or (? = 'delivered' and state = 'gone'))",
        state,
        state === "delivered" ? new Date().toISOString() : "",
        commentId,
        key,
        state,
      ).rowsWritten > 0
    );
  // notifyAgent names a direct ask's ack kind "mention": it settles the ask
  // target of the same key too (a no-op when the comment has none).
  const asked = kind === "mention" ? "asked" : kind;
  const moved =
    sql.exec(
      "update comment_targets set state = ? where comment_id = ? and kind in (?, ?) and key = ? and (state = 'queued' or (? = 'delivered' and state = 'gone'))",
      state,
      commentId,
      kind,
      asked,
      key,
      state,
    ).rowsWritten > 0;
  if (moved && kind === "reply" && state === "delivered")
    sql.exec(
      "delete from comment_targets where comment_id = ? and kind = 'dropped' and key = ?",
      commentId,
      key,
    );
  return moved;
}

/**
 * #5455: settles earlier queued/gone targets in `threadId` belonging to a
 * linked agent (strictly matching `owner` and either a valid `role:` key in
 * `keys` or, for non-role session/hosted targets, the verified `identityId`,
 * never held rows for that owner) to `seen`, and deletes stale `away` marker
 * rows for the settled targets. Mirrors `askedByOf` identity isolation so a
 * new session reusing `(namespace, name)` cannot settle a prior session's row.
 * Returns the distinct `{ commentId, key }` pairs that moved.
 */
export function settleThreadTargetsForAgent(
  sql: SqlStorage,
  threadId: string,
  agent: {
    owner: string;
    identityId: string;
    keys: readonly string[];
    commentIds?: readonly string[];
  },
): { commentId: string; key: string }[] {
  const { owner, identityId } = agent;
  if (!owner || !identityId) return [];
  const roleKeys = [...new Set(agent.keys.filter((k) => ROLE_KEY_RE.test(k)))];
  const commentIds =
    agent.commentIds !== undefined
      ? [...new Set(agent.commentIds.filter((id) => id.length > 0))]
      : undefined;
  if (commentIds !== undefined && commentIds.length === 0) return [];

  const nonRoleMatch =
    "(key not like 'role:%' and json_extract(identity, '$.identityId') = ?)";
  const keyMatch =
    roleKeys.length > 0
      ? `(key in (select value from json_each(?)) or ${nonRoleMatch})`
      : nonRoleMatch;
  const keyArgs =
    roleKeys.length > 0 ? [JSON.stringify(roleKeys), identityId] : [identityId];
  const commentFilter =
    commentIds !== undefined
      ? " and comment_id in (select value from json_each(?))"
      : "";
  const commentArgs =
    commentIds !== undefined ? [JSON.stringify(commentIds)] : [];

  const where = `thread_id = ?
    and kind in ('mention', 'reply', 'asker', 'asked')
    and state in ('queued', 'gone')
    and owner = ?
    and ${keyMatch}
    and exists (
      select 1 from comments c
       where c.id = comment_targets.comment_id
         and c.deleted_at is null
    )
    and not exists (
      select 1 from comment_targets h
       where h.comment_id = comment_targets.comment_id
         and h.kind = 'held'
         and h.owner = comment_targets.owner
         and h.state = 'held'
    )${commentFilter}`;
  const args = [threadId, owner, ...keyArgs, ...commentArgs];

  const rows = sql
    .exec<{ commentId: string; key: string }>(
      `select distinct comment_id as commentId, key from comment_targets where ${where}`,
      ...args,
    )
    .toArray();
  if (rows.length === 0) return [];

  const changed = sql.exec(
    `update comment_targets set state = 'seen' where ${where}`,
    ...args,
  ).rowsWritten;
  if (changed <= 0) return [];

  for (const r of rows) {
    sql.exec(
      "delete from comment_targets where thread_id = ? and comment_id = ? and kind in ('away', 'dropped') and key = ?",
      threadId,
      r.commentId,
      r.key,
    );
  }
  return rows;
}

/**
 * #1752: after a refused asker notice, gives the asker bound back when every
 * mention and asker target of the comment reads gone (as the Worker does
 * after a send). A thread-reply row (#2035) is not the asker's: it never holds
 * the refund back.
 */
export function refundAskerIfAllGone(sql: SqlStorage, commentId: string): void {
  const c = sql
    .exec<{ threadId: string; at: string }>(
      "select thread_id as threadId, created_at as at from comments where id = ?",
      commentId,
    )
    .toArray()[0];
  if (!c) return;
  const open = sql
    .exec(
      "select 1 from comment_targets where comment_id = ? and kind not in ('reply', 'person', 'askedby', 'away', 'dropped', 'asked', 'answer', 'page') and state not in ('gone', 'withdrawn') limit 1",
      commentId,
    )
    .toArray();
  if (open.length === 0) refundAsker(sql, c.threadId, c.at);
}

/** #2240: the ask comments of a thread with their authors (to find an agent's own asks). */
export function askAuthors(
  sql: SqlStorage,
  threadId: string,
): { commentId: string; author: StoredActor }[] {
  return sql
    .exec<{ id: string; author: string }>(
      "select c.id as id, c.author as author from comment_asks a join comments c on c.id = a.comment_id where a.thread_id = ? order by c.rowid",
      threadId,
    )
    .toArray()
    .map((r) => ({
      commentId: r.id,
      author: JSON.parse(r.author) as StoredActor,
    }));
}

/** #2175: this thread's comments with a target for `key` still held (queued) or expired by the Worker (gone; the hub may still hold it): what to ask the hub about. */
export function heldTargets(
  sql: SqlStorage,
  threadId: string,
  key: string,
): { commentId: string; kind: "mention" | "asker" | "reply" }[] {
  return sql
    .exec<{ commentId: string; kind: "mention" | "asker" | "reply" }>(
      "select comment_id as commentId, kind from comment_targets where thread_id = ? and key = ? and kind in ('mention', 'asker', 'reply') and state in ('queued', 'gone') order by rowid",
      threadId,
      key,
    )
    .toArray();
}

/**
 * #2175: marks the targets the hub withdrew "withdrawn" (only while still
 * queued or gone, so a delivered or seen one stays) and gives back their spends: an asker
 * notice like one that never reached the agent, a thread reply's per key.
 */
export function withdrawTargets(
  sql: SqlStorage,
  threadId: string,
  key: string,
  targets: { commentId: string; kind: "mention" | "asker" | "reply" }[],
): void {
  const askers = new Set<string>();
  const move = (t: { commentId: string; kind: string }, from: string) =>
    sql.exec(
      "update comment_targets set state = 'withdrawn' where comment_id = ? and kind = ? and key = ? and thread_id = ? and state = ?",
      t.commentId,
      t.kind,
      key,
      threadId,
      from,
    ).rowsWritten > 0;
  for (const t of targets) {
    // A target the Worker already gave up on ("gone") was refunded then: it
    // becomes withdrawn without a second refund.
    if (!move(t, "queued")) {
      if (move(t, "gone") && t.kind === "reply")
        sql.exec(
          "delete from comment_targets where thread_id = ? and comment_id = ? and kind = 'dropped' and key = ?",
          threadId,
          t.commentId,
          key,
        );
      continue;
    }
    if (t.kind === "asker") askers.add(t.commentId);
    else if (t.kind === "reply") {
      const c = sql
        .exec<{ at: string }>(
          "select created_at as at from comments where id = ?",
          t.commentId,
        )
        .toArray()[0];
      if (c) refundThreadReply(sql, threadId, [key], c.at);
    }
  }
  // After every target moved, so the order the hub names them in is moot.
  for (const id of askers) refundAskerIfAllGone(sql, id);
}

/** A legacy answer can predate pick rows. Even retracted picks are part of the record. */
export function hasAskPicks(ask: StoredAsk | undefined): boolean {
  return !!ask?.answer || !!ask?.history?.length;
}

/** Self-deletion must not erase a pick or make a superseded card answerable again. */
export function askDeleteError(ask: StoredAsk | undefined) {
  if (hasAskPicks(ask))
    return {
      code: "already_answered",
      message: "A card with recorded picks can't be deleted.",
    } as const;
  if (ask?.replaces || ask?.replacedBy || ask?.withdrawn?.replacedBy)
    return {
      code: "already_replaced",
      message: "A card linked to a replacement can't be deleted.",
    } as const;
  return null;
}

/** Drops the ask and targets of comments (`commentId`, or every comment of `threadId`). */
export function deleteExtras(
  sql: SqlStorage,
  by: { threadId: string } | { commentId: string },
): void {
  const [col, v] =
    "threadId" in by
      ? (["thread_id", by.threadId] as const)
      : (["comment_id", by.commentId] as const);
  sql.exec(
    `delete from assistant_asks where comment_id in (select comment_id from comment_asks where ${col} = ?)`,
    v,
  );
  sql.exec(
    `delete from comment_ask_picks where comment_id in (select comment_id from comment_asks where ${col} = ?)`,
    v,
  );
  sql.exec(`delete from comment_asks where ${col} = ?`, v);
  sql.exec(`delete from comment_targets where ${col} = ?`, v);
  sql.exec(`delete from comment_reactions where ${col} = ?`, v);
  sql.exec(`delete from comment_answer_locks where ${col} = ?`, v);
}

/** Written answers can be extended even on action asks. A fixed risky pick stays fixed. */
export function mayExtendAnswer(ask: StoredAsk): boolean {
  const answer = ask.answer;
  return (
    !ask.irreversible &&
    !!answer &&
    answer.by.kind === "user" &&
    answer.by.typed === true &&
    !answer.by.agent &&
    (answer.ownWords !== undefined ||
      (!ask.confirm && !ask.options.some((option) => option.action)))
  );
}

/** Stores an answer (replacing an earlier one). */
export function setAnswer(
  sql: SqlStorage,
  commentId: string,
  answer: NonNullable<StoredAsk["answer"]>,
): void {
  sql.exec(
    "update comment_asks set answer = ? where comment_id = ?",
    JSON.stringify(answer),
    commentId,
  );
}

/** Appends a pick to an ask's history (#2381). */
export function addPick(
  sql: SqlStorage,
  commentId: string,
  p: StoredPick,
): void {
  sql.exec(
    "insert into comment_ask_picks (comment_id, user_id, option_id, by, at, typed, verified, guest, decision, own_words, reason, retracted) values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
    commentId,
    p.by.ref,
    p.optionId,
    JSON.stringify(p.by),
    p.at,
    p.by.kind === "user" && p.by.typed === true && !p.by.agent ? 1 : 0,
    p.verified ?? null,
    p.guest ? 1 : 0,
    p.decision ? 1 : 0,
    p.ownWords ?? null,
    p.reason ?? null,
    p.retracted ? 1 : 0,
  );
}

/** The most picks one person may add to one ask (#2381): a retry loop or a bot stops here. */
export const PICKS_PER_PERSON_MAX = 50;

/** How many picks `userId` has made on the ask. */
export function pickCount(
  sql: SqlStorage,
  commentId: string,
  userId: string,
): number {
  return sql
    .exec<{ n: number }>(
      "select count(*) as n from comment_ask_picks where comment_id = ? and user_id = ? and retracted = 0",
      commentId,
      userId,
    )
    .one().n;
}

/** Clears the decider only while it is still `from` and nothing is decided (#2381): a compare-and-set. True when it moved. */
export function clearDecider(
  sql: SqlStorage,
  commentId: string,
  from: string,
): boolean {
  return (
    sql.exec(
      "update comment_asks set decider = null where comment_id = ? and decider = ? and answer is null",
      commentId,
      from,
    ).rowsWritten > 0
  );
}

/** A comment's ask row with its thread's status, or null when it has no ask. */
export function askRow(
  sql: SqlStorage,
  threadId: string,
  commentId: string,
): {
  ask: StoredAsk;
  status: string;
  author: string;
  legacy: boolean;
  editedAt: string | null;
} | null {
  const r = sql
    .exec<
      AskRow & { status: string; author: string; edited_at: string | null }
    >(
      `select a.comment_id, a.question, a.shape, a.options, a.recommended, a.addressees, a.answer, a.confirm, a.decider, a.chosen_reason, a.handoffs, a.replaces, a.withdrawn, a.signoff_action, a.memory_proposal, a.connector_approval, a.irreversible, a.notify, t.status, c.author, c.edited_at
       from comment_asks a join comment_threads t on t.id = a.thread_id join comments c on c.id = a.comment_id
       where a.comment_id = ? and a.thread_id = ?`,
      commentId,
      threadId,
    )
    .toArray()[0];
  if (!r) return null;
  const ask = askOf(r);
  const rows = pickRows(sql, commentId);
  const author = (JSON.parse(r.author) as StoredActor).ref;
  ask.history = withLegacy(ask, rows, author);
  const by = sql
    .exec<{ comment_id: string }>(
      "select comment_id from comment_asks where replaces = ?",
      commentId,
    )
    .toArray()[0];
  if (by) ask.replacedBy = by.comment_id;
  return {
    ask,
    status: r.status,
    author,
    legacy: rows.length === 0 && ask.history.length > 0,
    editedAt: r.edited_at,
  };
}

/** Default TTL for a durable confirmation reservation lock (5 minutes — exceeds Worker/D1 execution window; released in `finally` on normal exit). */
export const ANSWER_LOCK_TTL_MS = 5 * 60_000;

/** Acquires a durable exclusive confirmation lock on an ask comment, or returns null if already locked. */
export function acquireAnswerLock(
  sql: SqlStorage,
  threadId: string,
  commentId: string,
  optionId: string,
  nowMs: number,
  ttlMs = ANSWER_LOCK_TTL_MS,
): string | null {
  sql.exec(
    "delete from comment_answer_locks where comment_id = ? and expires_at <= ?",
    commentId,
    nowMs,
  );
  const existing = sql
    .exec<{ lock_id: string }>(
      "select lock_id from comment_answer_locks where comment_id = ?",
      commentId,
    )
    .toArray()[0];
  if (existing) return null;
  const lockId = newId();
  sql.exec(
    "insert into comment_answer_locks (comment_id, thread_id, lock_id, option_id, expires_at) values (?, ?, ?, ?, ?)",
    commentId,
    threadId,
    lockId,
    optionId,
    nowMs + ttlMs,
  );
  return lockId;
}

/** Returns the active confirmation lock token and optionId on `commentId`, or null if unlocked/expired. */
export function getActiveAnswerLock(
  sql: SqlStorage,
  commentId: string,
  nowMs: number,
): { lockId: string; optionId: string } | null {
  sql.exec(
    "delete from comment_answer_locks where comment_id = ? and expires_at <= ?",
    commentId,
    nowMs,
  );
  const row = sql
    .exec<{ lock_id: string; option_id: string }>(
      "select lock_id, option_id from comment_answer_locks where comment_id = ?",
      commentId,
    )
    .toArray()[0];
  return row ? { lockId: row.lock_id, optionId: row.option_id } : null;
}

/** Releases a previously acquired confirmation lock if `lockId` matches. Never deletes another caller's lock. */
export function releaseAnswerLock(
  sql: SqlStorage,
  commentId: string,
  lockId: string,
): void {
  sql.exec(
    "delete from comment_answer_locks where comment_id = ? and lock_id = ?",
    commentId,
    lockId,
  );
}

/** Whether `lockId` still holds an unexpired confirmation lock on `commentId` for the exact nonempty `optionId`. */
export function holdsAnswerLock(
  sql: SqlStorage,
  commentId: string,
  lockId: string,
  nowMs: number,
  optionId: string,
): boolean {
  sql.exec(
    "delete from comment_answer_locks where comment_id = ? and expires_at <= ?",
    commentId,
    nowMs,
  );
  const row = sql
    .exec<{ lock_id: string; option_id: string | null }>(
      "select lock_id, option_id from comment_answer_locks where comment_id = ?",
      commentId,
    )
    .toArray()[0];
  if (
    !row ||
    row.lock_id !== lockId ||
    !optionId ||
    !row.option_id ||
    row.option_id !== optionId
  ) {
    return false;
  }
  return true;
}

/** Whether `commentId` has an active confirmation lock (excluding `exceptLockId`). */
export function isAnswerLocked(
  sql: SqlStorage,
  commentId: string,
  nowMs: number,
  exceptLockId?: string,
): boolean {
  sql.exec(
    "delete from comment_answer_locks where comment_id = ? and expires_at <= ?",
    commentId,
    nowMs,
  );
  const row = sql
    .exec<{ lock_id: string }>(
      "select lock_id from comment_answer_locks where comment_id = ?",
      commentId,
    )
    .toArray()[0];
  if (!row) return false;
  return exceptLockId === undefined || row.lock_id !== exceptLockId;
}

/** Whether any comment in `threadId` currently has an active confirmation lock. */
export function isThreadAnswerLocked(
  sql: SqlStorage,
  threadId: string,
  nowMs: number,
): boolean {
  sql.exec(
    "delete from comment_answer_locks where thread_id = ? and expires_at <= ?",
    threadId,
    nowMs,
  );
  return (
    sql
      .exec<{ x: number }>(
        "select 1 as x from comment_answer_locks where thread_id = ? limit 1",
        threadId,
      )
      .toArray().length > 0
  );
}

/** #3973: author and creation time of one ask comment on this artifact, or null. */
export function askCommentMeta(
  sql: SqlStorage,
  commentId: string,
): { author: StoredActor; createdAt: string } | null {
  const row = sql
    .exec<{ author: string; created_at: string }>(
      "select c.author as author, c.created_at as created_at from comment_asks a join comments c on c.id = a.comment_id where a.comment_id = ?",
      commentId,
    )
    .toArray()[0];
  if (!row) return null;
  return {
    author: JSON.parse(row.author) as StoredActor,
    createdAt: row.created_at,
  };
}

/** One comment with its extras, or null. */
export function getComment(
  sql: SqlStorage,
  threadId: string,
  commentId: string,
): StoredComment | null {
  const r = sql
    .exec<CommentRow>(
      `select id, thread_id, body, author, created_at, edited_at, deleted_at from comments
       where id = ? and thread_id = ?`,
      commentId,
      threadId,
    )
    .toArray()[0];
  return r ? withExtras(sql, threadId, toComment(r)) : null;
}

/** One thread with its comments (the same reply cap), or null. */
export function getThread(sql: SqlStorage, id: string): StoredThread | null {
  const row = sql
    .exec<ThreadRow>(
      `select ${THREAD_COLS} from comment_threads where id = ?`,
      id,
    )
    .toArray()[0];
  if (!row) return null;
  const cs = sql
    .exec<CommentRow>(
      `select id, thread_id, body, author, created_at, edited_at, deleted_at from comments
       where thread_id = ? order by created_at, rowid limit ${COMMENTS_MAX_REPLIES + 1}`,
      id,
    )
    .toArray();
  const comments = cs.map(toComment);
  attachExtras(sql, [id], comments);
  return toThread(row, comments);
}

/** 1 to COMMENT_BODY_MAX UTF-16 units after trim: the unit the shared body schema counts (z.string().max). */
export const bodyOk = (body: unknown): body is string =>
  typeof body === "string" &&
  body.trim().length > 0 &&
  body.trim().length <= COMMENT_BODY_MAX;

export function insertThread(
  sql: SqlStorage,
  now: string,
  t: {
    threadId?: string;
    commentId?: string;
    actor: StoredActor;
    anchor: Anchor;
    version: number;
    body: string;
    extras?: NewExtras;
  },
): StoredThread {
  const id = t.threadId ?? newId();
  sql.exec(
    `insert into comment_threads (id, anchor, version, status, created_at, activity_at)
     values (?, ?, ?, 'open', ?, ?)`,
    id,
    JSON.stringify(t.anchor),
    t.version,
    now,
    now,
  );
  const c = insertComment(sql, now, id, t.actor, t.body, t.commentId);
  if (t.extras) insertExtras(sql, id, c.id, t.extras);
  return getThread(sql, id) as StoredThread;
}

export function insertComment(
  sql: SqlStorage,
  now: string,
  threadId: string,
  actor: StoredActor,
  body: string,
  commentId?: string,
): StoredComment {
  const id = commentId ?? newId();
  const author =
    actor.typed && actor.kind === "user" && !actor.agent
      ? { ...actor, typedHere: true as const }
      : actor;
  sql.exec(
    "insert into comments (id, thread_id, body, author, created_at) values (?, ?, ?, ?, ?)",
    id,
    threadId,
    body.trim(),
    JSON.stringify(author),
    now,
  );
  return {
    id,
    body: body.trim(),
    author,
    createdAt: now,
    editedAt: null,
  };
}

/** Replies the thread holds (its root is not one). */
export const replyCount = (sql: SqlStorage, threadId: string): number =>
  Math.max(
    0,
    sql
      .exec<{ n: number }>(
        "select count(*) as n from comments where thread_id = ?",
        threadId,
      )
      .one().n - 1,
  );

export const threadExists = (sql: SqlStorage, id: string): boolean =>
  sql.exec("select 1 from comment_threads where id = ?", id).toArray().length >
  0;

/** A thread's status, or null when it does not exist. */
export const threadStatus = (sql: SqlStorage, id: string): string | null =>
  sql
    .exec<{ status: string }>(
      "select status from comment_threads where id = ?",
      id,
    )
    .toArray()[0]?.status ?? null;

export const touchThread = (sql: SqlStorage, id: string, now: string): void => {
  sql.exec("update comment_threads set activity_at = ? where id = ?", now, id);
};

/** The root comment's id of a thread (its first), or null. */
export const rootId = (sql: SqlStorage, threadId: string): string | null =>
  sql
    .exec<{ id: string }>(
      "select id from comments where thread_id = ? order by created_at, rowid limit 1",
      threadId,
    )
    .toArray()[0]?.id ?? null;

/** #3461: one copied thread imported into a fresh copy's DO (fresh ids/times, authors kept). */
export type ImportThread = {
  id: string;
  anchor: Anchor;
  version: number;
  status: CommentStatus;
  resolvedBy: StoredActor | null;
  resolvedAt: string | null;
  createdAt: string;
  activityAt: string;
  comments: {
    id: string;
    body: string;
    author: StoredActor;
    createdAt: string;
    deleted?: true;
  }[];
};

/**
 * #3461: bulk-imports copied comment threads into a newly created artifact's
 * DO inside the caller's transaction. Keeps authors and open/resolved state
 * with fresh ids and timestamps, and writes no asks, targets, participants,
 * or notice history.
 */
export function importThreads(
  sql: SqlStorage,
  threads: readonly ImportThread[],
): void {
  for (const t of threads) {
    if (t.comments.length === 0) continue;
    sql.exec(
      `insert into comment_threads
         (id, anchor, version, status, resolved_by, resolved_at, created_at, activity_at)
       values (?, ?, ?, ?, ?, ?, ?, ?)`,
      t.id,
      JSON.stringify(t.anchor),
      t.version,
      t.status,
      t.resolvedBy ? JSON.stringify(t.resolvedBy) : null,
      t.resolvedAt,
      t.createdAt,
      t.activityAt,
    );
    for (const c of t.comments) {
      const {
        typed: _typed,
        typedHere: _typedHere,
        ownWordsMirror: _ownWordsMirror,
        ...attribution
      } = c.author;
      sql.exec(
        `insert into comments (id, thread_id, body, author, created_at, edited_at, deleted_at)
         values (?, ?, ?, ?, ?, null, ?)`,
        c.id,
        t.id,
        c.body,
        JSON.stringify({ ...attribution, origin: "copy" }),
        c.createdAt,
        c.deleted ? c.createdAt : null,
      );
    }
  }
}
