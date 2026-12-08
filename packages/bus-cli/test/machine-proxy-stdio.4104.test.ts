import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import {
  claudeProcStartOf,
  daemonSocketPath,
  procStartOf,
  writeAgyConversation,
} from "@oa/bus-adapter-claude-code";
import { LINK_PROOF_HEADER } from "@oa/bus-ipc";
import { BUS_CAPS } from "@oa/bus-protocol";
import { expect, it } from "vitest";
import { daemonHarness, stopAll } from "../../bus-daemon/test/helpers.ts";
import {
  type AdapterDeps,
  installAdapters,
  paths,
} from "../src/steps/adapters.ts";

it("launches installed stdio commands, authenticates two concurrent conversations and attests a Claude ancestor in CLAUDE_CONFIG_DIR", async () => {
  const home = mkdtempSync(join(tmpdir(), "oa-stdio-"));
  const busHome = join(home, "bus");
  const configDir = join(home, "claude-config");
  const sessions = join(configDir, "sessions");
  mkdirSync(sessions, { recursive: true });
  mkdirSync(busHome, { recursive: true });
  const bound = new Map<string, string>();
  const requests: {
    path?: string;
    auth?: string;
    ref?: string;
    name?: string;
  }[] = [];
  const logs: string[] = [];
  const token = "oa_machine_test_stdio";
  const hub = await daemonHarness(
    {
      attest: undefined,
      log: (msg) => logs.push(msg),
      socketPath: daemonSocketPath(busHome),
      claude: { sessionsDir: sessions, discover: false },
    },
    {
      http: async (req, res) => {
        let body = "";
        for await (const chunk of req) body += chunk;
        const message = JSON.parse(body);
        const proof = req.headers[LINK_PROOF_HEADER.toLowerCase()];
        const ref =
          typeof proof === "string"
            ? bound.get(createHash("sha256").update(proof).digest("hex"))
            : undefined;
        requests.push({
          path: req.url,
          auth: req.headers.authorization,
          name: message.params?.name,
          ref,
        });
        if (
          req.url !== "/mcp" ||
          req.headers.authorization !== `Bearer ${token}`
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
      },
    },
  );
  hub.onFrame((f) => {
    if (f.type === "link_bind") bound.set(f.hash, f.agent_ref);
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
  const origin = `http://127.0.0.1:${(hub.wss.address() as { port: number }).port}`;
  writeFileSync(
    join(busHome, "machine.json"),
    JSON.stringify({ hub: origin, label: "test", machine_token: token }),
    { mode: 0o600 },
  );
  const entry = fileURLToPath(new URL("../src/cli.ts", import.meta.url));
  const deps: AdapterDeps = {
    home,
    busHome,
    hub: origin,
    env: { CLAUDE_CONFIG_DIR: configDir },
    busBin: [process.execPath, "--import", "jiti/register", entry],
    assets: { pi: "", opencodePlugin: "" },
    which: (cmd) => ["claude", "agy"].includes(cmd),
    exec: async () => ({ code: 1, stdout: "", stderr: "no CLI" }),
  };
  const hosts: ReturnType<typeof spawn>[] = [];
  try {
    expect((await installAdapters(deps)).skipped).toEqual([]);
    const p = paths(deps);
    const run = async (kind: "claude" | "agy", ref: string) => {
      const config = JSON.parse(
        readFileSync(kind === "agy" ? p.agyMcp : p.claude, "utf8"),
      ).mcpServers["open-artifacts"];
      // A real parent process keeps its stdio child alive. Use a copy of the
      // host binary so ps and /proc identify it consistently on Linux and macOS.
      const host = join(home, kind);
      if (!existsSync(host)) copyFileSync(process.execPath, host);
      const child = spawn(
        host,
        [
          "-e",
          'const c=require("node:child_process").spawn(process.argv[1],JSON.parse(process.argv[2]),{stdio:"inherit"});c.on("exit",code=>process.exit(code??1))',
          config.command,
          JSON.stringify(config.args),
        ],
        {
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
          cwd: home,
        });
      else
        writeFileSync(
          join(sessions, `${pid}.json`),
          JSON.stringify({
            sessionId: ref,
            name: "Claude fixture",
            nameSource: "user",
            procStart: claudeProcStartOf(pid),
            cwd: home,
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
        expect(reply.result?.content, logs.join("\n")).toEqual([
          { type: "text", text: ref },
        ]);
      }
      child.stdin.end();
    };
    await Promise.all([
      run("agy", "conversation-one"),
      run("agy", "conversation-two"),
    ]);
    await run("claude", "claude-session");
    expect(requests).toHaveLength(9);
    expect(
      requests.every((r) => r.path === "/mcp" && r.auth === `Bearer ${token}`),
    ).toBe(true);
  } finally {
    for (const host of hosts) host.stdin?.end();
    await stopAll();
    rmSync(home, { recursive: true, force: true });
  }
}, 30000);
