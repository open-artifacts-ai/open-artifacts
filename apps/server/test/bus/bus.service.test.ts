import { describe, expect, it, vi } from "vitest";
import type { Env } from "../../src/env.js";
import {
  BUS_HUB_TIMEOUT_MS,
  busView,
  listBusAgents,
  listBusLinks,
  listBusRoles,
  REVOKED_MACHINE_VISIBLE_MS,
  revokeBusMachine,
} from "../../src/services/bus.js";
import { e, machine, member } from "./helpers.js";

// services/bus.ts busView's `live`: whether the hub's state is known (#1300
// review M1, Backend's spec). One case each: never connected (known, no hub
// read), hub read ok, hub read failed, hub read timed out, bus unbound, hosted.

/** Marks `id` as having connected once (what /bus/connect writes). */
const connectedOnce = (id: string) =>
  e.DB.prepare("update bus_machines set last_used_at = ? where id = ?")
    .bind(Date.now(), id)
    .run();

/** An env whose BUS_HUB stub answers snapshot() with `snapshot`; counts the calls. */
function fakeHub(snapshot: () => Promise<unknown>) {
  const seen = { snapshots: 0 };
  const ns = {
    idFromName: (n: string) => n,
    get: () => ({
      snapshot: () => {
        seen.snapshots++;
        return snapshot();
      },
    }),
  };
  return { env: { ...e, BUS_HUB: ns } as unknown as Env, seen };
}

describe("busView live", () => {
  it("no unrevoked machine ever connected: live, no agents, connected false, and no hub read", async () => {
    const m = await member();
    const a = await machine("never", m.userId);
    const { env, seen } = fakeHub(() => Promise.reject(new Error("read")));
    const v = await busView(env, m.userId);
    expect(v.live).toBe(true);
    expect(v.agents).toEqual([]);
    expect(v.machines.map((x) => [x.id, x.connected])).toEqual([[a.id, false]]);
    expect(seen.snapshots).toBe(0);
  });

  it("a revoked machine that connected doesn't count: still live with no hub answer", async () => {
    const m = await member();
    const old = await machine("old", m.userId);
    await connectedOnce(old.id);
    await e.DB.prepare("update bus_machines set revoked_at = ? where id = ?")
      .bind(Date.now(), old.id)
      .run();
    await machine("never", m.userId);
    const { env } = fakeHub(() => Promise.reject(new Error("read")));
    const v = await busView(env, m.userId);
    expect(v.live).toBe(true);
    expect(v.machines.every((x) => x.connected === false)).toBe(true);
  });

  it("a machine connected and the hub answers: live, connected from the hub", async () => {
    const m = await member();
    const a = await machine("on", m.userId);
    const b = await machine("off", m.userId);
    await connectedOnce(a.id);
    await connectedOnce(b.id);
    const { env } = fakeHub(async () => ({ connected: [a.id], agents: [] }));
    const v = await busView(env, m.userId);
    expect(v.live).toBe(true);
    expect(
      Object.fromEntries(v.machines.map((x) => [x.id, x.connected])),
    ).toEqual({
      [a.id]: true,
      [b.id]: false,
    });
  });

  it("a machine connected and the hub read fails: not live, connected null", async () => {
    const m = await member();
    const a = await machine("on", m.userId);
    await connectedOnce(a.id);
    const { env, seen } = fakeHub(() => Promise.reject(new Error("read")));
    const v = await busView(env, m.userId);
    expect(seen.snapshots).toBe(1);
    expect(v.live).toBe(false);
    expect(v.agents).toEqual([]);
    expect(v.machines[0]?.connected).toBeNull();
  });

  it(
    "a machine connected and the hub read times out: not live, connected null",
    async () => {
      const m = await member();
      const a = await machine("on", m.userId);
      await connectedOnce(a.id);
      const { env } = fakeHub(() => new Promise(() => {}));
      const v = await busView(env, m.userId);
      expect(v.live).toBe(false);
      expect(v.machines[0]?.connected).toBeNull();
    },
    BUS_HUB_TIMEOUT_MS + 10_000,
  );

  it("the bus unbound or hosted: not live, even with no machine that ever connected", async () => {
    const m = await member();
    await machine("never", m.userId);
    const unbound = { ...e, BUS_HUB: undefined } as Env;
    const hosted = { ...e, HOSTED: "1" } as Env;
    for (const env of [unbound, hosted]) {
      const v = await busView(env, m.userId);
      expect(v.live).toBe(false);
      expect(v.agents).toEqual([]);
      expect(v.machines[0]?.connected).toBe(false);
    }
  });
});

describe("listBusAgents", () => {
  it("never connected: no agents, live", async () => {
    const m = await member();
    await machine("never", m.userId);
    expect(await listBusAgents(e, m.userId)).toEqual({
      agents: [],
      live: true,
    });
  });
});

describe("roles and links before and after the first connection", () => {
  it("knows an empty bus without a hub, but reports an actual read failure", async () => {
    const { userId } = await member();
    const read = vi.fn(async () => {
      throw new Error("hub unavailable");
    });
    const env = {
      ...e,
      BUS_HUB: {
        idFromName: (name: string) => name,
        get: () => ({
          pendingRoleMoveAudits: async () => [],
          pendingProposalSources: async () => ({
            credentials: [],
            machines: [],
          }),
          listRoles: read,
          listRoleProposals: async () => ({ proposals: [], expired: [] }),
          listLinks: read,
        }),
      },
    } as unknown as Env;
    expect(await listBusRoles(env, userId)).toEqual({
      roles: [],
      proposals: [],
      live: true,
      needsSetup: true,
    });
    expect(await listBusLinks(env, userId)).toEqual({ links: [], live: true });
    expect(read).not.toHaveBeenCalled();
    const m = await machine("offline", userId);
    await connectedOnce(m.id);
    expect(await listBusRoles(env, userId)).toEqual({
      roles: [],
      proposals: [],
      live: false,
    });
    expect(await listBusLinks(env, userId)).toEqual({ links: [], live: false });
    expect(read).toHaveBeenCalledTimes(2);
  });
});

describe("revoked machine visibility (#3123)", () => {
  it("shows machines revoked under 24 h ago and hides those revoked 24 h+ ago while keeping the audit row", async () => {
    const m = await member();
    const active = await machine("active", m.userId);
    const recent = await machine("recent-revoked", m.userId);
    const old = await machine("old-revoked", m.userId);

    expect(await revokeBusMachine(e, m.userId, recent.id)).toBe(true);
    expect(await revokeBusMachine(e, m.userId, old.id)).toBe(true);

    const now = Date.now();
    await e.DB.prepare("update bus_machines set revoked_at = ? where id = ?")
      .bind(now - REVOKED_MACHINE_VISIBLE_MS + 60_000, recent.id)
      .run();
    await e.DB.prepare("update bus_machines set revoked_at = ? where id = ?")
      .bind(now - REVOKED_MACHINE_VISIBLE_MS - 60_000, old.id)
      .run();

    const v = await busView(e, m.userId);
    expect(v.machines.map((x) => x.id)).toEqual([active.id, recent.id]);
    const recentRow = v.machines.find((x) => x.id === recent.id);
    expect(recentRow?.revokedAt).not.toBeNull();
    expect(recentRow?.connected).toBe(false);

    const auditRow = await e.DB.prepare(
      "select action, target_type as targetType, target_id as targetId from audit_events where action = 'machine.revoke' and target_id = ?",
    )
      .bind(old.id)
      .first<{ action: string; targetType: string; targetId: string }>();
    expect(auditRow).toEqual({
      action: "machine.revoke",
      targetType: "bus_machine",
      targetId: old.id,
    });
  });
});
