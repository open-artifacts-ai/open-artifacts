import { env } from "cloudflare:workers";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Env } from "../src/env.js";
import { softDelete } from "../src/services/artifacts.js";
import {
  deleteFolderShare,
  makeFolder,
  putFolderShare,
  trashFolder,
} from "../src/services/folders.js";
import { libraryRanking } from "../src/services/library-vectors.js";
import { eraseMember, SYSTEM_ACTOR } from "../src/services/members.js";
import { deleteShare, putShare } from "../src/services/shares.js";
import {
  ids,
  indexLibrary,
  library,
  page,
  person,
  resetLibrary,
  searchPage,
  type U,
} from "./library-fakes.js";

const E = env as unknown as Env;
const MODEL = "embeddinggemma-2-256d-v1";
let owner: U;
let reader: U;

beforeEach(async () => {
  await resetLibrary();
  owner = await person("local-owner");
  reader = await person("local-reader");
});
afterEach(() => vi.restoreAllMocks());

// The fake model puts "saffron", "spice" and "paprika" on one idea.
const RECIPE = { title: "Paella", content: "saffron saffron saffron" };
const QUERY = "spice paprika";

const stored = (id: string) =>
  E.DB.prepare(
    "select vector, vector_model as model, vector_dims as dims, active_id as active from library_search_state where artifact_id=?",
  )
    .bind(id)
    .first<{
      vector: number[] | null;
      model: string | null;
      dims: number | null;
      active: string | null;
    }>();

async function indexed() {
  const lib = library();
  const recipe = await page(owner, RECIPE);
  await indexLibrary(lib.e);
  return { ...lib, recipe };
}

/**
 * `count` more settled pages with the recipe's text and vector, under IDs that
 * sort both before and after it.
 */
async function clone(recipe: string, count: number) {
  const clones = `with recursive n(i) as (select 1 union all select i+1 from n where i<${count})`;
  await E.DB.batch([
    E.DB.prepare(
      `${clones} insert into artifacts(id,owner_id,title,format,current_version,created_at,updated_at)
         select printf('%s-clone-%s-%04d', case when i%2 then '0' else 'z' end, ?2, i), ?1, 'Clone', 'markdown', 1, 1, 1 from n`,
    ).bind(owner.userId, recipe),
    E.DB.prepare(
      `insert into recall_vectors(vector_id,physical_id,artifact_id,user_id,kind)
         select 'l:'||a.id, 'l:'||a.id, a.id, ?1, 'lib' from artifacts a where a.id like '%-clone-${recipe}-%'`,
    ).bind(owner.userId),
    E.DB.prepare(
      `insert into library_search_state(artifact_id,indexed_seq,active_id,vector,vector_model,vector_dims)
         select a.id, 1, 'l:'||a.id, s.vector, s.vector_model, s.vector_dims
           from artifacts a, library_search_state s where s.artifact_id=?1 and a.id like '%-clone-${recipe}-%'`,
    ).bind(recipe),
    E.DB.prepare("delete from library_search_changes"),
  ]);
}

describe("ranking", () => {
  const blob = (...v: number[]) => new Float32Array(v).buffer;
  const rank = (minScore: number | null, topK = 10) =>
    libraryRanking({
      query: [1, 0],
      model: "m",
      prefix: "l:",
      minScore,
      topK,
    });

  it("orders by exact cosine, drops what is under the floor, breaks ties by ID", () => {
    const r = rank(0.76);
    r.add("l:far", blob(0, 1), "m", 2);
    r.add("l:near", blob(0.8, 0.6), "m", 2);
    r.add("l:bb", blob(1, 0), "m", 2);
    r.add("l:aa", blob(1, 0), "m", 2);
    r.add("x:other", blob(1, 0), "m", 2);
    expect(r.result()).toEqual(["l:aa", "l:bb", "l:near"]);
  });
  it("keeps the best topK however many come in", () => {
    const r = rank(null, 2);
    for (let i = 0; i < 50; i++)
      r.add(`l:${String(i).padStart(2, "0")}`, blob(i, 50 - i), "m", 2);
    expect(r.result()).toEqual(["l:49", "l:48"]);
  });
  it("answers an empty corpus with nothing", () => {
    expect(rank(null).result()).toEqual([]);
  });
  it.each([
    ["empty", []],
    ["all zero", [0, 0]],
    ["not a number", [Number.NaN, 1]],
  ])("cannot answer a query vector that is %s", (_, query) => {
    const r = libraryRanking({
      query,
      model: "m",
      prefix: "l:",
      minScore: null,
      topK: 10,
    });
    expect(r.result()).toBeNull();
  });
  it("cannot answer when asked for no results", () => {
    expect(rank(null, 0).result()).toBeNull();
  });
  it("never ranks a stored vector that is not a number", () => {
    const r = rank(null);
    r.add("l:nan", blob(Number.NaN, 0), "m", 2);
    r.add("l:good", blob(1, 0), "m", 2);
    expect(r.result()).toEqual(["l:good"]);
  });
  it("reads a byte view at any offset", () => {
    const bytes = new Uint8Array(9);
    bytes.set(new Uint8Array(blob(1, 0)), 1);
    const r = rank(null);
    r.add("l:view", bytes.subarray(1), "m", 2);
    r.add("l:array", Array.from(new Uint8Array(blob(0.8, 0.6))), "m", 2);
    expect(r.result()).toEqual(["l:view", "l:array"]);
  });
  it("cannot answer a BLOB of an unknown shape", () => {
    const r = rank(null);
    r.add("l:text", "not bytes" as never, "m", 2);
    expect(r.result()).toBeNull();
  });
  it.each([
    ["no vector", null, "m", 2],
    ["another model", blob(1, 0), "other", 2],
    ["another size", blob(1, 0, 0), "m", 3],
    ["a short blob", blob(1), "m", 2],
  ])("cannot answer when a page has %s", (_, v, model, dims) => {
    const r = rank(null);
    r.add("l:good", blob(1, 0), "m", 2);
    r.add("l:bad", v, model, dims);
    expect(r.result()).toBeNull();
  });
});

describe("local vectors", () => {
  it("stores a normalized float32 vector with the page's vector ID", async () => {
    const { recipe } = await indexed();
    const row = await stored(recipe);
    expect(row).toMatchObject({ model: MODEL, dims: 256 });
    const v = new Float32Array(Uint8Array.from(row?.vector ?? []).buffer);
    expect(v).toHaveLength(256);
    expect(Math.hypot(...v)).toBeCloseTo(1, 5);
  });

  it("answers without asking the shared index", async () => {
    const { e, index, recipe } = await indexed();
    const found = await searchPage(e, owner, QUERY);
    expect(ids(found)).toEqual([recipe]);
    expect(found.items[0]).toMatchObject({ matchKind: "semantic" });
    expect(index.queries).toEqual([]);
  });

  it("leaves pages under the score floor out", async () => {
    const { e, recipe } = await indexed();
    await page(owner, {
      title: "Boats",
      content: "harbours tides sails anchors ropes",
    });
    await indexLibrary(e);
    expect(ids(await searchPage(e, owner, QUERY))).toEqual([recipe]);
  });

  it("asks the shared index while a page still has no local vector, then backfills without the model", async () => {
    const { e, ai, index, recipe } = await indexed();
    await E.DB.prepare(
      "update library_search_state set vector=null, vector_model=null, vector_dims=null",
    ).run();
    expect(ids(await searchPage(e, owner, QUERY))).toEqual([recipe]);
    expect(index.queries).toHaveLength(1);
    const documents = ai.documents().length;
    index.settleWrites();
    await indexLibrary(e);
    expect(ai.documents()).toHaveLength(documents);
    expect(await stored(recipe)).toMatchObject({ model: MODEL, dims: 256 });
    expect(ids(await searchPage(e, owner, QUERY))).toEqual([recipe]);
    expect(index.queries).toHaveLength(1);
  });

  it("embeds again a page whose vector the index no longer has", async () => {
    const { e, index, recipe } = await indexed();
    const before = (await stored(recipe))?.active;
    await E.DB.prepare("update library_search_state set vector=null").run();
    index.store.clear();
    await indexLibrary(e, Date.now() + 11 * 60_000);
    index.settleWrites();
    await indexLibrary(e, Date.now() + 22 * 60_000);
    const after = await stored(recipe);
    expect(after?.active).toBeTruthy();
    expect(after?.active).not.toBe(before);
    expect(after?.vector).toHaveLength(1024);
  });

  it("does not use a vector from another model", async () => {
    const { e, index } = await indexed();
    await E.DB.prepare(
      "update library_search_state set vector_model='other'",
    ).run();
    await searchPage(e, owner, QUERY);
    expect(index.queries).toHaveLength(1);
  });

  it("drops the copy of a trashed page on the next indexing run", async () => {
    const { e, recipe } = await indexed();
    await softDelete(E, owner.member, recipe);
    await indexLibrary(e);
    expect(await stored(recipe)).toMatchObject({ vector: null, active: null });
  });

  it("drops a copy whose vector was removed some other way", async () => {
    const { e, index, recipe } = await indexed();
    // What an erasure does: only the removal queue hears of it.
    await E.DB.prepare(
      "insert into user_word_vector_deletes(vector_id) select active_id from library_search_state where artifact_id=?",
    )
      .bind(recipe)
      .run();
    expect(ids(await searchPage(e, owner, QUERY))).toEqual([]);
    expect(index.queries).toEqual([]);
    await indexLibrary(e, Date.now() + 2 * 60 * 60_000);
    expect(await stored(recipe)).toMatchObject({ vector: null });
  });

  it("reads nothing but the vector columns to rank", async () => {
    const { e, recipe } = await indexed();
    const seen: string[] = [];
    const DB = new Proxy(e.DB, {
      get(db, key) {
        const v = Reflect.get(db, key);
        if (key === "prepare")
          return (text: string) => {
            seen.push(text);
            return db.prepare(text);
          };
        return typeof v === "function" ? v.bind(db) : v;
      },
    });
    expect(ids(await searchPage({ ...e, DB }, owner, QUERY))).toEqual([recipe]);
    const candidates = seen.filter((q) => q.includes("ls.vector"));
    expect(candidates).toHaveLength(1);
    expect(candidates[0]).not.toContain("artifact_search");
    expect(candidates[0]).not.toContain('"updated_at" desc');
  });

  it("backfills past a vector the index returns in another size", async () => {
    const { e, index, recipe } = await indexed();
    const before = (await stored(recipe))?.active as string;
    await E.DB.prepare("update library_search_state set vector=null").run();
    const kept = index.store.get(before);
    if (!kept) throw new Error("no vector");
    kept.values = [1, 0];
    index.settleWrites();
    await indexLibrary(e);
    index.settleWrites();
    await indexLibrary(e);
    const after = await stored(recipe);
    expect(after?.active).not.toBe(before);
    expect(after?.vector).toHaveLength(1024);
  });

  it("keeps indexing when the backfill read fails", async () => {
    const { e, index } = await indexed();
    await E.DB.prepare("update library_search_state set vector=null").run();
    vi.spyOn(index, "getByIds").mockRejectedValue(new Error("index down"));
    const next = await page(owner, {
      title: "Boats",
      content: "harbours tides sails anchors ropes",
    });
    await indexLibrary(e);
    expect((await stored(next))?.active).toBeTruthy();
  });

  it("drops an erased member's copies at once, with the flag off", async () => {
    const { off, index, recipe } = await indexed();
    expect((await stored(recipe))?.vector).toHaveLength(1024);
    await E.DB.prepare("update users set status='removed' where id=?")
      .bind(owner.userId)
      .run();
    // Their pages moved on first; only the vectors are still theirs.
    await E.DB.prepare(
      "update artifacts set owner_id=?1, space_id=?1 where owner_id=?2 or space_id=?2",
    )
      .bind(reader.userId, owner.userId)
      .run();
    // The index refuses the delete, so the erasure stays unfinished.
    index.failWrites = new Error("still pending");
    await expect(
      eraseMember(off, owner.userId, SYSTEM_ACTOR),
    ).rejects.toMatchObject({ code: "erase_in_progress" });
    expect((await stored(recipe))?.vector ?? null).toBeNull();
  });

  it("follows a folder share, its removal and the folder's trash", async () => {
    const lib = library();
    const folder = await makeFolder(E, owner.member, { name: "Kitchen" });
    const recipe = await page(owner, { ...RECIPE, folderId: folder.id });
    await indexLibrary(lib.e);
    const { email } = reader.member;
    // A widening share is previewed, then confirmed.
    const share = async () => {
      const put = (confirmToken?: string) =>
        putFolderShare(
          E,
          owner.member,
          folder.id,
          { email, role: "viewer", confirmToken },
          { interactive: true },
        );
      const preview = (await put()) as { confirmToken: string };
      await put(preview.confirmToken);
    };
    expect(ids(await searchPage(lib.e, reader, QUERY))).toEqual([]);
    await share();
    expect(ids(await searchPage(lib.e, reader, QUERY))).toEqual([recipe]);
    await deleteFolderShare(E, owner.member, folder.id, email);
    expect(ids(await searchPage(lib.e, reader, QUERY))).toEqual([]);
    await share();
    await trashFolder(E, owner.member, folder.id);
    expect(ids(await searchPage(lib.e, reader, QUERY))).toEqual([]);
    expect(ids(await searchPage(lib.e, owner, QUERY))).toEqual([]);
    expect(lib.index.queries).toEqual([]);
  });

  it("never returns a page that is unshared or trashed", async () => {
    const { e, index, recipe } = await indexed();
    expect(ids(await searchPage(e, reader, QUERY))).toEqual([]);
    const { email } = reader.member;
    await putShare(E, owner.member, recipe, { email, role: "viewer" });
    expect(ids(await searchPage(e, reader, QUERY))).toEqual([recipe]);
    await deleteShare(E, owner.member, recipe, email);
    expect(ids(await searchPage(e, reader, QUERY))).toEqual([]);
    await softDelete(E, owner.member, recipe);
    expect(ids(await searchPage(e, owner, QUERY))).toEqual([]);
    expect(index.queries).toEqual([]);
  });

  it("finds every readable match when the reader can open 1% of the pages", async () => {
    const { e, index, recipe } = await indexed();
    await clone(recipe, 199);
    const mine = [`0-clone-${recipe}-0101`, `z-clone-${recipe}-0100`];
    const { email } = reader.member;
    for (const id of mine)
      await putShare(E, owner.member, id, { email, role: "viewer" });
    await E.DB.prepare("delete from library_search_changes").run();
    expect(ids(await searchPage(e, reader, QUERY)).sort()).toEqual(mine);
    expect(index.queries).toEqual([]);
  });

  it("reads every candidate when there are more than one D1 read holds", async () => {
    const { e, index, recipe } = await indexed();
    await clone(recipe, 1100);
    const found = await searchPage(e, owner, QUERY, "&limit=100");
    expect(found.items).toHaveLength(100);
    expect(index.queries).toEqual([]);
  });
});
