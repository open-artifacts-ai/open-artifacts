import { env } from "cloudflare:workers";
import { newId } from "@oa/shared";
import { afterEach, expect, it, onTestFinished, vi } from "vitest";
import { createPat } from "../src/auth/pat.js";
import type { Env } from "../src/env.js";
import {
  drainRecallDeletes,
  embedMemoryPages,
  runMaintenance,
} from "../src/page-reads/index.js";
import { purgeNow } from "../src/services/artifacts.js";
import { makeFolder, trashFolder } from "../src/services/folders.js";
import { SYSTEM_ACTOR } from "../src/services/members.js";
import { indexVersionOrThrow } from "../src/services/search.js";
import {
  embedUserWords,
  pauseRecall,
  RECALL_PAUSE_KEY,
} from "../src/services/user-word-recall.js";
import { getUser } from "../src/services/users.js";
import { completeErasedCutoffFixture as eraseMember } from "./auth-helpers.js";
import { deferred, login } from "./helpers.js";
import {
  close,
  connect,
  MEMORY_ENV,
  MEMORY_URL,
  textOf,
  tool,
} from "./mcp-helpers.js";
import { fakeAi, fakeVectorize, withRecall } from "./recall-fakes.js";

async function fixture() {
  const ai = fakeAi();
  const index = fakeVectorize();
  const e = withRecall(
    MEMORY_ENV({ PLAN: "paid", FEATURES: "spaces" }) as Env,
    ai,
    index,
  );
  const { userId } = await login(`erase-${newId()}@example.org`, "member");
  const { token } = await createPat(env, userId, "erasure");
  const client = await connect(token, { url: MEMORY_URL, env: e });
  const saved = await tool(client, "save_memory", {
    title: "Spice rack",
    summary: "Paella",
    body: "saffron",
    confirmNew: true,
  });
  expect(saved.isError, textOf(saved)).toBeFalsy();
  const id = saved.structuredContent?.id as string;
  await indexVersionOrThrow(e, id, 1);
  const off = {
    ...e,
    FLAG_OVERRIDES: "memory.enabled,memory.semantic_recall=false",
    AI: undefined,
  };
  return { e, off, ai, index, id, userId, client };
}

afterEach(async () => {
  vi.restoreAllMocks();
  await env.DB.prepare("delete from settings where key=?")
    .bind(RECALL_PAUSE_KEY)
    .run();
});

it("forget_memory durably retires a paused note, even on a failed delete and retry without AI", async () => {
  const { e, off, ai, index, id, client } = await fixture();
  try {
    await embedMemoryPages(e);
    const vid = `m:${id}`;
    expect(index.store.has(vid)).toBe(true);
    await pauseRecall(e);
    const before = ai.calls.length;
    index.failWrites = new Error("unavailable");
    const result = await tool(client, "forget_memory", {
      id,
      expectedVersion: 1,
    });
    expect(result.isError, textOf(result)).toBeFalsy();
    expect(result.structuredContent).toMatchObject({ deleted: true, id });
    const pending = env.DB.prepare(
      "select vector_id from user_word_vector_deletes where vector_id=?",
    ).bind(vid);
    expect(await pending.first()).toMatchObject({ vector_id: vid });
    expect(index.store.has(vid)).toBe(true);
    index.failWrites = null;
    await drainRecallDeletes(off);
    expect(await pending.first()).toBeNull();
    expect(index.store.has(vid)).toBe(false);
    expect(ai.calls).toHaveLength(before);
  } finally {
    await close(client);
  }
});

it("hard deletion waits for an accepted mutation and retries verification without a second delete", async () => {
  const { e, off, index, id, client } = await fixture();
  await close(client);
  await embedMemoryPages(e);
  const vid = `m:${id}`;
  expect(index.store.has(vid)).toBe(true);
  const read = vi
    .spyOn(index, "getByIds")
    .mockRejectedValueOnce(new Error("not readable"));
  const source = env.DB.prepare(
    "select deleted_at from artifacts where id=?",
  ).bind(id);
  expect(await purgeNow(off, id)).toBe(false);
  expect((await source.first())?.deleted_at).toBeTruthy();
  expect(index.store.has(vid)).toBe(false);
  expect(await purgeNow(off, id)).toBe(true);
  expect(await source.first()).toBeNull();
  expect(read).toHaveBeenCalledTimes(2);
  expect(index.deletes.flat()).toEqual([vid]);
});

it("trashing a folder with recall off queues only the indexed pages in its subtree", async () => {
  const { e, off, ai, index, id, userId, client } = await fixture();
  await close(client);
  onTestFinished(async () => {
    await purgeNow(off, id);
  });
  const owner = await getUser(e, userId);
  if (!owner) throw new Error("Missing owner");
  const root = await makeFolder(e, owner, { name: "Recipes" });
  const child = await makeFolder(e, owner, { name: "Rice", parentId: root.id });
  const page = newId();
  await e.DB.batch([
    e.DB.prepare(`insert into artifacts(id,owner_id,space_id,folder_id,title,format,created_at,updated_at)
      values(?1,?2,?2,?3,'Menu','markdown',1,1),(?4,?2,?2,?5,'Draft','markdown',1,1)`).bind(
      page,
      userId,
      child.id,
      newId(),
      root.id,
    ),
    e.DB.prepare(`insert into user_words(artifact_id,thread_id,comment_id,kind,user_id,at,text,guest_text,eligible,keywords,guest_keywords)
      values(?1,'t','c','decision',?2,'2026-01-01T00:00:00.000Z','saffron','saffron',0,'[]','[]')`).bind(
      page,
      userId,
    ),
  ]);
  await embedUserWords(e);
  await embedMemoryPages(e);
  const word = [...index.store.keys()].find((key) => key.startsWith("w:"));
  expect(word).toBeTruthy();
  expect(index.store.has(`m:${id}`)).toBe(true);
  const calls = ai.calls.length;
  expect(await trashFolder(off, owner, root.id)).toEqual({ pages: 2 });
  expect(
    (await e.DB.prepare("select vector_id from user_word_vector_deletes").all())
      .results,
  ).toEqual([{ vector_id: word }]);
  await drainRecallDeletes(off);
  expect(index.deletes.flat()).toEqual([word]);
  expect([...index.store.keys()]).toEqual([`m:${id}`]);
  expect(ai.calls).toHaveLength(calls);
});

it("member erasure fences the user's words on other pages and notes until verified", async () => {
  const { e, off, index, id, userId, client } = await fixture();
  await close(client);
  const owner = await login(`stay-${newId()}@example.org`, "member");
  const other = newId();
  await env.DB.batch([
    env.DB.prepare(
      "insert into artifacts(id,owner_id,title,format,created_at,updated_at) values(?,?,'Other','markdown',1,1)",
    ).bind(other, owner.userId),
    ...[userId, owner.userId].map((u) =>
      env.DB.prepare(`insert into user_words(artifact_id,thread_id,comment_id,kind,user_id,at,text,guest_text,eligible,keywords,guest_keywords)
      values(?1,'t',?2,'decision',?2,'2026-01-01T00:00:00.000Z','saffron','saffron',0,'[]','[]')`).bind(
        other,
        u,
      ),
    ),
  ]);
  await embedUserWords(e);
  await embedMemoryPages(e);
  const own = () =>
    [...index.store.values()].filter((v) => v.metadata.u === userId);
  expect(own()).toHaveLength(2);
  await env.DB.prepare("update users set status='removed' where id=?")
    .bind(userId)
    .run();
  const member = env.DB.prepare(
    "select erased_at, erase_claimed_at from users where id=?",
  ).bind(userId);
  index.failWrites = new Error("still pending");
  await expect(eraseMember(off, userId, SYSTEM_ACTOR)).rejects.toMatchObject({
    code: "erase_in_progress",
  });
  expect(await member.first()).toMatchObject({
    erased_at: null,
    erase_claimed_at: expect.any(Number),
  });
  index.failWrites = null;
  await eraseMember(off, userId, SYSTEM_ACTOR);
  expect(await member.first("erased_at")).toBeTruthy();
  expect(own()).toHaveLength(0);
  expect(index.store.has(`m:${id}`)).toBe(false);
  expect(
    [...index.store.values()].some((v) => v.metadata.u === owner.userId),
  ).toBe(true);
  expect(
    await env.DB.prepare("select * from recall_vectors where user_id=?")
      .bind(userId)
      .first(),
  ).toBeNull();
});

it("does not dispatch after deletion during embedding or a failed ledger write", async () => {
  const { e, off, ai, index, id, client } = await fixture();
  await close(client);
  const prepare = env.DB.prepare.bind(env.DB);
  const fault = vi.spyOn(e.DB, "prepare").mockImplementation((sql) => {
    if (sql.includes("insert into recall_vectors("))
      throw new Error("ledger unavailable");
    return prepare(sql);
  });
  await embedMemoryPages(e);
  expect(index.upserts).toHaveLength(0);
  fault.mockRestore();
  await env.DB.prepare("delete from settings where key=?")
    .bind(RECALL_PAUSE_KEY)
    .run();
  const entered = deferred<void>();
  const gate = deferred<void>();
  ai.holdNext = { entered: entered.resolve, release: gate.promise };
  const writing = embedMemoryPages(e);
  await entered.promise;
  expect(await purgeNow(off, id)).toBe(true);
  gate.resolve();
  await writing;
  expect(index.upserts).toHaveLength(0);
});

it("retains a timed-out upsert through late provider delivery and writer recovery", async () => {
  const { e, off, index, id, client } = await fixture();
  await close(client);
  const vid = `m:${id}`;
  const upsert = index.upsert.bind(index);
  let deliver = async () => {};
  vi.spyOn(index, "upsert").mockImplementationOnce(async (vectors) => {
    deliver = async () => {
      await upsert(vectors);
    };
    throw new Error("response lost after dispatch");
  });
  await embedMemoryPages(e);
  expect(await purgeNow(off, id)).toBe(false);
  expect(index.deletes).toEqual([]);
  await deliver();
  expect(index.store.has(vid)).toBe(true);
  const until = await env.DB.prepare(
    "select lease_until from recall_vectors where vector_id=?",
  )
    .bind(vid)
    .first<number>("lease_until");
  expect(until).toBeGreaterThan(Date.now());
  vi.spyOn(Date, "now").mockReturnValue(Number(until) + 1);
  expect(await purgeNow(off, id)).toBe(true);
  expect(index.store.has(vid)).toBe(false);
  expect(index.deletes.flat()).toEqual([vid]);
});

it("recall-reconcile maintenance reports incomplete when Vectorize deletion fails even if D1 succeeds", async () => {
  const { e, off, index, id, client } = await fixture();
  try {
    await embedMemoryPages(e);
    const vid = `m:${id}`;
    expect(index.store.has(vid)).toBe(true);
    index.failWrites = new Error("vectorize unavailable");
    const forget = await tool(client, "forget_memory", {
      id,
      expectedVersion: 1,
    });
    expect(forget.isError, textOf(forget)).toBeFalsy();
    // Keep Vectorize failing while D1 stays healthy and serving is off.
    const failed = await runMaintenance(off, {
      job: "recall-reconcile",
      at: Date.now(),
    });
    expect(failed.complete).toBe(false);
    expect(failed.census.failedCalls).toBe(0);
    expect(failed.census.rejected).toBe(0);
    expect(failed.census.operationFailures).toBeGreaterThanOrEqual(1);
    expect(failed.held).toBe(0);
    expect(index.store.has(vid)).toBe(true);
    // Once Vectorize recovers, the same child drains the delete and completes.
    index.failWrites = null;
    const recovered = await runMaintenance(off, {
      job: "recall-reconcile",
      at: Date.now(),
    });
    expect(recovered.complete).toBe(true);
    expect(recovered.census.operationFailures).toBe(0);
    expect(recovered.census.rejected).toBe(0);
    expect(recovered.held).toBe(0);
    expect(index.store.has(vid)).toBe(false);
    expect(
      await env.DB.prepare(
        "select vector_id from user_word_vector_deletes where vector_id=?",
      )
        .bind(vid)
        .first(),
    ).toBeNull();
  } finally {
    await close(client);
  }
});
