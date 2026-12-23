import { env } from "cloudflare:workers";
import { newId } from "@oa/shared";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Env } from "../src/env.js";
import { drainRecallDeletes } from "../src/page-reads/index.js";
import { purgeNow, softDelete, undelete } from "../src/services/artifacts.js";
import { deferred, runIndex } from "./helpers.js";
import {
  counter,
  indexLibrary,
  library,
  page,
  person,
  resetLibrary,
  stateOf,
  type U,
  vectorsOf,
} from "./library-fakes.js";

const E = env as unknown as Env;
let owner: U;
const RECIPE = { title: "Paella", content: "# Rice\n\nsaffron" };

beforeEach(async () => {
  await resetLibrary();
  owner = await person("lib-index");
});
afterEach(() => {
  vi.useRealTimers();
});

/** Run the removal queue to its end: one pass deletes, the next verifies. */
async function drain(lib: ReturnType<typeof library>) {
  for (let i = 0; i < 3; i++) {
    lib.index.settleWrites();
    await drainRecallDeletes(lib.e);
  }
}

describe("what is indexed", () => {
  it("one vector per page, from its title, description, headings and opening", async () => {
    const lib = library();
    const id = await page(owner, { ...RECIPE, description: "Sunday lunch" });
    await indexLibrary(lib.e);
    await indexLibrary(lib.e);
    expect(lib.ai.documents()).toHaveLength(1);
    const text = lib.ai.documents()[0] ?? "";
    for (const part of ["Paella", "Sunday lunch", "Rice", "saffron"])
      expect(text).toContain(part);
    const [vector] = vectorsOf(lib.index, id);
    expect(vector).toMatch(/^l:[\w-]{22}$/);
    expect(vector).not.toContain(id);
    expect(lib.index.store.get(vector as string)?.metadata).toEqual({
      s: "lib",
      a: id,
      t: expect.any(Number),
      v: 1,
    });
    expect(await stateOf(id)).toMatchObject({ active_id: vector });
  });

  it("skips sealed, archived, attachment-only and trashed pages, images and PDFs", async () => {
    const lib = library();
    const folder = newId();
    await E.DB.prepare(
      "insert into folders(id,space_id,name,kind,depth,created_by,created_at,updated_at) values(?1,?2,'Memory','sealed',1,?2,1,1)",
    )
      .bind(folder, owner.userId)
      .run();
    const made: string[] = [];
    for (const set of [
      `folder_id='${folder}'`,
      "archived=1",
      "attachment_only=1",
      "deleted_at=1",
    ]) {
      const id = await page(owner, RECIPE);
      await E.DB.prepare(`update artifacts set ${set} where id=?`)
        .bind(id)
        .run();
      made.push(id);
    }
    for (const format of ["image", "pdf"]) {
      const id = await page(owner, RECIPE);
      await E.DB.batch([
        E.DB.prepare("update artifacts set format=? where id=?").bind(
          format,
          id,
        ),
        E.DB.prepare("update versions set format=? where artifact_id=?").bind(
          format,
          id,
        ),
      ]);
      made.push(id);
    }
    await indexLibrary(lib.e);
    for (const id of made) expect(vectorsOf(lib.index, id)).toEqual([]);
  });

  it("an unchanged summary costs nothing; a changed one replaces the vector", async () => {
    const lib = library();
    const id = await page(owner, RECIPE);
    await indexLibrary(lib.e);
    const [first] = vectorsOf(lib.index, id);
    await E.DB.prepare("update versions set text_indexed=1 where artifact_id=?")
      .bind(id)
      .run();
    await indexLibrary(lib.e);
    expect(lib.ai.calls).toHaveLength(1);
    expect(await stateOf(id)).toMatchObject({ active_id: first });
    await E.DB.prepare("update artifacts set title='Risotto' where id=?")
      .bind(id)
      .run();
    await indexLibrary(lib.e);
    await drain(lib);
    const now = vectorsOf(lib.index, id);
    expect(now).toHaveLength(1);
    expect(now).not.toContain(first);
  });

  it("a page edited while it is embedded keeps no stale vector", async () => {
    const lib = library();
    const id = await page(owner, RECIPE);
    const entered = deferred<void>();
    const release = deferred<void>();
    lib.ai.holdNext = {
      entered: () => entered.resolve(),
      release: release.promise,
    };
    const run = indexLibrary(lib.e);
    await entered.promise;
    await E.DB.prepare("update artifacts set title='Risotto' where id=?")
      .bind(id)
      .run();
    release.resolve();
    await run;
    await indexLibrary(lib.e);
    await drain(lib);
    expect(lib.ai.documents().at(-1)).toContain("Risotto");
    expect(vectorsOf(lib.index, id)).toEqual([(await stateOf(id))?.active_id]);
  });
});

it("an import waits behind edits until its page was indexed once", async () => {
  const lib = library(undefined, { LIBRARY_DAILY_LIMIT: "0" });
  await indexLibrary(lib.e);
  const imported = await page(owner, RECIPE);
  await E.DB.prepare("update artifacts set import_key='chat:1' where id=?")
    .bind(imported)
    .run();
  const edited = await page(owner, RECIPE);
  await indexLibrary(lib.e);
  expect(await stateOf(imported)).toMatchObject({ priority: 1 });
  expect(await stateOf(edited)).toMatchObject({ priority: 0 });
  expect(lib.ai.calls).toEqual([]);
});

describe("removal", () => {
  it("trash removes the vector, restore makes a new one", async () => {
    const lib = library();
    const id = await page(owner, RECIPE);
    await indexLibrary(lib.e);
    const [first] = vectorsOf(lib.index, id);
    await softDelete(E, owner.member, id);
    expect(
      await E.DB.prepare(
        "select vector_id from user_word_vector_deletes",
      ).all(),
    ).toMatchObject({ results: [{ vector_id: first }] });
    // Restored before the queue ran: the old vector still goes.
    await undelete(E, owner.member, id);
    await runIndex(id);
    await indexLibrary(lib.e);
    await drain(lib);
    const after = vectorsOf(lib.index, id);
    expect(after).toHaveLength(1);
    expect(after).not.toContain(first);
  });

  it("works with the flag off", async () => {
    const lib = library();
    const id = await page(owner, RECIPE);
    await indexLibrary(lib.e);
    await softDelete(E, owner.member, id);
    await drain({ ...lib, e: lib.off });
    expect(vectorsOf(lib.index, id)).toEqual([]);
  });

  it("a purge waits until the vector is gone", async () => {
    const lib = library();
    const id = await page(owner, RECIPE);
    await indexLibrary(lib.e);
    await softDelete(E, owner.member, id);
    lib.index.settleWrites();
    for (let i = 0; i < 3 && !(await purgeNow(lib.e, id)); i++)
      lib.index.settleWrites();
    expect(vectorsOf(lib.index, id)).toEqual([]);
    expect(await stateOf(id)).toBeNull();
    expect(
      await E.DB.prepare(
        "select count(*) as n from recall_vectors where artifact_id=?",
      )
        .bind(id)
        .first("n"),
    ).toBe(0);
  });

  it("a purge fence stops every new vector", async () => {
    const lib = library();
    const id = await page(owner, RECIPE);
    await E.DB.prepare(
      "insert into settings(key,value) values('recall:purge','1')",
    ).run();
    await indexLibrary(lib.e);
    expect(lib.ai.calls).toEqual([]);
    expect(vectorsOf(lib.index, id)).toEqual([]);
  });
});

describe("quota", () => {
  it("edits go first, and imports cannot spend what is kept for them", async () => {
    // 6 a day: 5 for imports and backfill, 1 that only an edit may use.
    const lib = library(undefined, { LIBRARY_DAILY_LIMIT: "6" });
    const imports: string[] = [];
    for (let i = 0; i < 7; i++)
      imports.push(await page(owner, { ...RECIPE, title: `Import ${i}` }));
    await indexLibrary(lib.e);
    expect(await counter("lib:embed:bulk")).toBe(5);
    expect(lib.index.store.size).toBe(5);
    const edit = await page(owner, { ...RECIPE, title: "Edited today" });
    await indexLibrary(lib.e);
    expect(await stateOf(edit)).toMatchObject({ priority: 0 });
    expect(vectorsOf(lib.index, edit)).toHaveLength(1);
    expect(await counter("lib:embed:docs")).toBe(6);
    await indexLibrary(lib.e);
    expect(lib.index.store.size).toBe(6);
  });

  it("a Memory pause and a full Memory counter do not stop the Library", async () => {
    const lib = library();
    const id = await page(owner, RECIPE);
    await E.DB.batch([
      E.DB.prepare(
        "insert into settings(key,value) values('recall:paused_until','99999999999999')",
      ),
      E.DB.prepare(
        "insert into counters(key,n,day) values('recall:embeddings',512,?)",
      ).bind(new Date().toISOString().slice(0, 10)),
    ]);
    await indexLibrary(lib.e);
    expect(vectorsOf(lib.index, id)).toHaveLength(1);
    expect(await counter("recall:embeddings")).toBe(512);
  });

  it("a page the model refuses backs off and does not block the others", async () => {
    const lib = library();
    const bad = await page(owner, { ...RECIPE, title: "Poison" });
    const good = await page(owner, { ...RECIPE, title: "Fine" });
    lib.ai.failWhen = (t) => t.includes("Poison");
    const now = Date.now();
    await indexLibrary(lib.e, now);
    expect(await stateOf(bad)).toMatchObject({ attempts: 1 });
    await indexLibrary(lib.e, now + 11 * 60_000);
    expect(vectorsOf(lib.index, good)).toHaveLength(1);
    expect(vectorsOf(lib.index, bad)).toEqual([]);
    expect(await stateOf(bad)).toMatchObject({ attempts: 2 });
  });

  it("an index that refuses writes pauses the Library and leaves nothing behind", async () => {
    const lib = library();
    const id = await page(owner, RECIPE);
    const now = Date.now();
    lib.index.failWrites = new Error("down");
    await indexLibrary(lib.e, now);
    expect(await stateOf(id)).toMatchObject({ active_id: null });
    lib.index.failWrites = null;
    await indexLibrary(lib.e, now + 60_000);
    expect(lib.ai.calls).toHaveLength(1);
    await indexLibrary(lib.e, now + 16 * 60_000);
    expect(vectorsOf(lib.index, id)).toHaveLength(1);
  });
});

it("embeds the pages again when the index was made anew", async () => {
  const lib = library();
  const id = await page(owner, RECIPE);
  const now = Date.now();
  await indexLibrary(lib.e, now);
  lib.index.store.clear();
  lib.index.settleWrites();
  await indexLibrary(lib.e, now + 2 * 60 * 60_000);
  expect(vectorsOf(lib.index, id)).toHaveLength(1);
});
