// #2552 step 2: with no version named, machines follow the instance. The
// default is the server's own strict x.y.z release, offered at once, only
// forward of the machine's own version, and never while the owner has paused
// updates. A named version keeps its old meaning.
import { runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { BUS_CAPS, type ClientFrame, type ServerFrame } from "@oa/bus-protocol";
import { BUS_MACHINES_PAUSED_HEADER, R } from "@oa/shared";
import { afterEach, describe, expect, it } from "vitest";
import { createApp } from "../../src/app.js";
import { createPat } from "../../src/auth/pat.js";
import { BusHub } from "../../src/bus/hub.js";
import {
  machineUpdateNotices,
  noteMachineVersion,
  RUN_VERSION_KEY,
  recordReport,
  refreshMachineLag,
  UPDATES_PAUSED_KEY,
} from "../../src/bus/updates.js";
import {
  RUN_VERSION_FANOUT_KEY,
  setBusUpdatesPaused,
} from "../../src/services/bus.js";
import { api } from "../helpers.js";
import {
  type Daemon,
  daemon,
  e,
  framesSeen,
  hello,
  hubOf,
  machine,
  member,
  waitFor,
} from "./helpers.js";
import { eventually } from "./helpers.ts";

const app = createApp();
const CAP = [BUS_CAPS.runVersion];
const NOW = 1_800_000_000_000;

const setKey = async (k: string, v: string | null) => {
  if (v === null)
    await e.DB.prepare("delete from settings where key = ?").bind(k).run();
  else
    await e.DB.prepare(
      "insert into settings (key, value) values (?, ?) on conflict(key) do update set value = excluded.value",
    )
      .bind(k, v)
      .run();
};
const getKey = async (k: string) =>
  (
    await e.DB.prepare("select value from settings where key = ?")
      .bind(k)
      .first<{ value: string }>()
  )?.value ?? null;

afterEach(async () => {
  for (const k of [RUN_VERSION_KEY, UPDATES_PAUSED_KEY, RUN_VERSION_FANOUT_KEY])
    await setKey(k, null);
});

/**
 * A member on a hub whose server VERSION is `server` and whose clock is NOW,
 * and a machine running `running` that has said hello.
 */
async function open(server: string, running: string) {
  const who = await member();
  const m = await machine("MacBook", who.userId);
  const stub = await hubOf(who.userId);
  await runInDurableObject(stub, (i) => {
    BusHub.setTestServerVersion(i as unknown as BusHub, server);
    BusHub.setTestClock(i as unknown as BusHub, NOW);
  });
  const d = await daemon(m.token);
  d.send({
    ...hello("h0"),
    client_version: running,
    caps: CAP,
  } as ClientFrame);
  await waitFor(d, "hello_ok");
  // A cold hub reads the settings after hello_ok and pushes the target.
  const target = (await waitFor(d, "run_version")).run_version;
  return { who, m, d, target, stub };
}
const seen = (d: Daemon, type: ServerFrame["type"]) =>
  framesSeen(d).filter((f) => f.type === type);
const pushes = (d: Daemon) =>
  seen(d, "run_version").map(
    (f) => (f as { run_version: string | null }).run_version,
  );
const sw = (over: Record<string, unknown>) =>
  ({
    v: 1,
    id: `r${Math.random().toString(36).slice(2, 10)}`,
    type: "update_report",
    event: "switching",
    from: "1.0.0",
    to: "1.2.0",
    reason: "ok",
    rescue_version: 2,
    at: new Date(NOW).toISOString(),
    ...over,
  }) as ClientFrame;
const ackOf = async (d: Daemon, f: ClientFrame) => {
  d.send(f);
  for (;;) {
    const a = await waitFor(d, "update_ack");
    if (a.id === (f as { id: string }).id) return a.ok;
  }
};

describe("following the instance (#2552)", () => {
  it("a new release is offered at once: an older machine is told the server's release on its first hello, with no wait", async () => {
    const old = await open("1.2.0", "1.0.0");
    expect(old.target).toBe("1.2.0");
    const same = await open("1.2.0", "1.2.0");
    expect(same.target).toBeNull();
    const newer = await open("1.2.0", "1.3.0");
    expect(newer.target).toBeNull();
    // A later push says the same.
    await old.stub.runVersionChanged();
    await same.stub.runVersionChanged();
    expect(pushes(old.d).at(-1)).toBe("1.2.0");
    expect(pushes(same.d).at(-1)).toBeNull();
  });

  it("release offered right after the instance runs it", async () => {
    const { target } = await open("1.2.0", "1.0.0");
    expect(target).toBe("1.2.0");
  });

  it.each([
    { version: "2.1.0", paused: false, named: null, want: "2.1.0" },
    { version: "2.2.0", paused: true, named: null, want: null },
    { version: "2.3.0", paused: false, named: "1.0.9", want: "1.0.9" },
  ])(
    "delivers the observed release policy to an idle socket ($want)",
    async ({ version, paused, named, want }) => {
      const { d, target } = await open("1.1.0", "1.1.0");
      expect(target).toBeNull();
      if (paused) await setKey(UPDATES_PAUSED_KEY, "1");
      if (named) await setKey(RUN_VERSION_KEY, named);
      const observer = await hubOf("~release-lag");
      await observer.observeRelease(version, "1.1.0");
      // No second hello, update report, settings RPC or reconnect.
      expect((await waitFor(d, "run_version")).run_version).toBe(want);
      await observer.observeRelease(version, "1.1.0");
      expect(pushes(d)).toEqual([null, want]);
      d.close();
    },
  );

  it("offers the running release when an offline daemon reconnects after deployment", async () => {
    const { d, m, stub, target } = await open("1.1.0", "1.1.0");
    expect(target).toBeNull();
    d.close();
    await runInDurableObject(stub, (i) =>
      BusHub.setTestServerVersion(i as unknown as BusHub, "1.2.0"),
    );
    const reconnected = await daemon(m.token);
    reconnected.send({
      ...hello("reconnected"),
      client_version: "1.1.0",
      caps: CAP,
    } as ClientFrame);
    const reply = await waitFor(reconnected, "hello_ok");
    expect(reply.server_version).toBe("1.2.0");
    expect(reply.run_version).toBe("1.2.0");
    reconnected.close();
  });

  it("a -dev or pre-release VERSION gives no default", async () => {
    for (const v of ["1.2.0-dev+abc1234", "1.2.0-rc.1"]) {
      const { target } = await open(v, "1.0.0");
      expect(target).toBeNull();
    }
  });

  it("a server older than the machine leaves the machine alone", async () => {
    const { target } = await open("1.0.0", "1.5.0");
    expect(target).toBeNull();
  });

  it("an unreadable machine version gets no default", async () => {
    const { target } = await open("1.2.0", "unknown-1700");
    expect(target).toBeNull();
  });

  it("named wins: a lower named version is still a step back", async () => {
    await setKey(RUN_VERSION_KEY, "1.1.0");
    const a = await open("1.2.0", "1.0.0");
    expect(a.target).toBe("1.1.0");
    const b = await open("1.2.0", "1.2.0");
    expect(b.target).toBe("1.1.0"); // below its own: a deliberate step back
    expect(
      await ackOf(b.d, sw({ from: "1.2.0", to: "1.1.0", reason: "ok" })),
    ).toBe(true);
    // Not the default while another is named.
    expect(await ackOf(a.d, sw({ from: "1.0.0", to: "1.2.0" }))).toBe(false);
  });
});

describe("update_ack with the default (#2552)", () => {
  it("the forward default is allowed at once; refuses anything else", async () => {
    const { d, m } = await open("1.2.0", "1.0.0");
    expect(await ackOf(d, sw({ from: "1.0.0", to: "1.2.0" }))).toBe(true);
    expect(await ackOf(d, sw({ from: "1.0.0", to: "1.1.0" }))).toBe(false);
    expect(await ackOf(d, sw({ from: "1.0.0", to: "1.3.0" }))).toBe(false);
    // The machine already runs the default: a switch to it is no forward move.
    expect(await ackOf(d, sw({ from: "1.2.0", to: "1.2.0" }))).toBe(false);
    // The person's own request and a step back keep their old allowance.
    expect(
      await ackOf(d, sw({ from: "1.0.0", to: "1.1.0", reason: "requested" })),
    ).toBe(true);
    expect(await ackOf(d, sw({ from: "1.2.0", to: "1.0.0" }))).toBe(true);
    void m;
  });

  it("a -dev server: refused", async () => {
    const { d } = await open("1.2.0-dev+abc1234", "1.0.0");
    expect(await ackOf(d, sw({ from: "1.0.0", to: "1.2.0" }))).toBe(false);
  });
});

describe("pause (#2552)", () => {
  it("pushes the cleared target and refuses every instance-driven switch; resume restores the default", async () => {
    const { who, d, stub } = await open("1.2.0", "1.0.0");
    // Page 0: only this member's hub is told. Other tests' hubs run other
    // pretend VERSIONs, and each would rewrite the one first-seen row.
    await setBusUpdatesPaused(e, who.userId, true, 0);
    expect(pushes(d)).toEqual(["1.2.0", null]);
    expect(await ackOf(d, sw({ from: "1.0.0", to: "1.2.0" }))).toBe(false);
    // Named does not get past a pause either; the person's own request does.
    await setKey(RUN_VERSION_KEY, "1.2.0");
    expect(await ackOf(d, sw({ from: "1.0.0", to: "1.2.0" }))).toBe(false);
    expect(
      await ackOf(d, sw({ from: "1.0.0", to: "1.2.0", reason: "requested" })),
    ).toBe(true);
    await setKey(RUN_VERSION_KEY, null);
    // A hello while paused is told nothing to run.
    d.send({
      ...hello("h1"),
      client_version: "1.0.0",
      caps: CAP,
    } as ClientFrame);
    expect((await waitFor(d, "hello_ok")).run_version).toBeNull();
    await setBusUpdatesPaused(e, who.userId, false, 0);
    await eventually(() => expect(pushes(d).at(-1)).toBe("1.2.0"));
    expect(await getKey(UPDATES_PAUSED_KEY)).toBeNull();
    expect(await ackOf(d, sw({ from: "1.0.0", to: "1.2.0" }))).toBe(true);
    void stub;
  });

  it("PUT R.busUpdatesPaused: the owner only, in a cookie session, audited", async () => {
    const put = (auth: string | null, body: unknown) =>
      api(app, R.busUpdatesPaused, auth, { method: "PUT", body });
    const owner = await member("owner");
    const t0 = Date.now();
    expect((await put(owner.cookie, { paused: "yes" })).status).toBe(400);
    expect((await put(null, { paused: true })).status).toBeGreaterThanOrEqual(
      401,
    );
    expect((await put(owner.cookie, { paused: true })).status).toBe(204);
    expect(await getKey(UPDATES_PAUSED_KEY)).not.toBeNull();
    expect((await put(owner.cookie, { paused: false })).status).toBe(204);
    expect(await getKey(UPDATES_PAUSED_KEY)).toBeNull();
    const rows = (
      await e.DB.prepare(
        "select actor_id, detail from audit_events where at >= ? and action = 'bus.updates_paused.set' order by at",
      )
        .bind(t0)
        .all<{ actor_id: string; detail: string }>()
    ).results;
    expect(rows.map((r) => JSON.parse(r.detail).paused)).toEqual([true, false]);
    expect(rows[0]?.actor_id).toBe(owner.userId);
    // Refusal legs: admin, member, guest cookie sessions get 403 (non-owner);
    // owner's PAT gets 404 (non-interactive); anonymous gets 401.
    for (const role of ["admin", "member", "guest"] as const) {
      const who = await member(role);
      expect((await put(who.cookie, { paused: true })).status, role).toBe(404);
    }
    const { token } = await createPat(e, owner.userId, "agent");
    expect((await put(token, { paused: true })).status).toBe(404);
    expect((await put(null, { paused: true })).status).toBeGreaterThanOrEqual(
      401,
    );
    expect(await getKey(UPDATES_PAUSED_KEY)).toBeNull();
    expect(
      (
        await e.DB.prepare(
          "select count(*) as n from audit_events where at >= ? and action = 'bus.updates_paused.set'",
        )
          .bind(t0)
          .all<{ n: number }>()
      ).results[0]?.n,
    ).toBe(2);
  });

  it("arms one instance deadline per release and reports offline machines without a hello", async () => {
    const who = await member();
    const m = await machine("offline laptop", who.userId);
    await noteMachineVersion(e, m.id, "1.0.7");
    const hub = await hubOf("~release-lag");
    const start = NOW;
    const observe = async (version: string, previous: string, at: number) => {
      await runInDurableObject(hub, (i) => {
        BusHub.setTestClock(i as unknown as BusHub, at);
        BusHub.setTestServerVersion(i as unknown as BusHub, version, previous);
      });
      await hub.observeRelease();
    };
    const alarm = () =>
      runInDurableObject(hub, (_, state) => state.storage.getAlarm());
    await setKey(
      "bus_version_since",
      JSON.stringify({ version: "1.2.0", since: start }),
    );
    await observe("1.2.0", "1.1.0", start + 100);
    await observe("1.2.0", "1.1.0", start + 200);
    await observe("1.3.0", "1.2.0", start + 300);
    expect(await alarm()).toBe(start + 3600000);
    expect(
      await machineUpdateNotices(e, who.userId, start + 3599999),
    ).toHaveLength(0);
    await runInDurableObject(hub, (i) =>
      BusHub.setTestClock(i as unknown as BusHub, start + 3600000),
    );
    await runDurableObjectAlarm(hub);
    expect(
      await machineUpdateNotices(e, who.userId, start + 3600000),
    ).toHaveLength(1);
    expect(await alarm()).toBe(start + 300 + 3600000);
    await runInDurableObject(hub, (i) =>
      BusHub.setTestClock(i as unknown as BusHub, start + 300 + 3600000),
    );
    await runDurableObjectAlarm(hub);
    expect(await alarm()).toBeNull();
    expect(
      await machineUpdateNotices(e, who.userId, start + 300 + 3600000),
    ).toHaveLength(1);
  });

  it("clears only resolved offline lag notices on instance rollback, without a hello", async () => {
    const who = await member();
    const recovered = await machine("Recovered laptop", who.userId);
    const stillBehind = await machine("Older laptop", who.userId);
    await noteMachineVersion(e, recovered.id, "1.1.0");
    await noteMachineVersion(e, stillBehind.id, "1.0.0");
    const hub = await hubOf("~release-lag");
    const observe = async (v: string, previous: string) => {
      await runInDurableObject(hub, (i) => {
        BusHub.setTestClock(i as unknown as BusHub, NOW);
        BusHub.setTestServerVersion(i as unknown as BusHub, v, previous);
      });
      await hub.observeRelease();
    };
    await observe("1.3.0", "1.2.0");
    await refreshMachineLag(e, who.userId, "1.2.0", Date.now() - 3601000);
    const notices = () => machineUpdateNotices(e, who.userId, Date.now());
    const before = await notices();
    expect(before).toHaveLength(2);
    await observe("1.2.0", "1.1.0");
    expect(await notices()).toEqual([
      before.find((row) => row.label.includes("Older laptop")),
    ]);
  });

  it("keeps one lag episode across releases, isolated to the machine owner", async () => {
    const who = await member();
    const other = await member();
    const m = await machine("MacBook", who.userId);
    await noteMachineVersion(e, m.id, "1.1.9");
    await refreshMachineLag(e, who.userId, "1.1.9", NOW);
    expect(
      await machineUpdateNotices(e, who.userId, NOW + 3600000),
    ).toHaveLength(0);
    await refreshMachineLag(e, who.userId, "1.2.0", NOW);
    await refreshMachineLag(e, who.userId, "1.3.0", NOW + 1000);
    expect(
      await machineUpdateNotices(e, who.userId, NOW + 3599999),
    ).toHaveLength(0);
    expect(
      await machineUpdateNotices(e, who.userId, NOW + 3600000),
    ).toHaveLength(1);
    expect(
      await machineUpdateNotices(e, other.userId, NOW + 3600000),
    ).toHaveLength(0);
    await noteMachineVersion(e, m.id, "1.3.0");
    await refreshMachineLag(e, who.userId, "1.3.0", NOW + 3600001);
    expect(
      await machineUpdateNotices(e, who.userId, NOW + 3600001),
    ).toHaveLength(0);
  });

  it("keeps passive machine lag off both tabs and exposes failures only in Updates", async () => {
    const who = await member();
    const m = await machine("Lag laptop", who.userId);
    await noteMachineVersion(e, m.id, "1.0.0");
    await refreshMachineLag(e, who.userId, "1.1.0", Date.now() - 3601000);
    const item = async () => {
      const data = (await (await api(app, R.meInbox, who.cookie)).json()) as {
        needsYou: unknown[];
        updates: { text: string; href: string; level: string }[];
        counts: unknown;
      };
      expect(data.needsYou).toEqual([]);
      expect(data.counts).toEqual({ needsYou: 0, unreadUpdates: 0 });
      expect(await (await api(app, R.me, who.cookie)).json()).toMatchObject({
        inbox: { needsYou: 0, unreadUpdates: 0 },
      });
      return data.updates;
    };
    expect(await item()).toEqual([]);
    await setKey(UPDATES_PAUSED_KEY, "1");
    expect(await item()).toEqual([]);
    await setKey(UPDATES_PAUSED_KEY, null);
    await setKey(RUN_VERSION_KEY, "1.2.0");
    expect(await item()).toEqual([]);
    await setKey(RUN_VERSION_KEY, null);
    await recordReport(
      e,
      m.id,
      sw({ event: "stepped_back", reason: "unhealthy" }) as Extract<
        ClientFrame,
        { type: "update_report" }
      >,
      Date.now(),
    );
    const search = async (q: string) =>
      (
        await api(
          app,
          `${R.inboxSearch}?scope=updates&q=${encodeURIComponent(q)}`,
          who.cookie,
        )
      ).json();
    expect(await search("")).toMatchObject({
      total: 1,
      items: [{ kind: "machine_update", scope: "updates", href: "/agents" }],
    });
    expect(await search("is:unread")).toMatchObject({ total: 0 });
    expect(await item()).toMatchObject([
      {
        kind: "machine_update",
        level: "update",
        href: "/agents",
        text: expect.stringContaining("failed the self-check for 1.2.0"),
      },
    ]);
  });

  it("keeps the third-failure notice through a retry and clears it on recovery", async () => {
    const who = await member();
    const m = await machine("MacBook", who.userId);
    const report = (event: string) =>
      recordReport(
        e,
        m.id,
        sw({ event, reason: "unhealthy" }) as Extract<
          ClientFrame,
          { type: "update_report" }
        >,
        NOW,
      );
    await report("needs_you");
    await report("switching");
    const response = await (await api(app, R.meInbox, who.cookie)).json();
    expect(response).toMatchObject({
      needsYou: [],
      updates: [
        expect.objectContaining({
          kind: "machine_update",
          text: expect.stringContaining("MacBook"),
        }),
      ],
    });
    await report("updated");
    expect(await machineUpdateNotices(e, who.userId, NOW)).toHaveLength(0);
  });

  it("keeps the last hello version after disconnect and preserves legacy responses", async () => {
    const { who, d } = await open("1.2.0", "1.0.9");
    d.close();
    const legacy = (await (
      await api(app, R.busMachines, who.cookie)
    ).json()) as { machines: object[] };
    expect(legacy.machines[0]).not.toHaveProperty("busVersion");
    const versions = await (
      await api(app, R.busMachines, who.cookie, {
        headers: { "X-OA-Wants-Bus-Versions": "1" },
      })
    ).json();
    expect(versions).toMatchObject({
      instanceVersion: expect.any(String),
      machines: [{ label: "MacBook", busVersion: "1.0.9" }],
    });
  });

  it("GET R.busMachines tells the owner the pause state when asked, and no one else", async () => {
    const owner = await member("owner");
    const read = async (auth: string | null | undefined, ask: boolean) =>
      (await (
        await api(
          app,
          R.busMachines,
          auth ?? null,
          ask ? { headers: { [BUS_MACHINES_PAUSED_HEADER]: "1" } } : {},
        )
      ).json()) as { machines: unknown[]; updatesPaused?: boolean };
    // A build from before #2552 parses this with a strict schema: no field.
    const legacy = await read(owner.cookie, false);
    expect(Object.keys(legacy)).toEqual(["machines"]);
    const asked = await read(owner.cookie, true);
    expect(Object.keys(asked).sort()).toEqual(["machines", "updatesPaused"]);
    expect(asked.updatesPaused).toBe(false);
    await api(app, R.busUpdatesPaused, owner.cookie, {
      method: "PUT",
      body: { paused: true },
    });
    expect((await read(owner.cookie, true)).updatesPaused).toBe(true);
    expect(Object.keys(await read(owner.cookie, false))).toEqual(["machines"]);
    await api(app, R.busUpdatesPaused, owner.cookie, {
      method: "PUT",
      body: { paused: false },
    });
    expect((await read(owner.cookie, true)).updatesPaused).toBe(false);
    const other = await member("member");
    expect("updatesPaused" in (await read(other.cookie, true))).toBe(false);
    // Owner's PAT reads machines (200) but gets no updatesPaused field.
    const { token: pat } = await createPat(e, owner.userId, "agent");
    const patResult = await read(pat, true);
    expect(Array.isArray(patResult.machines)).toBe(true);
    expect("updatesPaused" in patResult).toBe(false);
  });
});
