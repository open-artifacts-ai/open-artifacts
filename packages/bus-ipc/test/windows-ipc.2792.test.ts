import { EventEmitter } from "node:events";
import type { Server, Socket } from "node:net";
import { describe, expect, it, vi } from "vitest";
import {
  ProcStartUnknownError,
  procStartOf,
  psField,
} from "../src/process-start.ts";
import { isNamedPipePath, serveDaemon } from "../src/server.ts";
import {
  isValidPid,
  parseWinDate,
  parseWinNetTcpJson,
  parseWinProcessJson,
  parseWinProcessListJson,
  parseWinSid,
  splitWindowsCommandLine,
  winAncestorChain,
  winBasename,
  winCurrentUserSid,
  windowsPowerShellPath,
  winEstablishedTcp,
  winProcessArgs,
  winProcessArgsAsync,
  winProcessInfo,
  winProcessInfoAsync,
  winProcessListAsync,
  winProcessOwnerSid,
  winProcessSnapshot,
} from "../src/win-process.ts";

class FakeServer extends EventEmitter {
  listenedWith: unknown;
  closed = false;
  listen(opts: unknown, cb?: () => void) {
    this.listenedWith = opts;
    queueMicrotask(() => cb?.());
    return this;
  }
  close(cb?: () => void) {
    this.closed = true;
    queueMicrotask(() => cb?.());
    return this;
  }
}

describe("Windows named-pipe serveDaemon behavior (#2792, #4260)", () => {
  const pipePath = "\\\\.\\pipe\\oa-bus-0123456789abcdef01234567";

  it("never calls mkdir, chmod, lstat, rm, stat, link, or rename for named pipes", async () => {
    const mkdirSync = vi.fn();
    const chmodSync = vi.fn();
    const lstatSync = vi.fn();
    const rmSync = vi.fn();
    const statSync = vi.fn();
    const linkSync = vi.fn();
    const renameSync = vi.fn();
    const probe = vi.fn(async () => false);
    const fakeServer = new FakeServer();
    let onConn: ((s: Socket) => void) | undefined;
    const createServer = vi.fn((cb?: (s: Socket) => void) => {
      onConn = cb;
      return fakeServer as unknown as Server;
    });

    const served = await serveDaemon(
      {
        path: pipePath,
        onHello: () => ({ bus_name: "b", namespace: "n", global: false }),
        onFrame: () => undefined,
      },
      {
        platform: "win32",
        probe,
        createServer:
          createServer as unknown as typeof import("node:net").createServer,
        mkdirSync,
        chmodSync,
        lstatSync,
        rmSync,
        statSync,
        linkSync,
        renameSync,
      },
    );

    expect(isNamedPipePath(pipePath)).toBe(true);
    expect(probe).toHaveBeenCalledWith(pipePath);
    expect(fakeServer.listenedWith).toEqual({
      path: pipePath,
      exclusive: true,
    });
    expect(served.mode).toBe(0o600);

    // Simulate a connected client socket to verify graceful destroy on close().
    const fakeSock = Object.assign(new EventEmitter(), {
      destroyed: false,
      writable: true,
      destroy: vi.fn(function (this: { destroyed: boolean }) {
        this.destroyed = true;
      }),
      write: vi.fn(),
      end: vi.fn(),
      pause: vi.fn(),
    });
    onConn?.(fakeSock as unknown as Socket);

    await served.close();
    expect(fakeSock.destroy).toHaveBeenCalledTimes(1);
    expect(fakeServer.closed).toBe(true);

    expect(mkdirSync).not.toHaveBeenCalled();
    expect(chmodSync).not.toHaveBeenCalled();
    expect(lstatSync).not.toHaveBeenCalled();
    expect(rmSync).not.toHaveBeenCalled();
    expect(statSync).not.toHaveBeenCalled();
    expect(linkSync).not.toHaveBeenCalled();
    expect(renameSync).not.toHaveBeenCalled();
  });

  it("throws EADDRINUSE when live-daemon probe answers on the named pipe", async () => {
    const createServer = vi.fn();
    const rmSync = vi.fn();
    await expect(
      serveDaemon(
        {
          path: pipePath,
          onHello: () => ({ bus_name: "b", namespace: "n", global: false }),
          onFrame: () => undefined,
        },
        {
          platform: "win32",
          probe: async () => true,
          createServer:
            createServer as unknown as typeof import("node:net").createServer,
          rmSync,
        },
      ),
    ).rejects.toMatchObject({
      code: "EADDRINUSE",
      message: expect.stringContaining(pipePath),
    });
    expect(createServer).not.toHaveBeenCalled();
    expect(rmSync).not.toHaveBeenCalled();
  });

  it("maps concurrent listen EADDRINUSE cleanly on a named pipe", async () => {
    const fakeServer = new FakeServer();
    fakeServer.listen = function () {
      queueMicrotask(() => {
        this.emit(
          "error",
          Object.assign(new Error("busy"), { code: "EADDRINUSE" }),
        );
      });
      return this;
    };
    await expect(
      serveDaemon(
        {
          path: pipePath,
          onHello: () => ({ bus_name: "b", namespace: "n", global: false }),
          onFrame: () => undefined,
        },
        {
          platform: "win32",
          probe: async () => false,
          createServer: (() =>
            fakeServer as unknown as Server) as unknown as typeof import("node:net").createServer,
        },
      ),
    ).rejects.toMatchObject({
      code: "EADDRINUSE",
      message: `daemon already listening on ${pipePath}`,
    });
  });

  it("does not skip filesystem setup on win32 when path is not a named pipe", async () => {
    const mkdirSync = vi.fn();
    const chmodSync = vi.fn();
    const lstatSync = vi.fn(() => {
      throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
    });
    const statSync = vi.fn(() => ({ mode: 0o140600, ino: 1, dev: 1 }) as never);
    const fakeServer = new FakeServer();
    const served = await serveDaemon(
      {
        path: "C:\\Users\\alice\\.oa-bus\\restore.sock",
        onHello: () => ({ bus_name: "b", namespace: "n", global: false }),
        onFrame: () => undefined,
      },
      {
        platform: "win32",
        createServer: (() =>
          fakeServer as unknown as Server) as unknown as typeof import("node:net").createServer,
        mkdirSync,
        chmodSync,
        lstatSync,
        statSync,
      },
    );
    expect(mkdirSync).toHaveBeenCalledTimes(1);
    expect(fakeServer.listenedWith).toBe(
      "C:\\Users\\alice\\.oa-bus\\restore.sock",
    );
    await served.close();
  });
});

describe("Windows process inspection via Win32_Process (#2792, #4260)", () => {
  it("validates PIDs strictly and never executes PowerShell for invalid PIDs", () => {
    expect(isValidPid(1)).toBe(true);
    expect(isValidPid(4242)).toBe(true);
    expect(isValidPid(0)).toBe(false);
    expect(isValidPid(-1)).toBe(false);
    expect(isValidPid(1.5)).toBe(false);
    expect(isValidPid(Number.NaN)).toBe(false);
    expect(isValidPid(0x1_0000_0000)).toBe(false);

    const execSync = vi.fn();
    expect(winProcessInfo(0, { execSync })).toBeNull();
    expect(winProcessInfo(-5, { execSync })).toBeNull();
    expect(winAncestorChain(0, 12, { execSync })).toEqual([]);
    expect(winEstablishedTcp(-1, { execSync })).toBeNull();
    expect(execSync).not.toHaveBeenCalled();
  });

  it("resolves Windows PowerShell from SystemRoot or falls back cleanly", () => {
    expect(windowsPowerShellPath({ SystemRoot: "C:\\Windows" })).toMatch(
      /^C:\\Windows[\\/]System32[\\/]WindowsPowerShell[\\/]v1\.0[\\/]powershell\.exe$/,
    );
    expect(windowsPowerShellPath({})).toBe("powershell.exe");
  });

  it("parses ISO-8601 and PowerShell /Date(ms)/ timestamps", () => {
    expect(parseWinDate("2026-12-10T18:00:00.1234567Z")).toBe(
      "2026-12-10T18:00:00.1234567Z",
    );
    expect(parseWinDate("/Date(1733850000000)/")).toBe(
      new Date(1733850000000).toISOString(),
    );
    expect(parseWinDate("/Date(1733850000000+0000)/")).toBe(
      new Date(1733850000000).toISOString(),
    );
    expect(parseWinDate("")).toBeNull();
    expect(parseWinDate(null)).toBeNull();
  });

  it("parses single-object, array, empty, and malformed ConvertTo-Json outputs", () => {
    const single = JSON.stringify({
      ProcessId: 4242,
      ParentProcessId: 100,
      Name: "node.exe",
      ExecutablePath: "C:\\Program Files\\nodejs\\node.exe",
      CommandLine:
        '"C:\\Program Files\\nodejs\\node.exe" "C:\\Users\\alice\\.oa-bus\\bin\\dist\\index.js" daemon',
      CreationDateUtc: "2026-12-10T18:00:00.0000000Z",
    });
    expect(parseWinProcessJson(single)).toEqual({
      pid: 4242,
      ppid: 100,
      name: "node.exe",
      executablePath: "C:\\Program Files\\nodejs\\node.exe",
      commandLine:
        '"C:\\Program Files\\nodejs\\node.exe" "C:\\Users\\alice\\.oa-bus\\bin\\dist\\index.js" daemon',
      creationDate: "2026-12-10T18:00:00.0000000Z",
    });
    expect(parseWinProcessListJson(single)).toHaveLength(1);
    expect(
      parseWinProcessListJson(
        JSON.stringify([
          { ProcessId: 10, ParentProcessId: 1, Name: "agy.exe" },
          { ProcessId: 20, ParentProcessId: 10, Name: "node.exe" },
        ]),
      ),
    ).toHaveLength(2);
    expect(parseWinProcessJson("")).toBeNull();
    expect(parseWinProcessJson("{not json")).toBeNull();
    expect(parseWinProcessListJson("")).toEqual([]);
    expect(parseWinProcessListJson("{broken")).toEqual([]);
  });

  it("splits Windows command lines following Win32 quoting rules", () => {
    expect(
      splitWindowsCommandLine(
        '"C:\\Program Files\\nodejs\\node.exe" "C:\\Users\\Jane Doe\\.oa-bus\\bin\\dist\\index.js" --home "C:\\My Dir\\" daemon',
      ),
    ).toEqual([
      "C:\\Program Files\\nodejs\\node.exe",
      "C:\\Users\\Jane Doe\\.oa-bus\\bin\\dist\\index.js",
      "--home",
      'C:\\My Dir" daemon',
    ]);
    expect(
      splitWindowsCommandLine(
        '"C:\\Program Files\\Python312\\python.exe" -m freehand mcp _daemon oa-bus',
      ),
    ).toEqual([
      "C:\\Program Files\\Python312\\python.exe",
      "-m",
      "freehand",
      "mcp",
      "_daemon",
      "oa-bus",
    ]);
  });

  it("winBasename handles both separators and optional .exe stripping", () => {
    expect(winBasename("C:\\Users\\alice\\.local\\bin\\claude.exe", true)).toBe(
      "claude",
    );
    expect(winBasename("C:\\Program Files\\OpenCode\\opencode.EXE", true)).toBe(
      "opencode",
    );
    expect(winBasename("/usr/local/bin/agy", true)).toBe("agy");
  });

  it("invokes powershell.exe with -NoProfile -NonInteractive -Command and windowsHide", async () => {
    const row = JSON.stringify({
      ProcessId: 555,
      ParentProcessId: 111,
      Name: "node.exe",
      ExecutablePath: "C:\\nodejs\\node.exe",
      CommandLine: '"C:\\nodejs\\node.exe" dist\\index.js daemon',
      CreationDateUtc: "2026-12-10T18:01:02.0000000Z",
    });
    const execSync = vi.fn(() => row);
    const info = winProcessInfo(555, {
      execSync,
      env: { SystemRoot: "C:\\Windows" },
    });
    expect(info?.pid).toBe(555);
    expect(execSync).toHaveBeenCalledWith(
      expect.stringMatching(/powershell\.exe$/i),
      [
        "-NoProfile",
        "-NonInteractive",
        "-Command",
        expect.stringContaining('Win32_Process -Filter "ProcessId=555"'),
      ],
      expect.objectContaining({ windowsHide: true, encoding: "utf8" }),
    );
    expect(winProcessArgs(555, { execSync })).toBe(
      '"C:\\nodejs\\node.exe" dist\\index.js daemon',
    );

    const exec = vi.fn(async () => row);
    expect(await winProcessArgsAsync(555, { exec })).toBe(
      '"C:\\nodejs\\node.exe" dist\\index.js daemon',
    );
    expect((await winProcessInfoAsync(555, { exec }))?.ppid).toBe(111);
  });

  it("propagates ETIMEDOUT when throwOnTimeout is true, returns null otherwise", () => {
    const timeoutErr = Object.assign(new Error("timed out"), {
      code: "ETIMEDOUT",
    });
    const execSync = vi.fn(() => {
      throw timeoutErr;
    });
    expect(winProcessInfo(123, { execSync })).toBeNull();
    expect(() =>
      winProcessInfo(123, { execSync, throwOnTimeout: true }),
    ).toThrow(timeoutErr);
  });

  it("walks ancestor chains, snapshots, and established TCP connections", async () => {
    const chainJson = JSON.stringify([
      { ProcessId: 300, ParentProcessId: 200, Name: "node.exe" },
      { ProcessId: 200, ParentProcessId: 100, Name: "cmd.exe" },
      { ProcessId: 100, ParentProcessId: 4, Name: "claude.exe" },
    ]);
    const chain = winAncestorChain(300, 12, { execSync: () => chainJson });
    expect(chain.map((p) => p.pid)).toEqual([300, 200, 100]);

    const snap = winProcessSnapshot({ execSync: () => chainJson });
    expect(snap?.get(100)?.name).toBe("claude.exe");

    const list = await winProcessListAsync({ exec: async () => chainJson });
    expect(list).toHaveLength(3);

    const tcpJson = JSON.stringify([
      {
        LocalAddress: "127.0.0.1",
        LocalPort: 50000,
        RemoteAddress: "127.0.0.1",
        RemotePort: 4096,
      },
      {
        LocalAddress: "::ffff:127.0.0.1",
        LocalPort: 50001,
        RemoteAddress: "::1",
        RemotePort: 4096,
      },
    ]);
    expect(parseWinNetTcpJson(tcpJson)).toEqual([
      { local: "127.0.0.1:50000", remote: "127.0.0.1:4096" },
      { local: "127.0.0.1:50001", remote: "[::1]:4096" },
    ]);
    expect(winEstablishedTcp(200, { execSync: () => tcpJson })).toEqual([
      { local: "127.0.0.1:50000", remote: "127.0.0.1:4096" },
      { local: "127.0.0.1:50001", remote: "[::1]:4096" },
    ]);
  });

  it("psField and procStartOf reject invalid PIDs cleanly", () => {
    expect(psField("lstart", 0, "win32")).toBeNull();
    expect(procStartOf(-1, "win32")).toBeNull();
    expect(new ProcStartUnknownError(42).message).toContain("42");
  });

  it("strips mismatched HOME when USERPROFILE is set and queries process/current user SIDs", () => {
    expect(parseWinSid("s-1-5-21-100-200-300-1001\r\n")).toBe(
      "S-1-5-21-100-200-300-1001",
    );
    expect(parseWinSid("not-a-sid")).toBeNull();
    expect(parseWinSid("")).toBeNull();

    const execSync = vi.fn(() => "S-1-5-21-111-222-333-1001\r\n");
    const sid = winCurrentUserSid({
      execSync,
      env: {
        SystemRoot: "C:\\Windows",
        USERPROFILE: "C:\\Users\\runneradmin",
        HOME: "C:\\Temp\\sentinel-home",
      },
    });
    expect(sid).toBe("S-1-5-21-111-222-333-1001");
    expect(execSync).toHaveBeenCalledWith(
      expect.stringMatching(/powershell\.exe$/i),
      expect.arrayContaining(["-NoProfile", "-NonInteractive", "-Command"]),
      expect.objectContaining({
        env: expect.not.objectContaining({ HOME: expect.anything() }),
      }),
    );

    expect(winProcessOwnerSid(0, { execSync })).toBeNull();
    expect(
      winProcessOwnerSid(4242, {
        execSync: () => "S-1-5-21-111-222-333-1001\n",
      }),
    ).toBe("S-1-5-21-111-222-333-1001");
  });

  it.skipIf(process.platform !== "win32")(
    "live Windows host: inspects current Node process via Get-CimInstance",
    () => {
      const info = winProcessInfo(process.pid);
      expect(info).not.toBeNull();
      expect(info?.pid).toBe(process.pid);
      expect(info?.creationDate).toBeTruthy();
      expect(procStartOf(process.pid)).toBe(info?.creationDate);
      const mySid = winCurrentUserSid();
      expect(mySid).toMatch(/^S-1-/);
      expect(winProcessOwnerSid(process.pid)).toBe(mySid);
    },
  );
});
