// #3593: socket adapters (Pi, omp, Hermes, OpenClaw, CyberStrike, socket
// OpenCode) stay linked through a daemon restart, and a link_proof says bound
// only once the hub took it. Waits are signals (a frame, a reply), never sleeps.
import { mkdtempSync, readFileSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ADAPTER_CAPS } from "@oa/bus-ipc";
import { BUS_CAPS } from "@oa/bus-protocol";
import { afterEach, describe, expect, it, vi } from "vitest";
import { daemonHarness, stopAll } from "./helpers.ts";

afterEach(async () => {
  vi.useRealTimers();
  await stopAll();
});

const HASH = "a".repeat(64);
const hermes = {
  kind: "hermes" as const,
  pid: 4242,
  attest: { proc_start: "t" },
  caps: [ADAPTER_CAPS.link],
};
const HUB_CAPS = [BUS_CAPS.ids, BUS_CAPS.link, BUS_CAPS.linkArg];

function world(timing: { linkBoundWaitMs?: number } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "ob-al3593-"));
  const adapterLinksFile = join(dir, "adapter-links.json");
  const state = { start: "t0" as string | null };
  const boot = async (hub: { answerLinkBind?: boolean } = {}) => {
    const h = await daemonHarness(
      {
        claude: {
          sessionsDir: mkdtempSync(join(tmpdir(), "ob-al3593s-")),
          socketsDir: join(dir, "r"),
          linksFile: join(dir, "claude-links.json"),
          adapterLinksFile,
          procStart: () => state.start,
          isRunning: () => true,
          ...timing,
        },
      },
      hub,
    );
    h.toDaemon({
      id: "w",
      type: "hello_ok",
      machine_id: "1".repeat(16),
      machine_label: "laptop",
      server_version: "1",
      caps: HUB_CAPS,
    });
    await h.quiet();
    return h;
  };
  return { boot, adapterLinksFile, state };
}

// The hub WebSocket and the adapter IPC socket have no shared ordering.
// Finish the replay triggered by agent_ok before submitting a fresh proof.
async function registerA(h: Awaited<ReturnType<typeof daemonHarness>>) {
  const up = await h.next("agent_up");
  expect(up.agent_ref).toBe("A");
  h.toDaemon({ id: up.id, type: "agent_ok", agent_ref: "A", bus_name: "a" });
  await h.quiet();
}

describe("link_proof waits for the hub's link_bound (#3593)", () => {
  it("says bound once the hub answered link_bound", async () => {
    const w = world();
    const h = await w.boot();
    const a = await h.adapter("A", hermes);
    const r = await a.request({ type: "link_proof", hash: HASH } as never);
    expect(r).toMatchObject({ type: "link_proofed", bound: true });
  });

  it("says not bound when the hub refuses the bind", async () => {
    const w = world();
    const h = await w.boot({ answerLinkBind: false });
    const a = await h.adapter("A", hermes);
    const reply = a.request({ type: "link_proof", hash: HASH } as never);
    const bind = await h.next("link_bind");
    h.toDaemon({
      id: bind.id,
      type: "error",
      code: "not_registered",
      message: "agent_ref is not registered on this socket",
    });
    expect(await reply).toMatchObject({ type: "link_proofed", bound: false });
  });

  it("says not bound when the hub never answers, and keeps the hash for the next register", async () => {
    const w = world({ linkBoundWaitMs: 50 });
    const h = await w.boot({ answerLinkBind: false });
    const a = await h.adapter("A", hermes);
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const reply = a.request({ type: "link_proof", hash: HASH } as never);
    await h.next("link_bind");
    await vi.advanceTimersByTimeAsync(50);
    expect(await reply).toMatchObject({ type: "link_proofed", bound: false });
    expect(h.of("link_bind").map((f) => f.hash)).toEqual([HASH]);
    await registerA(h);
    expect(h.of("link_bind").map((f) => f.hash)).toEqual([HASH, HASH]);
  });
});

describe("socket-adapter proofs survive a daemon restart (#3593)", () => {
  it("replays the held hash after a restart, with no new link_proof", async () => {
    const w = world();
    const one = await w.boot();
    const a = await one.adapter("A", hermes);
    expect(
      await a.request({ type: "link_proof", hash: HASH } as never),
    ).toMatchObject({ bound: true });
    expect(statSync(w.adapterLinksFile).mode & 0o777).toBe(0o600);
    expect(JSON.parse(readFileSync(w.adapterLinksFile, "utf8")).links).toEqual([
      { ref: "A", pid: 4242, procStart: "t0", hashes: [HASH] },
    ]);
    await one.daemon.stop();

    const two = await w.boot();
    await two.adapter("A", hermes);
    await registerA(two);
    expect(two.of("link_bind")).toMatchObject([{ agent_ref: "A", hash: HASH }]);
  });

  it("an unknown start keeps the saved row but replays nothing; a later other start drops it", async () => {
    const w = world();
    const one = await w.boot();
    const a = await one.adapter("A", hermes);
    await a.request({ type: "link_proof", hash: HASH } as never);
    await one.daemon.stop();

    w.state.start = null;
    const two = await w.boot();
    await two.adapter("A", hermes);
    await registerA(two);
    expect(two.of("link_bind")).toEqual([]);
    const H2 = "c".repeat(64);
    const b = await two.adapter("B", { ...hermes, pid: 4343 });
    expect(
      await b.request({ type: "link_proof", hash: H2 } as never),
    ).toMatchObject({ bound: true });
    // Retained, not replayed: the process could not be verified.
    expect(two.of("link_bind").map((f) => f.hash)).toEqual([H2]);
    const links = () =>
      JSON.parse(readFileSync(w.adapterLinksFile, "utf8")).links as {
        ref: string;
      }[];
    expect(links().map((l) => l.ref)).toContain("A");

    // The pid now shows another start: the next save drops A's row.
    w.state.start = "t9";
    const H3 = "d".repeat(64);
    expect(
      await b.request({ type: "link_proof", hash: H3 } as never),
    ).toMatchObject({ bound: true });
    expect(links().map((l) => l.ref)).not.toContain("A");
  });

  it("a reused pid (another start time) gets nothing", async () => {
    const w = world();
    const one = await w.boot();
    const a = await one.adapter("A", hermes);
    await a.request({ type: "link_proof", hash: HASH } as never);
    await one.daemon.stop();

    w.state.start = "t9";
    const two = await w.boot();
    const b = await two.adapter("A", hermes);
    await registerA(two);
    expect(two.of("link_bind")).toEqual([]);
    const H2 = "b".repeat(64);
    expect(
      await b.request({ type: "link_proof", hash: H2 } as never),
    ).toMatchObject({ bound: true });
    expect(two.of("link_bind").map((f) => f.hash)).toEqual([H2]);
  });
});
