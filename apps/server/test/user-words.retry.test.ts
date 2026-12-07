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
  await runInDurableObject(stub(id), (_i, s) => s.storage.deleteAlarm());
  // Fail the insert after the delete in the D1 batch. Its rollback preserves the old keywords.
  await E.DB.prepare(
    "create trigger interrupt_words before insert on user_words when new.text='replacement' begin select raise(abort,'interrupted'); end",
  ).run();
  try {
    await stub(id).commentsEdit({
      threadId: thread.id,
      commentId,
      by: actor(),
      typed: true,
      body: "replacement",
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
});

it("wakes after a comment commits even when the request stops before indexing", async () => {
  const id = await page();
  const thread = await add(id, "before");
  await runInDurableObject(stub(id), async (runtime, state) => {
    await state.storage.deleteAlarm();
    // Broadcasting follows the comment transaction and precedes the D1 flush.
    const sockets = vi
      .spyOn(state, "getWebSockets")
      .mockImplementationOnce(() => {
        throw new Error("request interrupted");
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
      sockets.mockRestore();
    }
  });
  expect(await find(id, "before")).toEqual(["before"]);
  await evictDurableObject(stub(id));
  expect(await runDurableObjectAlarm(stub(id))).toBe(true);
  expect(await find(id, "before")).toEqual([]);
  expect(await find(id, "after")).toEqual(["after"]);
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

it("removes root and reply keyword matches when their thread is deleted", async () => {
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
