// #3582: BusHub alarm hot-loop regressions (receipt retention high-water mark,
// held_at/mail predicate parity, and notice sweep pacing).
import { runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { BUS_CAPS, LIMITS, newId } from "@oa/bus-protocol";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  AUTHZ_AT_HEADER,
  BusHub,
  CONNECT_DO_PATH,
  MACHINE_ID_HEADER,
  MACHINE_LABEL_HEADER,
  OWNER_ORG_ID,
} from "../../src/bus/hub.js";
import { e, hello, ns, trackSocket, up } from "./helpers.js";

afterEach(() => vi.restoreAllMocks());

const HOUR = 3_600_000;
const RETAIN_MS = 24 * HOUR;

type BusHubStub = DurableObjectStub<BusHub>;
const busNs = () => e.BUS_HUB as DurableObjectNamespace<BusHub>;
const freshHub = (): BusHubStub =>
  busNs().get(busNs().newUniqueId()) as unknown as BusHubStub;
const stubOf = (h: BusHubStub) => h as unknown as DurableObjectStub<BusHub>;
const inHub = <R>(h: BusHubStub, fn: (i: BusHub, s: DurableObjectState) => R) =>
  runInDurableObject(stubOf(h), (i: BusHub, s) => fn(i, s));
const clock = (h: BusHubStub, ms: number | null) =>
  inHub(h, (i) => BusHub.setTestClock(i, ms));
const alarmOnce = (h: BusHubStub) => runDurableObjectAlarm(stubOf(h));
const getAlarm = (h: BusHubStub) => inHub(h, (_, s) => s.storage.getAlarm());
const count = (h: BusHubStub, q: string, ...b: (string | number | null)[]) =>
  inHub(
    h,
    (_, s) =>
      (s.storage.sql.exec<{ n: number | null }>(q, ...b).one()?.n ??
        0) as number,
  );

async function seedLiveAgent(h: BusHubStub, now: number): Promise<string> {
  const machineId = newId();
  const agentId = newId();
  await inHub(h, (_, s) => {
    s.storage.sql.exec(
      "insert into machines (id, org_id, label, created_at) values (?, ?, 'm1', ?)",
      machineId,
      OWNER_ORG_ID,
      now,
    );
    s.storage.sql.exec(
      `insert into agents (id, org_id, namespace, name, kind, machine_id, native_ref, global, live, updated_at, session_started_at, session_start_rowid)
       values (?, ?, ?, 'a1', 'claude-code', ?, 'ref-1', 0, 1, ?, ?, 0)`,
      agentId,
      OWNER_ORG_ID,
      ns("alarm3582"),
      machineId,
      now,
      now,
    );
  });
  return agentId;
}

describe("BusHub alarm loop regressions (#3582)", () => {
  it("notified_at retention: preserves the newest receipt without re-arming an immediate alarm", async () => {
    const h = freshHub();
    const t0 = Date.now();
    await clock(h, t0);
    const agentId = await seedLiveAgent(h, t0);

    await inHub(h, (_, s) => {
      for (let i = 0; i < 3; i++) {
        s.storage.sql.exec(
          `insert into receipts (id, org_id, namespace, to_agent, to_name, from_agent, from_name, state, size, created_at, expires_at, final_at, notified_at)
           values (?, ?, 'seed', ?, 'to', 'nobody', 'from', 'delivered', 1, ?, ?, ?, ?)`,
          newId(),
          OWNER_ORG_ID,
          agentId,
          t0,
          t0 + HOUR,
          t0 + 10,
          t0 + 20 + i,
        );
      }
    });
    const max0 = await count(h, "select max(rowid) as n from receipts");

    // Advance past retention window and fire the alarm once.
    const t1 = t0 + 48 * HOUR;
    await clock(h, t1);
    await inHub(h, (_, s) => s.storage.setAlarm(Date.now() + HOUR));
    expect(await alarmOnce(h)).toBe(true);

    // Older two receipts deleted; newest receipt retained to protect max(rowid).
    expect(await count(h, "select count(*) as n from receipts")).toBe(1);
    expect(await count(h, "select max(rowid) as n from receipts")).toBe(max0);
    // Critical: NO follow-up alarm scheduled for the protected newest receipt.
    expect(await getAlarm(h)).toBeNull();
    expect(await alarmOnce(h)).toBe(false);
  });

  it("final_at retention (notified_at is null): preserves the newest receipt without re-arming", async () => {
    const h = freshHub();
    const t0 = Date.now();
    await clock(h, t0);
    const agentId = await seedLiveAgent(h, t0);

    await inHub(h, (_, s) => {
      for (let i = 0; i < 3; i++) {
        s.storage.sql.exec(
          `insert into receipts (id, org_id, namespace, to_agent, to_name, from_agent, from_name, state, size, created_at, expires_at, final_at, notified_at)
           values (?, ?, 'seed', ?, 'to', 'nobody', 'from', 'delivered', 1, ?, ?, ?, null)`,
          newId(),
          OWNER_ORG_ID,
          agentId,
          t0,
          t0 + HOUR,
          t0 + 10 + i,
        );
      }
    });
    const max0 = await count(h, "select max(rowid) as n from receipts");

    const t1 = t0 + 48 * HOUR;
    await clock(h, t1);
    await inHub(h, (_, s) => s.storage.setAlarm(Date.now() + HOUR));
    expect(await alarmOnce(h)).toBe(true);

    expect(await count(h, "select count(*) as n from receipts")).toBe(1);
    expect(await count(h, "select max(rowid) as n from receipts")).toBe(max0);
    expect(await getAlarm(h)).toBeNull();
    expect(await alarmOnce(h)).toBe(false);
  });

  it("skips an expired newest receipt when scheduling the deadline for an older receipt, and deletes on the first firing (+1 ms)", async () => {
    const h = freshHub();
    // Future wall clock so workerd never auto-fires alarms in the background.
    const t0 = Date.now() + 2 * HOUR;
    await clock(h, t0);
    const agentId = await seedLiveAgent(h, t0);

    const olderNotifiedAt = t0 + 10 * HOUR;
    const newestNotifiedAt = t0 - 30 * HOUR; // older timestamp, but higher rowid!
    await inHub(h, (_, s) => {
      // rowid 1: deletable older receipt with future retention expiry
      s.storage.sql.exec(
        `insert into receipts (id, org_id, namespace, to_agent, to_name, from_agent, from_name, state, size, created_at, expires_at, final_at, notified_at)
         values (?, ?, 'seed', ?, 'to', 'nobody', 'from', 'delivered', 1, ?, ?, ?, ?)`,
        newId(),
        OWNER_ORG_ID,
        agentId,
        t0,
        t0 + HOUR,
        olderNotifiedAt,
        olderNotifiedAt,
      );
      // rowid 2: newest receipt (protected), already past RETAIN_MS
      s.storage.sql.exec(
        `insert into receipts (id, org_id, namespace, to_agent, to_name, from_agent, from_name, state, size, created_at, expires_at, final_at, notified_at)
         values (?, ?, 'seed', ?, 'to', 'nobody', 'from', 'delivered', 1, ?, ?, ?, ?)`,
        newId(),
        OWNER_ORG_ID,
        agentId,
        newestNotifiedAt,
        newestNotifiedAt + HOUR,
        newestNotifiedAt,
        newestNotifiedAt,
      );
    });

    await inHub(h, (_, s) => s.storage.setAlarm(Date.now() + HOUR));
    expect(await alarmOnce(h)).toBe(true);

    // Must schedule for rowid 1's retention end (+1 ms for strict `<`), NOT now + 1.
    const nextAt = await getAlarm(h);
    expect(nextAt).toBe(olderNotifiedAt + RETAIN_MS + 1);

    // Fire at exact scheduled time: rowid 1 is deleted in one shot, no alarm remains.
    await clock(h, nextAt as number);
    expect(await alarmOnce(h)).toBe(true);
    expect(await count(h, "select count(*) as n from receipts")).toBe(1);
    expect(await getAlarm(h)).toBeNull();
  });

  it("purges > BATCH deletable older receipts in bounded steps and stops once only the newest remains", async () => {
    const h = freshHub();
    const t0 = Date.now();
    await clock(h, t0);
    const agentId = await seedLiveAgent(h, t0);

    const total = 65; // > BATCH (50)
    await inHub(h, (_, s) => {
      for (let i = 0; i < total; i++) {
        s.storage.sql.exec(
          `insert into receipts (id, org_id, namespace, to_agent, to_name, from_agent, from_name, state, size, created_at, expires_at, final_at, notified_at)
           values (?, ?, 'seed', ?, 'to', 'nobody', 'from', 'delivered', 1, ?, ?, ?, ?)`,
          newId(),
          OWNER_ORG_ID,
          agentId,
          t0,
          t0 + HOUR,
          t0 + i,
          t0 + i,
        );
      }
    });
    const max0 = await count(h, "select max(rowid) as n from receipts");

    const t1 = t0 + 48 * HOUR;
    await clock(h, t1);
    await inHub(h, (_, s) => s.storage.setAlarm(Date.now() + HOUR));

    // Pass 1 deletes first BATCH (50), leaves 15, schedules immediate continuation.
    expect(await alarmOnce(h)).toBe(true);
    expect(await count(h, "select count(*) as n from receipts")).toBe(15);
    expect(await getAlarm(h)).toBe(t1 + 1);

    // Pass 2 deletes remaining 14, leaves only the newest row, clears alarm.
    await clock(h, t1 + 1);
    expect(await alarmOnce(h)).toBe(true);
    expect(await count(h, "select count(*) as n from receipts")).toBe(1);
    expect(await count(h, "select max(rowid) as n from receipts")).toBe(max0);
    expect(await getAlarm(h)).toBeNull();
    expect(await alarmOnce(h)).toBe(false);
  });

  it("does not hot-loop on a pending receipt that has both a stale held_at and a persisted mail row", async () => {
    const h = freshHub();
    const t0 = Date.now() + 2 * HOUR;
    await clock(h, t0);
    const agentId = await seedLiveAgent(h, t0);
    const msgId = newId();
    const expiresAt = t0 + 6 * HOUR;

    await inHub(h, (_, s) => {
      s.storage.sql.exec(
        `insert into receipts (id, org_id, namespace, to_agent, to_name, from_agent, from_name, state, size, created_at, expires_at, held_at)
         values (?, ?, 'seed', ?, 'to', 'nobody', 'from', 'pending', 5, ?, ?, ?)`,
        msgId,
        OWNER_ORG_ID,
        agentId,
        t0,
        expiresAt,
        t0 - LIMITS.ackTimeoutMs - 10_000,
      );
      s.storage.sql.exec(
        `insert into mail (id, org_id, to_agent, body, created_at, expires_at)
         values (?, ?, ?, 'hello', ?, ?)`,
        msgId,
        OWNER_ORG_ID,
        agentId,
        t0,
        expiresAt,
      );
    });

    await inHub(h, (_, s) => s.storage.setAlarm(Date.now() + HOUR));
    expect(await alarmOnce(h)).toBe(true);
    // Must schedule for expiresAt, NOT now + 1!
    expect(await getAlarm(h)).toBe(expiresAt);
  });

  it("respects NOTICE_PACE_MS after a paced alarm sweep instead of clamping to now + 1", async () => {
    const h = freshHub();
    const t0 = Date.now() + 2 * HOUR;
    await clock(h, t0);
    const n = ns("pace3582");
    const mId = newId();

    // Connect a live notice-capable daemon and register an agent.
    const res = await h.fetch(
      new Request(`http://hub${CONNECT_DO_PATH}`, {
        headers: {
          Upgrade: "websocket",
          [MACHINE_ID_HEADER]: mId,
          [MACHINE_LABEL_HEADER]: "m1",
          [AUTHZ_AT_HEADER]: String(t0),
        },
      }),
    );
    const ws = res.webSocket as WebSocket;
    ws.accept();
    trackSocket(ws);
    const waitMsg = (wantType: string) =>
      new Promise<void>((resolve) => {
        const handler = (ev: MessageEvent) => {
          const text = String(ev.data);
          if (text.includes(`"type":"${wantType}"`)) {
            ws.removeEventListener("message", handler);
            resolve();
          }
        };
        ws.addEventListener("message", handler);
      });
    const helloDone = waitMsg("hello_ok");
    ws.send(JSON.stringify({ ...hello(newId()), caps: [BUS_CAPS.follow] }));
    await helloDone;
    const upDone = waitMsg("agent_ok");
    ws.send(JSON.stringify(up(newId(), "ref-pace", "alice", n)));
    await upDone;

    // Seed 25 due unparked notices (> NOTICE_FLUSH_BATCH = 10).
    await inHub(h, (_, s) => {
      for (let i = 0; i < 25; i++) {
        s.storage.sql.exec(
          `insert into notices (to_ns, to_lname, ckey, id, text, not_before, expires_at, parked)
           values (?, 'alice', ?, ?, ?, ?, ?, 0)`,
          n,
          `k-${i}`,
          newId(),
          `notice ${i}`,
          t0 - 10,
          t0 + HOUR,
        );
      }
    });

    await inHub(h, (_, s) => s.storage.setAlarm(Date.now() + HOUR));
    expect(await alarmOnce(h)).toBe(true);

    // 10 sent, 15 remain -> next alarm must be paced at t0 + 2000 (NOTICE_PACE_MS), NOT t0 + 1!
    expect(await count(h, "select count(*) as n from notices")).toBe(15);
    expect(await getAlarm(h)).toBe(t0 + 2000);
    ws.close();
  });

  it("cold wake (#armOnWake) does not arm an alarm when only a protected newest unnotified receipt exists", async () => {
    const h = freshHub();
    const past = Date.now() - 48 * HOUR;

    await inHub(h, async (_, s) => {
      s.storage.sql.exec(
        `insert into receipts (id, org_id, namespace, to_agent, to_name, from_agent, from_name, state, size, created_at, expires_at, final_at, notified_at)
         values (?, ?, 'seed', 'a1', 'to', 'nobody', 'from', 'delivered', 1, ?, ?, ?, null)`,
        newId(),
        OWNER_ORG_ID,
        past,
        past + HOUR,
        past + 10,
      );
      await s.storage.deleteAlarm();
      new BusHub(s, e);
      // Wait for the constructor's blockConcurrencyWhile(#armOnWake) to settle.
      await s.blockConcurrencyWhile(async () => {});
    });

    expect(await getAlarm(h)).toBeNull();
  });
});
