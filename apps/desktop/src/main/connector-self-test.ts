import { spawn } from "node:child_process";
import { StringDecoder } from "node:string_decoder";
import { sanitizeBusEnv } from "@oa/desktop-core";
import { safeDiagnostic } from "./bus-supervisor.ts";

export interface Launch {
  command: string;
  args: string[];
  env: Record<string, string>;
}

type TestResult = { ok: true } | { ok: false; error: string; timedOut?: true };

/** Run one helper at a time. Even two cold Node launches can compete for
 * the same two-second handshake budget on Windows. Recheck the workspace
 * and saved config before launching either helper and after each reply. */
export function createConnectorVerifier(probe = testConnector) {
  let tail = Promise.resolve();
  return (
    launch: Launch,
    memory: Launch | undefined,
    origin: string,
    current: () => boolean,
  ) => {
    const changed = { ok: false, error: "changed" } as const;
    const result = tail.then(async () => {
      if (!current()) return changed;
      const app = await probe(launch, origin);
      if (!current()) return changed;
      if (!app.ok) return app;
      let memoryFailed = false;
      if (memory) {
        try {
          const result = await probe(memory, origin);
          if (!result.ok && result.timedOut && current())
            return {
              ok: true as const,
              memoryFailed: true,
              memoryTimedOut: true as const,
            };
          memoryFailed = !result.ok;
        } catch {
          memoryFailed = true;
        }
        if (!current()) return changed;
      }
      return { ok: true as const, memoryFailed };
    });
    // A failed launch belongs to this row only.
    tail = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  };
}

/** Input is built by Desktop and compared with the parsed file before
 * spawning. Never run a command, script or environment supplied by an app.
 * The probe's client name deliberately matches no app receipt. */
export function testConnector(
  launch: Launch,
  origin: string,
  timeoutMs = 2000,
): Promise<TestResult> {
  const { command, args, env } = launch;
  const memory = args.at(-3) === "mcp-memory";
  if (memory && !/^[a-f0-9]{64}$/.test(env.OA_DESKTOP_MEMORY ?? ""))
    return Promise.resolve({
      ok: false,
      error: "Missing Desktop Memory profile.",
    });
  if (
    args.at(-2) !== "--instance" ||
    args.at(-1) !== origin ||
    !env.OA_BUS_HOME
  )
    return Promise.resolve({
      ok: false,
      error: "The connector points to a different workspace.",
    });
  const base = sanitizeBusEnv(process.env, {
    busHome: env.OA_BUS_HOME,
    platform: process.platform,
  });
  return new Promise((resolve) => {
    const child = spawn(command, args, {
      stdio: "pipe",
      windowsHide: true,
      env: { ...base, ...env },
    });
    let done = false;
    let stderr = "";
    let buffer = "";
    let expected = 1;
    const decoder = new StringDecoder("utf8");
    const deadline = setTimeout(
      () =>
        fail(
          "The MCP helper took too long to respond. Check the connection and retry.",
          true,
        ),
      Math.max(2000, Math.min(timeoutMs, 5000)),
    );
    function finish(result: TestResult) {
      if (done) return;
      done = true;
      clearTimeout(deadline);
      child.stdin.destroy();
      child.stdout.destroy();
      child.stderr.destroy();
      if (child.exitCode === null && child.signalCode === null)
        child.kill("SIGKILL");
      resolve(result);
    }
    function fail(message: string, timedOut?: true) {
      const detail = safeDiagnostic(stderr.trim() || message)
        .replace(/\s+/g, " ")
        .slice(0, 480);
      finish({ ok: false, error: detail, ...(timedOut ? { timedOut } : {}) });
    }
    const send = (data: object) =>
      child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", ...data })}\n`);
    child.once("error", (error) => fail(error.message));
    child.once("close", (code) =>
      fail(
        `MCP helper closed before listing tools (exit ${code ?? "unknown"}).`,
      ),
    );
    child.stdin.on("error", () => {
      /* close reports stderr, including early exits */
    });
    child.stderr.on("data", (chunk) => {
      // Keep the prefix so truncation can't cut a secret's marker away.
      if (stderr.length < 4096)
        stderr += String(chunk).slice(0, 4096 - stderr.length);
    });
    child.stdout.on("data", (chunk: Buffer) => {
      buffer += decoder.write(chunk);
      if (buffer.length > 4 * 1024 * 1024)
        return fail("MCP reply was too large.");
      let end = buffer.indexOf("\n");
      while (!done && end >= 0) {
        const line = buffer.slice(0, end).trim();
        buffer = buffer.slice(end + 1);
        end = buffer.indexOf("\n");
        if (!line) continue;
        try {
          const message = JSON.parse(line);
          if (message.jsonrpc !== "2.0") return fail("Invalid MCP reply.");
          if (message.id === undefined && typeof message.method === "string")
            continue;
          if (message.id !== expected)
            return fail("Unexpected MCP response id.");
          if (message.error)
            return fail(
              typeof message.error.message === "string"
                ? message.error.message
                : "MCP setup failed.",
            );
          if (expected === 1) {
            const info = message.result?.serverInfo;
            if (
              info?.name !==
                (memory ? "open-artifacts-memory" : "open-artifacts") ||
              info.websiteUrl !== origin ||
              !message.result?.protocolVersion
            )
              return fail("The MCP helper did not verify this workspace.");
            expected = 2;
            send({ method: "notifications/initialized" });
            send({ id: 2, method: "tools/list", params: {} });
          } else {
            const tools = message.result?.tools;
            if (
              !Array.isArray(tools) ||
              !tools.some((t) => typeof t?.name === "string" && t.name.length)
            )
              return fail("No tools were returned by this workspace.");
            if (
              memory &&
              !["load_memory", "save_memory", "forget_memory"].every((name) =>
                tools.some((t) => t?.name === name),
              )
            )
              return fail("The workspace did not return the Memory tools.");
            finish({ ok: true });
          }
        } catch {
          return fail("Invalid response from the MCP helper.");
        }
      }
    });
    send({
      id: 1,
      method: "initialize",
      params: {
        protocolVersion: "2025-06-18",
        capabilities: {},
        clientInfo: { name: "open-artifacts-desktop-probe", version: "1" },
      },
    });
  });
}
