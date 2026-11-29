// #3289: transient link-proof failures (daemon unreachable/timeout or
// process_not_matched under load) are retried automatically without a manual
// /mcp reconnect; persistent failures report a plain "not linked: <reason>,
// <what to do>" line in `self`. Zero sleeps: fake Date clock and signals only.
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { daemonLinkProofResult, selfText } from "@oa/bus-ipc";
import { BUS_CAPS } from "@oa/bus-protocol";
import { afterEach, describe, expect, it, vi } from "vitest";
import { readPendingProofs, writePendingProof } from "../src/claude-pending.ts";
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
  return { h, sessionsDir, pendingDir, mcpConfigFile };
}

describe("automatic retry of transient Claude Code link proofs (#3289)", () => {
  it("retries transient no_process_start (process_not_matched) automatically and links with zero /mcp reconnect", async () => {
    let currentStart: string | null = "t0";
    const s = await startScene({ procStart: () => currentStart });

    // Transient ps failure during mcp-proof's initial link_proof call.
    currentStart = null;
    const first = await daemonLinkProofResult({
      path: s.h.socketPath,
      pid: 4242,
      hash: HASH,
    });
    expect(first).toEqual({ bound: false, reason: "no_process_start" });
    expect(s.h.of("link_bind")).toHaveLength(0);

    // mcp-proof spooled the hash into pendingDir for automatic retry.
    writePendingProof(s.pendingDir, {
      v: 1,
      pid: 4242,
      hash: HASH,
      at: Date.now(),
      reason: "process_not_matched",
    });

    // Sync tick while ps is STILL failing: proof stays queued, not dropped yet.
    s.h.daemon.syncNow();
    expect(s.h.of("link_bind")).toHaveLength(0);
    expect(readPendingProofs(s.pendingDir)).toHaveLength(1);

    // ps recovers: next sync tick binds the hash automatically and sends link_bind!
    currentStart = "t0";
    s.h.daemon.syncNow();
    const bind = await s.h.next("link_bind");
    expect(bind).toMatchObject({ agent_ref: "s-design", hash: HASH });
    expect(readPendingProofs(s.pendingDir)).toHaveLength(0);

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

    const { h } = await startScene({ pendingDir });
    // Daemon startup + initial sync binds the spooled proof automatically.
    await vi.waitFor(() => expect(h.of("link_bind")).toHaveLength(1));
    expect(h.of("link_bind")[0]).toMatchObject({
      agent_ref: "s-design",
      hash: HASH,
    });
    expect(readPendingProofs(pendingDir)).toHaveLength(0);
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

    const { h } = await startScene({ pendingDir, procStart: () => "t0" });
    h.daemon.syncNow();
    expect(h.of("link_bind")).toHaveLength(0);
    expect(readPendingProofs(pendingDir)).toHaveLength(0);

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

  it("reports a plain 'not linked: <reason>, <what to do>' line in self when process_not_matched persists past retry window", async () => {
    let currentStart: string | null = "t0";
    const { h, pendingDir } = await startScene({
      procStart: () => currentStart,
    });

    // Simulate persistent ps failure past the 1-minute retry window.
    currentStart = null;
    writePendingProof(pendingDir, {
      v: 1,
      pid: 4242,
      hash: HASH,
      at: Date.now(),
      reason: "process_not_matched",
    });
    later(61_000);
    h.daemon.syncNow();
    expect(readPendingProofs(pendingDir)).toHaveLength(0);
    expect(h.of("link_bind")).toHaveLength(0);

    const adapter = await h.adapter("s-design", {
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
