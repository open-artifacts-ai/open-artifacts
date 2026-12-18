import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { busHome } from "@oa/bus-adapter-claude-code";
import { BUS_CAPS } from "@oa/bus-protocol";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { isDefaultHome } from "../src/config.ts";
import { daemonHarness, eventCounter, stopAll } from "./helpers.ts";

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
});
afterEach(async () => {
  await stopAll();
  vi.useRealTimers();
});

const writeSession = (d: string, pid: number, ref = `s${pid}`, cwd = "/repo") =>
  writeFileSync(
    join(d, `${pid}.json`),
    JSON.stringify({
      pid,
      sessionId: ref,
      procStart: "t0",
      name: "npm-test",
      messagingSocketPath: `/tmp/cc-socks/${pid}.sock`,
      cwd,
    }),
  );

// One sessions dir shared by every bus on the machine, as ~/.claude/sessions is.
const shared = (running: Set<number>) => {
  const d = mkdtempSync(join(tmpdir(), "ob-2806-"));
  return {
    d,
    deps: {
      sessionsDir: d,
      socketsDir: join(d, "sinks"),
      syncMs: 20,
      procStart: (pid: number) => (running.has(pid) ? "t0" : null),
      isRunning: (pid: number) => running.has(pid),
    },
  };
};
/**
 * The fake sync interval moved over the 150 ms the test covers (checked: the
 * syncs ran), then what they sent has arrived: an announcement would have gone by now.
 */
const ticks = async (
  syncs: ReturnType<typeof eventCounter>,
  h: { quiet: () => Promise<void> },
) => {
  const before = syncs.count;
  await vi.advanceTimersByTimeAsync(150);
  expect(syncs.count - before).toBeGreaterThanOrEqual(7);
  await h.quiet();
};

describe("a second bus home claims only its own Claude sessions (#2806)", () => {
  it("decides the default home from the resolved path alone", () => {
    expect(isDefaultHome(busHome({}))).toBe(true);
    expect(isDefaultHome(join(tmpdir(), ".oa-bus-other"))).toBe(false);
  });

  it("two daemons, one sessions dir: the second home announces nothing it only scanned", async () => {
    const running = new Set([4242]);
    const { d, deps } = shared(running);
    writeSession(d, 4242);
    const main = await daemonHarness({ claude: { ...deps, discover: true } });
    const syncs = eventCounter();
    const second = await daemonHarness({
      claude: { ...deps, discover: false, onSync: () => syncs.hook() },
    });
    expect(await main.next("agent_up")).toMatchObject({ agent_ref: "s4242" });
    await ticks(syncs, second);
    expect(second.of("agent_up")).toEqual([]);
    expect(second.daemon.agents.byRef("s4242")).toBeUndefined();
  });

  it("the second home keeps a session its own adapter said hello for, and the scan still tracks it", async () => {
    const running = new Set([4242]);
    const { d, deps } = shared(running);
    writeSession(d, 4242);
    const second = await daemonHarness({
      claude: { ...deps, discover: false },
    });
    await second.adapter("s4242", { kind: "claude-code", pid: 4242 });
    expect(await second.next("agent_up")).toMatchObject({
      agent_ref: "s4242",
    });
    running.delete(4242);
    await vi.waitFor(() =>
      expect(second.daemon.agents.byRef("s4242")?.live).toBe(false),
    );
  });

  it("follows /clear in its admitted process before the new chat uses the bus", async () => {
    const { d, deps } = shared(new Set([4242, 4343]));
    writeSession(d, 4242);
    const syncs = eventCounter();
    const h = await daemonHarness({
      claude: { ...deps, discover: false, onSync: () => syncs.hook() },
    });
    h.toDaemon({
      id: "w",
      type: "hello_ok",
      machine_id: "1".repeat(16),
      machine_label: "laptop",
      server_version: "1",
      caps: [BUS_CAPS.mailbox],
    });
    await h.adapter("s4242", {
      kind: "claude-code",
      pid: 4242,
      cwd: "/repo",
      proposed_name: "Maintainer",
    });
    await h.next("agent_up");
    writeSession(d, 4242, "fresh");
    writeSession(d, 4343);
    await ticks(syncs, h);
    expect(h.of("agent_up").map((f) => f.agent_ref)).toEqual([
      "s4242",
      "fresh",
    ]);
    expect(h.of("agent_up")[1]).toMatchObject({
      replaces: "s4242",
      proposed_name: "Maintainer",
    });
    expect(h.daemon.agents.byRef("s4242")?.live).toBe(false);

    writeSession(d, 4242, "another-project", "/other");
    await ticks(syncs, h);
    expect(h.daemon.agents.byRef("another-project")).toBeUndefined();
  });

  it("the default home leaves a session started for another home alone", async () => {
    const running = new Set([4242, 4343]);
    const { d, deps } = shared(running);
    writeSession(d, 4242);
    writeSession(d, 4343);
    const syncs = eventCounter();
    const main = await daemonHarness({
      claude: {
        ...deps,
        discover: true,
        onSync: () => syncs.hook(),
        homeOf: (pid: number) =>
          pid === 4343 ? join(tmpdir(), ".oa-bus-other") : undefined,
      },
    });
    expect(await main.next("agent_up")).toMatchObject({ agent_ref: "s4242" });
    await ticks(syncs, main);
    expect(main.of("agent_up").map((f) => f.agent_ref)).toEqual(["s4242"]);
  });
});
