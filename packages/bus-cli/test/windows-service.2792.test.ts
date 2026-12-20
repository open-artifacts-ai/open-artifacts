import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { guardServiceManager } from "../src/deps.ts";
import {
  installCli,
  isOurDaemon,
  REVOKED_EXIT,
  renderWindowsRunner,
  renderWindowsTaskXml,
  serviceNames,
  systemService,
  WINDOWS_TASK,
  windowsRunnerOf,
  windowsTaskUserId,
} from "../src/steps/service.ts";

const dirs: string[] = [];
const mkTmp = () => {
  const d = realpathSync.native(mkdtempSync(join(tmpdir(), "oa-win-svc-")));
  dirs.push(d);
  return d;
};

afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

describe("Windows Task Scheduler XML, runner, and helpers (#2792, #4260)", () => {
  it("names default and alongside Windows tasks deterministically", () => {
    const userHome = mkTmp();
    const def = join(userHome, ".oa-bus");
    const other = join(userHome, ".oa-bus-alt");
    expect(serviceNames(def, userHome).task).toBe(WINDOWS_TASK);
    expect(serviceNames(other, userHome).task).toMatch(
      /^OpenArtifactsBus-[0-9a-f]{8}$/,
    );
  });

  it("formats per-user Windows Task Scheduler UserId safely", () => {
    expect(windowsTaskUserId("alice", { USERDOMAIN: "MYPC" })).toBe(
      "MYPC\\alice",
    );
    expect(windowsTaskUserId("alice", { COMPUTERNAME: "BOX" })).toBe(
      "BOX\\alice",
    );
    expect(windowsTaskUserId("CORP\\alice", { USERDOMAIN: "IGNORED" })).toBe(
      "CORP\\alice",
    );
    expect(windowsTaskUserId("alice@corp.local", {})).toBe("alice@corp.local");
    expect(windowsTaskUserId("alice", {})).toBe("alice");
    expect(windowsTaskUserId("   ", {})).toBeUndefined();
  });

  it("renders valid LeastPrivilege LogonTrigger + RestartOnFailure Task Scheduler XML", () => {
    const xml = renderWindowsTaskXml({
      node: "C:\\Program Files\\nodejs\\node.exe",
      runner: "C:\\Users\\Jane & Doe\\.oa-bus\\service-runner.mjs",
      workDir: "C:\\Users\\Jane & Doe\\.oa-bus",
      userId: "DESKTOP-1\\Jane & Doe",
    });
    expect(xml).toContain('<?xml version="1.0" encoding="UTF-16"?>');
    expect(xml).toContain("<LogonTrigger>");
    expect(xml).toContain("<UserId>DESKTOP-1\\Jane &amp; Doe</UserId>");
    expect(xml).toContain("<LogonType>InteractiveToken</LogonType>");
    expect(xml).toContain("<RunLevel>LeastPrivilege</RunLevel>");
    expect(xml).toContain("<RestartOnFailure>");
    expect(xml).toContain("<Interval>PT1M</Interval>");
    expect(xml).toContain("<Count>999</Count>");
    expect(xml).toContain("<ExecutionTimeLimit>PT0S</ExecutionTimeLimit>");
    expect(xml).toContain(
      "<DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries>",
    );
    expect(xml).toContain(
      "<StopIfGoingOnBatteries>false</StopIfGoingOnBatteries>",
    );
    expect(xml).toContain(
      "<Command>C:\\Program Files\\nodejs\\node.exe</Command>",
    );
    expect(xml).toContain(
      "<Arguments>&quot;C:\\Users\\Jane &amp; Doe\\.oa-bus\\service-runner.mjs&quot;</Arguments>",
    );
    expect(() =>
      renderWindowsTaskXml({
        node: "C:\\node.exe\nmalicious",
        runner: "C:\\runner.mjs",
        workDir: "C:\\home",
      }),
    ).toThrow(/line break/);
  });

  it("renders self-contained Windows runner handling REVOKED_EXIT, crash backoff, and windowsHide", () => {
    const runner = renderWindowsRunner({
      node: "C:\\Program Files\\nodejs\\node.exe",
      entry: "C:\\Users\\alice\\.oa-bus\\bin\\dist\\index.js",
      env: { OA_BUS_SERVICE: "1", PATH: "C:\\Program Files\\nodejs" },
      out: "C:\\Users\\alice\\.oa-bus\\logs\\daemon.log",
      err: "C:\\Users\\alice\\.oa-bus\\logs\\daemon.log",
    });
    expect(runner).toContain("windowsHide: true");
    expect(runner).toContain(`const REVOKED_EXIT = ${REVOKED_EXIT}`);
    expect(runner).toContain("code === REVOKED_EXIT");
    expect(runner).toContain("Math.min(backoffMs * 2, MAX_BACKOFF_MS)");
    expect(runner).toContain('"OA_BUS_SERVICE":"1"');
    expect(() =>
      renderWindowsRunner({
        node: "C:\\node.exe",
        entry: "C:\\entry.js",
        env: { BAD: "line1\nline2" },
        out: "C:\\out.log",
        err: "C:\\err.log",
      }),
    ).toThrow(/line break/);
  });

  it("Windows runner supervises non-zero exits with backoff and stops cleanly on exit 0, 78, and SIGTERM", async () => {
    const root = mkTmp();
    const runnerPath = join(root, "service-runner.mjs");
    const fakeEntry = join(root, "fake-daemon.mjs");
    const counterFile = join(root, "runs.txt");
    const logFile = join(root, "daemon.log");

    // 1. Crash twice (exit 1), succeed on 3rd run (exit 0).
    writeFileSync(
      fakeEntry,
      `import { appendFileSync, readFileSync } from "node:fs";
const f = process.env.TEST_COUNTER;
appendFileSync(f, "run\\n");
const n = readFileSync(f, "utf8").trim().split("\\n").length;
console.log("run-" + n);
process.exit(n < 3 ? 1 : 0);
`,
    );
    writeFileSync(
      runnerPath,
      renderWindowsRunner({
        node: process.execPath,
        entry: fakeEntry,
        env: { TEST_COUNTER: counterFile },
        out: logFile,
        err: logFile,
      }),
    );
    execFileSync(process.execPath, [runnerPath], {
      env: {
        ...process.env,
        OA_BUS_RUNNER_BACKOFF_MS: "10",
        OA_BUS_RUNNER_MAX_BACKOFF_MS: "20",
      },
      timeout: 10_000,
    });
    expect(readFileSync(counterFile, "utf8").trim().split("\n")).toHaveLength(
      3,
    );
    expect(readFileSync(logFile, "utf8")).toContain("run-3");

    // 2. Exit 78 (EX_CONFIG / REVOKED_EXIT) stops immediately with exit 0, no restart.
    const revokedCounter = join(root, "revoked.txt");
    writeFileSync(
      fakeEntry,
      `import { appendFileSync } from "node:fs";
appendFileSync(process.env.TEST_COUNTER, "revoked\\n");
process.exit(${REVOKED_EXIT});
`,
    );
    writeFileSync(
      runnerPath,
      renderWindowsRunner({
        node: process.execPath,
        entry: fakeEntry,
        env: { TEST_COUNTER: revokedCounter },
        out: logFile,
        err: logFile,
      }),
    );
    execFileSync(process.execPath, [runnerPath], {
      env: { ...process.env, OA_BUS_RUNNER_BACKOFF_MS: "10" },
      timeout: 10_000,
    });
    expect(
      readFileSync(revokedCounter, "utf8").trim().split("\n"),
    ).toHaveLength(1);

    // 3. SIGTERM stops cleanly with exit code 0 (POSIX signals; on win32 child.kill terminates).
    if (process.platform !== "win32") {
      const readyFile = join(root, "ready.txt");
      writeFileSync(
        fakeEntry,
        `import { writeFileSync } from "node:fs";
process.once("SIGTERM", () => process.exit(0));
writeFileSync(process.env.TEST_READY, "1");
setInterval(() => {}, 10_000);
`,
      );
      writeFileSync(
        runnerPath,
        renderWindowsRunner({
          node: process.execPath,
          entry: fakeEntry,
          env: { TEST_READY: readyFile },
          out: logFile,
          err: logFile,
        }),
      );
      const proc = spawn(process.execPath, [runnerPath], {
        stdio: "ignore",
      });
      await vi.waitFor(() => expect(existsSync(readyFile)).toBe(true), {
        timeout: 5000,
      });
      const exitCode = await new Promise<number | null>((resolve) => {
        proc.once("exit", (code) => resolve(code));
        proc.kill("SIGTERM");
      });
      expect(exitCode).toBe(0);
    }
  });

  it("isOurDaemon recognizes Windows quoted paths, backslashes, and service-runner.mjs", () => {
    const entry = "C:\\Users\\Jane Doe\\.oa-bus\\bin\\dist\\index.js";
    expect(
      isOurDaemon(
        `"C:\\Program Files\\nodejs\\node.exe" "${entry}" daemon`,
        entry,
      ),
    ).toBe(true);
    expect(
      isOurDaemon(
        '"C:\\Program Files\\nodejs\\node.exe" "C:\\Users\\alice\\.oa-bus\\service-runner.mjs"',
        entry,
      ),
    ).toBe(true);
    expect(
      isOurDaemon(
        '"C:\\Program Files\\nodejs\\node.exe" "C:\\Users\\alice\\oa-bus\\dist\\index.js" --home C:\\x daemon',
        entry,
      ),
    ).toBe(true);
    expect(
      isOurDaemon(
        `"C:\\Program Files\\nodejs\\node.exe" "${entry}" doctor`,
        entry,
      ),
    ).toBe(false);
    expect(
      isOurDaemon('"C:\\Program Files\\nodejs\\node.exe" server.js', entry),
    ).toBe(false);
  });

  it("guardServiceManager refuses unmocked schtasks under vitest", () => {
    expect(() =>
      guardServiceManager("schtasks", ["/Create"], { VITEST: "true" }),
    ).toThrow(/refusing to run schtasks under vitest/);
    expect(() =>
      guardServiceManager("schtasks.exe", ["/Query"], { VITEST: "true" }),
    ).toThrow(/refusing to run schtasks\.exe under vitest/);
  });
});

describe("systemService on win32 (Task Scheduler lifecycle)", () => {
  function setup(
    opts: {
      exec?: (
        cmd: string,
        args: string[],
      ) => Promise<{ code: number; stdout: string; stderr: string }>;
      daemonPid?: () => Promise<number | undefined>;
      processArgs?: (pid: number) => string | undefined;
      accountHome?: string;
      busHome?: string;
    } = {},
  ) {
    const root = mkTmp();
    const userHome = join(root, "user");
    const home = opts.busHome ?? join(userHome, ".oa-bus");
    const localAppData = join(userHome, "AppData", "Local");
    const fakeNode = join(root, "node.exe");
    const fakePkg = join(root, "pkg");
    mkdirSync(join(fakePkg, "dist"), { recursive: true });
    mkdirSync(userHome, { recursive: true });
    writeFileSync(fakeNode, "");
    writeFileSync(join(fakePkg, "dist", "index.js"), "console.log('ok');\n");
    writeFileSync(
      join(fakePkg, "package.json"),
      JSON.stringify({ version: "0.411.2" }),
    );

    const calls: Array<{ cmd: string; args: string[] }> = [];
    const exec =
      opts.exec ??
      (async (cmd: string, args: string[]) => {
        calls.push({ cmd, args });
        if (cmd === "schtasks" && args[0] === "/Query") {
          return {
            code: 0,
            stdout: "TaskName: \\OpenArtifactsBus\r\nStatus: Running\r\n",
            stderr: "",
          };
        }
        return { code: 0, stdout: "", stderr: "" };
      });
    const spawnDaemon = vi.fn(() => 9999);
    const kill = vi.fn();

    const svc = systemService({
      platform: "win32",
      userHome,
      accountHome: opts.accountHome ?? userHome,
      home: () => home,
      env: {
        LOCALAPPDATA: localAppData,
        USERDOMAIN: "WORKSTATION",
        PATH: root,
      },
      exec,
      sleep: async () => {},
      execPath: fakeNode,
      uid: 0,
      user: "alice",
      source: () => ({
        kind: "bundle",
        file: join(fakePkg, "dist", "index.js"),
      }),
      daemonPid: opts.daemonPid ?? (async () => undefined),
      processArgs: opts.processArgs ?? (() => undefined),
      kill,
      spawnDaemon,
    });

    const xmlFile = join(
      localAppData,
      "oa-bus",
      "tasks",
      `${WINDOWS_TASK}.xml`,
    );
    return {
      svc,
      root,
      userHome,
      home,
      localAppData,
      fakeNode,
      xmlFile,
      calls,
      spawnDaemon,
      kill,
    };
  }

  it("ensure installs XML + runner, registers & runs Task Scheduler task, and reports alive/problems/others", async () => {
    const t = setup();
    expect(t.svc.kind).toBeUndefined();

    const res = await t.svc.ensure();
    expect(res).toEqual({});
    expect(t.svc.kind).toBe("task-scheduler");
    expect(t.svc.fallback).toBe(false);
    expect(t.spawnDaemon).not.toHaveBeenCalled();

    expect(existsSync(t.xmlFile)).toBe(true);
    expect(existsSync(windowsRunnerOf(t.home))).toBe(true);
    const xmlBytes = readFileSync(t.xmlFile);
    expect(xmlBytes[0]).toBe(0xff);
    expect(xmlBytes[1]).toBe(0xfe);
    const xmlText = xmlBytes.subarray(2).toString("utf16le");
    expect(xmlText).toContain('<?xml version="1.0" encoding="UTF-16"?>');
    expect(xmlText).toContain("<LogonTrigger>");
    expect(xmlText).toContain("<RestartOnFailure>");
    expect(xmlText).toContain("<UserId>WORKSTATION\\alice</UserId>");

    expect(t.calls).toEqual([
      {
        cmd: "schtasks",
        args: ["/Create", "/TN", WINDOWS_TASK, "/XML", t.xmlFile, "/F"],
      },
      { cmd: "schtasks", args: ["/Run", "/TN", WINDOWS_TASK] },
    ]);

    expect(await t.svc.alive?.()).toBe(true);
    expect(t.svc.problems?.()).toEqual([]);

    // Missing runner is reported by doctor problems().
    rmSync(windowsRunnerOf(t.home));
    expect(t.svc.problems?.()).toEqual([
      { kind: "rescue-missing", path: windowsRunnerOf(t.home) },
    ]);

    // Missing node is reported by doctor problems().
    rmSync(t.fakeNode);
    const node = join(t.home, "bin", "node.exe");
    expect(existsSync(node)).toBe(true);
    rmSync(node);
    expect(t.svc.problems?.()).toContainEqual({
      kind: "node-missing",
      node,
    });

    // others() lists other hashed task XML files in the same tasks dir.
    const tasksDir = join(t.localAppData, "oa-bus", "tasks");
    writeFileSync(join(tasksDir, "OpenArtifactsBus-1234abcd.xml"), "<Task/>");
    writeFileSync(join(tasksDir, "unrelated.xml"), "<Task/>");
    expect(t.svc.others?.()).toEqual(["OpenArtifactsBus-1234abcd"]);
  });

  it("remove ends & deletes the scheduled task and cleans up XML and runner", async () => {
    const t = setup();
    await t.svc.ensure();
    t.calls.length = 0;

    const removed = await t.svc.remove();
    expect(removed).toEqual({ unit: "task-scheduler" });
    expect(t.calls).toEqual([
      { cmd: "schtasks", args: ["/End", "/TN", WINDOWS_TASK] },
      { cmd: "schtasks", args: ["/Delete", "/TN", WINDOWS_TASK, "/F"] },
    ]);
    expect(existsSync(t.xmlFile)).toBe(false);
    expect(existsSync(windowsRunnerOf(t.home))).toBe(false);
    expect(t.svc.kind).toBeUndefined();
  });

  it("alive handles Status: Ready, failed Query, and localized Windows fallback to daemonPid", async () => {
    let queryOut = { code: 0, stdout: "Status: Ready\r\n", stderr: "" };
    let livePid: number | undefined = 777;
    const t = setup({
      daemonPid: async () => livePid,
      exec: async (cmd, args) => {
        if (cmd === "schtasks" && args[0] === "/Query") return queryOut;
        return { code: 0, stdout: "", stderr: "" };
      },
    });
    // Ensure needs daemonPid undefined during initial stop check.
    livePid = undefined;
    await t.svc.ensure();

    expect(await t.svc.alive?.()).toBe(false);

    queryOut = { code: 1, stdout: "", stderr: "not found" };
    expect(await t.svc.alive?.()).toBe(false);

    // Non-English Windows: no ASCII "Status:" line -> falls back to daemonPid().
    queryOut = { code: 0, stdout: "Estado: En ejecucion\r\n", stderr: "" };
    livePid = 777;
    expect(await t.svc.alive?.()).toBe(true);
    livePid = undefined;
    expect(await t.svc.alive?.()).toBe(false);
  });

  it("falls back to spawnDaemon and removes task files when schtasks /Create fails", async () => {
    const t = setup({
      exec: async () => ({ code: 1, stdout: "", stderr: "Access is denied." }),
    });
    const res = await t.svc.ensure();
    expect(res).toEqual({});
    expect(t.svc.kind).toBeUndefined();
    expect(t.svc.fallback).toBe(true);
    expect(t.spawnDaemon).toHaveBeenCalledTimes(1);
    expect(existsSync(t.xmlFile)).toBe(false);
    expect(existsSync(windowsRunnerOf(t.home))).toBe(false);
  });

  it("respects isolation when bus home is outside accountHome", async () => {
    const outside = mkTmp();
    const t = setup({
      busHome: join(outside, ".oa-bus"),
    });
    expect(t.svc.isolated).toBe("bus-home");
    const res = await t.svc.ensure();
    expect(res.skipped).toBe("bus-home");
    expect(t.calls).toEqual([]);
  });
});

it("refreshes the same version while the installed Node child is running", async () => {
  const root = mkTmp();
  const home = join(root, "bus");
  const file = join(root, "dist", "index.js");
  mkdirSync(join(root, "dist"), { mode: 0o700 });
  mkdirSync(join(root, "assets"), { mode: 0o700 });
  writeFileSync(
    join(root, "package.json"),
    JSON.stringify({ version: "1.2.3" }),
  );
  writeFileSync(file, "old");
  writeFileSync(join(root, "assets", "test"), "old");
  const source = { kind: "bundle" as const, file };
  const entry = installCli(home, source, process.execPath, "win32");
  const node = join(home, "bin", "node.exe");
  const identity = statSync(node, { bigint: true }).ino;
  const child = spawn(node, [
    "-e",
    "process.stdin.resume(); process.stdout.write('ready')",
  ]);
  const exit = once(child, "exit");
  try {
    await once(child.stdout, "data");
    const live = join(home, "bin", ".live");
    mkdirSync(live);
    const marker = join(live, String(child.pid));
    writeFileSync(marker, "running");
    writeFileSync(file, "new");
    writeFileSync(join(root, "assets", "test"), "new");
    expect(installCli(home, source, node, "win32")).toBe(entry);
    expect(statSync(node, { bigint: true }).ino).toBe(identity);
    expect(readFileSync(marker, "utf8")).toBe("running");
    expect(readFileSync(entry, "utf8")).toBe("new");
    expect(readFileSync(join(home, "bin", "assets", "test"), "utf8")).toBe(
      "new",
    );
    expect(child.exitCode).toBeNull();
  } finally {
    child.stdin.end();
    await exit;
  }
}, 30000);
