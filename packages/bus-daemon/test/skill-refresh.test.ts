import type { ChildProcess, spawn } from "node:child_process";
import { EventEmitter } from "node:events";
import { mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { describe, expect, it, vi } from "vitest";
import {
  createLaneSkillRefresher,
  createSkillRefresher,
  defaultSkillRefresher,
  readSkillVersion,
  runSkillCommand,
  SKILL_REFRESH_DEADLINE_MS,
  writeSkillVersion,
} from "../src/skill-refresh.ts";

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe("createSkillRefresher", () => {
  it("runs and stores version when server_version differs from stored", async () => {
    let stored: string | undefined = "1.0.0";
    const logs: string[] = [];
    const run = vi.fn(async () => 0);
    const refresher = createSkillRefresher({
      readStored: () => stored,
      writeStored: (v) => {
        stored = v;
      },
      run,
      log: (m) => logs.push(m),
    });

    await refresher.refresh("1.1.0");
    expect(run).toHaveBeenCalledTimes(1);
    expect(stored).toBe("1.1.0");
    expect(logs).toEqual([]);
  });

  it("does nothing when server_version matches stored", async () => {
    const run = vi.fn(async () => 0);
    const writeStored = vi.fn();
    const refresher = createSkillRefresher({
      readStored: () => "1.1.0",
      writeStored,
      run,
      log: vi.fn(),
    });

    await refresher.refresh("1.1.0");
    expect(run).not.toHaveBeenCalled();
    expect(writeStored).not.toHaveBeenCalled();
  });

  it("does nothing when server_version is empty or missing", async () => {
    const run = vi.fn(async () => 0);
    const writeStored = vi.fn();
    const refresher = createSkillRefresher({
      readStored: () => undefined,
      writeStored,
      run,
      log: vi.fn(),
    });

    await refresher.refresh("");
    await refresher.refresh("   ");
    await refresher.refresh(undefined);
    expect(run).not.toHaveBeenCalled();
    expect(writeStored).not.toHaveBeenCalled();
  });

  it("does not store and logs one line when run exits non-zero", async () => {
    let stored: string | undefined = "1.0.0";
    const logs: string[] = [];
    const run = vi.fn(async () => 1);
    const refresher = createSkillRefresher({
      readStored: () => stored,
      writeStored: (v) => {
        stored = v;
      },
      run,
      log: (m) => logs.push(m),
    });

    await refresher.refresh("1.1.0");
    expect(run).toHaveBeenCalledTimes(1);
    expect(stored).toBe("1.0.0");
    expect(logs).toHaveLength(1);
    expect(logs[0]).toContain("1.1.0");
  });

  it("includes sanitized failure detail on the log line (#3248)", async () => {
    const logs: string[] = [];
    const refresher = createSkillRefresher({
      readStored: () => undefined,
      writeStored: vi.fn(),
      run: async () => ({
        code: 1,
        detail:
          "\u001b[31mCould not read skill (503 Service Unavailable).\u001b[0m\nsecond line\r\n",
      }),
      log: (m) => logs.push(m),
    });

    await refresher.refresh("0.252.0");
    expect(logs).toEqual([
      "skill refresh failed (exit 1: Could not read skill (503 Service Unavailable).; second line) for instance version 0.252.0",
    ]);
    expect(logs[0]).not.toContain("\n");
    expect(logs[0]).not.toContain("\r");
    expect(logs[0]).not.toContain("\u001b");
  });

  it("bounds very long failure details to one short log line (#3248)", async () => {
    const logs: string[] = [];
    const refresher = createSkillRefresher({
      readStored: () => undefined,
      writeStored: vi.fn(),
      run: async () => ({ code: 1, detail: "x".repeat(2000) }),
      log: (m) => logs.push(m),
    });

    await refresher.refresh("0.252.0");
    expect(logs).toHaveLength(1);
    expect(logs[0]).toContain("exit 1: xxxxx");
    expect(logs[0]?.length).toBeLessThan(400);
  });

  it("does not store and logs one line when run rejects", async () => {
    let stored: string | undefined;
    const logs: string[] = [];
    const run = vi.fn(async () => {
      throw new Error("spawn failed");
    });
    const refresher = createSkillRefresher({
      readStored: () => stored,
      writeStored: (v) => {
        stored = v;
      },
      run,
      log: (m) => logs.push(m),
    });

    await refresher.refresh("1.2.0");
    expect(stored).toBeUndefined();
    expect(logs).toHaveLength(1);
    expect(logs[0]).toContain("spawn failed");
  });

  it("does not start a second refresh while one is in flight", async () => {
    let stored: string | undefined;
    const d = deferred<number>();
    const run = vi.fn(() => d.promise);
    const refresher = createSkillRefresher({
      readStored: () => stored,
      writeStored: (v) => {
        stored = v;
      },
      run,
      log: vi.fn(),
    });

    const first = refresher.refresh("1.1.0");
    const second = refresher.refresh("1.2.0");
    expect(run).toHaveBeenCalledTimes(1);
    await second;
    expect(stored).toBeUndefined();

    d.resolve(0);
    await first;
    expect(stored).toBe("1.1.0");
    expect(run).toHaveBeenCalledTimes(1);
  });

  it("onHello refreshes each instance on its own hello, with its own state", async () => {
    const stored = new Map<string, string>();
    const runs: string[] = [];
    const lanes = createLaneSkillRefresher((lane) =>
      createSkillRefresher({
        readStored: () => stored.get(lane.name),
        writeStored: (v) => {
          stored.set(lane.name, v);
        },
        run: async () => {
          runs.push(lane.hub);
          return 0;
        },
        log: vi.fn(),
      }),
    );
    const main = { name: "main", main: true, hub: "https://a.example" };
    const mit = { name: "mit-ai", main: false, hub: "https://b.example" };
    await lanes.onHello(main, "1.1.0");
    await lanes.onHello(mit, "2.0.0");
    await lanes.onHello(mit, "2.0.0");
    expect(runs).toEqual(["https://a.example", "https://b.example"]);
    expect(Object.fromEntries(stored)).toEqual({
      main: "1.1.0",
      "mit-ai": "2.0.0",
    });
    await lanes.onHello(
      { name: "../x", main: false, hub: "https://c.example" },
      "1.0.0",
    );
    expect(runs).toHaveLength(2);
  });
});

describe("refresh limits (#3203 review)", () => {
  it("ignores a version that is not a plain release string", async () => {
    const run = vi.fn(async () => 0);
    const r = createSkillRefresher({
      readStored: () => undefined,
      writeStored: vi.fn(),
      run,
      log: vi.fn(),
    });
    await r.refresh("1.0.0\nforged log line");
    await r.refresh("x".repeat(65));
    await r.refresh("\u001b[31m1.0");
    expect(run).not.toHaveBeenCalled();
  });

  it("tries a failed version once per daemon, and a new version again", async () => {
    const run = vi.fn(async () => 1);
    const logs: string[] = [];
    const r = createSkillRefresher({
      readStored: () => undefined,
      writeStored: vi.fn(),
      run,
      log: (m) => logs.push(m),
    });
    await r.refresh("2.0.0");
    await r.refresh("2.0.0");
    await r.refresh("2.0.0");
    expect(run).toHaveBeenCalledTimes(1);
    expect(logs).toHaveLength(1);
    await r.refresh("2.0.1");
    expect(run).toHaveBeenCalledTimes(2);
  });
});

describe("skill-version file helpers", () => {
  it("writes mode 0600 and reads back the stored version", () => {
    const dir = mkdtempSync(join(tmpdir(), "oa-skill-ver-"));
    const file = join(dir, "skill-version");
    expect(readSkillVersion(file)).toBeUndefined();

    writeSkillVersion(file, "0.106.0");
    expect(readSkillVersion(file)).toBe("0.106.0");
    if (process.platform !== "win32") {
      expect(statSync(file).mode & 0o777).toBe(0o600);
    }
  });
});

describe("runSkillCommand and defaultSkillRefresher (#3248)", () => {
  it("reports missing CLI entry with a reason", async () => {
    const res = await runSkillCommand(
      process.execPath,
      undefined,
      "https://mit-ai.example",
    );
    expect(res).toEqual({ code: 1, detail: "no CLI entry" });
  });

  it("passes --home and captures child stderr on non-zero exit", async () => {
    const dir = mkdtempSync(join(tmpdir(), "oa-skill-cmd-"));
    const argsFile = join(dir, "args.json");
    const entry = join(dir, "fake-cli.mjs");
    writeFileSync(
      entry,
      `import { writeFileSync } from "node:fs";
writeFileSync(${JSON.stringify(argsFile)}, JSON.stringify(process.argv.slice(2)));
process.stderr.write("Could not read this instance's skill (503 Service Unavailable).\\n");
process.exit(1);
`,
    );

    const busHome = join(dir, "bus-home");
    const res = await runSkillCommand(
      process.execPath,
      entry,
      "https://mit-ai.example",
      SKILL_REFRESH_DEADLINE_MS,
      { busHomeDir: busHome },
    );
    expect(res).toEqual({
      code: 1,
      detail: "Could not read this instance's skill (503 Service Unavailable).",
    });
    expect(JSON.parse(readFileSync(argsFile, "utf8"))).toEqual([
      "skill",
      "--refresh",
      "--instance",
      "https://mit-ai.example",
      "--home",
      busHome,
    ]);
  });

  it("drains large child stderr without hanging", async () => {
    const dir = mkdtempSync(join(tmpdir(), "oa-skill-big-"));
    const entry = join(dir, "big-stderr.mjs");
    writeFileSync(
      entry,
      `process.stderr.write("boom: " + "a".repeat(20000) + "\\n");
process.exit(1);
`,
    );
    const res = await runSkillCommand(
      process.execPath,
      entry,
      "https://mit-ai.example",
    );
    expect(res.code).toBe(1);
    expect(res.detail).toMatch(/^boom: a+/);
  });

  it("captures spawn errors instead of returning bare exit 1", async () => {
    const dir = mkdtempSync(join(tmpdir(), "oa-skill-enoent-"));
    const res = await runSkillCommand(
      join(dir, "no-such-node"),
      join(dir, "entry.mjs"),
      "https://mit-ai.example",
    );
    expect(res.code).toBe(1);
    expect(res.detail).toContain("ENOENT");
  });

  it("kills the child and reports timed out when the deadline expires", async () => {
    vi.useFakeTimers();
    try {
      const fake = new EventEmitter() as EventEmitter & {
        stderr: PassThrough;
        kill: ReturnType<typeof vi.fn>;
      };
      fake.stderr = new PassThrough();
      fake.kill = vi.fn();
      const fakeSpawn = vi.fn(() => fake as unknown as ChildProcess);

      const pending = runSkillCommand(
        process.execPath,
        "/fake/entry.mjs",
        "https://mit-ai.example",
        5000,
        { spawn: fakeSpawn as unknown as typeof spawn },
      );
      fake.stderr.write("still waiting on hub\n");
      await vi.advanceTimersByTimeAsync(5000);
      const res = await pending;
      expect(fake.kill).toHaveBeenCalledWith("SIGKILL");
      expect(res).toEqual({
        code: 124,
        detail: "timed out: still waiting on hub",
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it("defaultSkillRefresher logs the child reason and instance name for an added instance", async () => {
    const dir = mkdtempSync(join(tmpdir(), "oa-skill-default-"));
    const busHome = join(dir, "home");
    const argsFile = join(dir, "args.json");
    const entry = join(dir, "fake-cli.mjs");
    writeFileSync(
      entry,
      `import { writeFileSync } from "node:fs";
writeFileSync(${JSON.stringify(argsFile)}, JSON.stringify(process.argv.slice(2)));
process.stderr.write("Could not read this instance's skill from https://mit-ai.example/skill.md (503 Service Unavailable).\\n");
process.exit(1);
`,
    );

    const logs: string[] = [];
    const refresher = defaultSkillRefresher(
      busHome,
      (m) => logs.push(m),
      entry,
    );
    await refresher.onHello(
      { name: "mit-ai", main: false, hub: "https://mit-ai.example" },
      "0.252.0",
    );

    expect(logs).toEqual([
      "skill refresh failed (exit 1: Could not read this instance's skill from https://mit-ai.example/skill.md (503 Service Unavailable).) for instance version 0.252.0 (mit-ai)",
    ]);
    expect(
      readSkillVersion(join(busHome, "skill-version.mit-ai")),
    ).toBeUndefined();
    expect(JSON.parse(readFileSync(argsFile, "utf8"))).toEqual([
      "skill",
      "--refresh",
      "--instance",
      "https://mit-ai.example",
      "--home",
      busHome,
    ]);
  });
});
