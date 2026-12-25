// #3661: an away row of any native kind resolves only after the daemon of its
// own machine confirms it (native_check), and stays unlinked on refusal,
// timeout, or a daemon too old to be asked.
import { runInDurableObject } from "cloudflare:test";
import { BUS_CAPS, type ClientFrame } from "@oa/bus-protocol";
import { afterEach, describe, expect, it, vi } from "vitest";
import { BusHub, PROOF_AWAY_GRACE_MS } from "../../src/bus/hub.js";
import { linkRequest, NATIVE_CONFIRM_MS } from "../../src/services/bus.js";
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
const CAPS = [BUS_CAPS.link, BUS_CAPS.ids, BUS_CAPS.nativeCheck];
const OLD_CAPS = [BUS_CAPS.link, BUS_CAPS.ids];

type Kind = "antigravity" | "codex" | "opencode" | "cyberstrike";
type Check = { id: string; kind: string; native_ref: string };

const newRef = (kind: Kind) =>
  kind === "codex" || kind === "antigravity"
    ? crypto.randomUUID()
    : `ses_${crypto.randomUUID().replaceAll("-", "")}`;

/** Every `_meta` a harness sets; CyberStrike sets none. */
const META: Record<
  Exclude<Kind, "cyberstrike">,
  (ref: string) => Record<string, unknown>
> = {
  antigravity: (ref) => ({
    "antigravity.google/conversation_id": ref,
    "antigravity.google/root_conversation_id": ref,
  }),
  codex: (ref) => ({
    threadId: ref,
    "x-codex-turn-metadata": { thread_id: ref, thread_source: "user" },
  }),
  opencode: (ref) => ({ "ai.opencode/sessionID": ref }),
};

const link = (userId: string, meta: Record<string, unknown>) =>
  linkRequest(
    e,
    userId,
    new Request(MCP_URL, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: ++seq,
        method: "tools/call",
        params: { name: "publish_artifact", arguments: {}, _meta: meta },
      }),
    }),
  );

async function connect(userId: string, label: string, caps: string[]) {
  const mach = await machine(label, userId);
  const d = await daemon(mach.token);
  d.send({ ...hello(id("h")), caps } as ClientFrame);
  await waitFor(d, "hello_ok");
  return { d, mach };
}

async function up(d: Daemon, kind: Kind, ref: string) {
  d.send({
    v: 1,
    id: id("u"),
    type: "agent_up",
    agent_ref: ref,
    kind,
    proposed_name: `${kind}-${++seq}`,
    namespace: ns(kind.slice(0, 2)),
    global: false,
  } as ClientFrame);
  return (await waitFor(d, "agent_ok")).bus_name;
}

/** Closes the row into away, and waits until the hub holds it so. */
async function down(userId: string, d: Daemon, ref: string, name: string) {
  d.send({ v: 1, id: id("down"), type: "agent_down", agent_ref: ref });
  const hub = await hubOf(userId);
  await eventually(async () => {
    const snap = await hub.snapshot();
    expect(snap.agents.filter((a) => a.name === name)).toEqual([]);
  });
  return hub;
}

async function scene(kind: Kind, caps: string[] = CAPS) {
  const m = await member();
  const first = await connect(m.userId, "Laptop", caps);
  const ref = newRef(kind);
  const name = await up(first.d, kind, ref);
  const hub = await down(m.userId, first.d, ref, name);
  return { userId: m.userId, ...first, ref, name, hub, kind };
}

const answer = (d: Daemon, re: string, ok: boolean) =>
  d.send({ v: 1, id: id("r"), type: "native_checked", re, ok } as never);
const nextCheck = async (d: Daemon) =>
  (await waitFor(d, "native_check")) as unknown as Check;
const checksOf = (d: Daemon) =>
  framesSeen(d).filter((f) => f.type === "native_check");

afterEach(() => vi.useRealTimers());

describe.each(["antigravity", "codex", "opencode"] as const)(
  "%s away row over /mcp (#3661)",
  (kind) => {
    it("links after the daemon confirms", async () => {
      const s = await scene(kind);
      const pending = link(s.userId, META[kind](s.ref));
      const check = await nextCheck(s.d);
      expect(check).toMatchObject({ kind, native_ref: s.ref });
      answer(s.d, check.id, true);
      expect((await pending).identity).toMatchObject({ kind, name: s.name });
    });

    it("stays unlinked when the daemon refuses", async () => {
      const s = await scene(kind);
      const pending = link(s.userId, META[kind](s.ref));
      answer(s.d, (await nextCheck(s.d)).id, false);
      const r = await pending;
      expect(r.identity).toBeUndefined();
      expect(r.why).toBe("refused");
    });
  },
);

describe("confirmNativeRef (#3661)", () => {
  it("resolves a CyberStrike away row after the daemon confirms", async () => {
    const s = await scene("cyberstrike");
    expect(await s.hub.agentByNativeRef("cyberstrike", s.ref)).toEqual({
      identity: null,
      why: "away",
    });
    const pending = s.hub.confirmNativeRef("cyberstrike", s.ref);
    answer(s.d, (await nextCheck(s.d)).id, true);
    expect((await pending).identity).toMatchObject({
      kind: "cyberstrike",
      name: s.name,
    });
  });

  it("asks nothing for an unknown ref or a row past the grace (pinned clock)", async () => {
    const s = await scene("opencode");
    const nobody = { identity: null, why: "unsupported" };
    expect(
      await s.hub.confirmNativeRef("opencode", newRef("opencode")),
    ).toEqual(nobody);
    await runInDurableObject(s.hub, (inst: BusHub) =>
      BusHub.setTestClock(inst, Date.now() + PROOF_AWAY_GRACE_MS + 60_000),
    );
    expect(await s.hub.confirmNativeRef("opencode", s.ref)).toEqual(nobody);
    await runInDurableObject(s.hub, (inst: BusHub) =>
      BusHub.setTestClock(inst, null),
    );
    expect(checksOf(s.d)).toEqual([]);
  });

  it("gives up after exactly the 2 s budget, and ignores a late yes", async () => {
    expect(NATIVE_CONFIRM_MS).toBe(2000);
    const s = await scene("antigravity");
    await runInDurableObject(s.hub, async (inst: BusHub) => {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      let result: unknown;
      const pending = inst
        .confirmNativeRef("antigravity", s.ref)
        .then((r) => (result = r));
      await vi.advanceTimersByTimeAsync(NATIVE_CONFIRM_MS - 1);
      expect(result).toBeUndefined();
      await vi.advanceTimersByTimeAsync(1);
      await pending;
      expect(result).toEqual({ identity: null, why: "timeout" });
      vi.useRealTimers();
    });
    answer(s.d, (await nextCheck(s.d)).id, true);
    expect(await s.hub.agentByNativeRef("antigravity", s.ref)).toEqual({
      identity: null,
      why: "away",
    });
  });

  it("asks only the machine that holds the row, and takes only its answer", async () => {
    const s = await scene("opencode");
    const other = await connect(s.userId, "Desktop", CAPS);
    const pending = s.hub.confirmNativeRef("opencode", s.ref);
    const check = await nextCheck(s.d);
    answer(other.d, check.id, true);
    answer(s.d, check.id, false);
    expect(await pending).toEqual({ identity: null, why: "refused" });
    expect(checksOf(other.d)).toEqual([]);
  });

  it("fails closed when two machines both confirm the same ref", async () => {
    const s = await scene("opencode");
    const other = await connect(s.userId, "Desktop", CAPS);
    const name = await up(other.d, "opencode", s.ref);
    await down(s.userId, other.d, s.ref, name);
    const pending = s.hub.confirmNativeRef("opencode", s.ref);
    answer(s.d, (await nextCheck(s.d)).id, true);
    answer(other.d, (await nextCheck(other.d)).id, true);
    expect(await pending).toEqual({ identity: null, why: "refused" });
  });

  it("rejects native_checked from a socket without the cap", async () => {
    const s = await scene("opencode", OLD_CAPS);
    answer(s.d, "nothing", true);
    expect(await waitFor(s.d, "error")).toMatchObject({ code: "bad_frame" });
  });
});

describe("older daemon (#3661)", () => {
  it("is never sent native_check; a non-Codex away row stays closed", async () => {
    const s = await scene("opencode", OLD_CAPS);
    const r = await link(s.userId, META.opencode(s.ref));
    expect(r.identity).toBeUndefined();
    expect(r.why).toBe("closed");
    expect(checksOf(s.d)).toEqual([]);
  });

  it("still gets the #3108 Codex challenge for a Codex away row", async () => {
    const s = await scene("codex", [...OLD_CAPS, BUS_CAPS.codexCheck]);
    const pending = link(s.userId, {
      ...META.codex(s.ref),
      callId: `call_${crypto.randomUUID().replaceAll("-", "").slice(0, 24)}`,
    });
    const check = (await waitFor(s.d, "codex_call_check")) as { id: string };
    s.d.send({
      v: 1,
      id: id("r"),
      type: "codex_call_checked",
      re: check.id,
      ok: true,
    } as never);
    expect((await pending).identity).toMatchObject({ name: s.name });
    expect(checksOf(s.d)).toEqual([]);
  });
});
