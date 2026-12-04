import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  daemonRegisterLaunch,
  daemonRestoreState,
  RegisterLaunchRequest,
  RestoreStateRequest,
  serveDaemon,
} from "../src/index.ts";

const dir = mkdtempSync(join(tmpdir(), "ob-ipc-restore-"));
const served: { close: () => Promise<void> | void }[] = [];
afterEach(async () => {
  await Promise.all(served.splice(0).map((s) => s.close()));
});

const okHello = () => ({
  bus_name: "claude-1",
  namespace: "dir:repo",
  global: false,
});

describe("restore_state and register_launch local IPC (#3530)", () => {
  it("validates strict request schemas and rejects unsupported kinds or bad role names", () => {
    expect(
      RestoreStateRequest.safeParse({
        v: 1,
        id: "r1",
        type: "restore_state",
        cwd: "/repo",
      }).success,
    ).toBe(true);
    expect(
      RestoreStateRequest.safeParse({
        v: 1,
        id: "r1",
        type: "restore_state",
        extra: true,
      }).success,
    ).toBe(false);

    expect(
      RegisterLaunchRequest.safeParse({
        v: 1,
        id: "l1",
        type: "register_launch",
        mode: "replace",
        kind: "codex",
        role_name: "Reviewer",
        cwd: "/repo",
        replaces_ref: "old-thread-1",
      }).success,
    ).toBe(true);
    expect(
      RegisterLaunchRequest.safeParse({
        v: 1,
        id: "l2",
        type: "register_launch",
        mode: "start",
        kind: "antigravity",
        role_name: "Reviewer",
        cwd: "/repo",
      }).success,
    ).toBe(false);
    expect(
      RegisterLaunchRequest.safeParse({
        v: 1,
        id: "l3",
        type: "register_launch",
        mode: "start",
        kind: "pi",
        role_name: "-bad-name",
        cwd: "/repo",
      }).success,
    ).toBe(false);
  });

  it("round-trips restore_state and register_launch over the daemon socket without hello", async () => {
    const path = join(dir, "restore.sock");
    const calls: unknown[] = [];
    served.push(
      await serveDaemon({
        path,
        onHello: okHello,
        onFrame: () => undefined,
        onRestoreState: async (req) => {
          calls.push(req);
          return {
            machine: "MacBook Pro",
            running: 1,
            saved: [
              {
                ref: "ses-claude-1",
                kind: "claude-code",
                name: "Builder",
                cwd: "/repo",
                namespace: "github.com/org/repo",
                global: false,
                name_chosen: true,
                saved_at: 1_700_000_000_000,
              },
            ],
            existing_names: [
              {
                name: "Builder",
                namespace: "github.com/org/repo",
                global: false,
              },
            ],
            cwd_namespace: "github.com/org/repo",
            cwd_global: false,
          };
        },
        onRegisterLaunch: async (req) => {
          calls.push(req);
          return req.role_name.toLowerCase() === "builder"
            ? { ok: false, reason: "role_exists" }
            : { ok: true };
        },
      }),
    );

    const state = await daemonRestoreState({ path, cwd: "/repo" });
    expect(state).toMatchObject({
      type: "restore_state",
      machine: "MacBook Pro",
      running: 1,
      cwd_namespace: "github.com/org/repo",
      cwd_global: false,
    });
    expect(state.saved).toHaveLength(1);
    expect(state.saved[0]?.name).toBe("Builder");

    const dup = await daemonRegisterLaunch({
      path,
      mode: "start",
      kind: "claude-code",
      roleName: "Builder",
      cwd: "/repo",
    });
    expect(dup).toEqual({ ok: false, reason: "role_exists" });

    const ok = await daemonRegisterLaunch({
      path,
      mode: "start",
      kind: "pi",
      roleName: "Docs",
      cwd: "/repo",
    });
    expect(ok).toEqual({ ok: true });
    expect(calls).toHaveLength(3);
  });
});
