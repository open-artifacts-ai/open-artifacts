// #5235: `oa-bus agy-hello` skips subagents and killed conversations before
// calling the daemon, writing conversation state, or requesting a watcher.
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readAgyConversation } from "@oa/bus-adapter-claude-code";
import { HelloRefused } from "@oa/bus-ipc";
import { describe, expect, it } from "vitest";
import { agyHello, agyPayloadIsSubagent } from "../src/commands/agy-hello.ts";
import type { Ctx } from "../src/context.ts";

const PARENT = "890034c5-f928-4c96-9395-7fc3849ad0ac";
const SUB = "41ed21e6-1b0d-469a-877b-8bc09b82b347";
const AGY = 4242;

function makeCtx() {
  const home = mkdtempSync(join(tmpdir(), "ob-agyh5235-"));
  const out: string[] = [];
  const ctx: Ctx = {
    home,
    userHome: home,
    env: {},
    cwd: "/w/app",
    stdout: {
      write: (s: string) => {
        out.push(s);
        return true;
      },
    },
    stderr: { write: () => true },
  } as unknown as Ctx;
  return { ctx, home, out };
}

describe("agyPayloadIsSubagent (#5235)", () => {
  it("detects explicit parent, root != conversationId, and nestingDepth > 0", () => {
    expect(
      agyPayloadIsSubagent(
        JSON.stringify({ conversationId: SUB, parentConversationId: PARENT }),
        SUB,
      ),
    ).toBe(true);
    expect(
      agyPayloadIsSubagent(
        JSON.stringify({ conversationId: SUB, parent_conversation_id: PARENT }),
        SUB,
      ),
    ).toBe(true);
    expect(
      agyPayloadIsSubagent(
        JSON.stringify({ conversationId: SUB, rootConversationId: PARENT }),
        SUB,
      ),
    ).toBe(true);
    expect(
      agyPayloadIsSubagent(
        JSON.stringify({ conversationId: SUB, root_conversation_id: PARENT }),
        SUB,
      ),
    ).toBe(true);
    expect(
      agyPayloadIsSubagent(
        JSON.stringify({ conversationId: SUB, nestingDepth: 1 }),
        SUB,
      ),
    ).toBe(true);
    expect(
      agyPayloadIsSubagent(
        JSON.stringify({ conversationId: SUB, nesting_depth: 2 }),
        SUB,
      ),
    ).toBe(true);
  });

  it("returns false for normal top-level payloads and root == conversationId", () => {
    expect(
      agyPayloadIsSubagent(
        JSON.stringify({ conversationId: PARENT, cwd: "/w/app" }),
        PARENT,
      ),
    ).toBe(false);
    expect(
      agyPayloadIsSubagent(
        JSON.stringify({
          conversationId: PARENT,
          rootConversationId: PARENT,
          nestingDepth: 0,
          parentConversationId: "",
        }),
        PARENT,
      ),
    ).toBe(false);
    expect(agyPayloadIsSubagent("not json", PARENT)).toBe(false);
  });
});

describe("oa-bus agy-hello subagent & killed filtering (#5235)", () => {
  it("skips daemon hello, state write, rules, and watch prompt for DB-marked subagents", async () => {
    const { ctx, home, out } = makeCtx();
    let helloCalls = 0;
    const code = await agyHello(ctx, {
      stdin: async () =>
        JSON.stringify({
          hookEventName: "SessionStart",
          conversationId: SUB,
          cwd: "/w/app",
        }),
      ppid: AGY,
      proc: () => ({ ppid: 1, name: "agy" }),
      procStart: () => "t0",
      title: async () => undefined,
      renamed: () => undefined,
      conversationState: () => "subagent",
      hello: async () => {
        helloCalls += 1;
        return { name: "agy", rules: "some rules" };
      },
      localRules: () => "bundled rules",
      watcherLive: () => false,
      watchLine: () => "/bin/oa-bus agy-watch",
    });
    expect(code).toBe(0);
    expect(helloCalls).toBe(0);
    expect(readAgyConversation(home, AGY, SUB)).toBeUndefined();
    expect(out.join("")).toBe("{}\n");
  });

  it("skips daemon hello for stdin-marked subagents even without DB row", async () => {
    const { ctx, home, out } = makeCtx();
    let helloCalls = 0;
    const code = await agyHello(ctx, {
      stdin: async () =>
        JSON.stringify({
          hookEventName: "SessionStart",
          conversationId: SUB,
          parentConversationId: PARENT,
          cwd: "/w/app",
        }),
      ppid: AGY,
      proc: () => ({ ppid: 1, name: "agy" }),
      procStart: () => "t0",
      title: async () => undefined,
      renamed: () => undefined,
      conversationState: () => undefined,
      hello: async () => {
        helloCalls += 1;
        return { name: "agy" };
      },
      localRules: () => null,
      watcherLive: () => true,
      watchLine: () => undefined,
    });
    expect(code).toBe(0);
    expect(helloCalls).toBe(0);
    expect(readAgyConversation(home, AGY, SUB)).toBeUndefined();
    expect(out.join("")).toBe("{}\n");
  });

  it("skips daemon hello for killed conversations", async () => {
    const { ctx, home, out } = makeCtx();
    let helloCalls = 0;
    const code = await agyHello(ctx, {
      stdin: async () =>
        JSON.stringify({
          hookEventName: "PreInvocation",
          conversationId: SUB,
          cwd: "/w/app",
        }),
      ppid: AGY,
      proc: () => ({ ppid: 1, name: "agy" }),
      procStart: () => "t0",
      title: async () => undefined,
      renamed: () => undefined,
      conversationState: () => "conversation_killed",
      hello: async () => {
        helloCalls += 1;
        return { name: "agy" };
      },
      localRules: () => null,
      watcherLive: () => false,
      watchLine: () => "/bin/oa-bus agy-watch",
    });
    expect(code).toBe(0);
    expect(helloCalls).toBe(0);
    expect(readAgyConversation(home, AGY, SUB)).toBeUndefined();
    expect(out.join("")).toBe("{}\n");
  });

  it("does not emit local bus/memory rules when the daemon refuses hello with HelloRefused", async () => {
    const { ctx, home, out } = makeCtx();
    let localRulesCalls = 0;
    const code = await agyHello(ctx, {
      stdin: async () =>
        JSON.stringify({
          hookEventName: "SessionStart",
          conversationId: SUB,
          cwd: "/w/app",
        }),
      ppid: AGY,
      proc: () => ({ ppid: 1, name: "agy" }),
      procStart: () => "t0",
      title: async () => undefined,
      renamed: () => undefined,
      conversationState: () => undefined,
      hello: async () => {
        throw new HelloRefused({
          v: 1,
          id: "hello",
          type: "error",
          code: "unauthorized",
          message:
            "oa-bus: a subagent is not on the bus; only the main Antigravity conversation can use Open Artifacts bus",
        });
      },
      localRules: () => {
        localRulesCalls += 1;
        return "bundled rules";
      },
      watcherLive: () => false,
      watchLine: () => "/bin/oa-bus agy-watch",
    });
    expect(code).toBe(0);
    expect(localRulesCalls).toBe(0);
    expect(readAgyConversation(home, AGY, SUB)).toBeUndefined();
    expect(out.join("")).toBe("{}\n");
  });

  it("still joins normal top-level conversations", async () => {
    const { ctx, home } = makeCtx();
    let helloCalls = 0;
    const code = await agyHello(ctx, {
      stdin: async () =>
        JSON.stringify({
          hookEventName: "SessionStart",
          conversationId: PARENT,
          cwd: "/w/app",
        }),
      ppid: AGY,
      proc: () => ({ ppid: 1, name: "agy" }),
      procStart: () => "t0",
      title: async () => "Manager",
      renamed: () => undefined,
      conversationState: () => undefined,
      hello: async () => {
        helloCalls += 1;
        return { name: "Manager", rules: null };
      },
      localRules: () => null,
      watcherLive: () => true,
      watchLine: () => undefined,
    });
    expect(code).toBe(0);
    expect(helloCalls).toBe(1);
    expect(readAgyConversation(home, AGY, PARENT)?.conversationId).toBe(PARENT);
  });
});
