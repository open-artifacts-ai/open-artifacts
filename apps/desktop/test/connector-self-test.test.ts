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
import { testConnector } from "../src/main/connector-self-test.ts";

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
    rmSync(dir, { recursive: true, force: true });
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
        error: expect.stringMatching(error),
      });
    },
  );
  it("terminates a nonresponsive process at the two second deadline", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const promise = testConnector(
      processLaunch("process.stdin.resume()"),
      origin,
    );
    await vi.advanceTimersByTimeAsync(2000);
    expect(await promise).toMatchObject({
      ok: false,
      error: expect.stringMatching(/too long/),
    });
  });
});
