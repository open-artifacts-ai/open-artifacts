import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { AgentWaitingInput } from "@oa/bus-protocol";
import { describe, expect, it } from "vitest";
import {
  defaultWaitingHookOrder,
  type WaitingHookOrder,
  waitingHook,
} from "../src/commands/waiting-hook.ts";
import {
  CLAUDE_WAITING_HOOK_EVENTS,
  claudeWaitingHookCommand,
  claudeWaitingHookCoverage,
  installClaudeWaitingHooks,
  uninstallClaudeWaitingHooks,
} from "../src/steps/claude-hooks.ts";
import { fakeCtx } from "./fake.ts";

const CLEAR_EVENTS = new Set([
  "PostToolUse",
  "PostToolUseFailure",
  "UserPromptSubmit",
  "Stop",
]);

function setup() {
  const ctx = fakeCtx({ which: (name) => name === "claude" });
  const claudeDir = join(ctx.userHome, ".claude");
  mkdirSync(claudeDir, { recursive: true });
  mkdirSync(ctx.home, { recursive: true });
  const settingsPath = join(claudeDir, "settings.json");
  const installPath = join(ctx.home, "install.json");
  const readSettings = () => JSON.parse(readFileSync(settingsPath, "utf8"));
  return { ctx, settingsPath, installPath, readSettings };
}

describe("#5704: async clear waiting-hooks and upgrade migration", () => {
  it("installs clear events with async: true and keeps wait events sync", () => {
    const { ctx, readSettings } = setup();
    const opts = {
      home: ctx.userHome,
      busHome: ctx.home,
      env: ctx.env,
      busBin: ["/home/u/.oa-bus/bin/node", "/home/u/.oa-bus/bin/dist/index.js"],
    };

    expect(installClaudeWaitingHooks(opts)).toEqual({
      changed: true,
      skipped: false,
    });
    const doc = readSettings();
    for (const { event, matcher } of CLAUDE_WAITING_HOOK_EVENTS) {
      expect(doc.hooks[event]).toHaveLength(1);
      expect(doc.hooks[event][0].matcher).toBe(matcher);
      const hook = doc.hooks[event][0].hooks[0];
      expect(hook.type).toBe("command");
      if (CLEAR_EVENTS.has(event)) {
        expect(hook.async).toBe(true);
      } else {
        expect(hook.async).toBeUndefined();
      }
    }
    expect(claudeWaitingHookCoverage(opts)).toBe("registered");
  });

  it("upgrades previously installed sync entries in place while preserving foreign hooks", () => {
    const { ctx, settingsPath, installPath, readSettings } = setup();
    const busBin = [
      "/home/u/.oa-bus/bin/node",
      "/home/u/.oa-bus/bin/dist/index.js",
    ];
    const cmd = claudeWaitingHookCommand(busBin, ctx.userHome, ctx.home);
    const foreignPostTool = {
      matcher: "Bash",
      hooks: [{ type: "command", command: "echo user-post-tool" }],
    };
    const foreignStop = {
      matcher: "",
      hooks: [
        {
          type: "command",
          command: "node /opt/team/dist/index.js waiting-hook",
        },
      ],
    };
    const foreignScript = {
      matcher: "",
      hooks: [{ type: "command", command: ".claude/hooks/on-stop.sh" }],
    };
    const sharedGroupForeign = {
      type: "command",
      command: "echo beside-ours",
    };

    // Simulate pre-#5704 install: all 6 events installed synchronously.
    writeFileSync(
      installPath,
      JSON.stringify({ claudeWaitingHooks: { command: cmd } }),
    );
    writeFileSync(
      settingsPath,
      JSON.stringify({
        outputStyle: "Artifacts Teammate",
        hooks: {
          PermissionRequest: [
            { matcher: "", hooks: [{ type: "command", command: cmd }] },
          ],
          Notification: [
            {
              matcher: "permission_prompt",
              hooks: [{ type: "command", command: cmd }],
            },
          ],
          PostToolUse: [
            foreignPostTool,
            {
              matcher: "",
              hooks: [sharedGroupForeign, { type: "command", command: cmd }],
            },
          ],
          PostToolUseFailure: [
            { matcher: "", hooks: [{ type: "command", command: cmd }] },
          ],
          UserPromptSubmit: [
            { matcher: "", hooks: [{ type: "command", command: cmd }] },
          ],
          Stop: [
            foreignStop,
            foreignScript,
            { matcher: "", hooks: [{ type: "command", command: cmd }] },
          ],
        },
      }),
    );

    const opts = {
      home: ctx.userHome,
      busHome: ctx.home,
      env: ctx.env,
      busBin,
    };
    // Stale sync clear entries are reported as incomplete so doctor catches them.
    expect(claudeWaitingHookCoverage(opts)).toBe("incomplete");

    // Upgrade rewrites our entries to add async: true on clear events.
    expect(installClaudeWaitingHooks(opts)).toEqual({
      changed: true,
      skipped: false,
    });
    expect(claudeWaitingHookCoverage(opts)).toBe("registered");

    const upgraded = readSettings();
    expect(upgraded.outputStyle).toBe("Artifacts Teammate");
    for (const ev of CLEAR_EVENTS) {
      const ours = upgraded.hooks[ev].flatMap(
        (g: { hooks: Record<string, unknown>[] }) =>
          g.hooks.filter((h) => h.command === cmd),
      );
      expect(ours).toEqual([{ type: "command", command: cmd, async: true }]);
    }
    for (const ev of ["PermissionRequest", "Notification"]) {
      const ours = upgraded.hooks[ev].flatMap(
        (g: { hooks: Record<string, unknown>[] }) =>
          g.hooks.filter((h) => h.command === cmd),
      );
      expect(ours).toEqual([{ type: "command", command: cmd }]);
    }

    // All foreign hooks remain intact.
    expect(upgraded.hooks.PostToolUse[0]).toEqual(foreignPostTool);
    expect(upgraded.hooks.PostToolUse[1]).toEqual({
      matcher: "",
      hooks: [sharedGroupForeign],
    });
    expect(upgraded.hooks.Stop[0]).toEqual(foreignStop);
    expect(upgraded.hooks.Stop[1]).toEqual(foreignScript);

    // Re-running upgrade is idempotent.
    expect(installClaudeWaitingHooks(opts)).toEqual({
      changed: false,
      skipped: false,
    });

    // Uninstall removes only our async entries; foreign hooks stay.
    expect(uninstallClaudeWaitingHooks(opts)).toEqual({ changed: true });
    const afterUninstall = readSettings();
    expect(afterUninstall.hooks.PostToolUse).toEqual([
      foreignPostTool,
      { matcher: "", hooks: [sharedGroupForeign] },
    ]);
    expect(afterUninstall.hooks.Stop).toEqual([foreignStop, foreignScript]);
    expect(afterUninstall.hooks.PermissionRequest).toBeUndefined();
    expect(afterUninstall.hooks.Notification).toBeUndefined();
  });

  it("upgrades from a previous versioned command path and marks wrong async flags incomplete", () => {
    const { ctx, settingsPath, installPath, readSettings } = setup();
    const oldBin = [
      "/home/u/.oa-bus/versions/0.640.0/node",
      "/home/u/.oa-bus/versions/0.640.0/dist/index.js",
    ];
    const newBin = [
      "/home/u/.oa-bus/versions/0.646.0/node",
      "/home/u/.oa-bus/versions/0.646.0/dist/index.js",
    ];
    const oldCmd = claudeWaitingHookCommand(oldBin, ctx.userHome, ctx.home);
    const newCmd = claudeWaitingHookCommand(newBin, ctx.userHome, ctx.home);
    const foreign = {
      matcher: "",
      hooks: [{ type: "command", command: "my-custom-hook --keep" }],
    };

    writeFileSync(
      installPath,
      JSON.stringify({ claudeWaitingHooks: { command: oldCmd } }),
    );
    writeFileSync(
      settingsPath,
      JSON.stringify({
        hooks: {
          PostToolUse: [
            foreign,
            { matcher: "", hooks: [{ type: "command", command: oldCmd }] },
          ],
          Stop: [
            { matcher: "", hooks: [{ type: "command", command: oldCmd }] },
          ],
        },
      }),
    );

    const opts = {
      home: ctx.userHome,
      busHome: ctx.home,
      env: ctx.env,
      busBin: newBin,
    };
    expect(installClaudeWaitingHooks(opts)).toEqual({
      changed: true,
      skipped: false,
    });
    const doc = readSettings();
    expect(doc.hooks.PostToolUse).toEqual([
      foreign,
      {
        matcher: "",
        hooks: [{ type: "command", command: newCmd, async: true }],
      },
    ]);
    expect(doc.hooks.Stop).toEqual([
      {
        matcher: "",
        hooks: [{ type: "command", command: newCmd, async: true }],
      },
    ]);
    expect(claudeWaitingHookCoverage(opts)).toBe("registered");

    // Flipping async off on a clear event or on for a wait event reports incomplete.
    const noAsync = structuredClone(doc);
    delete noAsync.hooks.PostToolUse[1].hooks[0].async;
    writeFileSync(settingsPath, JSON.stringify(noAsync));
    expect(claudeWaitingHookCoverage(opts)).toBe("incomplete");

    const wrongWaitAsync = structuredClone(doc);
    wrongWaitAsync.hooks.PermissionRequest[0].hooks[0].async = true;
    writeFileSync(settingsPath, JSON.stringify(wrongWaitAsync));
    expect(claudeWaitingHookCoverage(opts)).toBe("incomplete");
  });

  it("captures process start ordering metadata without touching prompt content", async () => {
    // Linux with spaces and ')' inside comm field.
    const stat =
      "4242 (node (v26)) S 1 4242 4242 0 -1 4194560 100 0 0 0 5 2 0 0 20 0 11 0 987654321 1000 50";
    expect(
      defaultWaitingHookOrder(
        "linux",
        () => stat,
        () => 1_700_000_000_500,
        () => 0.2,
      ),
    ).toEqual({ atMs: 1_700_000_000_300, startTicks: "987654321" });

    // Linux fallback when /proc/self/stat is unavailable.
    expect(
      defaultWaitingHookOrder(
        "linux",
        () => {
          throw new Error("ENOENT");
        },
        () => 1_700_000_000_500,
        () => 0.2,
      ),
    ).toEqual({ atMs: 1_700_000_000_300 });

    // Non-Linux skips /proc/self/stat entirely.
    let readCalled = false;
    expect(
      defaultWaitingHookOrder(
        "darwin",
        () => {
          readCalled = true;
          return stat;
        },
        () => 1_700_000_000_500,
        () => 0.15,
      ),
    ).toEqual({ atMs: 1_700_000_000_350 });
    expect(readCalled).toBe(false);

    // waitingHook forwards captured order to send().
    const events: string[] = [];
    const sent: {
      ref: string;
      waiting: AgentWaitingInput | null;
      order?: WaitingHookOrder;
    }[] = [];
    const ctx = fakeCtx();
    expect(
      await waitingHook(ctx, {
        order: () => {
          events.push("order");
          return { atMs: 12345, startTicks: "777" };
        },
        stdin: async () => {
          events.push("stdin");
          return JSON.stringify({
            session_id: "sess-5704",
            hook_event_name: "PostToolUse",
            tool_name: "Bash",
          });
        },
        send: async (ref, waiting, order) => {
          events.push("send");
          sent.push({ ref, waiting, order });
        },
      }),
    ).toBe(0);
    expect(events).toEqual(["order", "stdin", "send"]);
    expect(sent).toEqual([
      {
        ref: "sess-5704",
        waiting: null,
        order: { atMs: 12345, startTicks: "777" },
      },
    ]);
  });
});
