import { execFileSync, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { on, once } from "node:events";
import {
  appendFileSync,
  chmodSync,
  copyFileSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { expect } from "@playwright/test";

const fixtures = fileURLToPath(new URL("./fixtures/", import.meta.url));
const windows = process.platform === "win32";

/** Only Codex is a fixture. The installed commands, native process and
 * writer verification, proof exchange, hub and HTTP services are real. */
export function installCodex(home: string) {
  const bin = join(home, ".local", "bin");
  mkdirSync(bin, { recursive: true });
  const exe = join(bin, windows ? "codex.exe" : "codex");
  if (windows) {
    execFileSync(
      join(
        process.env.SystemRoot ?? "C:\\Windows",
        "System32",
        "WindowsPowerShell",
        "v1.0",
        "powershell.exe",
      ),
      [
        "-NoProfile",
        "-NonInteractive",
        "-Command",
        "$ErrorActionPreference='Stop'; Add-Type -Path $env:SOURCE -OutputAssembly $env:EXE -OutputType ConsoleApplication",
      ],
      {
        windowsHide: true,
        env: { ...process.env, SOURCE: join(fixtures, "codex.cs"), EXE: exe },
      },
    );
  } else {
    copyFileSync(join(fixtures, "codex.pl"), exe);
    chmodSync(exe, 0o700);
  }
  return exe;
}

type Launch = { command: string; args: string[]; env?: Record<string, string> };

export function startCodex(
  home: string,
  exe: string,
  servers: Record<string, unknown>,
) {
  const dir = join(home, ".codex");
  const threadId = randomUUID();
  const project = `project-${threadId.slice(0, 8)}`;
  const cwd = join(home, project);
  const inbox = join(dir, "inbox");
  const day = join(
    dir,
    "sessions",
    ...new Date().toISOString().slice(0, 10).split("-"),
  );
  const locks = join(dir, "thread-writer-locks");
  for (const path of [cwd, inbox, day, locks])
    mkdirSync(path, { recursive: true });
  const lock = join(locks, `${threadId}.lock`);
  const rollout = join(day, `rollout-test-${threadId}.jsonl`);
  const record = (type: string, payload: object) => {
    // Rollout times must be strictly beyond the writer's first second.
    const timestamp = new Date(Date.now() + 2000).toISOString();
    appendFileSync(
      rollout,
      `${JSON.stringify({ timestamp, type, payload })}\n`,
    );
  };
  record("session_meta", {
    id: threadId,
    session_id: threadId,
    cwd,
    source: "cli",
    thread_source: "user",
  });
  // Only a named session is a mention target. Record the title and rename
  // the way Codex does, so a Desktop fallback cannot satisfy the test.
  for (const thread_name of ["New thread", "Birch"])
    appendFileSync(
      join(dir, "session_index.jsonl"),
      `${JSON.stringify({ id: threadId, thread_name })}\n`,
    );
  writeFileSync(lock, "");
  const host = windows ? exe : join(cwd, "codex");
  if (!windows) symlinkSync("/usr/bin/perl", host);
  const child = spawn(host, windows ? [lock] : [exe, lock], {
    cwd,
    stdio: ["pipe", "pipe", "inherit"],
    windowsHide: true,
    timeout: 300_000,
    env: {
      HOME: home,
      USERPROFILE: home,
      APPDATA: join(home, "AppData", "Roaming"),
      SystemRoot: process.env.SystemRoot,
      PATH: process.env.PATH,
      CODEX_HOME: dir,
      OA_BUS_HOME: join(home, ".oa-bus"),
    },
  });
  const exit = once(child, "exit");
  const reader = createInterface({ input: child.stdout });
  let id = 0;
  let active = "";
  const rpc = async (method: string, params: object) => {
    const signal = AbortSignal.timeout(
      method === "initialize" ? 30_000 : 60_000,
    );
    const lines = on(reader, "line", { signal, close: ["close"] });
    child.stdin.write(
      `${JSON.stringify({ jsonrpc: "2.0", id: ++id, method, params })}\n`,
    );
    try {
      for await (const [line] of lines) {
        const msg = JSON.parse(line);
        if (msg.method && msg.id === undefined) continue;
        expect(msg.id).toBe(id);
        expect(msg.error).toBeUndefined();
        return msg.result;
      }
    } catch (error) {
      if (!signal.aborted) throw error;
      throw Error(`Codex host timed out during ${method} for ${active}`);
    }
    throw Error(`Codex host exited during ${method} for ${active}`);
  };
  const call = async (
    server: string,
    name: string,
    args: Record<string, unknown> = {},
  ) => {
    if (server !== active) {
      const launch = servers[server] as Launch;
      expect(launch?.command).toBeTruthy();
      if (active) child.stdin.write("\n");
      active = server;
      const fields = [launch.command, ...launch.args];
      const env = Object.entries(launch.env ?? {}).map(([k, v]) => `${k}=${v}`);
      for (const field of [...fields, ...env])
        expect(field).not.toMatch(/[\t\r\n"]/);
      child.stdin.write(
        fields.join("\t") +
          "\n" +
          env.map((line) => `${line}\n`).join("") +
          "\n",
      );
      await rpc("initialize", {
        protocolVersion: "2025-06-18",
        capabilities: {},
        clientInfo: { name: "Codex", version: "0.165.0" },
      });
      child.stdin.write(
        '{"jsonrpc":"2.0","method":"notifications/initialized"}\n',
      );
    }
    const callId = `call_${id}`;
    const namespace = `mcp__${server.replace(/-/g, "_")}`;
    record("response_item", {
      type: "function_call",
      id: `fc_${id}`,
      name,
      namespace,
      arguments: JSON.stringify(args),
      call_id: callId,
    });
    const result = await rpc("tools/call", {
      name,
      arguments: args,
      _meta: {
        threadId,
        callId,
        "x-codex-turn-metadata": {
          thread_id: threadId,
          cwd,
          thread_source: "user",
        },
      },
    });
    record("response_item", {
      type: "function_call_output",
      call_id: callId,
      output: "done",
    });
    expect(result.isError, JSON.stringify(result.content)).not.toBe(true);
    return server === "oa_bus"
      ? JSON.parse(result.content[0].text.split("\n\n")[0])
      : result.structuredContent;
  };

  // Let a turn take only a message delivered by the real queue command.
  // The daemon watches the rollout and sends the acknowledgement itself.
  const receive = async (marker: string) => {
    let text = "";
    await expect
      .poll(
        () => {
          for (const name of readdirSync(inbox)) {
            const queued = readFileSync(join(inbox, name), "utf8");
            if (queued.startsWith(`${threadId}\n`) && queued.includes(marker)) {
              text = queued.slice(threadId.length + 1);
              return true;
            }
          }
          return false;
        },
        {
          timeout: 45_000,
          message: `Automatic Codex notification for ${marker}`,
        },
      )
      .toBe(true);
    record("event_msg", { type: "user_message", message: text });
    return text;
  };
  return {
    project,
    call,
    receive,
    close: async () => {
      child.stdin.end();
      await exit;
    },
  };
}
