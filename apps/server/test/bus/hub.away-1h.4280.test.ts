// #4280: an away agent keeps its name and its pending mail for
// AWAY_RETAIN_MS (1 h), not 7 d. Past it the hub frees the name (a new
// session takes it with no `-2`), expires the mail (sender told) and drops
// the agent from the away list. Rows written under the old 7 d rule are cut
// on the next wake (migrateHub). Time is BusHub.setTestClock, always ahead of
// real time and reset after each test: no sleeps.
import { runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import {
  AWAY_RETAIN_MS,
  BUS_CAPS,
  type ClientFrame,
  LIMITS,
  MAILBOX_RETAIN_MS,
  newId,
  type ServerFrame,
} from "@oa/bus-protocol";
import { afterEach, describe, expect, it } from "vitest";
import {
  BusHub,
  DEFAULT_NAME_AWAY_MS,
  OWNER_ORG_ID,
} from "../../src/bus/hub.js";
import { migrateHub } from "../../src/bus/schema.js";
import {
  type Daemon,
  daemon,
  fence,
  hello,
  hubOf,
  machine,
  ns,
  up as plainUp,
  waitFor,
} from "./helpers.js";
import { eventually } from "./helpers.ts";

/** #3143: only a name a person gave is a role, so these sessions choose theirs. */
const up = (...a: Parameters<typeof plainUp>): ClientFrame =>
  ({ ...plainUp(...a), name_chosen: true }) as ClientFrame;

const inHub = async <R>(fn: (i: BusHub, s: DurableObjectState) => R) =>
  runInDurableObject(await hubOf(), fn);
const setClock = (ms: number | null) =>
  inHub((i) => BusHub.setTestClock(i, ms));
const runAlarm = async () => runDurableObjectAlarm(await hubOf());
const sqlOf = <T extends Record<string, SqlStorageValue>>(
  q: string,
  ...binds: SqlStorageValue[]
) =>
  inHub(
    (_, s) => s.storage.sql.exec<T>(q, ...binds).toArray() as unknown as T[],
  );

afterEach(async () => {
  await setClock(null);
});

const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
let seq = 0;
const id = (t: string) => `${t}${++seq}`;
const uniq = (t: string) => `${t}-${++seq}x${Date.now() % 1e8}`;
// Far enough ahead of real time that seeded rows and the clock never meet it.
const base = () => Date.now() + 30 * DAY + ++seq * 1000;

type Receipt = Extract<ServerFrame, { type: "receipt" }>;

async function connect(token: string): Promise<Daemon> {
  const d = await daemon(token);
  d.send(hello(id("h")));
  await waitFor(d, "hello_ok");
  return d;
}

async function reg(
  d: Daemon,
  ref: string,
  name: string,
  namespace: string,
): Promise<string> {
  d.send(up(id("u"), ref, name, namespace));
  return (await waitFor(d, "agent_ok")).bus_name;
}

async function send(
  d: Daemon,
  from: string,
  to: string,
  body = "hi",
): Promise<Receipt> {
  const fid = id("s");
  d.send({
    v: 1,
    id: fid,
    type: "send",
    from_ref: from,
    to_name: to,
    body,
  } as ClientFrame);
  for (;;) {
    const f = await d.next();
    if (f.type === "receipt" && f.id === fid) return f;
  }
}

async function updateFor(d: Daemon, msgId: string) {
  for (;;) {
    const f = await d.next();
    if (f.type === "receipt_update" && f.msg_id === msgId) return f;
  }
}

const close = async (d: Daemon, ref: string) => {
  d.send({ v: 1, id: id("c"), type: "sessions", open: [], closed: [ref] });
  await eventually(async () => {
    const r = await sqlOf<{ live: number }>(
      "select live from agents where native_ref = ? order by rowid desc limit 1",
      ref,
    );
    expect(r[0]?.live).toBe(0);
  });
};

async function pair(t0: number) {
  await setClock(t0);
  const rm = await machine("Rcv");
  const sm = await machine("Snd");
  const n = ns("away1h");
  const rcv = await connect(rm.token);
  const snd = await connect(sm.token);
  const ref = uniq("r");
  const name = uniq("Cyber Essentials");
  expect(await reg(rcv, ref, name, n)).toBe(name);
  await reg(snd, "snd", uniq("Snd"), n);
  return { rcv, snd, n, name, ref };
}

/** The away agents the dashboard and list_agents show, by name. */
const awayNames = async () =>
  (await inHub((i) => i.snapshot({ away: true }))).agents
    .filter((a) => a.state === "away")
    .map((a) => a.name);

const awayRows = (name: string) =>
  sqlOf<{ expires_at: number }>(
    "select expires_at from former_names where kind = 'away' and name = ?",
    name,
  );

describe("away agents are booted after 1 h (#4280)", () => {
  it("the constant is the hour the /agents page promises", () => {
    expect(AWAY_RETAIN_MS).toBe(3_600_000);
    expect(AWAY_RETAIN_MS).toBe(LIMITS.formerNameGraceMs);
    expect(AWAY_RETAIN_MS).toBe(DEFAULT_NAME_AWAY_MS);
    // Mail to a live agent keeps its own, longer TTL.
    expect(MAILBOX_RETAIN_MS).toBe(7 * DAY);
  });

  it("a close reserves the name and queues mail for exactly 1 h; then the name is free, the mail expires (sender told) and the agent leaves the away list", async () => {
    const t0 = base();
    const p = await pair(t0);
    await close(p.rcv, p.ref);
    expect(await awayRows(p.name)).toEqual([
      { expires_at: t0 + AWAY_RETAIN_MS },
    ]);
    // The close arms the alarm no later than the reservation's end.
    const armed = await inHub((_, s) => s.storage.getAlarm());
    expect(armed).not.toBeNull();
    expect(armed as number).toBeLessThanOrEqual(t0 + AWAY_RETAIN_MS);

    const r = await send(p.snd, "snd", p.name, "while away");
    expect(r.state).toBe("pending");
    const exp = await sqlOf<{ e: number }>(
      "select expires_at as e from receipts where id = ?",
      r.msg_id,
    );
    expect(exp[0]?.e).toBe(t0 + AWAY_RETAIN_MS);

    // One ms before the hour: still away, still reserved.
    await setClock(t0 + AWAY_RETAIN_MS - 1);
    await runAlarm();
    expect(await awayNames()).toContain(p.name);
    const om = await machine("Other");
    const o = await connect(om.token);
    expect(await reg(o, uniq("early"), p.name, p.n)).toBe(`${p.name}-2`);

    // At the hour: the sweep evicts the row and expires the mail.
    await setClock(t0 + AWAY_RETAIN_MS);
    await runAlarm();
    expect(await updateFor(p.snd, r.msg_id)).toMatchObject({
      state: "expired",
    });
    expect(await awayRows(p.name)).toEqual([]);
    expect(await awayNames()).not.toContain(p.name);
    expect(await sqlOf("select 1 from mail where id = ?", r.msg_id)).toEqual(
      [],
    );
    // A replacement session takes the exact name, with no suffix, and is
    // never handed the expired mail.
    const fresh = uniq("fresh");
    expect(await reg(o, fresh, p.name, p.n)).toBe(p.name);
    await fence(o);
    expect(o.raw.some((t) => t.includes('"deliver"'))).toBe(false);
    o.close();
    p.rcv.close();
    p.snd.close();
  });

  it("the name is free at the hour even before the alarm runs (every read checks the end)", async () => {
    const t0 = base();
    const p = await pair(t0);
    await close(p.rcv, p.ref);
    await setClock(t0 + AWAY_RETAIN_MS);
    expect(await awayNames()).not.toContain(p.name);
    const om = await machine("Lazy");
    const o = await connect(om.token);
    expect(await reg(o, uniq("lazy"), p.name, p.n)).toBe(p.name);
    o.close();
    p.rcv.close();
    p.snd.close();
  });

  it("mail sent to a live agent (7 d TTL) is capped at the close + 1 h when the agent goes away", async () => {
    const t0 = base();
    const p = await pair(t0);
    // The receiver's session stops acking: its socket goes, the agent stays
    // open (queued) until it closes.
    const r = await send(p.snd, "snd", p.name, "before close");
    const ttl = await sqlOf<{ e: number }>(
      "select expires_at as e from receipts where id = ?",
      r.msg_id,
    );
    // Pushed to a live agent: its own TTL, not the away hour.
    expect(ttl[0]?.e).toBe(t0 + MAILBOX_RETAIN_MS);
    // Left pending (not acked), then the session closes ten minutes in.
    await sqlOf(
      "update receipts set state = 'pending', acked_at = null where id = ?",
      r.msg_id,
    );
    await setClock(t0 + 10 * MIN);
    await close(p.rcv, p.ref);
    const capped = await sqlOf<{ state: string; e: number }>(
      "select state, expires_at as e from receipts where id = ?",
      r.msg_id,
    );
    expect(capped[0]).toEqual({
      state: "pending",
      e: t0 + 10 * MIN + AWAY_RETAIN_MS,
    });
    await setClock(t0 + 10 * MIN + AWAY_RETAIN_MS);
    await runAlarm();
    expect(await updateFor(p.snd, r.msg_id)).toMatchObject({
      state: "expired",
    });
    p.rcv.close();
    p.snd.close();
  });

  it("a pushed body not yet acked at the close spills to mail with the capped end, not its 7 d one", async () => {
    const t0 = base();
    const p = await pair(t0);
    // Pushed inline to the live agent and never acked: held in memory.
    const r = await send(p.snd, "snd", p.name);
    expect(await inHub((i) => BusHub.heldStats(i).ids.includes(r.msg_id))).toBe(
      true,
    );
    await close(p.rcv, p.ref);
    // The ack is late: the alarm moves the body to mail.
    await setClock(t0 + LIMITS.ackTimeoutMs + 1);
    await runAlarm();
    const m = await sqlOf<{ e: number }>(
      "select expires_at as e from mail where id = ?",
      r.msg_id,
    );
    expect(m).toEqual([{ e: t0 + AWAY_RETAIN_MS }]);
    p.rcv.close();
    p.snd.close();
  });

  it("a reopen within the hour takes the name back and gets the queued mail", async () => {
    const t0 = base();
    const p = await pair(t0);
    await close(p.rcv, p.ref);
    const r = await send(p.snd, "snd", p.name, "come back");
    await setClock(t0 + AWAY_RETAIN_MS - MIN);
    expect(await reg(p.rcv, p.ref, p.name, p.n)).toBe(p.name);
    const d = await waitFor(p.rcv, "deliver");
    expect(d.msg_id).toBe(r.msg_id);
    p.rcv.close();
    p.snd.close();
  });
});

describe("rows from the 7 d rule are cut on the next wake (#4280)", () => {
  /** Seeds a closed agent away since `since`, with old-rule rows. */
  const seedAway = (name: string, n: string, since: number) =>
    inHub((_, s) => {
      const sql = s.storage.sql;
      const agentId = newId();
      sql.exec(
        "insert or ignore into machines (id, org_id, label, created_at) values ('m4280', ?, 'Mac', 0)",
        OWNER_ORG_ID,
      );
      sql.exec(
        `insert into agents (id, org_id, namespace, name, kind, machine_id, native_ref, global, live, updated_at, away_since, name_chosen)
         values (?, ?, ?, ?, 'claude-code', 'm4280', ?, 0, 0, ?, ?, 1)`,
        agentId,
        OWNER_ORG_ID,
        n,
        name,
        `ref_${agentId}`,
        since,
        since,
      );
      sql.exec(
        `insert into former_names (agent_id, org_id, name, lname, kind, expires_at, namespace, global)
         values (?, ?, ?, lower(?), 'away', ?, ?, 0)`,
        agentId,
        OWNER_ORG_ID,
        name,
        name,
        since + MAILBOX_RETAIN_MS,
        n,
      );
      const msgId = newId();
      sql.exec(
        `insert into receipts (id, org_id, namespace, to_agent, to_name, from_agent, from_name, state, size, created_at, expires_at)
         values (?, ?, ?, ?, ?, 'gone-sender', 'Gone', 'pending', 1, ?, ?)`,
        msgId,
        OWNER_ORG_ID,
        n,
        agentId,
        name,
        since,
        since + MAILBOX_RETAIN_MS,
      );
      sql.exec(
        "insert into mail (id, org_id, to_agent, body, created_at, expires_at) values (?, ?, ?, 'x', ?, ?)",
        msgId,
        OWNER_ORG_ID,
        agentId,
        since,
        since + MAILBOX_RETAIN_MS,
      );
      return { agentId, msgId };
    });

  const ends = (agentId: string, msgId: string) =>
    sqlOf<{ f: number; r: number; m: number }>(
      `select (select expires_at from former_names where agent_id = ?1 and kind = 'away') as f,
              (select expires_at from receipts where id = ?2) as r,
              (select expires_at from mail where id = ?2) as m`,
      agentId,
      msgId,
    );

  it("stale away agents stop reserving at once and are swept; recent ones keep the rest of their hour; live mail is untouched; a rerun is a no-op", async () => {
    const now = base();
    await setClock(now);
    const n = ns("legacy");
    const staleName = uniq("Cyber Essentials");
    const recentName = uniq("Recent");
    const stale = await seedAway(staleName, n, now - 6 * DAY);
    const recent = await seedAway(recentName, n, now - 10 * MIN);
    // An orphan away row (its agent row gone) from the old rule.
    const orphanName = uniq("Orphan");
    await inHub((_, s) =>
      s.storage.sql.exec(
        `insert into former_names (agent_id, org_id, name, lname, kind, expires_at, namespace, global)
         values ('no-such-agent', ?, ?, lower(?), 'away', ?, ?, 0)`,
        OWNER_ORG_ID,
        orphanName,
        orphanName,
        now - 2 * DAY + MAILBOX_RETAIN_MS,
        n,
      ),
    );
    // Mail to a live agent keeps its 7 d TTL.
    const p = await pair(now);
    const live = await send(p.snd, "snd", p.name);
    await sqlOf(
      "update receipts set state = 'pending', acked_at = null where id = ?",
      live.msg_id,
    );
    const liveEnd = now + MAILBOX_RETAIN_MS;

    // Gone 6 d 23 h 30 min: its old end is within the next hour.
    const edgeName = uniq("Edge");
    const edge = await seedAway(edgeName, n, now - 7 * DAY + 30 * MIN);

    // Before the deploy: the 7 d rows still reserve the stale name.
    expect(await awayNames()).toContain(staleName);
    expect(await awayNames()).toContain(edgeName);

    // The wake that deploys #4280 (this test hub woke before: clear its marker).
    await sqlOf("delete from meta where key = 'away_retain_1h_done'");
    await inHub((_, s) => migrateHub(s.storage.sql, now));
    expect(
      await sqlOf("select 1 as x from meta where key = 'away_retain_1h_done'"),
    ).toEqual([{ x: 1 }]);
    expect(await ends(edge.agentId, edge.msgId)).toEqual([
      {
        f: now - 7 * DAY + 30 * MIN + AWAY_RETAIN_MS,
        r: now - 7 * DAY + 30 * MIN + AWAY_RETAIN_MS,
        m: now - 7 * DAY + 30 * MIN + AWAY_RETAIN_MS,
      },
    ]);
    expect(await awayNames()).not.toContain(edgeName);
    expect(await ends(stale.agentId, stale.msgId)).toEqual([
      {
        f: now - 6 * DAY + AWAY_RETAIN_MS,
        r: now - 6 * DAY + AWAY_RETAIN_MS,
        m: now - 6 * DAY + AWAY_RETAIN_MS,
      },
    ]);
    expect(await ends(recent.agentId, recent.msgId)).toEqual([
      {
        f: now - 10 * MIN + AWAY_RETAIN_MS,
        r: now - 10 * MIN + AWAY_RETAIN_MS,
        m: now - 10 * MIN + AWAY_RETAIN_MS,
      },
    ]);
    expect(await awayRows(orphanName)).toEqual([
      { expires_at: now - 2 * DAY + AWAY_RETAIN_MS },
    ]);
    const liveNow = await sqlOf<{ e: number }>(
      "select expires_at as e from receipts where id = ?",
      live.msg_id,
    );
    expect(liveNow[0]?.e).toBe(liveEnd);

    // Idempotent: a second wake changes nothing.
    await inHub((_, s) => migrateHub(s.storage.sql, now));
    expect((await ends(stale.agentId, stale.msgId))[0]?.f).toBe(
      now - 6 * DAY + AWAY_RETAIN_MS,
    );
    expect((await ends(recent.agentId, recent.msgId))[0]?.f).toBe(
      now - 10 * MIN + AWAY_RETAIN_MS,
    );
    // One time: a later wake skips the scan entirely (the marker is set).
    const late = await seedAway(uniq("Late"), n, now - 3 * DAY);
    await inHub((_, s) => migrateHub(s.storage.sql, now));
    expect((await ends(late.agentId, late.msgId))[0]?.f).toBe(
      now - 3 * DAY + MAILBOX_RETAIN_MS,
    );
    await sqlOf("delete from former_names where agent_id = ?", late.agentId);
    await sqlOf("delete from receipts where id = ?", late.msgId);
    await sqlOf("delete from mail where id = ?", late.msgId);

    // Before any alarm: the stale agent is off the away list and its name
    // is free for a new session, exactly; the recent one still holds its.
    expect(await awayNames()).not.toContain(staleName);
    expect(await awayNames()).toContain(recentName);
    const om = await machine("New");
    const o = await connect(om.token);
    expect(await reg(o, uniq("a"), staleName, n)).toBe(staleName);
    expect(await reg(o, uniq("b"), orphanName, n)).toBe(orphanName);
    expect(await reg(o, uniq("c"), recentName, n)).toBe(`${recentName}-2`);

    // The alarm sweeps the stale rows and expires the stale mail.
    await runAlarm();
    await runAlarm();
    expect(await awayRows(staleName)).toEqual([]);
    expect(await awayRows(orphanName)).toEqual([]);
    const st = await sqlOf<{ state: string }>(
      "select state from receipts where id = ?",
      stale.msgId,
    );
    expect(st[0]?.state).toBe("expired");
    expect(await sqlOf("select 1 from mail where id = ?", stale.msgId)).toEqual(
      [],
    );
    // The recent one goes at the end of its own hour.
    await setClock(now - 10 * MIN + AWAY_RETAIN_MS);
    await runAlarm();
    expect(await awayRows(recentName)).toEqual([]);
    expect(await awayNames()).not.toContain(recentName);
    o.close();
    p.rcv.close();
    p.snd.close();
  });
});

describe("an expired away row counts for nothing before the alarm sweeps it (#4280)", () => {
  it("waiting_query and the roster's waiting count leave out an agent whose hour has passed", async () => {
    const t0 = base();
    await setClock(t0);
    const caps = [BUS_CAPS.mailbox, "waiting", BUS_CAPS.waitingQuery];
    const hi = async (token: string) => {
      const d = await daemon(token);
      d.send({
        v: 1,
        id: id("h"),
        type: "hello",
        machine_label: "Mac",
        client_version: "0.0.0",
        caps,
      });
      await waitFor(d, "hello_ok");
      return d;
    };
    const rm = await machine("Rcv");
    const sm = await machine("Snd");
    const rcv = await hi(rm.token);
    const snd = await hi(sm.token);
    const n = ns("wq4280");
    const ref = uniq("r");
    const name = await reg(rcv, ref, uniq("Rcv"), n);
    await reg(snd, "snd", uniq("Snd"), n);
    await close(rcv, ref);
    await send(snd, "snd", name);
    const ask = async () => {
      const fid = id("q");
      rcv.send({ v: 1, id: fid, type: "waiting_query", agent_refs: [ref] });
      for (;;) {
        const f = await rcv.next();
        if (f.type === "waiting_counts" && f.id === fid)
          return (f as { counts: Record<string, number> }).counts;
      }
    };
    const rosterWaiting = async () => {
      const fid = id("l");
      snd.send({ v: 1, id: fid, type: "list", from_ref: "snd" });
      for (;;) {
        const f = await snd.next();
        if (f.type === "roster" && f.id === fid)
          return (
            f as { agents: { bus_name: string; waiting?: number }[] }
          ).agents.find((a) => a.bus_name === name)?.waiting;
      }
    };
    expect(await ask()).toEqual({ [ref]: 1 });
    expect(await rosterWaiting()).toBe(1);
    // Past the hour, no alarm yet: the row and the mail are still stored,
    // but nothing waits, so the daemon wakes no one for it.
    await setClock(t0 + AWAY_RETAIN_MS + 1);
    expect(await awayRows(name)).toHaveLength(1);
    expect(await ask()).toEqual({});
    expect(await rosterWaiting()).toBeUndefined();
    rcv.close();
    snd.close();
  });

  it("an expired away agent is no #3132 holder: a newcomer asking its name gets a plain suffix with its session name, no pending takeover", async () => {
    const now = base();
    await setClock(now);
    const n = ns("holder4280");
    const name = uniq("Lead");
    // A closed agent whose away hour ended an hour ago, not yet swept, and
    // another reason the name is taken: a `held` row left by a move.
    await inHub((_, s) => {
      const sql = s.storage.sql;
      const agentId = newId();
      sql.exec(
        "insert or ignore into machines (id, org_id, label, created_at) values ('m4280h', ?, 'Mac', 0)",
        OWNER_ORG_ID,
      );
      sql.exec(
        `insert into agents (id, org_id, namespace, name, kind, machine_id, native_ref, global, live, updated_at, away_since, name_chosen)
         values (?, ?, ?, ?, 'claude-code', 'm4280h', ?, 0, 0, ?, ?, 1)`,
        agentId,
        OWNER_ORG_ID,
        n,
        name,
        `ref_${agentId}`,
        now - 2 * HOUR,
        now - 2 * HOUR,
      );
      for (const [who, kind, end] of [
        [agentId, "away", now - 2 * HOUR + AWAY_RETAIN_MS],
        ["ghost", "held", now + HOUR],
      ] as const)
        sql.exec(
          `insert into former_names (agent_id, org_id, name, lname, kind, expires_at, namespace, global)
           values (?, ?, ?, lower(?), ?, ?, ?, 0)`,
          who,
          OWNER_ORG_ID,
          name,
          name,
          kind,
          end,
          n,
        );
    });
    const m = await machine("New");
    const d = await connect(m.token);
    const ref = uniq("new");
    expect(await reg(d, ref, name, n)).toBe(`${name}-2`);
    // A pending takeover would have cleared the session name.
    expect(
      await sqlOf<{ s: string | null }>(
        "select session_name as s from agents where native_ref = ?",
        ref,
      ),
    ).toEqual([{ s: name }]);
    d.close();
  });
});
