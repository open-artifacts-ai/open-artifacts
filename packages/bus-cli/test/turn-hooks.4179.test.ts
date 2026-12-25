// #4179: the Claude Code and Antigravity turn hooks.
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { agyTurn } from "../src/commands/agy-turn.ts";
import {
  parseClaudeTurnHook,
  waitingHook,
} from "../src/commands/waiting-hook.ts";
import { agyTurnHookCommand } from "../src/steps/antigravity.ts";
import { fakeCtx } from "./fake.ts";

const payload = (event: string, more: object = {}) =>
  JSON.stringify({ session_id: "s1", hook_event_name: event, ...more });

describe("Claude Code turn hooks", () => {
  it.each([
    ["UserPromptSubmit", {}, "working"],
    ["PostToolUse", {}, "working"],
    ["PostToolUseFailure", {}, "working"],
    ["Stop", {}, "idle"],
    ["Notification", { notification_type: "idle_prompt" }, "idle"],
    ["Notification", { notification_type: "permission_prompt" }, undefined],
    ["PermissionRequest", {}, undefined],
    ["PostToolUse", { agent_id: "sub" }, undefined],
  ])("%s %o -> %s", (event, more, state) => {
    expect(parseClaudeTurnHook(payload(event, more))?.state).toBe(state);
  });

  const run = async (text: string, failTurn = false) => {
    const sent: unknown[] = [];
    const code = await waitingHook(fakeCtx(), {
      stdin: async () => text,
      order: () => ({ atMs: 1 }),
      send: async (_ref, waiting) => {
        sent.push(["waiting", waiting]);
      },
      sendTurn: async (_ref, state) => {
        if (failTurn) throw new Error("older daemon");
        sent.push(["turn", state]);
      },
    });
    return { code, sent };
  };

  it("sends the permission wait and the turn separately", async () => {
    expect((await run(payload("Stop"))).sent).toEqual([
      ["waiting", null],
      ["turn", "idle"],
    ]);
    expect(
      (await run(payload("PermissionRequest", { tool_name: "Bash" }))).sent,
    ).toEqual([["waiting", { kind: "permission", label: "run a command" }]]);
  });

  it("an older daemon refusing the turn never fails the hook", async () => {
    expect(await run(payload("UserPromptSubmit"), true)).toEqual({
      code: 0,
      sent: [["waiting", null]],
    });
  });
});

describe("Antigravity turn hooks", () => {
  const run = async (home: string, event: string, applied = true) => {
    const ctx = fakeCtx();
    ctx.home = home;
    const sent: unknown[] = [];
    await agyTurn(ctx, {
      stdin: async () =>
        JSON.stringify({ hookEventName: event, conversationId: "c-1" }),
      send: async (ref, state) => {
        sent.push([ref, state]);
        return applied;
      },
    });
    return sent;
  };

  it("PreInvocation is working and marks it; Stop is idle and clears it", async () => {
    const home = mkdtempSync(join(tmpdir(), "ob-turn-"));
    const marker = join(home, "antigravity", "turn.c-1");
    expect(await run(home, "PreInvocation")).toEqual([["c-1", "working"]]);
    expect(existsSync(marker)).toBe(true);
    expect(await run(home, "Stop")).toEqual([["c-1", "idle"]]);
    expect(existsSync(marker)).toBe(false);
  });

  it("leaves no marker when the daemon did not take it", async () => {
    const home = mkdtempSync(join(tmpdir(), "ob-turn-"));
    await run(home, "PreInvocation", false);
    expect(existsSync(join(home, "antigravity", "turn.c-1"))).toBe(false);
  });

  it.skipIf(process.platform === "win32")(
    "the shell skips Node while the marker is fresh",
    () => {
      const home = mkdtempSync(join(tmpdir(), "ob-turn-"));
      const cmd = agyTurnHookCommand(["/bin/echo"], home, "PreInvocation");
      const sh = () =>
        execFileSync("/bin/sh", ["-c", cmd], {
          encoding: "utf8",
          env: { PATH: "/usr/bin:/bin", ANTIGRAVITY_CONVERSATION_ID: "c-1" },
        }).trim();
      expect(sh()).toBe("agy-turn");
      mkdirSync(join(home, "antigravity"));
      writeFileSync(join(home, "antigravity", "turn.c-1"), "");
      expect(sh()).toBe("{}");
    },
  );
});
