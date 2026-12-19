import { execFileSync } from "node:child_process";
import {
  constants,
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  desktopProxyEntry,
  installBusLauncher,
  launcherPaths,
} from "../src/main/bus-launcher.ts";
import {
  createConnectorVerifier,
  type Launch,
  testConnector,
} from "../src/main/connector-self-test.ts";

describe("Desktop probe scheduling (#4889)", () => {
  const origin = "https://hq.open-artifacts.app";
  const launch = (command: string): Launch => ({ command, args: [], env: {} });
  const active = () => true;
  function signal() {
    let resolve!: () => void;
    const promise = new Promise<void>((done) => {
      resolve = done;
    });
    return { promise, resolve };
  }

  it("runs one launcher at a time and skips stale queued setups", async () => {
    const app = signal();
    const memory = signal();
    const appStarted = signal();
    const memoryStarted = signal();
    const calls: string[] = [];
    const verify = createConnectorVerifier(async ({ command }) => {
      calls.push(command);
      if (command === "app") {
        appStarted.resolve();
        await app.promise;
      }
      if (command === "memory") {
        memoryStarted.resolve();
        await memory.promise;
        throw new Error("offline");
      }
      return { ok: true };
    });
    const first = verify(launch("app"), launch("memory"), origin, active);
    let current = true;
    const stale = verify(launch("stale"), launch("old"), origin, () => current);
    const last = verify(launch("next"), undefined, origin, active);
    await appStarted.promise;
    expect(calls).toEqual(["app"]);
    app.resolve();
    await memoryStarted.promise;
    expect(calls).toEqual(["app", "memory"]);
    current = false;
    memory.resolve();
    expect(await first).toMatchObject({
      ok: false,
      services: {
        main: { ok: true },
        memory: { ok: false, stage: "launch" },
      },
    });
    expect(await stale).toEqual({ ok: false, error: "changed" });
    expect(await last).toEqual({ ok: true, services: { main: { ok: true } } });
    expect(calls).toEqual(["app", "memory", "next"]);
  });

  it("never starts Memory after a failed app probe or a change to the saved setup", async () => {
    let current = true;
    const calls: string[] = [];
    const verify = createConnectorVerifier(async ({ command }) => {
      calls.push(command);
      if (command === "failed")
        return { ok: false, stage: "initialize", error: "unavailable" };
      if (command === "edited") current = false;
      return { ok: true };
    });
    const check = (name: string) =>
      verify(launch(name), launch("memory"), origin, () => current);
    expect(await check("failed")).toEqual({
      ok: false,
      error: "unavailable",
      services: {
        main: { ok: false, stage: "initialize", error: "unavailable" },
      },
    });
    expect(await check("edited")).toEqual({ ok: false, error: "changed" });
    expect(calls).toEqual(["failed", "edited"]);
  });

  it("reports a Memory failure only for the current workspace", async () => {
    let current = true;
    const verify = createConnectorVerifier(async ({ command }) => {
      if (command === "app") return { ok: true };
      if (command === "switch") current = false;
      return { ok: false, stage: "tools/list", error: "unavailable" };
    });
    const check = (name: string) =>
      verify(launch("app"), launch(name), origin, () => current);
    expect(await check("memory")).toEqual({
      ok: false,
      error: "Memory didn’t connect.",
      services: {
        main: { ok: true },
        memory: { ok: false, stage: "tools/list", error: "unavailable" },
      },
    });
    expect(await check("switch")).toEqual({ ok: false, error: "changed" });
  });

  it("recovers from a rejected launcher and discards results after a workspace change", async () => {
    let current = true;
    const verify = createConnectorVerifier(async ({ command }) => {
      if (command === "broken") throw new Error("spawn failure");
      if (command === "switch") current = false;
      return { ok: true };
    });
    const failed = verify(launch("broken"), undefined, origin, active);
    const changed = verify(launch("switch"), undefined, origin, () => current);
    const next = verify(launch("app"), launch("memory"), origin, active);
    expect(await failed).toMatchObject({
      ok: false,
      services: { main: { ok: false, stage: "launch" } },
    });
    expect(await changed).toEqual({ ok: false, error: "changed" });
    expect(await next).toEqual({
      ok: true,
      services: { main: { ok: true }, memory: { ok: true } },
    });
  });

  it.each(["app", "memory"])(
    "discards a late %s retry when the saved setup changes",
    async (service) => {
      const started = signal();
      const complete = signal();
      let current = true;
      let attempts = 0;
      const calls: string[] = [];
      const verify = createConnectorVerifier(async ({ command }) => {
        calls.push(command);
        if (command === service) {
          if (++attempts === 1)
            return {
              ok: false,
              stage: "initialize",
              timedOut: true,
              error: "slow",
            };
          started.resolve();
          await complete.promise;
        }
        return { ok: true };
      });
      const pending = verify(
        launch("app"),
        launch("memory"),
        origin,
        () => current,
      );
      await started.promise;
      current = false;
      complete.resolve();
      expect(await pending).toEqual({ ok: false, error: "changed" });
      expect(calls).toEqual(
        service === "app" ? ["app", "app"] : ["app", "memory", "memory"],
      );
    },
  );

  it("does not retry a timeout after the session changed", async () => {
    let active = true;
    const probe = vi.fn<typeof testConnector>(async () => {
      active = false;
      return { ok: false, stage: "initialize", timedOut: true, error: "slow" };
    });
    const verify = createConnectorVerifier(probe);
    expect(
      await verify(launch("app"), launch("memory"), origin, () => active),
    ).toEqual({ ok: false, error: "changed" });
    expect(probe).toHaveBeenCalledOnce();
  });
});

describe("private launcher and stdio failure boundaries (#4847)", () => {
  let dir: string;
  let home: string;
  const origin = "https://hq.open-artifacts.app";
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "oa launcher "));
    home = join(dir, ".oa-bus");
  });
  afterEach(() => {
    vi.useRealTimers();
    rmSync(dir, {
      recursive: true,
      force: true,
      maxRetries: 10,
      retryDelay: 100,
    });
  });
  it("can still run the native interpreter after the app moves and refreshes the same paths", async () => {
    const app = join(
      dir,
      "AppTranslocation",
      "Open Artifacts.app",
      "Contents",
      "Resources",
    );
    const runtime = join(app, "runtime");
    mkdirSync(runtime, { recursive: true });
    const node = process.platform === "win32" ? "node.exe" : "node";
    copyFileSync(
      process.execPath,
      join(runtime, node),
      constants.COPYFILE_FICLONE,
    );
    writeFileSync(join(runtime, "oa-bus.mjs"), "console.log(process.version);");
    const { command, script } = launcherPaths(home);
    expect(await installBusLauncher(home, app)).toEqual([command, script]);
    const entry = desktopProxyEntry(home, origin);
    expect(entry).toEqual({
      command,
      args: [script, "mcp", "open-artifacts", "--instance", origin],
      env: { OA_BUS_HOME: home },
    });
    if (process.platform !== "win32") {
      expect(statSync(command).mode & 0o777).toBe(0o700);
      expect(statSync(script).mode & 0o777).toBe(0o600);
    }
    const moved = join(dir, "moved");
    renameSync(app, moved);
    const run = () =>
      execFileSync(entry.command, entry.args, {
        encoding: "utf8",
        env: { ...entry.env, SystemRoot: process.env.SystemRoot, PATH: "" },
        windowsHide: true,
      }).trim();
    expect(run()).toBe(process.version);
    const existing = statSync(command);
    writeFileSync(
      join(moved, "runtime", "oa-bus.mjs"),
      "console.log(process.argv.at(-1));",
    );
    expect(await installBusLauncher(home, moved)).toEqual([command, script]);
    expect(statSync(command).ino).toBe(existing.ino);
    expect(run()).toBe(origin);
  }, 20000);
  it.skipIf(process.platform === "win32")(
    "refuses a redirected launcher or bundled source",
    async () => {
      const resources = join(dir, "resources");
      mkdirSync(join(resources, "runtime"), { recursive: true });
      const other = join(dir, "other");
      writeFileSync(other, "leave alone", { mode: 0o600 });
      symlinkSync(other, join(resources, "runtime", "node"));
      await expect(installBusLauncher(home, resources)).rejects.toThrow(
        "symlink",
      );
      mkdirSync(join(dir, "runtime"));
      writeFileSync(join(dir, "runtime", "node"), "source");
      symlinkSync(other, launcherPaths(home).command);
      await expect(installBusLauncher(home, dir)).rejects.toThrow(
        "Unsafe bus file",
      );
      expect(readFileSync(other, "utf8")).toBe("leave alone");
    },
  );
  it("selects a native executable on Windows and never needs a shell", () => {
    for (const platform of ["win32", "linux", "darwin"] as const) {
      const entry = desktopProxyEntry(home, origin, platform);
      expect(entry.command).toBe(
        join(
          home,
          "runtime",
          "desktop",
          platform === "win32" ? "node.exe" : "node",
        ),
      );
      expect(Object.keys(entry.env)).toEqual(["OA_BUS_HOME"]);
    }
  });
  // Failure tests use ordinary processes, never a successful MCP stand-in.
  const processLaunch = (source: string) => ({
    command: process.execPath,
    args: ["-e", source, "--", "--instance", origin],
    env: { OA_BUS_HOME: home },
  });
  it("refuses a foreign origin before trying to start the process", async () => {
    const launch = desktopProxyEntry(home, origin);
    expect(
      await testConnector(launch, "https://artifacts.leourbina.com"),
    ).toEqual({
      ok: false,
      stage: "config",
      error: "The connector points to a different workspace.",
    });
  });
  it("surfaces early stderr and removes credential bytes even across chunks", async () => {
    const launch = processLaunch(
      'process.stderr.write("Not enrolled. oa_ma"); process.stderr.write("chine_privatevalue Bearer privatevalue");process.exitCode=2',
    );
    const result = await testConnector(launch, origin);
    expect(result).toEqual({
      ok: false,
      stage: "initialize",
      error: "Not enrolled. [redacted] [redacted]",
    });
  });
  it.each([
    ["open-artifacts", origin, ["load_memory"], /did not verify/],
    [
      "open-artifacts-memory",
      "https://other.example",
      ["load_memory"],
      /did not verify/,
    ],
    [
      "open-artifacts-memory",
      origin,
      ["publish_artifact", "memory_search"],
      /Memory tools/,
    ],
    ["open-artifacts-memory", origin, ["load_memory"], /Memory tools/],
  ] as const)(
    "refuses a mismatched or incomplete Memory helper (%s %s %j)",
    async (name, websiteUrl, names, error) => {
      const invalid = [
        {
          jsonrpc: "2.0",
          id: 1,
          result: {
            serverInfo: { name, websiteUrl },
            protocolVersion: "2025-06-18",
          },
        },
        {
          jsonrpc: "2.0",
          id: 2,
          result: { tools: names.map((name) => ({ name })) },
        },
      ];
      const source = `process.stdin.once("data", () => {for (const reply of ${JSON.stringify(invalid)}) console.log(JSON.stringify(reply))})`;
      const launch = {
        command: process.execPath,
        args: ["-e", source, "--", "mcp-memory", "--instance", origin],
        env: { OA_BUS_HOME: home, OA_DESKTOP_MEMORY: "a".repeat(64) },
      };
      expect(await testConnector(launch, origin)).toEqual({
        ok: false,
        stage:
          name === "open-artifacts-memory" && websiteUrl === origin
            ? "tools/list"
            : "initialize",
        error: expect.stringMatching(error),
      });
    },
  );
  it("terminates a nonresponsive process at the five second deadline", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const promise = testConnector(
      processLaunch("process.stdin.resume()"),
      origin,
    );
    await vi.advanceTimersByTimeAsync(4999);
    expect(vi.getTimerCount()).toBe(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(await promise).toMatchObject({
      ok: false,
      stage: "initialize",
      timedOut: true,
      error: expect.stringMatching(/too long/),
    });
    expect(vi.getTimerCount()).toBe(0);
  });
  it("waits for the spawned probe process to exit before resolving", async () => {
    const pidFile = join(dir, "probe.pid");
    const source = `
      const fs = require("node:fs");
      fs.writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));
      process.stdin.resume();
      process.stdin.once("data", () => {
        console.log(JSON.stringify({ jsonrpc: "2.0", id: 1, result: { protocolVersion: "2025-06-18", serverInfo: { name: "open-artifacts", websiteUrl: ${JSON.stringify(origin)} } } }));
        console.log(JSON.stringify({ jsonrpc: "2.0", id: 2, result: { tools: [{ name: "publish_artifact" }] } }));
      });
    `;
    const result = await testConnector(processLaunch(source), origin);
    expect(result).toEqual({ ok: true });
    const pid = Number(readFileSync(pidFile, "utf8").trim());
    expect(Number.isInteger(pid) && pid > 0).toBe(true);
    // Process must already be reaped so Windows does not fail unlink with EPERM.
    expect(() => process.kill(pid, 0)).toThrow();
  });
});
