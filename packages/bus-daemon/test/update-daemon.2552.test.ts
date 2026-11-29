import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  currentVersion,
  installVersion,
  markFailed,
  readPolicy,
  readReports,
  setOff,
  setPending,
  type Updater,
  writeState,
} from "../src/index.ts";
import type { FetchedRelease } from "../src/update/fetch.ts";
import { fetchHealthzVersion } from "../src/update/updater.ts";
import type { VerifiedRelease } from "../src/update/verify.ts";
import { daemonHarness, stopAll } from "./helpers.ts";

afterEach(async () => {
  await stopAll();
  delete process.env.OA_BUS_HOME;
});

/** A home on 1.0.0 whose daemon is the 1.1.0 folder, a switch pending. */
function switched() {
  const home = mkdtempSync(join(tmpdir(), "oa-ud-"));
  process.env.OA_BUS_HOME = home;
  const fill = (v: string) => (dir: string) => {
    mkdirSync(join(dir, "dist"));
    writeFileSync(join(dir, "dist/index.js"), `// ${v}\n`);
  };
  installVersion(home, "1.0.0", fill("1.0.0"));
  installVersion(home, "1.1.0", fill("1.1.0"));
  writeState(home, { armed: true, current: "1.0.0", previous: "1.0.0" });
  setPending(home, { from: "1.0.0", to: "1.1.0", startedAt: Date.now() });
  return { home, entry: join(home, "bin/dist/index.js") };
}
const every = (fn: () => void, ms: number) => {
  const t = setInterval(fn, Math.min(ms, 20));
  return () => clearInterval(t);
};

describe("the daemon's self-check after a switch (#2552)", () => {
  it("hub link, hello_ok and the agents announced: the new version stays", async () => {
    const w = switched();
    const exit = vi.fn();
    const h = await daemonHarness({
      update: {
        defaultHome: true,
        entryFile: w.entry,
        exit,
        every,
        deadlineMs: 5000,
      },
    });
    expect(readPolicy(w.home).pending).toBeDefined();
    h.toDaemon({
      id: "w",
      type: "hello_ok",
      machine_id: "1".repeat(16),
      machine_label: "laptop",
      server_version: "1.1.0",
    });
    await vi.waitFor(() => expect(readPolicy(w.home).pending).toBeUndefined());
    expect(readPolicy(w.home).newestRun).toBe("1.1.0");
    expect(readReports(w.home)).toMatchObject([{ event: "updated" }]);
    expect(currentVersion(w.home)).toBe("1.1.0");
    expect(exit).not.toHaveBeenCalled();
  });

  it("a link that never says hello_ok within the deadline steps back and exits 1", async () => {
    const w = switched();
    const exit = vi.fn();
    await daemonHarness({
      update: {
        defaultHome: true,
        entryFile: w.entry,
        exit,
        every,
        deadlineMs: 150,
      },
    });
    await vi.waitFor(() => expect(exit).toHaveBeenCalledWith(1));
    expect(currentVersion(w.home)).toBe("1.0.0");
    expect(readPolicy(w.home).failed).toEqual([]);
    expect(readPolicy(w.home).startFailures["1.1.0"]).toBeDefined();
    expect(readReports(w.home)).toMatchObject([{ event: "stepped_back" }]);
  });

  it("with no update deps (every other caller) nothing reads update.json", async () => {
    const w = switched();
    const exit = vi.fn();
    // A self-check or updater would run on its timers: fake, moved far past any.
    vi.useFakeTimers({
      toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval"],
    });
    try {
      const h = await daemonHarness({});
      // The hub is up and says hello_ok: all a self-check would wait for.
      h.toDaemon({
        id: "w",
        type: "hello_ok",
        machine_id: "1".repeat(16),
        machine_label: "laptop",
        server_version: "1.1.0",
      });
      await vi.advanceTimersByTimeAsync(10 * 60_000);
      await h.quiet();
      expect(exit).not.toHaveBeenCalled();
      expect(readPolicy(w.home).pending).toBeDefined();
    } finally {
      vi.useRealTimers();
    }
  });
});

/** The staging rehearsal in code: the default (enabled) loop, no overrides. */
describe("the loop on, end to end (#2552)", () => {
  const CAPS = ["run_version"];
  const fill = (v: string) => (dir: string) => {
    mkdirSync(join(dir, "dist"));
    writeFileSync(join(dir, "dist/index.js"), `// ${v}\n`);
    writeFileSync(
      join(dir, "package.json"),
      JSON.stringify({ version: v, oaBus: { settingsKinds: ["a"] } }),
    );
  };
  const release = (v: string) => {
    const entries = [
      { path: "package", type: "dir", data: Buffer.alloc(0) },
      { path: "package/dist", type: "dir", data: Buffer.alloc(0) },
      {
        path: "package/dist/index.js",
        type: "file",
        data: Buffer.from(`// ${v}`),
      },
    ] as VerifiedRelease["entries"];
    return {
      rel: { version: v } as FetchedRelease,
      ver: {
        version: v,
        sha512: "x",
        commit: "c",
        entries,
        packageJson: { name: "n", version: v, oaBus: { settingsKinds: ["a"] } },
      } as VerifiedRelease,
    };
  };
  const T0 = 1_700_000_000_000;
  const hello = (run?: string | null) => ({
    id: "w",
    type: "hello_ok",
    machine_id: "1".repeat(16),
    machine_label: "laptop",
    server_version: "2.0.0",
    caps: CAPS,
    ...(run === undefined ? {} : { run_version: run }),
  });
  /** A daemon running 1.0.0 whose ticks the test drives by hand. */
  async function rig(
    opts: {
      armed?: boolean;
      defaultHome?: boolean;
      refreshServerVersion?: () => Promise<string | undefined>;
      fetch?: (v: string) => Promise<FetchedRelease>;
    } = {},
  ) {
    const home = mkdtempSync(join(tmpdir(), "oa-ue-"));
    process.env.OA_BUS_HOME = home;
    installVersion(home, "1.0.0", fill("1.0.0"));
    writeState(home, { armed: opts.armed ?? true, current: "1.0.0" });
    let clock = T0;
    const exit = vi.fn();
    const fetched: string[] = [];
    const fetch = async (v: string) => {
      fetched.push(v);
      return opts.fetch ? opts.fetch(v) : release(v).rel;
    };
    const h = await daemonHarness({
      update: {
        defaultHome: opts.defaultHome ?? true,
        entryFile: join(home, "bin/dist/index.js"),
        exit,
        every: () => () => {},
        deadlineMs: 5000,
        now: () => clock,
        fetch,
        verify: (r) => release(r.version).ver,
        refreshServerVersion:
          opts.refreshServerVersion ?? (async () => undefined),
      },
    });
    const u = h.daemon.updater as Updater;
    const named = () => (u as unknown as { named?: string }).named;
    return {
      home,
      exit,
      fetched,
      h,
      u,
      named,
      advance: (ms: number) => {
        clock += ms;
      },
    };
  }
  const switching = (h: Awaited<ReturnType<typeof rig>>["h"]) =>
    h.of("update_report").filter((f) => f.event === "switching");

  it("holds an empty-queue update until the last session with unknown turn state exits", async () => {
    const w = await rig();
    w.h.toDaemon(hello(null));
    await w.h.quiet();
    const first = await w.h.adapter("unknown-one", { kind: "pi" });
    const last = await w.h.adapter("unknown-two", { kind: "pi" });
    expect((await w.u.instructFromInstance("2.0.0")).kind).toBe("staged");
    await w.h.quiet();
    expect(switching(w.h)).toHaveLength(0);
    const before = w.h.of("sessions").length;
    first.close();
    await w.h.next("sessions", before + 1);
    await w.h.quiet();
    expect(switching(w.h)).toHaveLength(0);
    last.close();
    const report = await w.h.next("update_report");
    expect(report).toMatchObject({ event: "switching", to: "2.0.0" });
  });

  it("named 2.0.0: fetch, verify, switching, ack, swap, then `updated` from the new daemon", async () => {
    const w = await rig();
    await w.h.next("hello");
    w.h.toDaemon(hello("2.0.0"));
    await vi.waitFor(() =>
      expect(readPolicy(w.home).staged?.version).toBe("2.0.0"),
    );
    expect(w.fetched).toEqual(["2.0.0"]);
    // Idle at stage time: switching goes out at once with no clock advance.
    await vi.waitFor(() => expect(switching(w.h)).toHaveLength(1));
    const sw = switching(w.h)[0] as { id: string; from: string; to: string };
    expect([sw.from, sw.to]).toEqual(["1.0.0", "2.0.0"]);
    expect(currentVersion(w.home)).toBe("1.0.0"); // asked first, not swapped yet
    expect(w.exit).not.toHaveBeenCalled();
    // The ack answers the switching frame's id.
    w.h.toDaemon({ type: "update_ack", id: sw.id, ok: true });
    await vi.waitFor(() => expect(w.exit).toHaveBeenCalledWith(1));
    expect(currentVersion(w.home)).toBe("2.0.0");

    await w.h.daemon.stop(); // the old process is gone before the new one starts
    // The service restarts the daemon from the new folder: it checks itself and reports.
    const h2 = await daemonHarness({
      update: {
        defaultHome: true,
        entryFile: join(w.home, "bin/dist/index.js"),
        exit: vi.fn(),
        every: (fn, ms) => {
          const t = setInterval(fn, Math.min(ms, 20));
          return () => clearInterval(t);
        },
        deadlineMs: 5000,
      },
    });
    await h2.next("hello");
    h2.toDaemon(hello("2.0.0"));
    await vi.waitFor(() => expect(readPolicy(w.home).pending).toBeUndefined());
    // The next hello flushes what the self-check queued.
    h2.toDaemon(hello("2.0.0"));
    await vi.waitFor(() =>
      expect(h2.of("update_report").map((f) => f.event)).toContain("updated"),
    );
    expect(readPolicy(w.home).pending).toBeUndefined();
    expect(readPolicy(w.home).newestRun).toBe("2.0.0");
  });

  it("the hub then clears the name while a newer one is staged: no swap", async () => {
    const w = await rig();
    await w.h.next("hello");
    w.h.toDaemon(hello("2.0.0"));
    await vi.waitFor(() => expect(switching(w.h)).toHaveLength(1));
    const sw = switching(w.h)[0] as { id: string };
    w.h.toDaemon({ type: "run_version", id: "c", run_version: null });
    await vi.waitFor(() => expect(w.named()).toBeUndefined());
    w.h.toDaemon({ type: "update_ack", id: sw.id, ok: true });
    await w.u.onIdle();
    await w.u.tick();
    expect(w.exit).not.toHaveBeenCalled();
    expect(currentVersion(w.home)).toBe("1.0.0");
  });

  it("auto-update off: named and staged, still no swap", async () => {
    const w = await rig();
    await w.h.next("hello");
    w.h.toDaemon(hello("2.0.0"));
    await vi.waitFor(() => expect(switching(w.h)).toHaveLength(1));
    const sw = switching(w.h)[0] as { id: string };
    setOff(w.home, true);
    w.h.toDaemon({ type: "update_ack", id: sw.id, ok: true });
    await w.u.onIdle();
    await w.u.tick();
    expect(w.exit).not.toHaveBeenCalled();
    expect(currentVersion(w.home)).toBe("1.0.0");
  });

  it("an unarmed install: named and staged, still no swap", async () => {
    const w = await rig({ armed: false });
    await w.h.next("hello");
    w.h.toDaemon(hello("2.0.0"));
    // Unarmed: the instruction is not even staged.
    await vi.waitFor(() => expect(w.named()).toBe("2.0.0"));
    expect(readPolicy(w.home).staged).toBeUndefined();
    await w.u.onIdle();
    await w.u.tick();
    expect(switching(w.h)).toHaveLength(0);
    expect(w.exit).not.toHaveBeenCalled();
    expect(currentVersion(w.home)).toBe("1.0.0");
  });

  it("no version named at all: nothing is fetched or swapped", async () => {
    const w = await rig();
    await w.h.next("hello");
    w.h.toDaemon(hello(null));
    await w.u.onIdle();
    await w.u.tick();
    expect(w.fetched).toEqual([]);
    expect(w.exit).not.toHaveBeenCalled();
  });

  it("a second bus home ignores what the instance names (hello_ok and push)", async () => {
    const w = await rig({ defaultHome: false });
    await w.h.next("hello");
    w.h.toDaemon(hello("2.0.0"));
    w.h.toDaemon({ type: "run_version", id: "p", run_version: "2.0.0" });
    w.h.toDaemon({ type: "install_now", id: "i" });
    await w.u.onIdle();
    await w.u.tick();
    expect(w.named()).toBeUndefined();
    expect(w.fetched).toEqual([]);
    expect(readPolicy(w.home).staged).toBeUndefined();
    expect(switching(w.h)).toHaveLength(0);
    expect(w.exit).not.toHaveBeenCalled();
  });

  it("a version that failed on this machine is not retried when the instance defaults to it", async () => {
    const w = await rig();
    markFailed(w.home, "2.0.0");
    await w.h.next("hello");
    // The default reaches the machine as run_version, exactly like a named one.
    w.h.toDaemon(hello("2.0.0"));
    await w.u.onIdle();
    await w.u.tick();
    expect(w.fetched).toEqual([]);
    expect(readPolicy(w.home).staged).toBeUndefined();
    expect(switching(w.h)).toHaveLength(0);
    expect(currentVersion(w.home)).toBe("1.0.0");
  });

  it("new daemon stays within the 16-cap hub limit and refreshes stale serverVersion via /healthz on a persistent-socket run_version push", async () => {
    let liveVersion = "1.0.0";
    const refresh = vi.fn(async () => liveVersion);
    const w = await rig({ refreshServerVersion: refresh });
    const hFrame = await w.h.next("hello");
    // Released hubs accept at most 16 caps in hello.
    expect((hFrame.caps as string[]).length).toBeLessThanOrEqual(16);
    // Connected while server is on 1.0.0 (same as daemon).
    w.h.toDaemon({
      ...hello(null),
      server_version: "1.0.0",
    });
    await w.h.quiet();
    expect(w.fetched).toEqual([]);
    // Server deploys 1.1.0 and pushes run_version over the same persistent socket.
    liveVersion = "1.1.0";
    w.h.toDaemon({
      id: "p1",
      type: "run_version",
      run_version: "1.1.0",
    });
    await vi.waitFor(() => expect(switching(w.h)).toHaveLength(1));
    expect(refresh).toHaveBeenCalledTimes(1);
    const sw = switching(w.h)[0] as { id: string; to: string };
    expect(sw.to).toBe("1.1.0");
    w.h.toDaemon({ type: "update_ack", id: sw.id, ok: true });
    await vi.waitFor(() => expect(w.exit).toHaveBeenCalledWith(1));
    expect(currentVersion(w.home)).toBe("1.1.0");
  });

  it("a refused ahead_of_server push does not clobber the already-staged named version", async () => {
    const w = await rig({ refreshServerVersion: async () => "1.1.0" });
    await w.h.next("hello");
    w.h.toDaemon({
      ...hello("1.1.0"),
      server_version: "1.1.0",
    });
    await vi.waitFor(() =>
      expect(readPolicy(w.home).staged?.version).toBe("1.1.0"),
    );
    expect(w.named()).toBe("1.1.0");
    // Hub pushes 1.2.0 while /healthz still reports 1.1.0 -> refused as ahead_of_server.
    w.h.toDaemon({ id: "p2", type: "run_version", run_version: "1.2.0" });
    await w.h.quiet();
    // 1.1.0 must remain named so it is not deadlocked forever.
    expect(w.named()).toBe("1.1.0");
  });

  it("overlapping refused ahead_of_server pushes keep the staged named version and allow install now", async () => {
    const pending: Array<(v: string | undefined) => void> = [];
    const w = await rig({
      refreshServerVersion: () =>
        new Promise<string | undefined>((resolve) => {
          pending.push(resolve);
        }),
    });
    await w.h.next("hello");
    w.h.toDaemon({
      ...hello("1.1.0"),
      server_version: "1.1.0",
    });
    await vi.waitFor(() =>
      expect(readPolicy(w.home).staged?.version).toBe("1.1.0"),
    );
    expect(w.named()).toBe("1.1.0");
    // Deliver two overlapping 1.2.0 pushes while both /healthz reads are in flight.
    w.h.toDaemon({ id: "p2", type: "run_version", run_version: "1.2.0" });
    w.h.toDaemon({ id: "p3", type: "run_version", run_version: "1.2.0" });
    await vi.waitFor(() => expect(pending).toHaveLength(2));
    // Even while both health reads are outstanding, the valid named version is preserved.
    expect(w.named()).toBe("1.1.0");
    // Resolve both health reads with 1.1.0 so both pushes refuse as ahead_of_server.
    pending[0]?.("1.1.0");
    pending[1]?.("1.1.0");
    await w.h.quiet();
    expect(readPolicy(w.home).staged?.version).toBe("1.1.0");
    expect(w.named()).toBe("1.1.0");
    // "Install now" must still switch to 1.1.0, never return nothing_staged.
    w.h.toDaemon({ id: "now1", type: "install_now" });
    await vi.waitFor(() => expect(switching(w.h)).toHaveLength(1));
    expect((switching(w.h)[0] as { to: string }).to).toBe("1.1.0");
  });

  it("older health read finishing after a newer 1.3.0 notice does not replace 1.3.0 with 1.2.0", async () => {
    const pending: Array<(v: string | undefined) => void> = [];
    const w = await rig({
      refreshServerVersion: () =>
        new Promise<string | undefined>((resolve) => {
          pending.push(resolve);
        }),
    });
    await w.h.next("hello");
    // Keep daemon busy so 1.1.0 stages without switching yet.
    const busy = await w.h.adapter("busy-one", { kind: "pi" });
    w.h.toDaemon({ ...hello("1.1.0"), server_version: "1.1.0" });
    await vi.waitFor(() =>
      expect(readPolicy(w.home).staged?.version).toBe("1.1.0"),
    );
    // 1.2.0 arrives, then 1.3.0 arrives; both trigger /healthz reads.
    w.h.toDaemon({ id: "p2", type: "run_version", run_version: "1.2.0" });
    w.h.toDaemon({ id: "p3", type: "run_version", run_version: "1.3.0" });
    await vi.waitFor(() => expect(pending).toHaveLength(2));
    // Newer 1.3.0 health read finishes first -> stages and names 1.3.0.
    pending[1]?.("1.3.0");
    await vi.waitFor(() =>
      expect(readPolicy(w.home).staged?.version).toBe("1.3.0"),
    );
    expect(w.named()).toBe("1.3.0");
    // Older 1.2.0 health read finishes second -> must NOT downgrade to 1.2.0.
    pending[0]?.("1.3.0");
    await w.h.quiet();
    expect(readPolicy(w.home).staged?.version).toBe("1.3.0");
    expect(w.named()).toBe("1.3.0");
    // Becoming idle installs 1.3.0.
    busy.close();
    await vi.waitFor(() => expect(switching(w.h)).toHaveLength(1));
    const sw = switching(w.h)[0] as { id: string; to: string };
    expect(sw.to).toBe("1.3.0");
    w.h.toDaemon({ type: "update_ack", id: sw.id, ok: true });
    await vi.waitFor(() => expect(w.exit).toHaveBeenCalledWith(1));
    expect(currentVersion(w.home)).toBe("1.3.0");
  });

  it("older health read finishing after running version cancels rollout does not revive 1.2.0", async () => {
    const pending: Array<(v: string | undefined) => void> = [];
    const w = await rig({
      refreshServerVersion: () =>
        new Promise<string | undefined>((resolve) => {
          pending.push(resolve);
        }),
    });
    await w.h.next("hello");
    const busy = await w.h.adapter("busy-two", { kind: "pi" });
    w.h.toDaemon({ ...hello("1.1.0"), server_version: "1.1.0" });
    await vi.waitFor(() =>
      expect(readPolicy(w.home).staged?.version).toBe("1.1.0"),
    );
    // 1.2.0 arrives (pending /healthz), then 1.0.0 cancels the rollout.
    w.h.toDaemon({ id: "p2", type: "run_version", run_version: "1.2.0" });
    await vi.waitFor(() => expect(pending).toHaveLength(1));
    w.h.toDaemon({ id: "p3", type: "run_version", run_version: "1.0.0" });
    await vi.waitFor(() => expect(readPolicy(w.home).staged).toBeUndefined());
    expect(w.named()).toBe("1.0.0");
    // Pending 1.2.0 health read resolves with 1.3.0 -> must NOT revive 1.2.0.
    pending[0]?.("1.3.0");
    await w.h.quiet();
    expect(readPolicy(w.home).staged).toBeUndefined();
    expect(w.named()).toBe("1.0.0");
    busy.close();
    await w.h.quiet();
    expect(switching(w.h)).toHaveLength(0);
  });

  it("older in-flight download superseded by newer notice drops cleanly and installs the newer release", async () => {
    let release110: ((r: FetchedRelease) => void) | undefined;
    let inFlight = 0;
    let maxInFlight = 0;
    const w = await rig({
      fetch: async (v) => {
        inFlight += 1;
        maxInFlight = Math.max(maxInFlight, inFlight);
        try {
          if (v === "1.1.0") {
            return await new Promise<FetchedRelease>((resolve) => {
              release110 = resolve;
            });
          }
          return release(v).rel;
        } finally {
          inFlight -= 1;
        }
      },
    });
    await w.h.next("hello");
    const busy = await w.h.adapter("busy-stage", { kind: "pi" });
    w.h.toDaemon({ ...hello(null), server_version: "1.3.0" });
    await w.h.quiet();
    // Start slow download for 1.1.0; 1.2.0 supersedes it and waits for the single download slot.
    w.h.toDaemon({ id: "p1", type: "run_version", run_version: "1.1.0" });
    await vi.waitFor(() => expect(release110).toBeDefined());
    w.h.toDaemon({ id: "p2", type: "run_version", run_version: "1.2.0" });
    await w.h.quiet();
    expect(w.named()).toBe("1.2.0");
    // Slow 1.1.0 download finishes -> discarded as stale, 1.2.0 runs next and stages.
    release110?.(release("1.1.0").rel);
    await vi.waitFor(() =>
      expect(readPolicy(w.home).staged?.version).toBe("1.2.0"),
    );
    expect(maxInFlight).toBe(1);
    expect(w.named()).toBe("1.2.0");
    busy.close();
    await vi.waitFor(() => expect(switching(w.h)).toHaveLength(1));
    const sw = switching(w.h)[0] as { id: string; to: string };
    expect(sw.to).toBe("1.2.0");
    w.h.toDaemon({ type: "update_ack", id: sw.id, ok: true });
    await vi.waitFor(() => expect(w.exit).toHaveBeenCalledWith(1));
    expect(currentVersion(w.home)).toBe("1.2.0");
  });

  it("duplicate notices for the same version coalesce to one download and install cleanly", async () => {
    const resolves: Array<(r: FetchedRelease) => void> = [];
    const w = await rig({
      fetch: () =>
        new Promise<FetchedRelease>((resolve) => {
          resolves.push(resolve);
        }),
    });
    await w.h.next("hello");
    const busy = await w.h.adapter("busy-dup-dl", { kind: "pi" });
    w.h.toDaemon({ ...hello(null), server_version: "1.1.0" });
    await w.h.quiet();
    // Two notifications for 1.1.0 coalesce into a single in-flight download.
    w.h.toDaemon({ id: "p1", type: "run_version", run_version: "1.1.0" });
    w.h.toDaemon({ id: "p2", type: "run_version", run_version: "1.1.0" });
    await vi.waitFor(() => expect(resolves).toHaveLength(1));
    await w.h.quiet();
    expect(resolves).toHaveLength(1);
    resolves[0]?.(release("1.1.0").rel);
    await vi.waitFor(() =>
      expect(readPolicy(w.home).staged?.version).toBe("1.1.0"),
    );
    // "Install now" switches cleanly, never failing with staged_changed.
    w.h.toDaemon({ id: "now1", type: "install_now" });
    await vi.waitFor(() => expect(switching(w.h)).toHaveLength(1));
    const sw = switching(w.h)[0] as { id: string; to: string };
    expect(sw.to).toBe("1.1.0");
    w.h.toDaemon({ type: "update_ack", id: sw.id, ok: true });
    await vi.waitFor(() => expect(w.exit).toHaveBeenCalledWith(1));
    expect(currentVersion(w.home)).toBe("1.1.0");
    busy.close();
  });

  it("stale download succeeding while newer target queues and transiently fails preserves the retry", async () => {
    let release110: ((r: FetchedRelease) => void) | undefined;
    let fetches120 = 0;
    const w = await rig({
      fetch: (v) => {
        if (v === "1.1.0") {
          return new Promise<FetchedRelease>((resolve) => {
            release110 = resolve;
          });
        }
        fetches120 += 1;
        if (fetches120 === 1) return Promise.reject(new Error("transient"));
        return Promise.resolve(release(v).rel);
      },
    });
    await w.h.next("hello");
    const busy = await w.h.adapter("busy-retry", { kind: "pi" });
    w.h.toDaemon({ ...hello(null), server_version: "1.2.0" });
    await w.h.quiet();
    // 1.1.0 download starts and hangs; 1.2.0 arrives and queues behind it.
    w.h.toDaemon({ id: "p1", type: "run_version", run_version: "1.1.0" });
    await vi.waitFor(() => expect(release110).toBeDefined());
    w.h.toDaemon({ id: "p2", type: "run_version", run_version: "1.2.0" });
    await w.h.quiet();
    // Stale 1.1.0 finishes -> discarded; 1.2.0 runs next and fails transiently (retry_later).
    release110?.(release("1.1.0").rel);
    await vi.waitFor(() => expect(fetches120).toBe(1));
    await w.h.quiet();
    expect(readPolicy(w.home).staged).toBeUndefined();
    expect(w.named()).toBe("1.2.0");
    // Advance past retry backoff and tick -> 1.2.0 is fetched again, staged, and installs.
    w.advance(11 * 60_000);
    await w.u.tick();
    expect(fetches120).toBe(2);
    expect(readPolicy(w.home).staged?.version).toBe("1.2.0");
    busy.close();
    await vi.waitFor(() => expect(switching(w.h)).toHaveLength(1));
    const sw = switching(w.h)[0] as { id: string; to: string };
    expect(sw.to).toBe("1.2.0");
    w.h.toDaemon({ type: "update_ack", id: sw.id, ok: true });
    await vi.waitFor(() => expect(w.exit).toHaveBeenCalledWith(1));
    expect(currentVersion(w.home)).toBe("1.2.0");
  });

  it("reconnect mid-update re-announces switching and completes the install", async () => {
    const w = await rig();
    await w.h.next("hello");
    w.h.toDaemon({ ...hello("1.1.0"), server_version: "1.1.0" });
    await vi.waitFor(() => expect(switching(w.h)).toHaveLength(1));
    // Hub disconnects before sending update_ack, then reconnects and re-sends hello_ok.
    for (const c of w.h.wss.clients) c.close();
    await w.h.next("hello", 2);
    w.h.toDaemon({ ...hello("1.1.0"), server_version: "1.1.0" });
    await vi.waitFor(() => expect(switching(w.h)).toHaveLength(2));
    const sw = switching(w.h)[1] as { id: string; to: string };
    expect(sw.to).toBe("1.1.0");
    w.h.toDaemon({ type: "update_ack", id: sw.id, ok: true });
    await vi.waitFor(() => expect(w.exit).toHaveBeenCalledWith(1));
    expect(currentVersion(w.home)).toBe("1.1.0");
  });

  it("property: every shuffled order of valid, older, duplicate, and refused notices converges to the highest released version", async () => {
    // All 24 permutations of [1.1.0, 1.2.0, 1.3.0, 1.4.0 (ahead_of_server)]
    // with a duplicate 1.2.0 and a malformed notice interleaved.
    const perms = <T>(xs: T[]): T[][] =>
      xs.length <= 1
        ? [xs]
        : xs.flatMap((x, idx) =>
            perms([...xs.slice(0, idx), ...xs.slice(idx + 1)]).map((rest) => [
              x,
              ...rest,
            ]),
          );
    const orders = perms(["1.1.0", "1.2.0", "1.3.0", "1.4.0"]);
    expect(orders).toHaveLength(24);
    for (const [idx, order] of orders.entries()) {
      let inFlight = 0;
      let maxInFlight = 0;
      const w = await rig({
        refreshServerVersion: async () => "1.3.0",
        fetch: async (v) => {
          inFlight += 1;
          maxInFlight = Math.max(maxInFlight, inFlight);
          try {
            await Promise.resolve();
            return release(v).rel;
          } finally {
            inFlight -= 1;
          }
        },
      });
      await w.h.next("hello");
      const busy = await w.h.adapter(`busy-prop-${idx}`, { kind: "pi" });
      w.h.toDaemon({ ...hello(null), server_version: "1.3.0" });
      await w.h.quiet();
      const seq = [...order, "1.2.0", "not-a-version"];
      for (const [j, v] of seq.entries()) {
        w.h.toDaemon({
          id: `p-${idx}-${j}`,
          type: "run_version",
          run_version: v,
        });
      }
      await vi.waitFor(() =>
        expect(readPolicy(w.home).staged?.version).toBe("1.3.0"),
      );
      await w.h.quiet();
      expect(maxInFlight).toBeLessThanOrEqual(1);
      expect(w.named()).toBe("1.3.0");
      expect(readPolicy(w.home).staged?.version).toBe("1.3.0");
      busy.close();
      await vi.waitFor(() => expect(switching(w.h)).toHaveLength(1));
      const sw = switching(w.h)[0] as { id: string; to: string };
      expect(sw.to).toBe("1.3.0");
      w.h.toDaemon({ type: "update_ack", id: sw.id, ok: true });
      await vi.waitFor(() => expect(w.exit).toHaveBeenCalledWith(1));
      expect(currentVersion(w.home)).toBe("1.3.0");
    }
  });

  it("replacing a staged release with a newer one keeps the earlier readySince deadline", async () => {
    let liveVersion = "1.0.0";
    const w = await rig({ refreshServerVersion: async () => liveVersion });
    await w.h.next("hello");
    w.h.toDaemon({
      ...hello(null),
      server_version: "1.0.0",
    });
    await w.h.quiet();
    // Stage 1.1.0 at T0.
    liveVersion = "1.1.0";
    w.h.toDaemon({
      id: "p1",
      type: "run_version",
      run_version: "1.1.0",
    });
    await vi.waitFor(() =>
      expect(readPolicy(w.home).staged?.version).toBe("1.1.0"),
    );
    const firstReady = readPolicy(w.home).staged?.readySince;
    expect(firstReady).toBe(T0);
    // 15 minutes later, 1.2.0 ships before 1.1.0 switched.
    w.advance(15 * 60_000);
    liveVersion = "1.2.0";
    w.h.toDaemon({
      id: "p2",
      type: "run_version",
      run_version: "1.2.0",
    });
    await vi.waitFor(() =>
      expect(readPolicy(w.home).staged?.version).toBe("1.2.0"),
    );
    expect(readPolicy(w.home).staged?.readySince).toBe(firstReady);
  });

  it("fetchHealthzVersion reads same-origin version and ignores cross-origin or failed responses", async () => {
    const okFetch = (async () =>
      ({
        ok: true,
        url: "https://oa.example.com/healthz",
        json: async () => ({ ok: true, version: "0.285.0" }),
      }) as Response) as unknown as typeof fetch;
    expect(await fetchHealthzVersion("https://oa.example.com", okFetch)).toBe(
      "0.285.0",
    );

    const crossOrigin = (async () =>
      ({
        ok: true,
        url: "https://evil.example.net/healthz",
        json: async () => ({ ok: true, version: "9.9.9" }),
      }) as Response) as unknown as typeof fetch;
    expect(
      await fetchHealthzVersion("https://oa.example.com", crossOrigin),
    ).toBeUndefined();

    const failFetch = (async () => {
      throw new Error("network down");
    }) as unknown as typeof fetch;
    expect(
      await fetchHealthzVersion("https://oa.example.com", failFetch),
    ).toBeUndefined();
  });
});
