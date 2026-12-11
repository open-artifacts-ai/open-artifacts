// #4138: a `working` status expires WORKING_STATUS_TTL_MS (15 min) after its
// last refresh, so list_agents, the REST agent list and thread busy notices
// never show "working" (and "busy for 4 hr 36 min") for an agent that is done.
// Time is explicit: unit cases pass `now`, hub cases freeze BusHub.setTestClock
// an hour ahead of wall time. No sleeps.
import { runInDurableObject } from "cloudflare:test";
import {
  BUS_CAPS,
  BUS_MAX_CAPS_HEADER,
  type ClientFrame,
  MAX_CAPS,
  newId,
  STATUS_WINDOW_MS,
  WORKING_STATUS_TTL_MS,
} from "@oa/bus-protocol";
import { BusAgentSchema } from "@oa/shared";
import { afterEach, describe, expect, it } from "vitest";
import { BusHub, OWNER_ORG_ID } from "../../src/bus/hub.js";
import {
  applyDueStatus,
  applyStatus,
  clearStatus,
  statusFields,
  statusWire,
} from "../../src/bus/status.js";
import {
  type Daemon,
  daemon,
  hello,
  hubOf,
  inOwnerHub,
  machine,
  ns,
  up,
  waitFor,
  waitForId,
} from "./helpers.js";

const TTL = WORKING_STATUS_TTL_MS;
const isoOf = (ms: number) => new Date(ms).toISOString();

const setClock = async (ms: number | null) =>
  runInDurableObject(await hubOf(), (i: BusHub) => BusHub.setTestClock(i, ms));

afterEach(async () => {
  await setClock(null);
});

type Row = {
  status: string | null;
  statusLabel: string | null;
  statusAt: number | null;
  statusSeenAt: number | null;
};
const readRow = (sql: SqlStorage, id: string) =>
  sql
    .exec<Row>(
      "select status, status_label as statusLabel, status_at as statusAt, status_seen_at as statusSeenAt from agents where id = ?",
      id,
    )
    .one() as Row;

/** Runs `fn` on a seeded live agent row in the owner hub. */
const onRow = <R>(fn: (sql: SqlStorage, agentId: string) => R) =>
  inOwnerHub((s) => {
    const sql = s.storage.sql;
    const agentId = newId();
    sql.exec(
      `insert into agents (id, org_id, namespace, name, kind, machine_id, native_ref, live, updated_at)
       values (?, ?, 'test.local/ttl', ?, 'opencode', ?, ?, 1, 0)`,
      agentId,
      OWNER_ORG_ID,
      `T${agentId.slice(0, 8)}`,
      newId(),
      `ref-${agentId}`,
    );
    return fn(sql, agentId);
  });

describe("working TTL in status.ts (#4138)", () => {
  const T0 = 1_000_000;
  const LABEL = "Wave A running: #3765, #3874";

  it("a fresh working status (< TTL) keeps its state, label and start", () =>
    onRow((sql, a) => {
      applyStatus(sql, a, { state: "working", label: LABEL }, T0);
      const fresh = {
        status: "working",
        statusLabel: LABEL,
        statusAt: isoOf(T0),
      };
      expect(statusFields(readRow(sql, a), T0)).toEqual(fresh);
      expect(statusFields(readRow(sql, a), T0 + TTL - 1)).toEqual(fresh);
      expect(statusWire(readRow(sql, a), T0 + TTL - 1)).toEqual({
        status: "working",
        status_label: LABEL,
        status_at: isoOf(T0),
      });
    }));

  it("a stale working status (>= TTL) reads idle since it expired, with no label", () =>
    onRow((sql, a) => {
      applyStatus(sql, a, { state: "working", label: LABEL }, T0);
      const idle = { status: "idle", statusAt: isoOf(T0 + TTL) };
      expect(statusFields(readRow(sql, a), T0 + TTL)).toEqual(idle);
      // The production case: 4 hr 36 min later it is still idle since T0 + TTL.
      const later = T0 + 4 * 3_600_000 + 36 * 60_000;
      expect(statusFields(readRow(sql, a), later)).toEqual(idle);
      expect(statusWire(readRow(sql, a), later)).toEqual({
        status: "idle",
        status_at: isoOf(T0 + TTL),
      });
      // Read-time only: the stored row is untouched.
      expect(readRow(sql, a)).toMatchObject({
        status: "working",
        statusLabel: LABEL,
        statusAt: T0,
      });
    }));

  it("a row from before status_seen_at expires from status_at", () =>
    onRow((sql, a) => {
      applyStatus(sql, a, { state: "working", label: LABEL }, T0);
      sql.exec("update agents set status_seen_at = null where id = ?", a);
      expect(statusFields(readRow(sql, a), T0 + TTL - 1).status).toBe(
        "working",
      );
      expect(statusFields(readRow(sql, a), T0 + TTL)).toEqual({
        status: "idle",
        statusAt: isoOf(T0 + TTL),
      });
    }));

  it("an explicit refresh extends the TTL and keeps status_at (the busy start)", () =>
    onRow((sql, a) => {
      applyStatus(sql, a, { state: "working", label: LABEL }, T0);
      const refresh = T0 + 10 * 60_000;
      expect(
        applyStatus(sql, a, { state: "working", label: LABEL }, refresh),
      ).toEqual({ applied: false, due: null });
      expect(readRow(sql, a)).toEqual({
        status: "working",
        statusLabel: LABEL,
        statusAt: T0,
        statusSeenAt: refresh,
      });
      // Past T0 + TTL but within refresh + TTL: still working since T0.
      expect(statusFields(readRow(sql, a), T0 + TTL + 1)).toEqual({
        status: "working",
        statusLabel: LABEL,
        statusAt: isoOf(T0),
      });
      expect(statusFields(readRow(sql, a), refresh + TTL)).toEqual({
        status: "idle",
        statusAt: isoOf(refresh + TTL),
      });
    }));

  it("a coalesced (pending) update also refreshes the TTL", () =>
    onRow((sql, a) => {
      applyStatus(sql, a, { state: "working" }, T0);
      expect(
        applyStatus(sql, a, { state: "working", label: "next" }, T0 + 1000),
      ).toEqual({ applied: false, due: T0 + STATUS_WINDOW_MS });
      expect(readRow(sql, a).statusSeenAt).toBe(T0 + 1000);
    }));

  it("re-saying working after it expired starts a new busy span", () =>
    onRow((sql, a) => {
      applyStatus(sql, a, { state: "working", label: LABEL }, T0);
      const again = T0 + TTL + 5;
      expect(
        applyStatus(sql, a, { state: "working", label: LABEL }, again),
      ).toEqual({ applied: true, due: null });
      expect(statusFields(readRow(sql, a), again)).toEqual({
        status: "working",
        statusLabel: LABEL,
        statusAt: isoOf(again),
      });
    }));

  it("an explicit idle clears the working label at once", () =>
    onRow((sql, a) => {
      applyStatus(sql, a, { state: "working", label: LABEL }, T0);
      const done = T0 + 2 * 60_000;
      expect(applyStatus(sql, a, { state: "idle" }, done)).toEqual({
        applied: true,
        due: null,
      });
      expect(statusFields(readRow(sql, a), done)).toEqual({
        status: "idle",
        statusAt: isoOf(done),
      });
    }));

  it("a turn-end idle inside the coalescing window applies when due", () =>
    onRow((sql, a) => {
      applyStatus(sql, a, { state: "working", label: LABEL }, T0);
      expect(applyStatus(sql, a, { state: "idle" }, T0 + 1000)).toEqual({
        applied: false,
        due: T0 + STATUS_WINDOW_MS,
      });
      expect(applyDueStatus(sql, T0 + STATUS_WINDOW_MS, 50)).toContainEqual(
        expect.objectContaining({ id: a }),
      );
      expect(statusFields(readRow(sql, a), T0 + STATUS_WINDOW_MS)).toEqual({
        status: "idle",
        statusAt: isoOf(T0 + STATUS_WINDOW_MS),
      });
    }));

  it("clearStatus clears status_seen_at too", () =>
    onRow((sql, a) => {
      applyStatus(sql, a, { state: "working" }, T0);
      clearStatus(sql, [a]);
      expect(readRow(sql, a)).toEqual({
        status: null,
        statusLabel: null,
        statusAt: null,
        statusSeenAt: null,
      });
    }));
});

// --- Over the wire: REST agent list, list_agents roster, busyOf. ---

const CAPS = [
  BUS_CAPS.ids,
  BUS_CAPS.mailbox,
  BUS_CAPS.ackConfirm,
  BUS_CAPS.mailExpiry,
  BUS_CAPS.deliveryMeta,
];

let seq = 0;
const fid = (t: string) => `${t}${++seq}`;

async function connect(): Promise<Daemon> {
  const d = await daemon((await machine()).token, {
    [BUS_MAX_CAPS_HEADER]: String(MAX_CAPS),
  });
  d.send({ ...hello(fid("h")), caps: [...CAPS] } as ClientFrame);
  await waitFor(d, "hello_ok");
  return d;
}

async function register(
  d: Daemon,
  ref: string,
  name: string,
  namespace: string,
): Promise<string> {
  const u = fid("u");
  d.send(up(u, ref, name, namespace));
  expect((await waitForId(d, "agent_ok", u)).bus_name).toBe(name);
  return inOwnerHub(
    (s) =>
      s.storage.sql
        .exec<{ id: string }>(
          "select id from agents where native_ref = ? and live = 1 and namespace = ?",
          ref,
          namespace,
        )
        .one().id,
  );
}

/** A hello round trip, so every frame sent before it has been processed. */
async function barrier(d: Daemon): Promise<void> {
  const h = fid("b");
  d.send({ ...hello(h), caps: [...CAPS] } as ClientFrame);
  while ((await waitFor(d, "hello_ok")).id !== h);
}

function setStatus(d: Daemon, from_ref: string, state: string, label?: string) {
  d.send({
    v: 1,
    id: fid("st"),
    type: "status",
    from_ref,
    state,
    ...(label === undefined ? {} : { label }),
  } as ClientFrame);
}

const restOf = async (agentId: string) =>
  (await (await hubOf()).snapshot()).agents.find((a) => a.id === agentId);

async function rosterRow(
  d: Daemon,
  ref: string,
  name: string,
): Promise<Record<string, unknown> | undefined> {
  const lid = fid("l");
  d.send({ v: 1, id: lid, type: "list", from_ref: ref });
  while ((await waitFor(d, "roster")).id !== lid);
  const raw = d.raw.find(
    (t) => t.includes('"roster"') && t.includes(`"${lid}"`),
  ) as string;
  return (JSON.parse(raw) as { agents: Record<string, unknown>[] }).agents.find(
    (r) => r.bus_name === name,
  );
}

const closeAll = (...ds: Daemon[]) => {
  for (const d of ds)
    try {
      d.close();
    } catch {
      // Already closed.
    }
};

describe("working TTL over the wire (#4138)", () => {
  it("REST and list_agents keep a fresh working status, then show idle with no label", async () => {
    const t0 = Date.now() + 3_600_000;
    const d = await connect();
    const peer = await connect();
    try {
      const n = ns("ttl1");
      const a = await register(d, "w-a", "Worker", n);
      await register(peer, "w-p", "Peer", n);
      await setClock(t0);
      setStatus(d, "w-a", "working", "Wave A running");
      await barrier(d);

      await setClock(t0 + TTL - 1);
      expect(await restOf(a)).toMatchObject({
        status: "working",
        statusLabel: "Wave A running",
        statusAt: isoOf(t0),
      });
      expect(await rosterRow(peer, "w-p", "Worker")).toMatchObject({
        status: "working",
        status_label: "Wave A running",
        status_at: isoOf(t0),
      });

      await setClock(t0 + TTL);
      const rest = await restOf(a);
      expect(rest).toMatchObject({ status: "idle", statusAt: isoOf(t0 + TTL) });
      expect(rest).not.toHaveProperty("statusLabel");
      expect(BusAgentSchema.safeParse(rest).success).toBe(true);
      const row = await rosterRow(peer, "w-p", "Worker");
      expect(row).toMatchObject({ status: "idle", status_at: isoOf(t0 + TTL) });
      expect(row).not.toHaveProperty("status_label");
    } finally {
      closeAll(d, peer);
    }
  });

  it("an identical status frame refreshes the TTL without moving status_at", async () => {
    const t0 = Date.now() + 3_600_000;
    const d = await connect();
    try {
      const n = ns("ttl2");
      const a = await register(d, "w-a", "Worker", n);
      await setClock(t0);
      setStatus(d, "w-a", "working", "long task");
      await barrier(d);
      await setClock(t0 + 10 * 60_000);
      setStatus(d, "w-a", "working", "long task");
      await barrier(d);

      await setClock(t0 + TTL + 60_000);
      expect(await restOf(a)).toMatchObject({
        status: "working",
        statusLabel: "long task",
        statusAt: isoOf(t0),
      });
      await setClock(t0 + 10 * 60_000 + TTL);
      expect((await restOf(a))?.status).toBe("idle");
    } finally {
      closeAll(d);
    }
  });

  it("busyOf gives no busy-since for an expired working status, and keeps it while fresh", async () => {
    const t0 = Date.now() + 3_600_000;
    const d = await connect();
    try {
      const n = ns("ttl3");
      const name = `Busy${newId().slice(0, 6)}`;
      await register(d, "w-a", name, n);
      await setClock(t0);
      setStatus(d, "w-a", "working", "stuck label");
      await barrier(d);
      const hub = await hubOf();
      const lname = name.toLowerCase();

      await setClock(t0 + TTL - 1);
      expect((await hub.busyOf({ names: [name] })).names).toEqual([
        { name: lname, since: t0 },
      ]);
      // Still live on a connected machine (the notice says it will reach it),
      // but no "busy for 4 hr 36 min" from a stale status_at.
      await setClock(t0 + 4 * 3_600_000 + 36 * 60_000);
      expect((await hub.busyOf({ names: [name] })).names).toEqual([
        { name: lname },
      ]);
    } finally {
      closeAll(d);
    }
  });

  it("an active turn (deliver_queued) refreshes an unexpired working status", async () => {
    const t0 = Date.now() + 3_600_000;
    const sender = await connect();
    const recv = await connect();
    try {
      const n = ns("ttl4");
      await register(sender, "s1", "Sender", n);
      const r = await register(recv, "r1", "Recv", n);
      await setClock(t0);
      setStatus(recv, "r1", "working", "in a turn");
      await barrier(recv);

      const turn = t0 + 10 * 60_000;
      await setClock(turn);
      const sid = fid("send");
      sender.send({
        v: 1,
        id: sid,
        type: "send",
        from_ref: "s1",
        to_name: "Recv",
        body: "ping",
      } as ClientFrame);
      const rcpt = await waitForId(sender, "receipt", sid);
      await waitFor(recv, "deliver");
      recv.send({
        v: 1,
        id: fid("dq"),
        type: "deliver_queued",
        msg_id: rcpt.msg_id,
        reason: "active_turn",
      } as ClientFrame);
      await waitFor(sender, "receipt_update");

      const seen = await inOwnerHub(
        (s) =>
          s.storage.sql
            .exec<{ seen: number | null; at: number | null }>(
              "select status_seen_at as seen, status_at as at from agents where id = ?",
              r,
            )
            .one() as { seen: number | null; at: number | null },
      );
      expect(seen).toEqual({ seen: turn, at: t0 });
      await setClock(t0 + TTL + 60_000);
      expect(await restOf(r)).toMatchObject({
        status: "working",
        statusLabel: "in a turn",
        statusAt: isoOf(t0),
      });
    } finally {
      closeAll(sender, recv);
    }
  });
});
