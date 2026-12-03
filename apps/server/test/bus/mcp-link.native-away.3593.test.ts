// #3593 Phase 0: native-ref lookup honours the away grace (PROOF_AWAY_GRACE_MS)
// behind a daemon confirm, a live row wins over a grace row, cyberstrike is a
// native kind, and a subagent's call resolves to its root conversation's agent.
import { runInDurableObject } from "cloudflare:test";
import { BUS_CAPS, type ClientFrame } from "@oa/bus-protocol";
import { afterEach, describe, expect, it, vi } from "vitest";
import { BusHub, PROOF_AWAY_GRACE_MS } from "../../src/bus/hub.js";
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
const CAPS = [BUS_CAPS.link, BUS_CAPS.ids, BUS_CAPS.codexCheck];

type Meta = Record<string, unknown>;

const rpcCall = (name: string, meta: Meta, args: unknown = {}) => ({
  jsonrpc: "2.0",
  id: ++seq,
  method: "tools/call",
  params: { name, arguments: args, _meta: meta },
});

const mcpReq = (
  body: unknown,
  headers: Record<string, string> = {},
  token = "x",
) =>
  new Request(MCP_URL, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      authorization: `Bearer ${token}`,
      ...headers,
    },
    body: JSON.stringify(body),
  });

const agyMeta = (conv: string, over: Meta = {}): Meta => ({
  "antigravity.google/conversation_id": conv,
  "antigravity.google/root_conversation_id": conv,
  progressToken: "1",
  ...over,
});

const codexTurn = (thread: string, extra: Meta = {}) => ({
  session_id: thread,
  thread_id: thread,
  turn_id: uuid(),
  thread_source: "user",
  ...extra,
});

const codexMeta = (thread: string, over: Meta = {}): Meta => ({
  threadId: thread,
  "x-codex-turn-metadata": codexTurn(thread),
  ...over,
});

const opencodeMeta = (ses: string, over: Meta = {}): Meta => ({
  "ai.opencode/sessionID": ses,
  ...over,
});

/** Starts a live member + machine + daemon + one registered agent of `kind`. */
async function scene(
  kind: "antigravity" | "codex" | "opencode",
  ref = kind === "opencode" ? `ses_${uuid().replaceAll("-", "")}` : uuid(),
  proposedName = `${kind}-${++seq}`,
) {
  const m = await member();
  const mach = await machine("Laptop", m.userId);
  const d = await daemon(mach.token);
  d.send({ ...hello(id("h")), caps: CAPS } as ClientFrame);
  await waitFor(d, "hello_ok");
  const space = ns(kind.slice(0, 2));
  d.send({
    v: 1,
    id: id("u"),
    type: "agent_up",
    agent_ref: ref,
    kind,
    proposed_name: proposedName,
    namespace: space,
    global: false,
  } as ClientFrame);
  const ok = await waitFor(d, "agent_ok");
  return { m, mach, d, ref, name: ok.bus_name, space };
}

const checksOf = (d: Daemon) =>
  framesSeen(d).filter((f) => f.type === "codex_call_check");

afterEach(() => vi.restoreAllMocks());

async function down(s: {
  d: Daemon;
  ref: string;
  name: string;
  m: { userId: string };
}) {
  const hub = await hubOf(s.m.userId);
  s.d.send({ v: 1, id: id("down"), type: "agent_down", agent_ref: s.ref });
  await eventually(async () => {
    const snap = await hub.snapshot();
    expect(snap.agents.filter((a) => a.name === s.name)).toEqual([]);
  });
  return hub;
}

const callId = () =>
  `call_${crypto.randomUUID().replaceAll("-", "").slice(0, 24)}`;

describe("native-ref away grace (#3593)", () => {
  it("reports an away row inside the grace as away, and closed past it (pinned clock)", async () => {
    const s = await scene("opencode");
    const hub = await hubOf(s.m.userId);
    const t0 = 1_800_000_000_000;
    await runInDurableObject(hub, (inst: BusHub) =>
      BusHub.setTestClock(inst, t0),
    );
    await down(s);
    const at = (ms: number) =>
      runInDurableObject(hub, (inst: BusHub) => {
        BusHub.setTestClock(inst, t0 + ms);
        return inst.agentByNativeRef("opencode", s.ref);
      });
    expect(await at(PROOF_AWAY_GRACE_MS - 1)).toEqual({
      identity: null,
      why: "away",
    });
    expect(await at(PROOF_AWAY_GRACE_MS + 1)).toEqual({
      identity: null,
      why: "closed",
    });
    await runInDurableObject(hub, (inst: BusHub) =>
      BusHub.setTestClock(inst, null),
    );
  });

  it("never resolves an away row from the ref alone: no daemon challenge exists for non-Codex kinds", async () => {
    const s = await scene("antigravity");
    await down(s);
    const r = await linkRequest(
      e,
      s.m.userId,
      mcpReq(rpcCall("publish_artifact", agyMeta(s.ref))),
    );
    expect(r.identity).toBeUndefined();
    expect(r.why).toBe("closed");
    expect(checksOf(s.d)).toEqual([]);
  });

  it("resolves a Codex away row inside the grace after the daemon confirms", async () => {
    const s = await scene("codex");
    await down(s);
    const pending = linkRequest(
      e,
      s.m.userId,
      mcpReq(
        rpcCall("add_comment", codexMeta(s.ref, { callId: callId() }), {
          body: "away-body",
        }),
      ),
    );
    const check = (await waitFor(s.d, "codex_call_check")) as {
      id: string;
      thread_id: string;
    };
    expect(check.thread_id).toBe(s.ref);
    s.d.send({
      v: 1,
      id: id("r"),
      type: "codex_call_checked",
      re: check.id,
      ok: true,
    } as never);
    const r = await pending;
    expect(r.identity).toMatchObject({
      kind: "codex",
      name: s.name,
      namespace: s.space,
    });
  });

  it("does not resolve an away row when the daemon refuses the confirm", async () => {
    const s = await scene("codex");
    await down(s);
    const pending = linkRequest(
      e,
      s.m.userId,
      mcpReq(
        rpcCall("add_comment", codexMeta(s.ref, { callId: callId() }), {
          body: "away-body",
        }),
      ),
    );
    const check = (await waitFor(s.d, "codex_call_check")) as { id: string };
    s.d.send({
      v: 1,
      id: id("r"),
      type: "codex_call_checked",
      re: check.id,
      ok: false,
    } as never);
    const r = await pending;
    expect(r.identity).toBeUndefined();
    expect(r.why).toBe("refused");
  });

  it("does not resolve an away row when the daemon never answers (no daemon connected)", async () => {
    const s = await scene("codex");
    await down(s);
    s.d.close();
    const r = await linkRequest(
      e,
      s.m.userId,
      mcpReq(
        rpcCall("add_comment", codexMeta(s.ref, { callId: callId() }), {
          body: "away-body",
        }),
      ),
    );
    expect(r.identity).toBeUndefined();
  });

  it("a live row wins over an away row: never ambiguous", async () => {
    const s = await scene("antigravity");
    const mach2 = await machine("Desktop", s.m.userId);
    const d2 = await daemon(mach2.token);
    d2.send({ ...hello(id("h")), caps: CAPS } as ClientFrame);
    await waitFor(d2, "hello_ok");
    d2.send({
      v: 1,
      id: id("u"),
      type: "agent_up",
      agent_ref: s.ref,
      kind: "antigravity",
      proposed_name: "dup-away",
      namespace: s.space,
      global: false,
    } as ClientFrame);
    await waitFor(d2, "agent_ok");
    d2.send({ v: 1, id: id("down"), type: "agent_down", agent_ref: s.ref });
    const hub = await hubOf(s.m.userId);
    await eventually(async () => {
      const snap = await hub.snapshot();
      expect(snap.agents.filter((a) => a.name === "dup-away")).toEqual([]);
    });
    const r = await linkRequest(
      e,
      s.m.userId,
      mcpReq(rpcCall("publish_artifact", agyMeta(s.ref))),
    );
    expect(r.identity?.name).toBe(s.name);
  });

  it("never resolves an away row on a revoked machine", async () => {
    const s = await scene("opencode");
    await down(s);
    const hub = await hubOf(s.m.userId);
    await hub.revokeMachine(s.mach.id);
    expect(await hub.agentByNativeRef("opencode", s.ref)).toEqual({
      identity: null,
      why: "revoked",
    });
  });
});

describe("cyberstrike and subagent native refs (#3593)", () => {
  it("resolves a live cyberstrike session by its native ref", async () => {
    const m = await member();
    const mach = await machine("Laptop", m.userId);
    const d = await daemon(mach.token);
    d.send({ ...hello(id("h")), caps: CAPS } as ClientFrame);
    await waitFor(d, "hello_ok");
    const ref = `ses_${uuid().replaceAll("-", "")}`;
    d.send({
      v: 1,
      id: id("u"),
      type: "agent_up",
      agent_ref: ref,
      kind: "cyberstrike",
      proposed_name: "cs-one",
      namespace: ns("cs"),
      global: false,
    } as ClientFrame);
    const ok = await waitFor(d, "agent_ok");
    const hub = await hubOf(m.userId);
    const r = await hub.agentByNativeRef("cyberstrike", ref);
    expect(r.identity).toMatchObject({
      kind: "cyberstrike",
      name: ok.bus_name,
    });
  });

  it("resolves an Antigravity subagent call to its root conversation's agent", async () => {
    const s = await scene("antigravity");
    const child = uuid();
    const r = await linkRequest(
      e,
      s.m.userId,
      mcpReq(
        rpcCall(
          "publish_artifact",
          agyMeta(child, { "antigravity.google/root_conversation_id": s.ref }),
        ),
      ),
    );
    expect(r.identity?.name).toBe(s.name);
    expect(checksOf(s.d)).toEqual([]);
  });

  it("resolves a spawned Codex thread to its root session's agent, and still refuses one with no distinct root", async () => {
    const s = await scene("codex");
    const child = uuid();
    const spawned = (root: unknown) =>
      codexMeta(child, {
        "x-codex-turn-metadata": codexTurn(child, {
          thread_source: "subagent",
          session_id: root,
        }),
      });
    const ok = await linkRequest(
      e,
      s.m.userId,
      mcpReq(rpcCall("publish_artifact", spawned(s.ref))),
    );
    expect(ok.identity?.name).toBe(s.name);
    for (const root of [child, 42, undefined]) {
      const bad = await linkRequest(
        e,
        s.m.userId,
        mcpReq(rpcCall("publish_artifact", spawned(root))),
      );
      expect(bad.identity).toBeUndefined();
      expect(bad.why).toBe("no_proof");
    }
  });

  it("keeps failing closed when more than one harness's keys appear", async () => {
    const s = await scene("antigravity");
    const r = await linkRequest(
      e,
      s.m.userId,
      mcpReq(
        rpcCall("publish_artifact", {
          ...agyMeta(s.ref),
          ...opencodeMeta("ses_abc"),
        }),
      ),
    );
    expect(r.identity).toBeUndefined();
    expect(r.why).toBe("no_proof");
  });
});
