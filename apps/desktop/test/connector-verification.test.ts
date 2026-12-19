import { EventEmitter } from "node:events";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  desktopMemoryEntry,
  desktopProxyEntry,
} from "../src/main/bus-launcher.ts";
import { createConnectorEngine } from "../src/main/connector-engine.ts";
import {
  createConnectorVerifier,
  testConnector,
} from "../src/main/connector-self-test.ts";

const spawn = vi.hoisted(() => vi.fn());
vi.mock("node:child_process", async (original) => ({
  ...(await original<typeof import("node:child_process")>()),
  spawn,
}));
// Keep the real Codex file transaction but skip downloading skills and hooks.
vi.mock("@open-artifacts/bus/src/steps/desktop.ts", async (original) => ({
  ...(await original<
    typeof import("@open-artifacts/bus/src/steps/desktop.ts")
  >()),
  installDesktopAdapter: vi.fn(),
}));

const origin = "https://workspace.example";
const profile = "a".repeat(64);
const main = desktopProxyEntry(tmpdir(), origin);
const memory = desktopMemoryEntry(tmpdir(), origin, profile);
const active = () => true;
const passed = { main: { ok: true }, memory: { ok: true } };

// Control just the child pipes. Deadlines, protocol parsing, queueing and
// process teardown all run through the production probe.
function helper() {
  const child = Object.assign(new EventEmitter(), {
    stdin: new PassThrough(),
    stdout: new PassThrough(),
    stderr: new PassThrough(),
    exitCode: null,
    signalCode: null,
    kill: vi.fn(),
  });
  const started = new Promise<void>((resolve) => {
    spawn.mockImplementationOnce(() => {
      resolve();
      return child;
    });
  });
  const reply = (id: number, result: object) =>
    child.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", id, result })}\n`);
  const initialize = (service: "main" | "memory") =>
    reply(1, {
      protocolVersion: "2025-06-18",
      serverInfo: {
        name: service === "main" ? "open-artifacts" : "open-artifacts-memory",
        websiteUrl: origin,
      },
    });
  const tools = () =>
    reply(2, {
      tools: ["load_memory", "save_memory", "forget_memory"].map((name) => ({
        name,
      })),
    });
  return { child, started, initialize, tools };
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
});
afterEach(() => {
  spawn.mockReset();
  vi.useRealTimers();
});

describe("Desktop probe deadlines (#5031)", () => {
  it("accepts a 2.5s cold Memory tools/list on the first attempt by default", async () => {
    const cold = helper();
    const pending = testConnector(memory, origin);
    cold.initialize("memory");
    await vi.advanceTimersByTimeAsync(2500);
    expect(cold.child.kill).not.toHaveBeenCalled();
    cold.tools();
    expect(await pending).toEqual({ ok: true });
    expect(spawn).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each([
    ["main", ["main", "main", "memory"]],
    ["Memory", ["main", "memory", "memory"]],
    ["both", ["main", "main", "memory", "memory"]],
  ] as const)(
    "retries only the expired service with a fresh five seconds (%s)",
    async (_, order) => {
      const helpers = order.map(helper);
      const pending = createConnectorVerifier()(main, memory, origin, active);
      for (const [index, service] of order.entries()) {
        const probe = helpers[index];
        await probe.started;
        expect(spawn.mock.calls[index]?.[1]).toEqual(
          service === "main" ? main.args : memory.args,
        );
        probe.initialize(service);
        await vi.advanceTimersByTimeAsync(4999);
        expect(probe.child.kill).not.toHaveBeenCalled();
        if (order[index + 1] === service) {
          await vi.advanceTimersByTimeAsync(1);
          expect(probe.child.kill).toHaveBeenCalledWith("SIGKILL");
        } else probe.tools();
      }
      expect(await pending).toEqual({ ok: true, services: passed });
      expect(spawn).toHaveBeenCalledTimes(order.length);
      expect(vi.getTimerCount()).toBe(0);
    },
  );

  it.each(["HTTP 401", "HTTP 403", "HTTP 500", "ECONNREFUSED", "timeout"])(
    "never retries a helper error (%s) or launches Memory afterward",
    async (error) => {
      const first = helper();
      const pending = createConnectorVerifier()(main, memory, origin, active);
      await first.started;
      first.child.stdout.write(
        `${JSON.stringify({ jsonrpc: "2.0", id: 1, error: { message: error } })}\n`,
      );
      expect(await pending).toEqual({
        ok: false,
        error,
        services: { main: { ok: false, stage: "initialize", error } },
      });
      expect(spawn).toHaveBeenCalledOnce();
      expect(vi.getTimerCount()).toBe(0);
    },
  );

  it("redacts a Memory grant split across stderr chunks and never retries a refused connection", async () => {
    const app = helper();
    const refused = helper();
    const pending = createConnectorVerifier()(main, memory, origin, active);
    await app.started;
    app.initialize("main");
    app.tools();
    await refused.started;
    refused.child.stderr.write("ECONNREFUSED aaaaaaaaaaaaaaaa:grant:");
    refused.child.stderr.write("secret");
    refused.child.emit("close", 1);
    expect(await pending).toMatchObject({
      ok: false,
      services: {
        main: { ok: true },
        memory: {
          ok: false,
          stage: "initialize",
          error: "ECONNREFUSED [redacted]",
        },
      },
    });
    expect(spawn).toHaveBeenCalledTimes(2);
  });

  it.each([false, true])(
    "stops on malformed Memory replies (after timeout: %s)",
    async (afterTimeout) => {
      const app = helper();
      const slow = afterTimeout ? helper() : undefined;
      const malformed = helper();
      const pending = createConnectorVerifier()(main, memory, origin, active);
      await app.started;
      app.initialize("main");
      app.tools();
      if (slow) {
        await slow.started;
        await vi.advanceTimersByTimeAsync(5000);
      }
      await malformed.started;
      malformed.initialize("memory");
      malformed.child.stdout.write("invalid JSON\n");
      expect(await pending).toMatchObject({
        ok: false,
        services: {
          main: { ok: true },
          memory: {
            ok: false,
            stage: "tools/list",
            error: expect.stringMatching(/Invalid response/),
          },
        },
      });
      expect(spawn).toHaveBeenCalledTimes(afterTimeout ? 3 : 2);
    },
  );
});

describe("Codex setup during verification (#5031)", () => {
  let home: string;
  let session: AbortController;
  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), "oa-codex-"));
    session = new AbortController();
  });
  afterEach(() => {
    session.abort();
    rmSync(home, { recursive: true, force: true });
  });

  function setup() {
    const config = join(home, ".codex", "config.toml");
    const resources = join(home, "resources");
    mkdirSync(join(home, ".codex"));
    mkdirSync(join(resources, "runtime"), { recursive: true });
    writeFileSync(config, '# Keep this\nmodel = "local"\n');
    for (const name of [
      "oa-bus.mjs",
      process.platform === "win32" ? "node.exe" : "node",
    ])
      writeFileSync(join(resources, "runtime", name), "fixture");
    const change = vi.fn();
    const ensureMemory = vi.fn(async () => {});
    const ensureEnrollment = vi.fn(async () => ({}));
    let attempt: string | undefined;
    const engine = createConnectorEngine({
      env: { homeDir: home, appData: join(home, "AppData", "Roaming") },
      platform: process.platform,
      resources,
      origin: () => origin,
      runtime: () => ({
        connectorSession: () =>
          session.signal.aborted ? null : session.signal,
        connectionQuery: async (_, start) => {
          if (start) attempt = start.attempt;
          return {
            origin,
            memory: { profile, userId: "a".repeat(16) },
            connections: [
              { client: "codex", attempt, state: start ? "added" : "verified" },
            ],
          };
        },
      }),
      bus: {
        ensureEnrollment,
        start: vi.fn(),
        stop: vi.fn(),
        getStatus: vi.fn(),
      },
      ensureMemory,
      change,
      copyPrompt: vi.fn(),
      showBackup: vi.fn(),
    });
    return {
      engine,
      config,
      change,
      ensureMemory,
      ensureEnrollment,
      read: () => readFileSync(config, "utf8"),
      row: () => engine.list().find((item) => item.id === "codex"),
    };
  }

  it.each(["main", "memory"] as const)(
    "keeps the saved pair while %s times out twice and ignores a verified receipt",
    async (slow) => {
      const { engine, read, row, ensureEnrollment, ensureMemory } = setup();
      const app = helper();
      const first = slow === "main" ? app : helper();
      const retry = helper();
      const pending = engine.connect("codex");
      await app.started;
      const saved = read();
      expect(saved).toContain("# Keep this");
      expect(saved).toContain("open-artifacts-memory");
      if (slow === "memory") {
        app.initialize("main");
        app.tools();
        await first.started;
        first.initialize("memory");
      }
      const checking = {
        status: "checking",
        configured: true,
        localVerified: false,
      };
      expect(row()).toMatchObject(checking);
      await vi.advanceTimersByTimeAsync(5000);
      await retry.started;
      expect(row()).toMatchObject(checking);
      expect(read()).toBe(saved);
      if (slow === "memory") retry.initialize("memory");
      retry.child.stderr.write("irrelevant warning");
      await vi.advanceTimersByTimeAsync(5000);
      const timeout = {
        ok: false,
        stage: slow === "memory" ? "tools/list" : "initialize",
        timedOut: true,
        error: expect.stringMatching(/too long/),
      };
      const services =
        slow === "memory"
          ? { main: { ok: true }, memory: timeout }
          : { main: timeout };
      const result = await pending;
      if (slow === "memory") {
        expect(result).toMatchObject({
          ok: true,
          status: "connected",
          memoryFailed: true,
          services,
        });
        expect(result.services).toEqual(services);
        expect(row()).toMatchObject({
          status: "connected",
          localVerified: true,
          memoryFailed: true,
          error: expect.stringMatching(/too long/),
          services,
        });
      } else {
        expect(result).toMatchObject({
          ok: false,
          status: "failed",
          error: expect.stringMatching(/too long/),
          services,
        });
        expect(result.services).toEqual(services);
        expect(row()).toMatchObject({
          status: "settings_added",
          localVerified: false,
          memoryFailed: false,
          services,
        });
        expect(row()?.proof).toBeUndefined();
      }
      expect(ensureEnrollment).toHaveBeenCalledOnce();
      expect(ensureMemory).toHaveBeenCalledOnce();
      expect(spawn).toHaveBeenCalledTimes(slow === "main" ? 2 : 3);
      expect(read()).toBe(saved);
    },
  );

  it("keeps the app connected when Memory consent is denied, preserves the failure detail, and retries Memory in place", async () => {
    const { engine, ensureMemory, read, row } = setup();
    ensureMemory.mockRejectedValueOnce(new Error("private OAuth response"));
    const app = helper();
    const pending = engine.connect("codex");
    await app.started;
    app.initialize("main");
    app.tools();
    const services = {
      main: { ok: true },
      memory: {
        ok: false,
        stage: "authorization",
        error: "Memory needs authorization.",
      },
    };
    expect(await pending).toMatchObject({
      ok: true,
      status: "connected",
      memoryFailed: true,
      services,
    });
    expect(row()).toMatchObject({
      status: "connected",
      localVerified: true,
      memoryFailed: true,
      error: "Memory didn’t connect.",
      services,
    });
    expect(read()).not.toContain("open-artifacts-memory");
    expect(spawn).toHaveBeenCalledOnce();
    expect(ensureMemory).toHaveBeenCalledOnce();

    // Retrying connects Memory with retryMemory=true and clears memoryFailed.
    const retryMain = helper();
    const retryMem = helper();
    const retryPending = engine.connect("codex");
    await retryMain.started;
    retryMain.initialize("main");
    retryMain.tools();
    await retryMem.started;
    retryMem.initialize("memory");
    retryMem.tools();
    expect(await retryPending).toMatchObject({
      ok: true,
      status: "connected",
      memoryFailed: false,
      services: passed,
    });
    expect(ensureMemory).toHaveBeenLastCalledWith(
      origin,
      { profile, userId: "a".repeat(16) },
      true,
      expect.any(Function),
      true,
    );
    expect(row()).toMatchObject({
      status: "connected",
      localVerified: true,
      memoryFailed: false,
      services: passed,
    });
    expect(row()?.error).toBeUndefined();
  });

  it("discards a successful retry after an external Codex edit", async () => {
    const { engine, config, read, row } = setup();
    const first = helper();
    const retry = helper();
    const pending = engine.connect("codex");
    await first.started;
    await vi.advanceTimersByTimeAsync(5000);
    await retry.started;
    const edited = 'model = "replacement"\n';
    writeFileSync(config, edited);
    retry.initialize("main");
    retry.tools();
    expect(await pending).toMatchObject({ ok: false, error: "changed" });
    expect(read()).toBe(edited);
    expect(row()).toMatchObject({ status: "installed", localVerified: false });
    expect(row()?.services).toBeUndefined();
    expect(spawn).toHaveBeenCalledTimes(2);
  });

  it("kills the running retry on sign-out and releases the queue for the next sign-in", async () => {
    const { engine, change, read, row } = setup();
    const app = helper();
    const slow = helper();
    const retry = helper();
    const pending = engine.connect("codex");
    await app.started;
    app.initialize("main");
    app.tools();
    await slow.started;
    const saved = read();
    await vi.advanceTimersByTimeAsync(5000);
    await retry.started;
    change.mockClear();
    session.abort();
    expect(retry.child.kill).toHaveBeenCalledWith("SIGKILL");
    expect(vi.getTimerCount()).toBe(0);
    expect(row()).toBeUndefined();
    session = new AbortController();
    const fresh = helper();
    const freshMemory = helper();
    const next = engine.connect("codex");
    expect(await pending).toMatchObject({ ok: false, error: "changed" });
    await fresh.started;
    expect(change).toHaveBeenCalledOnce();
    expect(row()).toMatchObject({ status: "checking", localVerified: false });
    fresh.initialize("main");
    fresh.tools();
    await freshMemory.started;
    freshMemory.initialize("memory");
    freshMemory.tools();
    expect(await next).toMatchObject({
      ok: true,
      status: "connected",
      services: passed,
    });
    expect(read()).toBe(saved);
  });
});
