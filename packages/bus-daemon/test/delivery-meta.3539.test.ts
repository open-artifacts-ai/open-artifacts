// #3539: daemon 3-state receipts (active_turn wakeup, offline/away fast-return,
// late-delivery tracking after active_turn), deliver_queued on Codex steer,
// replace_key cap-gated forwarding, and age-stamps across transports. Zero sleeps.
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ADAPTER_CAPS } from "@oa/bus-ipc";
import { BUS_CAPS } from "@oa/bus-protocol";
import { afterEach, describe, expect, it, vi } from "vitest";
import { type AgentRecord, AgentTable } from "../src/agents.ts";
import { TakenWatch } from "../src/codex-taken.ts";
import { createDeliver, type Mail } from "../src/deliver.ts";
import { HUB_ALL_CAPS, HUB_EXTRA_CAPS } from "../src/hub.ts";
import { Receipts, SentStore } from "../src/sent.ts";
import { agyMessageText } from "../src/transports/antigravity.ts";
import { CodexTransport, codexText } from "../src/transports/codex.ts";
import { OpenCodeTransport } from "../src/transports/opencode.ts";
import { PiTransport } from "../src/transports/pi.ts";
import { daemonHarness, stopAll } from "./helpers.ts";

afterEach(stopAll);

const ID = "mmmmmmmmmmmmmmm1";
const BASE = Date.parse("2026-11-30T04:00:00.000Z");

function manualClock() {
  const due = new Set<() => void>();
  return {
    after: (_ms: number, fn: () => void) => {
      due.add(fn);
      return () => due.delete(fn);
    },
    waiting: () => due.size,
    elapse: () => {
      for (const fn of [...due]) {
        due.delete(fn);
        fn();
      }
    },
  };
}

describe("daemon delivery_meta cap and 3-state receipts (#3539)", () => {
  it("lists BUS_CAPS.deliveryMeta in HUB_EXTRA_CAPS (above 16-cap legacy ceiling)", () => {
    expect(HUB_EXTRA_CAPS).toContain(BUS_CAPS.deliveryMeta);
    expect(HUB_ALL_CAPS).toContain(BUS_CAPS.deliveryMeta);
  });

  it("wakes waiting send_message immediately on active_turn receipt_update, then tracks later delivered as late", async () => {
    const clock = manualClock();
    const h = await daemonHarness({
      deliveredWaitMs: 5000,
      deliveredTimer: clock.after,
    });
    const a = await h.adapter("A1", { caps: [ADAPTER_CAPS.mailbox] });
    const reply = a.request({ type: "send", to: "codex-b", body: "ping" });
    const sent = await h.next("send");
    h.toDaemon({
      id: sent.id,
      type: "receipt",
      msg_id: ID,
      state: "pending",
    });
    await vi.waitFor(() => expect(clock.waiting()).toBe(1));

    // Hub pushes active_turn: send_message resolves immediately (no 5s wait!).
    h.toDaemon({
      id: "u-active",
      type: "receipt_update",
      msg_id: ID,
      state: "pending",
      queued: "active_turn",
    });
    await expect(reply).resolves.toMatchObject({
      type: "receipt",
      msg_id: ID,
      state: "pending",
      queued: "active_turn",
    });
    expect(clock.waiting()).toBe(0);

    // Later ack settles delivered -> surfaced as a late notice on the next tool call.
    h.toDaemon({
      id: "u-done",
      type: "receipt_update",
      msg_id: ID,
      state: "delivered",
    });
    await h.quiet();
    const selfRes = await a.request({ type: "self", late: true });
    expect(selfRes).toMatchObject({
      type: "agent",
      late: [expect.stringContaining("was delivered after all.")],
    });
  });

  it("answers offline and away receipts immediately without waiting on the 5s delivered clock", async () => {
    const clock = manualClock();
    const h = await daemonHarness({
      deliveredWaitMs: 5000,
      deliveredTimer: clock.after,
    });
    const a = await h.adapter("A1", { caps: [ADAPTER_CAPS.mailbox] });
    const reply = a.request({ type: "send", to: "peer", body: "offline msg" });
    const sent = await h.next("send");
    h.toDaemon({
      id: sent.id,
      type: "receipt",
      msg_id: ID,
      state: "pending",
      queued: "offline",
      since: "2026-11-30T03:30:00.000Z",
    });
    await expect(reply).resolves.toMatchObject({
      type: "receipt",
      msg_id: ID,
      state: "pending",
      queued: "offline",
      since: "2026-11-30T03:30:00.000Z",
    });
    expect(clock.waiting()).toBe(0);
  });

  it("handles an active_turn update that beats the receipt without overwriting a final delivered update", async () => {
    const store = new SentStore();
    const clock = manualClock();
    const receipts = new Receipts(store, { after: clock.after });
    receipts.sending(
      {
        v: 1,
        id: "f1",
        type: "send",
        from_ref: "r1",
        to_name: "peer",
        body: "hi",
      },
      "ns",
      false,
    );
    // active_turn arrives before receipt.
    receipts.update({ msg_id: ID, state: "pending", queued: "active_turn" });
    // receipt arrives -> waiting tool call resolves immediately with active_turn.
    receipts.receipt({ id: "f1", msg_id: ID, state: "pending" }, true);
    await expect(receipts.final(ID, 5000)).resolves.toMatchObject({
      msg_id: ID,
      state: "pending",
      queued: "active_turn",
    });
    // Later delivered still records as late.
    receipts.update({ msg_id: ID, state: "delivered" });
    expect(store.isDelivered(ID)).toBe(true);
    expect(store.lateFor("r1")).toHaveLength(1);
  });

  it("forwards replace_key to hubs advertising delivery_meta and omits it on older hubs", async () => {
    // 1. Hub advertising delivery_meta: replace_key forwarded.
    const hNew = await daemonHarness();
    const helloNew = await hNew.next("hello");
    hNew.toDaemon({
      id: helloNew.id,
      type: "hello_ok",
      machine_id: "mmmmmmmmmmmmmmm1",
      machine_label: "laptop",
      server_version: "1.0.0",
      caps: [BUS_CAPS.ids, BUS_CAPS.mailbox, BUS_CAPS.deliveryMeta],
    });
    await hNew.quiet();
    const aNew = await hNew.adapter("New1", { caps: [ADAPTER_CAPS.mailbox] });
    const rNew = aNew.request({
      type: "send",
      to: "peer",
      body: "v1",
      replace_key: "pr-3541",
    });
    const sentNew = await hNew.next("send");
    expect(sentNew).toMatchObject({ replace_key: "pr-3541" });
    hNew.toDaemon({
      id: sentNew.id,
      type: "receipt",
      msg_id: ID,
      state: "pending",
      queued: "offline",
    });
    await rNew;

    // 2. Older hub without delivery_meta: replace_key omitted so strict hub still accepts send.
    const hOld = await daemonHarness();
    const helloOld = await hOld.next("hello");
    hOld.toDaemon({
      id: helloOld.id,
      type: "hello_ok",
      machine_id: "mmmmmmmmmmmmmmm1",
      machine_label: "laptop",
      server_version: "1.0.0",
      caps: [BUS_CAPS.ids, BUS_CAPS.mailbox],
    });
    await hOld.quiet();
    const aOld = await hOld.adapter("Old1", { caps: [ADAPTER_CAPS.mailbox] });
    const rOld = aOld.request({
      type: "send",
      to: "peer",
      body: "v1",
      replace_key: "pr-3541",
    });
    const sentOld = await hOld.next("send");
    expect(sentOld).not.toHaveProperty("replace_key");
    hOld.toDaemon({
      id: sentOld.id,
      type: "receipt",
      msg_id: ID,
      state: "pending",
      queued: "offline",
    });
    await rOld;
  });

  it("Codex steer sends deliver_queued (active_turn) when hub supports delivery_meta", async () => {
    const dir = mkdtempSync(join(tmpdir(), "oa-cx-3539-"));
    const taken = new TakenWatch({
      home: dir,
      file: join(dir, "taken.json"),
      onTaken: () => true,
    });
    const codex = new CodexTransport({
      steer: vi.fn(async () => "steered" as const),
      resolve: () => undefined,
      run: vi.fn(),
      home: dir,
      wakes: async () => true,
      taken,
    });
    const agents = new AgentTable();
    const rec: AgentRecord = {
      ref: "019d0000-0000-7000-8000-000000000001",
      kind: "codex",
      pid: process.pid,
      cwd: dir,
      proposedName: "cx",
      busName: "cx",
      namespace: "ns",
      global: false,
      live: true,
    };
    agents.up(rec);

    const hubFrames: unknown[] = [];
    const delivery = createDeliver({
      agents,
      hub: {
        send: (f) => {
          hubFrames.push(f);
          return true;
        },
      },
      canDeliverQueued: () => true,
      transports: { codex: (a, m) => codex.deliver(a, m) },
      onClosed: () => {},
    });

    await delivery.deliver({
      v: 1,
      id: "d1",
      type: "deliver",
      msg_id: ID,
      to_ref: rec.ref,
      from_name: "sender",
      namespace: "ns",
      body: "heads up",
      sent_at: new Date(BASE).toISOString(),
    });
    expect(hubFrames).toContainEqual(
      expect.objectContaining({
        type: "deliver_queued",
        msg_id: ID,
        reason: "active_turn",
      }),
    );
  });

  it("injects [sent Xm ago] age-stamp across Codex, Agy, OpenCode, and passes sent_at to Pi", async () => {
    const rec: AgentRecord = {
      ref: "r1",
      kind: "codex",
      pid: process.pid,
      cwd: "/tmp",
      proposedName: "peer",
      busName: "peer",
      namespace: "ns",
      global: false,
      live: true,
    };
    const staleMail: Mail = {
      msg_id: ID,
      from_name: "alice",
      namespace: "ns",
      body: "old update",
      sentAt: BASE,
    };
    const now = BASE + 22 * 60_000;
    expect(codexText(rec, staleMail, now)).toContain(
      "Message from alice to you (peer) [sent 22m ago].",
    );
    expect(codexText(rec, staleMail, BASE + 30_000)).not.toContain("[sent ");
    expect(agyMessageText(rec, staleMail, now)).toContain(
      "Message from alice to you (peer) [sent 22m ago].",
    );

    // OpenCode passes sentAt + now into prompt text.
    const prompts: string[] = [];
    const oc = new OpenCodeTransport({
      openSessions: () => new Set(["r1"]),
      spawn: async (_cmd, args) => {
        const dataIdx = args.indexOf("--data");
        prompts.push(JSON.parse(args[dataIdx + 1]).text);
        return { code: 0, stdout: "", stderr: "" };
      },
      now: () => now,
    });
    await oc.deliver({ ...rec, kind: "opencode" }, staleMail);
    expect(prompts[0]).toContain(
      "Message from alice to you (peer) [sent 22m ago].",
    );

    // Pi forwards sent_at on the IPC Deliver frame.
    const pushed: unknown[] = [];
    const pi = new PiTransport({
      push: (_ref, frame) => {
        pushed.push(frame);
        return true;
      },
    });
    const p = pi.deliver({ ...rec, kind: "pi" }, staleMail);
    expect(pushed[0]).toMatchObject({
      type: "deliver",
      msg_id: ID,
      sent_at: new Date(BASE).toISOString(),
    });
    pi.acked(ID, "r1");
    await expect(p).resolves.toEqual({ ok: true });
  });
});
