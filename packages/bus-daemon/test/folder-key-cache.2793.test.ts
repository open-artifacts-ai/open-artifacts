// #2793 S6 + #6057: a folder's key resolves `.git` once per folder, not once
// per hello, and never spawns a `git` subprocess.
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { daemonHarness, stopAll } from "./helpers.ts";

const gitSubprocessCalls: string[][] = [];
vi.mock("node:child_process", async (orig) => {
  const real = await orig<typeof import("node:child_process")>();
  return {
    ...real,
    execFileSync: ((cmd: string, args: string[], ...rest: unknown[]) => {
      if (cmd === "git") gitSubprocessCalls.push(args);
      return (real.execFileSync as (...a: unknown[]) => unknown)(
        cmd,
        args,
        ...rest,
      );
    }) as typeof real.execFileSync,
  };
});

const folderKeyCalls: string[] = [];
vi.mock("../src/folders.ts", async (orig) => {
  const real = await orig<typeof import("../src/folders.ts")>();
  return {
    ...real,
    folderKey: ((
      cwd: string,
      gitRoot?: (dir: string) => string | null,
    ): string => {
      folderKeyCalls.push(cwd);
      return real.folderKey(cwd, gitRoot);
    }) as typeof real.folderKey,
  };
});

afterEach(stopAll);

describe("folder key cache (#2793 S6)", () => {
  it("resolves folderKey once for a folder however many sessions say hello there, without spawning git", async () => {
    const home = mkdtempSync(join(tmpdir(), "ob-2793-fk-"));
    mkdirSync(join(home, "instances"), { recursive: true, mode: 0o700 });
    writeFileSync(
      join(home, "instances", "b.json"),
      JSON.stringify({
        name: "b",
        hub: "http://127.0.0.1:9",
        machine_id: "",
        label: "l",
        machine_token: `oa_machine_${"b".repeat(28)}7f3a`,
      }),
      { mode: 0o600 },
    );
    writeFileSync(
      join(home, "machine.json"),
      JSON.stringify({
        hub: "http://127.0.0.1:8",
        machine_id: "m1",
        label: "l",
        machine_token: `oa_machine_${"a".repeat(28)}7f3a`,
      }),
      { mode: 0o600 },
    );
    const cwd = mkdtempSync(join(tmpdir(), "ob-2793-fk-cwd-"));
    const h = await daemonHarness({ instancesHome: home });
    gitSubprocessCalls.length = 0;
    folderKeyCalls.length = 0;
    for (const ref of ["r1", "r2", "r3"]) await h.adapter(ref, { cwd });
    const mine = folderKeyCalls.filter((c) => c === cwd);
    expect(mine).toHaveLength(1);
    expect(gitSubprocessCalls).toEqual([]);
    expect(h.daemon.agents.byRef("r3")).toBeDefined();
  });
});
