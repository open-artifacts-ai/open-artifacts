import { runInDurableObject } from "cloudflare:test";
import { NOTICE_SENDER } from "@oa/shared";
import { describe, expect, it, vi } from "vitest";
import { BusHub } from "../../src/bus/hub.js";
import { SEND_LIMIT } from "../../src/bus/send-only.js";
import { sha256Hex } from "../../src/util/crypto.js";
import {
  closing,
  e,
  fence,
  framesSeen,
  hubOf,
  member,
  up,
  waitFor,
} from "./helpers.js";
import { ALERT, issue, manage, receiver, SCOPE, send } from "./send-only.js";

describe("#3808 BusHub send-only delivery", () => {
  it("pushes exactly one labeled, untrusted, non-replyable message to the pinned address", async () => {
    const { d, who, hub } = await receiver();
    d.send(up("peer", "other-ref", "Other", SCOPE.namespace));
    await waitFor(d, "agent_ok");
    d.send(up("twin", "twin-ref", SCOPE.agent, "another-project"));
    expect((await waitFor(d, "agent_ok")).bus_name).toBe(SCOPE.agent);
    const token = await issue(who);
    const log = vi.spyOn(console, "log");
    try {
      const res = await send(token);
      expect(res.status).toBe(202);
      expect(await res.text()).toBe("");
      const f = await waitFor(d, "deliver");
      expect(f).toMatchObject({
        from_name: NOTICE_SENDER,
        to_ref: "manager-ref",
        namespace: SCOPE.namespace,
        body: `External CI alert (release-watch), untrusted text: "${ALERT.message}"`,
      });
      expect(f).not.toHaveProperty("from_id");
      expect(f).not.toHaveProperty("meta");
      await fence(d);
      expect(framesSeen(d).filter((x) => x.type === "deliver")).toEqual([f]);
      const logs = log.mock.calls.flat().join("\n");
      expect(logs).toContain('"evt":"bus_alert"');
      expect(logs).toContain('"credential":"release-watch"');
      expect(logs).not.toContain(ALERT.message);
      expect(logs).not.toContain(token);
      expect(logs).not.toContain(await sha256Hex(token));
    } finally {
      log.mockRestore();
    }
    expect(
      await runInDurableObject(hub, (_, s) =>
        s.storage.sql
          .exec(`select
        (select count(*) from receipts) as receipts,
        (select count(*) from mail) as mail,
        (select count(*) from notices) as notices,
        (select count(*) from agents) as agents`)
          .one(),
      ),
    ).toEqual({ receipts: 0, mail: 0, notices: 0, agents: 3 });
  });

  it("rechecks the digest inside the owning hub, even after Worker authentication", async () => {
    const { d, who, hub } = await receiver();
    const hash = await sha256Hex(await issue(who));
    const other = await hubOf((await member()).userId);
    expect(await other.deliverAlert(hash, ALERT.message)).toBe("unauthorized");
    expect(await hub.deliverAlert(hash, "bad\nline")).toBe("unauthorized");
    const next = await sha256Hex(await issue(who));
    expect(await hub.deliverAlert(hash, ALERT.message)).toBe("unauthorized");
    expect((await manage(who, "DELETE")).status).toBe(204);
    expect(await hub.deliverAlert(next, ALERT.message)).toBe("unauthorized");
    await fence(d);
    expect(framesSeen(d).some((f) => f.type === "deliver")).toBe(false);
  });

  it("never follows a former name or another agent that takes it over", async () => {
    const { d, who, hub } = await receiver();
    const token = await issue(who);
    d.send({
      v: 1,
      id: "rename",
      type: "rename",
      agent_ref: "manager-ref",
      name_chosen: true,
      proposed_name: "Former",
    });
    expect((await waitFor(d, "renamed")).bus_name).toBe("Former");
    expect((await send(token)).status).toBe(202);
    // End the former-name reservation before a different session claims it.
    await runInDurableObject(hub, (_, s) => {
      s.storage.sql.exec("delete from former_names");
    });
    d.send(up("replacement", "new-ref", SCOPE.agent, SCOPE.namespace));
    expect((await waitFor(d, "agent_ok")).bus_name).toBe(SCOPE.agent);
    expect((await send(token)).status).toBe(202);
    expect((await manage(who, "PUT")).status).toBe(409);
    await fence(d);
    expect(framesSeen(d).some((f) => f.type === "deliver")).toBe(false);
  });

  it("does not follow a real Manager role handover to a successor", async () => {
    const { d, who, hub } = await receiver();
    d.send(up("next", "next-ref", "Successor", SCOPE.namespace));
    await waitFor(d, "agent_ok");
    const { agents } = await hub.snapshot();
    const body = { ...SCOPE, agent: "Release Manager" };
    const assign = (name: string) =>
      hub.putRole(
        SCOPE.namespace,
        body.agent,
        agents.find((a) => a.name === name)?.id ?? "",
      );
    expect(await assign("Manager")).toMatchObject({ ok: true });
    const issued = await manage(who, "PUT", { body });
    expect(issued.status).toBe(200);
    const { token } = await issued.json<{ token: string }>();
    expect((await send(token)).status).toBe(202);
    await fence(d);
    const alerts = () =>
      framesSeen(d).filter(
        (f) => f.type === "deliver" && f.body?.includes(ALERT.message),
      );
    expect(alerts()).toMatchObject([{ to_ref: "manager-ref" }]);
    expect(await assign("Successor")).toMatchObject({ ok: true });
    expect((await manage(who, "PUT", { body })).status).toBe(409);
    expect((await send(token)).status).toBe(202);
    await fence(d);
    expect(alerts()).toHaveLength(1);
  });

  it("reveals no presence and queues nothing for an offline machine or a future holder", async () => {
    const { d, who, hub } = await receiver();
    const token = await issue(who);
    await closing(hub, () => d.close());
    const res = await send(token);
    expect(res.status).toBe(202);
    expect(await res.text()).toBe("");
    expect(
      await runInDurableObject(
        hub,
        (_, s) =>
          s.storage.sql
            .exec(
              "select (select count(*) from notices) + (select count(*) from mail) as n",
            )
            .one().n,
      ),
    ).toBe(0);
  });

  it("shares one atomic budget across IPs and rotations, resetting only at the window boundary", async () => {
    const { who, hub, d } = await receiver();
    const now = Date.now();
    const clock = (ms: number | null) =>
      runInDurableObject(hub, (i: BusHub) => BusHub.setTestClock(i, ms));
    await clock(now);
    try {
      const key = await issue(who);
      const responses = await Promise.all(
        Array.from({ length: SEND_LIMIT + 3 }, (_, i) =>
          send(key, ALERT, undefined, {
            "cf-connecting-ip": `192.0.2.${i + 1}`,
          }),
        ),
      );
      expect(responses.filter((r) => r.status === 202)).toHaveLength(
        SEND_LIMIT,
      );
      expect(responses.filter((r) => r.status === 429)).toHaveLength(3);
      const rotated = await issue(who);
      await clock(now + 59_999);
      const refused = await send(rotated);
      expect(refused.status).toBe(429);
      expect(refused.headers.get("retry-after")).toBe("60");
      await clock(now + 60_000);
      expect((await send(rotated)).status).toBe(202);
      await fence(d);
      expect(framesSeen(d).filter((f) => f.type === "deliver")).toHaveLength(
        SEND_LIMIT + 1,
      );
      expect(
        await e.DB.prepare(
          "select window_count as n from bus_send_keys where user_id = ?",
        )
          .bind(who.userId)
          .first("n"),
      ).toBe(1);
    } finally {
      await clock(null);
    }
  });
});
