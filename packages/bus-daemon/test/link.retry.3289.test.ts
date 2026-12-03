// #3289: transient link-proof failures (daemon unreachable/timeout or
// process_not_matched under load) are retried automatically via startup drain,
// spool publication watcher, and bounded backoff (never polled on sync ticks),
// requiring original-process identity (procStart) before binding. Persistent or
// missing-start failures report a plain "not linked: <reason>, <what to do>"
// line in `self`. Zero sleeps: fake Date clock, fake timer, and signals only.
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { daemonLinkProofResult, selfText } from "@oa/bus-ipc";
import { BUS_CAPS } from "@oa/bus-protocol";
import { afterEach, describe, expect, it, vi } from "vitest";
import { readPendingProofs, writePendingProof } from "../src/claude-pending.ts";
import type { Timer } from "../src/sent.ts";
import { daemonHarness, stopAll } from "./helpers.ts";

afterEach(async () => {
  vi.useRealTimers();
  await stopAll();
});

const HASH = "d".repeat(64);

const later = (ms: number) => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(Date.now() + ms);
};

function fakeTimer() {
  const scheduled: { ms: number; fn: () => void; cancelled: boolean }[] = [];
  const timer: Timer = (ms, fn) => {
    const entry = { ms, fn, cancelled: false };
    scheduled.push(entry);
    return () => {
      entry.cancelled = true;
    };
  };
  const active = () => scheduled.filter((t) => !t.cancelled);
  const fireNext = () => {
    const next = active().at(-1);
    if (!next) throw new Error("no active pending retry timer");
    next.cancelled = true;
    next.fn();
    return next.ms;
  };
  return { timer, scheduled, active, fireNext };
}

async function startScene(opts: {
  procStart?: () => string | null;
  pendingDir?: string;
  mcpConfig?: Record<string, unknown>;
  sessionFile?: boolean;
  discover?: boolean;
}) {
  const sessionsDir = mkdtempSync(join(tmpdir(), "ob-retry-s-"));
  const pendingDir =
    opts.pendingDir ?? mkdtempSync(join(tmpdir(), "ob-retry-p-"));
  const cfgDir = mkdtempSync(join(tmpdir(), "ob-retry-c-"));
  const mcpConfigFile = join(cfgDir, ".claude.json");
  if (opts.sessionFile !== false) {
    writeFileSync(
      join(sessionsDir, "4242.json"),
      JSON.stringify({
        pid: 4242,
        sessionId: "s-design",
        procStart: "t0",
        name: "OA Design",
        messagingSocketPath: "",
        cwd: "/repo",
      }),
    );
  }
  const clock = fakeTimer();
  let drainCount = 0;
  const drainWaiters: (() => void)[] = [];
  const waitForDrain = (minCount: number) =>
    drainCount >= minCount
      ? Promise.resolve()
      : new Promise<void>((resolve) => {
          const check = () => {
            if (drainCount >= minCount) resolve();
            else drainWaiters.push(check);
          };
          drainWaiters.push(check);
        });
  const h = await daemonHarness({
    statusRosterMs: 20,
    claude: {
      sessionsDir,
      socketsDir: join(sessionsDir, "r"),
      pendingDir,
      mcpConfigFile,
      syncMs: 60_000,
      ...(opts.discover !== undefined ? { discover: opts.discover } : {}),
      procStart: opts.procStart ?? (() => "t0"),
      isRunning: () => true,
      pendingTimer: clock.timer,
      onPendingDrain: () => {
        drainCount++;
        for (const fn of drainWaiters.splice(0)) fn();
      },
    },
  });
  if (opts.mcpConfig !== undefined) {
    writeFileSync(mcpConfigFile, JSON.stringify(opts.mcpConfig));
  }
  h.toDaemon({
    id: "w",
    type: "hello_ok",
    machine_id: "1".repeat(16),
    machine_label: "laptop",
    server_version: "1",
    caps: [BUS_CAPS.ids, BUS_CAPS.link],
  });
  if (opts.sessionFile !== false) {
    await h.next("agent_up");
    h.toDaemon({
      id: h.of("agent_up")[0]?.id as string,
      type: "agent_ok",
      agent_ref: "s-design",
      bus_name: "OA Design",
    });
  }
  return {
    h,
    sessionsDir,
    pendingDir,
    mcpConfigFile,
    clock,
    drains: () => drainCount,
    waitForDrain,
  };
}

describe("automatic retry of transient Claude Code link proofs (#3289)", () => {
  it("never polls the spool on sync ticks; retries transient no_process_start via spool publication + bounded backoff and links with zero /mcp reconnect", async () => {
    let currentStart: string | null = "t0";
    const s = await startScene({ procStart: () => currentStart });

    // Startup drained once; repeated sync ticks do NOT read the spool.
    const afterStart = s.drains();
    expect(afterStart).toBe(1);
    for (let i = 0; i < 5; i++) s.h.daemon.syncNow();
    expect(s.drains()).toBe(afterStart);
    expect(s.clock.active()).toHaveLength(0);

    // Transient ps failure in daemon during mcp-proof's initial link_proof call.
    currentStart = null;
    const first = await daemonLinkProofResult({
      path: s.h.socketPath,
      pid: 4242,
      hash: HASH,
    });
    expect(first).toEqual({ bound: false, reason: "no_process_start" });
    expect(s.h.of("link_bind")).toHaveLength(0);

    // mcp-proof captured original procStart "t0" and published to pendingDir.
    const beforePub = s.drains();
    writePendingProof(s.pendingDir, {
      v: 1,
      pid: 4242,
      hash: HASH,
      at: Date.now(),
      procStart: "t0",
      reason: "process_not_matched",
    });
    // Spool publication watcher triggers drain without any sync tick.
    await s.waitForDrain(beforePub + 1);
    expect(s.h.of("link_bind")).toHaveLength(0);
    expect(readPendingProofs(s.pendingDir)).toHaveLength(1);
    expect(s.clock.active()).toHaveLength(1);
    const heldTimer = s.clock.active()[0];
    expect(heldTimer?.ms).toBe(1_000);

    // Repeated sync ticks while this already-live PID is still pending must
    // NOT drain the spool or cancel/rearm the held backoff timer!
    const whilePending = s.drains();
    for (let i = 0; i < 5; i++) s.h.daemon.syncNow();
    expect(s.drains()).toBe(whilePending);
    expect(s.clock.active()).toHaveLength(1);
    expect(s.clock.active()[0]).toBe(heldTimer);

    // First bounded backoff retry while ps is STILL failing -> backs off to 2000ms.
    expect(s.clock.fireNext()).toBe(1_000);
    expect(s.h.of("link_bind")).toHaveLength(0);
    expect(s.clock.active()).toHaveLength(1);
    expect(s.clock.active()[0]?.ms).toBe(2_000);

    // ps recovers: next bounded backoff retry binds automatically and stops retrying!
    currentStart = "t0";
    expect(s.clock.fireNext()).toBe(2_000);
    const bind = await s.h.next("link_bind");
    expect(bind).toMatchObject({ agent_ref: "s-design", hash: HASH });
    expect(readPendingProofs(s.pendingDir)).toHaveLength(0);
    expect(s.clock.active()).toHaveLength(0);

    // No further spool reads on later sync ticks once bound.
    const afterBind = s.drains();
    s.h.daemon.syncNow();
    expect(s.drains()).toBe(afterBind);

    // `self` reports no link_issue once linked.
    const adapter = await s.h.adapter("s-design", {
      kind: "claude-code",
      pid: 4242,
      cwd: "/repo",
    });
    const me = (await adapter.request({ type: "self", row: true })) as {
      type: string;
      agent: Record<string, unknown>;
    };
    expect(me.type).toBe("agent");
    expect(me.agent.link_issue).toBeUndefined();
    expect(selfText(me.agent)).not.toContain("not linked:");
  });

  it("drains a proof spooled while the daemon was down/timed out as soon as the daemon starts", async () => {
    const pendingDir = mkdtempSync(join(tmpdir(), "ob-retry-down-"));
    writePendingProof(pendingDir, {
      v: 1,
      pid: 4242,
      hash: HASH,
      at: Date.now(),
      procStart: "t0",
      reason: "daemon_unreachable",
    });

    const { h, clock } = await startScene({ pendingDir });
    const bind = await h.next("link_bind");
    expect(bind).toMatchObject({
      agent_ref: "s-design",
      hash: HASH,
    });
    expect(readPendingProofs(pendingDir)).toHaveLength(0);
    expect(clock.active()).toHaveLength(0);
  });

  it("still links a still-running original session when the daemon starts 11 minutes after spooling (acceptance clock starts when daemon answers)", async () => {
    const pendingDir = mkdtempSync(join(tmpdir(), "ob-retry-11m-"));
    const spooledAt = Date.now();
    writePendingProof(pendingDir, {
      v: 1,
      pid: 4242,
      hash: HASH,
      at: spooledAt,
      procStart: "t0",
      reason: "daemon_unreachable",
    });

    // Daemon does not start until 11 minutes later; original PID + procStart still live!
    later(11 * 60_000);
    const { h, clock } = await startScene({
      pendingDir,
      procStart: () => "t0",
    });
    const bind = await h.next("link_bind");
    expect(bind).toMatchObject({ agent_ref: "s-design", hash: HASH });
    expect(readPendingProofs(pendingDir)).toHaveLength(0);
    expect(clock.active()).toHaveLength(0);

    // Same 11-minute delay when the PID was reused: still rejected, never bound!
    await stopAll();
    vi.useRealTimers();
    const reusedDir = mkdtempSync(join(tmpdir(), "ob-retry-11m-reuse-"));
    writePendingProof(reusedDir, {
      v: 1,
      pid: 4242,
      hash: HASH,
      at: Date.now(),
      procStart: "t-old",
      reason: "daemon_unreachable",
    });
    later(11 * 60_000);
    const r = await startScene({
      pendingDir: reusedDir,
      procStart: () => "t0",
    });
    await r.h.quiet();
    expect(r.h.of("link_bind")).toHaveLength(0);
    expect(readPendingProofs(reusedDir)).toHaveLength(0);
  });

  it("adopts and binds a spooled proof even in a non-default bus home (discover: false)", async () => {
    const pendingDir = mkdtempSync(join(tmpdir(), "ob-retry-nondisc-"));
    writePendingProof(pendingDir, {
      v: 1,
      pid: 4242,
      hash: HASH,
      at: Date.now(),
      procStart: "t0",
      reason: "daemon_unreachable",
    });

    const { h } = await startScene({ pendingDir, discover: false });
    const bind = await h.next("link_bind");
    expect(bind).toMatchObject({ agent_ref: "s-design", hash: HASH });
    expect(readPendingProofs(pendingDir)).toHaveLength(0);
  });

  it("never binds a spooled proof when the pid was reused (procStart moved)", async () => {
    const pendingDir = mkdtempSync(join(tmpdir(), "ob-retry-reuse-"));
    writePendingProof(pendingDir, {
      v: 1,
      pid: 4242,
      hash: HASH,
      at: Date.now(),
      procStart: "t-old",
      reason: "daemon_unreachable",
    });

    const { h, clock } = await startScene({
      pendingDir,
      procStart: () => "t0",
    });
    await h.quiet();
    expect(h.of("link_bind")).toHaveLength(0);
    expect(readPendingProofs(pendingDir)).toHaveLength(0);
    expect(clock.active()).toHaveLength(0);

    const adapter = await h.adapter("s-design", {
      kind: "claude-code",
      pid: 4242,
      cwd: "/repo",
    });
    const me = (await adapter.request({ type: "self", row: true })) as {
      type: string;
      agent: Record<string, unknown>;
    };
    expect(selfText(me.agent)).toMatch(
      /not linked: process_not_matched .+, .+\/mcp/i,
    );
  });

  it("rejects a spooled file missing procStart and surfaces missing-start failure immediately in self", async () => {
    const pendingDir = mkdtempSync(join(tmpdir(), "ob-retry-nostart-"));
    // Hand-craft a legacy/unattested spool file omitting procStart.
    writeFileSync(
      join(pendingDir, `4242-${HASH.slice(0, 12)}.json`),
      `${JSON.stringify({ v: 1, pid: 4242, hash: HASH, at: Date.now() })}\n`,
      { mode: 0o600 },
    );
    expect(readPendingProofs(pendingDir)).toHaveLength(0);

    let currentStart: string | null = "t0";
    const { h, clock } = await startScene({
      pendingDir,
      procStart: () => currentStart,
    });
    await h.quiet();
    expect(h.of("link_bind")).toHaveLength(0);
    expect(clock.active()).toHaveLength(0);

    // Missing-start failure where helper also cannot read procStart (no spool written).
    currentStart = null;
    const reply = await daemonLinkProofResult({
      path: h.socketPath,
      pid: 4242,
      hash: HASH,
    });
    expect(reply).toEqual({ bound: false, reason: "no_process_start" });
    // Fallback check finds empty spool and stops immediately (no recurring polling).
    expect(clock.fireNext()).toBe(1_000);
    expect(clock.active()).toHaveLength(0);

    const adapter = await h.adapter("s-design", {
      kind: "claude-code",
      pid: 4242,
      cwd: "/repo",
    });
    const me = (await adapter.request({ type: "self", row: true })) as {
      type: string;
      agent: Record<string, unknown>;
    };
    expect(selfText(me.agent)).toMatch(
      /not linked: process_not_matched .+, .+\/mcp/i,
    );
  });

  it("reports a plain 'not linked: <reason>, <what to do>' line in self when process_not_matched persists past retry window, keeps the spool while Claude runs, and links once ps answers (#3593)", async () => {
    const pendingDir = mkdtempSync(join(tmpdir(), "ob-retry-persist-"));
    // Helper captured procStart "t0" and spooled while daemon's ps stays unavailable.
    writePendingProof(pendingDir, {
      v: 1,
      pid: 4242,
      hash: HASH,
      at: Date.now(),
      procStart: "t0",
      reason: "process_not_matched",
    });
    let currentStart: string | null = "t0";
    // Session starts known with "t0", then ps persistently fails on drain retries.
    let calls = 0;
    let psBack = false;
    const s = await startScene({
      pendingDir,
      procStart: () => {
        calls++;
        // First call during initial syncClaude registers session "t0"; later reads fail until psBack.
        return calls === 1 || psBack ? (currentStart ?? "t0") : null;
      },
    });
    currentStart = null;
    expect(s.clock.active()).toHaveLength(1);
    expect(s.h.of("link_bind")).toHaveLength(0);

    // Advance past 60s retry window and fire the scheduled backoff timer.
    later(61_000);
    s.clock.fireNext();
    // #3593: reported, but kept and still retrying at the capped step.
    expect(readPendingProofs(pendingDir)).toHaveLength(1);
    expect(s.clock.active()).toHaveLength(1);
    expect(s.clock.active()[0]?.ms).toBeLessThanOrEqual(15_000);
    expect(s.h.of("link_bind")).toHaveLength(0);

    const adapter = await s.h.adapter("s-design", {
      kind: "claude-code",
      pid: 4242,
      cwd: "/repo",
    });
    const me = (await adapter.request({ type: "self", row: true })) as {
      type: string;
      agent: Record<string, unknown>;
    };
    expect(me.type).toBe("agent");
    const rendered = selfText(me.agent);
    expect(rendered).toMatch(/not linked: process_not_matched .+, .+/i);
    expect(rendered).toContain("/mcp");

    // ps answers again: the kept spool binds with no /mcp reconnect.
    psBack = true;
    s.clock.fireNext();
    await vi.waitFor(() => expect(s.h.of("link_bind")).toHaveLength(1));
    expect(readPendingProofs(pendingDir)).toHaveLength(0);
    expect(s.clock.active()).toHaveLength(0);
  });

  it("reports 'not linked' in self past LINK_GRACE_MS when an Open Artifacts entry exists and no proof ever arrived, but stays silent when no entry exists", async () => {
    // Case A: no OA MCP entry in .claude.json -> no false alarm even past grace.
    const noEntry = await startScene({ mcpConfig: { mcpServers: {} } });
    later(3 * 60_000);
    const a1 = await noEntry.h.adapter("s-design", {
      kind: "claude-code",
      pid: 4242,
      cwd: "/repo",
    });
    const m1 = (await a1.request({ type: "self", row: true })) as {
      agent: Record<string, unknown>;
    };
    expect(m1.agent.link_issue).toBeUndefined();
    expect(selfText(m1.agent)).not.toContain("not linked:");
    await stopAll();
    vi.useRealTimers();

    // Case B: .claude.json has an entry for this hub -> past grace, self warns plainly.
    const withEntry = await startScene({});
    const hubOrigin = `http://127.0.0.1:${(withEntry.h.wss.address() as { port: number }).port}`;
    writeFileSync(
      withEntry.mcpConfigFile,
      JSON.stringify({
        mcpServers: {
          "open-artifacts": { type: "http", url: `${hubOrigin}/mcp` },
        },
      }),
    );
    // Before grace period (no failure recorded yet): no false alarm.
    const a2 = await withEntry.h.adapter("s-design", {
      kind: "claude-code",
      pid: 4242,
      cwd: "/repo",
    });
    const early = (await a2.request({ type: "self", row: true })) as {
      agent: Record<string, unknown>;
    };
    expect(early.agent.link_issue).toBeUndefined();

    // Past grace period: plain not linked line.
    later(3 * 60_000);
    const late = (await a2.request({ type: "self", row: true })) as {
      agent: Record<string, unknown>;
    };
    const rendered = selfText(late.agent);
    expect(rendered).toMatch(
      /not linked: no link proof reached the daemon, .+\/mcp/i,
    );
  });
});
