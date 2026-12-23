import { env } from "cloudflare:workers";
import { newId } from "@oa/shared";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { callerOf } from "../src/auth/authz.js";
import type { Env } from "../src/env.js";
import { softDelete } from "../src/services/artifacts.js";
import { search } from "../src/services/search.js";
import { deleteShare, putShare } from "../src/services/shares.js";
import { deferred } from "./helpers.js";
import {
  counter,
  ids,
  indexLibrary,
  LIBRARY_ON,
  library,
  page,
  person,
  resetLibrary,
  searchPage,
  type U,
  vectorsOf,
} from "./library-fakes.js";

const E = env as unknown as Env;
let owner: U;
let reader: U;

beforeEach(async () => {
  await resetLibrary();
  owner = await person("lib-owner");
  reader = await person("lib-reader");
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

// The fake model puts "saffron", "spice" and "paprika" on one idea.
const RECIPE = { title: "Paella", content: "saffron saffron saffron" };
const QUERY = "spice paprika";

async function indexed(flags?: string) {
  const lib = library(flags);
  const recipe = await page(owner, RECIPE);
  await indexLibrary(lib.e);
  expect(vectorsOf(lib.index, recipe)).toHaveLength(1);
  return { ...lib, recipe };
}

describe("flag off", () => {
  it("answers exactly as keyword search and never touches the model or index", async () => {
    const { e, ai, index } = library("");
    const recipe = await page(owner, RECIPE);
    await indexLibrary(e);
    const bare = await searchPage(E, owner, "saffron paella");
    expect(await searchPage(e, owner, "saffron paella")).toEqual(bare);
    expect(ids(bare)).toEqual([recipe]);
    expect(bare.items[0]).not.toHaveProperty("matchKind");
    expect(ids(await searchPage(e, owner, QUERY))).toEqual([]);
    expect(ai.calls).toEqual([]);
    expect(index.queries).toEqual([]);
    expect(index.upserts).toEqual([]);
    expect(
      await E.DB.prepare(
        "select (select count(*) from library_search_state) + (select count(*) from library_search_changes) + (select count(*) from settings where key like 'library:%') as n",
      ).first("n"),
    ).toBe(0);
  });
  it("turning it off again stops both at once", async () => {
    const { off, ai, index } = await indexed();
    const before = [ai.calls.length, index.queries.length];
    expect(ids(await searchPage(off, owner, QUERY))).toEqual([]);
    await indexLibrary(off);
    expect([ai.calls.length, index.queries.length]).toEqual(before);
  });
});

describe("flag on", () => {
  it("finds a page by meaning and labels how each hit was found", async () => {
    const { e, recipe } = await indexed();
    const found = await searchPage(e, owner, QUERY);
    expect(ids(found)).toEqual([recipe]);
    expect(found.items[0]).toMatchObject({ matchKind: "semantic" });
    expect(found.items[0]?.snippet).toContain("saffron");
    const both = await searchPage(e, owner, "saffron spice paella");
    expect(both.items.map((i) => i.matchKind)).toEqual(["semantic"]);
    const hybrid = await searchPage(e, owner, "paella saffron");
    expect(hybrid.items[0]?.matchKind).toBe("hybrid");
  });

  it("asks the index for Library vectors only", async () => {
    const { e, index } = await indexed();
    await searchPage(e, owner, QUERY);
    expect(index.queries).toEqual([
      expect.objectContaining({ topK: 100, filter: { s: "lib" } }),
    ]);
  });

  it("pins the exact title first, above better matches by meaning", async () => {
    const lib = library();
    await page(owner, RECIPE);
    const exact = await page(owner, {
      title: "Spice paprika",
      content: "unrelated words about boats harbours tides sails anchors ropes",
    });
    await indexLibrary(lib.e);
    expect(ids(await searchPage(lib.e, owner, QUERY))[0]).toBe(exact);
  });

  it("finds a page by its own ID, only for someone who can open it", async () => {
    const { e, ai, recipe } = await indexed();
    const calls = ai.calls.length;
    expect(ids(await searchPage(e, owner, recipe))).toEqual([recipe]);
    expect(ids(await searchPage(e, reader, recipe))).toEqual([]);
    expect(ai.calls).toHaveLength(calls);
  });

  it.each([
    ["an empty query", "", "&scope=mine"],
    ["the updated sort", QUERY, "&sort=updated"],
    ["one word", "saffron", ""],
    ["a quoted phrase", '"spice paprika"', ""],
  ])("does not ask for meaning on %s", async (_, q, extra) => {
    const { e, ai, index } = await indexed();
    const calls = ai.calls.length;
    const on = await searchPage(e, owner, q, extra);
    expect(on).toEqual(await searchPage(E, owner, q, extra));
    expect(ai.calls).toHaveLength(calls);
    expect(index.queries).toEqual([]);
  });
});

describe("access", () => {
  it("never returns or hints at a page the reader cannot open", async () => {
    const { e, index } = await indexed();
    index.ignoreFilter = true;
    expect(await searchPage(e, reader, QUERY)).toEqual({
      items: [],
      nextCursor: null,
    });
  });

  it("returns a shared page until the share is removed", async () => {
    const { e, recipe } = await indexed();
    const { email } = reader.member;
    await putShare(E, owner.member, recipe, { email, role: "viewer" });
    expect(ids(await searchPage(e, reader, QUERY))).toEqual([recipe]);
    await deleteShare(E, owner.member, recipe, email);
    expect(ids(await searchPage(e, reader, QUERY))).toEqual([]);
  });

  it("drops a page whose access ends while the search is running", async () => {
    const { e, ai, recipe } = await indexed();
    const { email } = reader.member;
    await putShare(E, owner.member, recipe, { email, role: "viewer" });
    const entered = deferred<void>();
    const release = deferred<void>();
    ai.holdNext = {
      entered: () => entered.resolve(),
      release: release.promise,
    };
    const running = searchPage(e, reader, QUERY);
    await entered.promise;
    await deleteShare(E, owner.member, recipe, email);
    release.resolve();
    expect(ids(await running)).toEqual([]);
  });

  it("checks again after the rows were read", async () => {
    const { e, recipe } = await indexed();
    const { email } = reader.member;
    await putShare(E, owner.member, recipe, { email, role: "viewer" });
    // The share goes away on the first statement after the page was resolved.
    const DB = new Proxy(E.DB, {
      get(db, key) {
        if (key !== "prepare") {
          const v = Reflect.get(db, key);
          return typeof v === "function" ? v.bind(db) : v;
        }
        return (query: string) => {
          if (!query.includes("library_search_state ls"))
            return db.prepare(query);
          const wrap = (s: D1PreparedStatement): D1PreparedStatement =>
            new Proxy(s, {
              get(t, k) {
                const v = Reflect.get(t, k);
                if (typeof v !== "function") return v;
                if (k === "bind")
                  return (...a: unknown[]) => wrap(t.bind(...a));
                return async (...a: unknown[]) => {
                  const rows = await v.apply(t, a);
                  await deleteShare(E, owner.member, recipe, email).catch(
                    () => undefined,
                  );
                  return rows;
                };
              },
            });
          return wrap(db.prepare(query));
        };
      },
    });
    expect(ids(await searchPage({ ...e, DB }, reader, QUERY))).toEqual([]);
  });

  it("drops a page trashed after it was indexed", async () => {
    const { e, recipe } = await indexed();
    await softDelete(E, owner.member, recipe);
    expect(ids(await searchPage(e, owner, QUERY))).toEqual([]);
  });

  it("never matches a page on text it no longer has", async () => {
    const { e, recipe } = await indexed();
    await E.DB.prepare("update artifacts set title='Boats' where id=?")
      .bind(recipe)
      .run();
    expect(ids(await searchPage(e, owner, QUERY))).toEqual([]);
  });
});

describe("falling back to keywords", () => {
  const words = "saffron paella";
  it("answers at 350 ms when the model hangs", async () => {
    const { e, ai, index, recipe } = await indexed();
    const entered = deferred<void>();
    ai.holdNext = {
      entered: () => entered.resolve(),
      release: new Promise<void>(() => {}),
    };
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    let done = false;
    const running = search(e, callerOf(owner.member), words).then((r) => {
      done = true;
      return r;
    });
    await entered.promise;
    vi.advanceTimersByTime(349);
    await E.DB.prepare("select 1").run();
    expect(done).toBe(false);
    vi.advanceTimersByTime(1);
    const found = await running;
    expect(ids(found)).toEqual([recipe]);
    expect(found.items[0]).not.toHaveProperty("matchKind");
    expect(index.queries).toEqual([]);
  });

  it("answers when the index fails, and when the model does", async () => {
    const { e, ai, index, recipe } = await indexed();
    index.failQuery = new Error("down");
    expect(ids(await searchPage(e, owner, words))).toEqual([recipe]);
    ai.failWith = new Error("down");
    expect(ids(await searchPage(e, owner, words))).toEqual([recipe]);
  });

  it("answers over a member's own limit, without another model call", async () => {
    const { e, ai, recipe } = await indexed();
    for (let i = 0; i < 10; i++) await searchPage(e, owner, words);
    const calls = ai.calls.length;
    const minute = await E.DB.prepare("select day from counters where key=?")
      .bind(`lib:minute:${owner.userId}`)
      .first<string>("day");
    // Pin the minute, so a run that crosses one still tests the limit.
    vi.useFakeTimers({
      toFake: ["Date"],
      now: Date.parse(`${minute}:30Z`),
    });
    await E.DB.prepare("update counters set n=10 where key=?")
      .bind(`lib:minute:${owner.userId}`)
      .run();
    expect(ids(await searchPage(e, owner, words))).toEqual([recipe]);
    expect(ai.calls).toHaveLength(calls);
  });

  it("answers once the account's allowance is spent, and pauses only the Library", async () => {
    const { e, ai, recipe } = await indexed();
    ai.failWith = new Error("3036: account limited");
    expect(ids(await searchPage(e, owner, words))).toEqual([recipe]);
    const keys = await E.DB.prepare(
      "select key from settings where key like '%paused%'",
    ).all<{ key: string }>();
    expect(keys.results).toEqual([{ key: "library:paused_until" }]);
  });
});

it("spends Library counters only, never Memory's", async () => {
  const { e } = await indexed(`${LIBRARY_ON},memory.enabled`);
  await searchPage(e, owner, QUERY);
  expect(await counter("lib:embed:docs")).toBe(1);
  expect(await counter("lib:embed:queries")).toBe(1);
  expect(
    await E.DB.prepare(
      "select count(*) as n from counters where key like 'recall:%'",
    ).first("n"),
  ).toBe(0);
});

describe("later pages", () => {
  it("walks the fused order once, with no repeats, and binds the cursor", async () => {
    const lib = library();
    const all: string[] = [];
    for (let i = 0; i < 5; i++)
      all.push(await page(owner, { ...RECIPE, title: `Paella ${newId()}` }));
    await indexLibrary(lib.e);
    const seen: string[] = [];
    let cursor: string | null = null;
    const first = await searchPage(lib.e, owner, QUERY, "&limit=2");
    seen.push(...ids(first));
    cursor = first.nextCursor;
    expect(cursor).toMatch(/^h\./);
    const queries = lib.index.queries.length;
    while (cursor) {
      const next = await searchPage(
        lib.e,
        owner,
        QUERY,
        `&limit=2&cursor=${cursor}`,
      );
      seen.push(...ids(next));
      cursor = next.nextCursor;
    }
    expect(seen.sort()).toEqual(all.sort());
    expect(lib.index.queries).toHaveLength(queries);
    const c = first.nextCursor as string;
    for (const [who, q] of [
      [owner, "saffron spice"],
      [reader, QUERY],
    ] as const)
      await expect(
        search(lib.e, callerOf(who.member), q, c, 2),
      ).rejects.toMatchObject({ code: "bad_request" });
  });
});
