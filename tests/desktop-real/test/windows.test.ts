import { execFileSync, spawn } from "node:child_process";
import { EventEmitter } from "node:events";
import { createWriteStream, rmSync } from "node:fs";
import { PassThrough, Writable } from "node:stream";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { publish } from "../e2e/real/seed.ts";
import { removeServerDir, startRealServer } from "../e2e/real/server.ts";
import { realTimeout } from "../e2e/real/timeouts.ts";

vi.mock("node:child_process", () => ({
  execFileSync: vi.fn(),
  spawn: vi.fn(),
}));
vi.mock("node:fs", () => ({
  createWriteStream: vi.fn(),
  mkdtempSync: () => "walk-temp",
  writeFileSync: vi.fn(),
  rmSync: vi.fn(),
}));
vi.mock("../../../apps/dashboard/e2e/real/fixtures.ts", () => ({
  APP: "http://localhost:8847",
  PORT: 8847,
  devConfig: () => ({ vars: {} }),
  portBusy: () => false,
}));

const platform = (value: NodeJS.Platform) =>
  vi.stubGlobal("process", Object.create(process, { platform: { value } }));

beforeEach(() => {
  platform("win32");
  vi.spyOn(console, "warn").mockImplementation(() => {});
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.resetAllMocks();
});

it.each([8847, 8849])("drains both Wrangler pipes for %i", async (port) => {
  vi.stubEnv("OA_E2E_SKIP_BUILD", "1");
  vi.stubGlobal("fetch", async () => new Response("ok"));
  const child = Object.assign(new EventEmitter(), {
    pid: 1234,
    stdout: new PassThrough(),
    stderr: new PassThrough(),
  });
  const log = new Writable({
    write(_data, _encoding, done) {
      done();
    },
  });
  vi.mocked(createWriteStream).mockReturnValue(
    log as ReturnType<typeof createWriteStream>,
  );
  vi.mocked(spawn).mockImplementation(() => {
    queueMicrotask(() => {
      child.stdout.write("Ready on http://127.0.0.1:8847");
      if (port === 8849) {
        child.stderr.write("Ready on \x1b[36mhttp://127.0.");
        child.stdout.write("unrelated line\n");
        child.stderr.write("0.1:8849\x1b[0m\n");
      }
    });
    return child as unknown as ReturnType<typeof spawn>;
  });
  const stop = await startRealServer(port);
  const stopping = stop();
  expect(execFileSync).toHaveBeenLastCalledWith(
    "taskkill.exe",
    ["/PID", "1234", "/T", "/F"],
    expect.anything(),
  );
  child.emit("exit");
  await Promise.resolve();
  expect(log.writableEnded).toBe(false);
  expect(rmSync).not.toHaveBeenCalled();
  vi.mocked(rmSync).mockImplementation(() => {
    expect(log.closed).toBe(true);
  });
  child.emit("close");
  await stopping;
  expect(rmSync).toHaveBeenCalledOnce();
});

it.each(["EBUSY", "EPERM"])("only Windows tolerates a lingering %s", (code) => {
  const error = Object.assign(new Error("locked"), { code });
  vi.mocked(rmSync).mockImplementation(() => {
    throw error;
  });
  removeServerDir("walk-temp");
  expect(console.warn).toHaveBeenCalledOnce();
  platform("linux");
  expect(() => removeServerDir("walk-temp")).toThrow(error);
});

it("does not suppress other filesystem errors", () => {
  vi.mocked(rmSync).mockImplementation(() => {
    throw Object.assign(new Error("disk"), { code: "EIO" });
  });
  expect(() => removeServerDir("walk-temp")).toThrow("disk");
});

it("raises all three Playwright deadlines on Windows only", async () => {
  vi.stubEnv("OA_E2E_PORT", "8847");
  const { default: config } = await import("../playwright.real.config.ts");
  expect(config.expect?.timeout).toBe(30_000);
  expect(config.use?.actionTimeout).toBe(30_000);
  expect(config.use?.navigationTimeout).toBe(30_000);
  expect(realTimeout()).toBe(30_000);
  expect(realTimeout(8_000)).toBe(30_000);
  platform("darwin");
  expect(realTimeout()).toBe(15_000);
  expect(realTimeout(8_000)).toBe(8_000);
});

const local = {
  kind: "local",
  origin: "http://localhost:8847",
  contentOrigin: "http://content.localhost:8847",
} as const;
const leg = { pat: "fixture" };
const failure = () => new Response("entry.worker.js", { status: 500 });

it("leaves local publishes on other platforms unchanged", async () => {
  platform("linux");
  const send = vi.fn<typeof fetch>().mockResolvedValueOnce(failure());
  vi.stubGlobal("fetch", send);
  await expect(publish(local, leg, {})).rejects.toThrow("entry.worker.js");
  expect(send).toHaveBeenCalledOnce();
  expect(send.mock.calls[0]?.[1]?.body).toBe("{}");
});

it("replays one local Miniflare failure with the same import key", async () => {
  const result = { id: "page", version: 1 };
  const send = vi
    .fn<typeof fetch>()
    .mockResolvedValueOnce(failure())
    .mockResolvedValueOnce(Response.json(result));
  vi.stubGlobal("fetch", send);
  expect(await publish(local, leg, { title: "seed" })).toEqual(result);
  expect(send).toHaveBeenCalledTimes(2);
  const bodies = send.mock.calls.map(([, init]) =>
    JSON.parse(String(init?.body)),
  );
  expect(bodies[0].importKey).toBeTruthy();
  expect(bodies[1]).toEqual(bodies[0]);
});

it("fails a second 5xx and keeps the reserved deck id", async () => {
  const send = vi
    .fn<typeof fetch>()
    .mockResolvedValueOnce(failure())
    .mockResolvedValueOnce(new Response("still down", { status: 503 }));
  vi.stubGlobal("fetch", send);
  await expect(publish(local, leg, { id: "deck" })).rejects.toThrow(
    "still down",
  );
  expect(send).toHaveBeenCalledTimes(2);
  for (const [, init] of send.mock.calls)
    expect(JSON.parse(String(init?.body))).toEqual({ id: "deck" });
});

it("never retries application errors, client errors or staging writes", async () => {
  const send = vi
    .fn<typeof fetch>()
    .mockResolvedValueOnce(
      Response.json({ error: "worker error" }, { status: 500 }),
    )
    .mockResolvedValueOnce(new Response("bad request", { status: 400 }))
    .mockResolvedValueOnce(failure());
  vi.stubGlobal("fetch", send);
  await expect(publish(local, leg, {})).rejects.toThrow("worker error");
  await expect(publish(local, leg, {})).rejects.toThrow("bad request");
  const staging = {
    kind: "staging",
    origin: "https://t-walk.open-artifacts-staging.app",
    email: "test@example.com",
    session: { via: "cookie", file: "unused" },
  } as const;
  await expect(publish(staging, leg, {})).rejects.toThrow("entry.worker.js");
  expect(send).toHaveBeenCalledTimes(3);
});
