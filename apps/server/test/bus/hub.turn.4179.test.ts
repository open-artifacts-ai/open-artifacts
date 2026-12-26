// #4179: harness turn activity, kept apart from the self-reported status and
// merged on read. Time is a frozen BusHub.setTestClock.
import { runInDurableObject } from "cloudflare:test";
import { WORKING_STATUS_TTL_MS } from "@oa/bus-protocol";
import { afterEach, describe, expect, it } from "vitest";
import { BusHub } from "../../src/bus/hub.js";
import {
  applyStatus,
  applyTurn,
  type StatusCols,
  statusFields,
} from "../../src/bus/status.js";
import { daemon, hubOf, machine, up, waitFor } from "./helpers.js";

const T = Date.parse("2030-01-01T00:00:00Z");
const TTL = WORKING_STATUS_TTL_MS;
const at = (ms: number) => new Date(ms).toISOString();
const inHub = async <R>(fn: (i: BusHub, s: DurableObjectState) => R) =>
  runInDurableObject(await hubOf(), fn);
const setClock = (ms: number | null) =>
  inHub((i) => BusHub.setTestClock(i, ms));

afterEach(async () => {
  await setClock(null);
});

describe("statusFields with turn activity", () => {
  const turn = (state: string, start = T, seen = start): StatusCols => ({
    turnState: state,
    turnAt: start,
    turnSeenAt: seen,
  });
  const self = (status: string, when: number, label?: string): StatusCols => ({
    status,
    statusLabel: label,
    statusAt: when,
    statusSeenAt: when,
  });

  it("shows a turn with no self-report", () => {
    expect(statusFields(turn("working"), T)).toEqual({
      status: "working",
      statusAt: at(T),
    });
    expect(statusFields(turn("idle"), T)).toEqual({
      status: "idle",
      statusAt: at(T),
    });
  });

  it("decays a wedged working turn to idle at the TTL", () => {
    const r = turn("working", T, T + 1000);
    expect(statusFields(r, T + 1000 + TTL - 1).status).toBe("working");
    expect(statusFields(r, T + 1000 + TTL)).toEqual({
      status: "idle",
      statusAt: at(T + 1000 + TTL),
    });
  });

  it("an ended turn ends an earlier self-reported working, keeping its note", () => {
    const r = { ...self("working", T, "on #4179"), ...turn("idle", T + 5) };
    expect(statusFields(r, T + 10)).toEqual({
      status: "idle",
      statusLabel: "on #4179",
      statusAt: at(T + 5),
    });
    // The finished work's note goes with its TTL.
    expect(statusFields(r, T + TTL)).not.toHaveProperty("statusLabel");
  });

  it("a later self-report wins over an ended turn", () => {
    const r = { ...turn("idle"), ...self("working", T + 5, "ci") };
    expect(statusFields(r, T + 10)).toMatchObject({
      status: "working",
      statusLabel: "ci",
    });
  });

  it("an idle note stays through turns", () => {
    const r = { ...self("idle", T, "parked"), ...turn("working", T + 5) };
    expect(statusFields(r, T + 10)).toMatchObject({
      status: "working",
      statusLabel: "parked",
    });
  });

  it.each(["blocked", "waiting_on_owner"])("%s always stands", (status) => {
    const r = { ...self(status, T, "n"), ...turn("idle", T + 5) };
    expect(statusFields(r, T + 2 * TTL)).toMatchObject({
      status,
      statusLabel: "n",
    });
  });

  it("a row with no turn data reads as before", () => {
    expect(statusFields(self("working", T, "x"), T + 1)).toEqual({
      status: "working",
      statusLabel: "x",
      statusAt: at(T),
    });
  });
});

describe("agent_turn frames", () => {
  async function agent(caps: string[] | undefined) {
    const d = await daemon((await machine()).token);
    d.send({
      v: 1,
      id: "h",
      type: "hello",
      machine_label: "M",
      client_version: "0.1.0",
      ...(caps ? { caps } : {}),
    });
    await waitFor(d, "hello_ok");
    const ref = `turn-${crypto.randomUUID()}`;
    d.send(up("u", ref, `t${ref.slice(-6)}`, "ns-turn"));
    await waitFor(d, "agent_ok");
    return { d, ref };
  }
  const row = (ref: string) =>
    inHub(
      (_, s) =>
        s.storage.sql
          .exec<StatusCols>(
            "select status, status_label as statusLabel, status_at as statusAt, status_seen_at as statusSeenAt, turn_state as turnState, turn_at as turnAt, turn_seen_at as turnSeenAt from agents where native_ref = ?",
            ref,
          )
          .one() as StatusCols,
    );
  // A list round trip: every frame before it has been handled.
  const settled = async (
    d: Awaited<ReturnType<typeof agent>>["d"],
    ref: string,
  ) => {
    const id = crypto.randomUUID();
    d.send({ v: 1, id, type: "list", from_ref: ref });
    expect((await waitFor(d, "roster")).id).toBe(id);
  };

  it("records turns without writing the self-report, and keeps the start across heartbeats", async () => {
    const { d, ref } = await agent(["turn_state"]);
    await setClock(T);
    d.send({
      v: 1,
      id: "s",
      type: "status",
      from_ref: ref,
      state: "working",
      label: "note",
    });
    d.send({
      v: 1,
      id: "t1",
      type: "agent_turn",
      from_ref: ref,
      state: "working",
    });
    await settled(d, ref);
    await setClock(T + TTL - 1);
    d.send({
      v: 1,
      id: "t2",
      type: "agent_turn",
      from_ref: ref,
      state: "working",
    });
    await settled(d, ref);
    const mid = await row(ref);
    expect(mid).toMatchObject({
      status: "working",
      statusLabel: "note",
      statusSeenAt: T + TTL - 1,
      turnAt: T,
      turnSeenAt: T + TTL - 1,
    });
    // The note lasts as long as the work does.
    expect(statusFields(mid, T + TTL + 1)).toMatchObject({
      status: "working",
      statusLabel: "note",
    });

    await setClock(T + TTL + 5);
    d.send({
      v: 1,
      id: "t3",
      type: "agent_turn",
      from_ref: ref,
      state: "idle",
    });
    await settled(d, ref);
    expect(statusFields(await row(ref), T + TTL + 6)).toMatchObject({
      status: "idle",
      statusLabel: "note",
    });
  });

  it.each([
    ["working", "idle"],
    ["idle", "working"],
  ] as const)(
    "re-saying %s over a newer %s turn applies it",
    async (claim, turn) => {
      const { d, ref } = await agent(["turn_state"]);
      await settled(d, ref);
      const out = await inHub((_, s) => {
        const sql = s.storage.sql;
        const id = sql
          .exec<{ id: string }>(
            "select id from agents where native_ref = ?",
            ref,
          )
          .one().id;
        applyStatus(sql, id, { state: claim, label: "n" }, T);
        applyTurn(sql, id, turn, T + 6000);
        return applyStatus(sql, id, { state: claim, label: "n" }, T + 12_000);
      });
      expect(out).toEqual({ applied: true, due: null });
      expect(statusFields(await row(ref), T + 12_000)).toEqual({
        status: claim,
        statusLabel: "n",
        statusAt: at(T + 12_000),
      });
    },
  );

  it("a re-said state that only moves the start time is still announced", async () => {
    const { d, ref } = await agent(["turn_state"]);
    await settled(d, ref);
    const out = await inHub((_, s) => {
      const sql = s.storage.sql;
      const id = sql
        .exec<{ id: string }>("select id from agents where native_ref = ?", ref)
        .one().id;
      applyStatus(sql, id, { state: "idle" }, T);
      applyTurn(sql, id, "idle", T + 6000);
      return applyStatus(sql, id, { state: "idle" }, T + 12_000);
    });
    expect(out).toEqual({ applied: true, due: null });
  });

  it("refuses agent_turn from a daemon that did not list turn_state", async () => {
    const { d, ref } = await agent(undefined);
    d.send({
      v: 1,
      id: "t",
      type: "agent_turn",
      from_ref: ref,
      state: "working",
    });
    expect(await waitFor(d, "error")).toMatchObject({
      id: "t",
      code: "bad_frame",
    });
    expect((await row(ref)).turnState).toBeNull();
  });
});
