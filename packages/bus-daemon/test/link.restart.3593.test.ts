// #3593: a daemon restart while `ps` cannot answer (a loaded Mac) must never
// wipe the saved proof hashes of a Claude process that still runs. An unknown
// start time is unknown, not "another process". Waits are signals, never sleeps.
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { daemonLinkProof } from "@oa/bus-ipc";
import { ProcStartUnknownError } from "@oa/bus-ipc/process-start";
import { BUS_CAPS } from "@oa/bus-protocol";
import { afterEach, describe, expect, it, vi } from "vitest";
import { daemonHarness, stopAll } from "./helpers.ts";

afterEach(async () => {
  await stopAll();
});

const HASH = "a".repeat(64);
const PID = 4242;

function world() {
  const d = mkdtempSync(join(tmpdir(), "ob-l3593-"));
  const home = mkdtempSync(join(tmpdir(), "ob-l3593h-"));
  const linksFile = join(home, "l.json");
  const stashFile = join(home, "s.json");
  /** "ok": the real start; "null": unreadable; "timeout": ps timed out. */
  const state = { read: "ok" as "ok" | "null" | "timeout", reads: 0 };
  writeFileSync(
    join(d, `${PID}.json`),
    JSON.stringify({
      pid: PID,
      sessionId: "s-a",
      procStart: "t0",
      name: "open-artifacts-9e",
      messagingSocketPath: "",
      cwd: "/repo",
    }),
  );
  const boot = async () => {
    const h = await daemonHarness({
      claude: {
        sessionsDir: d,
        socketsDir: join(d, "r"),
        syncMs: 20,
        procStart: () => {
          state.reads += 1;
          if (state.read === "timeout") throw new ProcStartUnknownError(PID);
          return state.read === "null" ? null : "t0";
        },
        isRunning: () => true,
        linksFile,
        stashFile,
      },
    });
    h.toDaemon({
      id: "w",
      type: "hello_ok",
      machine_id: "1".repeat(16),
      machine_label: "laptop",
      server_version: "1",
      caps: [BUS_CAPS.ids, BUS_CAPS.link],
    });
    return h;
  };
  const register = async (h: Awaited<ReturnType<typeof boot>>) => {
    const up = await h.next("agent_up");
    h.toDaemon({
      id: up.id,
      type: "agent_ok",
      agent_ref: "s-a",
      bus_name: "open-artifacts-9e",
    });
  };
  return { boot, register, linksFile, state };
}

const savedLinks = (file: string) =>
  JSON.parse(readFileSync(file, "utf8")).links as unknown[];

describe("an unreadable start time never wipes saved hashes (#3593)", () => {
  for (const read of ["null", "timeout"] as const) {
    it(`keeps claude-links.json through a restart when the start time reads ${read}, then replays`, async () => {
      const w = world();
      const one = await w.boot();
      await w.register(one);
      await daemonLinkProof({ path: one.socketPath, pid: PID, hash: HASH });
      await vi.waitFor(() => expect(one.of("link_bind")).toHaveLength(1));
      expect(savedLinks(w.linksFile)).toEqual([
        { pid: PID, procStart: "t0", hashes: [HASH] },
      ]);
      await one.daemon.stop();

      // Restart while every start-time read fails.
      w.state.read = read;
      const before = w.state.reads;
      const two = await w.boot();
      // Signal: the restarted daemon has read start times (load + sync ticks).
      await vi.waitFor(() => expect(w.state.reads).toBeGreaterThan(before + 2));
      expect(savedLinks(w.linksFile)).toEqual([
        { pid: PID, procStart: "t0", hashes: [HASH] },
      ]);

      // `ps` answers again: the session is adopted and its hash replayed.
      w.state.read = "ok";
      await w.register(two);
      await vi.waitFor(() => expect(two.of("link_bind")).toHaveLength(1));
      expect(two.of("link_bind")[0]).toMatchObject({
        agent_ref: "s-a",
        hash: HASH,
      });
    });
  }
});
