// #3662: a subagent's /mcp call is attributed to its parent only when one of
// the member's own daemons names that parent from the harness's records. The
// client's `_meta` is never enough.
import { BUS_CAPS, type ClientFrame } from "@oa/bus-protocol";
import { describe, expect, it } from "vitest";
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
const CAPS = [BUS_CAPS.link, BUS_CAPS.ids, BUS_CAPS.childCheck];
type Kind = "antigravity" | "codex";
type Meta = Record<string, unknown>;

const call = (meta: Meta) =>
  new Request(MCP_URL, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      authorization: "Bearer x",
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: ++seq,
      method: "tools/call",
      params: { name: "add_comment", arguments: {}, _meta: meta },
    }),
  });

const childMeta = (kind: Kind, child: string, claimedRoot?: string): Meta =>
  kind === "antigravity"
    ? {
        "antigravity.google/conversation_id": child,
        "antigravity.google/root_conversation_id": claimedRoot ?? uuid(),
      }
    : {
        threadId: child,
        "x-codex-turn-metadata": {
          session_id: claimedRoot ?? uuid(),
          thread_id: child,
          thread_source: "subagent",
        },
      };

async function join(
  userId: string,
  kind: Kind,
  ref: string = uuid(),
  caps: string[] = CAPS,
) {
  const mach = await machine("Laptop", userId);
  const d = await daemon(mach.token);
  d.send({ ...hello(id("h")), caps } as ClientFrame);
  await waitFor(d, "hello_ok");
  const space = ns("ch");
  d.send({
    v: 1,
    id: id("u"),
    type: "agent_up",
    agent_ref: ref,
    kind,
    proposed_name: `${kind}-${++seq}`,
    namespace: space,
    global: false,
  } as ClientFrame);
  const ok = await waitFor(d, "agent_ok");
  return { mach, d, ref, name: ok.bus_name, space };
}

async function scene(kind: Kind, caps: string[] = CAPS) {
  const m = await member();
  return { m, ...(await join(m.userId, kind, uuid(), caps)) };
}

const checksOf = (d: Daemon) =>
  framesSeen(d).filter((f) => f.type === "child_check");

const nextCheck = async (d: Daemon) =>
  (await waitFor(d, "child_check")) as unknown as {
    id: string;
    kind: string;
    child_ref: string;
  };

const answer = (d: Daemon, re: string, parent: string | null) =>
  d.send({
    v: 1,
    id: id("r"),
    type: "child_checked",
    re,
    parent_ref: parent,
  } as never);

/** A child call, with the daemon naming `parent`. */
async function linkVia(
  s: { m: { userId: string }; d: Daemon },
  meta: Meta,
  parent: string | null,
) {
  const pending = linkRequest(e, s.m.userId, call(meta));
  answer(s.d, (await nextCheck(s.d)).id, parent);
  return pending;
}

describe.each(["antigravity", "codex"] as const)(
  "verified %s child binding (#3662)",
  (kind) => {
    it("attributes the child's call to the parent the daemon verified", async () => {
      const s = await scene(kind);
      const child = uuid();
      const pending = linkRequest(
        e,
        s.m.userId,
        call(childMeta(kind, child, kind === "antigravity" ? s.ref : uuid())),
      );
      const check = await nextCheck(s.d);
      expect(check).toMatchObject({ kind, child_ref: child });
      answer(s.d, check.id, s.ref);
      const r = await pending;
      expect(r.identity).toMatchObject({
        kind,
        name: s.name,
        namespace: s.space,
      });
    });

    it("rejects a spoofed _meta naming a live parent the daemon does not vouch for", async () => {
      const s = await scene(kind);
      const r = await linkVia(s, childMeta(kind, uuid(), s.ref), null);
      expect(r.identity).toBeUndefined();
      expect(r.why).toBe("refused");
    });

    it("rejects a parent that is gone", async () => {
      const s = await scene(kind);
      const hub = await hubOf(s.m.userId);
      s.d.send({ v: 1, id: id("d"), type: "agent_down", agent_ref: s.ref });
      await eventually(async () => {
        const snap = await hub.snapshot();
        expect(snap.agents.filter((a) => a.name === s.name)).toEqual([]);
      });
      const r = await linkVia(s, childMeta(kind, uuid(), s.ref), s.ref);
      expect(r.identity).toBeUndefined();
    });

    it("rejects a parent of another kind", async () => {
      const s = await scene(kind === "codex" ? "antigravity" : "codex");
      const r = await linkVia(s, childMeta(kind, uuid(), s.ref), s.ref);
      expect(r.identity).toBeUndefined();
    });

    it("rejects a parent that lives on another of the member's machines", async () => {
      const s = await scene(kind);
      const other = await join(s.m.userId, kind);
      const pending = linkRequest(
        e,
        s.m.userId,
        call(childMeta(kind, uuid(), s.ref)),
      );
      answer(other.d, (await nextCheck(other.d)).id, s.ref);
      answer(s.d, (await nextCheck(s.d)).id, null);
      expect((await pending).identity).toBeUndefined();
    });

    it("never asks, or resolves, another member's daemon", async () => {
      const s = await scene(kind);
      const t = await scene(kind);
      const r = await linkVia(t, childMeta(kind, uuid(), s.ref), s.ref);
      expect(r.identity).toBeUndefined();
      expect(checksOf(s.d)).toEqual([]);
    });
  },
);

describe("child binding limits (#3662)", () => {
  it("rejects an Antigravity root claim that differs from the verified parent", async () => {
    const s = await scene("antigravity");
    const other = await join(s.m.userId, "antigravity");
    const pending = linkRequest(
      e,
      s.m.userId,
      call(childMeta("antigravity", uuid(), other.ref)),
    );
    answer(other.d, (await nextCheck(other.d)).id, null);
    answer(s.d, (await nextCheck(s.d)).id, s.ref);
    expect((await pending).identity).toBeUndefined();
  });

  it("expires the question: a late answer links nothing", async () => {
    const s = await scene("codex");
    const pending = linkRequest(
      e,
      s.m.userId,
      call(childMeta("codex", uuid())),
    );
    const check = await nextCheck(s.d);
    const r = await pending;
    expect(r.identity).toBeUndefined();
    expect(r.why).toBe("timeout");
    answer(s.d, check.id, s.ref);
  });

  it("ignores an answer from a daemon that was not asked", async () => {
    const s = await scene("codex");
    const idle = await join(s.m.userId, "codex", uuid(), [
      BUS_CAPS.link,
      BUS_CAPS.ids,
    ]);
    const pending = linkRequest(
      e,
      s.m.userId,
      call(childMeta("codex", uuid())),
    );
    const check = await nextCheck(s.d);
    answer(idle.d, check.id, idle.ref);
    await waitFor(idle.d, "error");
    answer(s.d, check.id, null);
    expect((await pending).identity).toBeUndefined();
  });

  it("asks an older daemon nothing and stays unlinked, as before", async () => {
    const s = await scene("codex", [
      BUS_CAPS.link,
      BUS_CAPS.ids,
      BUS_CAPS.codexCheck,
    ]);
    const r = await linkRequest(
      e,
      s.m.userId,
      call(childMeta("codex", uuid(), s.ref)),
    );
    expect(r.identity).toBeUndefined();
    expect(r.why).toBe("no_proof");
    expect(checksOf(s.d)).toEqual([]);
  });

  it("never asks about a guardian thread", async () => {
    const s = await scene("codex");
    const child = uuid();
    const r = await linkRequest(
      e,
      s.m.userId,
      call({
        threadId: child,
        "x-codex-turn-metadata": {
          thread_id: child,
          thread_source: "guardian_review",
        },
      }),
    );
    expect(r.why).toBe("no_proof");
    expect(checksOf(s.d)).toEqual([]);
  });
});
