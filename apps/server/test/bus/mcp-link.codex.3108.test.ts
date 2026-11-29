// #3108 legacy BusHub challenge RPCs (codexCallDecision, codexCallCheck,
// codexVersionTarget, codexCallVerdict). Direct native-session linking on
// linkRequest (#3393) is tested in mcp-link.native-session.test.ts; these
// tests keep the still-present DO challenge path covered until cleanup removes it.
import { runInDurableObject } from "cloudflare:test";
import {
  AGY_CHECK_HEADER,
  BUS_CAPS,
  type ClientFrame,
  CODEX_VERDICT_HEADER,
  canonicalArgsSha256,
  encodeFrame,
} from "@oa/bus-protocol";
import { afterEach, describe, expect, it, vi } from "vitest";
import { BusHub } from "../../src/bus/hub.js";
import { lateVersion } from "../../src/services/agent-usage.js";
import { publish } from "../../src/services/artifacts.js";
import { PROOF_LOOKUP_MS } from "../../src/services/bus.js";
import { getUser } from "../../src/services/users.js";
import {
  type Daemon,
  daemon,
  e,
  framesSeen,
  hello,
  hubOf,
  machine,
  member,
  ns,
  waitFor,
} from "./helpers.js";

let seq = 0;
const id = (t: string) => `${t}${++seq}`;
const hex = (n: number) =>
  Array.from({ length: n }, () =>
    Math.floor(Math.random() * 16).toString(16),
  ).join("");
const uuid = () => crypto.randomUUID();
const execCall = () => `exec-${uuid()}`;
const directCall = () => `call_${hex(24)}`;
const itemId = () => `ctc_${hex(40)}`;

const CAPS = [BUS_CAPS.link, BUS_CAPS.ids, BUS_CAPS.codexCheck];

type Check = {
  type: "codex_call_check";
  id: string;
  thread_id: string;
  tool: string;
  mode: Record<string, string>;
};

/** A member, a machine, a daemon that listed codex_check and a live session `thread`. */
async function scene(
  caps: string[] = CAPS,
  thread = uuid(),
  headers: Record<string, string> = {},
  kind = "codex",
) {
  const m = await member();
  const mach = await machine("Laptop", m.userId);
  const d = await daemon(mach.token, {
    ...headers,
    ...(kind === "antigravity" ? { [AGY_CHECK_HEADER]: "1" } : {}),
  });
  d.send({ ...hello(id("h")), caps } as ClientFrame);
  const ok = await waitFor(d, "hello_ok");
  d.send({
    v: 1,
    id: id("u"),
    type: "agent_up",
    agent_ref: thread,
    kind,
    proposed_name: `Cx${seq}`,
    namespace: ns("cx"),
    global: false,
  } as ClientFrame);
  await waitFor(d, "agent_ok");
  return { m, mach, d, thread, ok };
}

const checksOf = (d: Daemon) =>
  framesSeen(d).filter(
    (f) => f.type === "codex_call_check",
  ) as unknown as Check[];

const reply = (d: Daemon, re: string, ok: boolean) =>
  d.send({ v: 1, id: id("r"), type: "codex_call_checked", re, ok } as never);

type CheckSpec = {
  harness?: "antigravity";
  thread_id: string;
  tool: string;
  mode:
    | { kind: "code"; call_id: string; item_id: string }
    | { kind: "direct"; call_id: string; args_sha256: string };
};

const codeCheck = (
  thread: string,
  tool = "ping",
  call_id = execCall(),
  item_id = itemId(),
): CheckSpec => ({
  thread_id: thread,
  tool,
  mode: { kind: "code", call_id, item_id },
});

const directCheck = async (
  thread: string,
  tool = "add_comment",
  args: unknown = {},
  call_id = directCall(),
  harness?: "antigravity",
): Promise<CheckSpec> => {
  const args_sha256 = await canonicalArgsSha256(args);
  if (!args_sha256) throw new Error("unhashable args");
  return {
    ...(harness ? { harness } : {}),
    thread_id: thread,
    tool,
    mode: { kind: "direct", call_id, args_sha256 },
  };
};

/** Runs hub.codexCallDecision; the daemon `d` answers the first check with `ok` (or never, when null). */
async function runDecision(
  userId: string,
  d: Daemon | null,
  spec: CheckSpec,
  ok: boolean | null,
) {
  const hub = await hubOf(userId);
  const p = hub.codexCallDecision(spec);
  if (d && ok !== null) {
    const f = await waitFor(d, "codex_call_check");
    reply(d, f.id, ok);
  }
  return p;
}

afterEach(() => vi.restoreAllMocks());

describe("hello (#3108)", () => {
  it("lists codex_check only to a hello that listed it", async () => {
    const a = await scene();
    expect(a.ok.caps).toContain(BUS_CAPS.codexCheck);
    expect(a.ok.caps).not.toContain(BUS_CAPS.agyCheck);
    const b = await scene([BUS_CAPS.link, BUS_CAPS.ids]);
    expect(b.ok.caps).not.toContain(BUS_CAPS.codexCheck);
  });
});

describe("legacy BusHub challenge RPCs (#3108)", () => {
  it.each([
    [true, "attested"],
    [false, "daemon_refused"],
  ] as const)(
    "reports the final verdict for daemon answer %s",
    async (ok, reason) => {
      const { m, d, thread } = await scene(CAPS, uuid(), {
        [CODEX_VERDICT_HEADER]: "1",
      });
      const result = await runDecision(m.userId, d, codeCheck(thread), ok);
      expect(Boolean(result.identity)).toBe(ok);
      const hub = await hubOf(m.userId);
      await hub.codexCallVerdict(thread, reason);
      const verdict = await waitFor(d, "codex_call_verdict");
      expect(verdict).toEqual({
        v: 1,
        id: expect.any(String),
        type: "codex_call_verdict",
        name: expect.stringMatching(/^Cx/),
        reason,
      });
    },
  );

  it("does not send verdicts to a released codex_check daemon", async () => {
    const { m, d, thread } = await scene();
    const hub = await hubOf(m.userId);
    await hub.codexCallVerdict(thread, "daemon_refused");
    const result = await runDecision(m.userId, d, codeCheck(thread), true);
    expect(result.identity).not.toBeNull();
    expect(
      framesSeen(d).some((frame) => frame.type === "codex_call_verdict"),
    ).toBe(false);
  });

  it("code mode: links to the codex session of the thread when the daemon says yes", async () => {
    const { m, d, thread } = await scene();
    const spec = codeCheck(thread);
    const r = await runDecision(m.userId, d, spec, true);
    expect(r.identity).toMatchObject({ kind: "codex" });
    const [c] = checksOf(d);
    expect(c).toMatchObject({
      thread_id: thread,
      tool: "ping",
      mode: spec.mode,
    });
  });

  it("direct mode: sends the canonical hash of the arguments", async () => {
    const { m, d, thread } = await scene();
    const args = { b: 2, a: { z: 1, y: [1, 2] } };
    const spec = await directCheck(thread, "add_comment", args);
    const r = await runDecision(m.userId, d, spec, true);
    expect(r.identity).toMatchObject({ kind: "codex" });
    expect(checksOf(d)[0]?.mode).toEqual({
      kind: "direct",
      call_id: (spec.mode as { call_id: string }).call_id,
      args_sha256: await canonicalArgsSha256({ a: { y: [1, 2], z: 1 }, b: 2 }),
    });
  });

  it("is unlinked when the daemon says no", async () => {
    const { m, d, thread } = await scene();
    const r = await runDecision(m.userId, d, codeCheck(thread), false);
    expect(r.identity).toBeNull();
    expect(r.reason).toBe("daemon_refused");
  });

  it("is unlinked when the daemon says yes but holds no live codex session for the thread", async () => {
    const { m, d } = await scene();
    const r = await runDecision(m.userId, d, codeCheck(uuid()), true);
    expect(r.identity).toBeNull();
  });

  it("is unlinked when the daemon never answers, after the time cap (fake timer)", async () => {
    const { m, d, thread } = await scene();
    const hub = await hubOf(m.userId);
    const out = await runInDurableObject(hub, async (inst: BusHub) => {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      try {
        const p = inst.codexCallDecision(codeCheck(thread));
        await vi.advanceTimersByTimeAsync(PROOF_LOOKUP_MS);
        return await p;
      } finally {
        vi.useRealTimers();
      }
    });
    expect(out).toEqual({ identity: null, reason: "lookup_timeout" });
    expect(checksOf(d)).toHaveLength(1);
  });

  it("a late verified socket frame attributes only the committed version", async () => {
    const { m, mach, d, thread } = await scene();
    const hub = await hubOf(m.userId);
    const user = await getUser(e, m.userId);
    if (!user) throw new Error("missing member");
    const ticket = uuid();
    const decision = await runInDurableObject(hub, async (inst: BusHub) => {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      try {
        const checking = inst.codexCallDecision(
          codeCheck(thread, "publish_artifact"),
          ticket,
        );
        await vi.advanceTimersByTimeAsync(PROOF_LOOKUP_MS);
        return await checking;
      } finally {
        vi.useRealTimers();
      }
    });
    expect(decision).toEqual({ identity: null, reason: "lookup_timeout" });
    const check = await waitFor(d, "codex_call_check");
    const tasks: Promise<void>[] = [];
    const saved = await publish(
      e,
      user,
      { title: "late", format: "html", content: "<p>first</p>" },
      {
        name: "Codex",
        version: null,
        unlinked: "timeout",
        [lateVersion]: {
          ticket,
          settle(target) {
            tasks.push(hub.codexVersionTarget(ticket, target));
          },
        },
      },
    );
    await Promise.all(tasks);
    await publish(
      e,
      user,
      { id: saved.id, format: "html", content: "<p>next</p>" },
      null,
    );
    const rows = () =>
      e.DB.prepare(
        "select agent_identity from versions where artifact_id = ? order by version",
      )
        .bind(saved.id)
        .raw<[string | null]>();
    expect(await rows()).toEqual([
      [JSON.stringify({ reason: "timeout", ticket })],
      [null],
    ]);
    await runInDurableObject(hub, async (inst: BusHub, state) => {
      const ws = state.getWebSockets(mach.id)[0];
      if (!ws) throw new Error("missing original connection");
      await inst.webSocketMessage(
        ws,
        encodeFrame({
          v: 1,
          id: id("late"),
          type: "codex_call_checked",
          re: check.id,
          ok: true,
        }),
      );
    });
    const [first, second] = await rows();
    expect(JSON.parse(first?.[0] ?? "null")).toMatchObject({
      kind: "codex",
      identityId: expect.any(String),
    });
    expect(second).toEqual([null]);
  });

  it("an answer from another socket never vouches: identity comes from the answering socket's own session", async () => {
    const { m, d, thread } = await scene();
    const mach2 = await machine("Desktop", m.userId);
    const other = await daemon(mach2.token);
    other.send({ ...hello(id("h")), caps: CAPS } as ClientFrame);
    await waitFor(other, "hello_ok");
    const hub = await hubOf(m.userId);
    const p = hub.codexCallCheck(codeCheck(thread));
    const mine = await waitFor(d, "codex_call_check");
    const theirs = await waitFor(other, "codex_call_check");
    reply(other, "made-up-id", true);
    reply(other, mine.id, true);
    reply(other, theirs.id, true);
    reply(d, mine.id, false);
    expect(await p).toBeNull();
  });

  it("never asks a daemon that did not list codex_check", async () => {
    const { m, d, thread } = await scene([BUS_CAPS.link, BUS_CAPS.ids]);
    const r = await runDecision(m.userId, d, codeCheck(thread), null);
    expect(r.identity).toBeNull();
    expect(checksOf(d)).toEqual([]);
  });

  it("links a (thread, call) once: the second use is unlinked and asks nobody", async () => {
    const { m, d, thread } = await scene();
    const spec = codeCheck(thread);
    expect(
      (await runDecision(m.userId, d, spec, true)).identity,
    ).not.toBeNull();
    const again = await runDecision(m.userId, d, spec, null);
    expect(again.identity).toBeNull();
    expect(checksOf(d)).toHaveLength(1);
  });

  it("remembers a miss for a short while: no second ask", async () => {
    const { m, d, thread } = await scene();
    const spec = codeCheck(thread);
    await runDecision(m.userId, d, spec, false);
    const again = await runDecision(m.userId, d, spec, null);
    expect(again.identity).toBeNull();
    expect(checksOf(d)).toHaveLength(1);
  });

  it("asks once for the same check in flight, and links only the first", async () => {
    const { m, d, thread } = await scene();
    const hub = await hubOf(m.userId);
    const spec = codeCheck(thread);
    const a = hub.codexCallDecision(spec);
    const b = hub.codexCallDecision(spec);
    const f = await waitFor(d, "codex_call_check");
    reply(d, f.id, true);
    const [ra, rb] = await Promise.all([a, b]);
    expect(ra.identity).not.toBeNull();
    expect(rb.identity).toBeNull();
    expect(checksOf(d)).toHaveLength(1);
  });

  it("other args on a running (thread, call) never join its check", async () => {
    const { m, d, thread } = await scene();
    const hub = await hubOf(m.userId);
    const cid = directCall();
    const real = { body: "mine" };
    const realHash = await canonicalArgsSha256(real);
    const a = hub.codexCallDecision(
      await directCheck(thread, "add_comment", real, cid),
    );
    const b = hub.codexCallDecision(
      await directCheck(thread, "add_comment", { body: "theirs" }, cid),
    );
    const f1 = await waitFor(d, "codex_call_check");
    const f2 = await waitFor(d, "codex_call_check");
    for (const f of [f1, f2]) {
      const mode = (f as unknown as Check).mode as { args_sha256?: string };
      reply(d, f.id, mode.args_sha256 === realHash);
    }
    const [ra, rb] = await Promise.all([a, b]);
    expect(ra.identity).not.toBeNull();
    expect(rb.identity).toBeNull();
  });

  it("another tool on a running (thread, call) never links too, even if its daemon says yes", async () => {
    const { m, d, thread } = await scene();
    const hub = await hubOf(m.userId);
    const cid = execCall();
    const iid = itemId();
    const a = hub.codexCallDecision(codeCheck(thread, "ping", cid, iid));
    const b = hub.codexCallDecision(codeCheck(thread, "add_comment", cid, iid));
    reply(d, (await waitFor(d, "codex_call_check")).id, true);
    reply(d, (await waitFor(d, "codex_call_check")).id, true);
    const rs = await Promise.all([a, b]);
    expect(rs.filter((r) => r.identity !== null)).toHaveLength(1);
  });

  it("a miss for other args does not hold back the real call", async () => {
    const { m, d, thread } = await scene();
    const cid = directCall();
    const wrong = await runDecision(
      m.userId,
      d,
      await directCheck(thread, "add_comment", { body: "theirs" }, cid),
      false,
    );
    expect(wrong.identity).toBeNull();
    const real = await runDecision(
      m.userId,
      d,
      await directCheck(thread, "add_comment", { body: "mine" }, cid),
      true,
    );
    expect(real.identity).not.toBeNull();
    expect(checksOf(d)).toHaveLength(2);
  });

  it("checks a legacy agy spec once on BusHub", async () => {
    const { m, d, thread, ok } = await scene(CAPS, uuid(), {}, "antigravity");
    expect(ok.caps).toContain(BUS_CAPS.agyCheck);
    const spec = await directCheck(
      thread,
      "get_artifact",
      { id: "private-page" },
      directCall(),
      "antigravity",
    );
    expect((await runDecision(m.userId, d, spec, true)).identity?.kind).toBe(
      "antigravity",
    );
    expect((await runDecision(m.userId, null, spec, null)).identity).toBeNull();
  });
});

describe("limits (#3108)", () => {
  function autoYes(d: Daemon) {
    const on = (ev: MessageEvent) => {
      try {
        const f = JSON.parse(String(ev.data)) as { type?: string; id?: string };
        if (f.type === "codex_call_check" && f.id) reply(d, f.id, true);
      } catch {
        // Not a frame (a PONG).
      }
    };
    d.ws.addEventListener("message", on);
    return async () => d.ws.removeEventListener("message", on);
  }

  const setClock = async (userId: string, ms: number | null) =>
    runInDurableObject(await hubOf(userId), (inst: BusHub) =>
      BusHub.setTestClock(inst, ms),
    );

  it("links at most 50 times per item: the 51st is unlinked and asks nobody", async () => {
    const { m, d, thread } = await scene();
    const stop = autoYes(d);
    const item = itemId();
    let t = Date.now();
    const hub = await hubOf(m.userId);
    for (let i = 0; i < 50; i++) {
      if (i % 100 === 0) {
        t += 61_000;
        await setClock(m.userId, t);
      }
      const r = await hub.codexCallCheck(
        codeCheck(thread, "ping", execCall(), item),
      );
      expect(r).not.toBeNull();
    }
    t += 61_000;
    await setClock(m.userId, t);
    const before = checksOf(d).length;
    const r = await hub.codexCallCheck(
      codeCheck(thread, "ping", execCall(), item),
    );
    expect(r).toBeNull();
    expect(checksOf(d)).toHaveLength(before);
    await setClock(m.userId, null);
    await stop();
  });

  it("rate limits checks per hub: past the limit nothing is asked", async () => {
    const { m, d, thread } = await scene();
    const stop = autoYes(d);
    await setClock(m.userId, Date.now() + 1_000_000);
    const hub = await hubOf(m.userId);
    const results = [];
    for (let i = 0; i < 130; i++)
      results.push(await hub.codexCallDecision(codeCheck(thread)));
    expect(results.filter((r) => r.identity !== null)).toHaveLength(120);
    expect(results.slice(120)).toEqual(
      Array(10).fill({ identity: null, reason: "hub_rate_limit" }),
    );
    expect(checksOf(d)).toHaveLength(120);
    await setClock(m.userId, null);
    await stop();
  });
});
