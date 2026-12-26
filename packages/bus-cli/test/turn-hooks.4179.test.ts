// #4179: the Claude Code and Antigravity turn hooks.
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { writeAgyConversation } from "@oa/bus-adapter-claude-code";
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
  const OWNER = 4242;
  const COPY = 5555;
  const START = new Map([
    [OWNER, "t0"],
    [COPY, "t5"],
  ]);
  const temp = () => mkdtempSync(join(tmpdir(), "ob-turn-"));
  /** A home where `OWNER` joined conversation `ref`. */
  const joined = (ref = "c-1") => {
    const home = temp();
    writeAgyConversation(
      home,
      { pid: OWNER, procStart: "t0", conversationId: ref, cwd: "/w" },
      () => true,
    );
    return home;
  };
  const markerOf = (home: string, pid = OWNER) =>
    join(home, "antigravity", `${pid}.turn.c-1`);
  const run = async (
    home: string,
    event: string,
    { applied = true, pid = OWNER, ref = "c-1" } = {},
  ) => {
    const ctx = fakeCtx();
    ctx.home = home;
    const sent: unknown[] = [];
    await agyTurn(ctx, {
      stdin: async () =>
        JSON.stringify({ hookEventName: event, conversationId: ref }),
      send: async (to, state) => {
        sent.push([to, state]);
        return applied;
      },
      ppid: pid,
      proc: () => ({ ppid: 1, name: "agy" }),
      procStart: (p) => START.get(p) ?? null,
    });
    return sent;
  };

  it("PreInvocation is working and marks it; Stop is idle and clears it", async () => {
    const home = joined();
    expect(await run(home, "PreInvocation")).toEqual([["c-1", "working"]]);
    expect(existsSync(markerOf(home))).toBe(true);
    expect(await run(home, "Stop")).toEqual([["c-1", "idle"]]);
    expect(existsSync(markerOf(home))).toBe(false);
  });

  it("leaves no marker when the daemon did not take it", async () => {
    const home = joined();
    await run(home, "PreInvocation", { applied: false });
    expect(existsSync(markerOf(home))).toBe(false);
  });

  it("#3520: a split-brain copy changes neither the turn nor the owner's marker", async () => {
    const home = joined();
    await run(home, "PreInvocation");
    for (const event of ["PreInvocation", "Stop"])
      expect(await run(home, event, { pid: COPY })).toEqual([]);
    expect(existsSync(markerOf(home))).toBe(true);
    expect(existsSync(markerOf(home, COPY))).toBe(false);
  });

  it("an id the shell never reads is still sent, without a marker", async () => {
    const home = joined("C.1");
    expect(await run(home, "PreInvocation", { ref: "C.1" })).toEqual([
      ["C.1", "working"],
    ]);
    expect(existsSync(join(home, "antigravity", `${OWNER}.turn.C.1`))).toBe(
      false,
    );
  });

  it("a gone process's markers go with its records", async () => {
    const home = joined();
    await run(home, "PreInvocation");
    writeAgyConversation(
      home,
      { pid: COPY, procStart: "t5", conversationId: "c-2", cwd: "/w" },
      (pid) => pid !== OWNER,
    );
    expect(existsSync(markerOf(home))).toBe(false);
  });

  it.skipIf(process.platform === "win32")(
    "the shell skips Node while the marker is fresh",
    () => {
      const home = temp();
      const cmd = agyTurnHookCommand(["/bin/echo"], home, "PreInvocation");
      const sh = (conv = "c-1") =>
        execFileSync("/bin/sh", ["-c", cmd], {
          encoding: "utf8",
          env: { PATH: "/usr/bin:/bin", ANTIGRAVITY_CONVERSATION_ID: conv },
        }).trim();
      expect(sh()).toBe("agy-turn");
      mkdirSync(join(home, "antigravity"));
      // The shell's parent is this test process, as agy is the hook's.
      writeFileSync(markerOf(home, process.pid), "");
      expect(sh()).toBe("{}");
      expect(sh("C.1")).toBe("agy-turn");
    },
  );
});
