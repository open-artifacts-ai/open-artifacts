import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  statSync,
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
import {
  inspectT3CodeToken,
  readT3CodeToken,
  t3codeTokenPath,
  writeT3CodeToken,
} from "@oa/bus-daemon";
import { afterEach, describe, expect, it, vi } from "vitest";
import { doctor } from "../src/commands/doctor.ts";
import { executeStart } from "../src/commands/start.ts";
import type { Ctx } from "../src/context.ts";
import { copy } from "../src/copy.ts";
import {
  checkAdapters,
  installAdapters,
  uninstallAdapters,
} from "../src/steps/adapters.ts";
import {
  hasT3Code,
  inspectT3Code,
  installT3Code,
  uninstallT3Code,
} from "../src/steps/t3code.ts";
import type { Style } from "../src/term.ts";

const plain: Style = { color: "none", dark: false, utf8: false };

const cleanup: (() => Promise<void> | void)[] = [];

afterEach(async () => {
  while (cleanup.length > 0) {
    const fn = cleanup.pop();
    if (fn) await fn();
  }
});

function makeTmp(prefix: string): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function writeRuntime(t3Home: string, port: number, pid = process.pid): void {
  const userdata = join(t3Home, "userdata");
  mkdirSync(userdata, { recursive: true });
  writeFileSync(
    join(userdata, "server-runtime.json"),
    JSON.stringify({
      version: 1,
      pid,
      port,
      origin: `http://127.0.0.1:${port}`,
      startedAt: "2026-12-08T21:00:00Z",
    }),
    { mode: 0o600 },
  );
}

async function startMockServer(
  handler: (req: IncomingMessage, body: string, res: ServerResponse) => void,
): Promise<{ origin: string; port: number }> {
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () =>
      handler(req, Buffer.concat(chunks).toString("utf8"), res),
    );
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const { port } = server.address() as AddressInfo;
  cleanup.push(() => new Promise<void>((r) => server.close(() => r())));
  return { origin: `http://127.0.0.1:${port}`, port };
}

describe("T3 Code CLI install, doctor, uninstall & start", () => {
  it("installs 0600 bearer token via t3 CLI without leaking token, and cleanly removes on uninstall", async () => {
    const home = makeTmp("oa-t3-cli-home-");
    const busHome = join(home, ".oa-bus");
    const t3Home = join(home, ".t3");
    mkdirSync(t3Home, { recursive: true });
    const secret = "t3_cli_secret_value_xyz";

    const calls: string[][] = [];
    const exec = vi.fn(async (cmd: string, args: string[]) => {
      calls.push([cmd, ...args]);
      if (cmd === "t3") {
        return { code: 0, stdout: `${secret}\n`, stderr: "" };
      }
      return { code: 0, stdout: "", stderr: "" };
    });

    expect(hasT3Code({ home, which: () => false })).toBe(true);

    const installed = await installAdapters({
      home,
      busHome,
      env: {},
      busBin: ["/usr/local/bin/oa-bus"],
      assets: { pi: "", opencodePlugin: "" },
      which: (c) => c === "t3",
      exec,
    });

    expect(installed.installed).toContain("t3code");
    expect(installed.notes.join("\n")).not.toContain(secret);
    expect(calls).toContainEqual([
      "t3",
      "auth",
      "session",
      "issue",
      "--label",
      "oa-bus",
      "--token-only",
    ]);

    const tokFile = t3codeTokenPath(busHome);
    expect(existsSync(tokFile)).toBe(true);
    expect(statSync(tokFile).mode & 0o777).toBe(0o600);
    expect(readT3CodeToken(busHome)).toBe(secret);

    const checked = checkAdapters({
      home,
      busHome,
      env: {},
      which: (c) => c === "t3",
    });
    expect(checked.t3code).toBe("configured");

    const uninstalled = await uninstallAdapters({
      home,
      busHome,
      env: {},
      busBin: [],
      assets: { pi: "", opencodePlugin: "" },
      which: (c) => c === "t3",
      exec,
    });
    expect(uninstalled.removed).toContain("t3code");
    expect(existsSync(tokFile)).toBe(false);
    expect(inspectT3CodeToken(busHome).state).toBe("none");
  });

  it("falls back to loopback MCP OAuth when t3 CLI is absent, and rejects non-loopback OAuth endpoints", async () => {
    const home = makeTmp("oa-t3-oauth-home-");
    const busHome = join(home, ".oa-bus");
    const t3Home = join(home, ".t3");
    const oauthToken = "t3_oauth_loopback_tok";

    const srv = await startMockServer((req, _body, res) => {
      const origin = `http://127.0.0.1:${srv.port}`;
      if (req.url === "/.well-known/oauth-authorization-server") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            token_endpoint: `${origin}/oauth/token`,
            registration_endpoint: `${origin}/oauth/register`,
          }),
        );
        return;
      }
      if (req.url === "/oauth/register") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            client_id: "oa-bus-client",
            client_secret: "oa-bus-secret",
          }),
        );
        return;
      }
      if (req.url === "/oauth/token") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ access_token: oauthToken }));
        return;
      }
      res.writeHead(404);
      res.end();
    });

    writeRuntime(t3Home, srv.port);

    const r = await installT3Code({
      home,
      busHome,
      env: {},
      which: () => false,
      exec: async () => ({ code: 127, stdout: "", stderr: "not found" }),
    });
    expect(r.ok).toBe(true);
    expect(r.source).toBe("oauth");
    expect(readT3CodeToken(busHome)).toBe(oauthToken);
    expect(statSync(t3codeTokenPath(busHome)).mode & 0o777).toBe(0o600);

    // Non-loopback token_endpoint must be refused (SSRF guard)
    const evilHome = makeTmp("oa-t3-oauth-evil-");
    const evilBus = join(evilHome, ".oa-bus");
    const evilT3 = join(evilHome, ".t3");
    const evilSrv = await startMockServer((req, _body, res) => {
      if (req.url === "/.well-known/oauth-authorization-server") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            token_endpoint: "https://evil.example.com/oauth/token",
          }),
        );
        return;
      }
      res.writeHead(404);
      res.end();
    });
    writeRuntime(evilT3, evilSrv.port);
    const evilRes = await installT3Code({
      home: evilHome,
      busHome: evilBus,
      env: {},
      which: () => false,
      exec: async () => ({ code: 127, stdout: "", stderr: "" }),
    });
    expect(evilRes.ok).toBe(false);
    expect(inspectT3CodeToken(evilBus).state).toBe("none");
  });

  it("re-issues token during install when existing token is rejected with 401", async () => {
    const home = makeTmp("oa-t3-reissue-");
    const busHome = join(home, ".oa-bus");
    const t3Home = join(home, ".t3");
    writeT3CodeToken(busHome, { token: "t3_revoked_old", source: "cli" });

    const srv = await startMockServer((req, _body, res) => {
      if (req.headers.authorization !== "Bearer t3_fresh_new") {
        res.writeHead(401, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "revoked" }));
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          result: { structuredContent: { threads: [] } },
        }),
      );
    });
    writeRuntime(t3Home, srv.port);

    const res = await installT3Code({
      home,
      busHome,
      env: {},
      which: (c) => c === "t3",
      exec: async () => ({ code: 0, stdout: "t3_fresh_new\n", stderr: "" }),
    });
    expect(res.ok).toBe(true);
    expect(res.changed).toBe(true);
    expect(readT3CodeToken(busHome)).toBe("t3_fresh_new");
  });

  it("oa-bus doctor reports T3 Code health (live MCP auth, open perms, revoked token) without leaking secrets", async () => {
    const home = makeTmp("oa-t3-doc-");
    const busHome = join(home, ".oa-bus");
    const t3Home = join(home, ".t3");
    const secret = "t3_doctor_secret_999";
    writeT3CodeToken(busHome, { token: secret, source: "cli" });

    let rejectAuth = false;
    const srv = await startMockServer((req, _body, res) => {
      if (rejectAuth || req.headers.authorization !== `Bearer ${secret}`) {
        res.writeHead(401, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "unauthorized" }));
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          result: {
            structuredContent: {
              threads: [{ threadId: "thr-a", title: "Thread A" }],
            },
          },
        }),
      );
    });
    writeRuntime(t3Home, srv.port);

    const report = await inspectT3Code({
      home,
      busHome,
      env: {},
      which: (c) => c === "t3",
    });
    expect(report.token.state).toBe("ok");
    expect(report.runtime.state).toBe("ok");
    expect(report.mcpAuth).toEqual({ state: "ok", threadCount: 1 });

    // Run full doctor output check (must never contain secret)
    const out: string[] = [];
    const ctx = {
      stdout: { write: (s: string) => out.push(s), isTTY: false },
      stderr: { write: (s: string) => out.push(s), isTTY: false },
      env: {},
      cwd: home,
      userHome: home,
      home: busHome,
      which: (c: string) => c === "t3",
      service: {
        ensure: async () => ({}),
        remove: async () => ({}),
        cli: () => ["oa-bus"],
        argv: () => ["oa-bus"],
      },
      status: async () => {
        throw Object.assign(new Error("down"), { code: "ENOENT" });
      },
      exec: async () => ({ code: 0, stdout: "", stderr: "" }),
      fetch,
      openBrowser: async () => false,
      sleep: async () => {},
      now: () => Date.now(),
      platform: process.platform,
      nodeVersion: process.version,
      version: "0.0.0",
      style: plain,
      busCmd: "oa-bus",
      copy: copy(plain, "oa-bus"),
    } as unknown as Ctx;

    await doctor(ctx);
    const joined = out.join("");
    expect(joined).toContain("T3 Code server reachable");
    expect(joined).toContain("T3 Code MCP auth verified (1 thread visible)");
    expect(joined).not.toContain(secret);

    // Revoked token triggers doctor failure
    rejectAuth = true;
    out.length = 0;
    await doctor(ctx);
    expect(out.join("")).toContain("T3 Code bearer token was rejected");
    expect(out.join("")).not.toContain(secret);

    // Open permissions trigger doctor failure
    chmodSync(t3codeTokenPath(busHome), 0o644);
    out.length = 0;
    await doctor(ctx);
    expect(out.join("")).toContain("must have mode 0600");
    expect(out.join("")).not.toContain(secret);

    expect(uninstallT3Code({ home, busHome }).changed).toBe(true);
  });

  it("oa-bus start --app t3code spawns a thread via t3_thread_launch", async () => {
    const home = makeTmp("oa-t3-start-");
    const busHome = join(home, ".oa-bus");
    const t3Home = join(home, ".t3");
    const projDir = join(home, "my-app");
    mkdirSync(projDir, { recursive: true });
    const secret = "t3_start_secret";
    writeT3CodeToken(busHome, { token: secret, source: "cli" });

    const launchedCalls: Array<Record<string, unknown>> = [];
    const srv = await startMockServer((req, body, res) => {
      if (req.headers.authorization !== `Bearer ${secret}`) {
        res.writeHead(401);
        res.end();
        return;
      }
      const parsed = JSON.parse(body) as {
        params?: { name?: string; arguments?: Record<string, unknown> };
      };
      if (parsed.params?.name === "t3_thread_launch") {
        launchedCalls.push(parsed.params.arguments ?? {});
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            jsonrpc: "2.0",
            id: 1,
            result: {
              structuredContent: {
                threadId: "thr-spawned-7",
                title: "Billing",
                cwd: projDir,
              },
            },
          }),
        );
        return;
      }
      res.writeHead(404);
      res.end();
    });
    writeRuntime(t3Home, srv.port);

    const registered: Array<Record<string, unknown>> = [];
    const ctx = {
      stdout: { write: () => {}, isTTY: false },
      stderr: { write: () => {}, isTTY: false },
      env: {},
      cwd: projDir,
      userHome: home,
      home: busHome,
      which: () => false,
      service: {
        ensure: async () => ({}),
        remove: async () => ({}),
        cli: () => ["oa-bus"],
      },
      registerLaunch: async (req: Record<string, unknown>) => {
        registered.push(req);
        return { v: 1, id: "1", type: "launch_registered", ok: true };
      },
      fetch,
      exec: async () => ({ code: 0, stdout: "", stderr: "" }),
      openBrowser: async () => false,
      sleep: async () => {},
      now: () => Date.now(),
      platform: process.platform,
      nodeVersion: process.version,
      version: "0.0.0",
      style: plain,
      busCmd: "oa-bus",
      copy: copy(plain, "oa-bus"),
    } as unknown as Ctx;

    const outcome = await executeStart(
      {
        name: "Billing",
        app: "t3code",
        dir: projDir,
        message: "Investigate invoice retry bug",
      },
      ctx,
    );

    expect(outcome).toEqual({
      ok: true,
      roleName: "Billing",
      kind: "t3code",
      folder: projDir,
      appLabel: "T3 Code",
      displayDir: "~/my-app",
      threadId: "thr-spawned-7",
    });
    expect(registered).toHaveLength(1);
    expect(registered[0]).toMatchObject({
      mode: "start",
      kind: "t3code",
      roleName: "Billing",
      cwd: projDir,
    });
    expect(launchedCalls).toEqual([
      {
        cwd: projDir,
        title: "Billing",
        message: "Investigate invoice retry bug",
      },
    ]);

    // Missing token fails cleanly before launching
    uninstallT3Code({ home, busHome });
    const failOutcome = await executeStart(
      {
        name: "Billing2",
        app: "t3code",
        dir: projDir,
        message: "Hello",
      },
      ctx,
    );
    expect(failOutcome.ok).toBe(false);
    if (!failOutcome.ok) {
      expect(failOutcome.error).toContain("token is missing");
    }
  });
});
