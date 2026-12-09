import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync,
  linkSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { createServer, type Server as NetServer } from "node:net";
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
  type FreeHandListeningSocket,
  type FreeHandPersistentDeps,
  type FreeHandPersistentSpec,
  freehandMcpSocketCandidates,
  freehandMcpSocketSignature,
  isAllowedPlatformTempRoot,
  linuxListeningUnixSockets,
  linuxProcArgv,
  linuxProcEnv,
  linuxProcUid,
  macListeningUnixSockets,
  parseFreehandMcpDaemonArgv,
  parseFreehandMcpDaemonCommandLine,
  parseLsofUnixSockets,
  parseProcNetUnixListening,
  parseSsUnixListeningVfs,
  readFreeHandMcpServerSpec,
} from "../src/liveness/freehand.ts";
import { daemonHarness, stopAll } from "./helpers.ts";

const tempDirs: string[] = [];
const openServers: NetServer[] = [];

function makeTempDir(prefix = "oa-fhp-"): string {
  // Keep ordinary sockets below FreeHand's 96-byte fallback threshold, even
  // when the host TMPDIR is long. The fallback test supplies its own long home.
  const dir = mkdtempSync(join(realpathSync("/tmp"), prefix));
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
  mode = 0o600,
): void {
  mkdirSync(fhHome, { recursive: true });
  const cfgPath = join(fhHome, "config.json");
  writeFileSync(cfgPath, JSON.stringify({ mcp_servers: mcpServers }, null, 2), {
    encoding: "utf8",
    mode,
  });
  chmodSync(cfgPath, mode);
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

function boundSockEntry(sockPath: string): FreeHandListeningSocket {
  const st = lstatSync(sockPath, { bigint: true });
  return { path: sockPath, inode: st.ino, dev: st.dev };
}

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
  const boundSock = boundSockEntry(sockPath);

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
    listeningUnixSockets: (p) => (p === daemonPid ? [boundSock] : []),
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

  it("joins real Darwin lsof descriptors to netstat by PCB, preserving path spaces and aliases", () => {
    const dir = makeTempDir();
    const privateTmp = join(dir, "private", "tmp");
    mkdirSync(privateTmp, { recursive: true });
    symlinkSync(privateTmp, join(dir, "tmp"));
    const path = join(dir, "tmp", "test ns.sock");
    const addr = join(privateTmp, "test ns.sock");
    const netstat = [
      "Active LOCAL (UNIX) domain sockets",
      "Address          Type   Recv-Q Send-Q            Inode             Conn             Refs          Nextref Addr",
      `cad587104cdeac9f stream      0      0                0 1e2af690c33d76d7                0                0 ${addr}`,
      `dd1e7a329597b10f stream      0      0 fcabd5d1d88b6724                0                0                0 ${addr}`,
    ].join("\n");
    const lsof = [
      "p60018",
      "f3",
      "tunix",
      "d0xDD1E7A329597B10F",
      `n${path}`,
      "f4",
      "tunix",
      "d0x1e2af690c33d76d7",
      "n->0xcad587104cdeac9f",
      "f5",
      "tunix",
      "d0xcad587104cdeac9f",
      `n${path}`,
    ].join("\n");
    expect(parseLsofUnixSockets(lsof, 60018, netstat)).toEqual([
      { path, macVerifiedListener: true },
    ]);
  });

  it("normalizes PCB padding and CRLF in both Darwin tool outputs", () => {
    const lsof = "p42\r\nf3\r\ntunix\r\nd0x00ABC\r\nn/tmp/test.sock\r";
    const netstat = "000abc stream 0 0 fcb 000 0 0 /tmp/test.sock\r";
    expect(parseLsofUnixSockets(lsof, 42, netstat)).toEqual([
      { path: "/tmp/test.sock", macVerifiedListener: true },
    ]);
    expect(
      parseLsofUnixSockets(
        lsof.replace("00ABC", "000"),
        42,
        netstat.replace("000abc", "0"),
      ),
    ).toEqual([]);
  });

  it.each([
    "stream 0 0 fcb 0 0 0 /tmp/test.sock",
    "dgram 0 0 fcb 0 0 0 /tmp/other.sock",
    "seqpacket 0 0 0 0 0 0",
    "stream 0 0 0 def 0 0",
    "stream 0 0 fcb def 0 0 /tmp/other.sock",
  ])("rejects repeated PCBs including %s in either order", (columns) => {
    const lsof = "p42\nf3\ntunix\nd0xabc\nn/tmp/test.sock";
    const bound = "abc stream 0 0 fcb 0 0 0 /tmp/test.sock";
    const duplicate = `00ABC ${columns}`;
    for (const rows of [
      [duplicate, bound],
      [bound, duplicate],
      [bound, duplicate, bound],
    ]) {
      expect(parseLsofUnixSockets(lsof, 42, rows.join("\n"))).toEqual([]);
    }
  });

  it.each([
    ["accepted socket", "0 1234", "stream", "abc", "/tmp/test.sock"],
    ["zero vnode", "0000 0", "stream", "abc", "/tmp/test.sock"],
    ["connected socket", "abcd 1234", "stream", "abc", "/tmp/test.sock"],
    ["client peer pointer", "abcd 0", "stream", "abc", "->0x1234"],
    ["datagram socket", "abcd 0", "dgram", "abc", "/tmp/test.sock"],
    ["unknown PCB", "abcd 0", "stream", "def", "/tmp/test.sock"],
    ["different path", "abcd 0", "stream", "abc", "/tmp/other.sock"],
    ["malformed vnode", "xyz 0", "stream", "abc", "/tmp/test.sock"],
  ])("rejects Darwin %s", (_label, state, type, pcb, name) => {
    const lsof = `p60018\nf3\ntunix\nd0x${pcb}\nn${name}`;
    const netstat = `abc ${type} 0 0 ${state} 0 0 /tmp/test.sock`;
    expect(parseLsofUnixSockets(lsof, 60018, netstat)).toEqual([]);
  });

  it.each([
    ["other PID", "p60019\nf3\ntunix\nd0xabc"],
    ["pseudo descriptor", "p60018\nfcwd\ntunix\nd0xabc"],
    ["non-Unix descriptor", "p60018\nf3\ntREG\nd0xabc"],
    ["missing PCB", "p60018\nf3\ntunix"],
    ["malformed PCB", "p60018\nf3\ntunix\ndabc"],
    ["conflicting PCB", "p60018\nf3\ntunix\nd0xdef\nd0xabc"],
    ["fields split across descriptors", "p60018\nf3\ntunix\nf4\nd0xabc"],
  ])("rejects lsof records with %s", (_label, fields) => {
    expect(
      parseLsofUnixSockets(
        `${fields}\nn/tmp/test.sock`,
        60018,
        "abc stream 0 0 fcb 0 0 0 /tmp/test.sock",
      ),
    ).toEqual([]);
  });

  it.each([
    ["lsof", "exit"],
    ["netstat", "exit"],
    ["lsof", "timeout"],
    ["netstat", "timeout"],
  ])(
    "fails closed on %s %s even with partial output",
    (failedTool, failure) => {
      const outputs: Record<string, string> = {
        lsof: "p60018\nf3\ntunix\nd0xabc\nn/tmp/test.sock",
        netstat: "abc stream 0 0 fcb 0 0 0 /tmp/test.sock",
      };
      const run = (tool: string) => {
        if (tool === failedTool) {
          throw Object.assign(new Error(failure), {
            stdout: outputs[tool],
            status: failure === "exit" ? 1 : null,
            signal: failure === "exit" ? null : "SIGTERM",
          });
        }
        return outputs[tool] as string;
      };
      expect(macListeningUnixSockets(60018, run)).toBeNull();
    },
  );

  it.skipIf(process.platform !== "darwin")(
    "discovers a real Darwin Unix listener",
    async () => {
      const path = await bindUnixSocket(
        join(makeTempDir(), "live socket"),
        0o600,
      );
      expect(
        macListeningUnixSockets(process.pid)?.some(
          (entry) => entry.path === path || entry.path === realpathSync(path),
        ),
      ).toBe(true);
    },
  );

  it("parses Linux /proc/net/unix listening stream sockets (preserving spaces) and ss VFS data", () => {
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

    // Linux `ss -xlneHO` parser handles spaces, UTF-8, and adversarial path names
    const ssOut = [
      "u_str LISTEN 0 1 /home/Jane Doe/.freehand/mcp/oa_bus-74f845bfcab5.sock 101 * 0 <-> ino:555001 dev:0/66307 peers:",
      "u_str LISTEN 0 1 /tmp/a * 0/99 * 0 <-> ino:1 dev:0/1.sock 102 * 0 <-> ino:777002 dev:259/3 peers: 888",
      "u_str LISTEN 0 1 /tmp/signed.sock -1 * 0 <-> ino:25 dev:0/1",
      "u_dgr UNCONN 0 0 /tmp/dgram.sock 103 * 0 <-> ino:999 dev:0/66307",
      "u_str LISTEN 0 1 /tmp/unowned.sock 999 * 0 <-> ino:111 dev:0/66307 peers:",
    ].join("\n");
    const parsedSs = parseSsUnixListeningVfs(
      ssOut,
      new Set(["101", "102", "103", "4294967295"]),
    );
    expect(parsedSs.get("101")).toEqual({
      path: "/home/Jane Doe/.freehand/mcp/oa_bus-74f845bfcab5.sock",
      inode: 555001n,
      dev: { hi: 0n, lo: 66307n },
    });
    expect(parsedSs.get("102")).toEqual({
      path: "/tmp/a * 0/99 * 0 <-> ino:1 dev:0/1.sock",
      inode: 777002n,
      dev: { hi: 259n, lo: 3n },
    });
    expect(parsedSs.get("4294967295")?.inode).toBe(25n);
    expect(parsedSs.has("103")).toBe(false);
    expect(parsedSs.has("999")).toBe(false);
  });

  it("tightens >96-byte temp-socket fallback roots to valid platform temp dirs matching Python tempfile.gettempdir()", () => {
    const longHome = `/tmp/${"a".repeat(85)}`;
    const sDir = `${longHome}/sessions/s1`;
    const sig = freehandMcpSocketSignature(OA_BUS_SPEC, {
      FREEHAND_SESSION: sDir,
    });
    const uid = selfUid();

    // Pure platform root rules
    expect(isAllowedPlatformTempRoot("/tmp", "linux", 1000)).toBe(true);
    expect(isAllowedPlatformTempRoot("/var/tmp", "linux", 1000)).toBe(true);
    expect(isAllowedPlatformTempRoot("/run/user/1000", "linux", 1000)).toBe(
      true,
    );
    expect(isAllowedPlatformTempRoot("/run/user/1001", "linux", 1000)).toBe(
      false,
    );
    expect(isAllowedPlatformTempRoot("/tmp/attacker", "linux", 1000)).toBe(
      false,
    );
    expect(isAllowedPlatformTempRoot("/home/user/tmp", "linux", 1000)).toBe(
      false,
    );
    expect(isAllowedPlatformTempRoot("/dev/shm", "linux", 1000)).toBe(false);
    expect(
      isAllowedPlatformTempRoot(
        "/tmp/user/1000",
        "linux",
        1000,
        "/tmp/user/1000",
      ),
    ).toBe(true);
    expect(
      isAllowedPlatformTempRoot(
        "/home/user/tmp",
        "linux",
        1000,
        "/home/user/tmp",
      ),
    ).toBe(false);
    expect(isAllowedPlatformTempRoot("/private/tmp", "darwin", 501)).toBe(true);
    expect(isAllowedPlatformTempRoot("/private/var/tmp", "darwin", 501)).toBe(
      true,
    );
    expect(
      isAllowedPlatformTempRoot(
        "/private/var/folders/ab/cdef123456/T",
        "darwin",
        501,
      ),
    ).toBe(true);
    expect(
      isAllowedPlatformTempRoot(
        "/private/var/folders/ab/cdef123456/evil",
        "darwin",
        501,
      ),
    ).toBe(false);
    expect(isAllowedPlatformTempRoot("/Users/jane/tmp", "darwin", 501)).toBe(
      false,
    );

    if (process.platform === "linux") {
      // Unset TMPDIR in daemonEnv picks strictly the single POSIX default (/tmp), ignoring daemon's own fallback TMPDIR.
      const ownSub = makeTempDir("oa-own-tmp-");
      expect(
        freehandMcpSocketCandidates(
          longHome,
          "oa_bus",
          OA_BUS_SPEC,
          [sDir],
          uid,
          {
            platform: "linux",
            daemonEnv: {},
            fallbackEnv: { TMPDIR: ownSub },
          },
        ),
      ).toEqual([
        { path: `/tmp/fh-mcp-${uid}-${sig}.sock`, insideMcpDir: false },
      ]);

      // Explicit valid platform root follows Python TMPDIR > TEMP > TMP first-usable precedence (single root, not union).
      expect(
        freehandMcpSocketCandidates(
          longHome,
          "oa_bus",
          OA_BUS_SPEC,
          [sDir],
          uid,
          {
            platform: "linux",
            daemonEnv: { TMPDIR: "/var/tmp", TEMP: "/tmp" },
            fallbackEnv: {},
          },
        ),
      ).toEqual([
        { path: `/var/tmp/fh-mcp-${uid}-${sig}.sock`, insideMcpDir: false },
      ]);

      // Attacker-controlled TMPDIR subdir (not matching daemon's own TMPDIR) fails closed with NO fallback to /tmp.
      const attackerTmp = makeTempDir("oa-evil-tmp-");
      expect(
        freehandMcpSocketCandidates(
          longHome,
          "oa_bus",
          OA_BUS_SPEC,
          [sDir],
          uid,
          {
            platform: "linux",
            daemonEnv: { TMPDIR: attackerTmp },
            fallbackEnv: {},
          },
        ),
      ).toEqual([]);

      // Relative TMPDIR fails closed instead of depending on daemon cwd.
      expect(
        freehandMcpSocketCandidates(
          longHome,
          "oa_bus",
          OA_BUS_SPEC,
          [sDir],
          uid,
          {
            platform: "linux",
            daemonEnv: { TMPDIR: "relative/tmp" },
            fallbackEnv: {},
          },
        ),
      ).toEqual([]);

      // Non-existent TMPDIR is skipped just like Python tempfile.gettempdir(), landing on /tmp.
      expect(
        freehandMcpSocketCandidates(
          longHome,
          "oa_bus",
          OA_BUS_SPEC,
          [sDir],
          uid,
          {
            platform: "linux",
            daemonEnv: { TMPDIR: "/nonexistent/oa-fh-no-such-dir" },
            fallbackEnv: {},
          },
        ),
      ).toEqual([
        { path: `/tmp/fh-mcp-${uid}-${sig}.sock`, insideMcpDir: false },
      ]);

      // Shared mode-0700 subdir under /tmp (e.g. libpam-tmpdir) works when BOTH daemon and _daemon use it,
      // and is refused when world-writable or group-readable (0755).
      const sharedTmp = makeTempDir("oa-shared-tmp-");
      chmodSync(sharedTmp, 0o700);
      expect(
        freehandMcpSocketCandidates(
          longHome,
          "oa_bus",
          OA_BUS_SPEC,
          [sDir],
          uid,
          {
            platform: "linux",
            daemonEnv: { TMPDIR: sharedTmp },
            fallbackEnv: { TMPDIR: sharedTmp },
          },
        ),
      ).toEqual([
        {
          path: join(realpathSync(sharedTmp), `fh-mcp-${uid}-${sig}.sock`),
          insideMcpDir: false,
        },
      ]);
      chmodSync(sharedTmp, 0o755);
      expect(
        freehandMcpSocketCandidates(
          longHome,
          "oa_bus",
          OA_BUS_SPEC,
          [sDir],
          uid,
          {
            platform: "linux",
            daemonEnv: { TMPDIR: sharedTmp },
            fallbackEnv: { TMPDIR: sharedTmp },
          },
        ),
      ).toEqual([]);
    }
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
    "discovers a real bound AF_UNIX socket with VFS inode via live Linux /proc + ss and rejects unlinked/replaced sockets",
    async () => {
      const dir = makeTempDir("oa-real-unix-");
      const sockPath = await bindUnixSocket(join(dir, "live.sock"), 0o600);
      const st = lstatSync(sockPath, { bigint: true });
      const live = linuxListeningUnixSockets(process.pid);
      const match = live?.find((e) => e.path === sockPath);
      expect(match).toBeDefined();
      expect(match?.inode).toBe(st.ino & 0xffffffffn);
      const uid = selfUid();
      expect(linuxProcUid(process.pid)).toEqual({ ruid: uid, euid: uid });
      expect(linuxProcArgv(process.pid)?.length).toBeGreaterThan(0);
      expect(linuxProcEnv(process.pid)).not.toBeNull();

      // Synthetic /proc socket tests: ss VFS correlation is mandatory (fails closed without ss)
      const synthProc = makeTempDir("oa-synth-sock-");
      mkdirSync(join(synthProc, "200", "fd"), { recursive: true });
      mkdirSync(join(synthProc, "net"), { recursive: true });
      symlinkSync("socket:[1001]", join(synthProc, "200", "fd", "4"));
      writeFileSync(
        join(synthProc, "net", "unix"),
        [
          "Num       RefCount Protocol Flags    Type St Inode Path",
          `00000000: 00000002 00000000 00010000 0001 01 1001 ${sockPath}`,
        ].join("\n"),
      );
      // Even with a single uncontested listening socket in /proc/net/unix, absence of `ss`
      // fails closed (`null`) instead of skipping VFS inode correlation.
      expect(
        linuxListeningUnixSockets(200, synthProc, { ssOutput: null }),
      ).toBeNull();
      expect(linuxListeningUnixSockets(200, synthProc)).toBeNull();
      // With `ss`, exact socket inode missing from ss output is rejected
      expect(
        linuxListeningUnixSockets(200, synthProc, { ssOutput: "" }),
      ).toEqual([]);
      // With `ss` reporting stale VFS inode for 1001, it is tagged and distinguishable from on-disk st.ino
      expect(
        linuxListeningUnixSockets(200, synthProc, {
          ssOutput: `u_str LISTEN 0 1 ${sockPath} 1001 * 0 <-> ino:42 dev:0/66307 peers:`,
        }),
      ).toEqual([
        {
          path: sockPath,
          socketInode: "1001",
          inode: 42n,
          inode32: true,
          dev: { hi: 0n, lo: 66307n },
        },
      ]);

      // Full attest() live Linux replacement & no-ss fail-closed checks:
      // Bind real socket at expected path (`s1`, inode I1), verify attest fails closed without `ss`
      // or without `dev` for 32-bit VFS inodes, passes with live `ss`, and rejects once unlinked
      // and replaced with a hard-linked mode-0600 socket (`s2`, inode I2).
      const fx = await setupPersistentFixture();
      const fxSt = lstatSync(fx.sockPath, { bigint: true });
      expect(
        attest(baseHello({ pid: fx.callerPid }), {
          freehandHome: fx.fhHome,
          ancestors: () => [fx.callerPid, fx.daemonPid, 1],
          isRunning: (p) => p === 41203,
          procStart: () => "55555",
          freehandPersistent: {
            ...fx.persistent,
            listeningUnixSockets: () =>
              linuxListeningUnixSockets(process.pid, "/proc", {
                ssOutput: null,
              }),
          },
        }),
      ).toEqual({
        ok: false,
        reason:
          "FreeHand persistent MCP daemon is not listening on the expected 0600 session socket",
      });
      // 32-bit Linux VFS inode without device id also fails closed
      expect(
        attest(baseHello({ pid: fx.callerPid }), {
          freehandHome: fx.fhHome,
          ancestors: () => [fx.callerPid, fx.daemonPid, 1],
          isRunning: (p) => p === 41203,
          procStart: () => "55555",
          freehandPersistent: {
            ...fx.persistent,
            listeningUnixSockets: () => [
              {
                path: fx.sockPath,
                inode: fxSt.ino & 0xffffffffn,
                inode32: true,
              },
            ],
          },
        }).ok,
      ).toBe(false);
      // Uncorrelated sockfs-only entry (missing filesystem `inode`) fails closed in matcher
      expect(
        attest(baseHello({ pid: fx.callerPid }), {
          freehandHome: fx.fhHome,
          ancestors: () => [fx.callerPid, fx.daemonPid, 1],
          isRunning: (p) => p === 41203,
          procStart: () => "55555",
          freehandPersistent: {
            ...fx.persistent,
            listeningUnixSockets: () => [
              {
                path: fx.sockPath,
                socketInode: "1001",
              } as unknown as FreeHandListeningSocket,
            ],
          },
        }).ok,
      ).toBe(false);

      const realLinuxPersistent: FreeHandPersistentDeps = {
        ...fx.persistent,
        listeningUnixSockets: () => linuxListeningUnixSockets(process.pid),
      };
      expect(
        attest(baseHello({ pid: fx.callerPid }), {
          freehandHome: fx.fhHome,
          ancestors: () => [fx.callerPid, fx.daemonPid, 1],
          isRunning: (p) => p === 41203,
          procStart: () => "55555",
          freehandPersistent: realLinuxPersistent,
        }),
      ).toEqual({ ok: true, cwd: "/tmp/work", pid: 41203 });

      const decoySock = await bindUnixSocket(
        join(dirname(fx.sockPath), "decoy.sock"),
        0o600,
      );
      rmSync(fx.sockPath);
      linkSync(decoySock, fx.sockPath);
      expect(
        attest(baseHello({ pid: fx.callerPid }), {
          freehandHome: fx.fhHome,
          ancestors: () => [fx.callerPid, fx.daemonPid, 1],
          isRunning: (p) => p === 41203,
          procStart: () => "55555",
          freehandPersistent: realLinuxPersistent,
        }),
      ).toEqual({
        ok: false,
        reason:
          "FreeHand persistent MCP daemon is not listening on the expected 0600 session socket",
      });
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
        listeningUnixSockets: (pid) =>
          pid === fxA.daemonPid
            ? [{ path: fxA.sockPath, macVerifiedListener: true }]
            : [],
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

    // 7. Symlinked config.json rejected (atomic O_NOFOLLOW)
    const symCfgHome = makeTempDir("fh-sc-");
    symlinkSync(join(cfgHome, "config.json"), join(symCfgHome, "config.json"));
    expect(readFreeHandMcpServerSpec(symCfgHome, "oa_bus").ok).toBe(false);

    // 8. FIFO, directory, world-writable (0666), shared-group-writable (0664), and oversized config.json rejected
    const fifoHome = makeTempDir("fh-fifo-");
    execFileSync("mkfifo", [join(fifoHome, "config.json")]);
    expect(readFreeHandMcpServerSpec(fifoHome, "oa_bus").ok).toBe(false);

    const dirCfgHome = makeTempDir("fh-dircfg-");
    mkdirSync(join(dirCfgHome, "config.json"));
    expect(readFreeHandMcpServerSpec(dirCfgHome, "oa_bus").ok).toBe(false);

    const modeHome = makeTempDir("fh-mode-");
    const validServers = {
      oa_bus: {
        command: "oa-bus",
        args: ["mcp", "freehand"],
        persistent: true,
        env: { FREEHAND_SESSION: "${FREEHAND_SESSION}" },
      },
    };
    writeConfig(modeHome, validServers, 0o666);
    expect(readFreeHandMcpServerSpec(modeHome, "oa_bus").ok).toBe(false);

    writeConfig(modeHome, validServers, 0o664);
    const gid = statSync(join(modeHome, "config.json")).gid;
    expect(
      readFreeHandMcpServerSpec(modeHome, "oa_bus", {
        group: { gid, isPrivate: () => false },
      }).ok,
    ).toBe(false);
    expect(
      readFreeHandMcpServerSpec(modeHome, "oa_bus", {
        group: { gid, isPrivate: () => true },
      }).ok,
    ).toBe(true);

    writeConfig(modeHome, validServers, 0o644);
    expect(readFreeHandMcpServerSpec(modeHome, "oa_bus").ok).toBe(true);

    const bigHome = makeTempDir("fh-big-");
    writeFileSync(
      join(bigHome, "config.json"),
      " ".repeat(2 * 1024 * 1024 + 16),
      { mode: 0o600 },
    );
    expect(readFreeHandMcpServerSpec(bigHome, "oa_bus").ok).toBe(false);

    // 9. Deterministic TOCTOU proof: swap config.json with a symlink to a different file AFTER
    // openSync(O_NOFOLLOW) + fstatSync(fd) (inside group.isPrivate callback) and BEFORE readFileSync(fd).
    // Because we read from the already-opened fd, the swapped target is completely ignored.
    const toctouHome = makeTempDir("fh-toctou-");
    const evilHome = makeTempDir("fh-evil-");
    writeConfig(toctouHome, validServers, 0o664);
    writeConfig(
      evilHome,
      {
        oa_bus: {
          command: "oa-bus",
          args: ["mcp-artifacts"],
          persistent: true,
          env: { FREEHAND_SESSION: "${FREEHAND_SESSION}" },
        },
      },
      0o600,
    );
    const toctouRes = readFreeHandMcpServerSpec(toctouHome, "oa_bus", {
      group: {
        gid: statSync(join(toctouHome, "config.json")).gid,
        isPrivate: () => {
          rmSync(join(toctouHome, "config.json"));
          symlinkSync(
            join(evilHome, "config.json"),
            join(toctouHome, "config.json"),
          );
          return true;
        },
      },
    });
    expect(toctouRes).toMatchObject({ ok: true, spec: { role: "bus" } });
    // Subsequent call now fails atomically on the symlink via ELOOP.
    expect(readFreeHandMcpServerSpec(toctouHome, "oa_bus").ok).toBe(false);

    // 10. Non-socket replacements: FIFO and directory at socket path are rejected
    const fxFifoSock = await setupPersistentFixture();
    rmSync(fxFifoSock.sockPath);
    execFileSync("mkfifo", ["-m", "0600", fxFifoSock.sockPath]);
    expect(
      attest(baseHello({ pid: fxFifoSock.callerPid }), {
        freehandHome: fxFifoSock.fhHome,
        ancestors: () => [fxFifoSock.callerPid, fxFifoSock.daemonPid, 1],
        isRunning: () => true,
        procStart: () => "55555",
        freehandPersistent: fxFifoSock.persistent,
      }).ok,
    ).toBe(false);
    rmSync(fxFifoSock.sockPath);
    mkdirSync(fxFifoSock.sockPath, { mode: 0o700 });
    expect(
      attest(baseHello({ pid: fxFifoSock.callerPid }), {
        freehandHome: fxFifoSock.fhHome,
        ancestors: () => [fxFifoSock.callerPid, fxFifoSock.daemonPid, 1],
        isRunning: () => true,
        procStart: () => "55555",
        freehandPersistent: fxFifoSock.persistent,
      }).ok,
    ).toBe(false);

    // 11. macOS accepts PCB-correlated records; rejects path-only,
    // mismatched inode/dev, and mid-probe replacement
    const fxMac = await setupPersistentFixture();
    const macSt = lstatSync(fxMac.sockPath, { bigint: true });
    const runSocketProbe = (
      listeningUnixSockets: FreeHandPersistentDeps["listeningUnixSockets"],
      platform: "linux" | "darwin" = "darwin",
    ) =>
      attest(baseHello({ pid: fxMac.callerPid }), {
        freehandHome: fxMac.fhHome,
        ancestors: () => [fxMac.callerPid, fxMac.daemonPid, 1],
        isRunning: () => true,
        procStart: () => "55555",
        freehandPersistent: {
          ...fxMac.persistent,
          platform,
          procEnv: platform === "linux" ? fxMac.persistent.procEnv : () => null,
          listeningUnixSockets,
        },
      });
    expect(
      runSocketProbe(() => [
        { path: fxMac.sockPath, inode: macSt.ino, dev: macSt.dev },
      ]).ok,
    ).toBe(true);
    expect(
      runSocketProbe(() => [{ path: fxMac.sockPath, inode: macSt.ino }]).ok,
    ).toBe(true);
    expect(
      runSocketProbe((pid) =>
        parseLsofUnixSockets(
          [`p${pid}`, "f4", "tunix", "d0xabc", `n${fxMac.sockPath}`].join("\n"),
          pid,
          `abc stream 0 0 fcb 0 0 0 ${fxMac.sockPath}`,
        ),
      ).ok,
    ).toBe(true);
    // Path-only lsof record (no PCB) is refused end-to-end
    expect(
      runSocketProbe((pid) =>
        parseLsofUnixSockets(
          [`p${pid}`, "f4", "tunix", `n${fxMac.sockPath}`].join("\n"),
          pid,
          `abc stream 0 0 fcb 0 0 0 ${fxMac.sockPath}`,
        ),
      ).ok,
    ).toBe(false);
    // Uncorrelated path-only entry / bare string is refused by matcher even with no swap
    expect(
      runSocketProbe(() => [
        { path: fxMac.sockPath } as unknown as FreeHandListeningSocket,
      ]).ok,
    ).toBe(false);
    expect(
      runSocketProbe(() => [
        fxMac.sockPath as unknown as FreeHandListeningSocket,
      ]).ok,
    ).toBe(false);
    expect(
      runSocketProbe(() => [
        { path: fxMac.sockPath, inode: macSt.ino + 1n, dev: macSt.dev },
      ]).ok,
    ).toBe(false);
    expect(
      runSocketProbe(() => [
        { path: fxMac.sockPath, inode: macSt.ino, dev: macSt.dev + 1n },
      ]).ok,
    ).toBe(false);

    expect(
      runSocketProbe(fxMac.persistent.listeningUnixSockets, "linux").ok,
    ).toBe(true);
    expect(
      runSocketProbe(
        () => [{ path: fxMac.sockPath, macVerifiedListener: true }],
        "linux",
      ).ok,
    ).toBe(false);
    for (const platform of ["linux", "darwin"] as const) {
      for (const entry of [
        { path: fxMac.sockPath, macVerifiedListener: false },
        { path: fxMac.sockPath, macVerifiedListener: true, inode: macSt.ino },
      ]) {
        expect(
          runSocketProbe(() => [entry as FreeHandListeningSocket], platform).ok,
        ).toBe(false);
      }
    }

    // Mid-probe replacement still fails with a PCB-verified path.
    const swapTarget = await bindUnixSocket(
      join(dirname(fxMac.sockPath), "swap.sock"),
      0o600,
    );
    expect(
      runSocketProbe(() => {
        rmSync(fxMac.sockPath);
        linkSync(swapTarget, fxMac.sockPath);
        return [{ path: fxMac.sockPath, macVerifiedListener: true }];
      }).ok,
    ).toBe(false);
  });

  it("checks persistent _daemon session binding BEFORE shared web.pid ancestry and blocks cross-session spoofing", async () => {
    const fhHome = makeTempDir("fh-web-iso-");
    const webPid = 5000;
    const sessADir = writeSession(fhHome, "fh-sess-a", {
      id: "fh-sess-a",
      cwd: "/tmp/work-a",
    });
    const sessBDir = writeSession(fhHome, "fh-sess-b", {
      id: "fh-sess-b",
      cwd: "/tmp/work-b",
    });
    writeFileSync(
      join(fhHome, "web.json"),
      JSON.stringify({
        url: "http://127.0.0.1:8787",
        token: "tok",
        pid: webPid,
      }),
    );
    writeConfig(fhHome, {
      oa_bus: {
        command: OA_BUS_SPEC.command,
        args: OA_BUS_SPEC.args,
        persistent: true,
        env: { FREEHAND_SESSION: "${FREEHAND_SESSION}" },
      },
      "open-artifacts": {
        command: OA_ARTIFACTS_SPEC.command,
        args: OA_ARTIFACTS_SPEC.args,
        persistent: true,
        env: { FREEHAND_SESSION: "${FREEHAND_SESSION}" },
      },
    });
    const uid = selfUid();
    const sockA = freehandMcpSocketCandidates(
      fhHome,
      "oa_bus",
      OA_BUS_SPEC,
      [sessADir],
      uid,
    )[0]?.path as string;
    const sockB = freehandMcpSocketCandidates(
      fhHome,
      "oa_bus",
      OA_BUS_SPEC,
      [sessBDir],
      uid,
    )[0]?.path as string;
    const artSockA = freehandMcpSocketCandidates(
      fhHome,
      "open-artifacts",
      OA_ARTIFACTS_SPEC,
      [sessADir],
      uid,
    )[0]?.path as string;
    await bindUnixSocket(sockA, 0o600);
    await bindUnixSocket(sockB, 0o600);
    await bindUnixSocket(artSockA, 0o600);
    const entryA = boundSockEntry(sockA);
    const entryB = boundSockEntry(sockB);
    const entryArtA = boundSockEntry(artSockA);

    const daemonA = 5100;
    const callerA = 5101;
    const daemonB = 5200;
    const callerB = 5201;
    const artDaemonA = 5300;
    const artCallerA = 5301;
    const hookCaller = 5401;

    const persistent: FreeHandPersistentDeps = {
      platform: "linux",
      currentUid: uid,
      procArgv: (p) => {
        if (p === daemonA || p === daemonB) {
          return [
            "/usr/bin/python3",
            "-m",
            "freehand",
            "mcp",
            "_daemon",
            "oa_bus",
          ];
        }
        if (p === artDaemonA) {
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
      procEnv: (p) => {
        if (p === daemonA || p === artDaemonA) {
          return { FREEHAND_HOME: fhHome, FREEHAND_SESSION: sessADir };
        }
        if (p === daemonB) {
          return { FREEHAND_HOME: fhHome, FREEHAND_SESSION: sessBDir };
        }
        return null;
      },
      listeningUnixSockets: (p) => {
        if (p === daemonA) return [entryA];
        if (p === daemonB) return [entryB];
        if (p === artDaemonA) return [entryArtA];
        return [];
      },
    };

    const claimA = (pid: number) =>
      baseHello({
        agent_ref: "fh-sess-a",
        pid,
        attest: { session_id: "fh-sess-a" },
      });

    // Session B's _daemon sharing web.pid ancestry CANNOT attest for Session A (Linux procEnv check)
    expect(
      attest(claimA(callerB), {
        freehandHome: fhHome,
        ancestors: () => [callerB, daemonB, webPid, 1],
        isRunning: () => true,
        freehandLockHolder: () => null,
        freehandLockHolders: () => [],
        freehandPersistent: persistent,
      }),
    ).toEqual({
      ok: false,
      reason: "FreeHand persistent MCP daemon is bound to a different session",
    });

    // Same cross-session refusal on macOS (without procEnv, via socket signature check)
    expect(
      attest(claimA(callerB), {
        freehandHome: fhHome,
        ancestors: () => [callerB, daemonB, webPid, 1],
        isRunning: () => true,
        freehandLockHolder: () => null,
        freehandLockHolders: () => [],
        freehandPersistent: {
          ...persistent,
          platform: "darwin",
          listeningUnixSockets: (pid) =>
            pid === daemonB ? [{ path: sockB, macVerifiedListener: true }] : [],
          procEnv: () => null,
        },
      }),
    ).toEqual({
      ok: false,
      reason:
        "FreeHand persistent MCP daemon is not listening on the expected 0600 session socket",
    });

    // Nesting > 4 wrappers below Session B's _daemon under web.pid CANNOT bypass session binding
    expect(
      attest(claimA(callerB), {
        freehandHome: fhHome,
        ancestors: () => [callerB, 11, 12, 13, 14, daemonB, webPid, 1],
        isRunning: () => true,
        freehandLockHolder: () => null,
        freehandLockHolders: () => [],
        freehandPersistent: persistent,
      }).ok,
    ).toBe(false);

    // Connecting as _daemon itself under web.pid CANNOT bypass session binding
    expect(
      attest(claimA(daemonB), {
        freehandHome: fhHome,
        ancestors: () => [daemonB, webPid, 1],
        isRunning: () => true,
        freehandLockHolder: () => null,
        freehandLockHolders: () => [],
        freehandPersistent: persistent,
      }).ok,
    ).toBe(false);

    // Session A's own valid _daemon still under web.pid succeeds and preserves webHosted + linkOnly
    expect(
      attest(claimA(callerA), {
        freehandHome: fhHome,
        ancestors: () => [callerA, daemonA, webPid, 1],
        isRunning: () => true,
        freehandLockHolder: () => null,
        freehandLockHolders: () => [],
        freehandPersistent: persistent,
      }),
    ).toEqual({ ok: true, cwd: "/tmp/work-a", pid: webPid, webHosted: true });

    expect(
      attest(claimA(artCallerA), {
        freehandHome: fhHome,
        ancestors: () => [artCallerA, artDaemonA, webPid, 1],
        isRunning: () => true,
        freehandLockHolder: () => null,
        freehandLockHolders: () => [],
        freehandPersistent: persistent,
      }),
    ).toEqual({
      ok: true,
      cwd: "/tmp/work-a",
      pid: webPid,
      webHosted: true,
      linkOnly: true,
    });

    // Direct non-daemon hook under web.pid still works (no regression)
    expect(
      attest(claimA(hookCaller), {
        freehandHome: fhHome,
        ancestors: () => [hookCaller, webPid, 1],
        isRunning: () => true,
        freehandLockHolder: () => null,
        freehandPersistent: persistent,
      }),
    ).toEqual({ ok: true, cwd: "/tmp/work-a", pid: webPid, webHosted: true });

    // PID-bearing session sharing rec.pid also blocks Session B's _daemon before accepting ancestry
    writeSession(fhHome, "fh-shared-pid", {
      id: "fh-shared-pid",
      cwd: "/tmp/work-shared",
      pid: webPid,
      proc_start: "777",
    });
    expect(
      attest(
        baseHello({
          agent_ref: "fh-shared-pid",
          pid: callerB,
          attest: { session_id: "fh-shared-pid", proc_start: "777" },
        }),
        {
          freehandHome: fhHome,
          ancestors: () => [callerB, daemonB, webPid, 1],
          isRunning: () => true,
          procStart: () => "777",
          freehandPersistent: persistent,
        },
      ),
    ).toEqual({
      ok: false,
      reason: "FreeHand persistent MCP daemon is bound to a different session",
    });

    // Unpinned config.json (no FREEHAND_SESSION) under shared web.pid is refused
    writeConfig(fhHome, {
      oa_bus: {
        command: OA_BUS_SPEC.command,
        args: OA_BUS_SPEC.args,
        persistent: true,
      },
    });
    expect(
      attest(claimA(callerA), {
        freehandHome: fhHome,
        ancestors: () => [callerA, daemonA, webPid, 1],
        isRunning: () => true,
        freehandLockHolder: () => null,
        freehandLockHolders: () => [],
        freehandPersistent: persistent,
      }),
    ).toEqual({
      ok: false,
      reason:
        "FreeHand persistent MCP server must pin FREEHAND_SESSION in env for session isolation",
    });
  });

  it("strictly excludes _daemon from ancestral lock-holder, web.json, and session.json liveness attribution", async () => {
    const fx = await setupPersistentFixture({
      sessionId: "fh-lock-excl",
      sessionData: { id: "fh-lock-excl", cwd: "/tmp/work" },
    });
    const otherDaemonPid = 42099;
    const persistent: FreeHandPersistentDeps = {
      ...fx.persistent,
      procArgv: (p) =>
        p === fx.daemonPid || p === otherDaemonPid
          ? ["/usr/bin/python3", "-m", "freehand", "mcp", "_daemon", "oa_bus"]
          : null,
    };
    const hello = baseHello({
      agent_ref: "fh-lock-excl",
      pid: fx.callerPid,
      attest: { session_id: "fh-lock-excl" },
    });

    // 1. Only _daemon holds session.lock (inherited fd after CLI exited):
    // Even if freehandLockHolder returns daemonPid regardless of candidates, it MUST be refused.
    let seenCandidates: number[] = [];
    expect(
      attest(hello, {
        freehandHome: fx.fhHome,
        ancestors: () => [fx.callerPid, fx.daemonPid, 1842, 1],
        isRunning: () => true,
        freehandLockHolder: (_dir, cands) => {
          seenCandidates = cands;
          return fx.daemonPid;
        },
        freehandLockHolders: () => [fx.daemonPid, otherDaemonPid],
        freehandPersistent: persistent,
      }),
    ).toEqual({
      ok: false,
      reason:
        "FreeHand session has no pid and neither has an active session lock holder nor a live web.json server",
    });
    expect(seenCandidates).toEqual([1842]);
    expect(seenCandidates).not.toContain(fx.daemonPid);

    // 2. Both _daemon and real CLI parent 6000 hold session.lock: attributes 6000 (never _daemon)
    expect(
      attest(hello, {
        freehandHome: fx.fhHome,
        ancestors: () => [fx.callerPid, fx.daemonPid, 6000, 1],
        isRunning: () => true,
        freehandLockHolder: (_dir, cands) =>
          cands.includes(6000) ? 6000 : null,
        freehandLockHolders: () => [fx.daemonPid, 6000],
        freehandPersistent: persistent,
      }),
    ).toEqual({ ok: true, cwd: "/tmp/work", pid: 6000 });

    // 3. Even on non-daemon direct path, if a lock-holder probe returns a _daemon PID it is refused
    expect(
      attest(
        baseHello({
          agent_ref: "fh-lock-excl",
          pid: 7001,
          attest: { session_id: "fh-lock-excl" },
        }),
        {
          freehandHome: fx.fhHome,
          ancestors: () => [7001, 7000, 1],
          isRunning: () => true,
          freehandLockHolder: () => otherDaemonPid,
          freehandPersistent: persistent,
        },
      ).ok,
    ).toBe(false);

    // 4. web.json pointing to _daemon PID cannot attribute liveness to _daemon
    writeFileSync(
      join(fx.fhHome, "web.json"),
      JSON.stringify({
        url: "http://127.0.0.1:8787",
        token: "tok",
        pid: fx.daemonPid,
      }),
    );
    expect(
      attest(hello, {
        freehandHome: fx.fhHome,
        ancestors: () => [fx.callerPid, fx.daemonPid, 1],
        isRunning: () => true,
        freehandLockHolder: () => null,
        freehandLockHolders: () => [],
        freehandPersistent: persistent,
      }).ok,
    ).toBe(false);

    // 5. session.json recording _daemon's PID as rec.pid cannot attribute liveness to _daemon
    writeSession(fx.fhHome, "fh-lock-excl", {
      id: "fh-lock-excl",
      cwd: "/tmp/work",
      pid: fx.daemonPid,
      proc_start: "55555",
    });
    expect(
      attest(
        baseHello({
          agent_ref: "fh-lock-excl",
          pid: fx.callerPid,
          attest: { session_id: "fh-lock-excl", proc_start: "55555" },
        }),
        {
          freehandHome: fx.fhHome,
          ancestors: () => [fx.callerPid, fx.daemonPid, 1],
          isRunning: () => true,
          procStart: () => "55555",
          freehandPersistent: persistent,
        },
      ),
    ).toEqual({
      ok: false,
      reason: "FreeHand session pid cannot be a persistent MCP daemon",
    });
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
    const busSockEntry = boundSockEntry(busSock);
    const artSockEntry = boundSockEntry(artSock);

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
              ? [busSockEntry]
              : p === artDaemonPid
                ? [artSockEntry]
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
