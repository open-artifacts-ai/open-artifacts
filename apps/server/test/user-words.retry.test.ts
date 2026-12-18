import {
  evictDurableObject,
  runDurableObjectAlarm,
  runInDurableObject,
} from "cloudflare:test";
import { env } from "cloudflare:workers";
import { newId } from "@oa/shared";
import { beforeAll, expect, it, vi } from "vitest";
import { callerOf } from "../src/auth/authz.js";
import type { Env } from "../src/env.js";
import type { NewExtras } from "../src/runtime/comments-store.js";
import { INDEX_DELAY_MS } from "../src/runtime/do.js";
import {
  backfillUserWords,
  listUserDecisions,
} from "../src/services/user-words.js";
import { getUser } from "../src/services/users.js";
import { login } from "./helpers.js";

const E = env as unknown as Env;
let userId: string;
beforeAll(async () => {
  userId = (await login(`retry-${newId()}@x.com`)).userId;
});
const stub = (id: string) => E.ARTIFACT_RUNTIME.getByName(id);
const actor = () =>
  ({ kind: "user", ref: userId, typed: true, typedHere: true }) as const;
async function page(id = newId()) {
  await E.DB.prepare(
    "insert into artifacts (id,owner_id,title,format,visibility,comments,created_at,updated_at) values (?,?,'Retry fixture','html','private',1,1,1)",
  )
    .bind(id, userId)
    .run();
  return id;
}
const add = (id: string, body: string, extras?: NewExtras) =>
  stub(id).commentsAdd({
    actor: actor(),
    anchor: { kind: "note" },
    rate: userId,
    version: 1,
    body,
    extras,
  });
async function find(id: string, q: string) {
  const member = await getUser(E, userId);
  if (!member) throw new Error("Missing test user");
  return (
    await listUserDecisions(E, callerOf(member), null, { artifactId: id, q })
  ).entries.map((row) => row.text);
}

it("replays an interrupted D1 replacement on a cold alarm without another edit", async () => {
  const id = await page();
  const thread = await add(id, "original");
  const commentId = thread.comments[0]!.id;
  expect(await runDurableObjectAlarm(stub(id))).toBe(false);
  // Fail the insert after the delete in the D1 batch. Its rollback preserves the old keywords.
  await E.DB.prepare(
    "create trigger interrupt_words before insert on user_words when new.text='replacement' begin select raise(abort,'interrupted'); end",
  ).run();
  try {
    await runInDurableObject(stub(id), async (runtime, state) => {
      // Consume the pre-commit wake so the failed D1 flush must re-arm it.
      const setAlarm = state.storage.setAlarm.bind(state.storage);
      const alarm = vi
        .spyOn(state.storage, "setAlarm")
        .mockImplementationOnce(async (due) => {
          await setAlarm(due);
          await state.storage.deleteAlarm();
        });
      try {
        await runtime.commentsEdit({
          threadId: thread.id,
          commentId,
          by: actor(),
          typed: true,
          body: "replacement",
        });
        expect(await state.storage.getAlarm()).toBe(
          state.storage.kv.get<{ due: number }>("wordsRetry")?.due,
        );
      } finally {
        alarm.mockRestore();
      }
    });
    expect((await stub(id).commentsGet(thread.id)).comments[0]?.body).toBe(
      "replacement",
    );
    expect(await find(id, "original")).toEqual(["original"]);
    expect(await find(id, "replacement")).toEqual([]);
    await runInDurableObject(stub(id), async (_i, s) => {
      expect(
        s.storage.sql.exec("select comment_id from dirty_words").toArray(),
      ).toEqual([{ comment_id: commentId }]);
      expect(await s.storage.getAlarm()).not.toBeNull();
    });
  } finally {
    await E.DB.prepare("drop trigger interrupt_words").run();
  }
  await evictDurableObject(stub(id));
  const ns = E.ARTIFACT_RUNTIME;
  const cold = ns.get(ns.idFromString(ns.idFromName(id).toString()));
  expect(await runDurableObjectAlarm(cold)).toBe(true);
  expect(await find(id, "original")).toEqual([]);
  expect(await find(id, "replacement")).toEqual(["replacement"]);
  expect(
    await runInDurableObject(cold, (_i, s) =>
      s.storage.sql.exec("select * from dirty_words").toArray(),
    ),
  ).toEqual([]);
  expect(await runDurableObjectAlarm(cold)).toBe(false);
});

it("keeps the retry through an alarm before commit and an interruption after commit", async () => {
  const id = await page();
  const thread = await add(id, "before");
  await runInDurableObject(stub(id), async (runtime, state) => {
    await state.storage.deleteAlarm();
    const setAlarm = state.storage.setAlarm.bind(state.storage);
    const preparing = vi
      .spyOn(state.storage, "setAlarm")
      .mockImplementationOnce(async (due) => {
        await setAlarm(due);
        expect(
          state.storage.sql.exec("select * from dirty_words").toArray(),
        ).toEqual([]);
        await runtime.alarm();
        expect(await state.storage.getAlarm()).toBe(Number(due));
      });
    // The edit broadcasts after commit. Let the alarm read sockets normally.
    const sockets = vi.spyOn(state, "getWebSockets").mockImplementation(() => {
      if (state.storage.sql.exec("select 1 from dirty_words").toArray().length)
        throw new Error("request interrupted");
      return [];
    });
    try {
      await expect(
        runtime.commentsEdit({
          threadId: thread.id,
          commentId: thread.comments[0]!.id,
          by: actor(),
          typed: true,
          body: "after",
        }),
      ).rejects.toThrow("request interrupted");
    } finally {
      preparing.mockRestore();
      sockets.mockRestore();
    }
  });
  expect(await find(id, "before")).toEqual(["before"]);
  await evictDurableObject(stub(id));
  expect(await runDurableObjectAlarm(stub(id))).toBe(true);
  expect(await find(id, "before")).toEqual([]);
  expect(await find(id, "after")).toEqual(["after"]);
});

it("parks legacy dirty rows on an unnamed cold alarm until named backfill", async () => {
  const id = await page();
  const t = await add(id, "legacy");
  await runInDurableObject(stub(id), async (_i, s) => {
    s.storage.kv.delete("wordsArtifactId");
    s.storage.sql.exec(
      "insert into dirty_words values (?, ?)",
      t.comments[0]!.id,
      t.id,
    );
    await s.storage.setAlarm(Date.now() + 60_000);
  });
  await evictDurableObject(stub(id));
  const ns = E.ARTIFACT_RUNTIME;
  const cold = ns.get(ns.idFromString(ns.idFromName(id).toString()));
  await runInDurableObject(cold, async (i, s) => {
    // The test runner can retain the original name even on an idFromString stub.
    const unnamed = vi.spyOn(s, "id", "get").mockReturnValue(ns.newUniqueId());
    try {
      await s.storage.deleteAlarm();
      await i.alarm();
    } finally {
      unnamed.mockRestore();
    }
    expect(
      s.storage.sql.exec("select * from dirty_words").toArray(),
    ).toHaveLength(1);
    expect(await s.storage.getAlarm()).toBeNull();
  });
  await evictDurableObject(cold);
  await stub(id).backfillWords(100);
  await runInDurableObject(stub(id), async (_i, s) => {
    expect(s.storage.sql.exec("select * from dirty_words").toArray()).toEqual(
      [],
    );
    expect(await s.storage.getAlarm()).toBeNull();
  });
});

it("backs off across eviction, parks persistent failures, and resumes on named backfill", async () => {
  const id = await page();
  await E.DB.prepare(
    "create trigger fail_retry before insert on user_words when new.text='stalled' begin select raise(abort,'unavailable'); end",
  ).run();
  try {
    await add(id, "stalled");
    for (const delay of [60_000, 120_000, 240_000, 480_000, null]) {
      await evictDurableObject(stub(id));
      const due = await runInDurableObject(stub(id), async (i, s) => {
        const deadline = await s.storage.getAlarm();
        if (deadline === null) throw new Error("Missing retry alarm");
        i.now = () => deadline;
        return deadline;
      });
      expect(await runDurableObjectAlarm(stub(id))).toBe(true);
      await runInDurableObject(stub(id), async (i, s) => {
        const next = delay === null ? null : due + delay;
        expect(await s.storage.getAlarm()).toBe(next);
        // An unrelated wake before the deadline (or after exhaustion) spends no attempt.
        await i.alarm();
        expect(await s.storage.getAlarm()).toBe(next);
        expect(
          s.storage.sql.exec("select * from dirty_words").toArray(),
        ).toHaveLength(1);
      });
    }
  } finally {
    await E.DB.prepare("drop trigger fail_retry").run();
  }
  await stub(id).backfillWords(100);
  expect(await find(id, "stalled")).toEqual(["stalled"]);
  expect(await runDurableObjectAlarm(stub(id))).toBe(false);
});

it("resets the failure budget when an alarm drains a batch with more rows pending", async () => {
  const id = await page();
  await add(id, "healthy");
  await runInDurableObject(stub(id), async (i, s) => {
    const now = Date.now();
    i.now = () => now;
    s.storage.sql.exec(
      "with recursive n(x) as (values(1) union all select x+1 from n where x<21) insert into dirty_words select x,'removed' from n",
    );
    s.storage.kv.put("wordsRetry", { failures: 4, due: now });
    await i.alarm();
    expect(
      s.storage.sql.exec("select * from dirty_words").toArray(),
    ).toHaveLength(1);
    expect(s.storage.kv.get("wordsRetry")).toEqual({
      failures: 0,
      due: now + 60_000,
    });
    expect(await s.storage.getAlarm()).toBe(now + 60_000);
  });
  expect(await runDurableObjectAlarm(stub(id))).toBe(true);
  expect(await runDurableObjectAlarm(stub(id))).toBe(false);
});

it("keeps a mutation's original deadline when an in-flight index job finishes", async () => {
  const id = await page();
  const t = await add(id, "before");
  await runInDurableObject(stub(id), async (i, s) => {
    const now = Date.now();
    i.now = () => now - INDEX_DELAY_MS;
    await i.scheduleIndex(id, 1);
    i.now = () => now;
    s.storage.sql.exec(
      "insert into held_retry (id, due, attempts, since) values (1, ?, 0, 0)",
      now + 600_000,
    );
    i.indexer = async () => {
      const broadcast = vi
        .spyOn(s, "getWebSockets")
        .mockImplementationOnce(() => {
          throw new Error("interrupted after commit");
        });
      try {
        await expect(
          i.commentsEdit({
            threadId: t.id,
            commentId: t.comments[0]!.id,
            by: actor(),
            typed: true,
            body: "concurrent",
          }),
        ).rejects.toThrow("interrupted after commit");
      } finally {
        broadcast.mockRestore();
      }
      i.now = () => now + 10_000;
    };
    await s.storage.deleteAlarm();
    await i.alarm();
    expect(await s.storage.getAlarm()).toBe(now + 60_000);
  });
  expect(await runDurableObjectAlarm(stub(id))).toBe(true);
  expect(await find(id, "concurrent")).toEqual(["concurrent"]);
});

it("updates keyword matches across held, releasing, allowed, re-held and unheld states", async () => {
  const id = await page();
  const agent = {
    key: "target",
    owner: userId,
    name: "agent",
    namespace: "test",
  };
  const thread = await add(id, "saffron", {
    held: [{ agent, way: "mention" }],
  });
  const ref = { threadId: thread.id, commentId: thread.comments[0]!.id };
  expect(await find(id, "saffron")).toEqual([]);
  const canon = await stub(id).commentsHeldCanon({ ...ref, owner: userId });
  expect(
    (
      await stub(id).commentsRelease({
        ...ref,
        owner: userId,
        expect: canon!.canon,
      })
    ).ok,
  ).toBe(true);
  expect(await find(id, "saffron")).toEqual(["saffron"]);
  await stub(id).commentsFinishHeld({ ...ref, keys: [agent.key] });
  await stub(id).commentsEdit({
    ...ref,
    by: actor(),
    typed: true,
    body: "cinnamon",
  });
  expect(await find(id, "saffron")).toEqual([]);
  expect(await find(id, "cinnamon")).toEqual([]);
  await stub(id).commentsUnhold({ ...ref, keys: [agent.key] });
  expect(await find(id, "cinnamon")).toEqual(["cinnamon"]);
});

it("removes only the author's root from search until a moderator deletes the thread", async () => {
  const id = await page();
  const t = await add(id, "thread root");
  for (const body of ["thread pepper", "thread ginger"])
    await stub(id).commentsReply({
      threadId: t.id,
      body,
      rate: userId,
      actor: actor(),
    });
  await add(id, "thread survivor");
  expect(await find(id, "thread")).toHaveLength(4);
  await stub(id).commentsDelete({
    threadId: t.id,
    commentId: t.comments[0]!.id,
    by: actor(),
    moderator: false,
  });
  expect((await find(id, "thread")).sort()).toEqual([
    "thread ginger",
    "thread pepper",
    "thread survivor",
  ]);
  expect(await find(id, "deleted")).toEqual([]);
  await stub(id).commentsDelete({
    threadId: t.id,
    commentId: t.comments[0].id,
    by: { kind: "user", ref: newId() },
    moderator: true,
  });
  expect(await find(id, "thread")).toEqual(["thread survivor"]);
  expect(await find(id, "pepper ginger")).toEqual([]);
});

it("limits each tick, passes a failing page, and resumes its saved offset when it recovers", async () => {
  const prefix = "zz-retry-" + newId();
  const ids = [];
  for (let n = 0; n < 10; n++) {
    const id = await page(prefix + n);
    ids.push(id);
    await add(id, "historical");
  }
  const large = ids[1]!;
  for (let n = 1; n <= 20; n++) await add(large, "batch " + n);
  const bad = ids[0]!;
  await add(bad, "continuation");
  await E.DB.prepare("delete from user_words where artifact_id like ?")
    .bind(prefix + "%")
    .run();
  let failing = true;
  const scanEnv = {
    ...E,
    ARTIFACT_RUNTIME: {
      idFromName: (id: string) => E.ARTIFACT_RUNTIME.idFromName(id),
      get: (id: DurableObjectId) => {
        if (failing && id.name === bad) throw new Error("Page unavailable");
        return E.ARTIFACT_RUNTIME.get(id);
      },
    },
  } as Env;
  const start = JSON.stringify({ artifactId: bad, after: 1 });
  await E.DB.prepare(
    "insert or replace into settings(key,value) values ('user_words_backfill',?)",
  )
    .bind(start)
    .run();
  const marker = () =>
    E.DB.prepare(
      "select value from settings where key='user_words_backfill'",
    ).first<string>("value");
  const tick = async () => {
    const m = await marker();
    expect(m).toBeTruthy();
    await backfillUserWords(scanEnv, m!);
  };
  await tick();
  expect(await find(ids[7]!, "historical")).toEqual(["historical"]);
  expect(await find(ids[8]!, "historical")).toEqual([]);
  await tick();
  expect(await find(ids[9]!, "historical")).toEqual(["historical"]);
  expect(await find(large, "20")).toEqual([]);
  await tick();
  expect(await find(large, "20")).toEqual(["batch 20"]);
  expect(await find(bad, "continuation")).toEqual([]);
  failing = false;
  await tick();
  expect(await find(bad, "continuation")).toEqual(["continuation"]);
  expect(await find(bad, "historical")).toEqual([]); // The legacy cursor had already passed row one.
  // A losing tick that saw the old marker and a failed page cannot resurrect its retry.
  const checkpoint = await marker();
  failing = true;
  await backfillUserWords(scanEnv, start);
  expect(await marker()).toBe(checkpoint);
  await tick();
  expect(await marker()).toBeNull();
});
