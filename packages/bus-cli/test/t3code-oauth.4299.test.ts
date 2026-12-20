// #4299: `oa-bus install --t3code-oauth` says what T3 Code's sign-in page
// asks before it opens, keeps the access T3 granted, and doctor warns about a
// ceiling only when real threads run above it.
import {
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
  type AgentRecord,
  createT3CodeTransport,
  inspectT3CodeToken,
  readT3CodeToken,
  t3codeTokenPath,
} from "@oa/bus-daemon";
import { INSTANCE_SENDER_NAME } from "@oa/bus-protocol";
import { afterEach, describe, expect, it, vi } from "vitest";
import { main } from "../src/main.ts";
import {
  formatT3CodeCeilingWarning,
  inspectT3Code,
  installT3Code,
  t3codeOAuthSteps,
} from "../src/steps/t3code.ts";
import { fakeCtx, HUB, LABEL, NS, status, TOKEN } from "./fake.ts";

const SIG = Buffer.alloc(32, 0x5a).toString("base64url");
const SERVER_INFO = { name: "t3code-test", version: "0.1.0" };
const cleanup: (() => Promise<void> | void)[] = [];

afterEach(async () => {
  vi.useRealTimers();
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
  pageSize?: number;
  denied?: boolean;
  revoked?: boolean;
  exchangeFailed?: boolean;
  tokenType?: string;
  unavailable?: boolean;
}) {
  const home = tmp("oa-4299-cli-");
  const busHome = join(home, ".oa-bus");
  const t3Home = join(home, ".t3");
  mkdirSync(join(t3Home, "userdata"), { recursive: true });
  let redirect = "";
  const sent: Record<string, unknown>[] = [];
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
        if (opts.denied) target.searchParams.set("error", "access_denied");
        else target.searchParams.set("code", "code-1");
        target.searchParams.set("state", u.searchParams.get("state") ?? "");
        res.writeHead(302, { location: target.toString() });
        res.end();
        return;
      }
      if (u.pathname === "/oauth/token") {
        if (opts.exchangeFailed) return json(400, { error: "invalid_grant" });
        return json(200, {
          access_token: opts.token,
          token_type: opts.tokenType ?? "Bearer",
          expires_in: 3600,
          ...(opts.scope ? { scope: opts.scope } : {}),
        });
      }
      if (u.pathname === "/mcp") {
        if (opts.unavailable) return json(503, { error: "unavailable" });
        if (
          opts.revoked ||
          req.headers.authorization !== `Bearer ${opts.token}`
        )
          return json(401, { error: "invalid_token" });
        const rpc = JSON.parse(body) as {
          id?: unknown;
          method?: string;
          params?: { name?: string; arguments?: Record<string, unknown> };
        };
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
        const args = rpc.params?.arguments ?? {};
        if (rpc.params?.name === "t3_thread_send") {
          sent.push(args);
          return json(200, {
            jsonrpc: "2.0",
            id: rpc.id,
            result: { structuredContent: { delivery: "started" } },
          });
        }
        if (rpc.params?.name !== "t3_thread_list" || !args.allProjects)
          return json(400, { error: "unexpected call" });
        const start = Number(args.cursor ?? 0);
        const end = start + (opts.pageSize ?? opts.threads.length);
        return json(200, {
          jsonrpc: "2.0",
          id: rpc.id,
          result: {
            structuredContent: {
              threads: opts.threads.slice(start, end),
              nextCursor: end < opts.threads.length ? end : null,
            },
          },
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
  const openBrowser = async (url: string) => {
    order.push("open");
    const r = await fetch(url, { redirect: "manual" });
    const loc = r.headers.get("location");
    if (loc) await fetch(loc);
    return true;
  };
  const authorize = () =>
    installT3Code({
      ...deps,
      preferOAuth: true,
      oauthTimeoutMs: 5_000,
      print: (line) => order.push(`print:${line}`),
      openBrowser,
    });
  return { deps, busHome, order, authorize, openBrowser, sent, opts, t3Home };
}

function approveMachine(busHome: string) {
  mkdirSync(busHome, { recursive: true });
  const machine = { hub: HUB, label: LABEL, machine_token: TOKEN };
  writeFileSync(join(busHome, "machine.json"), JSON.stringify(machine), {
    mode: 0o600,
  });
}

describe("#4991 T3 Code pairing and delivery", () => {
  it("reports a missing T3 Code server only when explicitly requested", async () => {
    const home = tmp("oa-4991-cli-");
    const busHome = join(home, ".oa-bus");
    approveMachine(busHome);
    for (const explicit of [false, true]) {
      const ctx = fakeCtx({
        userHome: home,
        home: busHome,
        status: async () => status(),
      });
      const argv = ["install", "--no-service", "--json"];
      if (explicit) argv.push("--t3code-oauth");
      expect(await main(argv, () => ctx)).toBe(explicit ? 1 : 0);
      expect(JSON.parse(ctx.raw())).toMatchObject(
        explicit
          ? {
              ok: false,
              t3code_error: expect.stringContaining("Start T3 Code"),
            }
          : { ok: true },
      );
      expect(
        ctx
          .err()
          .join("\n")
          .match(/Start T3 Code/g) ?? [],
      ).toHaveLength(explicit ? 1 : 0);
    }
  });

  it("uses the CLI's OAuth grant for a comment, holds mail on revocation and retries once after re-pairing", async () => {
    const threadId = "mcp:28f1c33a-87db-4449-8815-bb6069384797";
    const title = "Review";
    const w = await world({
      token: sessionToken({ scopes: OPERATE, rtc: "full-access" }),
      threads: [{ threadId, title, runtimeMode: "full-access" }],
    });
    const previous = w.opts.token;
    approveMachine(w.busHome);
    const roster = status({
      namespaces: [
        {
          namespace: NS,
          agents: [
            { name: title, kind: "t3code", machine: LABEL, state: "live" },
          ],
        },
      ],
    });
    const command = async (...argv: string[]) => {
      const ctx = fakeCtx({
        home: w.busHome,
        userHome: w.deps.home,
        env: w.deps.env,
        which: w.deps.which,
        openBrowser: w.openBrowser,
        status: async () => roster,
      });
      const instanceFetch = ctx.fetch;
      ctx.fetch = (url, init) =>
        String(url).startsWith("http://127.0.0.1:")
          ? fetch(url, init)
          : instanceFetch(url, init);
      const code = await main(argv, () => ctx);
      const output = ctx.all().join("\n");
      expect(output).not.toContain(previous);
      expect(output).not.toContain(w.opts.token);
      return { code, output, stdout: ctx.raw() };
    };
    const install = () =>
      command("install", "--t3code-oauth", "--no-service", "--json");
    const first = await install();
    expect(first.code).toBe(0);
    expect(JSON.parse(first.stdout)).toMatchObject({ ok: true });
    expect(first.output).toContain("+ Create link");
    expect(first.stdout).not.toContain("Sign-in code");
    expect(statSync(t3codeTokenPath(w.busHome)).mode & 0o777).toBe(0o600);
    expect(readT3CodeToken(w.busHome)).toBe(previous);
    const healthy = await command("doctor");
    expect(healthy.output).toContain("1 thread visible");
    expect(healthy.output).toContain("Full access");
    const rosterView = await command("status", "--agents");
    expect(rosterView.code).toBe(0);
    expect(rosterView.output).toMatch(/Review.*T3 Code/);

    const logs: string[] = [];
    const deliver = createT3CodeTransport({
      busHome: w.busHome,
      t3codeHome: w.t3Home,
      log: (msg) => logs.push(msg),
    });
    const agent: AgentRecord = {
      ref: `t3code:${threadId}`,
      kind: "t3code",
      busName: title,
      proposedName: title,
      pid: process.pid,
      global: false,
      namespace: NS,
      cwd: w.deps.home,
      live: true,
    };
    const mail = {
      msg_id: "123456789ABCDEFG",
      from_name: INSTANCE_SENDER_NAME,
      namespace: NS,
      body: "New comment on the plan",
    };
    expect(await deliver(agent, mail)).toEqual({ ok: true });
    expect(w.sent).toEqual([
      expect.objectContaining({
        threadId,
        clientRequestId: mail.msg_id,
        mode: "auto",
        message: expect.stringContaining(mail.body),
      }),
    ]);

    w.opts.revoked = true;
    const next = {
      ...mail,
      msg_id: "123456789ABCDEFH",
      from_name: "Builder",
      body: "Ready for review",
    };
    expect(await deliver(agent, next)).toEqual({ ok: false, reason: "queued" });
    expect(logs.join("\n")).toContain("install --t3code-oauth");
    expect(logs.join("\n")).not.toContain(previous);
    const doctor = await command("doctor");
    expect(doctor.output).toContain("token was rejected");
    expect(doctor.output).toContain("install --t3code-oauth");
    expect(doctor.output).not.toContain("T3 Code wired");

    w.opts.token = sessionToken({
      sid: "s2",
      scopes: OPERATE,
      rtc: "full-access",
    });
    const rejected = await install();
    expect(rejected.code).toBe(1);
    expect(JSON.parse(rejected.stdout)).toMatchObject({
      ok: false,
      t3code_error: expect.stringContaining("rejected"),
    });
    expect(readT3CodeToken(w.busHome)).toBe(previous);
    w.opts.revoked = false;
    expect((await install()).code).toBe(0);
    expect(readT3CodeToken(w.busHome)).toBe(w.opts.token);
    expect(await deliver(agent, next)).toEqual({ ok: true });
    expect(await deliver(agent, next)).toEqual({ ok: true });
    expect(w.sent.map((s) => s.clientRequestId)).toEqual([
      mail.msg_id,
      next.msg_id,
    ]);
  });

  it("distinguishes an explicit denial from an unsuccessful token exchange without replacing the old token", async () => {
    const w = await world({ token: "original", threads: [] });
    expect((await w.authorize()).ok).toBe(true);
    w.opts.denied = true;
    w.opts.token = "replacement";
    expect((await w.authorize()).notes.join("\n")).toContain("denied");
    w.opts.denied = false;
    w.opts.exchangeFailed = true;
    expect((await w.authorize()).notes.join("\n")).toContain("exchange");
    w.opts.exchangeFailed = false;
    w.opts.unavailable = true;
    expect((await w.authorize()).notes.join("\n")).toContain(
      "Could not verify",
    );
    expect(readT3CodeToken(w.busHome)).toBe("original");
  });

  it("does not save or print a malformed OAuth bearer", async () => {
    for (const [tokenType, token] of [
      ["Basic", "secret-value"],
      ["Bearer", "secret-value\nfake"],
      ["Bearer", " secret-value "],
    ] as const) {
      const w = await world({ token, tokenType, threads: [] });
      const result = await w.authorize();
      expect(result.ok).toBe(false);
      expect(result.notes.join("\n")).not.toContain("secret-value");
      expect(readT3CodeToken(w.busHome)).toBeNull();
    }
  });

  it("times out with instructions to get a new code", async () => {
    const w = await world({ token: "unused", threads: [] });
    let opened: () => void;
    const launched = new Promise<void>((resolve) => {
      opened = resolve;
    });
    const result = installT3Code({
      ...w.deps,
      preferOAuth: true,
      openBrowser: async () => {
        vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
        opened();
        return true;
      },
    });
    await launched;
    await vi.advanceTimersByTimeAsync(299_999);
    expect(vi.getTimerCount()).toBeGreaterThan(0);
    await vi.advanceTimersByTimeAsync(1);
    expect((await result).notes.join("\n")).toMatch(/Timed out.*fresh code/);
    expect(readT3CodeToken(w.busHome)).toBeNull();
  });

  it("does not silently ignore later pages when a list cursor stalls", async () => {
    const w = await world({
      token: "opaque",
      threads: [{ threadId: "a" }],
    });
    expect((await w.authorize()).ok).toBe(true);
    w.opts.pageSize = 0;
    expect((await inspectT3Code(w.deps)).mcpAuth).toMatchObject({
      state: "unreachable",
      message: expect.stringContaining("cursor"),
    });
  });

  it.each(["failed launcher", "--no-open"])(
    "keeps the printed URL usable with %s",
    async (mode) => {
      const w = await world({ token: "manual", threads: [] });
      let printed: (url: string) => void;
      const manualUrl = new Promise<string>((resolve) => {
        printed = resolve;
      });
      const result = installT3Code({
        ...w.deps,
        preferOAuth: true,
        oauthTimeoutMs: 5_000,
        print: (line) => {
          const url = line.match(
            /http:\/\/127\.0\.0\.1:\d+\/oauth\/authorize\?\S+/,
          )?.[0];
          if (url) printed(url);
        },
        openBrowser: mode === "failed launcher" ? async () => false : undefined,
      });
      await w.openBrowser(await manualUrl);
      expect(await result).toMatchObject({ ok: true, source: "oauth" });
      expect(readT3CodeToken(w.busHome)).toBe("manual");
    },
  );
});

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
    expect(printed).toContain(
      "Settings → Sharing & access and click + Create link",
    );
    expect(printed).toContain("Do not click Use in another app (MCP)");
    expect(printed).toContain("Copy code");
    expect(printed).toContain("t3 auth pairing create");
    expect(printed).toContain(
      "Paste the code into the Sign-in code field on the browser page",
    );
    expect(printed).toContain("Full access");
    expect(printed).toContain("Auto for Auto threads");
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
    expect(lines.join("\n")).toContain(
      "Read only lets oa-bus see threads but blocks sending",
    );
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
      pageSize: 1,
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
