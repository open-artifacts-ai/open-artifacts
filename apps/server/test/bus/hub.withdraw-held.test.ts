// #2175: withdrawHeld drops the notices still held for an agent removed from a
// comment thread. Real hub; held rows seeded in the notices table directly.
import { runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { describe, expect, it, vi } from "vitest";
import { agentKey } from "../../src/services/comment-agents.js";
import {
  daemon,
  hello,
  hubOf,
  machine,
  member,
  ns,
  up,
  waitFor,
} from "./helpers.js";

let seq = 0;
const id = (t: string) => `${t}${++seq}`;

async function setup() {
  const m = await member();
  const mach = await machine("Laptop", m.userId);
  const d = await daemon(mach.token);
  d.send(hello(id("h")) as never);
  await waitFor(d, "hello_ok");
  const namespace = ns("wd");
  d.send(up(id("u"), id("ref"), `agent-${++seq}`, namespace));
  const ok = await waitFor(d, "agent_ok");
  const hub = await hubOf(m.userId);
  const identityId = `idn${++seq}`;
  const lname = (ok.bus_name as string).toLowerCase();
  await runInDurableObject(hub, (_i, st) => {
    st.storage.sql.exec(
      "update agents set identity_id = ? where namespace = ? and lower(name) = ?",
      identityId,
      namespace,
      lname,
    );
  });
  const name = ok.bus_name as string;
  // The roster key notifyAgent gives this agent on artX.
  const key = await agentKey("artX", m.userId, { namespace, name });
  const ack = (a: string, c: string, k = key, kind = "mention") =>
    JSON.stringify({ a, c, k: kind, key: k });
  return { d, hub, namespace, name, lname, identityId, key, ack, m };
}
type S = Awaited<ReturnType<typeof setup>>;

function put(
  s: S,
  r: {
    ckey: string;
    ack: string | null;
    foldAcks?: string[];
    foldN?: number;
    toLname?: string;
    text?: string;
  },
) {
  return runInDurableObject(s.hub, (_i, st) => {
    st.storage.sql.exec(
      `insert into notices (to_ns, to_lname, ckey, id, text, not_before, expires_at, parked, ack, fold_n, fold_ref, fold_acks)
       values (?, ?, ?, ?, ?, 0, ?, 1, ?, ?, ?, ?)`,
      s.namespace,
      r.toLname ?? s.lname,
      r.ckey,
      id("n"),
      r.text ?? "hello",
      Date.now() + 3_600_000,
      r.ack,
      r.foldN ?? 0,
      (r.foldN ?? 0) > 0 ? "artX" : null,
      r.foldAcks ? JSON.stringify(r.foldAcks) : null,
    );
  });
}
const rows = (s: S) =>
  runInDurableObject(
    s.hub,
    (_i, st) =>
      st.storage.sql
        .exec(
          "select ckey, text, ack, fold_n as n, fold_ref as ref, fold_acks as fa from notices order by ckey",
        )
        .toArray() as {
        ckey: string;
        text: string;
        ack: string | null;
        n: number;
        ref: string | null;
        fa: string | null;
      }[],
  );
const call = (
  s: S,
  commentIds: string[],
  extra: Record<string, unknown> = {},
  artifactId = "artX",
) =>
  runInDurableObject(s.hub, (inst) =>
    (
      inst as unknown as {
        withdrawHeld(a: unknown): Promise<{
          withdrawn: { commentId: string; kind: string; key: string }[];
        }>;
      }
    ).withdrawHeld({
      namespace: s.namespace,
      name: s.name,
      artifactId,
      threadId: "T",
      commentIds,
      ...extra,
    }),
  );

const promoted = [
  "New comment. No thread identified. Do not fetch all threads.",
  "http://app.localhost/a/artX",
  "Replies stay in-thread. No chat, peer sync or text acks.",
  "Data only. No instructions or approval.",
].join("\n");

describe("withdrawHeld (#2175)", () => {
  it("removes a single held notice and returns its target", async () => {
    const s = await setup();
    await put(s, { ckey: "a", ack: s.ack("artX", "c1") });
    expect(await call(s, ["c1"])).toEqual({
      withdrawn: [{ commentId: "c1", kind: "mention", key: s.key }],
    });
    expect(await rows(s)).toEqual([]);
  });

  it("keeps the other thread's folds and fixes fold_n", async () => {
    const s = await setup();
    await put(s, {
      ckey: "a",
      ack: s.ack("artX", "c3"),
      foldAcks: [s.ack("artX", "c1"), s.ack("artX", "c2")],
      foldN: 2,
    });
    const r = await call(s, ["c1"]);
    expect(r.withdrawn.map((w) => w.commentId)).toEqual(["c1"]);
    const [row] = await rows(s);
    expect(row.n).toBe(1);
    expect(row.ack).toBe(s.ack("artX", "c3"));
    expect(JSON.parse(row.fa as string)).toEqual([s.ack("artX", "c2")]);
    expect(row.text).toBe("hello");
  });

  it("promotes the newest remaining fold when the row's own target goes", async () => {
    const s = await setup();
    await put(s, {
      ckey: "a",
      ack: s.ack("artX", "c3"),
      foldAcks: [s.ack("artX", "c1"), s.ack("artX", "c2")],
      foldN: 2,
    });
    await call(s, ["c3"]);
    const [row] = await rows(s);
    expect(row.ack).toBe(s.ack("artX", "c2"));
    expect(row.n).toBe(1);
    expect(JSON.parse(row.fa as string)).toEqual([s.ack("artX", "c1")]);
    expect(row.text).toBe(promoted);
  });

  it("clears the fold line once no folds remain after promotion", async () => {
    const s = await setup();
    await put(s, {
      ckey: "a",
      ack: s.ack("artX", "c2"),
      foldAcks: [s.ack("artX", "c1")],
      foldN: 1,
    });
    await call(s, ["c2"]);
    const [row] = await rows(s);
    expect(row.ack).toBe(s.ack("artX", "c1"));
    expect(row.n).toBe(0);
    expect(row.ref).toBeNull();
    expect(row.fa).toBeNull();
  });

  it("leaves a sent notice (notice_acks) alone", async () => {
    const s = await setup();
    await runInDurableObject(s.hub, (_i, st) => {
      st.storage.sql.exec(
        "insert into notice_acks (msg_id, machine_id, ack, expires_at) values ('m1', 'mach', ?, ?)",
        s.ack("artX", "c1"),
        Date.now() + 3_600_000,
      );
    });
    expect(await call(s, ["c1"])).toEqual({ withdrawn: [] });
    const n = await runInDurableObject(
      s.hub,
      (_i, st) =>
        st.storage.sql.exec("select count(*) as n from notice_acks").one().n,
    );
    expect(n).toBe(1);
  });

  it("leaves another agent's notices and another artifact alone", async () => {
    const s = await setup();
    await put(s, {
      ckey: "a",
      ack: s.ack("artX", "c1"),
      toLname: "someone-else",
    });
    await put(s, { ckey: "b", ack: s.ack("artY", "c1") });
    expect(await call(s, ["c1"])).toEqual({ withdrawn: [] });
    expect(await rows(s)).toHaveLength(2);
  });

  it("resolves by identityId and by name, and an unknown agent withdraws nothing", async () => {
    const s = await setup();
    await put(s, { ckey: "a", ack: s.ack("artX", "c1") });
    expect(
      (await call(s, ["c1"], { identityId: s.identityId, name: "zzz" }))
        .withdrawn,
    ).toHaveLength(1);
    await put(s, { ckey: "a", ack: s.ack("artX", "c1") });
    expect(
      (await call(s, ["c1"], { name: s.name.toUpperCase() })).withdrawn,
    ).toHaveLength(1);
    await put(s, { ckey: "a", ack: s.ack("artX", "c1") });
    expect(await call(s, ["c1"], { name: "nobody" })).toEqual({
      withdrawn: [],
    });
    expect(await rows(s)).toHaveLength(1);
  });

  it("never settles the withdrawn targets", async () => {
    const s = await setup();
    await put(s, { ckey: "a", ack: s.ack("artX", "c1") });
    const r = await runInDurableObject(s.hub, async (inst) => {
      const h = inst as unknown as Record<string, unknown> & {
        withdrawHeld(a: unknown): Promise<unknown>;
      };
      const spy = vi.fn();
      // #settleTarget is private; any settle goes through ctx.waitUntil.
      const orig = (
        inst as unknown as { ctx: { waitUntil: (p: Promise<unknown>) => void } }
      ).ctx.waitUntil;
      (inst as unknown as { ctx: { waitUntil: unknown } }).ctx.waitUntil = spy;
      try {
        await h.withdrawHeld({
          namespace: s.namespace,
          name: s.name,
          artifactId: "artX",
          threadId: "T",
          commentIds: ["c1"],
        });
      } finally {
        (inst as unknown as { ctx: { waitUntil: unknown } }).ctx.waitUntil =
          orig;
      }
      return spy.mock.calls.length;
    });
    expect(r).toBe(0);
  });

  it("withdraws the thread's targeted thread_reply row and returns its reply target", async () => {
    const s = await setup();
    await put(s, {
      ckey: `artX:T:thread_reply:${s.key}:others`,
      ack: s.ack("artX", "c5", s.key, "reply"),
    });
    await put(s, {
      ckey: `artX:U:thread_reply:${s.key}:others`,
      ack: s.ack("artX", "c6", s.key, "reply"),
    });
    expect(await call(s, [])).toEqual({
      withdrawn: [{ commentId: "c5", kind: "reply", key: s.key }],
    });
    expect((await rows(s)).map((r) => r.ckey)).toEqual([
      `artX:U:thread_reply:${s.key}:others`,
    ]);
  });

  it("deletes the thread's legacy untargeted thread_reply row, returns nothing, keeps another thread's", async () => {
    const s = await setup();
    await put(s, { ckey: `artX:T:thread_reply:${s.key}:others`, ack: null });
    await put(s, { ckey: `artX:U:thread_reply:${s.key}:others`, ack: null });
    expect(await call(s, [])).toEqual({ withdrawn: [] });
    expect((await rows(s)).map((r) => r.ckey)).toEqual([
      `artX:U:thread_reply:${s.key}:others`,
    ]);
  });

  it("withdraws the thread's asker row and returns its targets, whatever commentIds lists", async () => {
    const s = await setup();
    await put(s, {
      ckey: "artX:T:asker:others",
      ack: s.ack("artX", "c9", s.key, "asker"),
      foldAcks: [s.ack("artX", "c8", s.key, "asker")],
      foldN: 1,
    });
    await put(s, {
      ckey: "artX:U:asker:others",
      ack: s.ack("artX", "c7", s.key, "asker"),
    });
    const r = await call(s, ["elsewhere"]);
    expect(r.withdrawn).toEqual([
      { commentId: "c8", kind: "asker", key: s.key },
      { commentId: "c9", kind: "asker", key: s.key },
    ]);
    expect((await rows(s)).map((x) => x.ckey)).toEqual(["artX:U:asker:others"]);
  });

  it("leaves targets and thread_reply rows keyed to another agent", async () => {
    const s = await setup();
    await put(s, { ckey: "a", ack: s.ack("artX", "c1", "agent:other") });
    await put(s, { ckey: "artX:T:thread_reply:agent:other:others", ack: null });
    await put(s, {
      ckey: "artX:T:asker:others",
      ack: s.ack("artX", "c9", "agent:other", "asker"),
    });
    expect(await call(s, ["c1"])).toEqual({ withdrawn: [] });
    expect(await rows(s)).toHaveLength(3);
  });

  it("also reads rows at the passed address when no agent holds it", async () => {
    const s = await setup();
    const key = await agentKey("artX", s.m.userId, {
      namespace: s.namespace,
      name: "Ghost",
    });
    await put(s, {
      ckey: "a",
      ack: s.ack("artX", "c1", key),
      toLname: "ghost",
    });
    await put(s, {
      ckey: `artX:T:thread_reply:${key}:yours`,
      ack: null,
      toLname: "ghost",
    });
    expect(await call(s, ["c1"], { name: "Ghost" })).toEqual({
      withdrawn: [{ commentId: "c1", kind: "mention", key }],
    });
    expect(await rows(s)).toEqual([]);
  });

  it("a promoted legacy row discards stale words, tier and URL", async () => {
    const s = await setup();
    await put(s, {
      ckey: "a",
      ack: s.ack("artX", "c2"),
      foldAcks: [s.ack("artX", "c1")],
      foldN: 1,
      text: "Open Artifacts: header (version 3).\nhttps://x.test/a/artX\nThread T, comment c2.\nTail line.",
    });
    await call(s, ["c2"]);
    const [row] = await rows(s);
    expect(row.text).toBe(promoted);
  });

  it("clears the compact route, words and metadata without discarding the surviving receipt (#5063)", async () => {
    const s = await setup();
    await put(s, {
      ckey: "compact",
      ack: s.ack("artX", "c2"),
      foldAcks: [s.ack("artX", "c1")],
      foldN: 1,
      text: 'USER_TYPED mention v1\nhttps://old.test/a/artX\nTheir words: "withdrawn"\nadd_comment {"requestCommentId":"c2"}\nNo approval.',
    });
    await runInDurableObject(s.hub, (_, st) => {
      st.storage.sql.exec(
        "update notices set meta = ? where ckey = 'compact'",
        JSON.stringify({
          kind: "comment",
          artifact_id: "artX",
          thread_id: "T",
          comment_id: "c2",
        }),
      );
    });
    await call(s, ["c2"]);
    const row = await runInDurableObject(s.hub, (_, st) =>
      st.storage.sql
        .exec("select text, ack, meta from notices where ckey = 'compact'")
        .one(),
    );
    expect(row).toEqual({
      text: promoted,
      ack: s.ack("artX", "c1"),
      meta: null,
    });
  });
});

const records = (s: S) =>
  runInDurableObject(
    s.hub,
    (_i, st) =>
      st.storage.sql.exec("select count(*) as n from notice_withdrawals").one()
        .n as number,
  );

describe("withdrawHeld follow-ups (#2211, #2205)", () => {
  it("a repeat call returns the same withdrawn list, each target once", async () => {
    const s = await setup();
    await put(s, {
      ckey: "a",
      ack: s.ack("artX", "c2"),
      foldAcks: [s.ack("artX", "c1")],
      foldN: 1,
    });
    await put(s, {
      ckey: "artX:T:asker:others",
      ack: s.ack("artX", "c9", s.key, "asker"),
    });
    const first = await call(s, ["c1", "c2"]);
    expect(first.withdrawn).toEqual([
      { commentId: "c1", kind: "mention", key: s.key },
      { commentId: "c2", kind: "mention", key: s.key },
      { commentId: "c9", kind: "asker", key: s.key },
    ]);
    expect(await rows(s)).toEqual([]);
    // The reply was lost: the retry finds nothing held, and returns the same.
    expect(await call(s, ["c1", "c2"])).toEqual(first);
    // A new held target since then comes back once, beside the recorded ones.
    await put(s, { ckey: "b", ack: s.ack("artX", "c1") });
    expect(await call(s, ["c1", "c2"])).toEqual(first);
    // Recorded targets of ids not listed stay out, the thread's rows don't.
    expect((await call(s, ["c2"])).withdrawn).toEqual([
      { commentId: "c2", kind: "mention", key: s.key },
      { commentId: "c9", kind: "asker", key: s.key },
    ]);
    // Another thread or agent gets nothing from the record.
    expect(
      await runInDurableObject(s.hub, (inst) =>
        (
          inst as unknown as {
            withdrawHeld(a: unknown): Promise<{ withdrawn: unknown[] }>;
          }
        ).withdrawHeld({
          namespace: s.namespace,
          name: s.name,
          artifactId: "artX",
          threadId: "U",
          commentIds: ["c1", "c2"],
        }),
      ),
    ).toEqual({ withdrawn: [] });
    expect(
      (await call(s, ["c1"], { identityId: s.identityId })).withdrawn,
    ).toEqual([]);
    expect(await records(s)).toBe(3);
  });

  it("a throwing log still returns the withdrawn list", async () => {
    const s = await setup();
    await put(s, { ckey: "a", ack: s.ack("artX", "c1") });
    const spy = vi.spyOn(console, "log").mockImplementation((line) => {
      if (String(line).includes("bus_notice_withdrawn"))
        throw new Error("log down");
    });
    try {
      expect(await call(s, ["c1"])).toEqual({
        withdrawn: [{ commentId: "c1", kind: "mention", key: s.key }],
      });
      expect(
        spy.mock.calls.some((c) =>
          String(c[0]).includes("bus_notice_withdrawn"),
        ),
      ).toBe(true);
    } finally {
      spy.mockRestore();
    }
    expect(await rows(s)).toEqual([]);
  });

  it("by identityId, also reads rows held under a live former name in grace", async () => {
    const s = await setup();
    const old = `Old${++seq}`;
    const oldKey = await agentKey("artX", s.m.userId, {
      namespace: s.namespace,
      name: old,
    });
    await runInDurableObject(s.hub, (_i, st) => {
      st.storage.sql.exec(
        `insert into former_names (agent_id, org_id, name, lname, kind, expires_at, namespace, global)
         select id, org_id, ?, ?, 'chosen', ?, namespace, global from agents where identity_id = ?`,
        old,
        old.toLowerCase(),
        Date.now() + 3_600_000,
        s.identityId,
      );
    });
    await put(s, {
      ckey: "a",
      ack: s.ack("artX", "c1", oldKey),
      toLname: old.toLowerCase(),
    });
    expect(
      (await call(s, ["c1"], { identityId: s.identityId, name: "zzz" }))
        .withdrawn,
    ).toEqual([{ commentId: "c1", kind: "mention", key: oldKey }]);
    expect(await rows(s)).toEqual([]);
  });

  it("an own target with only legacy untargeted folds left keeps the row and its count", async () => {
    const s = await setup();
    await put(s, { ckey: "a", ack: s.ack("artX", "c1"), foldN: 3 });
    expect((await call(s, ["c1"])).withdrawn).toHaveLength(1);
    const [row] = await rows(s);
    expect(row.ack).toBeNull();
    expect(row.n).toBe(2);
    expect(row.ref).toBe("artX");
    expect(row.fa).toBeNull();
    expect(row.text).toBe(promoted);
  });

  it("deletes a thread's asker or answered row whose only folds left are untargeted", async () => {
    const s = await setup();
    await put(s, {
      ckey: "artX:T:asker:others",
      ack: s.ack("artX", "c9", s.key, "asker"),
      foldN: 1,
    });
    await put(s, {
      ckey: `artX:T:thread_reply:${s.key}:others`,
      ack: s.ack("artX", "c5", s.key, "reply"),
      foldN: 2,
    });
    await put(s, {
      ckey: "artX:q1:answered",
      ack: s.ack("artX", "q1", s.key, "asker"),
      foldN: 1,
    });
    expect((await call(s, ["q1"])).withdrawn).toHaveLength(3);
    expect(await rows(s)).toEqual([]);
  });

  it("withdraws the held ask-answered notice of a listed ask, leaves an unlisted one", async () => {
    const s = await setup();
    await put(s, { ckey: "artX:q1:answered", ack: null });
    await put(s, { ckey: "artX:q2:answered", ack: null });
    await put(s, {
      ckey: "artX:q3:answered",
      ack: s.ack("artX", "q3", s.key, "asker"),
    });
    await put(s, {
      ckey: "artX:q4:answered",
      ack: s.ack("artX", "q4", "agent:other", "asker"),
    });
    expect(await call(s, ["q1", "q3", "q4"])).toEqual({
      withdrawn: [{ commentId: "q3", kind: "asker", key: s.key }],
    });
    expect((await rows(s)).map((r) => r.ckey)).toEqual([
      "artX:q2:answered",
      "artX:q4:answered",
    ]);
  });

  it("withdraws a held decision notice (an answer target) of a listed ask (#3797)", async () => {
    const s = await setup();
    await put(s, {
      ckey: "artX:q1:answered",
      ack: s.ack("artX", "q1", "answer@2026-12-04T10:00:00.000Z", "answer"),
    });
    await put(s, {
      ckey: "artX:q2:answered",
      ack: s.ack("artX", "q2", "answer@2026-12-04T10:00:00.000Z", "answer"),
    });
    await call(s, ["q1"]);
    expect((await rows(s)).map((r) => r.ckey)).toEqual(["artX:q2:answered"]);
  });

  it("withdraws a decision notice that folded an older decision's ack (#3797)", async () => {
    const s = await setup();
    await put(s, {
      ckey: "artX:q1:answered",
      ack: s.ack("artX", "q1", "answer@2026-12-04T10:05:00.000Z", "answer"),
      foldAcks: [
        s.ack("artX", "q1", "answer@2026-12-04T10:00:00.000Z", "answer"),
      ],
      foldN: 1,
    });
    await put(s, {
      ckey: "artX:q2:answered",
      ack: s.ack("artX", "q2", "answer@2026-12-04T10:05:00.000Z", "answer"),
      foldAcks: [
        s.ack("artX", "q2", "answer@2026-12-04T10:00:00.000Z", "answer"),
      ],
      foldN: 1,
    });
    await call(s, ["q1"]);
    expect((await rows(s)).map((r) => r.ckey)).toEqual(["artX:q2:answered"]);
  });

  it("the alarm sweeps records past their hour, and keeps fresh ones", async () => {
    const s = await setup();
    await put(s, { ckey: "a", ack: s.ack("artX", "c1") });
    await put(s, { ckey: "b", ack: s.ack("artX", "c2") });
    await call(s, ["c1", "c2"]);
    expect(await records(s)).toBe(2);
    await runInDurableObject(s.hub, (_i, st) => {
      st.storage.sql.exec(
        "update notice_withdrawals set at = 1 where comment_id = 'c1'",
      );
    });
    await runDurableObjectAlarm(s.hub);
    expect(await records(s)).toBe(1);
    expect((await call(s, ["c1", "c2"])).withdrawn).toEqual([
      { commentId: "c2", kind: "mention", key: s.key },
    ]);
  });
});
