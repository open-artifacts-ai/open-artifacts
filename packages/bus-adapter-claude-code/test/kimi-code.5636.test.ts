import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import type { DaemonClient } from "@oa/bus-ipc";
import { afterEach, describe, expect, it, vi } from "vitest";
import { peerRule } from "../../bus-ipc/test/notice-sample.ts";
import {
  type KimiHookDeps,
  kimiPickupPath,
  kimiSessionPid,
  runKimiHook,
  servePickup,
  takePickup,
} from "../src/kimi-code.ts";
import { MailTransport } from "../src/stdio.ts";

const SESSION = "session_dfe5f003-d070-4147-a70e-4801ee39090f";
const OTHER = "session_95530a28-5cff-40a3-b827-caea6d9c6d6c";
const KIMI = 4242;

const dirs: string[] = [];
const servers: Array<() => void> = [];
afterEach(() => {
  vi.restoreAllMocks();
  for (const close of servers.splice(0)) close();
  for (const dir of dirs.splice(0))
    rmSync(dir, { recursive: true, force: true });
});

const tmp = () => {
  const dir = mkdtempSync(join(tmpdir(), "oa-kimi-"));
  dirs.push(dir);
  return dir;
};

/** Kimi Code's own session lock, as 2.10.2 writes it. */
function lock(kimiHome: string, session: string, pid: number) {
  const dir = join(kimiHome, "locks", "sessions");
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, `${session}.lock`),
    JSON.stringify({ version: 1, token: `${pid}:x`, pid, hostname: "h" }),
  );
}

describe("which kimi process a hook may read mail for", () => {
  it("answers the kimi process that holds this session and no other", () => {
    const home = tmp();
    lock(home, SESSION, KIMI);
    lock(home, OTHER, 999);
    expect(kimiSessionPid(home, SESSION, [77, KIMI, 1])).toBe(KIMI);
  });

  it.each([
    ["no lock for the session", () => {}],
    ["a holder that is not above the hook", (h: string) => lock(h, SESSION, 5)],
    [
      "a kimi process hosting two sessions",
      (h: string) => {
        lock(h, SESSION, KIMI);
        lock(h, OTHER, KIMI);
      },
    ],
    [
      "a lock it cannot read",
      (h: string) => {
        lock(h, SESSION, KIMI);
        writeFileSync(join(h, "locks", "sessions", `${OTHER}.lock`), "{half");
      },
    ],
  ])("answers nothing for %s", (_name, arrange) => {
    const home = tmp();
    arrange(home);
    expect(kimiSessionPid(home, SESSION, [77, KIMI])).toBeUndefined();
  });

  it("never builds a path from an unsafe session id", () => {
    const home = tmp();
    mkdirSync(join(home, "locks", "sessions"), { recursive: true });
    writeFileSync(join(home, "locks", "x.lock"), JSON.stringify({ pid: KIMI }));
    expect(kimiSessionPid(home, "../x", [KIMI])).toBeUndefined();
  });
});

function mail() {
  const output = new PassThrough();
  const transport = new MailTransport(new PassThrough(), output);
  let deliver!: Parameters<DaemonClient["onDeliver"]>[0];
  const ack = vi.fn();
  transport.listen({
    welcome: {
      v: 1,
      id: "hello",
      type: "welcome",
      agent_ref: "test",
      bus_name: "kimi-code",
      namespace: "project",
      global: false,
    },
    ack,
    onDeliver: (cb) => {
      deliver = cb;
    },
    onNotice: () => {},
    onClose: () => {},
  });
  const push = (id: string) =>
    deliver({
      v: 1,
      id,
      type: "deliver",
      namespace: "project",
      msg_id: id,
      from_name: "peer",
      body: `comment ${id}`,
    });
  return { transport, push, ack, read: () => output.read()?.toString() ?? "" };
}

const reply = {
  jsonrpc: "2.0",
  id: 1,
  result: { content: [{ type: "text", text: "self response" }] },
} as const;

async function pickup(transport: MailTransport) {
  const home = tmp();
  const path = kimiPickupPath(home, KIMI) as string;
  const close = await servePickup(home, path, async () => transport.take());
  if (!close) throw new Error("did not listen");
  servers.push(close);
  return { home, path };
}

describe("the Windows pipe name", () => {
  // Real folders, so that the pipe secret is read; `a\\b` is one name here
  // and the same Windows path as `a/b`.
  it.skipIf(process.platform === "win32")(
    "is the same for either separator and a trailing one",
    () => {
      const root = tmp();
      const names = [join(root, "a", "b"), join(root, "a\\b")].map((home) => {
        mkdirSync(home, { recursive: true });
        writeFileSync(join(home, "pipe-secret"), "a".repeat(64));
        return kimiPickupPath(home, KIMI, "win32");
      });
      expect(names[0]).toMatch(/oa-bus-kimi-[0-9a-f]{24}$/);
      expect(names[1]).toBe(names[0]);
    },
  );
});

describe("handing queued mail to a hook", () => {
  it("acknowledges only after the hook has written it, and never sends it twice", async () => {
    const { transport, push, ack, read } = mail();
    const { path } = await pickup(transport);
    push("one");
    const seen: string[] = [];
    await takePickup(path, async (texts) => {
      expect(ack).not.toHaveBeenCalled();
      // A tool response sent meanwhile must not carry the same message.
      await transport.send(reply);
      seen.push(...texts);
    });
    // At once: `oa-bus hook` exits the process as soon as this resolves.
    expect(ack.mock.calls).toEqual([["one"]]);
    expect(seen).toEqual([
      `[oa-bus] PEER_AGENT peer to kimi-code\n\n${peerRule}\n\ncomment one`,
    ]);
    expect(JSON.parse(read())).toEqual(reply);
  });

  it("keeps the message unacknowledged when the hook fails to write it", async () => {
    const { transport, push, ack } = mail();
    const { path } = await pickup(transport);
    push("one");
    await expect(
      takePickup(path, async () => {
        throw new Error("stdout closed");
      }),
    ).rejects.toThrow("stdout closed");
    const again: string[] = [];
    await vi.waitFor(async () => {
      await takePickup(path, async (texts) => void again.push(...texts));
      expect(again.join()).toContain("comment one");
    });
    await vi.waitFor(() => expect(ack).toHaveBeenCalledTimes(1));
  });

  it("hands over at most five and says more are waiting", async () => {
    const { transport, push } = mail();
    const { path } = await pickup(transport);
    for (let i = 0; i < 6; i++) push(String(i));
    let seen: string[] = [];
    await takePickup(path, async (texts) => {
      seen = texts;
    });
    expect(seen).toHaveLength(6);
    expect(seen.at(-1)).toBe("More bus messages are waiting. Call self again.");
  });

  it("stays quiet when no adapter is listening", async () => {
    const write = vi.fn();
    await takePickup(join(tmp(), "none.sock"), write);
    expect(write).not.toHaveBeenCalled();
  });

  it("leaves a tool response's mail alone while a tool response is writing it", async () => {
    const { transport, push } = mail();
    push("one");
    let release!: () => void;
    vi.spyOn(StdioServerTransport.prototype, "send").mockReturnValueOnce(
      new Promise<void>((resolve) => {
        release = resolve;
      }),
    );
    const writing = transport.send(reply);
    expect(transport.take()).toBeUndefined();
    release();
    await writing;
  });
});

function hookDeps(extra: Partial<KimiHookDeps> = {}) {
  const taken: string[] = [];
  const out: string[] = [];
  const deps: KimiHookDeps = {
    rules: () => "BUS RULES",
    foreignStopHook: () => false,
    take: async (session, write) => {
      taken.push(session);
      await write(["mail text"]);
    },
    write: async (text) => void out.push(text),
    ...extra,
  };
  const run = (input: Record<string, unknown>) =>
    runKimiHook(JSON.stringify({ session_id: SESSION, ...input }), deps);
  return { deps, run, taken, out };
}

const HEADER =
  "Open Artifacts bus delivery (added by a hook, not typed into this chat):\n\n";
const main = "/h/sessions/w/session_x/agents/main/wire.jsonl";

describe("the kimi-code hook", () => {
  it("adds queued mail to a prompt as additional context", async () => {
    const { run, out } = hookDeps();
    await run({ hook_event_name: "UserPromptSubmit" });
    expect(out.map((o) => JSON.parse(o))).toEqual([
      { hookSpecificOutput: { additionalContext: `${HEADER}mail text` } },
    ]);
  });

  it.each([main, main.replaceAll("/", "\\")])(
    "continues the main agent's finished turn with queued mail (%s)",
    async (transcript_path) => {
      const { run, out } = hookDeps();
      await run({
        hook_event_name: "Stop",
        stop_hook_active: false,
        transcript_path,
      });
      expect(out.map((o) => JSON.parse(o))).toEqual([
        {
          hookSpecificOutput: {
            permissionDecision: "deny",
            permissionDecisionReason: `${HEADER}mail text`,
          },
        },
      ]);
    },
  );

  it.each([
    [
      "a turn already continued by a Stop hook",
      { stop_hook_active: true, transcript_path: main },
    ],
    ["a Stop with no stop_hook_active", { transcript_path: main }],
    [
      "a subagent's Stop",
      {
        stop_hook_active: false,
        transcript_path: main.replace("agents/main", "agents/agent-0"),
      },
    ],
    ["a Stop with no transcript", { stop_hook_active: false }],
  ])("takes no mail on %s", async (_name, input) => {
    const { run, taken, out } = hookDeps();
    await run({ hook_event_name: "Stop", ...input });
    expect(taken).toEqual([]);
    expect(out).toEqual([]);
  });

  it("takes no mail at Stop when the user has a Stop hook of their own", async () => {
    // Kimi keeps only the first block reason, so ours could be dropped.
    const { run, taken } = hookDeps({ foreignStopHook: () => true });
    await run({
      hook_event_name: "Stop",
      stop_hook_active: false,
      transcript_path: main,
    });
    expect(taken).toEqual([]);
  });

  it("sends the bus rules at session start and takes no mail", async () => {
    const { run, taken, out } = hookDeps();
    await run({ hook_event_name: "SessionStart" });
    expect(taken).toEqual([]);
    expect(JSON.parse(out[0] as string)).toEqual({
      hookSpecificOutput: { additionalContext: "BUS RULES" },
    });
    const off = hookDeps({ rules: () => null });
    await off.run({ hook_event_name: "SessionStart" });
    expect(off.out).toEqual([]);
  });

  it.each(["PreToolUse", "PostToolUse", "SessionEnd", "Notification"])(
    "does nothing on %s, whose output Kimi Code does not show the model",
    async (hook_event_name) => {
      const { run, taken, out } = hookDeps();
      await run({ hook_event_name });
      expect([taken, out]).toEqual([[], []]);
    },
  );

  it.each(["not json", "null", "[]", '{"hook_event_name":"UserPromptSubmit"}'])(
    "fails open on %s",
    async (input) => {
      const { deps, taken, out } = hookDeps();
      await runKimiHook(input, deps);
      expect([taken, out]).toEqual([[], []]);
    },
  );
});
