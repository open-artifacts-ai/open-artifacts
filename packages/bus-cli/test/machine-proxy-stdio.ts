import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import type { RequestListener } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import {
  claudeProcStartOf,
  daemonSocketPath,
  procStartOf,
  writeAgyConversation,
} from "@oa/bus-adapter-claude-code";
import { LINK_PROOF_HEADER } from "@oa/bus-ipc";
import { BUS_CAPS, PING, PONG } from "@oa/bus-protocol";
import { expect } from "vitest";
import {
  daemonHarness,
  stopAll,
  wsServer,
} from "../../bus-daemon/test/helpers.ts";
import { install } from "../src/commands/install.ts";
import { uninstall } from "../src/commands/uninstall.ts";
import { paths } from "../src/steps/adapters.ts";
import { fakeCtx } from "./fake.ts";

export async function proveBundledProxies(entry: string) {
  const home = mkdtempSync(join(tmpdir(), "oa-stdio-"));
  const busHome = join(home, "bus");
  const configDir = join(home, "claude-config");
  const sessions = join(configDir, "sessions");
  mkdirSync(sessions, { recursive: true });
  mkdirSync(busHome, { recursive: true });
  const mainBindings = new Map<string, string>();
  const secondBindings = new Map<string, string>();
  const requests: {
    expectedToken: string;
    path?: string;
    auth?: string;
    ref?: string;
    hasProof: boolean;
    name?: string;
  }[] = [];
  const logs: string[] = [];
  const token = "oa_machine_" + "1".repeat(32);
  const secondToken = "oa_machine_" + "2".repeat(32);
  const serve =
    (expectedToken: string, bound: Map<string, string>): RequestListener =>
    async (req, res) => {
      let body = "";
      for await (const chunk of req) body += chunk;
      const message = JSON.parse(body);
      const proof = req.headers[LINK_PROOF_HEADER.toLowerCase()];
      const ref =
        typeof proof === "string"
          ? bound.get(createHash("sha256").update(proof).digest("hex"))
          : undefined;
      requests.push({
        expectedToken,
        path: req.url,
        auth: req.headers.authorization,
        name: message.params?.name,
        ref,
        hasProof: proof !== undefined,
      });
      if (
        req.url !== "/mcp" ||
        req.headers.authorization !== `Bearer ${expectedToken}`
      ) {
        res.writeHead(401).end();
        return;
      }
      res.setHeader("content-type", "application/json");
      res.end(
        JSON.stringify({
          jsonrpc: "2.0",
          id: message.id,
          result:
            message.method === "initialize"
              ? { instructions: "test" }
              : { content: [{ type: "text", text: ref ?? "unlinked" }] },
        }),
      );
    };
  const second = await wsServer(0, serve(secondToken, secondBindings));
  const secondOrigin = second.url.replace("ws:", "http:").replace("/hub", "");
  const secondCwd = join(home, "second");
  mkdirSync(secondCwd);
  mkdirSync(join(busHome, "instances"), { mode: 0o700 });
  writeFileSync(
    join(busHome, "instances", "second.json"),
    JSON.stringify({
      hub: second.url,
      label: "second",
      name: "second",
      machine_token: secondToken,
    }),
    { mode: 0o600 },
  );
  const welcome = {
    v: 1,
    id: "welcome",
    type: "hello_ok",
    machine_id: "2".repeat(16),
    machine_label: "second",
    server_version: "1",
    caps: [BUS_CAPS.ids, BUS_CAPS.link, BUS_CAPS.linkArg],
  };
  let markSecondReady!: () => void;
  const secondReady = new Promise<void>((resolve) => {
    markSecondReady = resolve;
  });
  second.wss.on("connection", (ws) =>
    ws.on("message", (raw) => {
      if (String(raw) === PING) {
        ws.send(PONG);
        return;
      }
      const f = JSON.parse(String(raw));
      if (f.type === "hello") {
        ws.send(JSON.stringify(welcome));
        ws.once("pong", () => markSecondReady());
        ws.ping();
      }
      if (f.type === "link_bind") {
        secondBindings.set(f.hash, f.agent_ref);
        ws.send(JSON.stringify({ v: 1, id: f.id, type: "link_bound" }));
      }
    }),
  );
  const hub = await daemonHarness(
    {
      instancesHome: busHome,
      homeLookup: (cwd) => ({
        instance: cwd === secondCwd ? "second" : "main",
      }),
      attest: undefined,
      log: (msg) => logs.push(msg),
      socketPath: daemonSocketPath(busHome),
      claude: { sessionsDir: sessions, discover: false },
    },
    { http: serve(token, mainBindings) },
  );
  hub.onFrame((f) => {
    if (f.type === "link_bind") mainBindings.set(f.hash, f.agent_ref);
  });
  hub.toDaemon({
    id: "welcome",
    type: "hello_ok",
    machine_id: "1".repeat(16),
    machine_label: "test",
    server_version: "1",
    caps: [BUS_CAPS.ids, BUS_CAPS.link, BUS_CAPS.linkArg],
  });
  await hub.quiet();
  await secondReady;
  const origin = `http://127.0.0.1:${(hub.wss.address() as { port: number }).port}`;
  writeFileSync(
    join(busHome, "machine.json"),
    JSON.stringify({ hub: origin, label: "test", machine_token: token }),
    { mode: 0o600 },
  );

  const env = { CLAUDE_CONFIG_DIR: configDir };
  const ctx = fakeCtx({
    userHome: home,
    home: busHome,
    cwd: home,
    env,
    which: (cmd) => ["claude", "agy"].includes(cmd),
    exec: async () => ({ code: 1, stdout: "", stderr: "no CLI" }),
    platform: "linux x64",
  });
  ctx.service = { ...ctx.service, cli: () => [process.execPath, entry] };
  const hosts: ReturnType<typeof spawn>[] = [];
  try {
    const p = paths({ home, busHome, env });
    writeFileSync(
      p.claude,
      JSON.stringify({
        mcpServers: {
          second: { type: "http", url: secondOrigin + "/mcp" },
          third: { type: "http", url: "https://third.example/mcp" },
        },
      }),
    );
    const before = JSON.parse(readFileSync(p.claude, "utf8"));
    for (let i = 0; i < 2; i++)
      expect(
        await install({ noService: true }, ctx),
        ctx.all().join("\n"),
      ).toBe(0);

    for (const kind of ["agy", "claude"] as const)
      symlinkSync("/bin/bash", join(home, kind));
    const run = async (
      kind: "claude" | "agy",
      ref: string,
      proxyLane: "main" | "second" = "main",
      sessionLane: "main" | "second" = proxyLane,
    ) => {
      const sessionCwd = sessionLane === "second" ? secondCwd : home;
      const name =
        proxyLane === "main"
          ? "open-artifacts"
          : kind === "agy"
            ? "open-artifacts-second"
            : "second";
      const config = JSON.parse(
        readFileSync(kind === "agy" ? p.agyMcp : p.claude, "utf8"),
      ).mcpServers[name];
      // The attester reads the kernel's executable name. A named system shell
      // hosts the proxy and leaves Homebrew Node at its original library path.
      const host = join(home, kind);
      const child = spawn(
        host,
        ["-c", '"$@"; exit $?', kind, config.command, ...config.args],
        {
          cwd: sessionCwd,
          env: { PATH: process.env.PATH, HOME: home, ...config.env },
          stdio: ["pipe", "pipe", "pipe"],
        },
      );
      hosts.push(child);
      await once(child, "spawn");
      const pid = child.pid as number;
      if (kind === "agy")
        writeAgyConversation(busHome, {
          pid,
          procStart: procStartOf(pid) as string,
          conversationId: ref,
          cwd: sessionCwd,
        });
      else
        writeFileSync(
          join(sessions, `${pid}.json`),
          JSON.stringify({
            pid,
            sessionId: ref,
            name: "Claude fixture",
            nameSource: "user",
            procStart: claudeProcStartOf(pid),
            cwd: sessionCwd,
          }),
        );
      const lines = createInterface({ input: child.stdout })[
        Symbol.asyncIterator
      ]();
      const call = async (id: number, method: string, params: unknown) => {
        child.stdin.write(
          JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n",
        );
        const line = await lines.next();
        if (line.done)
          throw new Error("stdio proxy closed: " + child.stderr.read());
        return JSON.parse(line.value);
      };
      expect(
        (
          await call(1, "initialize", {
            protocolVersion: "2025-03-26",
            capabilities: {},
            clientInfo: { name: kind, version: "1" },
          })
        ).result.serverInfo.name,
      ).toBe("open-artifacts");
      for (const [i, name] of ["publish_artifact", "list_comments"].entries()) {
        const reply = await call(i + 2, "tools/call", {
          name,
          arguments: {},
          ...(kind === "agy"
            ? {
                _meta: {
                  "antigravity.google/conversation_id": ref,
                  "antigravity.google/root_conversation_id": ref,
                },
              }
            : {}),
        });
        if (sessionLane !== proxyLane && name === "publish_artifact") {
          expect(reply.result?.isError, logs.join("\n")).toBe(true);
          expect(reply.result?.content?.[0]?.text, logs.join("\n")).toContain(
            "wrong_instance:",
          );
          expect(reply.result?.content?.[0]?.text, logs.join("\n")).toContain(
            sessionLane,
          );
          expect(reply.result?.content?.[0]?.text, logs.join("\n")).toContain(
            proxyLane,
          );
          expect(reply.result?.content?.[0]?.text, logs.join("\n")).toContain(
            `oa-bus use ${proxyLane}`,
          );
        } else {
          expect(reply.result?.content, logs.join("\n")).toEqual([
            {
              type: "text",
              text: sessionLane === proxyLane ? ref : "unlinked",
            },
          ]);
        }
      }
      child.stdin.end();
    };
    await Promise.all([
      run("agy", "conversation-one"),
      run("agy", "conversation-two"),
    ]);
    await run("claude", "claude-session");
    await run("claude", "second-session", "second");
    await run("agy", "second-conversation", "second");
    const beforeCrossOrigin = requests.length;
    await run("claude", "main-session-on-second", "second", "main");
    const crossOrigin = requests.slice(beforeCrossOrigin).filter((r) => r.name);
    // #6213: cross-instance write (`publish_artifact`) is refused locally with
    // wrong_instance and never forwarded; read (`list_comments`) still passes unlinked.
    expect(crossOrigin).toHaveLength(1);
    expect(crossOrigin[0]?.name).toBe("list_comments");
    for (const request of crossOrigin) {
      expect(request.expectedToken).toBe(secondToken);
      expect(request.hasProof).toBe(false);
    }
    expect([...secondBindings.values()]).not.toContain(
      "main-session-on-second",
    );
    // A listening, unenrolled origin would observe even an unauthenticated initialize.
    let thirdRequests = 0;
    const third = await wsServer(0, (_req, res) => {
      thirdRequests++;
      res.end();
    });
    const rejected = spawn(
      process.execPath,
      [
        entry,
        "mcp-artifacts",
        "--instance",
        third.url.replace("ws:", "http:").replace("/hub", ""),
      ],
      {
        env: { HOME: home, OA_BUS_HOME: busHome },
        stdio: ["ignore", "ignore", "pipe"],
      },
    );
    expect((await once(rejected, "exit"))[0]).toBe(1);
    expect(thirdRequests).toBe(0);
    // 5 same-lane runs × 3 requests (initialize + 2 tools) + 1 cross-origin run × 2 requests (initialize + read; write refused locally #6213).
    expect(requests).toHaveLength(17);
    expect([...mainBindings.values()]).not.toContain("second-session");
    expect([...secondBindings.values()]).toContain("second-session");
    expect(await uninstall({ purge: false }, ctx)).toBe(0);
    expect(JSON.parse(readFileSync(p.claude, "utf8"))).toEqual(before);
    expect(
      requests.every(
        (r) => r.path === "/mcp" && r.auth === `Bearer ${r.expectedToken}`,
      ),
    ).toBe(true);
  } finally {
    for (const host of hosts) host.stdin?.end();
    await stopAll();
    rmSync(home, { recursive: true, force: true });
  }
}
