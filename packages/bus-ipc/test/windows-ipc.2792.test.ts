import { randomBytes } from "node:crypto";
import { EventEmitter } from "node:events";
import {
  lstatSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import {
  createServer as netCreateServer,
  type Server,
  type Socket,
} from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { daemonStatus, helloTimeoutMs } from "../src/client.ts";
import {
  computePipeStatusProof,
  PIPE_SECRET_FILE,
  readPipeSecret,
  rotatePipeSecret,
  verifyPipeStatusProof,
  windowsDaemonPipePath,
} from "../src/pipe-secret.ts";
import {
  ProcStartUnknownError,
  procStartOf,
  psField,
} from "../src/process-start.ts";
import { isNamedPipePath, probeLivePipe, serveDaemon } from "../src/server.ts";
import {
  clearWinOwnerSidCache,
  isValidPid,
  parseWinDate,
  parseWinNetTcpJson,
  parseWinProcessJson,
  parseWinProcessListJson,
  parseWinSid,
  splitWindowsCommandLine,
  WIN_OWNER_SID_CACHE_MAX,
  WIN_OWNER_SID_CACHE_TTL_MS,
  WIN_PROC_TIMEOUT_MS,
  WIN_SNAPSHOT_TIMEOUT_MS,
  type WinExecDeps,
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

const tmpDirs: string[] = [];
const mkTmpDir = () => {
  const d = realpathSync.native(mkdtempSync(join(tmpdir(), "oa-win-ipc-")));
  tmpDirs.push(d);
  return d;
};

const simPipePath = (home: string, secret: string) =>
  process.platform === "win32"
    ? windowsDaemonPipePath(home, secret)
    : join(home, `p-${secret.slice(0, 8)}.sock`);

const sampleStatus = (pid: number) => ({
  pid,
  version: "0.0.0-test",
  label: "test-host",
  hub: "connected" as const,
  namespaces: [],
});

async function startImpostorPipe(
  path: string,
  replyFor: (req: { id: string; nonce?: string }) => Record<string, unknown>,
): Promise<{ close: () => Promise<void>; seenNonces: string[] }> {
  const seenNonces: string[] = [];
  const sockets = new Set<Socket>();
  const srv = netCreateServer((sock) => {
    sockets.add(sock);
    sock.once("close", () => sockets.delete(sock));
    sock.on("error", () => {});
    let buf = "";
    sock.on("data", (chunk) => {
      buf += chunk.toString("utf8");
      let nl = buf.indexOf("\n");
      while (nl !== -1) {
        const line = buf.slice(0, nl);
        buf = buf.slice(nl + 1);
        const req = JSON.parse(line) as {
          type?: string;
          id?: string;
          nonce?: string;
        };
        if (req.type === "status") {
          if (typeof req.nonce === "string") seenNonces.push(req.nonce);
          const payload = {
            v: 1,
            id: req.id ?? "status",
            type: "status",
            ...replyFor({
              id: req.id ?? "status",
              ...(typeof req.nonce === "string" ? { nonce: req.nonce } : {}),
            }),
          };
          sock.end(`${JSON.stringify(payload)}\n`);
        }
        nl = buf.indexOf("\n");
      }
    });
  });
  await new Promise<void>((resolve, reject) => {
    srv.once("error", reject);
    srv.listen({ path, exclusive: true }, () => resolve());
  });
  return {
    seenNonces,
    close: () =>
      new Promise<void>((resolve) => {
        for (const s of sockets) s.destroy();
        srv.close(() => resolve());
      }),
  };
}

afterEach(() => {
  clearWinOwnerSidCache();
  for (const d of tmpDirs.splice(0))
    rmSync(d, { recursive: true, force: true });
});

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

  it("rotates pipe-secret on every serveDaemon start and binds a different pipe path on restart (#4274)", async () => {
    const busHome = mkTmpDir();
    const probed: string[] = [];
    const listened: string[] = [];
    const probe = vi.fn(async (p: string) => {
      probed.push(p);
      return false;
    });
    const makeCreateServer = () =>
      vi.fn(() => {
        const srv = new FakeServer();
        const origListen = srv.listen.bind(srv);
        srv.listen = (opts: unknown, cb?: () => void) => {
          listened.push((opts as { path: string }).path);
          return origListen(opts, cb);
        };
        return srv as unknown as Server;
      }) as unknown as typeof import("node:net").createServer;

    expect(readPipeSecret(busHome)).toBeNull();

    // Run 1: no prior pipe-secret -> generates fresh secret and binds pipe1.
    const first = await serveDaemon(
      {
        path: "\\\\.\\pipe\\oa-bus-placeholder",
        pipeHome: busHome,
        onHello: () => ({ bus_name: "b", namespace: "n", global: false }),
        onFrame: () => undefined,
      },
      { platform: "win32", probe, createServer: makeCreateServer() },
    );
    expect(probed).toEqual([]);
    expect(first.pipeSecret).toMatch(/^[0-9a-f]{64}$/);
    expect(first.path).toBe(
      windowsDaemonPipePath(busHome, first.pipeSecret as string),
    );
    expect(readPipeSecret(busHome)).toBe(first.pipeSecret);
    if (process.platform !== "win32") {
      expect(lstatSync(join(busHome, PIPE_SECRET_FILE)).mode & 0o777).toBe(
        0o600,
      );
    }

    await first.close();

    // Run 2 (restart): probes pipe1 (dead), rotates pipe-secret, binds DIFFERENT pipe2.
    const second = await serveDaemon(
      {
        path: first.path,
        pipeHome: busHome,
        onHello: () => ({ bus_name: "b", namespace: "n", global: false }),
        onFrame: () => undefined,
      },
      { platform: "win32", probe, createServer: makeCreateServer() },
    );
    expect(probed).toEqual([first.path]);
    expect(second.pipeSecret).toMatch(/^[0-9a-f]{64}$/);
    expect(second.pipeSecret).not.toBe(first.pipeSecret);
    expect(second.path).not.toBe(first.path);
    expect(second.path).toBe(
      windowsDaemonPipePath(busHome, second.pipeSecret as string),
    );
    expect(readPipeSecret(busHome)).toBe(second.pipeSecret);
    expect(readFileSync(join(busHome, PIPE_SECRET_FILE), "utf8").trim()).toBe(
      second.pipeSecret,
    );
    expect(listened).toEqual([first.path, second.path]);

    await second.close();
  });

  it("does not rotate pipe-secret when a live daemon answers on the current pipe (#4274)", async () => {
    const busHome = mkTmpDir();
    const existingSecret = rotatePipeSecret(busHome);
    const existingPipe = windowsDaemonPipePath(busHome, existingSecret);
    const createServer = vi.fn();

    await expect(
      serveDaemon(
        {
          path: existingPipe,
          pipeHome: busHome,
          onHello: () => ({ bus_name: "b", namespace: "n", global: false }),
          onFrame: () => undefined,
        },
        {
          platform: "win32",
          probe: async (p) => p === existingPipe,
          createServer:
            createServer as unknown as typeof import("node:net").createServer,
        },
      ),
    ).rejects.toMatchObject({
      code: "EADDRINUSE",
      message: expect.stringContaining(existingPipe),
    });

    expect(createServer).not.toHaveBeenCalled();
    expect(readPipeSecret(busHome)).toBe(existingSecret);
  });

  it("refuses symlinked pipe-secret during serveDaemon rotation (#4274)", async () => {
    const busHome = mkTmpDir();
    const target = join(busHome, "other");
    writeFileSync(target, `${"c".repeat(64)}\n`);
    symlinkSync(target, join(busHome, PIPE_SECRET_FILE));

    await expect(
      serveDaemon(
        {
          path: "\\\\.\\pipe\\oa-bus-placeholder",
          pipeHome: busHome,
          onHello: () => ({ bus_name: "b", namespace: "n", global: false }),
          onFrame: () => undefined,
        },
        { platform: "win32", probe: async () => false },
      ),
    ).rejects.toThrow(/not a regular file/);
  });

  it("computes and verifies HMAC-SHA256 pipe-secret status proofs in constant time (#4274)", () => {
    const secret = "a".repeat(64);
    const otherSecret = "b".repeat(64);
    const nonce = randomBytes(16).toString("hex");
    const otherNonce = randomBytes(16).toString("hex");
    const proof = computePipeStatusProof(secret, nonce);

    expect(proof).toMatch(/^[0-9a-f]{64}$/);
    expect(verifyPipeStatusProof(secret, nonce, proof)).toBe(true);
    expect(verifyPipeStatusProof(secret, nonce, undefined)).toBe(false);
    expect(verifyPipeStatusProof(otherSecret, nonce, proof)).toBe(false);
    expect(verifyPipeStatusProof(secret, otherNonce, proof)).toBe(false);
    expect(verifyPipeStatusProof(secret, nonce, proof.toUpperCase())).toBe(
      false,
    );
    expect(verifyPipeStatusProof(secret, nonce, proof.slice(0, 62))).toBe(
      false,
    );
    expect(verifyPipeStatusProof("short", nonce, proof)).toBe(false);
    expect(verifyPipeStatusProof(secret, "bad-nonce", proof)).toBe(false);
  });

  it("rejects impostor pipe server with spoofed same-user PID and missing/wrong/replayed proof, rotates pipe-secret, and binds cleanly (#4274)", async () => {
    const mySid = "S-1-5-21-1000-2000-3000-1001";
    const spoofedPid = process.pid + 1000;
    const staleNonce = "0".repeat(32);

    const modes: Array<{
      name: string;
      reply: (
        oldSecret: string,
      ) => (req: { id: string; nonce?: string }) => Record<string, unknown>;
    }> = [
      {
        name: "missing proof",
        reply: () => () => sampleStatus(spoofedPid),
      },
      {
        name: "wrong proof (forged with attacker secret)",
        reply: () => (req) => ({
          ...sampleStatus(spoofedPid),
          proof: computePipeStatusProof(
            "f".repeat(64),
            req.nonce ?? staleNonce,
          ),
        }),
      },
      {
        name: "replayed proof for a different nonce",
        reply: (oldSecret) => () => ({
          ...sampleStatus(spoofedPid),
          proof: computePipeStatusProof(oldSecret, staleNonce),
        }),
      },
    ];

    for (const mode of modes) {
      const busHome = mkTmpDir();
      const oldSecret = rotatePipeSecret(busHome);
      const oldPipe = simPipePath(busHome, oldSecret);
      const impostor = await startImpostorPipe(oldPipe, mode.reply(oldSecret));

      let served: Awaited<ReturnType<typeof serveDaemon>> | undefined;
      try {
        served = await serveDaemon(
          {
            path: oldPipe,
            pipeHome: busHome,
            // Even when winProcessOwnerSid(spoofedPid) matches currentUserSid()
            // (e.g. squatter echoing explorer.exe's PID), missing/invalid HMAC
            // proof MUST fail the probe so pipe-secret rotates.
            probe: (p, s) =>
              probeLivePipe(p, s, {
                timeoutMs: 1000,
                checkOwnerSid: true,
                currentUserSid: () => mySid,
                processOwnerSid: (pid) => (pid === spoofedPid ? mySid : null),
              }),
            onStatus: () => sampleStatus(process.pid + 2000),
            onHello: () => ({ bus_name: "b", namespace: "n", global: false }),
            onFrame: () => undefined,
          },
          { platform: "win32", pipePath: simPipePath },
        );

        expect(impostor.seenNonces.length, mode.name).toBeGreaterThanOrEqual(1);
        expect(served.pipeSecret, mode.name).toMatch(/^[0-9a-f]{64}$/);
        expect(served.pipeSecret, mode.name).not.toBe(oldSecret);
        expect(served.path, mode.name).not.toBe(oldPipe);
        expect(readPipeSecret(busHome), mode.name).toBe(served.pipeSecret);

        // The newly bound daemon answers authenticated status probes with a valid HMAC proof.
        const nonce = randomBytes(16).toString("hex");
        const st = await daemonStatus({
          path: served.path,
          nonce,
          timeoutMs: 1000,
        });
        expect(st.pid, mode.name).toBe(process.pid + 2000);
        expect(
          verifyPipeStatusProof(served.pipeSecret as string, nonce, st.proof),
          mode.name,
        ).toBe(true);
      } finally {
        await served?.close();
        await impostor.close();
      }
    }
  });

  it("default serveDaemon probeLivePipe rejects an impostor pipe server without a custom probe (#4274)", async () => {
    const busHome = mkTmpDir();
    const oldSecret = rotatePipeSecret(busHome);
    const oldPipe = simPipePath(busHome, oldSecret);
    const impostor = await startImpostorPipe(oldPipe, () =>
      sampleStatus(process.pid + 1000),
    );

    let served: Awaited<ReturnType<typeof serveDaemon>> | undefined;
    try {
      served = await serveDaemon(
        {
          path: oldPipe,
          pipeHome: busHome,
          onStatus: () => sampleStatus(process.pid + 2000),
          onHello: () => ({ bus_name: "b", namespace: "n", global: false }),
          onFrame: () => undefined,
        },
        { platform: "win32", pipePath: simPipePath },
      );

      expect(impostor.seenNonces).toHaveLength(1);
      expect(served.pipeSecret).not.toBe(oldSecret);
      expect(served.path).not.toBe(oldPipe);
      expect(readPipeSecret(busHome)).toBe(served.pipeSecret);
    } finally {
      await served?.close();
      await impostor.close();
    }
  });

  it("recognizes a legitimate live daemon via HMAC proof and rejects duplicate start with EADDRINUSE without rotating (#4274)", async () => {
    const busHome = mkTmpDir();
    const mySid = "S-1-5-21-1000-2000-3000-1001";
    const daemonPid = process.pid + 3000;

    const first = await serveDaemon(
      {
        path: "\\\\.\\pipe\\oa-bus-placeholder",
        pipeHome: busHome,
        onStatus: () => sampleStatus(daemonPid),
        onHello: () => ({ bus_name: "b", namespace: "n", global: false }),
        onFrame: () => undefined,
      },
      { platform: "win32", pipePath: simPipePath },
    );

    try {
      // 1. Default probeLivePipe detects the real daemon and throws EADDRINUSE.
      await expect(
        serveDaemon(
          {
            path: first.path,
            pipeHome: busHome,
            onStatus: () => sampleStatus(process.pid + 4000),
            onHello: () => ({ bus_name: "b", namespace: "n", global: false }),
            onFrame: () => undefined,
          },
          { platform: "win32", pipePath: simPipePath },
        ),
      ).rejects.toMatchObject({ code: "EADDRINUSE" });
      expect(readPipeSecret(busHome)).toBe(first.pipeSecret);

      // 2. With checkOwnerSid enabled and matching SID, duplicate start also throws EADDRINUSE.
      await expect(
        serveDaemon(
          {
            path: first.path,
            pipeHome: busHome,
            probe: (p, s) =>
              probeLivePipe(p, s, {
                timeoutMs: 1000,
                checkOwnerSid: true,
                currentUserSid: () => mySid,
                processOwnerSid: (pid) => (pid === daemonPid ? mySid : null),
              }),
            onStatus: () => sampleStatus(process.pid + 4000),
            onHello: () => ({ bus_name: "b", namespace: "n", global: false }),
            onFrame: () => undefined,
          },
          { platform: "win32", pipePath: simPipePath },
        ),
      ).rejects.toMatchObject({ code: "EADDRINUSE" });
      expect(readPipeSecret(busHome)).toBe(first.pipeSecret);

      // First daemon still responds cleanly with valid HMAC proof.
      const nonce = randomBytes(16).toString("hex");
      const st = await daemonStatus({
        path: first.path,
        nonce,
        timeoutMs: 1000,
      });
      expect(st.pid).toBe(daemonPid);
      expect(
        verifyPipeStatusProof(first.pipeSecret as string, nonce, st.proof),
      ).toBe(true);
    } finally {
      await first.close();
    }
  });
});

it("gives only the Windows hello enough time for each native lookup (#5091)", () => {
  expect(WIN_SNAPSHOT_TIMEOUT_MS).toBeGreaterThan(10_000);
  expect(helloTimeoutMs("opencode", "win32")).toBe(
    WIN_SNAPSHOT_TIMEOUT_MS + 2000,
  );
  expect(helloTimeoutMs("codex", "win32")).toBe(
    WIN_SNAPSHOT_TIMEOUT_MS + 2 * WIN_PROC_TIMEOUT_MS + 2000,
  );
  expect(helloTimeoutMs("codex", "darwin")).toBe(16_000);
  expect(helloTimeoutMs("codex", "linux")).toBe(5000);
  expect(helloTimeoutMs("opencode", "darwin")).toBe(5000);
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
        "-InputFormat",
        "None",
        "-Command",
        expect.stringContaining('Win32_Process -Filter "ProcessId=555"'),
      ],
      expect.objectContaining({
        windowsHide: true,
        encoding: "utf8",
        timeout: WIN_PROC_TIMEOUT_MS,
      }),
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

  it("limits a Windows batch to unique numeric PIDs and refuses bad output (#5091)", async () => {
    const exec = vi.fn(async () =>
      JSON.stringify([{ ProcessId: 7 }, { ProcessId: 9 }]),
    );
    expect(await winProcessListAsync({ exec, pids: [0, 7] })).toBeNull();
    expect(await winProcessListAsync({ exec, pids: [] })).toEqual([]);
    expect(exec).not.toHaveBeenCalled();
    expect(await winProcessListAsync({ exec, pids: [7, 8, 7] })).toMatchObject([
      { pid: 7 },
    ]);
    expect(exec).toHaveBeenCalledWith(
      expect.any(String),
      expect.arrayContaining([
        expect.stringContaining('-Filter "ProcessId=7 OR ProcessId=8"'),
        expect.stringContaining(
          "-Property ProcessId,ParentProcessId,Name,ExecutablePath,CreationDate",
        ),
      ]),
      expect.objectContaining({
        timeout: WIN_SNAPSHOT_TIMEOUT_MS,
        windowsHide: true,
      }),
    );
    exec.mockResolvedValueOnce("truncated");
    expect(await winProcessListAsync({ exec, pids: [7] })).toBeNull();
    exec.mockResolvedValueOnce("");
    expect(await winProcessListAsync({ exec, pids: [7] })).toEqual([]);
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

  it("strips HOME and redirects profile/AppData env vars case-insensitively and queries SIDs", () => {
    expect(parseWinSid("s-1-5-21-100-200-300-1001\r\n")).toBe(
      "S-1-5-21-100-200-300-1001",
    );
    expect(parseWinSid("not-a-sid")).toBeNull();
    expect(parseWinSid("")).toBeNull();

    const execSync = vi.fn<NonNullable<WinExecDeps["execSync"]>>(
      () => "S-1-5-21-111-222-333-1001\r\n",
    );
    const sid = winCurrentUserSid({
      execSync,
      env: {
        SYSTEMROOT: "C:\\Windows",
        PsMoDuLePaTh: "C:\\Users\\leo\\Modules",
        UserProfile: "C:\\Temp\\sentinel-home",
        Home: "C:\\Temp\\sentinel-home",
        AppData: "C:\\Temp\\sentinel-home\\AppData\\Roaming",
        LocalAppData: "C:\\Temp\\sentinel-home\\AppData\\Local",
        TEMP: "C:\\Temp\\vt-scratch",
      },
    });
    expect(sid).toBe("S-1-5-21-111-222-333-1001");
    expect(execSync).toHaveBeenCalledTimes(1);
    const passedEnv = execSync.mock.calls[0]?.[2]?.env as NodeJS.ProcessEnv;
    expect(passedEnv.windir).toBe("C:\\Windows");
    expect(passedEnv.PsMoDuLePaTh).toBeUndefined();
    expect(passedEnv.PSModulePath).toBe(
      join("C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "Modules"),
    );
    expect(passedEnv.HOME).toBeUndefined();
    expect(passedEnv.Home).toBeUndefined();
    expect(passedEnv.UserProfile).toBeUndefined();
    expect(passedEnv.AppData).toBeUndefined();
    expect(passedEnv.LocalAppData).toBeUndefined();
    expect(passedEnv.USERPROFILE).toBe("C:\\Temp\\vt-scratch");
    expect(passedEnv.APPDATA).toBe("C:\\Temp\\vt-scratch");
    expect(passedEnv.LOCALAPPDATA).toBe("C:\\Temp\\vt-scratch");

    expect(winProcessOwnerSid(0, { execSync })).toBeNull();
    expect(
      winProcessOwnerSid(4242, {
        execSync: () => "S-1-5-21-111-222-333-1001\n",
      }),
    ).toBe("S-1-5-21-111-222-333-1001");
  });

  it("caches winProcessOwnerSid by (pid, procStartMs) with TTL and bounded eviction (#4274)", () => {
    clearWinOwnerSidCache();
    let clock = 1_000_000;
    const now = () => clock;
    const execSync = vi.fn<NonNullable<WinExecDeps["execSync"]>>(
      () => "S-1-5-21-111-222-333-1001\r\n",
    );

    // First call populates cache; second call with same (pid, procStartMs) hits cache.
    expect(
      winProcessOwnerSid(4242, {
        execSync,
        procStartMs: "2026-12-10T18:00:00.000Z",
        now,
      }),
    ).toBe("S-1-5-21-111-222-333-1001");
    expect(
      winProcessOwnerSid(4242, {
        execSync,
        procStartMs: "2026-12-10T18:00:00.000Z",
        now,
      }),
    ).toBe("S-1-5-21-111-222-333-1001");
    expect(execSync).toHaveBeenCalledTimes(1);

    // PID reuse with a different procStartMs misses the cache.
    expect(
      winProcessOwnerSid(4242, {
        execSync,
        procStartMs: "2026-12-10T18:00:05.000Z",
        now,
      }),
    ).toBe("S-1-5-21-111-222-333-1001");
    expect(execSync).toHaveBeenCalledTimes(2);

    // Advancing clock past TTL expires the entry.
    clock += WIN_OWNER_SID_CACHE_TTL_MS;
    expect(
      winProcessOwnerSid(4242, {
        execSync,
        procStartMs: "2026-12-10T18:00:00.000Z",
        now,
      }),
    ).toBe("S-1-5-21-111-222-333-1001");
    expect(execSync).toHaveBeenCalledTimes(3);

    // Null / invalid responses are never cached.
    clearWinOwnerSidCache();
    const flaky = vi
      .fn<() => string>()
      .mockReturnValueOnce("")
      .mockReturnValueOnce("S-1-5-21-111-222-333-1001\n");
    expect(
      winProcessOwnerSid(777, { execSync: flaky, procStartMs: 123456, now }),
    ).toBeNull();
    expect(
      winProcessOwnerSid(777, { execSync: flaky, procStartMs: 123456, now }),
    ).toBe("S-1-5-21-111-222-333-1001");
    expect(flaky).toHaveBeenCalledTimes(2);

    // Bounded eviction: inserting MAX + 1 entries evicts the oldest entry.
    clearWinOwnerSidCache();
    const boundedExec = vi.fn(() => "S-1-5-21-111-222-333-1001\n");
    for (let i = 1; i <= WIN_OWNER_SID_CACHE_MAX + 1; i++) {
      winProcessOwnerSid(i, {
        execSync: boundedExec,
        procStartMs: 500_000 + i,
        now,
      });
    }
    expect(boundedExec).toHaveBeenCalledTimes(WIN_OWNER_SID_CACHE_MAX + 1);
    // Entry 2 is still cached (no new call); entry 1 was evicted (re-invokes execSync).
    winProcessOwnerSid(2, {
      execSync: boundedExec,
      procStartMs: 500_002,
      now,
    });
    expect(boundedExec).toHaveBeenCalledTimes(WIN_OWNER_SID_CACHE_MAX + 1);
    winProcessOwnerSid(1, {
      execSync: boundedExec,
      procStartMs: 500_001,
      now,
    });
    expect(boundedExec).toHaveBeenCalledTimes(WIN_OWNER_SID_CACHE_MAX + 2);
  });

  const liveWindowsMs = 30_000;
  it.skipIf(process.platform !== "win32")(
    "live Windows host: the PID lookup, start and owner agree with the running Node process",
    async () => {
      // #4813: a runner's first Windows PowerShell/CIM start can consume
      // the entire daemon probe budget. Establish readiness with a real
      // async snapshot under the test's deadline. All subsequent probes
      // keep the production timeout and must agree with the snapshot.
      const processes = await winProcessListAsync({ timeoutMs: liveWindowsMs });
      const current = processes?.find((p) => p.pid === process.pid);
      expect(
        current?.creationDate,
        "Node in the initial CIM snapshot",
      ).toBeTruthy();
      const info = winProcessInfo(process.pid, { throwOnTimeout: true });
      expect(info).toMatchObject({
        pid: process.pid,
        ppid: process.ppid,
        name: current?.name,
        creationDate: current?.creationDate,
      });
      expect(procStartOf(process.pid)).toBe(info?.creationDate);
      const mySid = winCurrentUserSid({ throwOnTimeout: true });
      expect(mySid).toMatch(/^S-1-/);
      expect(
        winProcessOwnerSid(process.pid, {
          procStartMs: info?.creationDate,
          throwOnTimeout: true,
        }),
      ).toBe(mySid);
    },
    liveWindowsMs,
  );

  it.skipIf(process.platform !== "win32")(
    "live Windows host: rotates the real named pipe on restart",
    async () => {
      const busHome = mkTmpDir();
      const s1 = await serveDaemon({
        path: "\\\\.\\pipe\\oa-bus-placeholder",
        pipeHome: busHome,
        onHello: () => ({ bus_name: "b", namespace: "n", global: false }),
        onFrame: () => undefined,
      });
      await s1.close();
      const s2 = await serveDaemon({
        path: s1.path,
        pipeHome: busHome,
        onHello: () => ({ bus_name: "b", namespace: "n", global: false }),
        onFrame: () => undefined,
      });
      try {
        expect(s2.path).not.toBe(s1.path);
      } finally {
        await s2.close();
      }
    },
    liveWindowsMs,
  );
});
