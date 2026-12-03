// #3393: direct session linking by harness-set `_meta` ID for Antigravity,
// Codex and OpenCode. One lookup in the signed-in member's BusHub (no per-call
// hook, no daemon call-check round-trip), failing closed unless exactly one
// live eligible session matches. A match grants the full link (bylines, edit
// own comment, withdraw own ask, answer.yes, askedBy).
import { runInDurableObject } from "cloudflare:test";
import {
  BUS_CAPS,
  type ClientFrame,
  LINK_PROOF_ARG,
  LINK_PROOF_HEADER,
} from "@oa/bus-protocol";
import { R } from "@oa/shared";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createApp } from "../../src/app.js";
import { createPat } from "../../src/auth/pat.js";
import { BusHub } from "../../src/bus/hub.js";
import { linkRequest, NATIVE_ARRIVE_WAIT_MS } from "../../src/services/bus.js";
import { sha256Hex } from "../../src/util/crypto.js";
import { api } from "../helpers.js";
import { APP, callWorker, E, MCP_URL, oauthToken } from "../mcp-helpers.js";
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

const app = createApp();
let seq = 0;
const id = (t: string) => `${t}${++seq}`;
const uuid = () => crypto.randomUUID();
const proofOf = () =>
  `${"p".repeat(11)}${crypto.randomUUID().replaceAll("-", "")}`;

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

/** Parses one JSON-RPC response from Streamable HTTP (JSON or SSE). */
async function parseMcpResult(res: Response): Promise<{
  isError?: boolean;
  content?: { type: string; text?: string }[];
  structuredContent?: Record<string, unknown>;
}> {
  const text = await res.text();
  const ct = res.headers.get("content-type") ?? "";
  let payload: string;
  if (ct.includes("text/event-stream")) {
    const dataLine = text
      .split("\n")
      .find((l) => l.startsWith("data: ") && l.includes('"result"'));
    if (!dataLine) throw new Error(`no SSE result in: ${text.slice(0, 400)}`);
    payload = dataLine.slice("data: ".length);
  } else {
    payload = text;
  }
  const msg = JSON.parse(payload) as {
    result?: {
      isError?: boolean;
      content?: { type: string; text?: string }[];
      structuredContent?: Record<string, unknown>;
    };
    error?: { message?: string };
  };
  if (msg.error) throw new Error(`MCP JSON-RPC error: ${msg.error.message}`);
  return msg.result ?? {};
}

async function callMcp(
  token: string,
  name: string,
  args: Record<string, unknown>,
  meta: Meta,
  headers: Record<string, string> = {},
) {
  const res = await callWorker(
    mcpReq(rpcCall(name, meta, args), headers, token),
  );
  expect(res.status).toBe(200);
  return parseMcpResult(res);
}

const checksOf = (d: Daemon) =>
  framesSeen(d).filter((f) => f.type === "codex_call_check");

afterEach(() => vi.restoreAllMocks());

describe("direct native-ID session linking (#3393)", () => {
  it("links Antigravity with no per-call hook and no call ID, reusing the minted identityId", async () => {
    const s = await scene("antigravity");
    const r1 = await linkRequest(
      e,
      s.m.userId,
      mcpReq(rpcCall("publish_artifact", agyMeta(s.ref), { title: "A" })),
    );
    expect(r1.identity).toMatchObject({
      kind: "antigravity",
      name: s.name,
      namespace: s.space,
      identityId: expect.any(String),
    });
    expect(checksOf(s.d)).toEqual([]);

    // Works when root_conversation_id is omitted and reuses the same identityId.
    const r2 = await linkRequest(
      e,
      s.m.userId,
      mcpReq(
        rpcCall("add_comment", {
          "antigravity.google/conversation_id": s.ref,
        }),
      ),
    );
    expect(r2.identity).toEqual(r1.identity);
    expect(checksOf(s.d)).toEqual([]);
  });

  it("fails closed for Antigravity subagents where root_conversation_id is invalid (a well-formed root resolves to its agent, #3593)", async () => {
    const s = await scene("antigravity");
    for (const badRoot of [42, null, ""]) {
      const r = await linkRequest(
        e,
        s.m.userId,
        mcpReq(
          rpcCall(
            "add_comment",
            agyMeta(s.ref, {
              "antigravity.google/root_conversation_id": badRoot,
            }),
          ),
        ),
      );
      expect(r.identity).toBeUndefined();
      expect(r.why).toBe("no_proof");
    }
    expect(checksOf(s.d)).toEqual([]);
  });

  it("links Codex by _meta.threadId with no callId and no daemon round-trip (object or JSON turn metadata)", async () => {
    const s = await scene("codex");
    const r1 = await linkRequest(
      e,
      s.m.userId,
      mcpReq(rpcCall("publish_artifact", codexMeta(s.ref))),
    );
    expect(r1.identity).toMatchObject({
      kind: "codex",
      name: s.name,
      namespace: s.space,
      identityId: expect.any(String),
    });
    expect(checksOf(s.d)).toEqual([]);

    const r2 = await linkRequest(
      e,
      s.m.userId,
      mcpReq(
        rpcCall(
          "add_comment",
          codexMeta(s.ref, {
            "x-codex-turn-metadata": JSON.stringify(codexTurn(s.ref)),
          }),
        ),
      ),
    );
    expect(r2.identity).toEqual(r1.identity);
    expect(checksOf(s.d)).toEqual([]);
  });

  it("fails closed for Codex spawned threads and missing or contradicting turn metadata", async () => {
    const s = await scene("codex");
    const bad: Meta[] = [
      { threadId: s.ref },
      codexMeta(s.ref, { "x-codex-turn-metadata": codexTurn(uuid()) }),
      codexMeta(s.ref, { "x-codex-turn-metadata": "{" }),
      codexMeta(s.ref, {
        "x-codex-turn-metadata": codexTurn(s.ref, {
          thread_source: "subagent",
        }),
      }),
      codexMeta(s.ref, {
        "x-codex-turn-metadata": codexTurn(s.ref, {
          thread_source: "guardian_review",
        }),
      }),
      codexMeta(s.ref, {
        "x-codex-turn-metadata": codexTurn(s.ref, {
          thread_source: "memory_consolidation",
        }),
      }),
    ];
    for (const meta of bad) {
      const r = await linkRequest(
        e,
        s.m.userId,
        mcpReq(rpcCall("add_comment", meta)),
      );
      expect(r.identity).toBeUndefined();
      expect(r.why).toBe("no_proof");
    }
    expect(checksOf(s.d)).toEqual([]);
  });

  it("links OpenCode root sessions by _meta['ai.opencode/sessionID'] and fails closed on unknown child IDs", async () => {
    const s = await scene("opencode");
    const ok = await linkRequest(
      e,
      s.m.userId,
      mcpReq(rpcCall("publish_artifact", opencodeMeta(s.ref))),
    );
    expect(ok.identity).toMatchObject({
      kind: "opencode",
      name: s.name,
      namespace: s.space,
      identityId: expect.any(String),
    });
    expect(checksOf(s.d)).toEqual([]);

    const child = await linkRequest(
      e,
      s.m.userId,
      mcpReq(
        rpcCall("add_comment", opencodeMeta(`ses_child_${uuid().slice(0, 8)}`)),
      ),
    );
    expect(child.identity).toBeUndefined();
    expect(child.why).toBe("unbound");
  });

  it("fails closed unless exactly one live eligible session matches (ambiguous, wrong kind, closed, revoked, cross-member)", async () => {
    const s = await scene("antigravity");

    // Wrong kind: agy ref sent in Codex metadata never matches.
    const wrongKind = await linkRequest(
      e,
      s.m.userId,
      mcpReq(rpcCall("publish_artifact", codexMeta(s.ref))),
    );
    expect(wrongKind.identity).toBeUndefined();
    expect(wrongKind.why).toBe("unbound");

    // Ambiguous: a second live machine of the same member registers the same (kind, native_ref).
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
      proposed_name: "dup-agy",
      namespace: s.space,
      global: false,
    } as ClientFrame);
    await waitFor(d2, "agent_ok");
    const amb = await linkRequest(
      e,
      s.m.userId,
      mcpReq(rpcCall("publish_artifact", agyMeta(s.ref))),
    );
    expect(amb.identity).toBeUndefined();
    expect(amb.why).toBe("other");

    // Close the duplicate on machine 2 -> back to exactly one live match.
    const hub1 = await hubOf(s.m.userId);
    d2.send({ v: 1, id: id("down"), type: "agent_down", agent_ref: s.ref });
    await eventually(async () => {
      const snap = await hub1.snapshot();
      expect(snap.agents.filter((a) => a.name === "dup-agy")).toEqual([]);
    });
    const oneAgain = await linkRequest(
      e,
      s.m.userId,
      mcpReq(rpcCall("publish_artifact", agyMeta(s.ref))),
    );
    expect(oneAgain.identity?.name).toBe(s.name);

    // Cross-member isolation: another member sending s.ref never links.
    const other = await scene("antigravity");
    const foreign = await linkRequest(
      e,
      other.m.userId,
      mcpReq(rpcCall("publish_artifact", agyMeta(s.ref))),
    );
    expect(foreign.identity).toBeUndefined();
    expect(foreign.why).toBe("unbound");

    // Closed session fails closed immediately (no away grace for explicit close).
    s.d.send({ v: 1, id: id("down"), type: "agent_down", agent_ref: s.ref });
    await eventually(async () => {
      const snap = await hub1.snapshot();
      expect(snap.agents.filter((a) => a.name === s.name)).toEqual([]);
    });
    const closed = await linkRequest(
      e,
      s.m.userId,
      mcpReq(rpcCall("publish_artifact", agyMeta(s.ref))),
    );
    expect(closed.identity).toBeUndefined();
    expect(closed.why).toBe("closed");

    // Revoked machine fails closed.
    const rev = await scene("codex");
    const hub = await hubOf(rev.m.userId);
    await hub.revokeMachine(rev.mach.id);
    const revoked = await linkRequest(
      e,
      rev.m.userId,
      mcpReq(rpcCall("publish_artifact", codexMeta(rev.ref))),
    );
    expect(revoked.identity).toBeUndefined();
    expect(revoked.why).toBe("revoked");
  });

  it("prefers proof over native _meta when both arrive, and never falls back on a bad proof", async () => {
    const s = await scene("antigravity", uuid(), "AgyMain");
    const claudeRef = `claude-${uuid()}`;
    s.d.send({
      v: 1,
      id: id("u"),
      type: "agent_up",
      agent_ref: claudeRef,
      kind: "claude-code",
      proposed_name: "ClaudeProof",
      namespace: s.space,
      global: false,
    } as ClientFrame);
    const cOk = await waitFor(s.d, "agent_ok");
    const proof = proofOf();
    s.d.send({
      v: 1,
      id: id("b"),
      type: "link_bind",
      agent_ref: claudeRef,
      hash: await sha256Hex(proof),
    } as never);
    await waitFor(s.d, "link_bound");

    // Valid proof wins over native agy _meta.
    const both = await linkRequest(
      e,
      s.m.userId,
      mcpReq(rpcCall("publish_artifact", agyMeta(s.ref)), {
        [LINK_PROOF_HEADER]: proof,
      }),
    );
    expect(both.identity?.name).toBe(cOk.bus_name);
    expect(both.identity?.kind).toBe("claude-code");

    // Bad/unbound proof never falls back to native _meta.
    const badHeader = await linkRequest(
      e,
      s.m.userId,
      mcpReq(rpcCall("publish_artifact", agyMeta(s.ref)), {
        [LINK_PROOF_HEADER]: proofOf(),
      }),
    );
    expect(badHeader.identity).toBeUndefined();
    expect(badHeader.why).toBe("unbound");

    const badArg = await linkRequest(
      e,
      s.m.userId,
      mcpReq(
        rpcCall("publish_artifact", agyMeta(s.ref), {
          [LINK_PROOF_ARG]: proofOf(),
        }),
      ),
    );
    expect(badArg.identity).toBeUndefined();
    expect(badArg.why).toBe("unbound");
  });

  it("fails closed on conflicting harness metadata, JSON-RPC batches, and bus off; never logs metadata values", async () => {
    const s = await scene("antigravity");
    const spies = [
      vi.spyOn(console, "log"),
      vi.spyOn(console, "info"),
      vi.spyOn(console, "warn"),
      vi.spyOn(console, "error"),
    ];

    // Conflicting metadata from two harnesses in one call.
    const conflict = await linkRequest(
      e,
      s.m.userId,
      mcpReq(
        rpcCall("publish_artifact", {
          ...agyMeta(s.ref),
          ...codexMeta(s.ref),
        }),
      ),
    );
    expect(conflict.identity).toBeUndefined();
    expect(conflict.why).toBe("no_proof");

    // Batch request.
    const one = rpcCall("publish_artifact", agyMeta(s.ref));
    const batch = await linkRequest(e, s.m.userId, mcpReq([one, one]));
    expect(batch.identity).toBeUndefined();

    // Bus off.
    const off = await linkRequest(
      E({ BUS_HUB: undefined }),
      s.m.userId,
      mcpReq(rpcCall("publish_artifact", agyMeta(s.ref))),
    );
    expect(off.identity).toBeUndefined();

    // Lookup miss also never logs the session ID or tool arguments.
    const secretRef = uuid();
    await linkRequest(
      e,
      s.m.userId,
      mcpReq(
        rpcCall("publish_artifact", agyMeta(secretRef), {
          content: "super-secret-body",
        }),
      ),
    );
    const logged = JSON.stringify(spies.flatMap((sp) => sp.mock.calls));
    expect(logged).not.toContain(s.ref);
    expect(logged).not.toContain(secretRef);
    expect(logged).not.toContain("super-secret-body");
  });

  it("logs via=native on direct lookup and falls back to the challenge path (via=challenge) on unbound or unusable metadata", async () => {
    const s = await scene("antigravity");
    const logSpy = vi.spyOn(console, "log");

    // 1. Direct native hit logs bus_link_lookup_ok with via: "native" and never challenges the daemon.
    const ok = await linkRequest(
      e,
      s.m.userId,
      mcpReq(rpcCall("publish_artifact", agyMeta(s.ref))),
    );
    expect(ok.identity?.name).toBe(s.name);
    expect(checksOf(s.d)).toEqual([]);
    const nativeLines = logSpy.mock.calls
      .map(([line]) => String(line))
      .filter((line) => line.includes("bus_link_lookup_ok"));
    expect(nativeLines.some((l) => l.includes('"via":"native"'))).toBe(true);
    expect(nativeLines.some((l) => l.includes('"harness":"antigravity"'))).toBe(
      true,
    );
    expect(nativeLines.join("\n")).not.toContain(s.ref);

    // 2. Native lookup returns unbound -> falls back to per-call challenge; when the daemon
    // registers the session and confirms the challenge, links and logs via: "challenge".
    logSpy.mockClear();
    const lateThread = uuid();
    const callId = `call_${crypto.randomUUID().replaceAll("-", "").slice(0, 24)}`;
    const args = { body: "fallback-secret-body" };
    const pending = linkRequest(
      e,
      s.m.userId,
      mcpReq(rpcCall("add_comment", codexMeta(lateThread, { callId }), args)),
    );
    const check = (await waitFor(s.d, "codex_call_check")) as {
      id: string;
      thread_id: string;
    };
    expect(check.thread_id).toBe(lateThread);
    // Register the Codex session on the answering daemon, then confirm the challenge.
    s.d.send({
      v: 1,
      id: id("u"),
      type: "agent_up",
      agent_ref: lateThread,
      kind: "codex",
      proposed_name: "LateCodex",
      namespace: s.space,
      global: false,
    } as ClientFrame);
    const lateOk = await waitFor(s.d, "agent_ok");
    s.d.send({
      v: 1,
      id: id("r"),
      type: "codex_call_checked",
      re: check.id,
      ok: true,
    } as never);
    const fallbackRes = await pending;
    expect(fallbackRes.identity).toMatchObject({
      kind: "codex",
      name: lateOk.bus_name,
      namespace: s.space,
    });
    const challengeLines = logSpy.mock.calls
      .map(([line]) => String(line))
      .filter((line) => line.includes("bus_link_lookup_ok"));
    expect(challengeLines.some((l) => l.includes('"via":"challenge"'))).toBe(
      true,
    );
    expect(challengeLines.some((l) => l.includes('"harness":"codex"'))).toBe(
      true,
    );
    const allChallengeLogs = logSpy.mock.calls
      .map(([line]) => String(line))
      .join("\n");
    expect(allChallengeLogs).not.toContain(lateThread);
    expect(allChallengeLogs).not.toContain(callId);
    expect(allChallengeLogs).not.toContain("fallback-secret-body");

    // 3. Antigravity call missing conversation_id fails closed cleanly with no legacy
    // agy witness check and no metadata leakage (#3393).
    logSpy.mockClear();
    const badKey = "private field";
    const badCallId = `call_${crypto.randomUUID().replaceAll("-", "").slice(0, 24)}`;
    const noMeta = await linkRequest(
      e,
      s.m.userId,
      mcpReq(
        rpcCall("get_artifact", {
          "antigravity.google/progress": "p",
          [badKey]: badCallId,
        }),
      ),
    );
    expect(noMeta.identity).toBeUndefined();
    expect(noMeta.why).toBe("no_proof");
    const diag = logSpy.mock.calls.map(([line]) => String(line)).join("\n");
    expect(diag).not.toContain("bus_agy_call_check");
    expect(diag).not.toContain(badKey);
    expect(diag).not.toContain(badCallId);

    // Older daemons that still advertise x-oa-bus-agy-check / agy_check keep connecting
    // and linking Antigravity directly via native session IDs.
    const oldM = await member();
    const oldMach = await machine("OldLaptop", oldM.userId);
    const oldD = await daemon(oldMach.token, { "x-oa-bus-agy-check": "1" });
    oldD.send({
      ...hello(id("h")),
      caps: [...CAPS, "agy_check"],
    } as ClientFrame);
    const oldHelloOk = await waitFor(oldD, "hello_ok");
    expect(oldHelloOk.caps).not.toContain("agy_check");
    const oldRef = uuid();
    oldD.send({
      v: 1,
      id: id("u"),
      type: "agent_up",
      agent_ref: oldRef,
      kind: "antigravity",
      proposed_name: "LegacyDaemonAgy",
      namespace: ns("old"),
      global: false,
    } as ClientFrame);
    const oldAgentOk = await waitFor(oldD, "agent_ok");
    const oldLinked = await linkRequest(
      e,
      oldM.userId,
      mcpReq(rpcCall("publish_artifact", agyMeta(oldRef))),
    );
    expect(oldLinked.identity?.name).toBe(oldAgentOk.bus_name);
    expect(checksOf(oldD)).toEqual([]);

    // 4. Closed / revoked / refused (mixed harness keys, spawned source) NEVER fall back to challenge.
    const hub = await hubOf(s.m.userId);
    s.d.send({
      v: 1,
      id: id("down"),
      type: "agent_down",
      agent_ref: lateThread,
    });
    await eventually(async () => {
      const snap = await hub.snapshot();
      expect(snap.agents.filter((a) => a.name === lateOk.bus_name)).toEqual([]);
    });
    // #3593: a Codex row closed less than the away grace ago takes the daemon
    // challenge; here the daemon refuses it, so the call stays unlinked.
    const closedPending = linkRequest(
      e,
      s.m.userId,
      mcpReq(
        rpcCall(
          "add_comment",
          codexMeta(lateThread, {
            callId: `call_${crypto.randomUUID().replaceAll("-", "").slice(0, 24)}`,
          }),
          { body: "closed-body" },
        ),
      ),
    );
    const closedCheck = (await waitFor(s.d, "codex_call_check")) as {
      id: string;
    };
    s.d.send({
      v: 1,
      id: id("r"),
      type: "codex_call_checked",
      re: closedCheck.id,
      ok: false,
    } as never);
    const closedCall = await closedPending;
    expect(closedCall.identity).toBeUndefined();
    expect(closedCall.why).toBe("refused");
    // Refused and mixed metadata never challenge: the count stays here.
    const beforeChecks = checksOf(s.d).length;

    const spawnedCall = await linkRequest(
      e,
      s.m.userId,
      mcpReq(
        rpcCall(
          "add_comment",
          codexMeta(lateThread, {
            callId: `call_${crypto.randomUUID().replaceAll("-", "").slice(0, 24)}`,
            "x-codex-turn-metadata": codexTurn(lateThread, {
              thread_source: "subagent",
            }),
          }),
        ),
      ),
    );
    expect(spawnedCall.identity).toBeUndefined();
    expect(spawnedCall.why).toBe("no_proof");

    const mixedCall = await linkRequest(
      e,
      s.m.userId,
      mcpReq(
        rpcCall("add_comment", {
          ...agyMeta(s.ref),
          ...codexMeta(lateThread, {
            callId: `call_${crypto.randomUUID().replaceAll("-", "").slice(0, 24)}`,
          }),
        }),
      ),
    );
    expect(mixedCall.identity).toBeUndefined();
    expect(mixedCall.why).toBe("no_proof");
    expect(checksOf(s.d)).toHaveLength(beforeChecks);
  });
});

describe("end-to-end /mcp full link via native session IDs (#3393)", () => {
  it("links two concurrent agy sessions and one Codex session (incl. >256 KB publish), with full edit, ask/yes, withdraw, and askedBy", async () => {
    const m = await member();
    const mach = await machine("Laptop", m.userId);
    const d = await daemon(mach.token);
    d.send({
      ...hello(id("h")),
      caps: [BUS_CAPS.link, BUS_CAPS.ids, BUS_CAPS.follow, BUS_CAPS.noticeMeta],
    } as ClientFrame);
    await waitFor(d, "hello_ok");
    const space = ns("e2e");

    const agy1Ref = uuid();
    const agy2Ref = uuid();
    const codexRef = uuid();
    const reg = async (ref: string, kind: string, name: string) => {
      d.send({
        v: 1,
        id: id("u"),
        type: "agent_up",
        agent_ref: ref,
        kind,
        proposed_name: name,
        name_chosen: true,
        namespace: space,
        global: false,
      } as ClientFrame);
      return (await waitFor(d, "agent_ok")).bus_name;
    };
    const agy1Name = await reg(agy1Ref, "antigravity", `AgyOne${seq}`);
    const agy2Name = await reg(agy2Ref, "antigravity", `AgyTwo${seq}`);
    const codexName = await reg(codexRef, "codex", `CodexOne${seq}`);

    // Use a real OAuth access token (native OAuth, no PAT, no proof header).
    const row = await e.DB.prepare("select email from users where id = ?")
      .bind(m.userId)
      .first<{ email: string }>();
    const { accessToken } = await oauthToken(row?.email ?? "", "Antigravity", {
      cookie: m.cookie,
      userId: m.userId,
    });

    // Large >256 KB JSON-RPC payload links cleanly in linkRequest with zero size cap.
    const largeLink = await linkRequest(
      e,
      m.userId,
      mcpReq(
        rpcCall("publish_artifact", agyMeta(agy1Ref), {
          content: "x".repeat(270 * 1024),
        }),
      ),
    );
    expect(largeLink.identity?.name).toBe(agy1Name);

    // Real >256 KB artifact via create_upload + PUT + publish_artifact, alongside agy2 and codex publishes.
    const bigBody = `# Big page\n\n${"x".repeat(270 * 1024)}`;
    const upRes = await callMcp(
      accessToken,
      "create_upload",
      { path: "README.md", size: bigBody.length },
      agyMeta(agy1Ref),
    );
    expect(upRes.isError, JSON.stringify(upRes.content)).toBeFalsy();
    const upInfo = upRes.structuredContent as {
      uploadId: string;
      artifactId: string;
      url: string;
    };
    const upUrl = new URL(upInfo.url);
    const put = await callWorker(
      new Request(`${APP}${upUrl.pathname}${upUrl.search}`, {
        method: "PUT",
        body: bigBody,
        headers: { "content-length": String(bigBody.length) },
      }),
    );
    expect(put.status).toBe(204);

    const [p1, p2, p3] = await Promise.all([
      callMcp(
        accessToken,
        "publish_artifact",
        {
          id: upInfo.artifactId,
          title: "Agy 1 big",
          files: { "README.md": { uploadId: upInfo.uploadId } },
          comments: "everyone",
        },
        agyMeta(agy1Ref),
      ),
      callMcp(
        accessToken,
        "publish_artifact",
        { title: "Agy 2", format: "markdown", content: "hi from agy 2" },
        agyMeta(agy2Ref),
      ),
      callMcp(
        accessToken,
        "publish_artifact",
        { title: "Codex 1", format: "markdown", content: "hi from codex" },
        codexMeta(codexRef),
      ),
    ]);
    for (const p of [p1, p2, p3]) {
      expect(p.isError, JSON.stringify(p.content)).toBeFalsy();
      const text = (p.content ?? []).map((c) => c.text ?? "").join("\n");
      expect(text).not.toContain("isn't linked to its bus session");
    }

    const art1 = (p1.structuredContent as { id: string }).id;
    const art2 = (p2.structuredContent as { id: string }).id;
    const art3 = (p3.structuredContent as { id: string }).id;

    // Verify version attribution for all 3 pages via REST API + D1 agent_identity.
    const verCheck = async (artId: string) => {
      const res = await api(app, R.versions(artId), m.cookie);
      expect(res.status).toBe(200);
      const body = (await res.json()) as {
        agent: {
          name: string;
          linked: boolean;
          product?: string;
          animal?: { id: string; color: number };
        } | null;
      }[];
      const row = await e.DB.prepare(
        "select agent_identity from versions where artifact_id = ? and version = 1",
      )
        .bind(artId)
        .first<{ agent_identity: string | null }>();
      return {
        agent: body[0]?.agent,
        identity: row?.agent_identity
          ? (JSON.parse(row.agent_identity) as {
              identityId: string;
              namespace: string;
              name: string;
              kind: string;
            })
          : null,
      };
    };
    const v1 = await verCheck(art1);
    const v2 = await verCheck(art2);
    const v3 = await verCheck(art3);
    expect(v1.agent).toMatchObject({ linked: true, product: "Antigravity" });
    expect(v1.identity).toMatchObject({ name: agy1Name, kind: "antigravity" });
    expect(v2.agent).toMatchObject({ linked: true, product: "Antigravity" });
    expect(v2.identity).toMatchObject({ name: agy2Name, kind: "antigravity" });
    expect(v3.agent).toMatchObject({ linked: true, product: "Codex" });
    expect(v3.identity).toMatchObject({ name: codexName, kind: "codex" });
    expect(
      new Set([
        v1.identity?.identityId,
        v2.identity?.identityId,
        v3.identity?.identityId,
      ]).size,
    ).toBe(3);

    // Comments + asks from agy1, agy2, and codex on art1.
    const [c1, c2, c3] = await Promise.all([
      callMcp(
        accessToken,
        "add_comment",
        {
          id: art1,
          body: "Ready?",
          ask: {
            question: "Proceed?",
            options: [
              { id: "go", label: "Go ahead" },
              { id: "stop", label: "Wait" },
            ],
            to: [{ key: "me" }],
          },
        },
        agyMeta(agy1Ref),
      ),
      callMcp(
        accessToken,
        "add_comment",
        { id: art1, body: "Note from agy2" },
        agyMeta(agy2Ref),
      ),
      callMcp(
        accessToken,
        "add_comment",
        { id: art1, body: "Note from codex" },
        codexMeta(codexRef),
      ),
    ]);
    for (const c of [c1, c2, c3]) expect(c.isError).toBeFalsy();
    const ask1 = c1.structuredContent as {
      threadId: string;
      commentId: string;
    };
    const note2 = c2.structuredContent as {
      threadId: string;
      commentId: string;
    };

    // Edit own comment: agy2 edits its own comment (ok); agy1 cannot edit agy2's comment.
    const editOwn = await callMcp(
      accessToken,
      "edit_comment",
      {
        id: art1,
        threadId: note2.threadId,
        commentId: note2.commentId,
        body: "Edited by agy2",
      },
      agyMeta(agy2Ref),
    );
    expect(editOwn.isError).toBeFalsy();
    const editOther = await callMcp(
      accessToken,
      "edit_comment",
      {
        id: art1,
        threadId: note2.threadId,
        commentId: note2.commentId,
        body: "Hijack by agy1",
      },
      agyMeta(agy1Ref),
    );
    expect(editOther.isError).toBe(true);

    // Human answers agy1's ask -> agy1 sees answer.yes === true; agy2 sees answer.yes === false.
    const ansRes = await api(
      app,
      R.commentAnswer(art1, ask1.threadId, ask1.commentId),
      m.cookie,
      { method: "POST", body: { optionId: "go" } },
    );
    expect(ansRes.status).toBe(200);
    const list1 = await callMcp(
      accessToken,
      "list_comments",
      { id: art1, threadId: ask1.threadId },
      agyMeta(agy1Ref),
    );
    const list2 = await callMcp(
      accessToken,
      "list_comments",
      { id: art1, threadId: ask1.threadId },
      agyMeta(agy2Ref),
    );
    const askAnswerOf = (res: Awaited<ReturnType<typeof callMcp>>) => {
      const threads = (
        res.structuredContent as {
          threads: {
            comments: {
              author: {
                kind: string;
                name: string;
                linked?: boolean;
                product?: string;
              };
              ask?: { answer?: { yes: boolean } };
            }[];
          }[];
        }
      ).threads;
      return threads[0]?.comments[0];
    };
    expect(askAnswerOf(list1)?.author).toMatchObject({
      kind: "agent",
      name: agy1Name,
      linked: true,
      product: "Antigravity",
    });
    expect(askAnswerOf(list1)?.ask?.answer?.yes).toBe(true);
    expect(askAnswerOf(list2)?.ask?.answer?.yes).toBe(false);

    // All three comments on art1 show their own linked session bylines.
    const allComments = await callMcp(
      accessToken,
      "list_comments",
      { id: art1 },
      agyMeta(agy1Ref),
    );
    const bylines = (
      allComments.structuredContent as {
        threads: {
          comments: {
            author: { name: string; linked?: boolean; product?: string };
          }[];
        }[];
      }
    ).threads.map((t) => ({
      name: t.comments[0]?.author.name,
      linked: t.comments[0]?.author.linked,
      product: t.comments[0]?.author.product,
    }));
    expect(bylines).toEqual(
      expect.arrayContaining([
        { name: agy1Name, linked: true, product: "Antigravity" },
        { name: agy2Name, linked: true, product: "Antigravity" },
        { name: codexName, linked: true, product: "Codex" },
      ]),
    );

    // Withdraw own ask: agy1 posts a second ask; agy2 cannot withdraw it, agy1 can.
    const askB = await callMcp(
      accessToken,
      "add_comment",
      {
        id: art1,
        body: "Second ask",
        ask: {
          question: "Ship?",
          options: [
            { id: "y", label: "Yes" },
            { id: "n", label: "No" },
          ],
          to: [{ key: "me" }],
        },
      },
      agyMeta(agy1Ref),
    );
    const askBIds = askB.structuredContent as {
      threadId: string;
      commentId: string;
    };
    const withdrawWrong = await callMcp(
      accessToken,
      "withdraw_ask",
      {
        id: art1,
        threadId: askBIds.threadId,
        commentId: askBIds.commentId,
      },
      agyMeta(agy2Ref),
    );
    expect(withdrawWrong.isError).toBe(true);
    const withdrawOwn = await callMcp(
      accessToken,
      "withdraw_ask",
      {
        id: art1,
        threadId: askBIds.threadId,
        commentId: askBIds.commentId,
      },
      agyMeta(agy1Ref),
    );
    expect(withdrawOwn.isError).toBeFalsy();

    // askedBy boundary (#3393 comment 7247856815): owner mentions agy1 in a typed comment,
    // notice is delivered & acked to agy1's daemon; agy1 replying with requestCommentId gets
    // askedBy, whereas agy2 replying with the same requestCommentId does NOT.
    const rosterRes = await api(app, R.artifactAgents(art1), m.cookie);
    expect(rosterRes.status).toBe(200);
    const roster = (await rosterRes.json()) as { key: string; name: string }[];
    const agy1Key = roster.find((a) => a.name === agy1Name)?.key;
    expect(agy1Key).toBeTruthy();

    const mentionRes = await api(app, R.comments(art1), m.cookie, {
      method: "POST",
      body: {
        body: `@${agy1Name} please check this`,
        anchor: { kind: "note" },
        version: 1,
        mentions: [{ key: agy1Key }],
      },
    });
    expect(mentionRes.status).toBe(201);
    const mentionThread = (await mentionRes.json()) as {
      id: string;
      comments: { id: string }[];
    };
    const mentionThreadId = mentionThread.id;
    const mentionCommentId = mentionThread.comments[0]?.id as string;

    // Wait for the mention notice on agy1's daemon and ack it.
    let deliveredMsgId: string | undefined;
    for (;;) {
      const f = await d.next();
      if (
        f.type === "deliver" &&
        f.to_ref === agy1Ref &&
        (f.meta as { comment_id?: string } | undefined)?.comment_id ===
          mentionCommentId
      ) {
        deliveredMsgId = f.msg_id;
        break;
      }
    }
    d.send({
      v: 1,
      id: id("ack"),
      type: "ack",
      msg_id: deliveredMsgId,
    } as ClientFrame);
    // Use PAT on one call too to confirm PAT + native _meta also works cleanly.
    const pat = await createPat(e, m.userId, "agy-pat");

    // agy2 (different session) replying with requestCommentId gets NO askedBy.
    const replyWrong = await callMcp(
      accessToken,
      "add_comment",
      {
        id: art1,
        threadId: mentionThreadId,
        body: "agy2 jumping in",
        requestCommentId: mentionCommentId,
      },
      agyMeta(agy2Ref),
    );
    expect(replyWrong.isError).toBeFalsy();
    const replyWrongOut = replyWrong.structuredContent as {
      askedBy?: unknown;
    };
    expect(replyWrongOut.askedBy).toBeUndefined();

    // agy1 (the session that received the delivered mention) gets askedBy.
    const replyRight = await callMcp(
      pat.token,
      "add_comment",
      {
        id: art1,
        threadId: mentionThreadId,
        body: "agy1 answering",
        requestCommentId: mentionCommentId,
      },
      agyMeta(agy1Ref),
    );
    expect(replyRight.isError).toBeFalsy();
    const replyRightOut = replyRight.structuredContent as {
      askedBy?: { name?: string };
    };
    expect(replyRightOut.askedBy?.name).toBeTruthy();
    expect(checksOf(d)).toEqual([]);
  });
});

describe("event-driven wait for late agent_up (#3393)", () => {
  it("links fresh Codex and Antigravity writes that arrive before agent_up, with zero challenge frames", async () => {
    const m = await member();
    const mach = await machine("Laptop", m.userId);
    const d = await daemon(mach.token);
    d.send({ ...hello(id("h")), caps: CAPS } as ClientFrame);
    await waitFor(d, "hello_ok");
    const space = ns("race");
    const freshCodex = uuid();
    const freshAgy = uuid();

    const row = await e.DB.prepare("select email from users where id = ?")
      .bind(m.userId)
      .first<{ email: string }>();
    const { accessToken } = await oauthToken(row?.email ?? "", "Codex", {
      cookie: m.cookie,
      userId: m.userId,
    });

    const logSpy = vi.spyOn(console, "log");
    // 1. Fresh Codex publish_artifact arrives BEFORE agent_up.
    const writePromise = callMcp(
      accessToken,
      "publish_artifact",
      { title: "First write", format: "markdown", content: "hi" },
      codexMeta(freshCodex),
    );
    const hub = await hubOf(m.userId);
    await eventually(async () => {
      const n = await runInDurableObject(hub, (inst: BusHub) =>
        BusHub.nativeWaiterCount(inst),
      );
      expect(n).toBe(1);
    });

    // Daemon announces the fresh Codex session while the write is parked in BusHub.
    d.send({
      v: 1,
      id: id("u"),
      type: "agent_up",
      agent_ref: freshCodex,
      kind: "codex",
      proposed_name: `FreshCodex${seq}`,
      namespace: space,
      global: false,
    } as ClientFrame);
    const codexOk = await waitFor(d, "agent_ok");

    const res = await writePromise;
    expect(res.isError, JSON.stringify(res.content)).toBeFalsy();
    const text = (res.content ?? []).map((c) => c.text ?? "").join("\n");
    expect(text).not.toContain("isn't linked to its bus session");

    const artId = (res.structuredContent as { id: string }).id;
    const verRes = await api(app, R.versions(artId), m.cookie);
    expect(verRes.status).toBe(200);
    const versions = (await verRes.json()) as {
      agent: { name: string; linked: boolean; product?: string } | null;
    }[];
    const verRow = await e.DB.prepare(
      "select agent_identity from versions where artifact_id = ? and version = 1",
    )
      .bind(artId)
      .first<{ agent_identity: string | null }>();
    expect(versions[0]?.agent).toMatchObject({
      linked: true,
      product: "Codex",
    });
    expect(JSON.parse(verRow?.agent_identity ?? "null")).toMatchObject({
      identityId: expect.any(String),
      name: codexOk.bus_name,
      kind: "codex",
      namespace: space,
    });
    expect(checksOf(d)).toEqual([]);

    const okLines = logSpy.mock.calls
      .map(([line]) => String(line))
      .filter((line) => line.includes("bus_link_lookup_ok"));
    expect(okLines.some((l) => l.includes('"via":"native"'))).toBe(true);
    expect(okLines.some((l) => l.includes('"waited":true'))).toBe(true);
    expect(okLines.join("\n")).not.toContain(freshCodex);

    // 2. Fresh Antigravity add_comment arrives BEFORE agent_up.
    const commentPromise = callMcp(
      accessToken,
      "add_comment",
      { id: artId, body: "Early agy comment" },
      agyMeta(freshAgy),
    );
    await eventually(async () => {
      const n = await runInDurableObject(hub, (inst: BusHub) =>
        BusHub.nativeWaiterCount(inst),
      );
      expect(n).toBe(1);
    });
    d.send({
      v: 1,
      id: id("u"),
      type: "agent_up",
      agent_ref: freshAgy,
      kind: "antigravity",
      proposed_name: `FreshAgy${seq}`,
      namespace: space,
      global: false,
    } as ClientFrame);
    const agyOk = await waitFor(d, "agent_ok");
    const cRes = await commentPromise;
    expect(cRes.isError, JSON.stringify(cRes.content)).toBeFalsy();
    const listRes = await callMcp(
      accessToken,
      "list_comments",
      { id: artId },
      agyMeta(freshAgy),
    );
    const firstComment = (
      listRes.structuredContent as {
        threads: {
          comments: {
            author: { name: string; linked?: boolean; product?: string };
          }[];
        }[];
      }
    ).threads[0]?.comments[0];
    expect(firstComment?.author).toMatchObject({
      name: agyOk.bus_name,
      linked: true,
      product: "Antigravity",
    });
    expect(checksOf(d)).toEqual([]);
    expect(
      await runInDurableObject(hub, (inst: BusHub) =>
        BusHub.nativeWaiterCount(inst),
      ),
    ).toBe(0);
  });

  it("wakes concurrent writes for the same session on its own agent_up only, sharing one identityId", async () => {
    const m = await member();
    const mach = await machine("Laptop", m.userId);
    const d = await daemon(mach.token);
    d.send({ ...hello(id("h")), caps: CAPS } as ClientFrame);
    await waitFor(d, "hello_ok");
    const space = ns("conc");
    const targetRef = uuid();
    const otherRef = uuid();
    const hub = await hubOf(m.userId);

    const w1 = linkRequest(
      e,
      m.userId,
      mcpReq(rpcCall("publish_artifact", codexMeta(targetRef))),
    );
    const w2 = linkRequest(
      e,
      m.userId,
      mcpReq(rpcCall("add_comment", codexMeta(targetRef))),
    );
    await eventually(async () => {
      const n = await runInDurableObject(hub, (inst: BusHub) =>
        BusHub.nativeWaiterCount(inst),
      );
      expect(n).toBe(2);
    });

    // An unrelated session registering must NOT wake the waiters for targetRef.
    d.send({
      v: 1,
      id: id("u"),
      type: "agent_up",
      agent_ref: otherRef,
      kind: "codex",
      proposed_name: `Other${seq}`,
      namespace: space,
      global: false,
    } as ClientFrame);
    await waitFor(d, "agent_ok");
    expect(
      await runInDurableObject(hub, (inst: BusHub) =>
        BusHub.nativeWaiterCount(inst),
      ),
    ).toBe(2);

    // Registering targetRef wakes both waiters immediately with the same identityId.
    d.send({
      v: 1,
      id: id("u"),
      type: "agent_up",
      agent_ref: targetRef,
      kind: "codex",
      proposed_name: `Target${seq}`,
      namespace: space,
      global: false,
    } as ClientFrame);
    const ok = await waitFor(d, "agent_ok");

    const [r1, r2] = await Promise.all([w1, w2]);
    expect(r1.identity).toMatchObject({
      kind: "codex",
      name: ok.bus_name,
      namespace: space,
      identityId: expect.any(String),
    });
    expect(r2.identity).toEqual(r1.identity);
    expect(checksOf(d)).toEqual([]);
    expect(
      await runInDurableObject(hub, (inst: BusHub) =>
        BusHub.nativeWaiterCount(inst),
      ),
    ).toBe(0);
  });

  it("enforces the bounded wait deadline with fake timers, caches misses, and clears on late agent_up", async () => {
    const m = await member();
    const mach = await machine("Laptop", m.userId);
    const d = await daemon(mach.token);
    d.send({ ...hello(id("h")), caps: CAPS } as ClientFrame);
    await waitFor(d, "hello_ok");
    const hub = await hubOf(m.userId);
    const unknownRef = uuid();
    const lateRef = uuid();
    const t0 = 1_800_000_000_000;

    // 1. Times out exactly at NATIVE_ARRIVE_WAIT_MS and caches the miss.
    await runInDurableObject(hub, async (inst: BusHub) => {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      BusHub.setTestClock(inst, t0);
      try {
        const p = inst.agentByNativeRef("codex", unknownRef);
        expect(BusHub.nativeWaiterCount(inst)).toBe(1);
        await vi.advanceTimersByTimeAsync(NATIVE_ARRIVE_WAIT_MS - 1);
        expect(BusHub.nativeWaiterCount(inst)).toBe(1);
        await vi.advanceTimersByTimeAsync(1);
        expect(await p).toEqual({ identity: null, why: "unbound" });
        expect(BusHub.nativeWaiterCount(inst)).toBe(0);

        // Repeat lookup inside the miss cache TTL returns immediately without waiting.
        BusHub.setTestClock(inst, t0 + 5_000);
        const cached = await inst.agentByNativeRef("codex", unknownRef);
        expect(cached).toEqual({ identity: null, why: "unbound" });
        expect(BusHub.nativeWaiterCount(inst)).toBe(0);

        // After miss TTL (60 s) expires, it waits again up to NATIVE_ARRIVE_WAIT_MS.
        BusHub.setTestClock(inst, t0 + 61_000);
        const again = inst.agentByNativeRef("codex", unknownRef);
        expect(BusHub.nativeWaiterCount(inst)).toBe(1);
        await vi.advanceTimersByTimeAsync(NATIVE_ARRIVE_WAIT_MS);
        expect(await again).toEqual({ identity: null, why: "unbound" });
        expect(BusHub.nativeWaiterCount(inst)).toBe(0);

        // Also seed a miss for lateRef so we can test immediate recovery on agent_up.
        const lateMiss = inst.agentByNativeRef("codex", lateRef);
        await vi.advanceTimersByTimeAsync(NATIVE_ARRIVE_WAIT_MS);
        expect(await lateMiss).toEqual({ identity: null, why: "unbound" });
      } finally {
        BusHub.setTestClock(inst, null);
        vi.useRealTimers();
      }
    });

    // 2. When agent_up arrives later (even inside the miss TTL), lookup succeeds immediately.
    const space = ns("recover");
    d.send({
      v: 1,
      id: id("u"),
      type: "agent_up",
      agent_ref: lateRef,
      kind: "codex",
      proposed_name: `Late${seq}`,
      namespace: space,
      global: false,
    } as ClientFrame);
    const ok = await waitFor(d, "agent_ok");
    const recovered = await hub.agentByNativeRef("codex", lateRef);
    expect(recovered.identity).toMatchObject({
      kind: "codex",
      name: ok.bus_name,
      namespace: space,
    });
    expect(recovered.waited).toBeUndefined();
  });

  it("wakes waiters immediately when the last daemon disconnects or is revoked, without caching a miss", async () => {
    const m = await member();
    const mach1 = await machine("Laptop1", m.userId);
    const d1 = await daemon(mach1.token);
    d1.send({ ...hello(id("h")), caps: CAPS } as ClientFrame);
    await waitFor(d1, "hello_ok");
    const hub = await hubOf(m.userId);
    const ref = uuid();

    // Closing the only daemon wakes the waiter early without caching a miss.
    const waiting = hub.agentByNativeRef("codex", ref);
    await eventually(async () => {
      expect(
        await runInDurableObject(hub, (inst: BusHub) =>
          BusHub.nativeWaiterCount(inst),
        ),
      ).toBe(1);
    });
    d1.close();
    await d1.closed;
    expect(await waiting).toEqual({ identity: null, why: "unbound" });
    expect(
      await runInDurableObject(hub, (inst: BusHub) =>
        BusHub.nativeWaiterCount(inst),
      ),
    ).toBe(0);

    // Reconnect two daemons: closing d2a keeps waiting because d2b is still live,
    // and d2b sending agent_up wakes and links (proving disconnect did NOT cache a miss).
    const mach2 = await machine("Laptop2", m.userId);
    const d2a = await daemon(mach1.token);
    d2a.send({ ...hello(id("h")), caps: CAPS } as ClientFrame);
    await waitFor(d2a, "hello_ok");
    const d2b = await daemon(mach2.token);
    d2b.send({ ...hello(id("h")), caps: CAPS } as ClientFrame);
    await waitFor(d2b, "hello_ok");

    const waiting2 = hub.agentByNativeRef("codex", ref);
    await eventually(async () => {
      expect(
        await runInDurableObject(hub, (inst: BusHub) =>
          BusHub.nativeWaiterCount(inst),
        ),
      ).toBe(1);
    });
    d2a.close();
    await d2a.closed;
    expect(
      await runInDurableObject(hub, (inst: BusHub) =>
        BusHub.nativeWaiterCount(inst),
      ),
    ).toBe(1);

    const space = ns("multi");
    d2b.send({
      v: 1,
      id: id("u"),
      type: "agent_up",
      agent_ref: ref,
      kind: "codex",
      proposed_name: `TwoMach${seq}`,
      namespace: space,
      global: false,
    } as ClientFrame);
    const ok = await waitFor(d2b, "agent_ok");
    expect(await waiting2).toEqual({
      identity: {
        identityId: expect.any(String),
        kind: "codex",
        name: ok.bus_name,
        namespace: space,
      },
      waited: true,
    });

    // Revoking the last live machine while a waiter is parked wakes it immediately.
    const refRev = uuid();
    const waitingRev = hub.agentByNativeRef("codex", refRev);
    await eventually(async () => {
      expect(
        await runInDurableObject(hub, (inst: BusHub) =>
          BusHub.nativeWaiterCount(inst),
        ),
      ).toBe(1);
    });
    await hub.revokeMachine(mach2.id);
    expect(await waitingRev).toEqual({ identity: null, why: "unbound" });
    expect(
      await runInDurableObject(hub, (inst: BusHub) =>
        BusHub.nativeWaiterCount(inst),
      ),
    ).toBe(0);
  });

  it("never waits on offline hubs, wrong kind, closed/revoked rows, or past the waiter cap", async () => {
    const s = await scene("antigravity");
    const hub = await hubOf(s.m.userId);

    // 1. Wrong kind (live antigravity row exists for s.ref) returns immediately under frozen timers.
    await runInDurableObject(hub, async (inst: BusHub) => {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      try {
        expect(await inst.agentByNativeRef("codex", s.ref)).toEqual({
          identity: null,
          why: "unbound",
        });
        expect(BusHub.nativeWaiterCount(inst)).toBe(0);

        // 2. Concurrent waiter cap (64): the 65th call fails closed immediately without waiting.
        const waiters: Promise<unknown>[] = [];
        for (let i = 0; i < 64; i++) {
          waiters.push(inst.agentByNativeRef("codex", uuid()));
        }
        expect(BusHub.nativeWaiterCount(inst)).toBe(64);
        const overflow = await inst.agentByNativeRef("codex", uuid());
        expect(overflow).toEqual({ identity: null, why: "unbound" });
        expect(BusHub.nativeWaiterCount(inst)).toBe(64);
        await vi.advanceTimersByTimeAsync(NATIVE_ARRIVE_WAIT_MS);
        await Promise.all(waiters);
        expect(BusHub.nativeWaiterCount(inst)).toBe(0);
      } finally {
        vi.useRealTimers();
      }
    });

    // 3. Offline hub (daemon disconnected) never waits.
    s.d.close();
    await s.d.closed;
    await runInDurableObject(hub, async (inst: BusHub) => {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      try {
        expect(await inst.agentByNativeRef("codex", uuid())).toEqual({
          identity: null,
          why: "unbound",
        });
        expect(BusHub.nativeWaiterCount(inst)).toBe(0);
      } finally {
        vi.useRealTimers();
      }
    });
  });
});
