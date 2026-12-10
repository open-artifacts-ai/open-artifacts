// #4299: `oa-bus install --t3code-oauth` says what T3 Code's sign-in page
// asks before it opens, keeps the access T3 granted, and doctor warns about a
// ceiling only when real threads run above it.
import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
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
import { inspectT3CodeToken } from "@oa/bus-daemon";
import { afterEach, describe, expect, it } from "vitest";
import {
  formatT3CodeCeilingWarning,
  inspectT3Code,
  installT3Code,
  t3codeOAuthSteps,
} from "../src/steps/t3code.ts";

const SIG = Buffer.alloc(32, 0x5a).toString("base64url");
const SERVER_INFO = { name: "t3code-test", version: "0.1.0" };
const cleanup: (() => Promise<void> | void)[] = [];

afterEach(async () => {
  while (cleanup.length > 0) await cleanup.pop()?.();
});

function tmp(prefix: string): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

const sessionToken = (claims: Record<string, unknown>) =>
  `${Buffer.from(
    JSON.stringify({
      v: 1,
      kind: "session",
      sid: "s1",
      sub: "mcp-client",
      ...claims,
    }),
  ).toString("base64url")}.${SIG}`;

const OPERATE = ["orchestration:read", "orchestration:operate"];

/** A T3 Code server with OAuth endpoints that issues `token`, and an MCP thread list. */
async function world(opts: {
  token: string;
  scope?: string;
  threads: Record<string, unknown>[];
}) {
  const home = tmp("oa-4299-cli-");
  const busHome = join(home, ".oa-bus");
  const t3Home = join(home, ".t3");
  mkdirSync(join(t3Home, "userdata"), { recursive: true });
  let redirect = "";
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      const body = Buffer.concat(chunks).toString("utf8");
      const origin = `http://127.0.0.1:${port}`;
      const u = new URL(req.url ?? "/", origin);
      const json = (status: number, v: unknown) => {
        res.writeHead(status, { "content-type": "application/json" });
        res.end(JSON.stringify(v));
      };
      if (u.pathname === "/.well-known/oauth-authorization-server")
        return json(200, {
          authorization_endpoint: `${origin}/oauth/authorize`,
          token_endpoint: `${origin}/oauth/token`,
          registration_endpoint: `${origin}/oauth/register`,
          grant_types_supported: ["authorization_code"],
          code_challenge_methods_supported: ["S256"],
        });
      if (u.pathname === "/oauth/register") {
        redirect =
          (JSON.parse(body) as { redirect_uris?: string[] })
            .redirect_uris?.[0] ?? "";
        return json(201, {
          client_id: "c1",
          token_endpoint_auth_method: "none",
        });
      }
      if (u.pathname === "/oauth/authorize") {
        const target = new URL(redirect);
        target.searchParams.set("code", "code-1");
        target.searchParams.set("state", u.searchParams.get("state") ?? "");
        res.writeHead(302, { location: target.toString() });
        res.end();
        return;
      }
      if (u.pathname === "/oauth/token")
        return json(200, {
          access_token: opts.token,
          token_type: "Bearer",
          expires_in: 3600,
          ...(opts.scope ? { scope: opts.scope } : {}),
        });
      if (u.pathname === "/mcp") {
        const rpc = JSON.parse(body) as { id?: unknown; method?: string };
        if (rpc.method === "initialize")
          return json(200, {
            jsonrpc: "2.0",
            id: rpc.id,
            result: {
              protocolVersion: "2025-06-18",
              capabilities: {},
              serverInfo: SERVER_INFO,
            },
          });
        if (rpc.method === "notifications/initialized") {
          res.writeHead(202);
          res.end();
          return;
        }
        return json(200, {
          jsonrpc: "2.0",
          id: rpc.id,
          result: { structuredContent: { threads: opts.threads } },
        });
      }
      res.writeHead(404);
      res.end();
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const { port } = server.address() as AddressInfo;
  cleanup.push(() => new Promise<void>((r) => server.close(() => r())));
  writeFileSync(
    join(t3Home, "userdata", "server-runtime.json"),
    JSON.stringify({
      version: 1,
      pid: process.pid,
      port,
      origin: `http://127.0.0.1:${port}`,
      startedAt: new Date().toISOString(),
    }),
    { mode: 0o600 },
  );
  const order: string[] = [];
  const deps = {
    home,
    busHome,
    env: { T3CODE_HOME: t3Home },
    which: (c: string) => c === "t3",
    exec: async () => ({ code: 1, stdout: "", stderr: "unused" }),
  };
  const authorize = () =>
    installT3Code({
      ...deps,
      preferOAuth: true,
      oauthTimeoutMs: 5_000,
      print: (line) => order.push(`print:${line}`),
      openBrowser: async (url) => {
        order.push("open");
        const r = await fetch(url, { redirect: "manual" });
        const loc = r.headers.get("location");
        if (loc) await fetch(loc);
        return true;
      },
    });
  return { deps, busHome, order, authorize };
}

describe("#4299 oa-bus install --t3code-oauth", () => {
  it("prints the Sign-in code and Full access steps before the browser opens", async () => {
    const w = await world({
      token: sessionToken({ scopes: OPERATE, rtc: "full-access" }),
      threads: [{ threadId: "thr-1", runtimeMode: "full-access" }],
    });
    const r = await w.authorize();
    expect(r).toMatchObject({ ok: true, source: "oauth", notes: [] });
    const opened = w.order.indexOf("open");
    const printed = w.order.slice(0, opened).join("\n");
    expect(opened).toBeGreaterThan(0);
    expect(printed).toContain("Settings → Sharing & access");
    expect(printed).toContain("t3 auth pairing create");
    expect(printed).toContain("Sign-in code");
    expect(printed).toContain("Full access");
    expect(printed).toContain("Approve");
    expect(printed).toContain("/oauth/authorize?");
    expect(printed).not.toContain("—");

    // What T3 granted is kept, and doctor sees full access: no warning.
    const tok = inspectT3CodeToken(w.busHome);
    expect(tok.state === "ok" && tok.record.access).toBe("full-access");
    const report = await inspectT3Code(w.deps);
    expect(report.tokenCeiling).toEqual({
      state: "full",
      ceiling: "full-access",
    });
  });

  it("the steps name the wait and the read-only trap", () => {
    const lines = t3codeOAuthSteps(
      "http://127.0.0.1:1/oauth/authorize",
      60_000,
    );
    expect(lines.join("\n")).toContain("Read only lets oa-bus see threads");
    expect(lines.join("\n")).toContain("60 s");
  });

  it("records full access from the OAuth scope for an opaque token", async () => {
    const w = await world({
      token: "t3_opaque_full",
      scope:
        "orchestration:read orchestration:operate settings:write source-control:write",
      threads: [],
    });
    expect((await w.authorize()).notes).toEqual([]);
    const report = await inspectT3Code(w.deps);
    expect(report.tokenCeiling).toEqual({
      state: "full",
      ceiling: "full-access",
    });
  });
});

describe("#4299 doctor's ceiling warning is judged against real threads", () => {
  it("an 'auto' token with only auto threads gets no warning", async () => {
    const w = await world({
      token: sessionToken({ scopes: OPERATE, rtc: "auto" }),
      threads: [
        { threadId: "thr-1", runtimeMode: "auto" },
        { threadId: "thr-2", runtimeMode: "approval-required" },
      ],
    });
    await w.authorize();
    const report = await inspectT3Code(w.deps);
    expect(report.mcpAuth).toEqual({
      state: "ok",
      threadCount: 2,
      aboveCeiling: 0,
    });
    if (report.tokenCeiling === undefined) throw new Error("no ceiling");
    expect(
      formatT3CodeCeilingWarning(report.tokenCeiling, "oauth", "oa-bus", {
        count: 0,
        total: 2,
      }),
    ).toBeNull();
  });

  it("an 'auto' token below a full-access thread warns with the count and the fix", async () => {
    const w = await world({
      token: sessionToken({ scopes: OPERATE, rtc: "auto" }),
      threads: [
        { threadId: "thr-1", runtimeMode: "auto" },
        { threadId: "thr-2", runtimeMode: "full-access" },
      ],
    });
    const r = await w.authorize();
    expect(r.limitedCeiling).toBe("auto");
    expect(r.notes.join("\n")).toContain("capped at 'auto'");
    const report = await inspectT3Code(w.deps);
    expect(report.mcpAuth).toMatchObject({ aboveCeiling: 1 });
    if (report.tokenCeiling === undefined) throw new Error("no ceiling");
    const warn = formatT3CodeCeilingWarning(
      report.tokenCeiling,
      "oauth",
      "oa-bus",
      { count: 1, total: 2 },
    );
    expect(warn).toContain("capped at 'auto', below 1 of 2 T3 Code threads");
    expect(warn).toContain("oa-bus install --t3code-oauth");
    expect(warn).toContain("Full access");
  });

  it("a read-only token always warns: it can deliver to no thread", async () => {
    const w = await world({
      token: sessionToken({ scopes: ["orchestration:read"] }),
      threads: [{ threadId: "thr-1", runtimeMode: "approval-required" }],
    });
    const r = await w.authorize();
    expect(r.limitedCeiling).toBe("read-only");
    const tok = inspectT3CodeToken(w.busHome);
    expect(tok.state === "ok" && tok.record.access).toBe("read-only");
    const report = await inspectT3Code(w.deps);
    if (report.tokenCeiling === undefined) throw new Error("no ceiling");
    expect(
      formatT3CodeCeilingWarning(report.tokenCeiling, "oauth", "oa-bus", {
        count: 1,
        total: 1,
      }),
    ).toContain("read only");
  });

  it("without thread modes it keeps the general warning", () => {
    expect(
      formatT3CodeCeilingWarning(
        { state: "limited", ceiling: "auto", inferredFromCli: false },
        "oauth",
      ),
    ).toContain("full-access threads (T3 Code's default)");
  });
});
