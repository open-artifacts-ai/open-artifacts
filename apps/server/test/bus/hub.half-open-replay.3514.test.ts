// #3514: a notice sent into a half-open agent socket (send succeeds, no ack)
// must stay queued (never "delivered"/"sent") and replay when the agent
// reconnects. Uses BusHub.setTestClock + runDurableObjectAlarm — zero sleeps.

import { runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { BUS_CAPS } from "@oa/bus-protocol";
import { type BusNotice, NOTICE_SENDER, newId } from "@oa/shared";
import { afterEach, describe, expect, it, vi } from "vitest";
import { BusHub, NOTICE_ACK_TTL_MS } from "../../src/bus/hub.js";
import * as runtimeMod from "../../src/runtime/do.js";
import {
  type Daemon,
  daemon,
  e,
  framesSeen,
  hubOf,
  machine,
  member,
  ns,
  hello as plainHello,
  seedNoticeArtifact,
  up,
  waitFor,
} from "./helpers.js";

let seq = 0;
const id = (t: string) => `${t}${++seq}`;
const uniq = (t: string) => `${t}-${++seq}x${Date.now() % 1e8}`;

const ACK_CAPS = [BUS_CAPS.follow, BUS_CAPS.noticeAck];

const inHub = async <R>(
  userId: string,
  fn: (inst: BusHub, st: DurableObjectState) => R,
) => runInDurableObject(await hubOf(userId), fn);

const trackedHubs = new Set<string>();
const cleanups: Array<() => void> = [];
const setClock = (userId: string, ms: number | null) => {
  trackedHubs.add(userId);
  return inHub(userId, (inst) => BusHub.setTestClock(inst, ms));
};

/**
 * Tracks real `commentsTargetSettle` RPC promises started inside BusHub so the
 * test can drain them via `runInDurableObject` (inside BusHub's own I/O
 * context) with zero polling and zero timers.
 */
function trackSettles(): {
  drain(userId: string, expected: number): Promise<void>;
} {
  const pending: Promise<unknown>[] = [];
  const real = runtimeMod.runtimeStub;
  const spy = vi
    .spyOn(runtimeMod, "runtimeStub")
    .mockImplementation((env, artifactId) => {
      const stub = real(env, artifactId);
      return {
        commentsTargetSettle: (
          arg: Parameters<typeof stub.commentsTargetSettle>[0],
        ) => {
          const p = stub.commentsTargetSettle(arg);
          pending.push(p);
          return p;
        },
      } as never;
    });
  cleanups.push(() => spy.mockRestore());
  return {
    drain: async (userId: string, expected: number) => {
      await inHub(userId, async () => {
        expect(pending.length).toBe(expected);
        await Promise.all(pending);
      });
    },
  };
}

afterEach(async () => {
  while (cleanups.length > 0) cleanups.pop()?.();
  for (const userId of trackedHubs) {
    await inHub(userId, (inst) => BusHub.setTestClock(inst, null));
  }
  trackedHubs.clear();
});

async function seedTarget(
  artifactId: string,
  commentId: string,
  key: string,
  kind: "mention" | "asker" | "reply" = "mention",
) {
  const rt = e.ARTIFACT_RUNTIME;
  await runInDurableObject(
    rt.get(rt.idFromName(artifactId)),
    (inst: unknown, st) => {
      (inst as { ensureSchema(): void }).ensureSchema();
      st.storage.sql.exec(
        `insert into comment_targets (comment_id, thread_id, kind, key, name, state)
         values (?, 't1', ?, ?, 'agent', 'queued')`,
        commentId,
        kind,
        key,
      );
    },
  );
}

const targetState = (artifactId: string, commentId: string) =>
  runInDurableObject(
    e.ARTIFACT_RUNTIME.get(e.ARTIFACT_RUNTIME.idFromName(artifactId)),
    (_i, st) =>
      st.storage.sql
        .exec(
          "select state from comment_targets where comment_id = ?",
          commentId,
        )
        .one().state as string,
  );

async function connectAgent(
  token: string,
  namespace: string,
  ref: string,
  name: string,
  caps: string[] = ACK_CAPS,
) {
  const d = await daemon(token);
  d.send({ ...plainHello(id("h")), caps } as never);
  await waitFor(d, "hello_ok");
  d.send(up(id("u"), ref, name, namespace));
  const ok = await waitFor(d, "agent_ok");
  return { d, name: ok.bus_name };
}

async function settled(d: Daemon, from: string): Promise<void> {
  const fid = id("l");
  d.send({ v: 1, id: fid, type: "list", from_ref: from });
  for (;;) {
    const f = await d.next();
    if (f.type === "roster" && f.id === fid) return;
  }
}

const mentionNotice = (
  to: { namespace: string; name: string },
  artifactId: string,
  commentId: string,
  key: string,
  text = "Open Artifacts: someone mentioned you.",
  coalesceKey = `${artifactId}:${commentId}:mention`,
): BusNotice => ({
  id: newId(),
  kind: "comment",
  from: NOTICE_SENDER,
  artifactId,
  version: 1,
  url: `https://app.test/a/${artifactId}`,
  to,
  text,
  coalesceKey,
  threadId: "t1",
  commentId,
  target: { kind: "mention", key },
});

describe("half-open socket notice replay (#3514)", () => {
  it("replays an unacked notice when a reconnect replaces a half-open socket", async () => {
    const m = await member();
    const mach = await machine("Laptop", m.userId);
    const namespace = ns("ho");
    const ref = id("ref");
    const agentName = uniq("sam");
    const t0 = Date.now() + 10_000;
    await setClock(m.userId, t0);

    const first = await connectAgent(mach.token, namespace, ref, agentName);
    const art = uniq("art");
    await seedNoticeArtifact(art, m.userId);
    await seedTarget(art, "c1", "k1");

    const hub = await hubOf(m.userId);
    const n = mentionNotice(
      { namespace, name: first.name },
      art,
      "c1",
      "k1",
      "Open Artifacts: ping into half-open socket.",
    );
    const out = await hub.deliverNotice(n);
    // Sender delivery state stays queued (held), never delivered/sent.
    expect(out).toBe("held");
    const droppedFrame = await waitFor(first.d, "deliver");
    expect(await targetState(art, "c1")).toBe("queued");

    // Simulate a half-open socket: first.d never sends ack and never sends a
    // clean close frame. Advance fake clock and reconnect the same machine.
    await setClock(m.userId, t0 + 30_000);
    const second = await connectAgent(mach.token, namespace, ref, first.name);

    const replayed = await waitFor(second.d, "deliver");
    expect(replayed.body).toContain("ping into half-open socket.");
    expect(replayed.msg_id).not.toBe(droppedFrame.msg_id);
    // Still queued until the reconnected daemon acks.
    expect(await targetState(art, "c1")).toBe("queued");

    const settles = trackSettles();
    second.d.send({ v: 1, id: id("ak"), type: "ack", msg_id: replayed.msg_id });
    await settled(second.d, ref);
    await settles.drain(m.userId, 1);
    expect(await targetState(art, "c1")).toBe("delivered");
  });

  it("replays an unacked notice after socket close and later reconnect", async () => {
    const m = await member();
    const mach = await machine("Laptop", m.userId);
    const namespace = ns("ho");
    const ref = id("ref");
    const agentName = uniq("sam");
    const t0 = Date.now() + 10_000;
    await setClock(m.userId, t0);

    const first = await connectAgent(mach.token, namespace, ref, agentName);
    const art = uniq("art");
    await seedNoticeArtifact(art, m.userId);
    await seedTarget(art, "c1", "k1");

    const hub = await hubOf(m.userId);
    expect(
      await hub.deliverNotice(
        mentionNotice(
          { namespace, name: first.name },
          art,
          "c1",
          "k1",
          "Open Artifacts: ping before close.",
        ),
      ),
    ).toBe("held");
    await waitFor(first.d, "deliver");
    expect(await targetState(art, "c1")).toBe("queued");

    // Old socket dies cleanly/uncleanly before reconnect.
    await first.d.close();

    // Advance fake clock 5 minutes (well within NOTICE_ACK_TTL_MS) and reconnect.
    await setClock(m.userId, t0 + 5 * 60_000);
    const second = await connectAgent(mach.token, namespace, ref, first.name);

    const replayed = await waitFor(second.d, "deliver");
    expect(replayed.body).toContain("ping before close.");
    const settles = trackSettles();
    second.d.send({ v: 1, id: id("ak"), type: "ack", msg_id: replayed.msg_id });
    await settled(second.d, ref);
    await settles.drain(m.userId, 1);
    expect(await targetState(art, "c1")).toBe("delivered");
  });

  it("does not replay a notice that was already acked before reconnect", async () => {
    const m = await member();
    const mach = await machine("Laptop", m.userId);
    const namespace = ns("ho");
    const ref = id("ref");
    const agentName = uniq("sam");
    const t0 = Date.now() + 10_000;
    await setClock(m.userId, t0);

    const first = await connectAgent(mach.token, namespace, ref, agentName);
    const art = uniq("art");
    await seedNoticeArtifact(art, m.userId);
    await seedTarget(art, "c1", "k1");

    const hub = await hubOf(m.userId);
    await hub.deliverNotice(
      mentionNotice({ namespace, name: first.name }, art, "c1", "k1"),
    );
    const f = await waitFor(first.d, "deliver");
    const settles = trackSettles();
    first.d.send({ v: 1, id: id("ak"), type: "ack", msg_id: f.msg_id });
    await settled(first.d, ref);
    await settles.drain(m.userId, 1);
    expect(await targetState(art, "c1")).toBe("delivered");

    await setClock(m.userId, t0 + 15_000);
    const second = await connectAgent(mach.token, namespace, ref, first.name);
    await settled(second.d, ref);
    expect(framesSeen(second.d).filter((x) => x.type === "deliver")).toEqual(
      [],
    );
  });

  it("replays a non-target notice (ack === null) sent into a half-open socket", async () => {
    const m = await member();
    const mach = await machine("Laptop", m.userId);
    const namespace = ns("ho");
    const ref = id("ref");
    const agentName = uniq("sam");
    const t0 = Date.now() + 10_000;
    await setClock(m.userId, t0);

    const first = await connectAgent(mach.token, namespace, ref, agentName);
    const art = uniq("art");
    await seedNoticeArtifact(art, m.userId);
    const hub = await hubOf(m.userId);
    const laterNotice: BusNotice = {
      id: newId(),
      kind: "ask_later",
      from: NOTICE_SENDER,
      artifactId: art,
      version: 1,
      url: `https://app.test/a/${art}`,
      to: { namespace, name: first.name },
      text: "Open Artifacts: this ask was put off.",
      coalesceKey: `${art}:c1:later`,
      threadId: "t1",
      commentId: "c1",
    };
    await hub.deliverNotice(laterNotice);
    const dropped = await waitFor(first.d, "deliver");

    await setClock(m.userId, t0 + 20_000);
    const second = await connectAgent(mach.token, namespace, ref, first.name);
    const replayed = await waitFor(second.d, "deliver");
    expect(replayed.body).toContain("this ask was put off.");
    expect(replayed.msg_id).not.toBe(dropped.msg_id);
    second.d.send({ v: 1, id: id("ak"), type: "ack", msg_id: replayed.msg_id });
    await settled(second.d, ref);
    expect(framesSeen(second.d).filter((x) => x.type === "error")).toEqual([]);
  });

  it("preserves a newer waiting notice for the same key and folds the unacked older target into it", async () => {
    const m = await member();
    const mach = await machine("Laptop", m.userId);
    const namespace = ns("ho");
    const ref = id("ref");
    const agentName = uniq("sam");
    const t0 = Date.now() + 10_000;
    await setClock(m.userId, t0);

    const first = await connectAgent(mach.token, namespace, ref, agentName);
    const art = uniq("art");
    await seedNoticeArtifact(art, m.userId);
    const sharedKey = `${art}:t1:comment`;
    await seedTarget(art, "c1", "k1");
    await seedTarget(art, "c2", "k2");

    const hub = await hubOf(m.userId);
    // First comment goes into the half-open socket (no ack).
    await hub.deliverNotice(
      mentionNotice(
        { namespace, name: first.name },
        art,
        "c1",
        "k1",
        "Open Artifacts: first comment.",
        sharedKey,
      ),
    );
    await waitFor(first.d, "deliver");

    // Second comment for the same key is queued in notices (e.g. delayed).
    const n2 = mentionNotice(
      { namespace, name: first.name },
      art,
      "c2",
      "k2",
      "Open Artifacts: second comment.",
      sharedKey,
    );
    n2.notBefore = t0 + 60_000;
    expect(await hub.deliverNotice(n2)).toBe("held");

    // Reconnect after n2 is due: requeue must keep n2's text and fold c1's ack.
    await setClock(m.userId, t0 + 120_000);
    const second = await connectAgent(mach.token, namespace, ref, first.name);
    const replayed = await waitFor(second.d, "deliver");
    expect(replayed.body).toContain("second comment.");
    expect(replayed.body).toContain("Plus 1 earlier comment on this page");

    const settles = trackSettles();
    second.d.send({ v: 1, id: id("ak"), type: "ack", msg_id: replayed.msg_id });
    await settled(second.d, ref);
    await settles.drain(m.userId, 2);
    expect(await targetState(art, "c1")).toBe("delivered");
    expect(await targetState(art, "c2")).toBe("delivered");
  });

  it("expires unacked notices past NOTICE_ACK_TTL_MS and does not replay after expiry", async () => {
    const m = await member();
    const mach = await machine("Laptop", m.userId);
    const namespace = ns("ho");
    const ref = id("ref");
    const agentName = uniq("sam");
    const t0 = Date.now() + 10_000;
    await setClock(m.userId, t0);

    const first = await connectAgent(mach.token, namespace, ref, agentName);
    const art = uniq("art");
    await seedNoticeArtifact(art, m.userId);
    await seedTarget(art, "c1", "k1");

    const hub = await hubOf(m.userId);
    await hub.deliverNotice(
      mentionNotice({ namespace, name: first.name }, art, "c1", "k1"),
    );
    await waitFor(first.d, "deliver");
    expect(await targetState(art, "c1")).toBe("queued");

    // Advance fake clock past NOTICE_ACK_TTL_MS without reconnecting.
    await setClock(m.userId, t0 + NOTICE_ACK_TTL_MS + 1_000);
    const settles = trackSettles();
    await runDurableObjectAlarm(hub);
    await settles.drain(m.userId, 1);
    expect(await targetState(art, "c1")).toBe("gone");

    // Reconnect after expiry: nothing to replay.
    const second = await connectAgent(mach.token, namespace, ref, first.name);
    await settled(second.d, ref);
    expect(framesSeen(second.d).filter((x) => x.type === "deliver")).toEqual(
      [],
    );
  });

  it("replays the newest body when two immediately-due same-key comments go unacked into a half-open socket", async () => {
    const m = await member();
    const mach = await machine("Laptop", m.userId);
    const namespace = ns("ho");
    const ref = id("ref");
    const agentName = uniq("sam");
    const t0 = Date.now() + 10_000;
    await setClock(m.userId, t0);

    const first = await connectAgent(mach.token, namespace, ref, agentName);
    const art = uniq("art");
    await seedNoticeArtifact(art, m.userId);
    const sharedKey = `${art}:t1:comment`;
    await seedTarget(art, "c1", "k1");
    await seedTarget(art, "c2", "k2");

    const hub = await hubOf(m.userId);
    // Both comments are immediately due and sent into the half-open socket with
    // neither acknowledged.
    expect(
      await hub.deliverNotice(
        mentionNotice(
          { namespace, name: first.name },
          art,
          "c1",
          "k1",
          "Open Artifacts: first comment.",
          sharedKey,
        ),
      ),
    ).toBe("held");
    await waitFor(first.d, "deliver");

    expect(
      await hub.deliverNotice(
        mentionNotice(
          { namespace, name: first.name },
          art,
          "c2",
          "k2",
          "Open Artifacts: second comment.",
          sharedKey,
        ),
      ),
    ).toBe("held");
    await waitFor(first.d, "deliver");

    expect(await targetState(art, "c1")).toBe("queued");
    expect(await targetState(art, "c2")).toBe("queued");

    await setClock(m.userId, t0 + 30_000);
    const second = await connectAgent(mach.token, namespace, ref, first.name);
    const replayed = await waitFor(second.d, "deliver");
    // Newest comment supplies the body; older one is folded into the count.
    expect(replayed.body).toContain("second comment.");
    expect(replayed.body).not.toContain("first comment.");
    expect(replayed.body).toContain("Plus 1 earlier comment on this page");

    // Both targets remain queued until the replayed notice is acknowledged.
    expect(await targetState(art, "c1")).toBe("queued");
    expect(await targetState(art, "c2")).toBe("queued");

    const settles = trackSettles();
    second.d.send({ v: 1, id: id("ak"), type: "ack", msg_id: replayed.msg_id });
    await settled(second.d, ref);
    await settles.drain(m.userId, 2);
    expect(await targetState(art, "c1")).toBe("delivered");
    expect(await targetState(art, "c2")).toBe("delivered");
  });

  it("does not fold an unacked replay into a parked notice pinned to a different recipient identity (#2238)", async () => {
    const m = await member();
    const mach = await machine("Laptop", m.userId);
    const namespace = ns("ho");
    const ref1 = id("ref");
    const agentName = uniq("sam");
    const t0 = Date.now() + 10_000;
    await setClock(m.userId, t0);

    const first = await connectAgent(mach.token, namespace, ref1, agentName);
    const id1 = newId();
    const id2 = newId();
    await inHub(m.userId, (_i, st) => {
      st.storage.sql.exec(
        "update agents set identity_id = ? where native_ref = ?",
        id1,
        ref1,
      );
    });

    const art = uniq("art");
    await seedNoticeArtifact(art, m.userId);
    const sharedKey = `${art}:t1:comment`;
    await seedTarget(art, "c1", "k1");
    await seedTarget(art, "c2", "k2");

    const hub = await hubOf(m.userId);
    // c1 is pinned to holder 1 (id1) and goes into the half-open socket (no ack).
    const n1: BusNotice = {
      ...mentionNotice(
        { namespace, name: first.name },
        art,
        "c1",
        "k1",
        "Open Artifacts: for holder 1.",
        sharedKey,
      ),
      toIdentity: id1,
    };
    expect(await hub.deliverNotice(n1)).toBe("held");
    await waitFor(first.d, "deliver");

    // A second holder (id2) takes over the address while holder 1 is dead, and
    // has a parked notice c2 pinned to id2 on the same (to_ns, to_lname, ckey).
    const ref2 = id("ref");
    await inHub(m.userId, (_i, st) => {
      st.storage.sql.exec(
        "update agents set live = 0 where native_ref = ?",
        ref1,
      );
      st.storage.sql.exec(
        `insert into agents (id, org_id, machine_id, native_ref, name, kind, namespace, global, live, updated_at, identity_id)
         values (?, 'owner', ?, ?, ?, 'claude-code', ?, 0, 0, ?, ?)`,
        newId(),
        mach.id,
        ref2,
        first.name,
        namespace,
        t0,
        id2,
      );
      st.storage.sql.exec(
        `insert into notices
           (to_ns, to_lname, ckey, id, text, not_before, expires_at, parked, ack, fold_n, fold_ref, fold_acks, to_identity, meta)
         values (?, ?, ?, ?, ?, ?, ?, 1, ?, 0, null, null, ?, null)`,
        namespace,
        first.name.toLowerCase(),
        sharedKey,
        newId(),
        "Open Artifacts: for holder 2.",
        t0,
        t0 + NOTICE_ACK_TTL_MS,
        JSON.stringify({ a: art, c: "c2", k: "mention", key: "k2" }),
        id2,
      );
    });

    // Reconnect replaces the half-open socket, running #requeueUnackedNotices.
    // Holder 1's unacked c1 must settle gone and NOT fold into holder 2's c2.
    await setClock(m.userId, t0 + 30_000);
    const settles = trackSettles();
    const second = await daemon(mach.token);
    second.send({ ...plainHello(id("h")), caps: ACK_CAPS } as never);
    await waitFor(second, "hello_ok");
    second.send(up(id("u"), ref2, first.name, namespace));
    await waitFor(second, "agent_ok");

    const replayed = await waitFor(second, "deliver");
    expect(replayed.body).toContain("for holder 2.");
    expect(replayed.body).not.toContain("1 earlier comment");

    // Holder 1's target settled gone on identity mismatch; acking holder 2's
    // notice must deliver c2 without ever marking c1 delivered.
    second.send({ v: 1, id: id("ak"), type: "ack", msg_id: replayed.msg_id });
    await settled(second, ref2);
    await settles.drain(m.userId, 2);
    expect(await targetState(art, "c1")).toBe("gone");
    expect(await targetState(art, "c2")).toBe("delivered");
  });
});
