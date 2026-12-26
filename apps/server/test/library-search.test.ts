import { env } from "cloudflare:workers";
import { newId, R } from "@oa/shared";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createApp } from "../src/app.js";
import { callerOf } from "../src/auth/authz.js";
import { createPat } from "../src/auth/pat.js";
import { revokeSession } from "../src/auth/session.js";
import type { Env } from "../src/env.js";
import { softDelete } from "../src/services/artifacts.js";
import { LIBRARY_DEADLINE_MS } from "../src/services/library-search.js";
import { search } from "../src/services/search.js";
import { deleteShare, putShare } from "../src/services/shares.js";
import { api, deferred, login } from "./helpers.js";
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
  expect(await vectorsOf(recipe)).toHaveLength(1);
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
  it("falls back to description then title for semantic-only hits with empty body", async () => {
    const lib = library();
    const withDesc = await page(owner, {
      title: "Sunday Dish",
      description: "saffron saffron family recipe",
      content: "   ",
    });
    const titleOnly = await page(owner, {
      title: "Saffron Notes",
      content: "",
    });
    await indexLibrary(lib.e);
    const found = await searchPage(lib.e, owner, QUERY);
    const byId = new Map(found.items.map((i) => [i.id, i]));
    expect(byId.get(withDesc)).toMatchObject({
      matchKind: "semantic",
      snippet: "saffron saffron family recipe",
    });
    expect(byId.get(titleOnly)).toMatchObject({
      matchKind: "semantic",
      snippet: "Saffron Notes",
    });
  });

  it("indexes and searches semantically with only env.AI bound (no RECALL_INDEX)", async () => {
    const lib = library();
    const aiOnly = { ...lib.e, RECALL_INDEX: undefined } as Env;
    const recipe = await page(owner, RECIPE);
    await indexLibrary(aiOnly);
    expect(await vectorsOf(recipe)).toHaveLength(1);
    const found = await searchPage(aiOnly, owner, QUERY);
    expect(ids(found)).toEqual([recipe]);
    expect(found.items[0]).toMatchObject({ matchKind: "semantic" });
  });

  it("completes semantic search under real-world 500 ms latency instead of timing out at 350 ms", async () => {
    const { e, ai, recipe } = await indexed();
    const entered = deferred<void>();
    const release = deferred<void>();
    ai.holdNext = {
      entered: () => entered.resolve(),
      release: release.promise,
    };
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const running = search(e, callerOf(owner.member), QUERY);
    await entered.promise;
    vi.advanceTimersByTime(500);
    await E.DB.prepare("select 1").run();
    release.resolve();
    const found = await running;
    expect(ids(found)).toEqual([recipe]);
    expect(found.items[0]).toMatchObject({ matchKind: "semantic" });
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

  it("refuses REST search with 401 when a PAT is revoked mid-flight", async () => {
    const { e, ai, recipe } = await indexed();
    const { id: tokenId, token } = await createPat(E, owner.userId, "rest-pat");
    const app = createApp();
    const entered = deferred<void>();
    const release = deferred<void>();
    ai.holdNext = {
      entered: () => entered.resolve(),
      release: release.promise,
    };
    const running = app.request(
      `http://localhost${R.search}?q=${encodeURIComponent(QUERY)}`,
      { headers: { authorization: `Bearer ${token}` } },
      e,
    );
    await entered.promise;
    await E.DB.prepare("update tokens set revoked_at=1 where id=?")
      .bind(tokenId)
      .run();
    release.resolve();
    const res = await running;
    expect(res.status).toBe(401);
    expect(await res.text()).not.toContain(recipe);
  });

  it("allows a read-only guest PAT on REST search, and refuses if restricted mid-flight", async () => {
    const { e, ai, recipe } = await indexed();
    const guest = await login(`lib-guest-${newId()}@example.org`, "guest");
    await putShare(E, owner.member, recipe, {
      email: (
        await E.DB.prepare("select email from users where id=?")
          .bind(guest.userId)
          .first<{ email: string }>()
      )?.email as string,
      role: "viewer",
    });
    const { token } = await createPat(E, guest.userId, "guest-ro", "read");
    const app = createApp();
    const okRes = await app.request(
      `http://localhost${R.search}?q=${encodeURIComponent(QUERY)}`,
      { headers: { authorization: `Bearer ${token}` } },
      e,
    );
    expect(okRes.status).toBe(200);
    expect(((await okRes.json()) as { items: { id: string }[] }).items).toEqual(
      [expect.objectContaining({ id: recipe })],
    );

    const entered = deferred<void>();
    const release = deferred<void>();
    ai.holdNext = {
      entered: () => entered.resolve(),
      release: release.promise,
    };
    const running = app.request(
      `http://localhost${R.search}?q=${encodeURIComponent(QUERY)}`,
      { headers: { authorization: `Bearer ${token}` } },
      e,
    );
    await entered.promise;
    await E.DB.prepare("update users set restricted_manual=1 where id=?")
      .bind(guest.userId)
      .run();
    release.resolve();
    const denied = await running;
    expect(denied.status).toBe(401);
  });

  it("refuses REST search with 401 when the cookie session is revoked or its epoch bumps mid-flight", async () => {
    const { e, ai, recipe } = await indexed();
    const app = createApp();

    // Case 1: session_epoch bumped mid-flight
    {
      const entered = deferred<void>();
      const release = deferred<void>();
      ai.holdNext = {
        entered: () => entered.resolve(),
        release: release.promise,
      };
      const running = api(
        app,
        `${R.search}?q=${encodeURIComponent(QUERY)}`,
        owner.cookie,
        undefined,
        e,
      );
      await entered.promise;
      await E.DB.prepare(
        "update users set session_epoch=session_epoch+1 where id=?",
      )
        .bind(owner.userId)
        .run();
      release.resolve();
      const res = await running;
      expect(res.status).toBe(401);
      expect(await res.text()).not.toContain(recipe);
    }

    // Case 2: revoked_sessions tombstone added mid-flight for a fresh user session
    const other = await person("lib-session-revoke");
    await putShare(E, owner.member, recipe, {
      email: other.member.email,
      role: "viewer",
    });
    const otherRawCookie = other.cookie.split("=").slice(1).join("=");
    const entered = deferred<void>();
    const release = deferred<void>();
    ai.holdNext = {
      entered: () => entered.resolve(),
      release: release.promise,
    };
    const running = api(
      app,
      `${R.search}?q=${encodeURIComponent(QUERY)}`,
      other.cookie,
      undefined,
      e,
    );
    await entered.promise;
    const revoked = await revokeSession(E, otherRawCookie);
    expect(revoked).toEqual({ uid: other.userId });
    release.resolve();
    const res = await running;
    expect(res.status).toBe(401);
    expect(await res.text()).not.toContain(recipe);
  });

  it("refuses REST folder search with 401 when a PAT is revoked mid-flight", async () => {
    const { e, ai } = await indexed();
    const app = createApp();
    const fRes = await api(
      app,
      R.folders,
      owner.cookie,
      { method: "POST", body: { name: "Recipes" } },
      e,
    );
    expect(fRes.status).toBe(201);
    const folderId = ((await fRes.json()) as { id: string }).id;
    const inFolder = await page(owner, { ...RECIPE, folderId });
    await indexLibrary(e);
    const { id: tokenId, token } = await createPat(
      E,
      owner.userId,
      "folder-pat",
    );
    const entered = deferred<void>();
    const release = deferred<void>();
    ai.holdNext = {
      entered: () => entered.resolve(),
      release: release.promise,
    };
    const running = app.request(
      `http://localhost${R.artifacts}?folderId=${encodeURIComponent(folderId)}&q=${encodeURIComponent(QUERY)}`,
      { headers: { authorization: `Bearer ${token}` } },
      e,
    );
    await entered.promise;
    await E.DB.prepare("update tokens set revoked_at=1 where id=?")
      .bind(tokenId)
      .run();
    release.resolve();
    const res = await running;
    expect(res.status).toBe(401);
    expect(await res.text()).not.toContain(inFolder);
  });
});

describe("falling back to keywords", () => {
  const words = "saffron paella";
  it.each(["resolve", "reject"] as const)(
    "answers at LIBRARY_DEADLINE_MS without unhandled rejection when the late call %ss",
    async (settle) => {
      const { e, ai, index, recipe } = await indexed();
      const entered = deferred<void>();
      let resolveLate!: () => void;
      let rejectLate!: (err: Error) => void;
      const release = new Promise<void>((res, rej) => {
        resolveLate = res;
        rejectLate = rej;
      });
      ai.holdNext = {
        entered: () => entered.resolve(),
        release,
      };
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      let done = false;
      const running = search(e, callerOf(owner.member), words).then((r) => {
        done = true;
        return r;
      });
      await entered.promise;
      vi.advanceTimersByTime(LIBRARY_DEADLINE_MS - 1);
      await E.DB.prepare("select 1").run();
      expect(done).toBe(false);
      vi.advanceTimersByTime(1);
      const found = await running;
      expect(ids(found)).toEqual([recipe]);
      expect(found.items[0]).not.toHaveProperty("matchKind");
      expect(index.queries).toEqual([]);
      if (settle === "resolve") resolveLate();
      else rejectLate(new Error("late remote failure"));
      // Flush microtasks so any unhandled rejection from the late call surfaces.
      await E.DB.prepare("select 1").run();
      await Promise.resolve();
    },
  );

  it("never needs the index, and answers when the model fails", async () => {
    const { e, ai, index, recipe } = await indexed();
    index.failQuery = new Error("down");
    expect(ids(await searchPage(e, owner, QUERY))).toEqual([recipe]);
    expect(index.queries).toEqual([]);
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

  it("exact-ID pinning never emits a duplicate-producing nextCursor", async () => {
    const lib = library();
    const p1 = await page(owner, { title: "One", content: "alpha" });
    await indexLibrary(lib.e);
    // Single matching page (pinned is the only match) -> nextCursor must be null.
    const solo = await searchPage(lib.e, owner, p1, "&limit=1");
    expect(ids(solo)).toEqual([p1]);
    expect(solo.nextCursor).toBeNull();

    // Multiple pages sharing the ID text: walk every page and confirm zero repeats.
    const p2 = await page(owner, { title: "Two", content: p1 });
    const p3 = await page(owner, { title: "Three", content: p1 });
    await indexLibrary(lib.e);
    // Make p1 newer than p2 so p1 sits at index 0 in the keyword list; with limit=1
    // cursor must advance past p1 at offset 0.
    await E.DB.prepare("update artifacts set updated_at=? where id=?")
      .bind(Date.now() + 60_000, p1)
      .run();
    const seen1: string[] = [];
    let cur1: string | null = null;
    do {
      const r = await searchPage(
        lib.e,
        owner,
        p1,
        `&limit=1${cur1 ? `&cursor=${cur1}` : ""}`,
      );
      seen1.push(...ids(r));
      cur1 = r.nextCursor;
    } while (cur1);
    expect(new Set(seen1).size).toBe(seen1.length);
    expect(seen1.sort()).toEqual([p1, p2, p3].sort());

    // Place p1 at index 1 (between p2 and p3) with limit=2.
    const now = Date.now() + 120_000;
    await E.DB.batch([
      E.DB.prepare("update artifacts set updated_at=? where id=?").bind(
        now + 2000,
        p2,
      ),
      E.DB.prepare("update artifacts set updated_at=? where id=?").bind(
        now + 1000,
        p1,
      ),
      E.DB.prepare("update artifacts set updated_at=? where id=?").bind(
        now,
        p3,
      ),
    ]);
    const seen2: string[] = [];
    let cur2: string | null = null;
    do {
      const r = await searchPage(
        lib.e,
        owner,
        p1,
        `&limit=2${cur2 ? `&cursor=${cur2}` : ""}`,
      );
      seen2.push(...ids(r));
      cur2 = r.nextCursor;
    } while (cur2);
    expect(new Set(seen2).size).toBe(seen2.length);
    expect(seen2.sort()).toEqual([p1, p2, p3].sort());
  });
});
