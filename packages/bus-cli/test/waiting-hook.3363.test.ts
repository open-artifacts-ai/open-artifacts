import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentWaitingInput } from "@oa/bus-protocol";
import { afterEach, describe, expect, it } from "vitest";
import {
  parseClaudeWaitingHook,
  permissionLabelForTool,
  waitingHook,
} from "../src/commands/waiting-hook.ts";
import type { Ctx } from "../src/context.ts";
import {
  CLAUDE_WAITING_HOOK_EVENTS,
  installClaudeWaitingHooks,
  uninstallClaudeWaitingHooks,
} from "../src/steps/claude-hooks.ts";

const temps: string[] = [];
afterEach(() => {
  for (const d of temps.splice(0)) rmSync(d, { recursive: true, force: true });
});

describe("#3363 Slice 3: Claude Code waiting-hook mapping", () => {
  it("maps PermissionRequest tool names to the fixed label enum with no prompt contents", () => {
    expect(permissionLabelForTool("Bash")).toBe("run a command");
    expect(permissionLabelForTool("Edit")).toBe("edit a file");
    expect(permissionLabelForTool("Write")).toBe("edit a file");
    expect(permissionLabelForTool("mcp__github__list_prs")).toBe("use a tool");
    expect(permissionLabelForTool(undefined)).toBe("other");

    const parsed = parseClaudeWaitingHook(
      JSON.stringify({
        session_id: "sess-123",
        hook_event_name: "PermissionRequest",
        tool_name: "Bash",
        tool_input: { command: "rm -rf /secret/credentials.txt" },
        message: "Allow running secret command?",
      }),
    );
    expect(parsed).toEqual({
      agentRef: "sess-123",
      waiting: { kind: "permission", label: "run a command" },
    });
    expect(JSON.stringify(parsed)).not.toContain("secret");
    expect(JSON.stringify(parsed)).not.toContain("rm -rf");
  });

  it("handles Notification permission_prompt and ignores other notification types", () => {
    expect(
      parseClaudeWaitingHook(
        JSON.stringify({
          session_id: "sess-123",
          hook_event_name: "Notification",
          notification_type: "permission_prompt",
          message: "Claude needs your permission to run /secret/script.sh",
        }),
      ),
    ).toEqual({
      agentRef: "sess-123",
      waiting: { kind: "permission" },
    });

    expect(
      parseClaudeWaitingHook(
        JSON.stringify({
          session_id: "sess-123",
          hook_event_name: "Notification",
          notification_type: "idle_prompt",
        }),
      ),
    ).toBeUndefined();
  });

  it("clears waiting on PostToolUse, PostToolUseFailure, UserPromptSubmit, and Stop", () => {
    for (const event of [
      "PostToolUse",
      "PostToolUseFailure",
      "UserPromptSubmit",
      "Stop",
    ]) {
      expect(
        parseClaudeWaitingHook(
          JSON.stringify({ session_id: "sess-123", hook_event_name: event }),
        ),
        event,
      ).toEqual({ agentRef: "sess-123", waiting: null });
    }
  });

  it("rejects invalid JSON and hostile session_id values", () => {
    expect(parseClaudeWaitingHook("not json")).toBeUndefined();
    expect(
      parseClaudeWaitingHook(
        JSON.stringify({
          session_id: "__proto__",
          hook_event_name: "PermissionRequest",
        }),
      ),
    ).toBeUndefined();
  });

  it("waitingHook forwards parsed signal and fails open when daemon is unavailable", async () => {
    const sent: { ref: string; waiting: AgentWaitingInput | null }[] = [];
    const ctx = { home: "/tmp/oa-bus-waiting-hook-test" } as Ctx;
    expect(
      await waitingHook(ctx, {
        stdin: async () =>
          JSON.stringify({
            session_id: "sess-abc",
            hook_event_name: "PermissionRequest",
            tool_name: "Edit",
          }),
        send: async (ref, waiting) => {
          sent.push({ ref, waiting });
        },
      }),
    ).toBe(0);
    expect(sent).toEqual([
      {
        ref: "sess-abc",
        waiting: { kind: "permission", label: "edit a file" },
      },
    ]);

    // Daemon error still exits 0 and prints nothing.
    expect(
      await waitingHook(ctx, {
        stdin: async () =>
          JSON.stringify({
            session_id: "sess-abc",
            hook_event_name: "PostToolUse",
          }),
        send: async () => {
          throw new Error("ENOENT");
        },
      }),
    ).toBe(0);
  });
});

describe("#3363 Slice 3: Claude settings.json hook installation", () => {
  it("installs, idempotently updates, preserves user hooks, and cleanly uninstalls", () => {
    const dir = mkdtempSync(join(tmpdir(), "oa-claude-hooks-"));
    temps.push(dir);
    const claudeDir = join(dir, ".claude");
    mkdirSync(claudeDir, { recursive: true });
    const settingsPath = join(claudeDir, "settings.json");
    writeFileSync(
      settingsPath,
      JSON.stringify(
        {
          outputStyle: "Artifacts Teammate",
          hooks: {
            PostToolUse: [
              {
                matcher: "Bash",
                hooks: [{ type: "command", command: "echo user-hook" }],
              },
            ],
          },
        },
        null,
        2,
      ),
    );

    const busHome = join(dir, ".oa-bus");
    const first = installClaudeWaitingHooks({
      home: dir,
      busHome,
      busBin: [
        "/home/user/.oa-bus/bin/node",
        "/home/user/.oa-bus/bin/dist/index.js",
      ],
    });
    expect(first.changed).toBe(true);

    const afterInstall = JSON.parse(readFileSync(settingsPath, "utf8"));
    expect(afterInstall.outputStyle).toBe("Artifacts Teammate");
    for (const { event } of CLAUDE_WAITING_HOOK_EVENTS) {
      expect(Array.isArray(afterInstall.hooks[event])).toBe(true);
    }
    // User's PostToolUse hook preserved alongside ours.
    expect(afterInstall.hooks.PostToolUse).toHaveLength(2);
    expect(afterInstall.hooks.PostToolUse[0].hooks[0].command).toBe(
      "echo user-hook",
    );

    // Reinstall is idempotent (no duplicate entries).
    const second = installClaudeWaitingHooks({
      home: dir,
      busHome,
      busBin: [
        "/home/user/.oa-bus/bin/node",
        "/home/user/.oa-bus/bin/dist/index.js",
      ],
    });
    expect(second.changed).toBe(false);

    // Uninstall removes only our hooks, preserving user hook and outputStyle.
    expect(uninstallClaudeWaitingHooks({ home: dir, busHome }).changed).toBe(
      true,
    );
    const afterUninstall = JSON.parse(readFileSync(settingsPath, "utf8"));
    expect(afterUninstall.outputStyle).toBe("Artifacts Teammate");
    expect(afterUninstall.hooks.PostToolUse).toHaveLength(1);
    expect(afterUninstall.hooks.PostToolUse[0].hooks[0].command).toBe(
      "echo user-hook",
    );
    expect(afterUninstall.hooks.PermissionRequest).toBeUndefined();
    expect(afterUninstall.hooks.Notification).toBeUndefined();
  });

  it("never removes a foreign hook even when its command contains waiting-hook and dist/index.js", () => {
    const dir = mkdtempSync(join(tmpdir(), "oa-claude-hooks-foreign-"));
    temps.push(dir);
    const claudeDir = join(dir, ".claude");
    mkdirSync(claudeDir, { recursive: true });
    const settingsPath = join(claudeDir, "settings.json");
    const foreignCmd = "node /opt/team-tools/dist/index.js waiting-hook";
    const initial = JSON.stringify(
      {
        hooks: {
          Stop: [
            {
              matcher: "",
              hooks: [{ type: "command", command: foreignCmd }],
            },
          ],
        },
      },
      null,
      2,
    );
    writeFileSync(settingsPath, initial);

    const busHome = join(dir, ".oa-bus");
    // Uninstall when OA never installed anything must leave settings.json untouched.
    expect(uninstallClaudeWaitingHooks({ home: dir, busHome }).changed).toBe(
      false,
    );
    expect(readFileSync(settingsPath, "utf8")).toBe(initial);

    // Install adds our hook alongside the foreign Stop hook without removing it.
    expect(
      installClaudeWaitingHooks({
        home: dir,
        busHome,
        busBin: [
          "/home/user/.oa-bus/bin/node",
          "/home/user/.oa-bus/bin/dist/index.js",
        ],
      }).changed,
    ).toBe(true);
    const afterInstall = JSON.parse(readFileSync(settingsPath, "utf8"));
    expect(afterInstall.hooks.Stop).toHaveLength(2);
    expect(afterInstall.hooks.Stop[0].hooks[0].command).toBe(foreignCmd);

    // Reinstall with a new busBin updates only our recorded entry; foreign stays.
    expect(
      installClaudeWaitingHooks({
        home: dir,
        busHome,
        busBin: [
          "/home/user/.oa-bus/v2/node",
          "/home/user/.oa-bus/v2/dist/index.js",
        ],
      }).changed,
    ).toBe(true);
    const afterUpdate = JSON.parse(readFileSync(settingsPath, "utf8"));
    expect(afterUpdate.hooks.Stop).toHaveLength(2);
    expect(afterUpdate.hooks.Stop[0].hooks[0].command).toBe(foreignCmd);
    expect(afterUpdate.hooks.Stop[1].hooks[0].command).toContain("/v2/");

    // Uninstall removes only our recorded entry and keeps the foreign Stop hook.
    expect(uninstallClaudeWaitingHooks({ home: dir, busHome }).changed).toBe(
      true,
    );
    const afterUninstall = JSON.parse(readFileSync(settingsPath, "utf8"));
    expect(afterUninstall.hooks.Stop).toHaveLength(1);
    expect(afterUninstall.hooks.Stop[0].hooks[0].command).toBe(foreignCmd);
    expect(afterUninstall.hooks.PermissionRequest).toBeUndefined();
  });

  it("leaves symlinked settings.json untouched", () => {
    const dir = mkdtempSync(join(tmpdir(), "oa-claude-hooks-link-"));
    temps.push(dir);
    const claudeDir = join(dir, ".claude");
    mkdirSync(claudeDir, { recursive: true });
    const target = join(dir, "real.json");
    writeFileSync(target, "{}");
    symlinkSync(target, join(claudeDir, "settings.json"));

    const res = installClaudeWaitingHooks({
      home: dir,
      busHome: join(dir, ".oa-bus"),
      busBin: ["oa-bus"],
    });
    expect(res.changed).toBe(false);
    expect(readFileSync(target, "utf8")).toBe("{}");
  });
});
