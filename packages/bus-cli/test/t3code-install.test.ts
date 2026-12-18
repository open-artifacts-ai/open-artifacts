import { createHash } from "node:crypto";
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
import { type AddressInfo, createConnection } from "node:net";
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
import { install } from "../src/commands/install.ts";
import { executeStart, start } from "../src/commands/start.ts";
import type { Ctx } from "../src/context.ts";
import { copy } from "../src/copy.ts";
import { parse } from "../src/index.ts";
import {
  checkAdapters,
  installAdapters,
  uninstallAdapters,
} from "../src/steps/adapters.ts";
import {
  formatT3CodeWrongSubjectDetail,
  hasT3Code,
  inspectT3Code,
  installT3Code,
  uninstallT3Code,
} from "../src/steps/t3code.ts";
import type { Style } from "../src/term.ts";
import { deviceCode, fakeCtx, HUB, LABEL, status, TOKEN } from "./fake.ts";

const plain: Style = { color: "none", dark: false, utf8: false };
const VALID_TEST_SIG = Buffer.alloc(32, 0x5a).toString("base64url");
const TEST_SERVER_INFO = { name: "t3code-test", version: "0.1.0" };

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
      startedAt: new Date().toISOString(),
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

function replyToAuthProbe(body: string, res: ServerResponse) {
  const { id, method } = JSON.parse(body);
  if (method === "notifications/initialized") {
    res.writeHead(202);
    res.end();
    return;
  }
  const result =
    method === "initialize"
      ? {
          protocolVersion: "2025-06-18",
          capabilities: {},
          serverInfo: TEST_SERVER_INFO,
        }
      : { structuredContent: { threads: [{ threadId: "thr-1" }] } };
  res.writeHead(200, { "content-type": "application/json" });
  res.end(JSON.stringify({ jsonrpc: "2.0", id, result }));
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
      "--subject",
      "mcp-client",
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

  it("hasT3Code requires T3CODE_HOME to be a directory, not a regular file", () => {
    const home = makeTmp("oa-t3-dircheck-");
    const regularFile = join(home, "not-a-dir");
    writeFileSync(regularFile, "plain file");
    expect(
      hasT3Code({
        home,
        which: () => false,
        env: { T3CODE_HOME: regularFile },
      }),
    ).toBe(false);

    const realDir = join(home, "real-t3-dir");
    mkdirSync(realDir, { recursive: true });
    expect(
      hasT3Code({
        home,
        which: () => false,
        env: { T3CODE_HOME: realDir },
      }),
    ).toBe(true);
  });

  it("falls back to interactive loopback PKCE authorization_code OAuth matching T3 contract, fails cleanly headless, and blocks non-loopback endpoints", async () => {
    const home = makeTmp("oa-t3-oauth-home-");
    const busHome = join(home, ".oa-bus");
    const t3Home = join(home, ".t3");
    const oauthToken = "t3_oauth_loopback_pkce_tok";

    let registeredClientId = "";
    let registeredRedirectUri = "";
    let issuedCode = "";
    let expectedChallenge = "";
    let sawClientCredentials = false;

    const srv = await startMockServer((req, body, res) => {
      const origin = `http://127.0.0.1:${srv.port}`;
      const u = new URL(req.url ?? "/", origin);
      if (u.pathname === "/.well-known/oauth-authorization-server") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            authorization_endpoint: `${origin}/oauth/authorize`,
            token_endpoint: `${origin}/oauth/token`,
            registration_endpoint: `${origin}/oauth/register`,
            grant_types_supported: ["authorization_code"],
            code_challenge_methods_supported: ["S256"],
          }),
        );
        return;
      }
      if (u.pathname === "/oauth/register") {
        const reg = JSON.parse(body) as {
          grant_types?: string[];
          response_types?: string[];
          token_endpoint_auth_method?: string;
          redirect_uris?: string[];
        };
        if (
          reg.grant_types?.includes("client_credentials") ||
          reg.token_endpoint_auth_method !== "none"
        ) {
          sawClientCredentials = true;
          res.writeHead(400, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: "invalid_client_metadata" }));
          return;
        }
        expect(reg.grant_types).toEqual(["authorization_code"]);
        expect(reg.response_types).toEqual(["code"]);
        expect(reg.token_endpoint_auth_method).toBe("none");
        expect(reg.redirect_uris).toHaveLength(1);
        expect(reg.redirect_uris?.[0]).toMatch(
          /^http:\/\/127\.0\.0\.1:\d+\/callback$/,
        );
        registeredClientId = "t3-public-pkce-client";
        registeredRedirectUri = reg.redirect_uris?.[0] ?? "";
        res.writeHead(201, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            client_id: registeredClientId,
            token_endpoint_auth_method: "none",
          }),
        );
        return;
      }
      if (u.pathname === "/oauth/authorize") {
        expect(u.searchParams.get("response_type")).toBe("code");
        expect(u.searchParams.get("client_id")).toBe(registeredClientId);
        expect(u.searchParams.get("redirect_uri")).toBe(registeredRedirectUri);
        expect(u.searchParams.get("code_challenge_method")).toBe("S256");
        expectedChallenge = u.searchParams.get("code_challenge") ?? "";
        expect(expectedChallenge.length).toBeGreaterThan(20);
        const state = u.searchParams.get("state") ?? "";
        issuedCode = "t3_auth_code_123";
        const redirectTarget = new URL(registeredRedirectUri);
        redirectTarget.searchParams.set("code", issuedCode);
        redirectTarget.searchParams.set("state", state);
        res.writeHead(302, { location: redirectTarget.toString() });
        res.end();
        return;
      }
      if (u.pathname === "/oauth/token") {
        const params = new URLSearchParams(body);
        if (params.get("grant_type") === "client_credentials") {
          sawClientCredentials = true;
          res.writeHead(400, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: "unsupported_grant_type" }));
          return;
        }
        expect(params.get("grant_type")).toBe("authorization_code");
        expect(params.get("code")).toBe(issuedCode);
        expect(params.get("client_id")).toBe(registeredClientId);
        expect(params.get("redirect_uri")).toBe(registeredRedirectUri);
        expect(params.get("client_secret")).toBeNull();
        const verifier = params.get("code_verifier") ?? "";
        const computed = createHash("sha256")
          .update(verifier)
          .digest("base64url");
        expect(computed).toBe(expectedChallenge);
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ access_token: oauthToken }));
        return;
      }
      if (u.pathname === "/mcp") {
        expect(req.headers.authorization).toBe(`Bearer ${oauthToken}`);
        return replyToAuthProbe(body, res);
      }
      res.writeHead(404);
      res.end();
    });

    writeRuntime(t3Home, srv.port);

    // 1. Headless (no openBrowser) fails cleanly with actionable CLI guidance and never sends client_credentials.
    const headlessRes = await installT3Code({
      home,
      busHome,
      env: {},
      which: () => false,
      exec: async () => ({ code: 127, stdout: "", stderr: "not found" }),
    });
    expect(headlessRes.ok).toBe(false);
    expect(headlessRes.notes.join("\n")).toContain("t3 auth session issue");
    expect(sawClientCredentials).toBe(false);
    expect(inspectT3CodeToken(busHome).state).toBe("none");

    // 2. Interactive browser PKCE authorization_code flow ignores malformed/stray/bad-state callbacks
    //    (replying HTTP 400/404 and keeping the callback server open) and succeeds on the valid callback.
    let malformedResponse = "";
    let strayStatus = 0;
    let badStateStatus = 0;
    let badStateErrStatus = 0;
    let validStatus = 0;
    const sendRawRequest = (port: number, rawHttp: string): Promise<string> =>
      new Promise((resolve, reject) => {
        const sock = createConnection({ host: "127.0.0.1", port }, () => {
          sock.write(rawHttp);
        });
        const chunks: Buffer[] = [];
        sock.on("data", (c: Buffer) => chunks.push(c));
        sock.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
        sock.on("error", reject);
      });
    const r = await installT3Code({
      home,
      busHome,
      env: {},
      which: () => false,
      exec: async () => ({ code: 127, stdout: "", stderr: "not found" }),
      openBrowser: async (authUrl) => {
        const authParsed = new URL(authUrl);
        const cbBase = new URL(authParsed.searchParams.get("redirect_uri")!);
        // Malformed request target that reaches the handler and fails new URL(...) -> 400 "Bad request", server stays open
        malformedResponse = await sendRawRequest(
          Number(cbBase.port),
          "GET http://[::1/callback HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n",
        );
        // Stray favicon probe -> 404, server stays open
        strayStatus = (await fetch(new URL("/favicon.ico", cbBase.origin)))
          .status;
        // Bad-state callback -> 400, server stays open
        const badUrl = new URL(cbBase.toString());
        badUrl.searchParams.set("code", "forged_code");
        badUrl.searchParams.set("state", "wrong_state");
        badStateStatus = (await fetch(badUrl)).status;
        // Bad-state error callback -> 400, server stays open
        const badErrUrl = new URL(cbBase.toString());
        badErrUrl.searchParams.set("error", "access_denied");
        badErrUrl.searchParams.set("state", "wrong_state");
        badStateErrStatus = (await fetch(badErrUrl)).status;
        // Real matching callback -> 200, flow succeeds
        const authRes = await fetch(authUrl, { redirect: "manual" });
        const loc = authRes.headers.get("location");
        if (loc) validStatus = (await fetch(loc)).status;
        return true;
      },
      oauthTimeoutMs: 5_000,
    });
    expect(malformedResponse).toMatch(/^HTTP\/1\.1 400\b/);
    expect(malformedResponse).toContain("Bad request");
    expect(strayStatus).toBe(404);
    expect(badStateStatus).toBe(400);
    expect(badStateErrStatus).toBe(400);
    expect(validStatus).toBe(200);
    expect(r.ok).toBe(true);
    expect(r.source).toBe("oauth");
    expect(sawClientCredentials).toBe(false);
    expect(readT3CodeToken(busHome)).toBe(oauthToken);
    expect(statSync(t3codeTokenPath(busHome)).mode & 0o777).toBe(0o600);
    const tokInfo = inspectT3CodeToken(busHome);
    expect(tokInfo.state).toBe("ok");
    if (tokInfo.state === "ok") {
      expect(tokInfo.record.origin).toBe(srv.origin);
    }

    // 3. Non-loopback OAuth endpoints must be refused (SSRF guard) before opening browser.
    const evilHome = makeTmp("oa-t3-oauth-evil-");
    const evilBus = join(evilHome, ".oa-bus");
    const evilT3 = join(evilHome, ".t3");
    const evilSrv = await startMockServer((req, _body, res) => {
      if (req.url === "/.well-known/oauth-authorization-server") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            authorization_endpoint: "https://evil.example.com/oauth/authorize",
            token_endpoint: "https://evil.example.com/oauth/token",
          }),
        );
        return;
      }
      res.writeHead(404);
      res.end();
    });
    writeRuntime(evilT3, evilSrv.port);
    const evilOpen = vi.fn(async () => true);
    const evilRes = await installT3Code({
      home: evilHome,
      busHome: evilBus,
      env: {},
      which: () => false,
      exec: async () => ({ code: 127, stdout: "", stderr: "" }),
      openBrowser: evilOpen,
    });
    expect(evilRes.ok).toBe(false);
    expect(evilOpen).not.toHaveBeenCalled();
    expect(inspectT3CodeToken(evilBus).state).toBe("none");
  });

  it("re-issues token during install when existing token is rejected with 401", async () => {
    const home = makeTmp("oa-t3-reissue-");
    const busHome = join(home, ".oa-bus");
    const t3Home = join(home, ".t3");

    const srv = await startMockServer((req, body, res) => {
      if (req.headers.authorization !== "Bearer t3_fresh_new") {
        res.writeHead(401, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "revoked" }));
        return;
      }
      const parsed = JSON.parse(body) as { id?: unknown; method?: string };
      if (parsed.method === "initialize") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            jsonrpc: "2.0",
            id: parsed.id,
            result: {
              protocolVersion: "2025-06-18",
              capabilities: {},
              serverInfo: TEST_SERVER_INFO,
            },
          }),
        );
        return;
      }
      if (parsed.method === "notifications/initialized") {
        res.writeHead(202);
        res.end();
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          jsonrpc: "2.0",
          id: parsed.id,
          result: { structuredContent: { threads: [] } },
        }),
      );
    });
    writeT3CodeToken(busHome, {
      token: "t3_revoked_old",
      origin: srv.origin,
      t3Home,
      source: "cli",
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

    let rejectAuth = false;
    const srv = await startMockServer((req, body, res) => {
      if (rejectAuth || req.headers.authorization !== `Bearer ${secret}`) {
        res.writeHead(401, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "unauthorized" }));
        return;
      }
      const parsed = JSON.parse(body) as { id?: unknown; method?: string };
      if (parsed.method === "initialize") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            jsonrpc: "2.0",
            id: parsed.id,
            result: {
              protocolVersion: "2025-06-18",
              capabilities: {},
              serverInfo: TEST_SERVER_INFO,
            },
          }),
        );
        return;
      }
      if (parsed.method === "notifications/initialized") {
        res.writeHead(202);
        res.end();
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          jsonrpc: "2.0",
          id: parsed.id,
          result: {
            structuredContent: {
              threads: [{ threadId: "thr-a", title: "Thread A" }],
            },
          },
        }),
      );
    });
    writeT3CodeToken(busHome, {
      token: secret,
      origin: srv.origin,
      t3Home,
      source: "cli",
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
    expect(joined).toContain("1 thread visible");
    expect(joined).toContain("runtime_mode_escalation_denied");
    expect(joined).toContain("--t3code-oauth");
    expect(joined).not.toContain(secret);

    // Revoked token triggers doctor failure (without claiming wired, and names T3 Code restart)
    rejectAuth = true;
    out.length = 0;
    await doctor(ctx);
    expect(out.join("")).toContain("T3 Code bearer token was rejected");
    expect(out.join("")).toContain("restart T3 Code");
    expect(out.join("")).not.toContain("T3 Code wired");
    expect(out.join("")).not.toContain(secret);

    // Wrong-subject token triggers explicit subject diagnostic even before server restart advice
    const wrongSubToken = `${Buffer.from(
      JSON.stringify({
        v: 1,
        kind: "session",
        sid: "s-bad-sub",
        sub: "cli-issued-session",
      }),
    ).toString("base64url")}.${VALID_TEST_SIG}`;
    writeT3CodeToken(busHome, {
      token: wrongSubToken,
      origin: srv.origin,
      t3Home,
      source: "cli",
    });
    out.length = 0;
    await doctor(ctx);
    expect(out.join("")).toContain("cli-issued-session");
    expect(out.join("")).toContain("mcp-client");
    expect(out.join("")).not.toContain(wrongSubToken);

    // Open permissions trigger doctor failure
    chmodSync(t3codeTokenPath(busHome), 0o644);
    out.length = 0;
    await doctor(ctx);
    expect(out.join("")).toContain("must have mode 0600");
    expect(out.join("")).not.toContain(secret);

    expect(uninstallT3Code({ home, busHome }).changed).toBe(true);
  });

  it("oa-bus start --app t3code resolves projectId (or scratch), rejects raw cwd, and rolls back role reservation on launch failure", async () => {
    const home = makeTmp("oa-t3-start-");
    const busHome = join(home, ".oa-bus");
    const t3Home = join(home, ".t3");
    const projDir = join(home, "my-app");
    const unmatchedDir = join(home, "unmatched-folder");
    mkdirSync(projDir, { recursive: true });
    mkdirSync(unmatchedDir, { recursive: true });
    const secret = "t3_start_secret";

    const launchedCalls: Array<Record<string, unknown>> = [];
    let launchError: "invalid_request" | "capability_denied" | undefined;
    let projectListMode: "ok" | "http500" | "malformed" = "ok";
    const srv = await startMockServer((req, body, res) => {
      if (req.headers.authorization !== `Bearer ${secret}`) {
        res.writeHead(401);
        res.end();
        return;
      }
      const parsed = JSON.parse(body) as {
        id?: unknown;
        method?: string;
        params?: { name?: string; arguments?: Record<string, unknown> };
      };
      if (parsed.method === "initialize") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            jsonrpc: "2.0",
            id: parsed.id,
            result: {
              protocolVersion: "2025-06-18",
              capabilities: {},
              serverInfo: TEST_SERVER_INFO,
            },
          }),
        );
        return;
      }
      if (parsed.method === "notifications/initialized") {
        res.writeHead(202);
        res.end();
        return;
      }
      if (parsed.params?.name === "t3_project_list") {
        // The matching project is on page two. A partial lookup must never
        // send a project's task to Scratch.
        if (parsed.params.arguments?.cursor === undefined) {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(
            JSON.stringify({
              jsonrpc: "2.0",
              id: parsed.id,
              result: {
                structuredContent: {
                  projects: [
                    {
                      id: "another-project",
                      workspaceRoot: join(home, "other"),
                    },
                  ],
                  nextCursor: 1,
                },
              },
            }),
          );
          return;
        }
        if (projectListMode === "http500") {
          res.writeHead(500, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: "db down" }));
          return;
        }
        if (projectListMode === "malformed") {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(
            JSON.stringify({
              jsonrpc: "2.0",
              id: parsed.id,
              result: { structuredContent: { wrongKey: [] } },
            }),
          );
          return;
        }
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            jsonrpc: "2.0",
            id: parsed.id,
            result: {
              structuredContent: {
                projects: [
                  {
                    id: "proj-my-app",
                    name: "my-app",
                    workspaceRoot: projDir,
                  },
                ],
              },
            },
          }),
        );
        return;
      }
      if (parsed.params?.name === "t3_thread_launch") {
        const args = parsed.params.arguments ?? {};
        // T3 0.1.13 expects exactly one of projectId and scratch: true.
        if (
          Object.hasOwn(args, "cwd") ||
          (args.scratch === true
            ? Object.hasOwn(args, "projectId")
            : args.projectId !== "proj-my-app")
        ) {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(
            JSON.stringify({
              jsonrpc: "2.0",
              id: parsed.id,
              result: {
                isError: true,
                content: [
                  {
                    type: "text",
                    text: "Expected a real project or scratch: true, without cwd",
                  },
                ],
              },
            }),
          );
          return;
        }
        if (launchError) {
          const code = launchError;
          launchError = undefined;
          res.writeHead(200, { "content-type": "application/json" });
          res.end(
            JSON.stringify({
              jsonrpc: "2.0",
              id: parsed.id,
              result: {
                isError: true,
                content: [
                  {
                    type: "text",
                    text: JSON.stringify({
                      code,
                      message:
                        code === "invalid_request"
                          ? `Pass modelSelection: the project has no default model. ${secret}`
                          : `Read only. ${secret}`,
                    }),
                  },
                ],
              },
            }),
          );
          return;
        }
        launchedCalls.push(args);
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            jsonrpc: "2.0",
            id: parsed.id,
            result: {
              structuredContent: {
                threadId: `thr-spawned-${launchedCalls.length}`,
                title: args.title,
                cwd: args.projectId === "proj-my-app" ? projDir : unmatchedDir,
              },
            },
          }),
        );
        return;
      }
      res.writeHead(404);
      res.end();
    });
    writeT3CodeToken(busHome, {
      token: secret,
      origin: srv.origin,
      t3Home,
      source: "cli",
    });
    writeRuntime(t3Home, srv.port);

    // Stateful role reservations to prove rollback unblocks immediate retry.
    const activeRoles = new Set<string>();
    const registered: Array<Record<string, unknown>> = [];
    const canceled: Array<Record<string, unknown>> = [];
    const errors: string[] = [];
    const ctx = {
      stdout: { write: () => {}, isTTY: false },
      stderr: { write: (line: string) => errors.push(line), isTTY: false },
      restoreState: async () => ({ running: 0, saved: [] }),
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
        const key = String(req.roleName ?? "").toLowerCase();
        if (activeRoles.has(key)) {
          return { ok: false, reason: "role_exists" as const };
        }
        activeRoles.add(key);
        registered.push(req);
        return { ok: true };
      },
      cancelLaunch: async (req: Record<string, unknown>) => {
        const key = String(req.roleName ?? "").toLowerCase();
        const removed = activeRoles.delete(key);
        canceled.push(req);
        return { removed };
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

    // 1. First attempt fails during t3_thread_launch -> reservation is rolled back.
    launchError = "invalid_request";
    const failedOnce = await start(
      {
        name: "Billing",
        app: "t3code",
        dir: projDir,
        message: "Investigate invoice retry bug",
      },
      ctx,
    );
    expect(failedOnce).toBe(1);
    expect(errors.join("")).toContain("Choose a default model");
    expect(errors.join("")).not.toContain(secret);
    expect(canceled).toHaveLength(1);
    expect(activeRoles.has("billing")).toBe(false);

    // 2. Immediate retry with the same roleName succeeds and resolves projectId from t3_project_list.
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
      threadId: "thr-spawned-1",
    });
    expect(launchedCalls[0]).toEqual({
      projectId: "proj-my-app",
      title: "Billing",
      message: "Investigate invoice retry bug",
    });

    // 3. An unmatched folder uses T3's scratch flag (never a fake project ID).
    const scratchOutcome = await executeStart(
      {
        name: "ScratchHelper",
        app: "t3code",
        dir: unmatchedDir,
        message: "Quick scratch task",
      },
      ctx,
    );
    expect(scratchOutcome.ok).toBe(true);
    expect(launchedCalls[1]).toEqual({
      scratch: true,
      title: "ScratchHelper",
      message: "Quick scratch task",
    });

    // 3b. t3_project_list HTTP 500 or malformed response fails closed, never launches into scratch,
    //     and rolls back the role reservation.
    const launchedBeforeFail = launchedCalls.length;
    projectListMode = "http500";
    const list500 = await executeStart(
      {
        name: "ListFail500",
        app: "t3code",
        dir: projDir,
        message: "Should abort on 500",
      },
      ctx,
    );
    expect(list500.ok).toBe(false);
    expect(launchedCalls).toHaveLength(launchedBeforeFail);
    expect(activeRoles.has("listfail500")).toBe(false);

    projectListMode = "malformed";
    const listMalformed = await executeStart(
      {
        name: "ListFailBad",
        app: "t3code",
        dir: projDir,
        message: "Should abort on malformed",
      },
      ctx,
    );
    expect(listMalformed.ok).toBe(false);
    expect(launchedCalls).toHaveLength(launchedBeforeFail);
    expect(activeRoles.has("listfailbad")).toBe(false);
    projectListMode = "ok";

    // The full recovery command must survive the CLI's terminal formatting.
    const expectRecovery = async (reason: string) => {
      errors.length = 0;
      const code = await start(
        { name: "Billing2", app: "t3code", dir: projDir, message: "Hello" },
        ctx,
      );
      expect(code).toBe(1);
      expect(errors.join("")).toContain(reason);
      expect(errors.join("")).toContain("oa-bus install --t3code-oauth");
      expect(errors.join("")).not.toContain(secret);
      expect(activeRoles.has("billing2")).toBe(false);
    };
    launchError = "capability_denied";
    await expectRecovery(
      "Full access for Full access threads or Auto for Auto threads",
    );
    writeT3CodeToken(busHome, {
      token: "revoked",
      origin: srv.origin,
      t3Home,
      source: "oauth",
    });
    await expectRecovery("to reconnect");
    uninstallT3Code({ home, busHome });
    await expectRecovery("token is missing");
  });

  it("rejects install instead of reporting success when live T3 server rejects CLI token, and re-issues wrong-subject tokens even offline", async () => {
    const home = makeTmp("oa-t3-livecheck-");
    const busHome = join(home, ".oa-bus");
    const t3Home = join(home, ".t3");
    mkdirSync(t3Home, { recursive: true });

    const badSubTok = `${Buffer.from(
      JSON.stringify({
        v: 1,
        kind: "session",
        sid: "s-old",
        sub: "cli-issued-session",
      }),
    ).toString("base64url")}.${VALID_TEST_SIG}`;
    const goodSubTok = `${Buffer.from(
      JSON.stringify({
        v: 1,
        kind: "session",
        sid: "s-good",
        sub: "mcp-client",
      }),
    ).toString("base64url")}.${VALID_TEST_SIG}`;

    // 1. Offline: existing token with sub=cli-issued-session is re-issued to mcp-client
    writeT3CodeToken(busHome, {
      token: badSubTok,
      t3Home,
      source: "cli",
    });
    const offlineCalls: string[][] = [];
    const offlineRes = await installT3Code({
      home,
      busHome,
      env: { T3CODE_HOME: t3Home },
      which: (c) => c === "t3",
      exec: async (cmd, args) => {
        offlineCalls.push([cmd, ...args]);
        return { code: 0, stdout: `${goodSubTok}\n`, stderr: "" };
      },
    });
    expect(offlineRes.ok).toBe(true);
    expect(offlineRes.changed).toBe(true);
    expect(readT3CodeToken(busHome)).toBe(goodSubTok);
    expect(offlineCalls[0]).toEqual([
      "t3",
      "auth",
      "session",
      "issue",
      "--subject",
      "mcp-client",
      "--label",
      "oa-bus",
      "--token-only",
      "--base-dir",
      t3Home,
    ]);

    // 2. Live server rejects CLI token with 401 -> installT3Code fails closed and installAdapters skips t3code
    uninstallT3Code({ home, busHome });
    const srv = await startMockServer((req, body, res) => {
      if (req.headers.authorization === `Bearer ${goodSubTok}`) {
        const parsed = JSON.parse(body) as { id?: unknown; method?: string };
        if (parsed.method === "initialize") {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(
            JSON.stringify({
              jsonrpc: "2.0",
              id: parsed.id,
              result: {
                protocolVersion: "2025-06-18",
                capabilities: {},
                serverInfo: TEST_SERVER_INFO,
              },
            }),
          );
          return;
        }
        if (parsed.method === "notifications/initialized") {
          res.writeHead(202);
          res.end();
          return;
        }
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            jsonrpc: "2.0",
            id: parsed.id,
            result: { structuredContent: { threads: [] } },
          }),
        );
        return;
      }
      res.writeHead(401, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "invalid_mcp_credential" }));
    });
    writeRuntime(t3Home, srv.port);

    const rejectedRes = await installT3Code({
      home,
      busHome,
      env: { T3CODE_HOME: t3Home },
      which: (c) => c === "t3",
      exec: async () => ({ code: 0, stdout: `${badSubTok}\n`, stderr: "" }),
    });
    expect(rejectedRes.ok).toBe(false);
    expect(rejectedRes.notes.join("\n")).toContain("rejected");
    expect(inspectT3CodeToken(busHome).state).toBe("none");

    const adaptersRes = await installAdapters({
      home,
      busHome,
      env: { T3CODE_HOME: t3Home },
      busBin: ["/usr/local/bin/oa-bus"],
      assets: { pi: "", opencodePlugin: "" },
      which: (c) => c === "t3",
      exec: async () => ({ code: 0, stdout: `${badSubTok}\n`, stderr: "" }),
    });
    expect(adaptersRes.installed).not.toContain("t3code");
    expect(adaptersRes.skipped.map((s) => s.harness)).toContain("t3code");
    expect(adaptersRes.t3codeAuthFailed).toBeDefined();
  });

  it("surfaces CLI runtimeModeCeiling limitation in install & doctor and supports explicit --t3code-oauth route for full-access", async () => {
    const parsedFlag = parse(["install", "--t3code-oauth"]);
    expect(parsedFlag.cmd === "install" && parsedFlag.t3codeOauth).toBe(true);

    const home = makeTmp("oa-t3-ceiling-");
    const busHome = join(home, ".oa-bus");
    const t3Home = join(home, ".t3");
    mkdirSync(t3Home, { recursive: true });

    const cliLimitedTok = `${Buffer.from(
      JSON.stringify({
        v: 1,
        kind: "session",
        sid: "s-cli",
        sub: "mcp-client",
      }),
    ).toString("base64url")}.${VALID_TEST_SIG}`;
    const oauthFullTok = `${Buffer.from(
      JSON.stringify({
        v: 1,
        kind: "session",
        sid: "s-oauth",
        sub: "mcp-client",
        rtc: "full-access",
      }),
    ).toString("base64url")}.${VALID_TEST_SIG}`;

    let registeredRedirect = "";
    const srv = await startMockServer((req, body, res) => {
      const origin = `http://127.0.0.1:${srv.port}`;
      const u = new URL(req.url ?? "/", origin);
      if (u.pathname === "/.well-known/oauth-authorization-server") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            authorization_endpoint: `${origin}/oauth/authorize`,
            token_endpoint: `${origin}/oauth/token`,
            registration_endpoint: `${origin}/oauth/register`,
            grant_types_supported: ["authorization_code"],
            code_challenge_methods_supported: ["S256"],
          }),
        );
        return;
      }
      if (u.pathname === "/oauth/register") {
        const reg = JSON.parse(body) as { redirect_uris?: string[] };
        registeredRedirect = reg.redirect_uris?.[0] ?? "";
        res.writeHead(201, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            client_id: "t3-oauth-client",
            token_endpoint_auth_method: "none",
          }),
        );
        return;
      }
      if (u.pathname === "/oauth/authorize") {
        const target = new URL(registeredRedirect);
        target.searchParams.set("code", "code-full");
        target.searchParams.set("state", u.searchParams.get("state") ?? "");
        res.writeHead(302, { location: target.toString() });
        res.end();
        return;
      }
      if (u.pathname === "/oauth/token") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ access_token: oauthFullTok }));
        return;
      }
      if (u.pathname === "/mcp") return replyToAuthProbe(body, res);
      res.writeHead(404);
      res.end();
    });
    writeRuntime(t3Home, srv.port);

    // 1. CLI token without rtc -> install succeeds with explicit delivery limitation warning (NOT silent green)
    const cliRes = await installT3Code({
      home,
      busHome,
      env: { T3CODE_HOME: t3Home },
      which: (c) => c === "t3",
      exec: async () => ({ code: 0, stdout: `${cliLimitedTok}\n`, stderr: "" }),
    });
    expect(cliRes.ok).toBe(true);
    expect(cliRes.limitedCeiling).toBe("approval-required");
    expect(cliRes.notes.join("\n")).toContain("runtime_mode_escalation_denied");
    expect(cliRes.notes.join("\n")).toContain("--t3code-oauth");

    // 2. Explicit preferOAuth (--t3code-oauth) bypasses CLI token and obtains full-access OAuth token with no ceiling warning
    const cliExec = vi.fn(async () => ({
      code: 0,
      stdout: `${cliLimitedTok}\n`,
      stderr: "",
    }));
    const oauthRes = await installT3Code({
      home,
      busHome,
      env: { T3CODE_HOME: t3Home },
      which: (c) => c === "t3",
      exec: cliExec,
      preferOAuth: true,
      openBrowser: async (authUrl) => {
        const authR = await fetch(authUrl, { redirect: "manual" });
        const loc = authR.headers.get("location");
        if (loc) await fetch(loc);
        return true;
      },
      oauthTimeoutMs: 5_000,
    });
    expect(oauthRes.ok).toBe(true);
    expect(oauthRes.source).toBe("oauth");
    expect(oauthRes.limitedCeiling).toBeUndefined();
    expect(oauthRes.notes).toEqual([]);
    expect(cliExec).not.toHaveBeenCalled();
    expect(readT3CodeToken(busHome)).toBe(oauthFullTok);

    const docReport = await inspectT3Code({
      home,
      busHome,
      env: { T3CODE_HOME: t3Home },
      which: (c) => c === "t3",
    });
    expect(docReport.tokenCeiling).toEqual({
      state: "full",
      ceiling: "full-access",
    });
  });

  it("enforces offline T3CODE_HOME binding, untrimmed sub check, malformed dotted CLI rejection, and never persists wrong-subject tokens on 500/timeout", async () => {
    const home = makeTmp("oa-t3-offline-");
    const busHome = join(home, ".oa-bus");
    const homeA = join(home, "t3-a");
    const homeB = join(home, "t3-b");
    mkdirSync(homeA, { recursive: true });
    mkdirSync(homeB, { recursive: true });

    const tokA = `${Buffer.from(
      JSON.stringify({ v: 1, kind: "session", sid: "s-a", sub: "mcp-client" }),
    ).toString("base64url")}.${VALID_TEST_SIG}`;
    const tokB = `${Buffer.from(
      JSON.stringify({ v: 1, kind: "session", sid: "s-b", sub: "mcp-client" }),
    ).toString("base64url")}.${VALID_TEST_SIG}`;
    const paddedSubTok = `${Buffer.from(
      JSON.stringify({
        v: 1,
        kind: "session",
        sid: "s-pad",
        sub: " mcp-client ",
      }),
    ).toString("base64url")}.${VALID_TEST_SIG}`;

    // 1. Offline re-install after switching T3CODE_HOME from homeA to homeB MUST NOT reuse token bound to homeA
    writeT3CodeToken(busHome, { token: tokA, t3Home: homeA, source: "cli" });
    const switched = await installT3Code({
      home,
      busHome,
      env: { T3CODE_HOME: homeB },
      which: (c) => c === "t3",
      exec: async () => ({ code: 0, stdout: `${tokB}\n`, stderr: "" }),
    });
    expect(switched.ok).toBe(true);
    expect(switched.changed).toBe(true);
    expect(readT3CodeToken(busHome)).toBe(tokB);
    const inspectedB = inspectT3CodeToken(busHome);
    expect(inspectedB.state === "ok" && inspectedB.record.t3_home).toBe(homeB);

    // 2. Stored token with untrimmed whitespace sub (" mcp-client ") is NOT reused offline
    writeT3CodeToken(busHome, {
      token: paddedSubTok,
      t3Home: homeB,
      source: "cli",
    });
    const reissuedPad = await installT3Code({
      home,
      busHome,
      env: { T3CODE_HOME: homeB },
      which: (c) => c === "t3",
      exec: async () => ({ code: 0, stdout: `${tokB}\n`, stderr: "" }),
    });
    expect(reissuedPad.ok).toBe(true);
    expect(reissuedPad.changed).toBe(true);
    expect(readT3CodeToken(busHome)).toBe(tokB);

    // 3. Legitimately opaque stored token IS reused offline when T3CODE_HOME matches
    writeT3CodeToken(busHome, {
      token: "t3_legit_opaque_tok",
      t3Home: homeB,
      source: "cli",
    });
    const execUnused = vi.fn(async () => ({ code: 0, stdout: "", stderr: "" }));
    const opaqueKept = await installT3Code({
      home,
      busHome,
      env: { T3CODE_HOME: homeB },
      which: (c) => c === "t3",
      exec: execUnused,
    });
    expect(opaqueKept.ok).toBe(true);
    expect(opaqueKept.changed).toBe(false);
    expect(execUnused).not.toHaveBeenCalled();

    // 4. Fresh malformed dotted CLI output is rejected offline and NEVER persisted
    uninstallT3Code({ home, busHome });
    for (const badCli of ["error.dotted.output", "not_base64.sig", "foo."]) {
      const badRes = await installT3Code({
        home,
        busHome,
        env: { T3CODE_HOME: homeB },
        which: (c) => c === "t3",
        exec: async () => ({ code: 0, stdout: `${badCli}\n`, stderr: "" }),
      });
      expect(badRes.ok).toBe(false);
      expect(inspectT3CodeToken(busHome).state).toBe("none");
    }

    // 5. Never persist a fresh token with a known wrong subject even if live probe returns HTTP 500
    const srv500 = await startMockServer((_req, _body, res) => {
      res.writeHead(500, { "content-type": "text/plain" });
      res.end("temporary failure");
    });
    writeRuntime(homeB, srv500.port);
    const wrongSubOn500 = await installT3Code({
      home,
      busHome,
      env: { T3CODE_HOME: homeB },
      which: (c) => c === "t3",
      exec: async () => ({ code: 0, stdout: `${paddedSubTok}\n`, stderr: "" }),
    });
    expect(wrongSubOn500.ok).toBe(false);
    expect(inspectT3CodeToken(busHome).state).toBe("none");
  });

  it("never prints unverified ANSI, newline, or arbitrary subject claims verbatim in install or doctor output", async () => {
    const home = makeTmp("oa-t3-sub-sanitize-");
    const busHome = join(home, ".oa-bus");
    const t3Home = join(home, ".t3");
    mkdirSync(t3Home, { recursive: true });

    const hostileSubjects = [
      "\x1b[31mFAKE_RED\x1b[0m",
      "bad-sub\n✓ Fake green check",
      "secret-internal-claim-xyz-999",
    ];

    expect(formatT3CodeWrongSubjectDetail("cli-issued-session")).toContain(
      "cli-issued-session",
    );
    for (const sub of hostileSubjects) {
      expect(formatT3CodeWrongSubjectDetail(sub)).toBe(
        "token subject is not 'mcp-client'",
      );

      const hostileTok = `${Buffer.from(
        JSON.stringify({ v: 1, kind: "session", sid: "s-hostile", sub }),
      ).toString("base64url")}.${VALID_TEST_SIG}`;

      // Offline install must reject without printing raw subject
      const res = await installT3Code({
        home,
        busHome,
        env: { T3CODE_HOME: t3Home },
        which: (c) => c === "t3",
        exec: async () => ({ code: 0, stdout: `${hostileTok}\n`, stderr: "" }),
      });
      expect(res.ok).toBe(false);
      const installText = res.notes.join("\n");
      expect(installText).toContain("token subject is not 'mcp-client'");
      expect(installText).not.toContain("FAKE_RED");
      expect(installText).not.toContain("Fake green check");
      expect(installText).not.toContain("secret-internal-claim-xyz-999");
      expect(installText).not.toContain("\x1b[31m");

      // Doctor must reject without printing raw subject (even offline!)
      writeT3CodeToken(busHome, { token: hostileTok, t3Home, source: "cli" });
      const report = await inspectT3Code({
        home,
        busHome,
        env: { T3CODE_HOME: t3Home },
        which: (c) => c === "t3",
      });
      expect(report.mcpAuth?.state).toBe("unauthorized");
      if (report.mcpAuth?.state === "unauthorized") {
        expect(report.mcpAuth.cause).toBe("subject");
        expect(report.mcpAuth.tokenSubject).toBeUndefined();
      }
      const out: string[] = [];
      const ctx = {
        stdout: { write: (s: string) => out.push(s), isTTY: false },
        stderr: { write: (s: string) => out.push(s), isTTY: false },
        env: { T3CODE_HOME: t3Home },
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
      const docOut = out.join("");
      expect(docOut).toContain("token subject is not 'mcp-client'");
      expect(docOut).not.toContain("FAKE_RED");
      expect(docOut).not.toContain("Fake green check");
      expect(docOut).not.toContain("secret-internal-claim-xyz-999");
      expect(docOut).not.toContain("\x1b[31m");
      uninstallT3Code({ home, busHome });
    }
  });

  it("headless install exits non-zero and reports ok:false in JSON on T3 bearer rejection while still configuring other harnesses", async () => {
    const t3Srv = await startMockServer((_req, _body, res) => {
      res.writeHead(401, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "invalid_mcp_credential" }));
    });
    const badSubTok = `${Buffer.from(
      JSON.stringify({
        v: 1,
        kind: "session",
        sid: "s-bad",
        sub: "cli-issued-session",
      }),
    ).toString("base64url")}.${VALID_TEST_SIG}`;

    const makeHeadlessCtx = () => {
      const ctx = fakeCtx({
        which: (c: string) => c === "pi" || c === "t3",
        exec: vi.fn(async (cmd: string) => {
          if (cmd === "t3") {
            return { code: 0, stdout: `${badSubTok}\n`, stderr: "" };
          }
          return { code: 0, stdout: "", stderr: "" };
        }),
        fetch: vi.fn(
          async (url: string | URL | Request, init?: RequestInit) => {
            const s = String(url);
            if (s.startsWith(t3Srv.origin)) {
              return fetch(url, init);
            }
            if (s.endsWith("/bus/device")) {
              return deviceCode();
            }
            if (s.includes("/skill.md")) {
              return new Response(
                "---\nname: open-artifacts-oa-test\n---\n\n# skill\n",
                { status: 200, headers: { "content-type": "text/markdown" } },
              );
            }
            return Response.json({ status: "approved", machine_token: TOKEN });
          },
        ) as unknown as typeof fetch,
        service: {
          kind: "launchd" as const,
          ensure: vi.fn(async () => ({})),
          remove: vi.fn(async () => ({})),
          cli: () => ["oa-bus"],
        },
        status: vi.fn(async () => status()),
      });
      const t3Home = join(ctx.userHome, ".t3");
      writeRuntime(t3Home, t3Srv.port);
      ctx.env = { ...ctx.env, T3CODE_HOME: t3Home };
      return ctx;
    };

    // 1. Plain headless install -> exits 1, reports T3 error on stderr, AND still configures Pi!
    const ctxPlain = makeHeadlessCtx();
    const codePlain = await install({ label: LABEL, hub: HUB }, ctxPlain);
    expect(codePlain).toBe(1);
    expect(ctxPlain.err().join("\n")).toContain("T3 Code setup failed");
    expect(
      existsSync(join(ctxPlain.userHome, ".pi/agent/extensions/oa-bus.ts")),
    ).toBe(true);

    // 2. JSON headless install -> exits 1, JSON stdout has ok: false and t3code_error, AND Pi still configured!
    const ctxJson = makeHeadlessCtx();
    const codeJson = await install(
      { label: LABEL, hub: HUB, json: true },
      ctxJson,
    );
    expect(codeJson).toBe(1);
    const jsonLine = ctxJson.out().at(-1) ?? "";
    const parsedJson = JSON.parse(jsonLine) as {
      ok: boolean;
      t3code_error?: string;
    };
    expect(parsedJson.ok).toBe(false);
    expect(parsedJson.t3code_error).toContain("rejected");
    expect(
      existsSync(join(ctxJson.userHome, ".pi/agent/extensions/oa-bus.ts")),
    ).toBe(true);
  });

  it("headless install() exits non-zero with JSON ok:false when stored token is rejected (401) and t3 CLI is missing", async () => {
    const t3Srv = await startMockServer((_req, _body, res) => {
      res.writeHead(401, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "revoked_token" }));
    });

    const makeStored401NoCliCtx = () => {
      const ctx = fakeCtx({
        // Pi is present, t3 CLI is NOT on PATH (T3 is detected via T3CODE_HOME dir).
        which: (c: string) => c === "pi",
        exec: vi.fn(async () => ({
          code: 127,
          stdout: "",
          stderr: "not found",
        })),
        fetch: vi.fn(
          async (url: string | URL | Request, init?: RequestInit) => {
            const s = String(url);
            if (s.startsWith(t3Srv.origin)) {
              return fetch(url, init);
            }
            if (s.endsWith("/bus/device")) {
              return deviceCode();
            }
            if (s.includes("/skill.md")) {
              return new Response(
                "---\nname: open-artifacts-oa-test\n---\n\n# skill\n",
                { status: 200, headers: { "content-type": "text/markdown" } },
              );
            }
            return Response.json({ status: "approved", machine_token: TOKEN });
          },
        ) as unknown as typeof fetch,
        service: {
          kind: "launchd" as const,
          ensure: vi.fn(async () => ({})),
          remove: vi.fn(async () => ({})),
          cli: () => ["oa-bus"],
        },
        status: vi.fn(async () => status()),
      });
      const t3Home = join(ctx.userHome, ".t3");
      writeRuntime(t3Home, t3Srv.port);
      writeT3CodeToken(ctx.home, {
        token: "t3_stored_revoked_tok",
        origin: t3Srv.origin,
        t3Home,
        source: "oauth",
      });
      ctx.env = { ...ctx.env, T3CODE_HOME: t3Home };
      return ctx;
    };

    const ctxPlain = makeStored401NoCliCtx();
    const codePlain = await install({ label: LABEL, hub: HUB }, ctxPlain);
    expect(codePlain).toBe(1);
    expect(ctxPlain.err().join("\n")).toContain("T3 Code setup failed");
    expect(ctxPlain.err().join("\n")).toContain("rejected");
    expect(
      existsSync(join(ctxPlain.userHome, ".pi/agent/extensions/oa-bus.ts")),
    ).toBe(true);

    const ctxJson = makeStored401NoCliCtx();
    const codeJson = await install(
      { label: LABEL, hub: HUB, json: true },
      ctxJson,
    );
    expect(codeJson).toBe(1);
    const jsonLine = ctxJson.out().at(-1) ?? "";
    const parsedJson = JSON.parse(jsonLine) as {
      ok: boolean;
      t3code_error?: string;
    };
    expect(parsedJson.ok).toBe(false);
    expect(parsedJson.t3code_error).toContain("rejected");
    expect(
      existsSync(join(ctxJson.userHome, ".pi/agent/extensions/oa-bus.ts")),
    ).toBe(true);
  });

  it("start.ts fetch adapter preserves Response.body stream and cancels oversized responses cleanly", async () => {
    const home = makeTmp("oa-t3-start-stream-");
    const busHome = join(home, ".oa-bus");
    const t3Home = join(home, ".t3");
    const projDir = join(home, "proj");
    mkdirSync(projDir, { recursive: true });
    const secret = "t3_start_stream_tok";

    // Bind a real loopback server solely so inspectT3CodeRuntime's listening-port check passes.
    const srv = await startMockServer((_req, _body, res) => {
      res.writeHead(200);
      res.end();
    });
    writeRuntime(t3Home, srv.port);
    writeT3CodeToken(busHome, {
      token: secret,
      origin: srv.origin,
      t3Home,
      source: "cli",
    });

    let streamCancelled = false;
    let unboundedTextCalled = false;
    let chunksEnqueued = 0;
    const activeRoles = new Set<string>();

    const streamingFetch = vi.fn(
      async (_url: string | URL | Request, init?: RequestInit) => {
        const parsed = JSON.parse(String(init?.body ?? "{}")) as {
          id?: unknown;
          method?: string;
        };
        if (parsed.method === "initialize") {
          return new Response(
            JSON.stringify({
              jsonrpc: "2.0",
              id: parsed.id,
              result: {
                protocolVersion: "2025-06-18",
                capabilities: {},
                serverInfo: TEST_SERVER_INFO,
              },
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        if (parsed.method === "notifications/initialized") {
          return new Response(null, { status: 202 });
        }
        // Return an oversized streaming body (> MAX_MCP_RESPONSE_BYTES = 4 MiB) without content-length
        const stream = new ReadableStream<Uint8Array>({
          pull(controller) {
            chunksEnqueued++;
            controller.enqueue(new Uint8Array(1024 * 1024));
          },
          cancel() {
            streamCancelled = true;
          },
        });
        const resp = new Response(stream, {
          status: 200,
          headers: { "content-type": "application/json" },
        });
        Object.defineProperty(resp, "text", {
          value: async () => {
            unboundedTextCalled = true;
            throw new Error(
              "start.ts must preserve body stream and never buffer via res.text()",
            );
          },
        });
        return resp;
      },
    ) as unknown as typeof fetch;

    const ctx = {
      stdout: { write: () => {}, isTTY: false },
      stderr: { write: () => {}, isTTY: false },
      env: { T3CODE_HOME: t3Home },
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
        activeRoles.add(String(req.roleName ?? "").toLowerCase());
        return { ok: true };
      },
      cancelLaunch: async (req: Record<string, unknown>) => {
        const removed = activeRoles.delete(
          String(req.roleName ?? "").toLowerCase(),
        );
        return { removed };
      },
      fetch: streamingFetch,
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
        name: "StreamCheck",
        app: "t3code",
        dir: projDir,
        message: "Hello",
      },
      ctx,
    );
    expect(outcome.ok).toBe(false);
    if (!outcome.ok) {
      expect(outcome.error).toContain("size limit");
    }
    expect(streamCancelled).toBe(true);
    expect(unboundedTextCalled).toBe(false);
    expect(chunksEnqueued).toBeLessThanOrEqual(6);
    expect(activeRoles.has("streamcheck")).toBe(false);
  });

  it("offline doctor fails consistently with offline install when stored token is missing t3_home binding", async () => {
    const home = makeTmp("oa-t3-doc-nohome-");
    const busHome = join(home, ".oa-bus");
    const t3Home = join(home, ".t3");
    mkdirSync(t3Home, { recursive: true });

    // Origin-only stored record (missing t3_home) with no running T3 server
    writeT3CodeToken(busHome, {
      token: "t3_origin_only_tok",
      origin: "http://127.0.0.1:3773",
      source: "cli",
    });

    const report = await inspectT3Code({
      home,
      busHome,
      env: { T3CODE_HOME: t3Home },
      which: (c) => c === "t3",
    });
    expect(report.runtime.state).toBe("none");
    expect(report.mcpAuth).toMatchObject({
      state: "unauthorized",
      cause: "binding",
    });

    const out: string[] = [];
    const ctx = {
      stdout: { write: (s: string) => out.push(s), isTTY: false },
      stderr: { write: (s: string) => out.push(s), isTTY: false },
      env: { T3CODE_HOME: t3Home },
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

    const code = await doctor(ctx);
    const joined = out.join("");
    expect(code).toBe(1);
    expect(joined).toContain("not bound to T3CODE_HOME");
    expect(joined).not.toContain("T3 Code wired");
  });

  it("matches help text and CLI parser for --t3code-oauth (install only, not add)", () => {
    const helpLines = copy(plain, "oa-bus").help();
    const flagsStart = helpLines.indexOf("Flags");
    expect(flagsStart).toBeGreaterThan(-1);
    const flagLines = helpLines.slice(flagsStart);
    const oauthLines = flagLines
      .map((line, idx) => ({ line, idx }))
      .filter(({ line }) => line.includes("--t3code-oauth"));
    expect(oauthLines).toHaveLength(1);
    const installIdx = flagLines.findIndex((l) => l.startsWith("  install "));
    const addIdx = flagLines.findIndex((l) => l.startsWith("  add "));
    expect(installIdx).toBeGreaterThan(-1);
    expect(addIdx).toBeGreaterThan(installIdx);
    expect(oauthLines[0]!.idx).toBeGreaterThan(installIdx);
    expect(oauthLines[0]!.idx).toBeLessThan(addIdx);
    const help = helpLines.join("\n");
    expect(help).toContain(
      "Settings → Sharing & access and click + Create link",
    );
    expect(help).toContain("Do not click Use in another app (MCP)");
    expect(help).toContain("t3 auth pairing create");
    expect(help).toContain("Sign-in code");
    expect(help).toContain("Full access");
    expect(help).toContain("Auto for Auto threads");
    expect(help).toContain("Read only");

    const parsedInstall = parse(["install", "--t3code-oauth"]);
    expect(parsedInstall.cmd === "install" && parsedInstall.t3codeOauth).toBe(
      true,
    );
    expect(() =>
      parse(["add", "https://oa.example.com", "--t3code-oauth"]),
    ).toThrow(/--t3code-oauth does not apply to oa-bus add/);
  });
});
