import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { WatchFn } from "@oa/bus-daemon";
import { describe, expect, it, vi } from "vitest";
import { doctor } from "../src/commands/doctor.ts";
import { fakeCtx, HUB, LABEL, status, TOKEN } from "./fake.ts";

function errnoWatch(code: "EMFILE" | "ENOSPC"): WatchFn {
  return (filename) => {
    const err = new Error(
      `${code}: too many open files, watch '${filename}'`,
    ) as NodeJS.ErrnoException;
    err.code = code;
    throw err;
  };
}

function setupInstalledCtx(over: Parameters<typeof fakeCtx>[0] = {}) {
  const ctx = fakeCtx({
    nodeVersion: "v22.11.0",
    service: {
      kind: "systemd",
      ensure: async () => ({}),
      remove: async () => ({}),
      cli: () => ["oa-bus"],
      argv: () => ["node", "/home/u/.oa-bus/bin/dist/index.js"],
    },
    fetch: vi.fn(async () =>
      Response.json({ ok: true }),
    ) as unknown as typeof fetch,
    ...over,
  });
  mkdirSync(ctx.home, { recursive: true });
  writeFileSync(
    join(ctx.home, "machine.json"),
    JSON.stringify({ hub: HUB, machine_token: TOKEN, label: LABEL }),
    { mode: 0o600 },
  );
  return ctx;
}

describe("oa-bus doctor inotify / watch fallback reporting (#3880)", () => {
  it.each([
    ["EMFILE", "inotify instances exhausted"],
    ["ENOSPC", "inotify watch limit reached"],
  ] as const)(
    "reports polling fallback and sysctl fix when daemon status reports watch_fallback (%s)",
    async (code, cause) => {
      const ctx = setupInstalledCtx({
        status: vi.fn(async () =>
          status({
            watch_fallback: { code, path: "/home/u/.oa-bus" },
          }),
        ),
      });

      const exitCode = await doctor(ctx);
      expect(exitCode).toBe(0);
      const output = ctx.all().join("\n");
      expect(output).toContain("File watching fell back to polling");
      expect(output).toContain(code);
      expect(output).toContain(cause);
      expect(output).toContain(
        "sudo sysctl fs.inotify.max_user_instances=1024",
      );
    },
  );

  it.each([
    ["EMFILE", "inotify instances exhausted"],
    ["ENOSPC", "inotify watch limit reached"],
  ] as const)(
    "probes fs.watch and reports cause + sysctl fix when daemon is down and fs.watch throws %s",
    async (code, cause) => {
      const ctx = setupInstalledCtx({
        fsWatch: errnoWatch(code),
      });

      const exitCode = await doctor(ctx);
      expect(exitCode).toBe(1); // daemon not running
      const output = ctx.all().join("\n");
      expect(output).toContain("File watching is unavailable");
      expect(output).toContain(code);
      expect(output).toContain(cause);
      expect(output).toContain(
        "sudo sysctl fs.inotify.max_user_instances=1024",
      );
    },
  );

  it("does not emit a watch fallback warning when daemon is healthy and fs.watch succeeds", async () => {
    const ctx = setupInstalledCtx({
      status: vi.fn(async () => status()),
    });

    const exitCode = await doctor(ctx);
    expect(exitCode).toBe(0);
    const output = ctx.all().join("\n");
    expect(output).not.toContain("inotify");
    expect(output).not.toContain("polling");
  });
});
