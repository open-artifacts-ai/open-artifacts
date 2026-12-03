// #3539: BusHub delivery_meta cap: deliver_queued -> active_turn receipt_update,
// deliver.sent_at timestamps (live + flushed), and send.replace_key superseding.
// Zero sleeps; uses BusHub.setTestClock and direct frame signals.
import { runInDurableObject } from "cloudflare:test";
import {
  BUS_CAPS,
  BUS_MAX_CAPS_HEADER,
  type ClientFrame,
  MAILBOX_PENDING_CAP,
  MAX_CAPS,
} from "@oa/bus-protocol";
import { describe, expect, it } from "vitest";
import { BusHub } from "../../src/bus/hub.js";
import {
  daemon,
  hello,
  hubOf,
  machine,
  member,
  ns,
  up,
  waitFor,
  waitForId,
} from "./helpers.js";

const DELIVERY_CAPS = [
  BUS_CAPS.ids,
  BUS_CAPS.mailbox,
  BUS_CAPS.ackConfirm,
  BUS_CAPS.mailExpiry,
  BUS_CAPS.deliveryMeta,
];

async function connectWithCaps(
  token: string,
  caps: readonly string[],
  id = "h1",
) {
  const d = await daemon(token, { [BUS_MAX_CAPS_HEADER]: String(MAX_CAPS) });
  d.send({ ...hello(id), caps: [...caps] } as ClientFrame);
  const ok = await waitFor(d, "hello_ok");
  return { d, ok };
}

describe("BusHub delivery_meta (#3539)", () => {
  it("negotiates BUS_CAPS.deliveryMeta only when requested", async () => {
    const m = await member();
    const mNew = await machine("New", m.userId);
    const { ok: okNew } = await connectWithCaps(mNew.token, DELIVERY_CAPS);
    expect(okNew.caps).toContain(BUS_CAPS.deliveryMeta);

    const mOld = await machine("Old", m.userId);
    const { ok: okOld } = await connectWithCaps(mOld.token, [
      BUS_CAPS.ids,
      BUS_CAPS.mailbox,
    ]);
    expect(okOld.caps).not.toContain(BUS_CAPS.deliveryMeta);
  });

  it("relays deliver_queued (active_turn) to capable sender without settling, then ack settles delivered", async () => {
    const m = await member();
    const space = ns("active-turn");
    const mSender = await machine("Sender", m.userId);
    const mRecv = await machine("Recv", m.userId);
    const mOther = await machine("Other", m.userId);
    const { d: sender } = await connectWithCaps(mSender.token, DELIVERY_CAPS);
    const { d: recv } = await connectWithCaps(mRecv.token, DELIVERY_CAPS);
    const { d: other } = await connectWithCaps(mOther.token, DELIVERY_CAPS);

    sender.send(up("u1", "s1", "Sender", space));
    await waitForId(sender, "agent_ok", "u1");
    recv.send(up("u2", "r1", "CodexRecv", space));
    await waitForId(recv, "agent_ok", "u2");

    sender.send({
      v: 1,
      id: "send1",
      type: "send",
      from_ref: "s1",
      to_name: "CodexRecv",
      body: "status check",
    });
    const rcpt = await waitForId(sender, "receipt", "send1");
    expect(rcpt.state).toBe("pending");
    expect(rcpt.queued).toBeUndefined();

    const del = await waitFor(recv, "deliver");
    expect(del.msg_id).toBe(rcpt.msg_id);
    expect(del.sent_at).toBeDefined();

    // Another machine trying to forge deliver_queued is ignored.
    other.send({
      v: 1,
      id: "spoof1",
      type: "deliver_queued",
      msg_id: rcpt.msg_id,
      reason: "active_turn",
    });

    // Real recipient reports active_turn.
    recv.send({
      v: 1,
      id: "dq1",
      type: "deliver_queued",
      msg_id: rcpt.msg_id,
      reason: "active_turn",
    });
    const activeUpd = await waitFor(sender, "receipt_update");
    expect(activeUpd).toMatchObject({
      msg_id: rcpt.msg_id,
      state: "pending",
      queued: "active_turn",
    });

    // Receipt stays pending; subsequent ack still settles delivered!
    recv.send({ v: 1, id: "ack1", type: "ack", msg_id: rcpt.msg_id });
    const acked = await waitForId(recv, "acked", "ack1");
    expect(acked).toMatchObject({ type: "acked", msg_id: rcpt.msg_id });
    const doneUpd = await waitFor(sender, "receipt_update");
    expect(doneUpd).toMatchObject({
      msg_id: rcpt.msg_id,
      state: "delivered",
    });
  });

  it("does not send active_turn receipt_update or deliver.sent_at to sockets without delivery_meta", async () => {
    const m = await member();
    const space = ns("legacy-gate");
    const mOldSender = await machine("OldSender", m.userId);
    const mOldRecv = await machine("OldRecv", m.userId);
    const { d: sender } = await connectWithCaps(mOldSender.token, [
      BUS_CAPS.ids,
      BUS_CAPS.mailbox,
    ]);
    const { d: recv } = await connectWithCaps(mOldRecv.token, [
      BUS_CAPS.ids,
      BUS_CAPS.mailbox,
      BUS_CAPS.ackConfirm,
    ]);

    sender.send(up("u1", "s1", "OldSender", space));
    await waitForId(sender, "agent_ok", "u1");
    recv.send(up("u2", "r1", "OldRecv", space));
    await waitForId(recv, "agent_ok", "u2");

    sender.send({
      v: 1,
      id: "send1",
      type: "send",
      from_ref: "s1",
      to_name: "OldRecv",
      body: "legacy mail",
    });
    const rcpt = await waitForId(sender, "receipt", "send1");
    const del = await waitFor(recv, "deliver");
    // Older recipient without delivery_meta does NOT get sent_at.
    expect(del.sent_at).toBeUndefined();

    // Even if deliver_queued arrives, an older sender does NOT receive queued: "active_turn".
    recv.send({
      v: 1,
      id: "dq1",
      type: "deliver_queued",
      msg_id: rcpt.msg_id,
      reason: "active_turn",
    });
    // Ack right after: sender's very next receipt_update must be delivered (not pending/active_turn).
    recv.send({ v: 1, id: "ack1", type: "ack", msg_id: rcpt.msg_id });
    await waitForId(recv, "acked", "ack1");
    const upd = await waitFor(sender, "receipt_update");
    expect(upd.state).toBe("delivered");
    expect(upd.queued).toBeUndefined();
  });

  it("preserves original created_at as deliver.sent_at when queued mail flushes later", async () => {
    const m = await member();
    const hub = await hubOf(m.userId);
    const space = ns("sent-at-flush");
    const T0 = Date.parse("2026-11-30T03:00:00.000Z");
    const T1 = T0 + 22 * 60_000;

    await runInDurableObject(hub, (h) => BusHub.setTestClock(h, T0));
    try {
      const mSender = await machine("Sender", m.userId);
      const mRecv = await machine("Recv", m.userId);
      const { d: sender } = await connectWithCaps(mSender.token, DELIVERY_CAPS);
      const { d: recv1 } = await connectWithCaps(mRecv.token, DELIVERY_CAPS);

      sender.send(up("u1", "s1", "Sender", space));
      await waitForId(sender, "agent_ok", "u1");
      recv1.send(up("u2", "r1", "Recv", space));
      await waitForId(recv1, "agent_ok", "u2");

      // Recipient disconnects (becomes offline) before send.
      recv1.close();
      await recv1.closed;

      sender.send({
        v: 1,
        id: "send1",
        type: "send",
        from_ref: "s1",
        to_name: "Recv",
        body: "sent 22m earlier",
      });
      const rcpt = await waitForId(sender, "receipt", "send1");
      expect(rcpt).toMatchObject({
        type: "receipt",
        state: "pending",
        queued: "offline",
      });

      // Advance hub clock by 22 minutes, then reconnect recipient.
      await runInDurableObject(hub, (h) => BusHub.setTestClock(h, T1));
      const { d: recv2 } = await connectWithCaps(mRecv.token, DELIVERY_CAPS);
      recv2.send(up("u3", "r1", "Recv", space));
      const del = await waitFor(recv2, "deliver");
      expect(del.body).toBe("sent 22m earlier");
      expect(del.sent_at).toBe(new Date(T0).toISOString());
    } finally {
      await runInDurableObject(hub, (h) => BusHub.setTestClock(h, null));
    }
  });

  it("supersedes earlier pending mail with the same (from_agent, to_agent, replace_key) without alarming Expired notice", async () => {
    const m = await member();
    const hub = await hubOf(m.userId);
    const space = ns("replace-key");
    const mSender = await machine("Sender", m.userId);
    const mOtherSender = await machine("OtherSender", m.userId);
    const mRecv = await machine("Recv", m.userId);

    const { d: sender } = await connectWithCaps(mSender.token, DELIVERY_CAPS);
    const { d: otherSender } = await connectWithCaps(
      mOtherSender.token,
      DELIVERY_CAPS,
    );
    const { d: recv1 } = await connectWithCaps(mRecv.token, DELIVERY_CAPS);

    sender.send(up("u1", "s1", "Sender", space));
    await waitForId(sender, "agent_ok", "u1");
    otherSender.send(up("u2", "s2", "OtherSender", space));
    await waitForId(otherSender, "agent_ok", "u2");
    recv1.send(up("u3", "r1", "Recv", space));
    await waitForId(recv1, "agent_ok", "u3");

    // Take recipient offline so mail queues.
    recv1.close();
    await recv1.closed;

    // 1. Sender sends keyed update v1.
    sender.send({
      v: 1,
      id: "k1",
      type: "send",
      from_ref: "s1",
      to_name: "Recv",
      replace_key: "pr-3541",
      body: "status v1",
    });
    const r1 = await waitForId(sender, "receipt", "k1");

    // 2. Sender sends a different key (must NOT be superseded).
    sender.send({
      v: 1,
      id: "kother",
      type: "send",
      from_ref: "s1",
      to_name: "Recv",
      replace_key: "pr-9999",
      body: "unrelated key",
    });
    const rOther = await waitForId(sender, "receipt", "kother");

    // 3. Another sender uses the same replace_key (must NOT be superseded).
    otherSender.send({
      v: 1,
      id: "kother-sender",
      type: "send",
      from_ref: "s2",
      to_name: "Recv",
      replace_key: "pr-3541",
      body: "from other sender",
    });
    await waitForId(otherSender, "receipt", "kother-sender");

    // 4. Sender sends keyed update v2 — supersedes v1 only!
    sender.send({
      v: 1,
      id: "k2",
      type: "send",
      from_ref: "s1",
      to_name: "Recv",
      replace_key: "pr-3541",
      body: "status v2",
    });
    const r2 = await waitForId(sender, "receipt", "k2");
    expect(r2.state).toBe("pending");

    // Verify DB state directly: v1 superseded with notified_at set and mail deleted.
    const dbState = await runInDurableObject(hub, (_h, state) => {
      const oldReceipt = state.storage.sql
        .exec<{
          state: string;
          reason: string | null;
          notifiedAt: number | null;
        }>(
          "select state, reason, notified_at as notifiedAt from receipts where id = ?",
          r1.msg_id,
        )
        .toArray()[0];
      const oldMail = state.storage.sql
        .exec<{ id: string }>("select id from mail where id = ?", r1.msg_id)
        .toArray();
      return { oldReceipt, oldMail };
    });
    expect(dbState.oldReceipt?.state).toBe("expired");
    expect(dbState.oldReceipt?.reason).toBe("superseded");
    expect(dbState.oldReceipt?.notifiedAt).not.toBeNull();
    expect(dbState.oldMail).toEqual([]);

    // Reconnect recipient: receives unrelated key, other sender, and v2 — NEVER v1!
    const { d: recv2 } = await connectWithCaps(mRecv.token, DELIVERY_CAPS);
    recv2.send(up("u4", "r1", "Recv", space));
    const delivered = [
      await waitFor(recv2, "deliver"),
      await waitFor(recv2, "deliver"),
      await waitFor(recv2, "deliver"),
    ];
    expect(delivered.map((d) => String(d.body))).toEqual([
      "unrelated key",
      "from other sender",
      "status v2",
    ]);
    for (let i = 0; i < delivered.length; i++) {
      recv2.send({
        v: 1,
        id: `ack-${i}`,
        type: "ack",
        msg_id: delivered[i].msg_id,
      });
      await waitForId(recv2, "acked", `ack-${i}`);
    }

    // Late ack on superseded v1 is a safe no-op that still returns acked.
    recv2.send({ v: 1, id: "ack-old", type: "ack", msg_id: r1.msg_id });
    expect(await waitForId(recv2, "acked", "ack-old")).toMatchObject({
      type: "acked",
      msg_id: r1.msg_id,
    });

    // Sender receives delivered updates for rOther and r2 — NEVER an expired update for r1!
    const uA = await waitFor(sender, "receipt_update");
    const uB = await waitFor(sender, "receipt_update");
    expect([uA, uB].map((u) => [u.msg_id, u.state])).toEqual([
      [rOther.msg_id, "delivered"],
      [r2.msg_id, "delivered"],
    ]);
  });

  it("allows replace_key to supersede even when mailbox is at MAILBOX_PENDING_CAP, and distinguishes replace_key in B14 send_keys", async () => {
    const m = await member();
    const space = ns("replace-cap");
    const mSender = await machine("Sender", m.userId);
    const mRecv = await machine("Recv", m.userId);
    const { d: sender } = await connectWithCaps(mSender.token, DELIVERY_CAPS);
    const { d: recv } = await connectWithCaps(mRecv.token, DELIVERY_CAPS);

    sender.send(up("u1", "s1", "Sender", space));
    await waitForId(sender, "agent_ok", "u1");
    recv.send(up("u2", "r1", "Recv", space));
    await waitForId(recv, "agent_ok", "u2");
    recv.close();
    await recv.closed;

    // Fill mailbox to MAILBOX_PENDING_CAP: first slot has replace_key "slot0".
    sender.send({
      v: 1,
      id: "fill-0",
      type: "send",
      from_ref: "s1",
      to_name: "Recv",
      replace_key: "slot0",
      body: "v1",
    });
    await waitForId(sender, "receipt", "fill-0");
    for (let i = 1; i < MAILBOX_PENDING_CAP; i++) {
      sender.send({
        v: 1,
        id: `fill-${i}`,
        type: "send",
        from_ref: "s1",
        to_name: "Recv",
        body: `m-${i}`,
      });
      await waitForId(sender, "receipt", `fill-${i}`);
    }

    // Non-keyed send is refused mailbox_full.
    sender.send({
      v: 1,
      id: "overflow",
      type: "send",
      from_ref: "s1",
      to_name: "Recv",
      body: "too many",
    });
    expect(await waitForId(sender, "receipt", "overflow")).toMatchObject({
      type: "receipt",
      state: "refused",
      reason: "mailbox_full",
    });

    // Keyed replacement for "slot0" succeeds because it frees its own pending slot!
    sender.send({
      v: 1,
      id: "replace-0",
      type: "send",
      from_ref: "s1",
      to_name: "Recv",
      replace_key: "slot0",
      body: "v2",
    });
    const replaced = await waitForId(sender, "receipt", "replace-0");
    expect(replaced).toMatchObject({ type: "receipt", state: "pending" });

    // B14: reusing frame id "replace-0" with a different replace_key is rejected bad_frame.
    sender.send({
      v: 1,
      id: "replace-0",
      type: "send",
      from_ref: "s1",
      to_name: "Recv",
      replace_key: "other-slot",
      body: "v2",
    });
    expect(await waitForId(sender, "error", "replace-0")).toMatchObject({
      type: "error",
      code: "bad_frame",
    });
  });
});
