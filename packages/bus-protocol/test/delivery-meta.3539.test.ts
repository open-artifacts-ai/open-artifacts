// #3539: delivery_meta capability, deliver_queued frame, active_turn queued receipt,
// deliver.sent_at, and send.replace_key schemas.
import { describe, expect, it } from "vitest";
import { BUS_CAPS } from "../src/caps.ts";
import {
  CLIENT_FRAMES,
  decodeClientFrame,
  decodeServerFrame,
} from "../src/protocol.ts";
import { QueuedReasonSchema, ReplaceKeySchema } from "../src/receipts.ts";

const MID = "7Yb3kQmZ1xRt9PvA";

describe("delivery_meta (#3539)", () => {
  it("exposes BUS_CAPS.deliveryMeta and includes deliver_queued in CLIENT_FRAMES", () => {
    expect(BUS_CAPS.deliveryMeta).toBe("delivery_meta");
    expect(CLIENT_FRAMES).toContain("deliver_queued");
  });

  it("validates ReplaceKeySchema and decodes send with and without replace_key", () => {
    for (const good of ["a", "pr-3541", "ci/build:main_1.2", "k".repeat(64)]) {
      expect(ReplaceKeySchema.safeParse(good).success, good).toBe(true);
      const r = decodeClientFrame(
        JSON.stringify({
          v: 1,
          id: "s1",
          type: "send",
          from_ref: "ref1",
          to_name: "peer",
          body: "hi",
          replace_key: good,
        }),
      );
      expect(r.ok, good).toBe(true);
      if (r.ok && r.frame.type === "send") {
        expect(r.frame.replace_key).toBe(good);
      }
    }
    for (const bad of [
      "",
      "has space",
      "a\nb",
      "k".repeat(65),
      "bad@key",
      123,
    ]) {
      expect(ReplaceKeySchema.safeParse(bad).success, String(bad)).toBe(false);
      const r = decodeClientFrame(
        JSON.stringify({
          v: 1,
          id: "s1",
          type: "send",
          from_ref: "ref1",
          to_name: "peer",
          body: "hi",
          replace_key: bad,
        }),
      );
      expect(r.ok, String(bad)).toBe(false);
    }
    const plain = decodeClientFrame(
      JSON.stringify({
        v: 1,
        id: "s1",
        type: "send",
        from_ref: "ref1",
        to_name: "peer",
        body: "hi",
      }),
    );
    expect(plain.ok).toBe(true);
    if (plain.ok && plain.frame.type === "send") {
      expect(plain.frame.replace_key).toBeUndefined();
    }
  });

  it("decodes deliver_queued client frame and rejects malformed variants", () => {
    const ok = decodeClientFrame(
      JSON.stringify({
        v: 1,
        id: "q1",
        type: "deliver_queued",
        msg_id: MID,
        reason: "active_turn",
      }),
    );
    expect(ok.ok).toBe(true);
    if (ok.ok && ok.frame.type === "deliver_queued") {
      expect(ok.frame.msg_id).toBe(MID);
      expect(ok.frame.reason).toBe("active_turn");
    }
    for (const bad of [
      { v: 1, id: "q1", type: "deliver_queued", msg_id: MID, reason: "away" },
      {
        v: 1,
        id: "q1",
        type: "deliver_queued",
        msg_id: "bad",
        reason: "active_turn",
      },
      {
        v: 1,
        id: "q1",
        type: "deliver_queued",
        msg_id: MID,
        reason: "active_turn",
        extra: 1,
      },
    ]) {
      expect(decodeClientFrame(JSON.stringify(bad)).ok).toBe(false);
    }
  });

  it("decodes receipt_update with pending + queued active_turn", () => {
    expect(QueuedReasonSchema.options).toEqual([
      "away",
      "offline",
      "active_turn",
    ]);
    const ok = decodeServerFrame(
      JSON.stringify({
        v: 1,
        id: "u1",
        type: "receipt_update",
        msg_id: MID,
        state: "pending",
        queued: "active_turn",
      }),
    );
    expect(ok.ok).toBe(true);
    if (ok.ok && ok.frame.type === "receipt_update") {
      expect(ok.frame.state).toBe("pending");
      expect(ok.frame.queued).toBe("active_turn");
    }
  });

  it("decodes deliver with and without sent_at and rejects malformed sent_at", () => {
    const iso = "2026-11-30T03:00:00.000Z";
    const withSent = decodeServerFrame(
      JSON.stringify({
        v: 1,
        id: "d1",
        type: "deliver",
        msg_id: MID,
        to_ref: "s1",
        from_name: "alice",
        namespace: "ns",
        body: "hi",
        sent_at: iso,
      }),
    );
    expect(withSent.ok).toBe(true);
    if (withSent.ok && withSent.frame.type === "deliver") {
      expect(withSent.frame.sent_at).toBe(iso);
    }
    for (const bad of ["not-a-date", "2026-11-30T03:00:00", "", 42, null]) {
      const r = decodeServerFrame(
        JSON.stringify({
          v: 1,
          id: "d1",
          type: "deliver",
          msg_id: MID,
          to_ref: "s1",
          from_name: "alice",
          namespace: "ns",
          body: "hi",
          sent_at: bad,
        }),
      );
      expect(r.ok, String(bad)).toBe(false);
    }
  });
});
