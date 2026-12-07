import { createHash } from "node:crypto";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { createServer, type Server as NetServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
  ADAPTER_CAPS,
  connectDaemon,
  type Hello,
  HelloRefused,
} from "@oa/bus-ipc";
import { BUS_CAPS } from "@oa/bus-protocol";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  type AttestDeps,
  attest,
  freehandSessionLockHolders,
} from "../src/attest.ts";
import { devParts } from "../src/codex-attest.ts";
import {
  classifyFreehandOaBusCommand,
  type FreeHandPersistentDeps,
  type FreeHandPersistentSpec,
  freehandMcpSocketCandidates,
  freehandMcpSocketSignature,
  linuxListeningUnixSockets,
  linuxProcArgv,
  linuxProcEnv,
  linuxProcUid,
  parseFreehandMcpDaemonArgv,
  parseFreehandMcpDaemonCommandLine,
  parseLsofUnixSockets,
  parseProcNetUnixListening,
  readFreeHandMcpServerSpec,
} from "../src/liveness/freehand.ts";
import { daemonHarness, stopAll } from "./helpers.ts";

const tempDirs: string[] = [];
const openServers: NetServer[] = [];

function makeTempDir(prefix = "oa-fhp-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

async function bindUnixSocket(sockPath: string, mode = 0o600): Promise<string> {
  mkdirSync(dirname(sockPath), { recursive: true, mode: 0o700 });
  const srv = createServer();
  await new Promise<void>((resolve, reject) => {
    srv.once("error", reject);
    srv.listen(sockPath, () => {
      srv.removeListener("error", reject);
      resolve();
    });
  });
  chmodSync(sockPath, mode);
  openServers.push(srv);
  return sockPath;
}

afterEach(async () => {
  await stopAll();
  vi.useRealTimers();
  for (const srv of openServers.splice(0)) {
    await new Promise<void>((resolve) => srv.close(() => resolve()));
  }
  for (const d of tempDirs.splice(0)) {
    rmSync(d, { recursive: true, force: true });
  }
});

const selfUid = (): number => process.getuid?.() ?? 1000;

function writeSession(
  fhHome: string,
  id: string,
  data: Record<string, unknown>,
): string {
  const dir = join(fhHome, "sessions", id);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "session.json"), JSON.stringify(data), "utf8");
  return dir;
}

function writeConfig(
  fhHome: string,
  mcpServers: Record<string, unknown>,
): void {
  mkdirSync(fhHome, { recursive: true });
  writeFileSync(
    join(fhHome, "config.json"),
    JSON.stringify({ mcp_servers: mcpServers }, null, 2),
    "utf8",
  );
}

const OA_BUS_SPEC: FreeHandPersistentSpec = {
  command: "/usr/bin/node",
  args: ["/opt/oa-bus/index.js", "mcp", "freehand"],
  cwd: null,
  env: { FREEHAND_SESSION: "${FREEHAND_SESSION}" },
  role: "bus",
};

const OA_ARTIFACTS_SPEC: FreeHandPersistentSpec = {
  command: "oa-bus",
  args: ["mcp-artifacts", "--instance", "https://artifacts.leourbina.com"],
  cwd: null,
  env: { FREEHAND_SESSION: "${FREEHAND_SESSION}" },
  role: "artifacts",
};

const baseHello = (over: Partial<Hello> = {}): Hello => ({
  v: 1,
  id: "h1",
  type: "hello",
  kind: "freehand",
  agent_ref: "fh-sess-1",
  pid: 42001,
  cwd: "/tmp/work",
  attest: { session_id: "fh-sess-1", proc_start: "55555" },
  ...over,
});

async function setupPersistentFixture(
  opts: {
    sessionId?: string;
    sessionData?: Record<string, unknown>;
    serverName?: string;
    spec?: Record<string, unknown>;
    sigSpec?: Pick<FreeHandPersistentSpec, "command" | "args" | "cwd" | "env">;
    sockMode?: number;
    fhHome?: string;
    tmpDir?: string;
  } = {},
) {
  const fhHome = opts.fhHome ?? makeTempDir("fh-");
  const sessionId = opts.sessionId ?? "fh-sess-1";
  const serverName = opts.serverName ?? "oa_bus";
  const sessionDir = writeSession(
    fhHome,
    sessionId,
    opts.sessionData ?? {
      id: sessionId,
      cwd: "/tmp/work",
      pid: 41203,
      proc_start: "55555",
      inbox: 1,
    },
  );
  const spec = opts.spec ?? {
    command: OA_BUS_SPEC.command,
    args: OA_BUS_SPEC.args,
    persistent: true,
    env: { FREEHAND_SESSION: "${FREEHAND_SESSION}" },
  };
  writeConfig(fhHome, { [serverName]: spec });

  const sigSpec = opts.sigSpec ?? OA_BUS_SPEC;
  const uid = selfUid();
  const candidates = freehandMcpSocketCandidates(
    fhHome,
    serverName,
    sigSpec,
    [sessionDir],
    uid,
    opts.tmpDir ? { tmpDirs: [opts.tmpDir] } : {},
  );
  const sockPath = candidates[0]?.path;
  if (!sockPath) throw new Error("expected at least one socket candidate");
  await bindUnixSocket(sockPath, opts.sockMode ?? 0o600);

  const daemonPid = 42000;
  const callerPid = 42001;
  const persistent: FreeHandPersistentDeps = {
    platform: "linux",
    currentUid: uid,
    procArgv: (p) =>
      p === daemonPid
        ? [
            "/home/user/.local/share/uv/tools/freehand-ai/bin/python",
            "-m",
            "freehand",
            "mcp",
            "_daemon",
            serverName,
          ]
        : null,
    procUid: () => ({ ruid: uid, euid: uid }),
    procEnv: (p) =>
      p === daemonPid
        ? { FREEHAND_HOME: fhHome, FREEHAND_SESSION: sessionDir }
        : null,
    listeningUnixSockets: (p) => (p === daemonPid ? [sockPath] : []),
    ...(opts.tmpDir ? { tmpDirs: [opts.tmpDir] } : {}),
  };

  return {
    fhHome,
    sessionDir,
    sockPath,
    daemonPid,
    callerPid,
    uid,
    persistent,
  };
}

describe("FreeHand persistent MCP socket signature & parsers", () => {
  it("matches Python freehand.mcp._socket_path SHA-256 signatures byte-for-byte (including Unicode, DEL, astral surrogates, and code-point sorting)", () => {
    // Verified directly against installed freehand.mcp.expand + json.dumps(..., sort_keys=True).
    expect(
      freehandMcpSocketSignature(
        {
          command: "/usr/bin/node",
          args: ["/opt/oa-bus/index.js", "mcp", "freehand"],
          cwd: null,
          env: {
            FREEHAND_SESSION: "${FREEHAND_SESSION}",
            OA_BUS_HOME: "/home/user/.oa-bus",
          },
        },
        { FREEHAND_SESSION: "/home/user/.freehand/sessions/fh-sess-1" },
      ),
    ).toBe("74f845bfcab5");

    expect(
      freehandMcpSocketSignature(
        {
          command: "oa-bus",
          args: [
            "mcp-artifacts",
            "--instance",
            "https://artifacts.leourbina.com",
          ],
          cwd: "/tmp/café",
          env: {
            FREEHAND_SESSION: "${FREEHAND_SESSION}",
            "\uff01": "bmp",
            "\u{1f600}": "astral😀\x7f\x00\b\f\n\r\t",
            NUM: 42,
            FLAG: true,
            EMPTY: null,
          },
        },
        { FREEHAND_SESSION: "/home/café/.freehand/sessions/s1" },
      ),
    ).toBe("cbb6ad5f11ea");
  });

  it("switches to <tmpdir>/fh-mcp-<uid>-<sig>.sock when primary path exceeds 96 UTF-8 bytes and sanitizes Unicode server names", () => {
    const shortHome = "/tmp/fh";
    const sDir = "/tmp/fh/sessions/s1";
    const sig = freehandMcpSocketSignature(OA_BUS_SPEC, {
      FREEHAND_SESSION: sDir,
    });
    const shortCands = freehandMcpSocketCandidates(
      shortHome,
      "oa😀bus/with:chars-longer-than-20",
      OA_BUS_SPEC,
      [sDir],
      1000,
    );
    expect(shortCands[0]).toEqual({
      path: `/tmp/fh/mcp/oa_bus_with_chars-lo-${sig}.sock`,
      insideMcpDir: true,
      mcpDir: "/tmp/fh/mcp",
    });

    const longHome = `/tmp/${"a".repeat(85)}`;
    const longCands = freehandMcpSocketCandidates(
      longHome,
      "oa_bus",
      OA_BUS_SPEC,
      [`${longHome}/sessions/s1`],
      1000,
      { tmpDirs: ["/tmp"] },
    );
    const longSig = freehandMcpSocketSignature(OA_BUS_SPEC, {
      FREEHAND_SESSION: `${longHome}/sessions/s1`,
    });
    expect(longCands).toEqual([
      { path: `/tmp/fh-mcp-1000-${longSig}.sock`, insideMcpDir: false },
    ]);
  });

  it("parses exact freehand mcp _daemon argv and rejects spoofs, wrong lengths, and macOS ps flag injection", () => {
    for (const py of [
      "python",
      "python3",
      "/usr/bin/python3.12",
      "/opt/bin/python3.13t",
      "/Library/Frameworks/Python.framework/Versions/3.12/Resources/Python.app/Contents/MacOS/Python",
    ]) {
      expect(
        parseFreehandMcpDaemonArgv([
          py,
          "-m",
          "freehand",
          "mcp",
          "_daemon",
          "oa_bus",
        ]),
      ).toBe("oa_bus");
    }

    expect(
      parseFreehandMcpDaemonArgv([
        "node",
        "-m",
        "freehand",
        "mcp",
        "_daemon",
        "oa_bus",
      ]),
    ).toBeNull();
    expect(
      parseFreehandMcpDaemonArgv([
        "pythonw",
        "-m",
        "freehand",
        "mcp",
        "_daemon",
        "oa_bus",
      ]),
    ).toBeNull();
    expect(
      parseFreehandMcpDaemonArgv([
        "python3",
        "-m",
        "freehand_fake",
        "mcp",
        "_daemon",
        "oa_bus",
      ]),
    ).toBeNull();
    expect(
      parseFreehandMcpDaemonArgv([
        "python3",
        "-m",
        "freehand",
        "mcp",
        "call",
        "oa_bus",
      ]),
    ).toBeNull();
    expect(
      parseFreehandMcpDaemonArgv([
        "python3",
        "-m",
        "freehand",
        "mcp",
        "_daemon",
      ]),
    ).toBeNull();
    expect(
      parseFreehandMcpDaemonArgv([
        "python3",
        "-m",
        "freehand",
        "mcp",
        "_daemon",
        "oa_bus",
        "",
      ]),
    ).toBeNull();

    // macOS ps -o args= parser
    expect(
      parseFreehandMcpDaemonCommandLine(
        "  /opt/homebrew/bin/python3.12 -m freehand mcp _daemon open-artifacts   \n",
      ),
    ).toBe("open-artifacts");
    expect(
      parseFreehandMcpDaemonCommandLine(
        "/Users/Jane Doe/.venv/bin/python3 -m freehand mcp _daemon oa_bus",
        (p) => p === "/Users/Jane Doe/.venv/bin/python3",
      ),
    ).toBe("oa_bus");
    expect(
      parseFreehandMcpDaemonCommandLine(
        "python3 -c 'sleep(9)' -m freehand mcp _daemon oa_bus",
      ),
    ).toBeNull();
    expect(
      parseFreehandMcpDaemonCommandLine(
        "python3 -c /tmp/python3 -m freehand mcp _daemon oa_bus",
        () => true,
      ),
    ).toBeNull();
  });

  it("classifies valid oa-bus mcp freehand and mcp-artifacts entries and rejects arbitrary or inline-eval commands", () => {
    expect(classifyFreehandOaBusCommand("oa-bus", ["mcp", "freehand"])).toBe(
      "bus",
    );
    expect(
      classifyFreehandOaBusCommand("/home/u/.oa-bus/bin/oa-bus", [
        "--home",
        "/home/u/.oa-bus",
        "mcp",
        "freehand",
      ]),
    ).toBe("bus");
    expect(
      classifyFreehandOaBusCommand("/usr/bin/node", [
        "--experimental-strip-types",
        "--no-warnings",
        "/repo/packages/bus-cli/src/main.ts",
        "mcp",
        "freehand",
      ]),
    ).toBe("bus");
    expect(
      classifyFreehandOaBusCommand("oa-bus", [
        "mcp-artifacts",
        "--instance",
        "https://artifacts.leourbina.com",
      ]),
    ).toBe("artifacts");
    expect(
      classifyFreehandOaBusCommand("/usr/bin/node", [
        "/opt/oa-bus/index.js",
        "mcp",
        "open-artifacts",
        "--instance=https://artifacts.leourbina.com",
      ]),
    ).toBe("artifacts");

    expect(
      classifyFreehandOaBusCommand("npx", ["-y", "some-mcp-server"]),
    ).toBeNull();
    expect(
      classifyFreehandOaBusCommand("node", ["-e", "evil()", "mcp", "freehand"]),
    ).toBeNull();
    expect(
      classifyFreehandOaBusCommand("node", [
        "--import",
        "./evil.js",
        "index.js",
        "mcp",
        "freehand",
      ]),
    ).toBeNull();
    expect(
      classifyFreehandOaBusCommand("oa-bus", ["mcp", "claude"]),
    ).toBeNull();
    expect(
      classifyFreehandOaBusCommand("oa-bus", [
        "mcp",
        "freehand",
        "--instance",
        "https://example.com",
      ]),
    ).toBeNull();
    expect(
      classifyFreehandOaBusCommand("oa-bus", ["mcp", "freehand", "extra"]),
    ).toBeNull();
  });

  it("parses Linux /proc/net/unix listening stream sockets (preserving spaces) and macOS lsof Unix sockets", () => {
    const unixTable = [
      "Num       RefCount Protocol Flags    Type St Inode Path",
      "00000000: 00000002 00000000 00010000 0001 01 101 /home/Jane Doe/.freehand/mcp/oa_bus-74f845bfcab5.sock",
      "00000000: 00000003 00000000 00000000 0001 03 102 /home/Jane Doe/.freehand/mcp/oa_bus-connected.sock",
      "00000000: 00000002 00000000 00010000 0002 01 103 /tmp/dgram.sock",
      "00000000: 00000002 00000000 00010000 0001 01 104 @abstract-sock",
      "00000000: 00000002 00000000 00010000 0001 01 999 /tmp/other-pid.sock",
    ].join("\n");
    expect(
      parseProcNetUnixListening(
        unixTable,
        new Set(["101", "102", "103", "104"]),
      ),
    ).toEqual(["/home/Jane Doe/.freehand/mcp/oa_bus-74f845bfcab5.sock"]);

    const lsofOut = [
      "p42000",
      "f4",
      "n/Users/Jane Doe/.freehand/mcp/oa_bus-74f845bfcab5.sock",
      "f5",
      "n->0x1234abcd",
      "f6",
      "n/Users/Jane Doe/.freehand/mcp/peer.sock->0x9999",
    ].join("\n");
    expect(parseLsofUnixSockets(lsofOut)).toEqual([
      "/Users/Jane Doe/.freehand/mcp/oa_bus-74f845bfcab5.sock",
    ]);
  });

  it("reads synthetic /proc cmdline (keeping trailing empty arg), status Uid, environ, and session lock holders", () => {
    const proc = makeTempDir("oa-proc-");
    mkdirSync(join(proc, "100"), { recursive: true });
    writeFileSync(
      join(proc, "100", "cmdline"),
      "python3\0-m\0freehand\0mcp\0_daemon\0oa_bus\0",
    );
    writeFileSync(
      join(proc, "100", "status"),
      "Name:\tpython3\nUid:\t1000\t1000\t1000\t1000\n",
    );
    writeFileSync(
      join(proc, "100", "environ"),
      "FREEHAND_HOME=/tmp/fh\0FREEHAND_SESSION=/tmp/fh/sessions/s1\0",
    );
    expect(linuxProcArgv(100, proc)).toEqual([
      "python3",
      "-m",
      "freehand",
      "mcp",
      "_daemon",
      "oa_bus",
    ]);
    expect(linuxProcUid(100, proc)).toEqual({ ruid: 1000, euid: 1000 });
    expect(linuxProcEnv(100, proc)).toEqual({
      FREEHAND_HOME: "/tmp/fh",
      FREEHAND_SESSION: "/tmp/fh/sessions/s1",
    });

    // Double NUL terminator represents an explicit 7th empty argument and must NOT be stripped.
    mkdirSync(join(proc, "101"), { recursive: true });
    writeFileSync(
      join(proc, "101", "cmdline"),
      "python3\0-m\0freehand\0mcp\0_daemon\0oa_bus\0\0",
    );
    expect(
      parseFreehandMcpDaemonArgv(linuxProcArgv(101, proc) ?? []),
    ).toBeNull();

    // Fast-path /proc/locks holder lookup
    const sessDir = makeTempDir("oa-lock-sess-");
    mkdirSync(join(sessDir, ".state"), { recursive: true });
    const lockFile = join(sessDir, ".state", "session.lock");
    writeFileSync(lockFile, "");
    const st = statSync(lockFile, { bigint: true });
    const { major, minor } = devParts(st.dev);
    const majHex = major.toString(16).padStart(2, "0");
    const minHex = minor.toString(16).padStart(2, "0");

    // Unheld lock returns [] without scanning /proc/*/fd
    writeFileSync(join(proc, "locks"), "");
    expect(
      freehandSessionLockHolders(sessDir, {
        platform: "linux",
        procRoot: proc,
      }),
    ).toEqual([]);

    // PID 5000 holds FLOCK; PID 6000 merely has the file open.
    writeFileSync(
      join(proc, "locks"),
      `1: FLOCK  ADVISORY  WRITE 5000 ${majHex}:${minHex}:${st.ino} 0 EOF\n`,
    );
    mkdirSync(join(proc, "5000", "fd"), { recursive: true });
    symlinkSync(lockFile, join(proc, "5000", "fd", "4"));
    mkdirSync(join(proc, "6000", "fd"), { recursive: true });
    symlinkSync(lockFile, join(proc, "6000", "fd", "4"));
    expect(
      freehandSessionLockHolders(sessDir, {
        platform: "linux",
        procRoot: proc,
      }),
    ).toEqual([5000]);

    // Inherited flock (original locker 4999 exited, child 5050 carries lock in fdinfo)
    writeFileSync(
      join(proc, "locks"),
      `1: FLOCK  ADVISORY  WRITE 4999 ${majHex}:${minHex}:${st.ino} 0 EOF\n`,
    );
    mkdirSync(join(proc, "5050", "fd"), { recursive: true });
    mkdirSync(join(proc, "5050", "fdinfo"), { recursive: true });
    symlinkSync(lockFile, join(proc, "5050", "fd", "7"));
    writeFileSync(
      join(proc, "5050", "fdinfo", "7"),
      `pos:\t0\nflags:\t0100002\nlock:\t1: FLOCK  ADVISORY  WRITE 4999 ${majHex}:${minHex}:${st.ino} 0 EOF\n`,
    );
    expect(
      freehandSessionLockHolders(sessDir, {
        platform: "linux",
        procRoot: proc,
      }),
    ).toEqual([5050]);
  });

  it.skipIf(process.platform !== "linux")(
    "discovers a real bound AF_UNIX socket via live Linux /proc",
    async () => {
      const dir = makeTempDir("oa-real-unix-");
      const sockPath = await bindUnixSocket(join(dir, "live.sock"), 0o600);
      expect(linuxListeningUnixSockets(process.pid)).toContain(sockPath);
      const uid = selfUid();
      expect(linuxProcUid(process.pid)).toEqual({ ruid: uid, euid: uid });
      expect(linuxProcArgv(process.pid)?.length).toBeGreaterThan(0);
      expect(linuxProcEnv(process.pid)).not.toBeNull();
    },
  );
});

describe("FreeHand detached persistent MCP daemon attestation", () => {
  it("attests a detached ppid=1 (and subreaper / 1-hop shim) _daemon child for a live PID-bearing session, returning rec.pid", async () => {
    const fx = await setupPersistentFixture();
    const baseDeps: AttestDeps = {
      freehandHome: fx.fhHome,
      isRunning: (p) => p === 41203 || p === fx.daemonPid || p === fx.callerPid,
      procStart: (p) => (p === 41203 ? "55555" : null),
      freehandPersistent: fx.persistent,
    };

    // Reparented directly to init (pid 1)
    expect(
      attest(baseHello({ pid: fx.callerPid }), {
        ...baseDeps,
        ancestors: () => [fx.callerPid, fx.daemonPid, 1],
      }),
    ).toEqual({ ok: true, cwd: "/tmp/work", pid: 41203 });

    // Reparented to a systemd --user subreaper (pid 1842)
    expect(
      attest(baseHello({ pid: fx.callerPid }), {
        ...baseDeps,
        ancestors: () => [fx.callerPid, fx.daemonPid, 1842, 1],
      }),
    ).toEqual({ ok: true, cwd: "/tmp/work", pid: 41203 });

    // Wrapped by a thin shell shim between _daemon and node (distance 2)
    expect(
      attest(baseHello({ pid: fx.callerPid }), {
        ...baseDeps,
        ancestors: () => [fx.callerPid, 42005, fx.daemonPid, 1],
      }),
    ).toEqual({ ok: true, cwd: "/tmp/work", pid: 41203 });

    // Exceeding max strict ancestor depth (> 4) is rejected
    expect(
      attest(baseHello({ pid: fx.callerPid }), {
        ...baseDeps,
        ancestors: () => [fx.callerPid, 11, 12, 13, 14, fx.daemonPid, 1],
      }),
    ).toEqual({
      ok: false,
      reason: "caller is not a descendant of the FreeHand session process",
    });

    // Caller cannot match itself as its own _daemon
    expect(
      attest(baseHello({ pid: fx.daemonPid }), {
        ...baseDeps,
        ancestors: () => [fx.daemonPid, 1],
      }),
    ).toEqual({
      ok: false,
      reason: "caller is not a descendant of the FreeHand session process",
    });
  });

  it("attests when FREEHAND_HOME exceeds 96 bytes using FreeHand's <tmpdir>/fh-mcp-<uid>-<sig>.sock fallback", async () => {
    const outer = makeTempDir("fh-long-");
    const longFhHome = join(outer, "x".repeat(80));
    const shortTmp = makeTempDir("fht-");
    const fx = await setupPersistentFixture({
      fhHome: longFhHome,
      tmpDir: shortTmp,
    });
    expect(fx.sockPath.startsWith(join(shortTmp, `fh-mcp-${fx.uid}-`))).toBe(
      true,
    );
    expect(
      attest(baseHello({ pid: fx.callerPid }), {
        freehandHome: fx.fhHome,
        ancestors: () => [fx.callerPid, fx.daemonPid, 1],
        isRunning: (p) => p === 41203,
        procStart: () => "55555",
        freehandPersistent: fx.persistent,
      }),
    ).toEqual({ ok: true, cwd: "/tmp/work", pid: 41203 });
  });

  it("attests on macOS without procEnv via the SHA-256 socket signature and rejects wrong-session sockets", async () => {
    const fxA = await setupPersistentFixture({ sessionId: "fh-sess-a" });
    writeSession(fxA.fhHome, "fh-sess-b", {
      id: "fh-sess-b",
      cwd: "/tmp/work-b",
      pid: 41204,
      proc_start: "66666",
      inbox: 1,
    });

    const darwinDeps: AttestDeps = {
      freehandHome: fxA.fhHome,
      ancestors: () => [fxA.callerPid, fxA.daemonPid, 1],
      isRunning: (p) => p === 41203 || p === 41204,
      procStart: (p) => (p === 41203 ? "55555" : p === 41204 ? "66666" : null),
      freehandPersistent: {
        ...fxA.persistent,
        platform: "darwin",
        procEnv: () => null,
      },
    };

    // Matching session A succeeds on macOS even when procEnv is unavailable
    expect(
      attest(
        baseHello({
          agent_ref: "fh-sess-a",
          pid: fxA.callerPid,
          attest: { session_id: "fh-sess-a", proc_start: "55555" },
        }),
        darwinDeps,
      ),
    ).toEqual({ ok: true, cwd: "/tmp/work", pid: 41203 });

    // Session A's _daemon trying to claim live Session B is REJECTED (socket sig mismatch)
    const wrongSess = attest(
      baseHello({
        agent_ref: "fh-sess-b",
        pid: fxA.callerPid,
        attest: { session_id: "fh-sess-b", proc_start: "66666" },
      }),
      darwinDeps,
    );
    expect(wrongSess).toEqual({
      ok: false,
      reason:
        "FreeHand persistent MCP daemon is not listening on the expected 0600 session socket",
    });
  });

  it("attests detached PID-less Web and CLI sessions accurately, preserving webHosted vs separate TUI lock holder", async () => {
    const fx = await setupPersistentFixture({
      sessionId: "fh-pidless",
      sessionData: { id: "fh-pidless", cwd: "/tmp/work" },
    });
    const hello = baseHello({
      agent_ref: "fh-pidless",
      pid: fx.callerPid,
      attest: { session_id: "fh-pidless" },
    });

    // 1. CLI/TUI session (no web.json): active same-UID lock holder 6000
    expect(
      attest(hello, {
        freehandHome: fx.fhHome,
        ancestors: (p) =>
          p === fx.callerPid ? [fx.callerPid, fx.daemonPid, 1] : [p, 1],
        isRunning: (p) => p === 6000,
        freehandLockHolder: () => null,
        freehandLockHolders: () => [6000],
        freehandPersistent: fx.persistent,
      }),
    ).toEqual({ ok: true, cwd: "/tmp/work", pid: 6000 });

    // 2. Dead CLI/TUI session (no web.json, lock unheld): rejected
    expect(
      attest(hello, {
        freehandHome: fx.fhHome,
        ancestors: () => [fx.callerPid, fx.daemonPid, 1],
        isRunning: () => true,
        freehandLockHolder: () => null,
        freehandLockHolders: () => [],
        freehandPersistent: fx.persistent,
      }).ok,
    ).toBe(false);

    // 3. Transient OS lock probe failure: fails closed
    expect(
      attest(hello, {
        freehandHome: fx.fhHome,
        ancestors: () => [fx.callerPid, fx.daemonPid, 1],
        isRunning: () => true,
        freehandLockHolder: () => null,
        freehandLockHolders: () => null,
        freehandPersistent: fx.persistent,
      }),
    ).toEqual({ ok: false, reason: "FreeHand session lock state unknown" });

    // 4. Web-hosted PID-less session (web.json live pid 5000):
    writeFileSync(
      join(fx.fhHome, "web.json"),
      JSON.stringify({ url: "http://127.0.0.1:8787", token: "tok", pid: 5000 }),
    );
    // (a) Server child 5050 holds session.lock -> attributes web.pid 5000 with webHosted: true
    expect(
      attest(hello, {
        freehandHome: fx.fhHome,
        ancestors: (p) =>
          p === fx.callerPid
            ? [fx.callerPid, fx.daemonPid, 1]
            : p === 5050
              ? [5050, 5000, 1]
              : [p, 1],
        isRunning: (p) => p === 5000 || p === 5050,
        freehandLockHolder: () => null,
        freehandLockHolders: () => [5050],
        freehandPersistent: fx.persistent,
      }),
    ).toEqual({ ok: true, cwd: "/tmp/work", pid: 5000, webHosted: true });

    // (b) Between turns (lock released) -> still attributes web.pid 5000 with webHosted: true
    expect(
      attest(hello, {
        freehandHome: fx.fhHome,
        ancestors: () => [fx.callerPid, fx.daemonPid, 1],
        isRunning: (p) => p === 5000,
        freehandLockHolder: () => null,
        freehandLockHolders: () => [],
        freehandPersistent: fx.persistent,
      }),
    ).toEqual({ ok: true, cwd: "/tmp/work", pid: 5000, webHosted: true });

    // (c) Separate TUI process 6000 holds session.lock while web.json 5000 also runs -> attributes 6000 (not webHosted)
    expect(
      attest(hello, {
        freehandHome: fx.fhHome,
        ancestors: (p) =>
          p === fx.callerPid ? [fx.callerPid, fx.daemonPid, 1] : [p, 1],
        isRunning: (p) => p === 5000 || p === 6000,
        freehandLockHolder: () => null,
        freehandLockHolders: () => [6000],
        freehandPersistent: fx.persistent,
      }),
    ).toEqual({ ok: true, cwd: "/tmp/work", pid: 6000 });

    // (d) Dead web server or non-loopback web.json -> rejected
    expect(
      attest(hello, {
        freehandHome: fx.fhHome,
        ancestors: () => [fx.callerPid, fx.daemonPid, 1],
        isRunning: () => false,
        freehandLockHolder: () => null,
        freehandLockHolders: () => [],
        freehandPersistent: fx.persistent,
      }).ok,
    ).toBe(false);
  });

  it("marks detached oa-bus mcp-artifacts / mcp open-artifacts daemons as linkOnly (#4009 compatibility)", async () => {
    const fx = await setupPersistentFixture({
      serverName: "open-artifacts",
      spec: {
        command: OA_ARTIFACTS_SPEC.command,
        args: OA_ARTIFACTS_SPEC.args,
        persistent: true,
        env: { FREEHAND_SESSION: "${FREEHAND_SESSION}" },
      },
      sigSpec: OA_ARTIFACTS_SPEC,
    });
    expect(
      attest(baseHello({ pid: fx.callerPid }), {
        freehandHome: fx.fhHome,
        ancestors: () => [fx.callerPid, fx.daemonPid, 1],
        isRunning: (p) => p === 41203,
        procStart: () => "55555",
        freehandPersistent: fx.persistent,
      }),
    ).toEqual({ ok: true, cwd: "/tmp/work", pid: 41203, linkOnly: true });
  });

  it("rejects spoofs: non-FreeHand ppid=1 process, dead session, wrong session, unreadable Linux env, and wrong UID", async () => {
    const fx = await setupPersistentFixture({ sessionId: "fh-sess-1" });
    const sessBDir = writeSession(fx.fhHome, "fh-sess-2", {
      id: "fh-sess-2",
      cwd: "/tmp/work-2",
      pid: 41204,
      proc_start: "66666",
      inbox: 1,
    });

    const runWith = (
      over: Partial<AttestDeps> = {},
      helloOver: Partial<Hello> = {},
    ) =>
      attest(baseHello({ pid: fx.callerPid, ...helloOver }), {
        freehandHome: fx.fhHome,
        ancestors: () => [fx.callerPid, fx.daemonPid, 1],
        isRunning: (p) => p === 41203 || p === 41204,
        procStart: (p) =>
          p === 41203 ? "55555" : p === 41204 ? "66666" : null,
        freehandPersistent: fx.persistent,
        ...over,
      });

    // 1. Non-FreeHand detached ppid=1 process (e.g. tmux/zsh/node script)
    expect(
      runWith({
        freehandPersistent: {
          ...fx.persistent,
          procArgv: () => ["/usr/bin/tmux"],
        },
      }),
    ).toEqual({
      ok: false,
      reason: "caller is not a descendant of the FreeHand session process",
    });

    // 2. Dead session process (even while _daemon stays alive and listening)
    expect(runWith({ isRunning: (p) => p === fx.daemonPid }).ok).toBe(false);

    // 3. Moved proc_start (PID reused)
    expect(runWith({ procStart: () => "99999" }).ok).toBe(false);

    // 4. Wrong session (Session 2's daemon env trying to claim Session 1)
    expect(
      runWith({
        freehandPersistent: {
          ...fx.persistent,
          procEnv: () => ({
            FREEHAND_HOME: fx.fhHome,
            FREEHAND_SESSION: sessBDir,
          }),
        },
      }),
    ).toEqual({
      ok: false,
      reason: "FreeHand persistent MCP daemon is bound to a different session",
    });

    // 5. Wrong FREEHAND_HOME in daemon env
    expect(
      runWith({
        freehandPersistent: {
          ...fx.persistent,
          procEnv: () => ({
            FREEHAND_HOME: "/tmp/other-freehand-home",
            FREEHAND_SESSION: fx.sessionDir,
          }),
        },
      }).ok,
    ).toBe(false);

    // 6. Unreadable /proc/<pid>/environ on Linux fails closed
    expect(
      runWith({
        freehandPersistent: { ...fx.persistent, procEnv: () => null },
      }).ok,
    ).toBe(false);

    // 7. Wrong UID on caller, daemon (including setuid ruid != euid), rec.pid, or socket file
    const otherUid = fx.uid + 1;
    expect(
      runWith({
        freehandPersistent: {
          ...fx.persistent,
          procUid: (p) => (p === fx.callerPid ? otherUid : fx.uid),
        },
      }),
    ).toEqual({
      ok: false,
      reason: "FreeHand persistent MCP daemon uid mismatch",
    });
    expect(
      runWith({
        freehandPersistent: {
          ...fx.persistent,
          procUid: (p) =>
            p === fx.daemonPid ? { ruid: otherUid, euid: fx.uid } : fx.uid,
        },
      }),
    ).toEqual({
      ok: false,
      reason: "FreeHand persistent MCP daemon uid mismatch",
    });
    expect(
      runWith({
        freehandPersistent: {
          ...fx.persistent,
          procUid: (p) => (p === 41203 ? otherUid : fx.uid),
        },
      }),
    ).toEqual({
      ok: false,
      reason: "FreeHand persistent MCP daemon uid mismatch",
    });
    // Socket file & config owned by real uid, while daemon expects otherUid
    expect(
      runWith({
        freehandPersistent: {
          ...fx.persistent,
          currentUid: otherUid,
          procUid: () => otherUid,
        },
      }),
    ).toEqual({
      ok: false,
      reason: "FreeHand persistent MCP daemon uid mismatch",
    });

    // 8. Wrong UID on PID-less lock holder and web.json pid
    const fxPidless = await setupPersistentFixture({
      sessionId: "fh-pl-uid",
      sessionData: { id: "fh-pl-uid", cwd: "/tmp/work" },
    });
    writeFileSync(
      join(fxPidless.fhHome, "web.json"),
      JSON.stringify({ url: "http://127.0.0.1:8787", token: "tok", pid: 5000 }),
    );
    expect(
      attest(
        baseHello({
          agent_ref: "fh-pl-uid",
          pid: fxPidless.callerPid,
          attest: { session_id: "fh-pl-uid" },
        }),
        {
          freehandHome: fxPidless.fhHome,
          ancestors: () => [fxPidless.callerPid, fxPidless.daemonPid, 1],
          isRunning: () => true,
          freehandLockHolder: () => null,
          freehandLockHolders: () => [6000],
          freehandPersistent: {
            ...fxPidless.persistent,
            procUid: (p) =>
              p === 5000 || p === 6000 ? otherUid : fxPidless.uid,
          },
        },
      ),
    ).toEqual({
      ok: false,
      reason: "FreeHand persistent MCP daemon uid mismatch",
    });
  });

  it("rejects insecure socket permissions, regular files, symlinks, non-listening daemon, and invalid/unisolated config.json", async () => {
    // 1. Socket permissions too open (0644)
    const fxOpen = await setupPersistentFixture({ sockMode: 0o644 });
    expect(
      attest(baseHello({ pid: fxOpen.callerPid }), {
        freehandHome: fxOpen.fhHome,
        ancestors: () => [fxOpen.callerPid, fxOpen.daemonPid, 1],
        isRunning: () => true,
        procStart: () => "55555",
        freehandPersistent: fxOpen.persistent,
      }),
    ).toEqual({
      ok: false,
      reason:
        "FreeHand persistent MCP daemon is not listening on the expected 0600 session socket",
    });

    // 2. Daemon not holding listening socket
    const fxNotListening = await setupPersistentFixture();
    expect(
      attest(baseHello({ pid: fxNotListening.callerPid }), {
        freehandHome: fxNotListening.fhHome,
        ancestors: () => [
          fxNotListening.callerPid,
          fxNotListening.daemonPid,
          1,
        ],
        isRunning: () => true,
        procStart: () => "55555",
        freehandPersistent: {
          ...fxNotListening.persistent,
          listeningUnixSockets: () => [],
        },
      }).ok,
    ).toBe(false);

    // 3. Socket replaced by symlink to real 0600 socket
    const fxSymSock = await setupPersistentFixture();
    const realTarget = await bindUnixSocket(
      join(makeTempDir("sym-t-"), "real.sock"),
      0o600,
    );
    rmSync(fxSymSock.sockPath);
    symlinkSync(realTarget, fxSymSock.sockPath);
    expect(
      attest(baseHello({ pid: fxSymSock.callerPid }), {
        freehandHome: fxSymSock.fhHome,
        ancestors: () => [fxSymSock.callerPid, fxSymSock.daemonPid, 1],
        isRunning: () => true,
        procStart: () => "55555",
        freehandPersistent: fxSymSock.persistent,
      }).ok,
    ).toBe(false);

    // 4. Socket replaced by regular mode-0600 file
    rmSync(fxSymSock.sockPath);
    writeFileSync(fxSymSock.sockPath, "", { mode: 0o600 });
    expect(
      attest(baseHello({ pid: fxSymSock.callerPid }), {
        freehandHome: fxSymSock.fhHome,
        ancestors: () => [fxSymSock.callerPid, fxSymSock.daemonPid, 1],
        isRunning: () => true,
        procStart: () => "55555",
        freehandPersistent: fxSymSock.persistent,
      }).ok,
    ).toBe(false);

    // 5. <fhHome>/mcp directory is a symlink
    const fhSymDir = makeTempDir("fh-sd-");
    const realMcp = makeTempDir("real-mcp-");
    symlinkSync(realMcp, join(fhSymDir, "mcp"));
    const fxSymDir = await setupPersistentFixture({ fhHome: fhSymDir });
    expect(
      attest(baseHello({ pid: fxSymDir.callerPid }), {
        freehandHome: fxSymDir.fhHome,
        ancestors: () => [fxSymDir.callerPid, fxSymDir.daemonPid, 1],
        isRunning: () => true,
        procStart: () => "55555",
        freehandPersistent: fxSymDir.persistent,
      }).ok,
    ).toBe(false);

    // 6. config.json edge cases via readFreeHandMcpServerSpec
    const cfgHome = makeTempDir("fh-cfg-");
    writeConfig(cfgHome, {
      no_pin: {
        command: "oa-bus",
        args: ["mcp", "freehand"],
        persistent: true,
      },
      hardcoded_pin: {
        command: "oa-bus",
        args: ["mcp", "freehand"],
        persistent: true,
        env: { FREEHAND_SESSION: "/tmp/fh/sessions/fixed" },
      },
      not_persistent: {
        command: "oa-bus",
        args: ["mcp", "freehand"],
        persistent: false,
        env: { FREEHAND_SESSION: "${FREEHAND_SESSION}" },
      },
      http_entry: {
        command: "oa-bus",
        args: ["mcp", "freehand"],
        url: "https://artifacts.leourbina.com/mcp",
        persistent: true,
        env: { FREEHAND_SESSION: "${FREEHAND_SESSION}" },
      },
      third_party: {
        command: "npx",
        args: ["-y", "other-mcp"],
        persistent: true,
        env: { FREEHAND_SESSION: "${FREEHAND_SESSION}" },
      },
      other_bus_home: {
        command: "oa-bus",
        args: ["mcp", "freehand"],
        persistent: true,
        env: {
          FREEHAND_SESSION: "${FREEHAND_SESSION}",
          OA_BUS_HOME: "/tmp/other-bus",
        },
      },
      other_cli_home: {
        command: "oa-bus",
        args: ["--home", "/tmp/other-bus", "mcp", "freehand"],
        persistent: true,
        env: { FREEHAND_SESSION: "${FREEHAND_SESSION}" },
      },
    });
    expect(readFreeHandMcpServerSpec(cfgHome, "no_pin")).toEqual({
      ok: false,
      reason:
        "FreeHand persistent MCP server must pin FREEHAND_SESSION in env for session isolation",
    });
    expect(readFreeHandMcpServerSpec(cfgHome, "hardcoded_pin")).toEqual({
      ok: false,
      reason:
        "FreeHand persistent MCP server must pin FREEHAND_SESSION in env for session isolation",
    });
    expect(readFreeHandMcpServerSpec(cfgHome, "not_persistent").ok).toBe(false);
    expect(readFreeHandMcpServerSpec(cfgHome, "http_entry").ok).toBe(false);
    expect(readFreeHandMcpServerSpec(cfgHome, "third_party").ok).toBe(false);
    expect(readFreeHandMcpServerSpec(cfgHome, "constructor").ok).toBe(false);
    expect(
      readFreeHandMcpServerSpec(cfgHome, "other_bus_home", {
        busHome: "/tmp/my-bus",
      }),
    ).toEqual({
      ok: false,
      reason:
        "FreeHand persistent MCP server OA_BUS_HOME does not match this daemon",
    });
    expect(
      readFreeHandMcpServerSpec(cfgHome, "other_cli_home", {
        busHome: "/tmp/my-bus",
      }),
    ).toEqual({
      ok: false,
      reason:
        "FreeHand persistent MCP server OA_BUS_HOME does not match this daemon",
    });

    // 7. Symlinked config.json rejected
    const symCfgHome = makeTempDir("fh-sc-");
    symlinkSync(join(cfgHome, "config.json"), join(symCfgHome, "config.json"));
    expect(readFreeHandMcpServerSpec(symCfgHome, "oa_bus").ok).toBe(false);
  });
});

describe("runDaemon real attestation with detached freehand mcp _daemon", () => {
  it("keeps identity across hook -> detached oa_bus _daemon, enforces linkOnly on mcp-artifacts, sweeps on session exit, and hands off on resume", async () => {
    const fhHome = makeTempDir("fh-e2e-");
    const sessionDir = writeSession(fhHome, "fh-live", {
      id: "fh-live",
      cwd: "/tmp/work",
      pid: 41203,
      proc_start: "111",
      inbox: 1,
    });
    const uid = selfUid();
    const running = new Set([41203, 42000, 42001, 43000, 43001]);
    const procStarts = new Map<number, string>([[41203, "111"]]);

    const busDaemonPid = 42000;
    const busCallerPid = 42001;
    const hookCallerPid = 41210;
    const artDaemonPid = 43000;
    const artCallerPid = 43001;

    const busSpec: FreeHandPersistentSpec = {
      command: "/usr/bin/node",
      args: ["/opt/oa-bus/index.js", "mcp", "freehand"],
      cwd: null,
      env: { FREEHAND_SESSION: "${FREEHAND_SESSION}" },
      role: "bus",
    };
    const artSpec: FreeHandPersistentSpec = {
      command: "oa-bus",
      args: ["mcp-artifacts"],
      cwd: null,
      env: { FREEHAND_SESSION: "${FREEHAND_SESSION}" },
      role: "artifacts",
    };
    writeConfig(fhHome, {
      oa_bus: {
        command: busSpec.command,
        args: busSpec.args,
        persistent: true,
        env: busSpec.env,
      },
      "open-artifacts": {
        command: artSpec.command,
        args: artSpec.args,
        persistent: true,
        env: artSpec.env,
      },
    });

    const busSock = freehandMcpSocketCandidates(
      fhHome,
      "oa_bus",
      busSpec,
      [sessionDir],
      uid,
    )[0]?.path as string;
    const artSock = freehandMcpSocketCandidates(
      fhHome,
      "open-artifacts",
      artSpec,
      [sessionDir],
      uid,
    )[0]?.path as string;
    await bindUnixSocket(busSock, 0o600);
    await bindUnixSocket(artSock, 0o600);

    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    const h = await daemonHarness({
      attest: undefined, // exercise REAL daemon attestation wiring
      claude: { syncMs: 20 },
      freehand: {
        freehandHome: fhHome,
        isRunning: (p) => running.has(p),
        procStart: (p) => procStarts.get(p) ?? null,
        ancestors: (p) => {
          if (p === hookCallerPid) return [hookCallerPid, 41203, 1];
          if (p === busCallerPid) return [busCallerPid, busDaemonPid, 1];
          if (p === artCallerPid) return [artCallerPid, artDaemonPid, 1];
          return [p, 1];
        },
        persistent: {
          platform: "linux",
          currentUid: uid,
          procArgv: (p) => {
            if (p === busDaemonPid) {
              return [
                "/usr/bin/python3",
                "-m",
                "freehand",
                "mcp",
                "_daemon",
                "oa_bus",
              ];
            }
            if (p === artDaemonPid) {
              return [
                "/usr/bin/python3",
                "-m",
                "freehand",
                "mcp",
                "_daemon",
                "open-artifacts",
              ];
            }
            return null;
          },
          procUid: () => ({ ruid: uid, euid: uid }),
          procEnv: (p) =>
            p === busDaemonPid || p === artDaemonPid
              ? { FREEHAND_HOME: fhHome, FREEHAND_SESSION: sessionDir }
              : null,
          listeningUnixSockets: (p) =>
            p === busDaemonPid
              ? [busSock]
              : p === artDaemonPid
                ? [artSock]
                : [],
        },
      },
    });
    h.toDaemon({
      id: "w",
      type: "hello_ok",
      machine_id: "1".repeat(16),
      machine_label: "fh-box",
      server_version: "1",
      caps: [BUS_CAPS.ids, BUS_CAPS.link, BUS_CAPS.linkArg],
    });

    // 1. Hook registers via direct ancestry to rec.pid 41203
    const hookClient = await connectDaemon({
      path: h.socketPath,
      hello: baseHello({
        agent_ref: "fh-live",
        pid: hookCallerPid,
        attest: { session_id: "fh-live", proc_start: "111" },
      }),
    });
    const busName = hookClient.welcome.bus_name;
    hookClient.close();

    // 2. Subsequent oa_bus call through detached ppid=1 _daemon keeps exact same bus_name & pid 41203
    const mcpClient = await connectDaemon({
      path: h.socketPath,
      hello: baseHello({
        agent_ref: "fh-live",
        pid: busCallerPid,
        attest: { session_id: "fh-live", proc_start: "111" },
      }),
    });
    expect(mcpClient.welcome.bus_name).toBe(busName);
    const selfReply = await mcpClient.request({ type: "self" });
    expect(selfReply.type).toBe("agent");
    mcpClient.close();
    expect(h.daemon.agents.byRef("fh-live")).toMatchObject({
      pid: 41203,
      live: true,
    });

    // 3. Detached open-artifacts (oa-bus mcp-artifacts) _daemon binds link_proof, but is blocked from bus tools (linkOnly)
    const artClient = await connectDaemon({
      path: h.socketPath,
      hello: baseHello({
        agent_ref: "fh-live",
        pid: artCallerPid,
        caps: [ADAPTER_CAPS.link],
        attest: { session_id: "fh-live", proc_start: "111" },
      }),
    });
    const hash = createHash("sha256").update("proof-secret").digest("hex");
    const proofReply = await artClient.request({ type: "link_proof", hash });
    expect(proofReply).toMatchObject({ type: "link_proofed", bound: true });
    const listReply = await artClient.request({ type: "list" });
    expect(listReply).toMatchObject({
      type: "error",
      code: "unauthorized",
      message: "this connection may only take a link_proof",
    });
    artClient.close();

    // 4. Unrelated detached ppid=1 process is refused
    await expect(
      connectDaemon({
        path: h.socketPath,
        hello: baseHello({
          agent_ref: "fh-live",
          pid: 99999,
          attest: { session_id: "fh-live", proc_start: "111" },
        }),
      }),
    ).rejects.toThrow(HelloRefused);

    // 5. FreeHand session exits while _daemon lingers: sweep marks offline & lingering _daemon is refused
    running.delete(41203);
    await vi.advanceTimersByTimeAsync(20);
    expect(h.daemon.agents.byRef("fh-live")?.live).toBe(false);
    await expect(
      connectDaemon({
        path: h.socketPath,
        hello: baseHello({
          agent_ref: "fh-live",
          pid: busCallerPid,
          attest: { session_id: "fh-live", proc_start: "111" },
        }),
      }),
    ).rejects.toThrow(HelloRefused);

    // 6. Session resumes under new PID 44444 while same _daemon is still warm: re-attests cleanly
    running.add(44444);
    procStarts.set(44444, "222");
    writeSession(fhHome, "fh-live", {
      id: "fh-live",
      cwd: "/tmp/work",
      pid: 44444,
      proc_start: "222",
      inbox: 1,
    });
    const resumedClient = await connectDaemon({
      path: h.socketPath,
      hello: baseHello({
        agent_ref: "fh-live",
        pid: busCallerPid,
        attest: { session_id: "fh-live", proc_start: "222" },
      }),
    });
    resumedClient.close();
    expect(h.daemon.agents.byRef("fh-live")).toMatchObject({
      pid: 44444,
      live: true,
    });
  });

  it("tracks webHosted when a PID-less Web session first joins through a detached _daemon and sweeps when web.json disappears", async () => {
    const fx = await setupPersistentFixture({
      sessionId: "fh-web-detached",
      sessionData: { id: "fh-web-detached", cwd: "/tmp/work" },
    });
    const webPid = 5000;
    writeFileSync(
      join(fx.fhHome, "web.json"),
      JSON.stringify({
        url: "http://127.0.0.1:8787",
        token: "tok",
        pid: webPid,
      }),
    );
    const running = new Set([webPid, fx.daemonPid, fx.callerPid]);

    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    const h = await daemonHarness({
      attest: undefined,
      claude: { syncMs: 20 },
      freehand: {
        freehandHome: fx.fhHome,
        isRunning: (p) => running.has(p),
        ancestors: () => [fx.callerPid, fx.daemonPid, 1],
        lockHolder: () => null,
        lockHolders: () => [],
        persistent: fx.persistent,
      },
    });

    const c = await connectDaemon({
      path: h.socketPath,
      hello: baseHello({
        agent_ref: "fh-web-detached",
        pid: fx.callerPid,
        attest: { session_id: "fh-web-detached" },
      }),
    });
    c.close();
    expect(h.daemon.agents.byRef("fh-web-detached")).toMatchObject({
      pid: webPid,
      live: true,
    });

    // Removing web.json while webPid is still alive sweeps the session because webHosted was set.
    rmSync(join(fx.fhHome, "web.json"), { force: true });
    await vi.advanceTimersByTimeAsync(20);
    expect(h.daemon.agents.byRef("fh-web-detached")?.live).toBe(false);
  });
});
