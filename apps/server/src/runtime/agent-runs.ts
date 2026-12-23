import {
  AGENT_ACTION_COOLDOWN_MS,
  AGENT_RUN_LIMIT,
  type AgentActionRequest,
  type AgentReceipt,
  type AgentRun,
  agentRunDone,
  newId,
} from "@oa/shared";

/** Per artifact. Store receipts and exact routing pins, never the prompt or JSON. */
export const AGENT_RUN_SCHEMA = `
create table if not exists agent_runs (
  run_id text primary key, actor text not null, version integer not null,
  created integer not null, updated integer not null, state text not null,
  owner text not null, identity_id text not null, role_id text, linked_at integer,
  client_key text, digest text, new_version integer, expect text, thread_id text,
  unique (actor, client_key)
);`;

/** One hour matches BusHub's maximum offline hold. Receipts expire after seven days. */
const ACTIVE_MS = 60 * 60_000;
const KEEP_MS = 7 * 24 * ACTIVE_MS;
const active = "state in ('queued','held','delivered','working')";

export type AgentRunInput = {
  actor: string;
  version: number;
  owner: string;
  identityId: string;
  roleId?: string;
  linkedAt: number | null;
  clientKey?: string;
  digest?: string;
  expect?: AgentActionRequest["expect"];
};

/** A verified bus session and its person. Never a name. */
export type AgentRunActor = { userId: string; identityId: string };

type Row = {
  run_id: string;
  actor: string;
  version: number;
  created: number;
  updated: number;
  state: AgentRun["state"];
  owner: string;
  identity_id: string;
  role_id: string | null;
  linked_at: number | null;
  digest: string | null;
  new_version: number | null;
  thread_id: string | null;
};

/** Explicit allowlist for the HTTP, WebSocket and iframe projection. */
const snapshot = (r: Row): AgentReceipt => ({
  runId: r.run_id,
  version: r.version,
  state: r.state,
  createdAt: new Date(r.created).toISOString(),
  updatedAt: new Date(r.updated).toISOString(),
  ...(r.new_version === null ? {} : { newVersion: r.new_version }),
  ...(r.thread_id === null ? {} : { threadId: r.thread_id }),
});

export type AgentRunStart =
  | { error: "rate_limited" | "conflict" }
  | { run: AgentRun; replayed: boolean };

export class AgentRuns {
  constructor(
    private sql: SqlStorage,
    private broadcast: (actor: string, run: AgentRun) => void,
  ) {}

  /** All transitions are synchronous, including the check and claim for a new run. */
  begin(a: AgentRunInput, now: number): AgentRunStart {
    if (a.clientKey) {
      const match = this.sql
        .exec<Row>(
          "select * from agent_runs where actor=? and client_key=? and created>?",
          a.actor,
          a.clientKey,
          now - KEEP_MS,
        )
        .toArray()[0];
      if (match)
        return match.digest === a.digest
          ? { run: snapshot(match), replayed: true }
          : { error: "conflict" };
    }
    const blocked = this.sql
      .exec(
        `select 1 from agent_runs where actor=? and (${active} or updated>?) limit 1`,
        a.actor,
        now - AGENT_ACTION_COOLDOWN_MS,
      )
      .toArray().length;
    if (blocked) return { error: "rate_limited" };
    // Never evict a still-running request to make room for a different viewer.
    if (
      this.sql.exec<{ n: number }>("select count(*) as n from agent_runs").one()
        .n >= AGENT_RUN_LIMIT
    ) {
      const removed = this.sql.exec(
        `delete from agent_runs where rowid=(select rowid from agent_runs where not (${active}) order by created, rowid limit 1)`,
      ).rowsWritten;
      if (!removed) return { error: "rate_limited" };
    }
    const row = this.sql
      .exec<Row>(
        `insert into agent_runs (run_id,actor,version,created,updated,state,owner,identity_id,role_id,linked_at,client_key,digest,expect)
       values (?,?,?,?,?,'queued',?,?,?,?,?,?,?) returning *`,
        newId(),
        a.actor,
        a.version,
        now,
        now,
        a.owner,
        a.identityId,
        a.roleId ?? null,
        a.linkedAt,
        a.clientKey ?? null,
        a.digest ?? null,
        a.expect ?? null,
      )
      .one();
    return { run: snapshot(row), replayed: false };
  }

  /** A verified recipient started a working turn after delivery. An already
   * busy agent, another session or a late check after cancel is not progress. */
  working(actor: string, identityId: string, since: number) {
    const row = this.sql
      .exec<Row>(
        `update agent_runs set state='working', updated=? where actor=? and
       identity_id=? and state='delivered' and updated<=? returning *`,
        since,
        actor,
        identityId,
        since,
      )
      .toArray()[0];
    if (row) this.emit(row);
  }

  /** Private to the Worker. Only the snapshots can leave it. */
  feed(actor: string, owner?: string) {
    const rows = this.sql
      .exec<Row>(
        "select * from agent_runs where actor=? order by created desc, rowid desc",
        actor,
      )
      .toArray();
    return {
      runs: rows.map(snapshot),
      deliveredTo: rows.find(
        (r) => r.state === "delivered" && r.owner === owner,
      )?.identity_id,
    };
  }

  list(actor: string) {
    return this.feed(actor).runs;
  }

  /** Internal only. Bus replay checks the original grant and exact version afresh. */
  pending(runId: string, owner: string) {
    const row = this.sql
      .exec<Row>(
        "select * from agent_runs where run_id=? and owner=? and state='queued'",
        runId,
        owner,
      )
      .toArray()[0];
    return (
      row && {
        actor: row.actor,
        version: row.version,
        linkedAt: row.linked_at,
        identityId: row.identity_id,
        roleId: row.role_id,
      }
    );
  }

  /** The bus may finish after cancellation, expiry, or a very fast publish. */
  settle(
    runId: string,
    state: "queued" | "held" | "delivered" | "gone" | "failed" | "refused",
    now: number,
    deliveredTo?: string,
  ) {
    // Refused before dispatch (for example the hourly quota). A retry must
    // see the refusal again, never a successful receipt or an invented event.
    if (state === "refused") {
      this.sql.exec(
        "delete from agent_runs where run_id=? and state='queued'",
        runId,
      );
      return null;
    }
    const row = this.sql
      .exec<Row>(
        `update agent_runs set state=?, updated=?,
          identity_id=case when role_id is not null then coalesce(?,identity_id) else identity_id end
         where run_id=? and state='queued' returning *`,
        state,
        now,
        state === "delivered" ? (deliveredTo ?? null) : null,
        runId,
      )
      .toArray()[0];
    if (row) return this.emit(row);
    const current = this.sql
      .exec<Row>("select * from agent_runs where run_id=?", runId)
      .toArray()[0];
    return current ? snapshot(current) : null;
  }

  cancel(actor: string, runId: string, now: number) {
    const row = this.sql
      .exec<Row>(
        "select * from agent_runs where run_id=? and actor=?",
        runId,
        actor,
      )
      .toArray()[0];
    if (!row) return null;
    const run = snapshot(row);
    if (agentRunDone(run)) return { run, owner: row.owner };
    const cancelled = this.sql
      .exec<Row>(
        "update agent_runs set state='cancelled', updated=? where run_id=? returning *",
        now,
        runId,
      )
      .one();
    return { run: this.emit(cancelled), owner: row.owner };
  }

  /** A new version answers any request made against an earlier one. */
  publish(version: number, publisher: AgentRunActor, now: number) {
    // Names, human publishes, holds, and an unrelated agent on the same hub
    // are never evidence that this agent answered an action.
    const rows = this.sql
      .exec<Row>(
        `update agent_runs set state='completed', new_version=?, updated=?
       where owner=? and identity_id=? and version<? and state in ('delivered','working') returning *`,
        version,
        now,
        publisher.userId,
        publisher.identityId,
        version,
      )
      .toArray();
    for (const row of rows) this.emit(row);
  }

  /** A comment answers only a request that asked for a reply. */
  reply(threadId: string, by: AgentRunActor, now: number) {
    this.answer("reply", threadId, by, now);
  }

  /** A data write answers only a request that asked for data. */
  dataWrite(by: AgentRunActor, now: number) {
    this.answer("data", null, by, now);
  }

  private answer(
    expected: "reply" | "data",
    threadId: string | null,
    by: AgentRunActor,
    now: number,
  ) {
    const rows = this.sql
      .exec<Row>(
        `update agent_runs set state='completed', thread_id=?, updated=?
       where expect=? and owner=? and identity_id=? and created<=? and state in ('delivered','working') returning *`,
        threadId,
        now,
        expected,
        by.userId,
        by.identityId,
        now,
      )
      .toArray();
    for (const row of rows) this.emit(row);
  }

  expire(now: number) {
    this.sql.exec("delete from agent_runs where created<=?", now - KEEP_MS);
    const rows = this.sql
      .exec<Row>(
        `update agent_runs set state='gone', updated=? where ${active} and created<=? returning *`,
        now,
        now - ACTIVE_MS,
      )
      .toArray();
    for (const row of rows) this.emit(row);
  }

  due(): number {
    return (
      this.sql
        .exec<{ due: number | null }>(
          `select min(created + case when ${active} then ? else ? end) as due from agent_runs`,
          ACTIVE_MS,
          KEEP_MS,
        )
        .one().due ?? Number.POSITIVE_INFINITY
    );
  }

  private emit(row: Row) {
    const run = snapshot(row);
    this.broadcast(row.actor, run);
    return run;
  }
}
