import { mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { RestoreStateReply } from "@oa/bus-ipc";
import { describe, expect, it, vi } from "vitest";
import type { TabLaunchSpec, TerminalTarget } from "../src/launcher.ts";
import { main } from "../src/main.ts";
import { fakeCtx } from "./fake.ts";

const stateReply = (
  over: Partial<RestoreStateReply> = {},
): RestoreStateReply => ({
  v: 1,
  id: "restore_state",
  type: "restore_state",
  machine: "MacBook Pro",
  running: 0,
  saved: [
    {
      ref: "cl-1",
      kind: "claude-code",
      name: "Builder",
      cwd: "/repo/app",
      namespace: "github.com/org/repo",
      global: false,
      name_chosen: true,
      saved_at: 1_700_000_000_000,
    },
    {
      ref: "cx-1",
      kind: "codex",
      name: "Reviewer",
      cwd: "/repo/app",
      namespace: "github.com/org/repo",
      global: false,
      name_chosen: true,
      saved_at: 1_700_000_000_000,
    },
    {
      ref: "pi-1",
      kind: "pi",
      name: "Docs",
      cwd: "/repo/docs",
      namespace: "github.com/org/repo",
      global: false,
      name_chosen: true,
      saved_at: 1_700_000_000_000,
    },
  ],
  existing_names: [
    { name: "Builder", namespace: "github.com/org/repo", global: false },
    { name: "Reviewer", namespace: "github.com/org/repo", global: false },
    { name: "Docs", namespace: "github.com/org/repo", global: false },
  ],
  cwd_namespace: "github.com/org/repo",
  cwd_global: false,
  ...over,
});

function scriptedAnswers(answers: string[]) {
  const queue = [...answers];
  const prompts: string[] = [];
  const readLine = vi.fn(async (q: string) => {
    prompts.push(q);
    return queue.shift() ?? "";
  });
  return { readLine, prompts };
}

describe("oa-bus restore (#3530)", () => {
  it("prints 'N running · M to restore' first, lists all checked by default, and reopens all on Enter", async () => {
    const launched: TabLaunchSpec[] = [];
    const { readLine } = scriptedAnswers([""]);
    const ctx = fakeCtx({
      stdinIsTTY: true,
      readLine,
      restoreState: vi.fn(async () => stateReply({ running: 1 })),
      checkSessionAvailable: () => true,
      launchTab: vi.fn(async (spec): Promise<TerminalTarget> => {
        launched.push(spec);
        return "iterm";
      }),
    });

    expect(await main(["restore"], () => ctx)).toBe(0);
    expect(ctx.out()[0]).toBe("1 running · 3 to restore");
    const joined = ctx.out().join("\n");
    expect(joined).toContain("1. [x] Builder · Claude Code");
    expect(joined).toContain("2. [x] Reviewer · Codex");
    expect(joined).toContain("3. [x] Docs · Pi");
    expect(launched).toEqual([
      {
        mode: "resume",
        kind: "claude-code",
        cwd: "/repo/app",
        ref: "cl-1",
        roleName: "Builder",
      },
      {
        mode: "resume",
        kind: "codex",
        cwd: "/repo/app",
        ref: "cx-1",
        roleName: "Reviewer",
      },
      {
        mode: "resume",
        kind: "pi",
        cwd: "/repo/docs",
        ref: "pi-1",
        roleName: "Docs",
      },
    ]);
  });

  it("lets the person toggle items to pick a subset, and 'Later' does nothing", async () => {
    const launched: TabLaunchSpec[] = [];
    // Toggle item 2 off, then press Enter -> restores only 1 and 3.
    const subset = fakeCtx({
      stdinIsTTY: true,
      readLine: scriptedAnswers(["2", ""]).readLine,
      restoreState: vi.fn(async () => stateReply()),
      checkSessionAvailable: () => true,
      launchTab: vi.fn(async (spec): Promise<TerminalTarget> => {
        launched.push(spec);
        return "terminal";
      }),
    });
    expect(await main(["restore"], () => subset)).toBe(0);
    expect(launched.map((s) => s.roleName)).toEqual(["Builder", "Docs"]);

    // "Later" launches nothing and exits 0.
    const laterLaunched: TabLaunchSpec[] = [];
    const later = fakeCtx({
      stdinIsTTY: true,
      readLine: scriptedAnswers(["Later"]).readLine,
      restoreState: vi.fn(async () => stateReply()),
      checkSessionAvailable: () => true,
      launchTab: vi.fn(async (spec): Promise<TerminalTarget> => {
        laterLaunched.push(spec);
        return "terminal";
      }),
    });
    expect(await main(["restore"], () => later)).toBe(0);
    expect(laterLaunched).toHaveLength(0);
  });

  it("marks unavailable saved sessions and starts a replacement holding the same role", async () => {
    const launched: TabLaunchSpec[] = [];
    const registered: unknown[] = [];
    const ctx = fakeCtx({
      stdinIsTTY: true,
      // Toggle #2 (unavailable) to start replacement, then Enter -> resumes 1 & 3, replaces 2.
      readLine: scriptedAnswers(["2", ""]).readLine,
      restoreState: vi.fn(async () => stateReply()),
      checkSessionAvailable: (s) => s.ref !== "cx-1",
      registerLaunch: vi.fn(async (req) => {
        registered.push(req);
        return { ok: true };
      }),
      launchTab: vi.fn(async (spec): Promise<TerminalTarget> => {
        launched.push(spec);
        return "tmux";
      }),
    });

    expect(await main(["restore"], () => ctx)).toBe(0);
    const joined = ctx.out().join("\n");
    expect(joined).toContain("Saved session unavailable");
    expect(joined).toContain("Start replacement");
    expect(registered).toEqual([
      expect.objectContaining({
        mode: "replace",
        kind: "codex",
        roleName: "Reviewer",
        cwd: "/repo/app",
        replacesRef: "cx-1",
      }),
    ]);
    expect(launched).toEqual([
      {
        mode: "resume",
        kind: "claude-code",
        cwd: "/repo/app",
        ref: "cl-1",
        roleName: "Builder",
      },
      {
        mode: "replace",
        kind: "codex",
        cwd: "/repo/app",
        roleName: "Reviewer",
      },
      {
        mode: "resume",
        kind: "pi",
        cwd: "/repo/docs",
        ref: "pi-1",
        roleName: "Docs",
      },
    ]);
  });

  it("supports typing 'Start replacement' directly when only an unavailable session remains", async () => {
    const launched: TabLaunchSpec[] = [];
    const registered: unknown[] = [];
    const ctx = fakeCtx({
      stdinIsTTY: true,
      readLine: scriptedAnswers(["Start replacement"]).readLine,
      restoreState: vi.fn(async () =>
        stateReply({
          running: 2,
          saved: [stateReply().saved[1] as RestoreStateReply["saved"][number]],
        }),
      ),
      checkSessionAvailable: () => false,
      registerLaunch: vi.fn(async (req) => {
        registered.push(req);
        return { ok: true };
      }),
      launchTab: vi.fn(async (spec): Promise<TerminalTarget> => {
        launched.push(spec);
        return "iterm";
      }),
    });

    expect(await main(["restore"], () => ctx)).toBe(0);
    expect(ctx.out()[0]).toBe("2 running · 1 to restore");
    expect(registered).toHaveLength(1);
    expect(launched).toEqual([
      {
        mode: "replace",
        kind: "codex",
        cwd: "/repo/app",
        roleName: "Reviewer",
      },
    ]);
  });
});

describe("oa-bus start (#3530)", () => {
  it("prints 'N running · M to restore', asks for role, app, folder and first message, and launches tab", async () => {
    const projectDir = mkdtempSync(join(tmpdir(), "ob-start-proj-"));
    mkdirSync(projectDir, { recursive: true });
    const launched: TabLaunchSpec[] = [];
    const registered: unknown[] = [];
    const ctx = fakeCtx({
      cwd: projectDir,
      stdinIsTTY: true,
      readLine: scriptedAnswers([
        "QA",
        "2",
        projectDir,
        "Run the staging checks",
      ]).readLine,
      restoreState: vi.fn(async () => stateReply({ running: 3, saved: [] })),
      registerLaunch: vi.fn(async (req) => {
        registered.push(req);
        return { ok: true };
      }),
      launchTab: vi.fn(async (spec): Promise<TerminalTarget> => {
        launched.push(spec);
        return "iterm";
      }),
    });

    expect(await main(["start"], () => ctx)).toBe(0);
    expect(ctx.out()[0]).toBe("3 running · 0 to restore");
    expect(registered).toEqual([
      expect.objectContaining({
        mode: "start",
        kind: "codex",
        roleName: "QA",
        cwd: projectDir,
      }),
    ]);
    expect(launched).toEqual([
      {
        mode: "start",
        kind: "codex",
        cwd: projectDir,
        roleName: "QA",
        firstMessage: "Run the staging checks",
      },
    ]);
  });

  it("refuses a role name that already exists with exact copy and opens no tab", async () => {
    const projectDir = mkdtempSync(join(tmpdir(), "ob-start-dup-"));
    const launched: TabLaunchSpec[] = [];
    const ctx = fakeCtx({
      cwd: projectDir,
      stdinIsTTY: true,
      readLine: scriptedAnswers([
        "Builder",
        "claude",
        projectDir,
        "Take over builds",
      ]).readLine,
      restoreState: vi.fn(async () => stateReply({ running: 3, saved: [] })),
      registerLaunch: vi.fn(async () => ({
        ok: false,
        reason: "role_exists" as const,
      })),
      launchTab: vi.fn(async (spec): Promise<TerminalTarget> => {
        launched.push(spec);
        return "iterm";
      }),
    });

    expect(await main(["start"], () => ctx)).toBe(1);
    expect(ctx.out()[0]).toBe("3 running · 0 to restore");
    expect(ctx.err().join("\n")).toContain(
      "That role already exists. Choose another name.",
    );
    expect(launched).toHaveLength(0);
  });

  it("refuses missing required fields and opens no tab", async () => {
    const projectDir = mkdtempSync(join(tmpdir(), "ob-start-empty-"));
    const launched: TabLaunchSpec[] = [];
    const ctx = fakeCtx({
      cwd: projectDir,
      stdinIsTTY: true,
      readLine: scriptedAnswers(["", "1", projectDir, ""]).readLine,
      restoreState: vi.fn(async () => stateReply({ running: 0, saved: [] })),
      launchTab: vi.fn(async (spec): Promise<TerminalTarget> => {
        launched.push(spec);
        return "iterm";
      }),
    });

    expect(await main(["start"], () => ctx)).toBe(1);
    expect(ctx.err().join("\n")).toContain(
      "Enter a role name, folder and first message.",
    );
    expect(launched).toHaveLength(0);
  });

  it("registers an OpenCode start with the role name before opening its tab", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ob-start-oc-"));
    const registerLaunch = vi.fn(async () => ({ ok: true }));
    const launchTab = vi.fn(async (): Promise<TerminalTarget> => "tmux");
    const ctx = fakeCtx({
      cwd: dir,
      restoreState: async () => stateReply({ running: 0, saved: [] }),
      registerLaunch,
      launchTab,
    });
    expect(
      await main(
        [
          "start",
          "--app",
          "opencode",
          "--name",
          "Docs",
          "--dir",
          dir,
          "--message",
          "Check docs",
        ],
        () => ctx,
      ),
    ).toBe(0);
    expect(registerLaunch).toHaveBeenCalledBefore(launchTab);
    expect(registerLaunch).toHaveBeenCalledWith(
      expect.objectContaining({
        mode: "start",
        kind: "opencode",
        roleName: "Docs",
        cwd: dir,
      }),
    );
    expect(launchTab).toHaveBeenCalledWith({
      mode: "start",
      kind: "opencode",
      roleName: "Docs",
      cwd: dir,
      firstMessage: "Check docs",
    });
  });

  it("supports --name, --app, --dir, --message flags and fails clearly when daemon is down", async () => {
    const projectDir = mkdtempSync(join(tmpdir(), "ob-start-flags-"));
    const launched: TabLaunchSpec[] = [];
    const ctx = fakeCtx({
      cwd: projectDir,
      restoreState: vi.fn(async () => stateReply({ running: 1, saved: [] })),
      registerLaunch: vi.fn(async () => ({ ok: true })),
      launchTab: vi.fn(async (spec): Promise<TerminalTarget> => {
        launched.push(spec);
        return "tmux";
      }),
    });

    expect(
      await main(
        [
          "start",
          "--name",
          "Docs",
          "--app",
          "pi",
          "--dir",
          projectDir,
          "--message",
          "Check release notes",
        ],
        () => ctx,
      ),
    ).toBe(0);
    expect(ctx.out()[0]).toBe("1 running · 0 to restore");
    expect(launched).toEqual([
      {
        mode: "start",
        kind: "pi",
        cwd: projectDir,
        roleName: "Docs",
        firstMessage: "Check release notes",
      },
    ]);

    const down = fakeCtx({
      restoreState: vi.fn(async () => {
        throw Object.assign(new Error("connect ENOENT"), { code: "ENOENT" });
      }),
    });
    expect(await main(["restore"], () => down)).toBe(1);
    expect(down.err().join("\n")).toContain("The daemon is not running.");
  });
});
