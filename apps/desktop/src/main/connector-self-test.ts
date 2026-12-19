import { spawn } from "node:child_process";
import { StringDecoder } from "node:string_decoder";
import { sanitizeBusEnv } from "@oa/desktop-core";
import { safeDiagnostic } from "./desktop-logs.ts";

export interface Launch {
  command: string;
  args: string[];
  env: Record<string, string>;
}

const PROBE_TIMEOUT_MS = 5000;

export interface ProbeFailure {
  ok: false;
  stage: "config" | "authorization" | "launch" | "initialize" | "tools/list";
  error: string;
  /** Only the local deadline can set this, never helper output. */
  timedOut?: true;
}

type TestResult = { ok: true } | ProbeFailure;

export interface ServiceChecks {
  main: TestResult;
  /** Omit services we never attempted. */
  memory?: TestResult;
}

function diagnostic(message: string) {
  return safeDiagnostic(message).replace(/\s+/g, " ").slice(0, 480);
}

/** Keep cold Node launches serial on Windows. Retry inside the same queue
 * slot so a slow service never restarts its sibling or rewrites settings. */
export function createConnectorVerifier(probe = testConnector) {
  let tail = Promise.resolve();
  return (
    launch: Launch,
    memory: Launch | ProbeFailure | undefined,
    origin: string,
    current: () => boolean,
    signal?: AbortSignal,
  ) => {
    const changed = { ok: false, error: "changed" } as const;
    const active = () => !signal?.aborted && current();
    async function attempt(target: Launch): Promise<TestResult | undefined> {
      if (!active()) return;
      try {
        return await probe(target, origin, PROBE_TIMEOUT_MS, signal);
      } catch (error) {
        return {
          ok: false,
          stage: "launch",
          error:
            error instanceof Error
              ? diagnostic(error.message)
              : "Could not start the MCP helper.",
        };
      }
    }
    async function check(target: Launch) {
      const first = await attempt(target);
      return first && !first.ok && first.timedOut ? attempt(target) : first;
    }
    const result = tail.then(async () => {
      const main = await check(launch);
      if (!main || !active()) return changed;
      const services: ServiceChecks = { main };
      if (memory && "stage" in memory) services.memory = memory;
      if (!main.ok) return { ok: false as const, error: main.error, services };
      if (memory && "command" in memory) {
        services.memory = await check(memory);
        if (!services.memory || !active()) return changed;
      }
      if (services.memory && !services.memory.ok)
        return {
          ok: false as const,
          error: services.memory.timedOut
            ? `Memory didn’t connect. ${services.memory.error}`
            : "Memory didn’t connect.",
          services,
        };
      return { ok: true as const, services };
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
  timeoutMs = PROBE_TIMEOUT_MS,
  signal?: AbortSignal,
): Promise<TestResult> {
  if (signal?.aborted)
    return Promise.resolve({ ok: false, stage: "launch", error: "changed" });
  const { command, args, env } = launch;
  const memory = args.at(-3) === "mcp-memory";
  if (memory && !/^[a-f0-9]{64}$/.test(env.OA_DESKTOP_MEMORY ?? ""))
    return Promise.resolve({
      ok: false,
      stage: "config",
      error: "Missing Desktop Memory profile.",
    });
  if (
    args.at(-2) !== "--instance" ||
    args.at(-1) !== origin ||
    !env.OA_BUS_HOME
  )
    return Promise.resolve({
      ok: false,
      stage: "config",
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
    const stage = () => (expected === 1 ? "initialize" : "tools/list");
    const decoder = new StringDecoder("utf8");
    const deadline = setTimeout(
      () =>
        finish({
          ok: false,
          stage: stage(),
          timedOut: true,
          error:
            "The MCP helper took too long to respond. Check the connection and retry.",
        }),
      Math.max(2000, Math.min(timeoutMs, PROBE_TIMEOUT_MS)),
    );
    const abort = () => finish({ ok: false, stage: stage(), error: "changed" });
    signal?.addEventListener("abort", abort, { once: true });
    function finish(result: TestResult) {
      if (done) return;
      done = true;
      clearTimeout(deadline);
      signal?.removeEventListener("abort", abort);
      child.stdin.destroy();
      child.stdout.destroy();
      child.stderr.destroy();
      const alive = child.exitCode === null && child.signalCode === null;
      if (!alive || typeof child.pid !== "number") {
        if (alive) child.kill("SIGKILL");
        resolve(result);
        return;
      }
      // Wait for the OS to reap the child before resolving so Windows releases
      // the executable image lock (e.g. node.exe) prior to cleanup or refresh.
      let settled = false;
      const settle = () => {
        if (settled) return;
        settled = true;
        child.off("exit", settle);
        child.off("close", settle);
        child.off("error", settle);
        resolve(result);
      };
      child.once("exit", settle);
      child.once("close", settle);
      child.once("error", settle);
      try {
        child.kill("SIGKILL");
      } catch {
        settle();
        return;
      }
      if (child.exitCode !== null || child.signalCode !== null) {
        settle();
      }
    }
    function fail(message: string, at: ProbeFailure["stage"] = stage()) {
      finish({ ok: false, stage: at, error: diagnostic(message) });
    }
    const send = (data: object) =>
      child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", ...data })}\n`);
    child.once("error", (error) => fail(error.message, "launch"));
    child.once("close", (code) =>
      fail(
        stderr.trim() ||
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
