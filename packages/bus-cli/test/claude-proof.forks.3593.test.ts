// #3593: the Claude proof helper reads the process table at most once per run
// on macOS (one `ps` snapshot, not 8 to 20 forks), and falls back to the
// procStart Claude wrote in ~/.claude/sessions/<pid>.json. No timers, no sleeps.
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  mcpProof,
  type PsRow,
  parsePsSnapshot,
  processReads,
  sessionFileStart,
} from "../src/commands/mcp-proof.ts";
import { fakeCtx } from "./fake.ts";

const START = "Wed Dec  3 10:00:00 2026";
const table = new Map<number, PsRow>([
  [50, { ppid: 45, name: "sh", start: "Wed Dec  3 10:05:00 2026" }],
  [45, { ppid: 40, name: "node", start: "Wed Dec  3 10:05:00 2026" }],
  [40, { ppid: 30, name: "claude", start: START }],
  [30, { ppid: 1, name: "zsh", start: "Tue Dec  2 09:00:00 2026" }],
]);

describe("parsePsSnapshot (#3593)", () => {
  it("keeps lstart's own spacing and Claude's versions path", () => {
    const out = [
      `   40    30 ${START} /Users/me/.local/share/claude/versions/2.1.332`,
      "   30     1 Tue Dec  2 09:00:00 2026 /bin/zsh",
      "   99     1 Thu Dec 31 23:59:59 2026 /usr/bin/some thing",
      "garbage line",
    ].join("\n");
    const rows = parsePsSnapshot(out);
    expect(rows.get(40)).toEqual({
      ppid: 30,
      name: "/Users/me/.local/share/claude/versions/2.1.332",
      start: START,
    });
    expect(rows.get(30)).toEqual({
      ppid: 1,
      name: "zsh",
      start: "Tue Dec  2 09:00:00 2026",
    });
    expect(rows.get(99)?.name).toBe("some thing");
    expect(rows.size).toBe(3);
  });
});

describe("processReads (#3593)", () => {
  it("takes one snapshot for every ancestor and start-time read in a run", () => {
    let snaps = 0;
    let perPid = 0;
    const r = processReads({
      linux: false,
      snapshot: () => {
        snaps += 1;
        return table;
      },
      readProc: () => {
        perPid += 1;
        return null;
      },
      sessionStart: () => null,
    });
    for (let i = 0; i < 5; i += 1) {
      expect(r.proc(50)).toEqual({ ppid: 45, name: "sh" });
      expect(r.proc(40)).toEqual({ ppid: 30, name: "claude" });
      expect(r.procStart(40)).toBe(START);
    }
    expect(snaps).toBe(1);
    expect(perPid).toBe(0);
  });

  it("whole helper run, Claude found and proof spooled: still one snapshot", async () => {
    let snaps = 0;
    const reads = processReads({
      linux: false,
      snapshot: () => {
        snaps += 1;
        return table;
      },
      sessionStart: () => null,
    });
    const ctx = fakeCtx();
    const linked: number[] = [];
    await mcpProof({}, ctx, {
      ...reads,
      canSpool: () => false,
      link: async (pid) => {
        linked.push(pid);
        return true;
      },
      random: () => Buffer.alloc(32, 7),
      ppid: 50,
      currentPpid: () => 50,
    });
    expect(linked).toEqual([40]);
    expect(JSON.parse(ctx.raw())).toHaveProperty("X-OA-Agent-Proof-Token");
    expect(snaps).toBe(1);
  });

  it("a failed snapshot falls back to one read per pid, and the start time to the session file", () => {
    const r = processReads({
      linux: false,
      snapshot: () => null,
      readProc: (pid) => (pid === 40 ? { ppid: 30, name: "claude" } : null),
      sessionStart: (pid) => (pid === 40 ? START : null),
    });
    expect(r.proc(40)).toEqual({ ppid: 30, name: "claude" });
    expect(r.procStart(40)).toBe(START);
    expect(r.procStart(41)).toBeNull();
  });

  it("on Linux reads /proc live and falls back to the session file", () => {
    const r = processReads({
      linux: true,
      snapshot: () => {
        throw new Error("never on Linux");
      },
      readProc: () => ({ ppid: 1, name: "claude" }),
      procStart: (pid) => (pid === 40 ? "12345" : null),
      sessionStart: (pid) => (pid === 41 ? "777" : null),
    });
    expect(r.proc(40)).toEqual({ ppid: 1, name: "claude" });
    expect(r.procStart(40)).toBe("12345");
    expect(r.procStart(41)).toBe("777");
  });
});

describe("sessionFileStart (#3593)", () => {
  it("reads procStart from Claude's own <pid>.json, nothing otherwise", () => {
    const dir = mkdtempSync(join(tmpdir(), "ob-sfs-"));
    mkdirSync(dir, { recursive: true });
    writeFileSync(
      join(dir, "40.json"),
      JSON.stringify({ pid: 40, sessionId: "s", procStart: START }),
    );
    writeFileSync(join(dir, "41.json"), JSON.stringify({ sessionId: "s" }));
    writeFileSync(join(dir, "42.json"), "{not json");
    expect(sessionFileStart(40, dir)).toBe(START);
    expect(sessionFileStart(41, dir)).toBeNull();
    expect(sessionFileStart(42, dir)).toBeNull();
    expect(sessionFileStart(43, dir)).toBeNull();
  });
});
