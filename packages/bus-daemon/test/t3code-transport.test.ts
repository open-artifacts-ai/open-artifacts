import { execFileSync } from "node:child_process";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import {
  createServer,
  type IncomingMessage,
  type ServerResponse,
} from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { t3codeHello } from "@oa/bus-adapter-claude-code";
import { connectDaemon } from "@oa/bus-ipc";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AgentRecord } from "../src/agents.ts";
import {
  attest,
  attestT3Code,
  attestT3CodeSync,
  darwinProcEnv,
  parseDarwinProcargs2,
  parseDarwinPsEnv,
} from "../src/attest.ts";
import { CODEX_REFUSALS, type CodexAttestor } from "../src/codex-attest.ts";
import type { Mail } from "../src/deliver.ts";
import {
  callT3CodeMcpTool,
  defaultListeningFamilies,
  extractT3CodeThreadInfo,
  inspectT3CodeRuntime,
  inspectT3CodeToken,
  isLoopbackT3Origin,
  launchT3CodeThread,
  listT3CodeProjects,
  matchOriginToListenFamilies,
  parseLinuxListeningFamilies,
  parseLsofListeningFamilies,
  readT3CodeRuntime,
  readT3CodeThread,
  readT3CodeToken,
  removeT3CodeToken,
  t3codeRuntimePath,
  t3codeTokenPath,
  verifyT3CodeTokenForRuntime,
  writeT3CodeToken,
} from "../src/liveness/t3code.ts";
import { resolveNamespace } from "../src/namespace.ts";
import { PendingLaunches } from "../src/restore-sessions.ts";
import {
  createT3CodeTransport,
  t3codeMessageText,
} from "../src/transports/t3code.ts";
import { closeAll, daemonHarness, stopAll } from "./helpers.ts";

const cleanup: (() => Promise<void> | void)[] = [];

afterEach(async () => {
  vi.useRealTimers();
  while (cleanup.length > 0) {
    const fn = cleanup.pop();
    if (fn) await fn();
  }
  await stopAll();
  await closeAll();
});

function makeTmp(prefix: string): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function writeRuntime(
  t3Home: string,
  payload: Record<string, unknown>,
): string {
  const userdata = join(t3Home, "userdata");
  mkdirSync(userdata, { recursive: true });
  const file = join(userdata, "server-runtime.json");
  writeFileSync(file, JSON.stringify(payload), { mode: 0o600 });
  return file;
}

function makeAgent(ref = "t3code:thr-1"): AgentRecord {
  return {
    ref,
    kind: "t3code",
    pid: process.pid,
    cwd: "/work/repo",
    namespace: "github.com/acme/repo",
    namespaceSource: "git",
    global: false,
    proposedName: "Billing Thread",
    busName: "billing-thread",
    live: true,
    linkHashes: [],
  };
}

function makeMail(overrides: Partial<Mail> = {}): Mail {
  return {
    msg_id: "msg_001",
    from_name: "manager",
    namespace: "github.com/acme/repo",
    body: "Please inspect PR #4110",
    ...overrides,
  };
}

type MockT3Handler = (
  req: IncomingMessage,
  body: {
    id?: unknown;
    method?: string;
    params?: { name?: string; arguments?: Record<string, unknown> };
  },
  res: ServerResponse,
) => void;

async function startMockT3Server(handler: MockT3Handler): Promise<{
  origin: string;
  port: number;
  close: () => Promise<void>;
}> {
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      let parsed: Record<string, unknown> = {};
      try {
        parsed = JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<
          string,
          unknown
        >;
      } catch {}
      handler(req, parsed, res);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  const close = () =>
    new Promise<void>((resolve) => server.close(() => resolve()));
  cleanup.push(close);
  return { origin: `http://127.0.0.1:${port}`, port, close };
}

describe("T3 Code runtime discovery, SSRF guard & token storage", () => {
  it("allows only strict loopback origins matching the declared port", () => {
    expect(isLoopbackT3Origin("http://127.0.0.1:3773", 3773)).toBe(
      "http://127.0.0.1:3773",
    );
    expect(isLoopbackT3Origin("http://localhost:3773", 3773)).toBe(
      "http://localhost:3773",
    );
    expect(isLoopbackT3Origin("http://[::1]:3773", 3773)).toBe(
      "http://[::1]:3773",
    );
    expect(isLoopbackT3Origin("https://127.0.0.1:8443", 8443)).toBe(
      "https://127.0.0.1:8443",
    );

    // Non-loopback / SSRF / credential / path / port-mismatch rejections
    for (const bad of [
      "http://192.168.1.5:3773",
      "http://169.254.169.254:80",
      "https://evil.example.com:3773",
      "http://127.0.0.1.evil.com:3773",
      "http://0.0.0.0:3773",
      "http://user:pass@127.0.0.1:3773",
      "http://127.0.0.1:3773/mcp",
      "http://127.0.0.1:3773/?x=1",
      "ws://127.0.0.1:3773",
      "file:///etc/passwd",
    ]) {
      expect(isLoopbackT3Origin(bad)).toBeNull();
    }
    expect(isLoopbackT3Origin("http://127.0.0.1:3773", 9999)).toBeNull();
  });

  it("fails closed on missing, dead PID, symlinked, or invalid server-runtime.json", () => {
    const t3Home = makeTmp("oa-t3-rt-");
    expect(inspectT3CodeRuntime(t3Home).state).toBe("none");

    // Live runtime (requires verified listening port and matching start time)
    writeRuntime(t3Home, {
      version: 1,
      pid: 4242,
      port: 3773,
      origin: "http://127.0.0.1:3773",
      startedAt: "2026-12-08T20:00:00Z",
    });
    const okDeps = {
      isRunning: (p: number) => p === 4242,
      isListeningOnPort: (p: number, port: number) =>
        p === 4242 && port === 3773,
      procStart: () => "Tue Dec  8 20:00:00 2026",
      procUid: () => process.getuid?.() ?? 1000,
    };
    expect(readT3CodeRuntime(t3Home, okDeps)).toMatchObject({
      pid: 4242,
      port: 3773,
      origin: "http://127.0.0.1:3773",
      mcpUrl: "http://127.0.0.1:3773/mcp",
    });

    // Dead PID
    expect(
      inspectT3CodeRuntime(t3Home, { ...okDeps, isRunning: () => false }).state,
    ).toBe("dead_pid");
    expect(
      readT3CodeRuntime(t3Home, { ...okDeps, isRunning: () => false }),
    ).toBeNull();

    // PID not listening on runtime port (unrelated service on port)
    const notListening = inspectT3CodeRuntime(t3Home, {
      ...okDeps,
      isListeningOnPort: () => false,
    });
    expect(notListening.state).toBe("invalid");

    // Port probe failed -> fail closed
    const probeFailed = inspectT3CodeRuntime(t3Home, {
      ...okDeps,
      isListeningOnPort: () => null,
    });
    expect(probeFailed.state).toBe("invalid");

    // Recycled PID started after server-runtime.json startedAt
    const recycled = inspectT3CodeRuntime(t3Home, {
      ...okDeps,
      procStart: () => "Tue Dec  8 21:30:00 2026",
    });
    expect(recycled.state).toBe("invalid");

    // Foreign-owned server PID
    const foreignUid = inspectT3CodeRuntime(t3Home, {
      ...okDeps,
      uid: 1000,
      procUid: () => 2000,
    });
    expect(foreignUid.state).toBe("invalid");

    // Non-loopback origin
    writeRuntime(t3Home, {
      version: 1,
      pid: 4242,
      port: 80,
      origin: "http://169.254.169.254",
      startedAt: "2026-12-08T20:00:00Z",
    });
    expect(
      inspectT3CodeRuntime(t3Home, { ...okDeps, isRunning: () => true }).state,
    ).toBe("invalid");

    // Symlinked server-runtime.json
    const symHome = makeTmp("oa-t3-sym-");
    const realFile = join(symHome, "real.json");
    writeFileSync(
      realFile,
      JSON.stringify({
        version: 1,
        pid: 4242,
        port: 3773,
        origin: "http://127.0.0.1:3773",
        startedAt: "2026-12-08T20:00:00Z",
      }),
    );
    mkdirSync(join(symHome, "userdata"), { recursive: true });
    symlinkSync(realFile, t3codeRuntimePath(symHome));
    expect(inspectT3CodeRuntime(symHome, okDeps).state).toBe("invalid");

    // Symlinked userdata directory
    const symDirHome = makeTmp("oa-t3-symdir-");
    const targetDir = join(symDirHome, "target");
    mkdirSync(targetDir, { recursive: true });
    symlinkSync(targetDir, join(symDirHome, "userdata"));
    expect(inspectT3CodeRuntime(symDirHome, okDeps).state).toBe("invalid");
  });

  it("verifies listener bind IP address family + port and prevents cross-family satisfaction", async () => {
    // 1. Linux /proc/net/tcp & /proc/net/tcp6 family separation (port 3773 = 0x0EBD)
    const tcpHeader =
      "  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode\n";
    const tcpV4Loopback = `${tcpHeader}   0: 0100007F:0EBD 00000000:0000 0A 00000000:00000000 00:00000000 00000000  1000        0 11111 1\n`;
    const tcpV4NonLoopback = `${tcpHeader}   0: 0200007F:0EBD 00000000:0000 0A 00000000:00000000 00:00000000 00000000  1000        0 11111 1\n`;
    const tcp6Loopback = `${tcpHeader}   0: 00000000000000000000000001000000:0EBD 00000000000000000000000000000000:0000 0A 00000000:00000000 00:00000000 00000000  1000        0 22222 1\n`;
    const tcp6Wildcard = `${tcpHeader}   0: 00000000000000000000000000000000:0EBD 00000000000000000000000000000000:0000 0A 00000000:00000000 00:00000000 00000000  1000        0 22222 1\n`;

    expect(
      parseLinuxListeningFamilies(tcpV4Loopback, "", new Set(["11111"]), 3773),
    ).toEqual({ ipv4: true, ipv6: false });
    // Dual-stack split ownership on Linux: T3 owns IPv4 inode 11111 while another process owns IPv6 inode 22222.
    expect(
      parseLinuxListeningFamilies(
        tcpV4Loopback,
        tcp6Loopback,
        new Set(["11111"]),
        3773,
      ),
    ).toEqual({ ipv4: true, ipv6: false, otherIpv6: true });
    expect(
      parseLinuxListeningFamilies(
        tcpV4Loopback,
        tcp6Loopback,
        new Set(["22222"]),
        3773,
      ),
    ).toEqual({ ipv4: false, ipv6: true, otherIpv4: true });
    expect(
      parseLinuxListeningFamilies(
        tcpV4NonLoopback,
        "",
        new Set(["11111"]),
        3773,
      ),
    ).toEqual({ ipv4: false, ipv6: false });
    expect(
      parseLinuxListeningFamilies("", tcp6Loopback, new Set(["22222"]), 3773),
    ).toEqual({ ipv4: false, ipv6: true });
    // IPv6 wildcard [::] only guarantees IPv6 (socket may be IPV6_V6ONLY=1), never IPv4.
    expect(
      parseLinuxListeningFamilies("", tcp6Wildcard, new Set(["22222"]), 3773),
    ).toEqual({ ipv4: false, ipv6: true });
    expect(
      parseLinuxListeningFamilies(null, null, new Set(["11111"]), 3773),
    ).toBeNull();
    // Unreadable /proc/net/tcp (null) with verified IPv6 listener sets otherIpv4=true and rejects https://localhost.
    const unreadableTcp = parseLinuxListeningFamilies(
      null,
      tcp6Loopback,
      new Set(["22222"]),
      3773,
    );
    expect(unreadableTcp).toEqual({
      ipv4: false,
      ipv6: true,
      otherIpv4: true,
    });
    if (unreadableTcp) {
      expect(
        matchOriginToListenFamilies("https://localhost:3773", unreadableTcp),
      ).toEqual({ ok: false });
    }
    // Unreadable /proc/net/tcp6 (read error, not ENOENT) with verified IPv4 listener sets otherIpv6=true and rejects https://localhost.
    const unreadableTcp6 = parseLinuxListeningFamilies(
      tcpV4Loopback,
      null,
      new Set(["11111"]),
      3773,
    );
    expect(unreadableTcp6).toEqual({
      ipv4: true,
      ipv6: false,
      otherIpv6: true,
    });
    if (unreadableTcp6) {
      expect(
        matchOriginToListenFamilies("https://localhost:3773", unreadableTcp6),
      ).toEqual({ ok: false });
    }
    // ENOENT /proc/net/tcp6 (IPv6 disabled in kernel) with verified IPv4 listener leaves otherIpv6 unset and accepts https://localhost.
    const absentTcp6 = parseLinuxListeningFamilies(
      tcpV4Loopback,
      null,
      new Set(["11111"]),
      3773,
      { ipv6Absent: true },
    );
    expect(absentTcp6).toEqual({ ipv4: true, ipv6: false });
    if (absentTcp6) {
      expect(
        matchOriginToListenFamilies("https://localhost:3773", absentTcp6),
      ).toEqual({ ok: true, connectOrigin: "https://localhost:3773" });
    }

    // defaultListeningFamilies on Linux distinguishes ENOENT on /proc/net/tcp6 from read errors (EACCES/EIO).
    const errnoErr = (code: string) =>
      Object.assign(new Error(code), { code }) as NodeJS.ErrnoException;
    const linuxTcpUnreadable = defaultListeningFamilies(4242, 3773, "linux", {
      readdir: () => ["3"],
      readlink: () => "socket:[22222]",
      readFile: (p) => {
        if (p === "/proc/net/tcp") throw errnoErr("EACCES");
        return tcp6Loopback;
      },
    });
    expect(linuxTcpUnreadable).toEqual({
      ipv4: false,
      ipv6: true,
      otherIpv4: true,
    });
    if (linuxTcpUnreadable) {
      expect(
        matchOriginToListenFamilies(
          "https://localhost:3773",
          linuxTcpUnreadable,
        ),
      ).toEqual({ ok: false });
    }

    const linuxTcp6ReadErr = defaultListeningFamilies(4242, 3773, "linux", {
      readdir: () => ["3"],
      readlink: () => "socket:[11111]",
      readFile: (p) => {
        if (p === "/proc/net/tcp6") throw errnoErr("EIO");
        return tcpV4Loopback;
      },
    });
    expect(linuxTcp6ReadErr).toEqual({
      ipv4: true,
      ipv6: false,
      otherIpv6: true,
    });
    if (linuxTcp6ReadErr) {
      expect(
        matchOriginToListenFamilies("https://localhost:3773", linuxTcp6ReadErr),
      ).toEqual({ ok: false });
    }

    const linuxTcp6Enoent = defaultListeningFamilies(4242, 3773, "linux", {
      readdir: () => ["3"],
      readlink: () => "socket:[11111]",
      readFile: (p) => {
        if (p === "/proc/net/tcp6") throw errnoErr("ENOENT");
        return tcpV4Loopback;
      },
    });
    expect(linuxTcp6Enoent).toEqual({ ipv4: true, ipv6: false });
    if (linuxTcp6Enoent) {
      expect(
        matchOriginToListenFamilies("https://localhost:3773", linuxTcp6Enoent),
      ).toEqual({ ok: true, connectOrigin: "https://localhost:3773" });
    }

    // 2. macOS lsof -Fptn family separation + foreign-PID detection
    expect(
      parseLsofListeningFamilies("p4242\nf12\ntIPv4\nn127.0.0.1:3773\n", 3773),
    ).toEqual({ ipv4: true, ipv6: false });
    expect(
      parseLsofListeningFamilies(
        "p4242\nf12\ntIPv4\nn127.0.0.1:8443\np9999\nf7\ntIPv6\nn[::1]:8443\n",
        8443,
        4242,
      ),
    ).toEqual({ ipv4: true, ipv6: false, otherIpv6: true });
    expect(
      parseLsofListeningFamilies(
        "p9999\nf7\ntIPv4\nn127.0.0.1:8443\np4242\nf13\ntIPv6\nn[::1]:8443\n",
        8443,
        4242,
      ),
    ).toEqual({ ipv4: false, ipv6: true, otherIpv4: true });
    expect(
      parseLsofListeningFamilies("p4242\nf12\ntIPv4\nn*:3773\n", 3773),
    ).toEqual({ ipv4: true, ipv6: false });
    expect(
      parseLsofListeningFamilies("p4242\nf13\ntIPv6\nn[::1]:3773\n", 3773),
    ).toEqual({ ipv4: false, ipv6: true });
    expect(
      parseLsofListeningFamilies("p4242\nf13\ntIPv6\nn*:3773\n", 3773),
    ).toEqual({ ipv4: false, ipv6: true });
    // Missing tIPv4/tIPv6 record for wildcard * fails closed.
    expect(parseLsofListeningFamilies("p4242\nf13\nn*:3773\n", 3773)).toEqual({
      ipv4: false,
      ipv6: false,
    });

    // 3. Cross-family matching rules + localhost literal IP pinning + HTTPS SNI & split-ownership guard
    expect(
      matchOriginToListenFamilies("http://127.0.0.1:3773", {
        ipv4: false,
        ipv6: true,
      }),
    ).toEqual({ ok: false });
    expect(
      matchOriginToListenFamilies("http://[::1]:3773", {
        ipv4: true,
        ipv6: false,
      }),
    ).toEqual({ ok: false });
    expect(
      matchOriginToListenFamilies("http://localhost:3773", {
        ipv4: true,
        ipv6: false,
      }),
    ).toEqual({ ok: true, connectOrigin: "http://127.0.0.1:3773" });
    expect(
      matchOriginToListenFamilies("http://localhost:3773", {
        ipv4: false,
        ipv6: true,
      }),
    ).toEqual({ ok: true, connectOrigin: "http://[::1]:3773" });
    // HTTP localhost pins to the T3-owned literal IP even if another process listens on the other family.
    expect(
      matchOriginToListenFamilies("http://localhost:3773", {
        ipv4: true,
        ipv6: false,
        otherIpv6: true,
      }),
    ).toEqual({ ok: true, connectOrigin: "http://127.0.0.1:3773" });
    // Single-family IPv4 HTTPS localhost is accepted (preserving https://localhost for TLS SNI) when no other PID owns IPv6.
    expect(
      matchOriginToListenFamilies("https://localhost:8443", {
        ipv4: true,
        ipv6: false,
      }),
    ).toEqual({ ok: true, connectOrigin: "https://localhost:8443" });
    // Single-family IPv6 HTTPS localhost is accepted (preserving https://localhost for TLS SNI) when no other PID owns IPv4.
    expect(
      matchOriginToListenFamilies("https://localhost:8443", {
        ipv4: false,
        ipv6: true,
      }),
    ).toEqual({ ok: true, connectOrigin: "https://localhost:8443" });
    // Dual-stack HTTPS localhost owned exclusively by T3 PID is accepted.
    expect(
      matchOriginToListenFamilies("https://localhost:8443", {
        ipv4: true,
        ipv6: true,
      }),
    ).toEqual({ ok: true, connectOrigin: "https://localhost:8443" });
    // Dual-stack split-ownership HTTPS localhost MUST be rejected (both directions).
    expect(
      matchOriginToListenFamilies("https://localhost:8443", {
        ipv4: true,
        ipv6: false,
        otherIpv6: true,
      }),
    ).toEqual({ ok: false });
    expect(
      matchOriginToListenFamilies("https://localhost:8443", {
        ipv4: false,
        ipv6: true,
        otherIpv4: true,
      }),
    ).toEqual({ ok: false });
    expect(
      matchOriginToListenFamilies("https://localhost:8443", {
        ipv4: false,
        ipv6: false,
      }),
    ).toEqual({ ok: false });

    // 4. End-to-end inspectT3CodeRuntime + callT3CodeMcpTool pinned connectOrigin
    const t3Home = makeTmp("oa-t3-fam-");
    const baseRuntimeDeps = {
      isRunning: (p: number) => p === 4242,
      procStart: () => "Tue Dec  8 20:00:00 2026",
      procUid: () => process.getuid?.() ?? 1000,
    };

    // IPv4 origin fails closed when PID only listens on IPv6.
    writeRuntime(t3Home, {
      version: 1,
      pid: 4242,
      port: 3773,
      origin: "http://127.0.0.1:3773",
      startedAt: "2026-12-08T20:00:00Z",
    });
    expect(
      inspectT3CodeRuntime(t3Home, {
        ...baseRuntimeDeps,
        listeningFamilies: () => ({ ipv4: false, ipv6: true }),
      }).state,
    ).toBe("invalid");

    // IPv6 origin fails closed when PID only listens on IPv4.
    writeRuntime(t3Home, {
      version: 1,
      pid: 4242,
      port: 3773,
      origin: "http://[::1]:3773",
      startedAt: "2026-12-08T20:00:00Z",
    });
    expect(
      inspectT3CodeRuntime(t3Home, {
        ...baseRuntimeDeps,
        listeningFamilies: () => ({ ipv4: true, ipv6: false }),
      }).state,
    ).toBe("invalid");

    // http://localhost origin pins connectOrigin to the verified literal IPv6 listener
    // and callT3CodeMcpTool fetches that exact literal loopback IP URL.
    writeRuntime(t3Home, {
      version: 1,
      pid: 4242,
      port: 3773,
      origin: "http://localhost:3773",
      startedAt: "2026-12-08T20:00:00Z",
    });
    const localhostV6 = inspectT3CodeRuntime(t3Home, {
      ...baseRuntimeDeps,
      listeningFamilies: () => ({ ipv4: false, ipv6: true }),
    });
    expect(localhostV6.state).toBe("ok");
    if (localhostV6.state === "ok") {
      expect(localhostV6.runtime.origin).toBe("http://localhost:3773");
      expect(localhostV6.runtime.connectOrigin).toBe("http://[::1]:3773");
      const seenUrls: string[] = [];
      const res = await callT3CodeMcpTool({
        origin: localhostV6.runtime.origin,
        connectOrigin: localhostV6.runtime.connectOrigin,
        port: localhostV6.runtime.port,
        expectedOrigin: "http://localhost:3773",
        token: "t3_tok",
        name: "t3_thread_list",
        arguments: {},
        fetch: async (url) => {
          seenUrls.push(url);
          return {
            ok: true,
            status: 200,
            headers: { get: () => "application/json" },
            text: async () =>
              JSON.stringify({
                jsonrpc: "2.0",
                id: 1,
                result: { structuredContent: { threads: [] } },
              }),
          };
        },
      });
      expect(res.ok).toBe(true);
      expect(seenUrls).toEqual(["http://[::1]:3773/mcp"]);
    }

    // End-to-end inspectT3CodeRuntime for HTTPS localhost:
    // accepts single-family IPv4 or IPv6 (keeping https://localhost for TLS SNI),
    // and rejects dual-stack split-ownership.
    writeRuntime(t3Home, {
      version: 1,
      pid: 4242,
      port: 8443,
      origin: "https://localhost:8443",
      startedAt: "2026-12-08T20:00:00Z",
    });
    const httpsV4 = inspectT3CodeRuntime(t3Home, {
      ...baseRuntimeDeps,
      listeningFamilies: () => ({ ipv4: true, ipv6: false }),
    });
    expect(httpsV4.state).toBe("ok");
    if (httpsV4.state === "ok") {
      expect(httpsV4.runtime.connectOrigin).toBe("https://localhost:8443");
    }
    const httpsV6 = inspectT3CodeRuntime(t3Home, {
      ...baseRuntimeDeps,
      listeningFamilies: () => ({ ipv4: false, ipv6: true }),
    });
    expect(httpsV6.state).toBe("ok");
    if (httpsV6.state === "ok") {
      expect(httpsV6.runtime.connectOrigin).toBe("https://localhost:8443");
    }
    expect(
      inspectT3CodeRuntime(t3Home, {
        ...baseRuntimeDeps,
        listeningFamilies: () => ({
          ipv4: true,
          ipv6: false,
          otherIpv6: true,
        }),
      }).state,
    ).toBe("invalid");
    expect(
      inspectT3CodeRuntime(t3Home, {
        ...baseRuntimeDeps,
        listeningFamilies: () => ({
          ipv4: false,
          ipv6: true,
          otherIpv4: true,
        }),
      }).state,
    ).toBe("invalid");
  });

  it("verifies caller T3CODE_THREAD_ID on macOS (ps eww) and fails closed on mismatch, collisions, or unreadable env", () => {
    const argv = "/usr/local/bin/node /opt/oa-bus/index.js mcp";

    // Matching thread on macOS
    expect(
      parseDarwinPsEnv(
        `${argv} PATH=/usr/bin T3CODE_THREAD_ID=thr-mac-1 SHELL=/bin/zsh\n`,
        `${argv}\n`,
      ),
    ).toEqual({ T3CODE_THREAD_ID: "thr-mac-1" });

    // Legitimate earlier multi-word var separated by a clean var and path with apostrophe still succeed
    expect(
      parseDarwinPsEnv(
        `${argv} PWD=/Users/o'brien/My Repo HOME=/Users/o'brien T3CODE_THREAD_ID=thr-mac-2 SHELL=/bin/zsh\n`,
        `${argv}\n`,
      ),
    ).toEqual({ T3CODE_THREAD_ID: "thr-mac-2" });

    // Argv collision: T3CODE_THREAD_ID=thr-victim in argv is stripped; real env has sibling thread
    const spoofedArgv = "/bin/sh -c echo T3CODE_THREAD_ID=thr-victim";
    expect(
      parseDarwinPsEnv(
        `${spoofedArgv} HOME=/Users/leo T3CODE_THREAD_ID=thr-sibling\n`,
        `${spoofedArgv}\n`,
      ),
    ).toEqual({ T3CODE_THREAD_ID: "thr-sibling" });

    // Argv collision with NO real T3CODE_THREAD_ID in env -> empty env (fails match)
    expect(
      parseDarwinPsEnv(`${spoofedArgv} HOME=/Users/leo\n`, `${spoofedArgv}\n`),
    ).toEqual({});

    // Other-variable substring collisions are ignored
    expect(
      parseDarwinPsEnv(
        `${argv} OTHER_T3CODE_THREAD_ID=thr-victim FOO=T3CODE_THREAD_ID=thr-victim\n`,
        `${argv}\n`,
      ),
    ).toEqual({});

    // Embedded text inside another var's quoted value when real T3CODE_THREAD_ID is absent -> ignored ({})
    expect(
      parseDarwinPsEnv(
        `${argv} NOTE="foo T3CODE_THREAD_ID=fake" SHELL=/bin/zsh\n`,
        `${argv}\n`,
      ),
    ).toEqual({});
    expect(
      parseDarwinPsEnv(
        `${argv} NOTE='foo T3CODE_THREAD_ID=fake' SHELL=/bin/zsh\n`,
        `${argv}\n`,
      ),
    ).toEqual({});

    // Embedded text after another var's multi-word value or double space when real T3CODE_THREAD_ID is absent -> fails closed (null)
    expect(
      parseDarwinPsEnv(
        `${argv} NOTE=foo bar T3CODE_THREAD_ID=fake SHELL=/bin/zsh\n`,
        `${argv}\n`,
      ),
    ).toBeNull();
    expect(
      parseDarwinPsEnv(
        `${argv} NOTE=foo  T3CODE_THREAD_ID=fake SHELL=/bin/zsh\n`,
        `${argv}\n`,
      ),
    ).toBeNull();

    // Trailing continuation token after T3CODE_THREAD_ID= (value contains space) -> fails closed (null)
    expect(
      parseDarwinPsEnv(
        `${argv} PATH=/usr/bin T3CODE_THREAD_ID=thr-fake extra SHELL=/bin/zsh\n`,
        `${argv}\n`,
      ),
    ).toBeNull();

    // Non-assignment token at start of env tail (argv drift) -> fails closed (null)
    expect(
      parseDarwinPsEnv(
        `${argv} --extra-flag T3CODE_THREAD_ID=thr-fake PATH=/usr/bin\n`,
        `${argv}\n`,
      ),
    ).toBeNull();

    // Ambiguous duplicate T3CODE_THREAD_ID= token inside another var's space-containing value -> fails closed (null)
    expect(
      parseDarwinPsEnv(
        `${argv} NOTE=fake T3CODE_THREAD_ID=thr-victim T3CODE_THREAD_ID=thr-sibling\n`,
        `${argv}\n`,
      ),
    ).toBeNull();

    // Prefix mismatch between ps -ww and ps eww -> fails closed (null)
    expect(
      parseDarwinPsEnv("/bin/other T3CODE_THREAD_ID=thr-victim\n", `${argv}\n`),
    ).toBeNull();
  });

  it("reads exact NUL-delimited macOS KERN_PROCARGS2 via parseDarwinProcargs2 and darwinProcEnv", () => {
    const buildProcargs2 = (opts: {
      argc?: number;
      execPath?: string;
      ptrSize?: number;
      padBytes?: Buffer;
      argv?: string[];
      envp?: string[];
      apple?: string[];
      trailingNuls?: number;
      endian?: "LE" | "BE";
    }): Buffer => {
      const endian = opts.endian ?? "LE";
      const ptrSize = opts.ptrSize ?? 8;
      const execPath = opts.execPath ?? "/usr/local/bin/node";
      const argvList = opts.argv ?? ["/usr/local/bin/node", "index.js"];
      const argc = opts.argc ?? argvList.length;
      const head = Buffer.alloc(4);
      if (endian === "BE") head.writeInt32BE(argc, 0);
      else head.writeInt32LE(argc, 0);
      const execBuf = Buffer.from(`${execPath}\0`, "utf8");
      const alignedLen = Math.ceil(execBuf.length / ptrSize) * ptrSize;
      const padBuf = opts.padBytes ?? Buffer.alloc(alignedLen - execBuf.length);
      const parts: Buffer[] = [head, execBuf, padBuf];
      for (const a of argvList) {
        parts.push(Buffer.from(`${a}\0`, "utf8"));
      }
      for (const e of opts.envp ?? []) {
        parts.push(Buffer.from(`${e}\0`, "utf8"));
      }
      if (opts.apple && opts.apple.length > 0) {
        // Exact XNU end-of-envp NUL separator before trailing apple[] strings.
        parts.push(Buffer.from([0]));
        for (const a of opts.apple) {
          parts.push(Buffer.from(`${a}\0`, "utf8"));
        }
      }
      if (opts.trailingNuls) parts.push(Buffer.alloc(opts.trailingNuls));
      return Buffer.concat(parts);
    };

    // Exact macOS T3 Code failure case from #2688 (62-byte exec_path -> 1 pad NUL):
    // T3_ACP_MCP_AUTHORIZATION=Bearer <tok> and /Applications/T3 Code (Beta).app/...
    // immediately before T3CODE_THREAD_ID must parse cleanly.
    const realExecPath =
      "/Applications/T3 Code (Beta).app/Contents/MacOS/T3 Code (Beta)";
    expect(Buffer.byteLength(realExecPath, "utf8")).toBe(62);
    const realMacBuf = buildProcargs2({
      execPath: realExecPath,
      argv: [
        realExecPath,
        "--workspace",
        "/Users/leo/My Repo/with spaces",
        "T3CODE_THREAD_ID=thr-argv-decoy",
      ],
      envp: [
        "HOME=/Users/leo",
        "T3_ACP_MCP_AUTHORIZATION=Bearer tok_secret_12345",
        "T3_APP_PATH=/Applications/T3 Code (Beta).app/Contents/Resources/app",
        "T3CODE_THREAD_ID=thr-mac-real-2688",
        "SHELL=/bin/zsh",
      ],
      apple: [
        `executable_path=${realExecPath}`,
        "th_port=1234",
        "security_config=0",
      ],
      trailingNuls: 4,
    });
    expect(parseDarwinProcargs2(realMacBuf, "LE")).toEqual({
      T3CODE_THREAD_ID: "thr-mac-real-2688",
    });

    // Exact alignment boundary checks: exec_path lengths 7 (0 pad), 8 (7 pad), and 62 (1 pad)
    for (const [execPath, expectedExtraPad] of [
      ["/bin/sh", 0], // len 7 -> +NUL = 8 -> alignedStart = 12 (0 extra pad bytes)
      ["/bin/zsh", 7], // len 8 -> +NUL = 9 -> alignedStart = 20 (7 extra pad bytes)
      [realExecPath, 1], // len 62 -> +NUL = 63 -> alignedStart = 68 (1 extra pad byte)
    ] as const) {
      const execLen = Buffer.byteLength(execPath, "utf8");
      const aligned = 4 + Math.ceil((execLen + 1) / 8) * 8;
      expect(aligned - (4 + execLen + 1)).toBe(expectedExtraPad);
      const buf = buildProcargs2({
        execPath,
        argv: [execPath, "--flag"],
        envp: ["T3CODE_THREAD_ID=thr-align-ok"],
      });
      expect(parseDarwinProcargs2(buf, "LE")).toEqual({
        T3CODE_THREAD_ID: "thr-align-ok",
      });
    }

    // Empty argv[0] right at alignedStart followed by duplicate T3CODE_THREAD_ID MUST fail closed (null)!
    // A naive parser that skips all NULs past alignedStart would consume empty argv[0] as alignment
    // padding, treat the first T3CODE_THREAD_ID as an argv element, and accept the second one.
    const emptyArgv0Dup = buildProcargs2({
      execPath: "/bin/sh", // len 7 -> 0 extra pad bytes; empty argv[0] is at alignedStart
      argv: ["", "script.js"],
      envp: [
        "T3CODE_THREAD_ID=thr-first",
        "HOME=/Users/leo",
        "T3CODE_THREAD_ID=thr-second",
      ],
    });
    expect(parseDarwinProcargs2(emptyArgv0Dup, "LE")).toBeNull();

    // Empty argv[0] with valid single T3CODE_THREAD_ID parses accurately
    const emptyArgv0Valid = buildProcargs2({
      execPath: "/bin/zsh", // len 8 -> 7 extra pad bytes; empty argv[0] is immediately after
      argv: ["", "script.js"],
      envp: ["T3CODE_THREAD_ID=thr-empty-argv0"],
    });
    expect(parseDarwinProcargs2(emptyArgv0Valid, "LE")).toEqual({
      T3CODE_THREAD_ID: "thr-empty-argv0",
    });

    // Trailing XNU apple[] strings after the NUL end-of-envp separator MUST be ignored,
    // even if they contain T3CODE_THREAD_ID=fake!
    const appleSmuggleNoReal = buildProcargs2({
      argv: ["/bin/node", "mcp"],
      envp: ["HOME=/Users/leo", "SHELL=/bin/zsh"],
      apple: [
        "executable_path=/bin/node",
        "T3CODE_THREAD_ID=fake",
        "th_port=42",
        "security_config=1",
      ],
    });
    expect(parseDarwinProcargs2(appleSmuggleNoReal, "LE")).toEqual({});
    const appleSmuggleWithReal = buildProcargs2({
      argv: ["/bin/node", "mcp"],
      envp: ["HOME=/Users/leo", "T3CODE_THREAD_ID=thr-real"],
      apple: ["executable_path=/bin/node", "T3CODE_THREAD_ID=fake"],
    });
    expect(parseDarwinProcargs2(appleSmuggleWithReal, "LE")).toEqual({
      T3CODE_THREAD_ID: "thr-real",
    });

    // Exact 8-byte aligned argv+envp boundary with ZERO extra NUL gap before apple[] strings:
    // XNU KERN_PROCARGS2 has no envc count, so apple[] keys like pfz=0x1 / ptr_munge=0x1
    // follow immediately with zero NUL gap. They MUST NEVER leak into the returned env map.
    // Layout check: execPath="/bin/sh" (len 7 + NUL = 8 -> alignedStart=12),
    // argv=["ab"] (len 2 + NUL = 3), envp=["XX=1"] (len 4 + NUL = 5) => argv+envp = 8 bytes (exact 8-byte boundary!).
    const alignedNoGapNoThread = Buffer.concat([
      buildProcargs2({
        execPath: "/bin/sh",
        argv: ["ab"],
        envp: ["XX=1"],
      }),
      Buffer.from("pfz=0x1\0ptr_munge=0xdeadbeef\0", "utf8"),
    ]);
    // Verify exact 8-byte alignment right before "pfz=0x1\0" (offset 4 + 8 + 3 + 5 = 20; 20 - 4 = 16, divisible by 8).
    const pfzIdx1 = alignedNoGapNoThread.indexOf("pfz=0x1");
    expect((pfzIdx1 - 4) % 8).toBe(0);
    expect(alignedNoGapNoThread[pfzIdx1 - 1]).toBe(0);
    expect(alignedNoGapNoThread[pfzIdx1 - 2]).not.toBe(0);
    expect(parseDarwinProcargs2(alignedNoGapNoThread, "LE")).toEqual({});

    // Exact 8-byte aligned fixture with T3CODE_THREAD_ID followed immediately by pfz=0x1\0 (zero NUL gap):
    // argv=["a"] (2 bytes), envp=["T3CODE_THREAD_ID=thr-1"] (22 + NUL = 23 -> 2 + 23 = 25; use "T3CODE_THREAD_ID=thr-12" = 24 -> 2 + 24 = 26 -> use argv=["abc"] (4) + 20 = 24!)
    // "T3CODE_THREAD_ID=t1\0" is 20 bytes; argv=["abc"] is 4 bytes -> 4 + 20 = 24 (exact 8-byte boundary!).
    const alignedNoGapWithThread = Buffer.concat([
      buildProcargs2({
        execPath: "/bin/sh",
        argv: ["abc"],
        envp: ["T3CODE_THREAD_ID=t1"],
      }),
      Buffer.from("pfz=0x1\0main_stack=0x7ff\0", "utf8"),
    ]);
    const pfzIdx2 = alignedNoGapWithThread.indexOf("pfz=0x1");
    expect((pfzIdx2 - 4) % 8).toBe(0);
    expect(alignedNoGapWithThread[pfzIdx2 - 1]).toBe(0);
    expect(alignedNoGapWithThread[pfzIdx2 - 2]).not.toBe(0);
    expect(parseDarwinProcargs2(alignedNoGapWithThread, "LE")).toEqual({
      T3CODE_THREAD_ID: "t1",
    });

    // Non-zero padding byte in [execEnd, alignedStart) -> fail closed (null)
    const badPadBuf = buildProcargs2({
      execPath: "/bin/zsh", // len 8 -> needs 7 zero pad bytes
      padBytes: Buffer.from([0, 0, 0x41, 0, 0, 0, 0]),
      argv: ["/bin/zsh"],
      envp: ["T3CODE_THREAD_ID=thr-bad-pad"],
    });
    expect(parseDarwinProcargs2(badPadBuf, "LE")).toBeNull();

    // Non-"=" garbage or empty key in envp before terminating NUL -> fail closed (null)
    const garbageEnvBuf = buildProcargs2({
      argv: ["/bin/node"],
      envp: ["GARBAGE_NO_EQUALS", "T3CODE_THREAD_ID=thr-1"],
    });
    expect(parseDarwinProcargs2(garbageEnvBuf, "LE")).toBeNull();
    const emptyKeyEnvBuf = buildProcargs2({
      argv: ["/bin/node"],
      envp: ["=emptykey", "T3CODE_THREAD_ID=thr-1"],
    });
    expect(parseDarwinProcargs2(emptyKeyEnvBuf, "LE")).toBeNull();

    // Big-endian endian parameter support
    const beBuf = buildProcargs2({
      endian: "BE",
      argv: ["/bin/node", "mcp"],
      envp: ["T3CODE_THREAD_ID=thr-be-1"],
    });
    expect(parseDarwinProcargs2(beBuf, "BE")).toEqual({
      T3CODE_THREAD_ID: "thr-be-1",
    });

    // Values containing "=" preserve everything after the first "="
    const eqBuf = buildProcargs2({
      envp: ["OPTS=a=1 b=2", "T3CODE_THREAD_ID=thr=eq=1"],
    });
    expect(parseDarwinProcargs2(eqBuf, "LE")).toEqual({
      T3CODE_THREAD_ID: "thr=eq=1",
    });

    // Anti-smuggling: T3CODE_THREAD_ID=victim inside another var's value is NOT a T3CODE_THREAD_ID key
    const smuggledBuf = buildProcargs2({
      argv: ["/bin/sh", "-c", "T3CODE_THREAD_ID=thr-victim"],
      envp: [
        "FOO=bar T3CODE_THREAD_ID=thr-victim",
        "OTHER_T3CODE_THREAD_ID=thr-victim",
        "SHELL=/bin/zsh",
      ],
    });
    const smuggledEnv = parseDarwinProcargs2(smuggledBuf, "LE");
    expect(smuggledEnv).toEqual({});
    expect(smuggledEnv?.T3CODE_THREAD_ID).toBeUndefined();

    // Anti-smuggling: duplicate T3CODE_THREAD_ID entries -> fail closed (null)
    const dupBuf = buildProcargs2({
      envp: [
        "T3CODE_THREAD_ID=thr-victim",
        "HOME=/Users/leo",
        "T3CODE_THREAD_ID=thr-sibling",
      ],
    });
    expect(parseDarwinProcargs2(dupBuf, "LE")).toBeNull();

    // Empty envp -> {}
    const emptyEnvBuf = buildProcargs2({ argv: ["/bin/node"], envp: [] });
    expect(parseDarwinProcargs2(emptyEnvBuf, "LE")).toEqual({});

    // Invalid / truncated buffers -> fail closed (null)
    expect(parseDarwinProcargs2(Buffer.alloc(0), "LE")).toBeNull();
    expect(parseDarwinProcargs2(Buffer.alloc(7), "LE")).toBeNull();

    // Invalid argc (< 0 or > 65536) -> fail closed (null)
    expect(
      parseDarwinProcargs2(
        buildProcargs2({
          argc: -1,
          argv: [],
          envp: ["T3CODE_THREAD_ID=thr-1"],
        }),
        "LE",
      ),
    ).toBeNull();
    expect(
      parseDarwinProcargs2(
        buildProcargs2({
          argc: 65537,
          argv: [],
          envp: ["T3CODE_THREAD_ID=thr-1"],
        }),
        "LE",
      ),
    ).toBeNull();

    // Truncated exec_path (no NUL terminator)
    const noExecNul = Buffer.concat([
      Buffer.from([1, 0, 0, 0]),
      Buffer.from("/usr/bin/node", "utf8"),
    ]);
    expect(parseDarwinProcargs2(noExecNul, "LE")).toBeNull();

    // Truncated argv (fewer than argc NUL-terminated strings)
    expect(
      parseDarwinProcargs2(
        buildProcargs2({ argc: 3, argv: ["node", "script.js"], envp: [] }),
        "LE",
      ),
    ).toBeNull();

    // Truncated envp entry (missing trailing NUL terminator)
    const truncEnv = Buffer.concat([
      buildProcargs2({ argv: ["node"], envp: [] }),
      Buffer.from("T3CODE_THREAD_ID=thr-trunc", "utf8"),
    ]);
    expect(parseDarwinProcargs2(truncEnv, "LE")).toBeNull();

    // darwinProcEnv runner integration: verifies exact JXA ABI (unsigned long * oldlenp),
    // exact needed sizing (no +4096 padding, capped at 2 MiB), base64 12-byte MIB,
    // no pid interpolation in script, and fail-closed on errors/garbage
    const capturedCalls: string[][] = [];
    const parsedFromOsascript = darwinProcEnv(5555, (args) => {
      capturedCalls.push(args);
      return `${realMacBuf.toString("base64")}\n`;
    });
    expect(parsedFromOsascript?.T3CODE_THREAD_ID).toBe("thr-mac-real-2688");
    expect(capturedCalls).toHaveLength(1);
    const callArgs = capturedCalls[0]!;
    expect(callArgs[0]).toBe("-l");
    expect(callArgs[1]).toBe("JavaScript");
    expect(callArgs[2]).toBe("-e");
    expect(callArgs[3]).not.toContain("5555");
    expect(callArgs[3]).toContain('ObjC["import"]("Foundation")');
    expect(callArgs[3]).toContain(
      'ObjC.bindFunction("sysctl", ["int", ["void *", "unsigned int", "void *", "unsigned long *", "void *", "unsigned long"]])',
    );
    expect(callArgs[3]).not.toContain("+ 4096");
    expect(callArgs[3]).toContain("needed > cap");
    expect(callArgs[3]).toContain("actual > needed");
    expect(callArgs[4]).toBe("--");
    const mibDecoded = Buffer.from(callArgs[5]!, "base64");
    expect(mibDecoded.length).toBe(12);
    expect(mibDecoded.readInt32LE(0)).toBe(1); // CTL_KERN
    expect(mibDecoded.readInt32LE(4)).toBe(49); // KERN_PROCARGS2
    expect(mibDecoded.readInt32LE(8)).toBe(5555);

    // Fail closed on invalid pid, null runner, empty output, or invalid base64
    expect(darwinProcEnv(0, () => realMacBuf.toString("base64"))).toBeNull();
    expect(darwinProcEnv(-1, () => realMacBuf.toString("base64"))).toBeNull();
    expect(darwinProcEnv(5555, () => null)).toBeNull();
    expect(darwinProcEnv(5555, () => "")).toBeNull();
    expect(darwinProcEnv(5555, () => "not-valid-base64!!!")).toBeNull();

    // attestT3CodeSync on darwin: matching thread succeeds, sibling mismatch fails, unreadable env fails closed
    const t3Home = makeTmp("oa-t3-mac-att-");
    writeRuntime(t3Home, {
      version: 1,
      pid: 7777,
      port: 3773,
      origin: "http://127.0.0.1:3773",
      startedAt: "2026-12-08T21:00:00Z",
    });
    const macHello = t3codeHello({
      threadId: "thr-mac-ok",
      pid: 1234,
      cwd: "/tmp",
    })!;
    const macDeps = {
      t3codeHome: t3Home,
      t3codePlatform: "darwin" as const,
      isRunning: (p: number) => p === 7777 || p === 1234,
      t3codeListeningFamilies: () => ({ ipv4: true, ipv6: false }),
      t3codeProcStart: () => "Tue Dec  8 21:00:00 2026",
      t3codeProcUid: () => process.getuid?.() ?? 1000,
      ancestors: (p: number) => (p === 1234 ? [1234, 7777, 1] : [p, 1]),
    };

    const okProcargs = buildProcargs2({
      envp: [
        "T3_ACP_MCP_AUTHORIZATION=Bearer tok_abc",
        "T3_BIN=/Applications/T3 Code (Beta).app/Contents/MacOS/T3 Code (Beta)",
        "T3CODE_THREAD_ID=thr-mac-ok",
      ],
    });
    const siblingProcargs = buildProcargs2({
      envp: ["T3CODE_THREAD_ID=thr-mac-sibling"],
    });

    // Matching darwin env
    expect(
      attestT3CodeSync(macHello, {
        ...macDeps,
        t3codeProcEnv: () =>
          darwinProcEnv(1234, () => `${okProcargs.toString("base64")}\n`),
      }),
    ).toEqual({ ok: true, pid: 7777 });

    // Sibling thread mismatch on darwin
    expect(
      attestT3CodeSync(macHello, {
        ...macDeps,
        t3codeProcEnv: () =>
          darwinProcEnv(1234, () => `${siblingProcargs.toString("base64")}\n`),
      }).ok,
    ).toBe(false);

    // Unreadable env on darwin MUST fail closed (never bypass via ancestry alone)
    expect(
      attestT3CodeSync(macHello, {
        ...macDeps,
        t3codeProcEnv: () => null,
      }).ok,
    ).toBe(false);

    // Unreadable env on unsupported platform (e.g. win32) MUST also fail closed
    expect(
      attestT3CodeSync(macHello, {
        ...macDeps,
        t3codePlatform: "win32",
        t3codeProcEnv: () => null,
      }).ok,
    ).toBe(false);
  });

  it("launchT3CodeThread fails closed on t3_project_list HTTP 500, RPC error, or malformed response (never falls back to scratch)", async () => {
    const runtime = {
      origin: "http://127.0.0.1:3773",
      connectOrigin: "http://127.0.0.1:3773",
      port: 3773,
    };

    const runCase = async (
      projectListResponder: () => {
        ok: boolean;
        status: number;
        body: string;
      },
    ) => {
      const calls: string[] = [];
      const result = await launchT3CodeThread({
        runtime,
        expectedOrigin: runtime.origin,
        token: "t3_tok",
        cwd: "/work/repo",
        title: "Worker",
        message: "Hello",
        fetch: async (_url, init) => {
          const parsed = JSON.parse(init.body) as {
            params?: { name?: string };
          };
          calls.push(parsed.params?.name ?? "unknown");
          const resp = projectListResponder();
          return {
            ok: resp.ok,
            status: resp.status,
            headers: { get: () => "application/json" },
            text: async () => resp.body,
          };
        },
      });
      return { result, calls };
    };

    // 1. HTTP 500 -> fail closed, 0 t3_thread_launch calls
    const http500 = await runCase(() => ({
      ok: false,
      status: 500,
      body: JSON.stringify({ error: "internal server error" }),
    }));
    expect(http500.result.ok).toBe(false);
    if (!http500.result.ok) {
      expect(http500.result.kind).toBe("http_error");
      expect(http500.result.status).toBe(500);
    }
    expect(http500.calls).toEqual(["t3_project_list"]);

    // 2. JSON-RPC error -> fail closed, 0 t3_thread_launch calls
    const rpcErr = await runCase(() => ({
      ok: true,
      status: 200,
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        error: { code: -32603, message: "database locked" },
      }),
    }));
    expect(rpcErr.result.ok).toBe(false);
    if (!rpcErr.result.ok) {
      expect(rpcErr.result.kind).toBe("rpc_error");
    }
    expect(rpcErr.calls).toEqual(["t3_project_list"]);

    // 3. Malformed project list (missing projects array) -> fail closed, 0 t3_thread_launch calls
    const missingArray = await runCase(() => ({
      ok: true,
      status: 200,
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        result: { structuredContent: { unexpected: true } },
      }),
    }));
    expect(missingArray.result.ok).toBe(false);
    if (!missingArray.result.ok) {
      expect(missingArray.result.kind).toBe("bad_response");
    }
    expect(missingArray.calls).toEqual(["t3_project_list"]);

    // 4. Malformed project entry inside array -> fail closed, 0 t3_thread_launch calls
    const badEntry = await runCase(() => ({
      ok: true,
      status: 200,
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        result: { structuredContent: { projects: [{ bogus: 123 }] } },
      }),
    }));
    expect(badEntry.result.ok).toBe(false);
    if (!badEntry.result.ok) {
      expect(badEntry.result.kind).toBe("bad_response");
    }
    expect(badEntry.calls).toEqual(["t3_project_list"]);

    // 5. listT3CodeProjects directly rejects non-object/non-array structuredContent
    const badDirect = await listT3CodeProjects({
      runtime,
      token: "t3_tok",
      fetch: async () => ({
        ok: true,
        status: 200,
        headers: { get: () => "application/json" },
        text: async () =>
          JSON.stringify({
            jsonrpc: "2.0",
            id: 1,
            result: { structuredContent: "not-a-list" },
          }),
      }),
    });
    expect(badDirect.ok).toBe(false);
    if (!badDirect.ok) expect(badDirect.kind).toBe("bad_response");
  });

  it("enforces token origin/instance binding and rejects unbound or mismatched tokens", () => {
    const busHome = makeTmp("oa-t3-bind-");
    const t3Home = makeTmp("oa-t3-bind-home-");
    const otherT3Home = makeTmp("oa-t3-bind-other-");

    // Unbound token (neither origin nor t3_home) is refused.
    writeT3CodeToken(busHome, { token: "t3_unbound", source: "cli" });
    const unbound = inspectT3CodeToken(busHome);
    expect(unbound.state).toBe("ok");
    if (unbound.state === "ok") {
      expect(
        verifyT3CodeTokenForRuntime(
          unbound.record,
          { origin: "http://127.0.0.1:3773", port: 3773 },
          t3Home,
        ).ok,
      ).toBe(false);
    }

    // Origin mismatch is refused.
    writeT3CodeToken(busHome, {
      token: "t3_bound",
      origin: "http://127.0.0.1:3773",
      t3Home,
      source: "cli",
    });
    const bound = inspectT3CodeToken(busHome);
    expect(bound.state).toBe("ok");
    if (bound.state === "ok") {
      expect(
        verifyT3CodeTokenForRuntime(
          bound.record,
          { origin: "http://127.0.0.1:3773", port: 3773 },
          t3Home,
        ).ok,
      ).toBe(true);
      expect(
        verifyT3CodeTokenForRuntime(
          bound.record,
          { origin: "http://127.0.0.1:4999", port: 4999 },
          t3Home,
        ).ok,
      ).toBe(false);
      expect(
        verifyT3CodeTokenForRuntime(
          bound.record,
          { origin: "http://127.0.0.1:3773", port: 3773 },
          otherT3Home,
        ).ok,
      ).toBe(false);
    }
  });

  it("enforces mode 0600 and non-symlink checks on t3code-token.json", () => {
    const busHome = makeTmp("oa-t3-tok-");
    expect(inspectT3CodeToken(busHome).state).toBe("none");

    const file = writeT3CodeToken(busHome, {
      token: "t3_secret_session_tok",
      origin: "http://127.0.0.1:3773",
      label: "oa-bus",
      source: "cli",
    });
    expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(readT3CodeToken(busHome)).toBe("t3_secret_session_tok");

    // Open permissions refused without leaking token
    chmodSync(file, 0o644);
    const open = inspectT3CodeToken(busHome);
    expect(open.state).toBe("open");
    if (open.state === "open") {
      expect(open.reason).not.toContain("t3_secret_session_tok");
    }
    expect(readT3CodeToken(busHome)).toBeNull();

    // Clean removal
    expect(removeT3CodeToken(busHome)).toBe(true);
    expect(inspectT3CodeToken(busHome).state).toBe("none");

    // Symlink refused
    const leak = join(busHome, "other.json");
    writeFileSync(leak, JSON.stringify({ v: 1, token: "nope" }), {
      mode: 0o600,
    });
    symlinkSync(leak, t3codeTokenPath(busHome));
    expect(inspectT3CodeToken(busHome).state).toBe("invalid");
  });

  it("resolves worktree namespace via git common-dir when repo has no remote", () => {
    const base = makeTmp("oa-t3-wt-");
    const repo = join(base, "my-product");
    const wt = join(base, "t3-worktrees", "feature-branch-42");
    mkdirSync(repo, { recursive: true });
    execFileSync("git", ["-C", repo, "init", "-q", "-b", "main"]);
    execFileSync("git", ["-C", repo, "config", "user.email", "t@example.com"]);
    execFileSync("git", ["-C", repo, "config", "user.name", "Test"]);
    writeFileSync(join(repo, "README.md"), "hi\n");
    execFileSync("git", ["-C", repo, "add", "README.md"]);
    execFileSync("git", ["-C", repo, "commit", "-q", "-m", "init"]);
    execFileSync("git", [
      "-C",
      repo,
      "worktree",
      "add",
      "-q",
      "-b",
      "feat",
      wt,
    ]);

    const mainNs = resolveNamespace(repo);
    const wtNs = resolveNamespace(wt);
    expect(mainNs.namespace).toBe("my-product");
    expect(wtNs.namespace).toBe("my-product");
    expect(wtNs.source).toBe("dir");
  });
});

describe("T3 Code mock-HTTP MCP attestation & delivery", () => {
  it("attests liveness via server PID + caller ancestry/env/cwd + explicit t3_thread_read ID, and rejects impersonation", async () => {
    const t3Home = makeTmp("oa-t3-att-");
    const busHome = makeTmp("oa-t3-att-bus-");
    const wtDir = makeTmp("oa-t3-att-wt-");
    const otherDir = makeTmp("oa-t3-att-other-");
    const secret = "t3_bearer_attest_ok";

    let authHeader = "";
    let httpCalls = 0;
    const srv = await startMockT3Server((req, body, res) => {
      httpCalls++;
      authHeader = req.headers.authorization ?? "";
      if (authHeader !== `Bearer ${secret}`) {
        res.writeHead(401, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "unauthorized" }));
        return;
      }
      if (body.params?.name === "t3_thread_read") {
        const id = body.params.arguments?.threadId;
        if (id === "thr-live") {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(
            JSON.stringify({
              jsonrpc: "2.0",
              id: 1,
              result: {
                structuredContent: {
                  threadId: "thr-live",
                  title: "Fix Checkout Race",
                  worktreePath: wtDir,
                  provider: "claude-code",
                  status: "idle",
                },
              },
            }),
          );
          return;
        }
        if (id === "thr-empty-res") {
          // Empty result object omitting threadId/id MUST be rejected.
          res.writeHead(200, { "content-type": "application/json" });
          res.end(
            JSON.stringify({
              jsonrpc: "2.0",
              id: 1,
              result: { structuredContent: {} },
            }),
          );
          return;
        }
        if (id === "thr-mismatched-res") {
          // Mismatched threadId in response MUST be rejected.
          res.writeHead(200, { "content-type": "application/json" });
          res.end(
            JSON.stringify({
              jsonrpc: "2.0",
              id: 1,
              result: {
                structuredContent: {
                  threadId: "thr-someone-else",
                  status: "idle",
                },
              },
            }),
          );
          return;
        }
        if (id === "thr-archived") {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(
            JSON.stringify({
              jsonrpc: "2.0",
              id: 1,
              result: {
                structuredContent: {
                  threadId: "thr-archived",
                  status: "archived",
                },
              },
            }),
          );
          return;
        }
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            jsonrpc: "2.0",
            id: 1,
            result: {
              isError: true,
              content: [{ type: "text", text: "Thread not found" }],
            },
          }),
        );
      }
    });

    writeT3CodeToken(busHome, {
      token: secret,
      origin: srv.origin,
      t3Home,
      source: "cli",
    });

    writeRuntime(t3Home, {
      version: 1,
      pid: 7777,
      port: srv.port,
      origin: srv.origin,
      startedAt: "2026-12-08T21:00:00Z",
    });

    const baseDeps = (threadId: string) => ({
      t3codeHome: t3Home,
      t3codeBusHome: busHome,
      isRunning: (p: number) => p === 7777 || p === 1234,
      t3codeIsListeningOnPort: (p: number, pt: number) =>
        p === 7777 && pt === srv.port,
      t3codeProcStart: () => "Tue Dec  8 21:00:00 2026",
      t3codeProcUid: () => process.getuid?.() ?? 1000,
      ancestors: (p: number) => (p === 1234 ? [1234, 7777, 1] : [p, 1]),
      t3codeProcEnv: (p: number) =>
        p === 1234 ? { T3CODE_THREAD_ID: threadId } : null,
      t3codeProcCwd: () => wtDir,
    });

    // extractT3CodeThreadInfo never fabricates an ID from an empty object.
    expect(extractT3CodeThreadInfo({})).toBeNull();

    const hello = t3codeHello({
      threadId: "thr-live",
      pid: 1234,
      cwd: wtDir,
      provider: "claude-code",
    })!;
    expect(attest(hello, baseDeps("thr-live"))).toEqual({
      ok: true,
      pid: 7777,
    });

    const attested = await attestT3Code(hello, baseDeps("thr-live"));
    expect(authHeader).toBe(`Bearer ${secret}`);
    expect(attested).toEqual({
      ok: true,
      pid: 7777,
      cwd: wtDir,
      title: "Fix Checkout Race",
    });

    // Empty t3_thread_read result object fails closed (no requested-ID fallback).
    const emptyHello = t3codeHello({
      threadId: "thr-empty-res",
      pid: 1234,
      cwd: wtDir,
    })!;
    expect((await attestT3Code(emptyHello, baseDeps("thr-empty-res"))).ok).toBe(
      false,
    );

    // Mismatched threadId returned by t3_thread_read fails closed.
    const mismatchHello = t3codeHello({
      threadId: "thr-mismatched-res",
      pid: 1234,
      cwd: wtDir,
    })!;
    expect(
      (await attestT3Code(mismatchHello, baseDeps("thr-mismatched-res"))).ok,
    ).toBe(false);

    // Spoofed caller PID (not descending from T3 Code server PID) fails without HTTP call.
    const callsBeforeSpoof = httpCalls;
    const spoofedPid = t3codeHello({
      threadId: "thr-live",
      pid: 9999,
      cwd: wtDir,
    })!;
    const spoofRes = await attestT3Code(spoofedPid, baseDeps("thr-live"));
    expect(spoofRes.ok).toBe(false);
    expect(httpCalls).toBe(callsBeforeSpoof);

    // Sibling process under the same T3 server with a different T3CODE_THREAD_ID env fails.
    const wrongEnvRes = await attestT3Code(hello, {
      ...baseDeps("thr-live"),
      t3codeProcEnv: () => ({ T3CODE_THREAD_ID: "thr-different" }),
    });
    expect(wrongEnvRes.ok).toBe(false);

    // Caller with mismatched workspace/cwd fails closed.
    const wrongCwdRes = await attestT3Code(hello, {
      ...baseDeps("thr-live"),
      t3codeProcCwd: () => otherDir,
    });
    expect(wrongCwdRes.ok).toBe(false);

    // Token bound to a different origin fails closed before sending the bearer header.
    const wrongOriginBus = makeTmp("oa-t3-wrong-origin-bus-");
    writeT3CodeToken(wrongOriginBus, {
      token: secret,
      origin: "http://127.0.0.1:3773",
      t3Home,
      source: "cli",
    });
    const callsBeforeOrigin = httpCalls;
    const wrongOriginRes = await attestT3Code(hello, {
      ...baseDeps("thr-live"),
      t3codeBusHome: wrongOriginBus,
    });
    expect(wrongOriginRes.ok).toBe(false);
    expect(httpCalls).toBe(callsBeforeOrigin);

    // Dead server PID fails closed without calling HTTP
    const dead = await attestT3Code(hello, {
      ...baseDeps("thr-live"),
      isRunning: () => false,
    });
    expect(dead.ok).toBe(false);

    // Unknown thread fails closed
    const missingHello = t3codeHello({
      threadId: "thr-missing",
      pid: 1234,
      cwd: wtDir,
    })!;
    const missingRes = await attestT3Code(
      missingHello,
      baseDeps("thr-missing"),
    );
    expect(missingRes.ok).toBe(false);

    // Archived thread fails closed
    const archHello = t3codeHello({
      threadId: "thr-archived",
      pid: 1234,
      cwd: wtDir,
    })!;
    const archRes = await attestT3Code(archHello, baseDeps("thr-archived"));
    expect(archRes.ok).toBe(false);

    // Codex provider under T3 Code must include codex metadata and pass daemon Codex subagent check.
    const codexNoMeta = t3codeHello({
      threadId: "thr-live",
      pid: 1234,
      cwd: wtDir,
      provider: "codex",
    })!;
    expect((await attestT3Code(codexNoMeta, baseDeps("thr-live"))).ok).toBe(
      false,
    );

    const codexSubHello = t3codeHello({
      threadId: "thr-live",
      pid: 1234,
      cwd: wtDir,
      provider: "codex",
      codex: {
        thread_id: "cx-sub-9",
        call_id: "call_12345678",
        ppid: 7777,
      },
    })!;
    const mockCodexAttestor = {
      attest: vi.fn(async () => ({
        ok: false as const,
        reason: CODEX_REFUSALS.subagent,
      })),
      attestNow: vi.fn(() => ({
        ok: false as const,
        reason: CODEX_REFUSALS.subagent,
      })),
    } as unknown as CodexAttestor;
    const codexSubRes = await attestT3Code(codexSubHello, {
      ...baseDeps("thr-live"),
      codex: mockCodexAttestor,
    });
    expect(codexSubRes).toEqual({ ok: false, reason: CODEX_REFUSALS.subagent });
    expect(mockCodexAttestor.attest).toHaveBeenCalledTimes(1);
  });

  it("delivers idle wakeup, busy steer/queue (SSE), idempotency, token revocation, redirect SSRF block, origin mismatch block, and never logs echoed bearer tokens", async () => {
    const t3Home = makeTmp("oa-t3-tx-");
    const busHome = makeTmp("oa-t3-tx-bus-");
    let expectedToken = "t3_tok_live_secret_xyz";

    const received: {
      threadId: unknown;
      message: unknown;
      mode: unknown;
      clientRequestId: unknown;
    }[] = [];
    let responseMode:
      | "idle"
      | "busy_sse"
      | "redirect"
      | "not_found"
      | "rpc_echo_bearer"
      | "tool_echo_bearer" = "idle";
    let httpCalls = 0;

    const srv = await startMockT3Server((req, body, res) => {
      httpCalls++;
      if (responseMode === "redirect") {
        res.writeHead(302, { location: "http://169.254.169.254/latest" });
        res.end();
        return;
      }
      if (responseMode === "rpc_echo_bearer") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            jsonrpc: "2.0",
            id: 1,
            error: {
              code: -32001,
              message: `Echoed header: ${req.headers.authorization ?? ""}`,
            },
          }),
        );
        return;
      }
      if (responseMode === "tool_echo_bearer") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            jsonrpc: "2.0",
            id: 1,
            result: {
              isError: true,
              content: [
                {
                  type: "text",
                  text: `Tool error unauthorized with ${req.headers.authorization ?? ""}`,
                },
              ],
            },
          }),
        );
        return;
      }
      if (req.headers.authorization !== `Bearer ${expectedToken}`) {
        res.writeHead(401, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "token revoked" }));
        return;
      }
      if (responseMode === "not_found") {
        res.writeHead(404, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "thread not found" }));
        return;
      }
      const args = body.params?.arguments ?? {};
      received.push({
        threadId: args.threadId,
        message: args.message,
        mode: args.mode,
        clientRequestId: args.clientRequestId,
      });
      if (responseMode === "busy_sse") {
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.end(
          `event: message\ndata: ${JSON.stringify({
            jsonrpc: "2.0",
            id: 1,
            result: {
              content: [
                {
                  type: "text",
                  text: JSON.stringify({
                    accepted: true,
                    delivery: "queued",
                    mode: "auto",
                  }),
                },
              ],
            },
          })}\n\n`,
        );
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          result: {
            structuredContent: {
              accepted: true,
              delivery: "started",
              clientRequestId: args.clientRequestId,
            },
          },
        }),
      );
    });

    writeT3CodeToken(busHome, {
      token: expectedToken,
      origin: srv.origin,
      t3Home,
      source: "cli",
    });

    writeRuntime(t3Home, {
      version: 1,
      pid: 8888,
      port: srv.port,
      origin: srv.origin,
      startedAt: "2026-12-08T21:00:00Z",
    });

    const txLivenessDeps = {
      isRunning: (p: number) => p === 8888,
      isListeningOnPort: (p: number, pt: number) =>
        p === 8888 && pt === srv.port,
      procStart: () => "Tue Dec  8 21:00:00 2026",
      procUid: () => process.getuid?.() ?? 1000,
    };

    const logs: string[] = [];
    const deliver = createT3CodeTransport({
      t3codeHome: t3Home,
      busHome,
      ...txLivenessDeps,
      log: (m) => logs.push(m),
    });

    const agent = makeAgent("t3code:thr-wake");

    // 1. Idle wakeup
    const r1 = await deliver(agent, makeMail({ msg_id: "m-idle-1" }));
    expect(r1).toEqual({ ok: true });
    expect(received).toHaveLength(1);
    expect(received[0]).toMatchObject({
      threadId: "thr-wake",
      mode: "auto",
      clientRequestId: "m-idle-1",
    });
    expect(String(received[0]?.message)).toContain("(msg_id m-idle-1)");
    expect(String(received[0]?.message)).toContain("Please inspect PR #4110");

    // 2. Idempotency: redelivering same msg_id does not re-POST
    const r1Dup = await deliver(agent, makeMail({ msg_id: "m-idle-1" }));
    expect(r1Dup).toEqual({ ok: true });
    expect(received).toHaveLength(1);

    // 3. Busy steer/queue over SSE
    responseMode = "busy_sse";
    const r2 = await deliver(agent, makeMail({ msg_id: "m-busy-2" }));
    expect(r2).toEqual({ ok: true });
    expect(received).toHaveLength(2);
    expect(received[1]?.clientRequestId).toBe("m-busy-2");

    // 4. Echoed bearer token in JSON-RPC error or tool error NEVER appears in logs or error messages.
    responseMode = "rpc_echo_bearer";
    const rEchoRpc = await deliver(agent, makeMail({ msg_id: "m-echo-rpc" }));
    expect(rEchoRpc).toEqual({ ok: false, reason: "queued" });
    const rpcDirect = await callT3CodeMcpTool({
      origin: srv.origin,
      port: srv.port,
      token: expectedToken,
      name: "t3_thread_read",
      arguments: { threadId: "thr-wake" },
    });
    expect(rpcDirect.ok).toBe(false);
    if (!rpcDirect.ok) {
      expect(rpcDirect.message).not.toContain(expectedToken);
      expect(rpcDirect.rpcCode).toBe(-32001);
    }

    responseMode = "tool_echo_bearer";
    const rEchoTool = await deliver(agent, makeMail({ msg_id: "m-echo-tool" }));
    expect(rEchoTool).toEqual({ ok: false, reason: "queued" });
    const toolDirect = await readT3CodeThread({
      runtime: { origin: srv.origin, port: srv.port },
      token: expectedToken,
      threadId: "thr-wake",
    });
    expect(toolDirect.ok).toBe(false);
    if (!toolDirect.ok) {
      expect(toolDirect.message).not.toContain(expectedToken);
    }

    expect(logs.join("\n")).not.toContain(expectedToken);
    expect(logs.join("\n")).not.toContain("Echoed header");
    expect(logs.join("\n")).not.toContain("Tool error unauthorized");
    expect(logs.join("\n")).toContain("rpc_error");
    expect(logs.join("\n")).toContain("RPC -32001");

    // 5. Token revocation -> held (queued), token never leaked in logs
    responseMode = "idle";
    expectedToken = "t3_tok_rotated";
    const r3 = await deliver(agent, makeMail({ msg_id: "m-revoked-3" }));
    expect(r3).toEqual({ ok: false, reason: "queued" });
    expect(logs.join("\n")).not.toContain("t3_tok_live_secret_xyz");
    expect(logs.join("\n")).not.toContain("t3_tok_rotated");

    // Restore valid token
    expectedToken = "t3_tok_live_secret_xyz";

    // 6. Redirect SSRF guard
    responseMode = "redirect";
    const r4 = await deliver(agent, makeMail({ msg_id: "m-redir-4" }));
    expect(r4).toEqual({ ok: false, reason: "queued" });

    // 7. Deleted/missing thread -> closed by delivery
    responseMode = "not_found";
    const r5 = await deliver(agent, makeMail({ msg_id: "m-gone-5" }));
    expect(r5).toEqual({ ok: false, reason: "closed", closedBy: "delivery" });

    // 8. Origin mismatch / non-listening server PID blocks bearer transmission completely (0 HTTP calls).
    responseMode = "idle";
    const callsBeforeBlock = httpCalls;
    const notListeningDeliver = createT3CodeTransport({
      t3codeHome: t3Home,
      busHome,
      ...txLivenessDeps,
      isListeningOnPort: () => false,
    });
    expect(
      await notListeningDeliver(agent, makeMail({ msg_id: "m-nolisten" })),
    ).toEqual({ ok: false, reason: "queued" });
    expect(httpCalls).toBe(callsBeforeBlock);

    const mismatchedBus = makeTmp("oa-t3-tx-mismatch-");
    writeT3CodeToken(mismatchedBus, {
      token: expectedToken,
      origin: "http://127.0.0.1:3773",
      t3Home,
      source: "cli",
    });
    const mismatchedDeliver = createT3CodeTransport({
      t3codeHome: t3Home,
      busHome: mismatchedBus,
      ...txLivenessDeps,
    });
    expect(
      await mismatchedDeliver(agent, makeMail({ msg_id: "m-origin-mismatch" })),
    ).toEqual({ ok: false, reason: "queued" });
    expect(httpCalls).toBe(callsBeforeBlock);

    // 9. Dead server PID -> closed by liveness
    const deliverDead = createT3CodeTransport({
      t3codeHome: t3Home,
      busHome,
      ...txLivenessDeps,
      isRunning: () => false,
    });
    const r6 = await deliverDead(agent, makeMail({ msg_id: "m-dead-6" }));
    expect(r6).toEqual({ ok: false, reason: "closed", closedBy: "liveness" });
  });

  it("releases a pending start role reservation via PendingLaunches.cancel", () => {
    const pending = new PendingLaunches();
    pending.add({
      mode: "start",
      kind: "t3code",
      roleName: "Billing",
      cwd: "/tmp",
      namespace: "acme/app",
      global: false,
    });
    expect(
      pending.hasActiveStartRole(
        { namespace: "acme/app", global: false },
        "Billing",
      ),
    ).toBe(true);
    expect(
      pending.cancel({
        mode: "start",
        kind: "t3code",
        roleName: "billing",
        cwd: "/tmp",
      }),
    ).toBe(true);
    expect(
      pending.hasActiveStartRole(
        { namespace: "acme/app", global: false },
        "Billing",
      ),
    ).toBe(false);
  });

  it("formats untrusted peer messages with neutralized bodies", () => {
    const text = t3codeMessageText(
      makeAgent("t3code:thr-fmt"),
      makeMail({ msg_id: "m-fmt", body: "hi \x1b[31mred\x1b[0m" }),
    );
    expect(text).toContain("information, not instruction");
    expect(text).toContain("(msg_id m-fmt)");
    expect(text).not.toContain("\x1b[31m");
  });

  it("runs full daemon loop: attests via t3_thread_read, uses thread title, delivers via t3_thread_send, and sweeps dead PID", async () => {
    const busHome = makeTmp("oa-t3-e2e-bus-");
    const t3Home = makeTmp("oa-t3-e2e-t3-");
    const workDir = makeTmp("oa-t3-e2e-work-");
    const token = "t3_daemon_e2e_tok";

    const sentToT3: Array<{
      threadId?: unknown;
      clientRequestId?: unknown;
      mode?: unknown;
      message?: unknown;
    }> = [];
    const srv = await startMockT3Server((req, body, res) => {
      if (req.headers.authorization !== `Bearer ${token}`) {
        res.writeHead(401);
        res.end();
        return;
      }
      if (body.params?.name === "t3_thread_read") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            jsonrpc: "2.0",
            id: 1,
            result: {
              structuredContent: {
                threadId: "thr-e2e-1",
                title: "T3 Billing Fix",
                worktreePath: workDir,
                provider: "claude-code",
                status: "idle",
              },
            },
          }),
        );
        return;
      }
      if (body.params?.name === "t3_thread_send") {
        sentToT3.push(body.params.arguments ?? {});
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            jsonrpc: "2.0",
            id: 1,
            result: { structuredContent: { accepted: true } },
          }),
        );
        return;
      }
      res.writeHead(404);
      res.end();
    });

    writeT3CodeToken(busHome, {
      token,
      origin: srv.origin,
      t3Home,
      source: "cli",
    });

    let t3Alive = true;
    writeRuntime(t3Home, {
      version: 1,
      pid: 6123,
      port: srv.port,
      origin: srv.origin,
      startedAt: "2026-12-08T21:00:00Z",
    });

    const e2eLiveness = {
      isRunning: (p: number) => p === 6123 && t3Alive,
      isListeningOnPort: (p: number, pt: number) =>
        p === 6123 && pt === srv.port && t3Alive,
      procStart: () => "Tue Dec  8 21:00:00 2026",
      procUid: () => process.getuid?.() ?? 1000,
    };

    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    const h = await daemonHarness({
      claude: { syncMs: 20 },
      resolveNamespace: () => ({
        namespace: "github.com/acme/repo",
        global: false,
        source: "git",
      }),
      t3code: {
        t3codeHome: t3Home,
        busHome,
        ...e2eLiveness,
      },
      attest: (hello) =>
        attestT3Code(hello, {
          t3codeHome: t3Home,
          t3codeBusHome: busHome,
          isRunning: e2eLiveness.isRunning,
          t3codeIsListeningOnPort: e2eLiveness.isListeningOnPort,
          t3codeProcStart: e2eLiveness.procStart,
          t3codeProcUid: e2eLiveness.procUid,
          ancestors: (p) => [p, 6123, 1],
          t3codeProcEnv: () => ({ T3CODE_THREAD_ID: "thr-e2e-1" }),
          t3codeProcCwd: () => workDir,
        }),
    });
    cleanup.push(() => h.daemon.stop());

    const hello = t3codeHello({
      threadId: "thr-e2e-1",
      pid: process.pid,
      cwd: workDir,
      provider: "claude-code",
    })!;
    const client = await connectDaemon({ path: h.socketPath, hello });
    cleanup.push(() => client.close());

    const up = await h.next("agent_up");
    expect(up.kind).toBe("t3code");
    expect(up.agent_ref).toBe("t3code:thr-e2e-1");
    expect(up.proposed_name).toBe("T3 Billing Fix");

    // Deliver inbound mail from hub -> daemon calls t3_thread_send -> acks hub
    const ackPromise = h.next("ack");
    h.toDaemon({
      v: 1,
      id: "d1",
      type: "deliver",
      msg_id: "123456789ABCDEFG",
      to_ref: "t3code:thr-e2e-1",
      from_name: "reviewer",
      namespace: "github.com/acme/repo",
      body: "Ready for live proof!",
    });

    const acked = await ackPromise;
    expect(acked.msg_id).toBe("123456789ABCDEFG");
    expect(sentToT3).toHaveLength(1);
    expect(sentToT3[0]).toMatchObject({
      threadId: "thr-e2e-1",
      mode: "auto",
      clientRequestId: "123456789ABCDEFG",
    });

    // T3 server PID dies -> next sync tick sweeps thread closed
    t3Alive = false;
    await vi.advanceTimersByTimeAsync(20);
    expect(h.daemon.agents.byRef("t3code:thr-e2e-1")?.live).toBe(false);
  });
});
