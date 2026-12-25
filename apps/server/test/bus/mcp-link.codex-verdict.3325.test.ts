// #3325: every identifiable Codex /mcp tools/call ends in one verdict, in the
// owning machine's bus log, or in one server line when no machine can be told.
// Neither carries a `_meta` value, argument or page content.
import {
  BUS_CAPS,
  type ClientFrame,
  CODEX_VERDICT_HEADER,
  type CodexLinkReason,
} from "@oa/bus-protocol";
import { afterEach, describe, expect, it, vi } from "vitest";
import { BusHub } from "../../src/bus/hub.js";
import { linkRequest } from "../../src/services/bus.js";
import { MCP_URL } from "../mcp-helpers.js";
import {
  type Daemon,
  daemon,
  e,
  eventually,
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
const uuid = () => crypto.randomUUID();
const SECRET = "page-body-secret";
const TOKEN = "oauth-credential-secret";

const turn = (thread: string, extra: object = {}) => ({
  thread_id: thread,
  thread_source: "user",
  ...extra,
});
const meta = (thread: string) => ({
  threadId: thread,
  "x-codex-turn-metadata": turn(thread),
  callId: `call_${uuid().replaceAll("-", "")}`,
});

async function scene() {
  const m = await member();
  const mach = await machine("Laptop", m.userId);
  const d = await daemon(mach.token, { [CODEX_VERDICT_HEADER]: "1" });
  d.send({
    ...hello(id("h")),
    caps: [BUS_CAPS.link, BUS_CAPS.ids, BUS_CAPS.codexCheck],
  } as ClientFrame);
  await waitFor(d, "hello_ok");
  const thread = uuid();
  d.send({
    v: 1,
    id: id("u"),
    type: "agent_up",
    agent_ref: thread,
    kind: "codex",
    proposed_name: `Cx${++seq}`,
    namespace: ns("cx"),
    global: false,
  } as ClientFrame);
  await waitFor(d, "agent_ok");
  return { m, d, thread };
}

/** One tools/call through the link step, its report awaited. */
async function call(userId: string, _meta: object) {
  const tasks: Promise<unknown>[] = [];
  const res = await linkRequest(
    e,
    userId,
    new Request(MCP_URL, {
      method: "POST",
      headers: { authorization: `Bearer ${TOKEN}` },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: ++seq,
        method: "tools/call",
        params: {
          name: "add_comment",
          arguments: { body: SECRET },
          _meta,
        },
      }),
    }),
    { waitUntil: (p) => void tasks.push(p) },
  );
  await Promise.all(tasks);
  return res;
}

function logs() {
  const spies = (["log", "warn", "error"] as const).map((k) =>
    vi.spyOn(console, k),
  );
  return () => spies.flatMap((s) => s.mock.calls.map(([line]) => String(line)));
}
const verdictLines = (lines: string[]) =>
  lines
    .filter((l) => l.includes('"bus_codex_link_verdict"'))
    .map((l) => JSON.parse(l) as object);

const verdictsOf = (d: Daemon) =>
  framesSeen(d).filter((f) => f.type === "codex_call_verdict");

function expectNoLeak(text: string, ...more: string[]) {
  for (const s of [SECRET, TOKEN, ...more]) expect(text).not.toContain(s);
}

afterEach(() => vi.restoreAllMocks());

describe("per-call Codex link verdicts (#3325)", () => {
  it("linked: the native lookup reports to the owning machine", async () => {
    const s = await scene();
    const all = logs();
    const _meta = meta(s.thread);
    expect((await call(s.m.userId, _meta)).identity).toBeDefined();
    const frame = await waitFor(s.d, "codex_call_verdict");
    expect(frame).toMatchObject({ reason: "attested" });
    expect(verdictLines(all())).toEqual([]);
    expectNoLeak(
      all().join("\n") + JSON.stringify(frame),
      s.thread,
      _meta.callId,
    );
  });

  it.each([
    "daemon_refused",
    "lookup_timeout",
    "hub_rate_limit",
    "no_daemon",
    "attested",
  ] as CodexLinkReason[])(
    "the challenge outcome %s reaches the owning machine, once",
    async (reason) => {
      const s = await scene();
      vi.spyOn(BusHub.prototype, "agentByNativeRef").mockResolvedValue({
        identity: null,
        why: "unbound",
      });
      vi.spyOn(BusHub.prototype, "codexCallDecision").mockResolvedValue({
        identity: null,
        reason,
      });
      const all = logs();
      const _meta = meta(s.thread);
      await call(s.m.userId, _meta);
      const frame = await waitFor(s.d, "codex_call_verdict");
      expect(frame).toEqual({
        v: 1,
        id: expect.any(String),
        type: "codex_call_verdict",
        name: expect.stringMatching(/^Cx/),
        reason,
      });
      expect(verdictsOf(s.d)).toHaveLength(1);
      expectNoLeak(all().join("\n"), s.thread, _meta.callId);
    },
  );

  it.each([
    ["no turn metadata", (t: string) => ({ threadId: t })],
    [
      "turn metadata that is not JSON",
      (t: string) => ({ threadId: t, "x-codex-turn-metadata": SECRET }),
    ],
    [
      "a contradicting thread id",
      (t: string) => ({
        threadId: t,
        "x-codex-turn-metadata": turn(uuid()),
      }),
    ],
    [
      "a spawned thread",
      (t: string) => ({
        threadId: t,
        "x-codex-turn-metadata": turn(t, {
          thread_source: "memory_consolidation",
        }),
      }),
    ],
  ])("metadata_invalid: %s", async (_name, make) => {
    const s = await scene();
    const all = logs();
    await call(s.m.userId, make(s.thread));
    const frame = await waitFor(s.d, "codex_call_verdict");
    expect(frame).toMatchObject({ reason: "invalid_check" });
    expectNoLeak(all().join("\n") + JSON.stringify(frame), s.thread);
  });

  it("metadata_invalid with no usable thread id is a server line", async () => {
    const s = await scene();
    const all = logs();
    await call(s.m.userId, { threadId: `../${SECRET}` });
    expect(verdictLines(all())).toEqual([
      {
        evt: "bus_codex_link_verdict",
        verdict: "metadata_invalid",
        reason: "invalid_check",
      },
    ]);
    expectNoLeak(all().join("\n"));
  });

  it("no_daemon: a member whose machine never connected gets a server line and no hub call", async () => {
    const m = await member();
    const report = vi.spyOn(BusHub.prototype, "codexCallVerdict");
    const all = logs();
    const thread = uuid();
    await call(m.userId, meta(thread));
    expect(verdictLines(all())).toEqual([
      {
        evt: "bus_codex_link_verdict",
        verdict: "no_daemon",
        reason: "no_daemon",
      },
    ]);
    expect(report).not.toHaveBeenCalled();
    expectNoLeak(all().join("\n"), thread);
  });

  it("an owner that cannot be told gets a server line", async () => {
    const s = await scene();
    s.d.close();
    const hub = await hubOf(s.m.userId);
    await eventually(async () =>
      expect(await hub.codexCallVerdict(s.thread, "no_daemon")).toBe(false),
    );
    const all = logs();
    await call(s.m.userId, meta(s.thread));
    expect(verdictLines(all())).toHaveLength(1);
    expectNoLeak(all().join("\n"), s.thread);
  });

  it("says nothing about a call that carries no Codex metadata", async () => {
    const s = await scene();
    const all = logs();
    await call(s.m.userId, { progressToken: "1" });
    expect(verdictLines(all())).toEqual([]);
    expect(verdictsOf(s.d)).toEqual([]);
  });
});
