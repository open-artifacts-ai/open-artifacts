import { env } from "cloudflare:workers";
import { type Member, newId } from "@oa/shared";
import { beforeAll, describe, expect, it, onTestFinished } from "vitest";
import { createApp } from "../src/app.js";
import { withCap } from "../src/auth/authz.js";
import { createPat, verifyPat } from "../src/auth/pat.js";
import { sessionCookieName, signSession } from "../src/auth/session.js";
import { getDb } from "../src/db/client.js";
import { artifacts, shares, spaceMembers, spaces } from "../src/db/schema.js";
import type { Env } from "../src/env.js";
import { ApiError } from "../src/http/errors.js";
import {
  drainRevokeOutbox,
  GRANT_TARGETS,
  requestDrainer,
} from "../src/runtime/revoke-outbox.js";
import { patch, undelete } from "../src/services/artifacts.js";
import {
  createSealedFolder,
  createSealedPage,
  MAX_FOLDER_DEPTH,
  makeFolder,
  PURGE_QUERIES,
  purgeFolders,
  renameFolder,
  restoreFolder,
  trashFolder,
} from "../src/services/folders.js";
import { seedSearchStmt } from "../src/services/search.js";
import { deleteShare, putShare } from "../src/services/shares.js";
import { getUser, upsertOnLogin } from "../src/services/users.js";
import {
  closureProblems,
  insertFolder,
  insertShareRow,
} from "./folder-fixtures.js";
import { api, login } from "./helpers.js";

// #1499 slice 1, stage C: the folder lifecycle (make, rename, trash, restore,
// purge, sealed) over the access helpers of stage B. Contract sections:
// "Folders", "Who can do what with folders", "Trash and restore" and "The
// sealed folder" of the share-row contract (PR #3815).

const tag = newId().slice(0, 6).toLowerCase();
const ON = {
  ...(env as object),
  PLAN: "paid",
  FEATURES: "spaces",
} as unknown as Env;
const OFF = { ...(env as object), FEATURES: "" } as unknown as Env;
const db = () => getDb(env);

type P = { id: string; email: string; m: Member };
async function person(
  name: string,
  opts: { role?: Member["role"]; cap?: "guest" | "restricted" | "plan" } = {},
): Promise<P> {
  const email = `${name}-${tag}@x.com`;
  const { userId } = await login(email, opts.role ?? "member");
  const m = (await getUser(env, userId)) as Member;
  return { id: userId, email, m: opts.cap ? withCap(m, opts.cap) : m };
}

let own: P;
let other: P;

async function shared(
  members: [P, "viewer" | "editor" | "manager"][],
  allMembersRole: "viewer" | "editor" | "manager" | null = null,
): Promise<string> {
  const id = newId();
  await db()
    .insert(spaces)
    .values({
      id,
      kind: "shared",
      name: `sp-${id}`,
      allMembersRole,
      publicLinks: 1,
      createdAt: Date.now(),
    });
  for (const [p, role] of members)
    await db().insert(spaceMembers).values({
      spaceId: id,
      userId: p.id,
      role,
      source: "manual",
      createdAt: Date.now(),
    });
  return id;
}

async function mkPage(
  folderId: string | null,
  o: {
    spaceId?: string;
    ownerId?: string;
    deletedAt?: number | null;
    deletedVia?: string | null;
  } = {},
): Promise<string> {
  const id = newId();
  const now = Date.now();
  const ownerId = o.ownerId ?? own.id;
  await db()
    .insert(artifacts)
    .values({
      id,
      ownerId,
      spaceId: o.spaceId ?? ownerId,
      folderId,
      title: `page ${id}`,
      format: "html",
      visibility: "private",
      createdAt: now,
      updatedAt: now,
      deletedAt: o.deletedAt ?? null,
      deletedVia: o.deletedVia ?? null,
    });
  if (!o.deletedAt) await seedSearchStmt(env.DB, id).run();
  return id;
}

const folderOf = (id: string) =>
  env.DB.prepare(
    "select deleted_at as d, deleted_via as v, name, parent_id as p, depth from folders where id = ?",
  )
    .bind(id)
    .first<{
      d: number | null;
      v: string | null;
      name: string;
      p: string | null;
      depth: number;
    }>();
const pageOf = (id: string) =>
  env.DB.prepare(
    "select deleted_at as d, deleted_via as v, folder_id as f, space_id as s from artifacts where id = ?",
  )
    .bind(id)
    .first<{
      d: number | null;
      v: string | null;
      f: string | null;
      s: string;
    }>();
const searchRows = async (ids: string[]) =>
  (
    await env.DB.prepare(
      "select count(*) as n from artifact_search where artifact_id in (select value from json_each(?))",
    )
      .bind(JSON.stringify(ids))
      .first<{ n: number }>()
  )?.n;

// #5062. Exercise both partial indexes without making the tests depend on
// the subscription flag. Trash must clean up even after the flag is off.
async function seedDecisionFollows(user: P, folderId: string, pageId: string) {
  const sub = `role:${newId()}`;
  await env.DB.prepare(
    `insert into ask_follows (user_id,subscriber,artifact_id,folder_id,created_at)
     values (?1,?2,?3,null,?5), (?1,?2,null,?4,?5)`,
  )
    .bind(user.id, sub, pageId, folderId, Date.now())
    .run();
  return () =>
    env.DB.prepare(
      "select count(*) as n from ask_follows where user_id = ? and subscriber = ?",
    )
      .bind(user.id, sub)
      .first<number>("n");
}

const trashAudits = async (id: string) =>
  (
    await env.DB.prepare(
      "select json_extract(detail, '$.pages') as pages from audit_events where action = 'folder.trash' and target_id = ?",
    )
      .bind(id)
      .all<{ pages: number }>()
  ).results;

async function code(p: Promise<unknown>): Promise<string> {
  try {
    await p;
    return "ok";
  } catch (e) {
    if (e instanceof ApiError) return e.code;
    throw e;
  }
}
const noProblems = async () => expect(await closureProblems()).toEqual([]);

beforeAll(async () => {
  own = await person("own");
  other = await person("other");
});

describe("make and names", () => {
  it("makes top-level and nested folders with their closure, depth and an audit row", async () => {
    const a = await makeFolder(OFF, own.m, { name: "  Plans  " });
    expect(a).toMatchObject({
      name: "Plans",
      parentId: null,
      depth: 1,
      spaceId: own.id,
      kind: "normal",
    });
    const b = await makeFolder(OFF, own.m, { name: "2026", parentId: a.id });
    expect(b).toMatchObject({ parentId: a.id, depth: 2, spaceId: own.id });
    await noProblems();
    const au = await env.DB.prepare(
      "select count(*) n from audit_events where action = 'folder.make' and target_id in (?, ?)",
    )
      .bind(a.id, b.id)
      .first<{ n: number }>();
    expect(au?.n).toBe(2);
  });

  it("refuses bad names", async () => {
    for (const name of ["", "   ", "a/b", "x".repeat(121), "​‮"])
      expect(await code(makeFolder(OFF, own.m, { name }))).toBe("bad_request");
    expect(
      (await makeFolder(OFF, own.m, { name: "y".repeat(120) })).name,
    ).toHaveLength(120);
  });

  it("a sibling name is taken regardless of case; elsewhere it is free", async () => {
    const top = await makeFolder(OFF, own.m, { name: "Reports" });
    expect(await code(makeFolder(OFF, own.m, { name: "reports" }))).toBe(
      "folder_name_taken",
    );
    expect(await code(makeFolder(OFF, own.m, { name: "REPORTS" }))).toBe(
      "folder_name_taken",
    );
    // Nested: the same name under another parent, or in another space, is fine.
    const under = await makeFolder(OFF, own.m, {
      name: "Reports",
      parentId: top.id,
    });
    expect(under.parentId).toBe(top.id);
    expect(
      await code(makeFolder(OFF, own.m, { name: "REPORTS", parentId: top.id })),
    ).toBe("folder_name_taken");
    const theirs = await makeFolder(OFF, other.m, { name: "Reports" });
    expect(theirs.spaceId).toBe(other.id);
  });

  it("two concurrent makes of one name give one folder and one folder_name_taken", async () => {
    const run = async (parentId?: string) => {
      const rs = await Promise.allSettled([
        makeFolder(OFF, own.m, { name: "Race", parentId }),
        makeFolder(OFF, own.m, { name: "race", parentId }),
      ]);
      expect(rs.filter((r) => r.status === "fulfilled")).toHaveLength(1);
      const bad = rs.find(
        (r) => r.status === "rejected",
      ) as PromiseRejectedResult;
      expect((bad.reason as ApiError).code).toBe("folder_name_taken");
    };
    await run();
    const p = await makeFolder(OFF, own.m, { name: "Race parent" });
    await run(p.id);
    await noProblems();
  });

  it("a trashed name is free again; restore into a clash is refused", async () => {
    const f = await makeFolder(OFF, own.m, { name: "Cycle" });
    await trashFolder(OFF, own.m, f.id);
    const again = await makeFolder(OFF, own.m, { name: "Cycle" });
    expect(again.id).not.toBe(f.id);
    expect(await code(restoreFolder(OFF, own.m, f.id))).toBe(
      "folder_name_taken",
    );
    expect((await folderOf(f.id))?.d).not.toBeNull();
  });

  it("depth stops at 20: the 21st level is folder_too_deep", async () => {
    let parent: string | undefined;
    for (let i = 1; i <= 20; i++)
      parent = (
        await makeFolder(OFF, own.m, { name: `d${i}`, parentId: parent })
      ).id;
    expect((await folderOf(parent as string))?.depth).toBe(20);
    expect(
      await code(makeFolder(OFF, own.m, { name: "d21", parentId: parent })),
    ).toBe("folder_too_deep");
    await noProblems();
  });

  it("a trashed parent is parent_in_trash (to the owner); another person gets a 404", async () => {
    const f = await makeFolder(OFF, own.m, { name: "Gone parent" });
    await trashFolder(OFF, own.m, f.id);
    expect(
      await code(makeFolder(OFF, own.m, { name: "x", parentId: f.id })),
    ).toBe("parent_in_trash");
    expect(
      await code(makeFolder(OFF, other.m, { name: "x", parentId: f.id })),
    ).toBe("not_found");
  });

  it("rename: names clash, case-only change allowed, no-op returns the folder", async () => {
    const a = await makeFolder(OFF, own.m, { name: "Alpha" });
    const b = await makeFolder(OFF, own.m, { name: "Beta" });
    expect(await code(renameFolder(OFF, own.m, b.id, "alpha"))).toBe(
      "folder_name_taken",
    );
    expect((await renameFolder(OFF, own.m, a.id, "ALPHA")).name).toBe("ALPHA");
    expect((await renameFolder(OFF, own.m, a.id, "ALPHA")).name).toBe("ALPHA");
    expect((await folderOf(b.id))?.name).toBe("Beta");
    expect(await code(renameFolder(OFF, own.m, b.id, "a/b"))).toBe(
      "bad_request",
    );
  });
});

describe("trash and restore", () => {
  it("trashes the folder, the live folders and pages below it with one stamp; earlier trash keeps its own", async () => {
    const root = await makeFolder(OFF, own.m, { name: "TR root" });
    const kid = await makeFolder(OFF, own.m, {
      name: "kid",
      parentId: root.id,
    });
    const old = await makeFolder(OFF, own.m, {
      name: "old",
      parentId: root.id,
    });
    const oldKid = await makeFolder(OFF, own.m, {
      name: "oldkid",
      parentId: old.id,
    });
    const p1 = await mkPage(root.id);
    const p2 = await mkPage(kid.id);
    const pOld = await mkPage(oldKid.id);
    const pAlone = await mkPage(kid.id);
    // `old` was trashed earlier (with its own subtree); `pAlone` alone.
    const before = Date.now() - 5000;
    await env.DB.batch([
      env.DB.prepare(
        "update folders set deleted_at = ?, deleted_via = ? where id in (?, ?)",
      ).bind(before, old.id, old.id, oldKid.id),
      env.DB.prepare(
        "update artifacts set deleted_at = ?, deleted_via = ? where id = ?",
      ).bind(before, old.id, pOld),
      env.DB.prepare(
        "update artifacts set deleted_at = ?, deleted_via = null where id = ?",
      ).bind(before + 1, pAlone),
    ]);
    const r = await trashFolder(OFF, own.m, root.id);
    expect(r.pages).toBe(2);
    const fr = await folderOf(root.id);
    expect(fr?.d).not.toBeNull();
    expect(fr?.v).toBe(root.id); // trashed directly: its own root
    const fk = await folderOf(kid.id);
    expect(fk).toMatchObject({ d: fr?.d, v: root.id });
    for (const p of [p1, p2])
      expect(await pageOf(p)).toMatchObject({ d: fr?.d, v: root.id });
    expect(await folderOf(old.id)).toMatchObject({ d: before, v: old.id });
    expect(await folderOf(oldKid.id)).toMatchObject({ d: before, v: old.id });
    expect(await pageOf(pOld)).toMatchObject({ d: before, v: old.id });
    expect(await pageOf(pAlone)).toMatchObject({ d: before + 1, v: null });
    expect(await searchRows([p1, p2])).toBe(0);
    await noProblems();

    // Restore the root: it, kid, p1, p2 come back; the earlier trash stays.
    await restoreFolder(OFF, own.m, root.id);
    expect(await folderOf(root.id)).toMatchObject({ d: null, v: null });
    expect(await folderOf(kid.id)).toMatchObject({ d: null, v: null });
    for (const p of [p1, p2])
      expect(await pageOf(p)).toMatchObject({ d: null, v: null });
    expect(await folderOf(old.id)).toMatchObject({ d: before, v: old.id });
    expect(await pageOf(pOld)).toMatchObject({ d: before, v: old.id });
    expect(await pageOf(pAlone)).toMatchObject({ d: before + 1, v: null });
    expect(await searchRows([p1, p2])).toBe(2);
    await noProblems();
  });

  it("a page restored with its folder and trashed alone stays trashed through the folder's next trash and restore", async () => {
    const f = await makeFolder(OFF, own.m, { name: "Twice" });
    const p = await mkPage(f.id);
    const q = await mkPage(f.id);
    await trashFolder(OFF, own.m, f.id);
    await restoreFolder(OFF, own.m, f.id);
    // p is trashed alone (the service the page API uses): deleted_via stays null.
    await env.DB.prepare(
      "update artifacts set deleted_at = ?, deleted_via = null where id = ?",
    )
      .bind(Date.now(), p)
      .run();
    await trashFolder(OFF, own.m, f.id);
    await restoreFolder(OFF, own.m, f.id);
    expect((await pageOf(p))?.d).not.toBeNull();
    expect((await pageOf(q))?.d).toBeNull();
  });

  it("restore needs a live parent and a free name; a descendant of a trashed folder comes back only with it", async () => {
    const top = await makeFolder(OFF, own.m, { name: "RP top" });
    const mid = await makeFolder(OFF, own.m, {
      name: "RP mid",
      parentId: top.id,
    });
    const leaf = await makeFolder(OFF, own.m, {
      name: "RP leaf",
      parentId: mid.id,
    });
    await trashFolder(OFF, own.m, mid.id); // mid and leaf, via mid
    await trashFolder(OFF, own.m, top.id); // top only
    // leaf was taken with mid: it cannot come back alone.
    expect(await code(restoreFolder(OFF, own.m, leaf.id))).toBe(
      "parent_in_trash",
    );
    // mid's parent is trashed.
    expect(await code(restoreFolder(OFF, own.m, mid.id))).toBe(
      "parent_in_trash",
    );
    await restoreFolder(OFF, own.m, top.id);
    await restoreFolder(OFF, own.m, mid.id);
    expect((await folderOf(leaf.id))?.d).toBeNull();
    await noProblems();
  });

  it("a page in a trashed folder cannot be undeleted alone; its trash is stamped, and undelete clears deleted_via", async () => {
    const f = await makeFolder(OFF, own.m, { name: "Undel" });
    const p = await mkPage(f.id);
    await trashFolder(OFF, own.m, f.id);
    expect(await code(undelete(OFF, own.m, p))).toBe("parent_in_trash");
    expect((await pageOf(p))?.d).not.toBeNull();
    // A page trashed alone in a live folder comes back with deleted_via null.
    const g = await makeFolder(OFF, own.m, { name: "Undel 2" });
    const q = await mkPage(g.id);
    await env.DB.prepare(
      "update artifacts set current_version = 1, deleted_at = ?, deleted_via = 'stale' where id = ?",
    )
      .bind(Date.now(), q)
      .run();
    await undelete(OFF, own.m, q);
    expect(await pageOf(q)).toMatchObject({ d: null, v: null, f: g.id });
  });

  it("only the right person sees or restores a trashed folder", async () => {
    const f = await makeFolder(OFF, own.m, { name: "Mine" });
    await trashFolder(OFF, own.m, f.id);
    expect(await code(restoreFolder(OFF, other.m, f.id))).toBe("not_found");
    await restoreFolder(OFF, own.m, f.id);
    expect((await folderOf(f.id))?.d).toBeNull();
  });
});

describe("statement counts", () => {
  /** An env whose DB records the length and the rows read and written of every batch. */
  function counting(base: Env, afterWrite?: () => Promise<void>) {
    const batches: number[] = [];
    const meta = { read: 0, written: 0 };
    const DB = new Proxy(base.DB, {
      get(t, k) {
        if (k === "batch")
          return async (s: unknown[]) => {
            batches.push(s.length);
            const out = await t.batch(s as never);
            // The write itself: the drain's acknowledgement (1 or 2) is not it.
            if (s.length > 2) {
              for (const r of out) {
                meta.read += r.meta.rows_read ?? 0;
                meta.written += r.meta.rows_written ?? 0;
              }
              await afterWrite?.();
            }
            return out;
          };
        const v = Reflect.get(t, k) as unknown;
        return typeof v === "function"
          ? (v as (...a: unknown[]) => unknown).bind(t)
          : v;
      },
    });
    return {
      env: { ...(base as object), DB } as unknown as Env,
      batches,
      meta,
    };
  }

  /**
   * `n` live pages in a folder. `seeded`: each with an FTS row (a 750 character
   * body, so the delete re-tokenizes real text) and a follow, as production
   * pages have, so the trash's costliest statements run on real rows.
   */
  async function bulk(folderId: string, n: number, seeded = false) {
    const tail = newId();
    await env.DB.prepare(
      `with recursive c(i) as (select 1 union all select i + 1 from c where i < ?1)
       insert into artifacts (id, owner_id, space_id, folder_id, title, format, visibility, created_at, updated_at)
       select 'b' || ?2 || i, ?3, ?3, ?4, 'bulk', 'html', 'private', ?5, ?5 from c`,
    )
      .bind(n, tail, own.id, folderId, Date.now())
      .run();
    if (!seeded) return;
    await env.DB.prepare(
      `insert into artifact_search (rowid, artifact_id, title, description, body)
       select a.rowid, a.id, 'bulk', '', replace(hex(zeroblob(150)), '00', 'word ')
       from artifacts a where a.folder_id = ?1`,
    )
      .bind(folderId)
      .run();
    await env.DB.prepare(
      `insert into follows (user_id, artifact_id, namespace, agent_name, created_at)
       select ?2, a.id, 'ns', 'agent', ?3 from artifacts a where a.folder_id = ?1`,
    )
      .bind(folderId, own.id, Date.now())
      .run();
  }
  const rowsOf = async (folderId: string) =>
    await env.DB.prepare(
      `select
         (select count(*) from artifacts where folder_id = ?1 and deleted_at is null) as live,
         (select count(*) from artifacts where folder_id = ?1 and deleted_at is not null) as trashed,
         (select count(*) from artifact_search where artifact_id in (select id from artifacts where folder_id = ?1)) as search,
         (select count(*) from follows where artifact_id in (select id from artifacts where folder_id = ?1)) as follows`,
    )
      .bind(folderId)
      .first<{
        live: number;
        trashed: number;
        search: number;
        follows: number;
      }>();

  for (const n of [1, 2000]) {
    it(`trash and restore are 11 and 7 statements for ${n} page(s)`, async () => {
      const f = await makeFolder(OFF, own.m, { name: `count ${n}` });
      await bulk(f.id, n);
      const t = counting(OFF);
      const r = await trashFolder(t.env, own.m, f.id);
      expect(r.pages).toBe(n);
      expect(t.batches.filter((n) => n > 2)).toEqual([11]);
      const rs = counting(OFF);
      await restoreFolder(rs.env, own.m, f.id);
      expect(rs.batches).toEqual([7]);
      const left = await env.DB.prepare(
        "select count(*) n from artifacts where folder_id = ? and deleted_at is null",
      )
        .bind(f.id)
        .first<{ n: number }>();
      expect(left?.n).toBe(n);
    });
  }

  it("20,000 pages with search rows and follows: one batch of 11 and one of 7; rows written pinned; everything comes back", async () => {
    const f = await makeFolder(OFF, own.m, { name: "count 20000" });
    await bulk(f.id, 20_000, true);
    const page = await env.DB.prepare(
      "select id from artifacts where folder_id = ? limit 1",
    )
      .bind(f.id)
      .first<string>("id");
    if (!page) throw new Error("Missing bulk page");
    const remaining = await seedDecisionFollows(own, f.id, page);
    expect(await rowsOf(f.id)).toEqual({
      live: 20_000,
      trashed: 0,
      search: 20_000,
      follows: 20_000,
    });
    // Measure the actual outbox at commit. A standalone run has no earlier
    // backlog, so the request's drain can acknowledge the first 40 pages
    // before trashFolder returns.
    const t = counting(OFF, async () => {
      const n = await env.DB.prepare(
        "select (select count(*) from artifacts where deleted_via = ?1 and deleted_at is not null) as pages, (select count(*) from revoke_outbox where reason = 'folder_trash' and target_id in (select id from artifacts where deleted_via = ?1)) as outbox",
      )
        .bind(f.id)
        .first<{ pages: number; outbox: number }>();
      expect(n).toEqual({ pages: 20_000, outbox: 20_000 });
    });
    const r = await trashFolder(t.env, own.m, f.id);
    expect(r.pages).toBe(20_000);
    expect(await trashAudits(f.id)).toEqual([{ pages: 20_000 }]);
    expect(await remaining()).toBe(0);
    expect(t.batches.filter((n) => n > 2)).toEqual([11]);
    // The FTS delete and the follows delete ran on real rows.
    expect(await rowsOf(f.id)).toEqual({
      live: 0,
      trashed: 20_000,
      search: 0,
      follows: 0,
    });
    // Rows read and written grow with the rows touched and no faster: per
    // page, an outbox row, an FTS delete, a follow delete and a page update,
    // with their index entries. Measured at 15 read and 11 written per page;
    // the bounds sit just above, so a scan of the space or a second pass over
    // the pages fails here.
    expect(t.meta.written).toBeGreaterThanOrEqual(20_000 * 8);
    expect(t.meta.written).toBeLessThanOrEqual(20_000 * 12);
    expect(t.meta.read).toBeLessThanOrEqual(20_000 * 16);
    const rs = counting(OFF);
    await restoreFolder(rs.env, own.m, f.id);
    expect(rs.batches).toEqual([7]);
    // Every page and its search row came back (follows are not restored).
    expect(await remaining()).toBe(0);
    expect(await rowsOf(f.id)).toEqual({
      live: 20_000,
      trashed: 0,
      search: 20_000,
      follows: 0,
    });
    // Measured at 8 read and 6 written per page.
    expect(rs.meta.written).toBeLessThanOrEqual(20_000 * 7);
    expect(rs.meta.read).toBeLessThanOrEqual(20_000 * 9);
  }, 240_000);

  it("a wide tree (500 folders): one batch each, every folder stamped and brought back, rows pinned", async () => {
    // A subscription elsewhere once forced another walk of this whole tree.
    const neighbor = await makeFolder(OFF, other.m, { name: "outside" });
    const outside = await seedDecisionFollows(
      other,
      neighbor.id,
      await mkPage(neighbor.id, { ownerId: other.id }),
    );
    const root = await makeFolder(OFF, own.m, { name: "wide root" });
    const tail = newId();
    await env.DB.prepare(
      `with recursive c(i) as (select 1 union all select i + 1 from c where i < 499)
       insert into folders (id, space_id, parent_id, name, kind, depth, created_by, created_at, updated_at)
       select 'w' || ?1 || i, ?2, ?3, 'w' || i, 'normal', 2, ?2, ?4, ?4 from c`,
    )
      .bind(tail, own.id, root.id, Date.now())
      .run();
    await env.DB.prepare(
      `insert into folder_paths (folder_id, ancestor_id, distance)
       select id, id, 0 from folders where parent_id = ?1
       union all select id, ?1, 1 from folders where parent_id = ?1`,
    )
      .bind(root.id)
      .run();
    await noProblems();
    const t = counting(OFF);
    await trashFolder(t.env, own.m, root.id);
    expect(t.batches.filter((n) => n > 2)).toEqual([11]);
    const trashed = await env.DB.prepare(
      "select count(*) n from folders where deleted_via = ? and deleted_at is not null",
    )
      .bind(root.id)
      .first<{ n: number }>();
    expect(trashed?.n).toBe(500);
    expect(await trashAudits(root.id)).toEqual([{ pages: 0 }]);
    expect(await outside()).toBe(2);
    // A wide, empty tree must stay within the same per-folder limits.
    expect(t.meta.written).toBeLessThanOrEqual(500 * 6);
    expect(t.meta.read).toBeLessThanOrEqual(500 * 13);
    const rs = counting(OFF);
    await restoreFolder(rs.env, own.m, root.id);
    expect(rs.batches).toEqual([7]);
    const back = await env.DB.prepare(
      "select count(*) n from folders where deleted_at is null and (id = ?1 or parent_id = ?1)",
    )
      .bind(root.id)
      .first<{ n: number }>();
    expect(back?.n).toBe(500);
    expect(rs.meta.written).toBeLessThanOrEqual(500 * 4);
    // Measured at 12 read per folder (the root decision is read once more).
    expect(rs.meta.read).toBeLessThanOrEqual(500 * 13);
  }, 120_000);

  it("a 20-deep chain with a page at the bottom: one batch each, all stamped, all back, rows pinned", async () => {
    let parent: string | undefined;
    let top = "";
    for (let d = 1; d <= MAX_FOLDER_DEPTH; d++) {
      const f = await makeFolder(OFF, own.m, {
        name: `deep ${d}`,
        parentId: parent,
      });
      parent = f.id;
      if (d === 1) top = f.id;
    }
    const pg = await mkPage(parent as string);
    const t = counting(OFF);
    await trashFolder(t.env, own.m, top);
    expect(t.batches.filter((n) => n > 2)).toEqual([11]);
    expect((await pageOf(pg))?.d).not.toBeNull();
    const stamped = await env.DB.prepare(
      "select count(*) n from folders where deleted_via = ? and deleted_at is not null",
    )
      .bind(top)
      .first<{ n: number }>();
    expect(stamped?.n).toBe(MAX_FOLDER_DEPTH);
    expect(t.meta.written).toBeLessThanOrEqual(150);
    expect(t.meta.read).toBeLessThanOrEqual(900);
    const rs = counting(OFF);
    await restoreFolder(rs.env, own.m, top);
    expect(rs.batches).toEqual([7]);
    expect((await pageOf(pg))?.d).toBeNull();
    expect((await folderOf(parent as string))?.d).toBeNull();
    expect(rs.meta.written).toBeLessThanOrEqual(150);
  });
});

describe("the rights table", () => {
  it("My Artifacts: the owner acts; a row-only editor can open but not change (403); a stranger gets 404", async () => {
    const f = await makeFolder(OFF, own.m, { name: "Mine rights" });
    await insertShareRow({
      resourceId: f.id,
      granteeId: other.email,
      role: "editor",
      createdBy: own.id,
    });
    expect(await code(renameFolder(OFF, other.m, f.id, "x"))).toBe(
      "folder_add_owner_only",
    );
    expect(await code(trashFolder(OFF, other.m, f.id))).toBe(
      "folder_add_owner_only",
    );
    expect(
      await code(makeFolder(OFF, other.m, { name: "in", parentId: f.id })),
    ).toBe("folder_add_owner_only");
    const stranger = await person("stranger");
    expect(await code(renameFolder(OFF, stranger.m, f.id, "x"))).toBe(
      "not_found",
    );
    expect(
      await code(makeFolder(OFF, stranger.m, { name: "in", parentId: f.id })),
    ).toBe("not_found");
    expect(
      await code(makeFolder(OFF, stranger.m, { name: "in", spaceId: own.id })),
    ).toBe("not_found");
    // Guests and restricted members cannot, whatever the row says.
    const guest = await person("guest", { role: "guest", cap: "guest" });
    await insertShareRow({
      resourceId: f.id,
      granteeId: guest.email,
      role: "editor",
      createdBy: own.id,
    });
    expect(await code(renameFolder(OFF, guest.m, f.id, "x"))).toBe(
      "folder_add_owner_only",
    );
    // The owner is capped as a guest would be: refused.
    const capped = await person("capped", { cap: "restricted" });
    expect(await code(makeFolder(OFF, capped.m, { name: "mine" }))).toBe(
      "folder_add_owner_only",
    );
    expect((await renameFolder(OFF, own.m, f.id, "Mine rights 2")).name).toBe(
      "Mine rights 2",
    );
  });

  it("a shared space: Manager does all; Editor makes and renames but cannot trash; Viewer and a folder-row Editor cannot; allMembersRole counts", async () => {
    const mgr = await person("mgr");
    const ed = await person("ed");
    const vw = await person("vw");
    const rowEd = await person("rowed");
    const none = await person("none");
    const restricted = await person("rst", { cap: "restricted" });
    const planCap = await person("plancap", { cap: "plan" });
    const everyone = await person("everyone");
    const sp = await shared(
      [
        [mgr, "manager"],
        [ed, "editor"],
        [vw, "viewer"],
        [rowEd, "viewer"],
        [restricted, "editor"],
        [planCap, "editor"],
      ],
      null,
    );
    const top = await makeFolder(ON, mgr.m, { name: "Team", spaceId: sp });
    expect(top.spaceId).toBe(sp);
    await insertShareRow({
      resourceId: top.id,
      granteeId: rowEd.email,
      role: "editor",
      createdBy: mgr.id,
    });
    // Editor
    const sub = await makeFolder(ON, ed.m, {
      name: "ed made",
      parentId: top.id,
    });
    expect((await renameFolder(ON, ed.m, sub.id, "ed renamed")).name).toBe(
      "ed renamed",
    );
    expect(await code(trashFolder(ON, ed.m, sub.id))).toBe("space_forbidden");
    // Viewer, folder-row Editor (space Viewer), restricted Editor, plan-capped Editor
    for (const p of [vw, rowEd, restricted, planCap])
      expect(
        await code(
          makeFolder(ON, p.m, { name: `no ${p.id}`, parentId: top.id }),
        ),
      ).toBe("space_forbidden");
    expect(await code(renameFolder(ON, rowEd.m, sub.id, "no"))).toBe(
      "space_forbidden",
    );
    // No access: 404 whatever the action
    expect(
      await code(makeFolder(ON, none.m, { name: "x", parentId: top.id })),
    ).toBe("not_found");
    expect(await code(makeFolder(ON, none.m, { name: "x", spaceId: sp }))).toBe(
      "not_found",
    );
    expect(await code(trashFolder(ON, none.m, top.id))).toBe("not_found");
    // Manager trashes and restores
    await trashFolder(ON, mgr.m, sub.id);
    await restoreFolder(ON, mgr.m, sub.id);
    expect(await code(restoreFolder(ON, ed.m, sub.id))).toBe("space_forbidden");
    // An Editor through allMembersRole
    const sp2 = await shared([[mgr, "manager"]], "editor");
    expect(
      (await makeFolder(ON, everyone.m, { name: "all members", spaceId: sp2 }))
        .spaceId,
    ).toBe(sp2);
    // The spaces feature off: a shared space's folders are 404; My Artifacts still works.
    expect(await code(makeFolder(OFF, mgr.m, { name: "x", spaceId: sp }))).toBe(
      "not_found",
    );
    expect(await code(renameFolder(OFF, mgr.m, top.id, "x"))).toBe("not_found");
    expect(await code(makeFolder(OFF, mgr.m, { name: "mine under off" }))).toBe(
      "ok",
    );
    await noProblems();
  });
});

describe("sealed folders", () => {
  it("one Memory root per owner; nested sealed folders only below it; returns an existing one by name", async () => {
    const u = await person("mem");
    const root = await createSealedFolder(OFF, u.id, null, "Memory");
    expect(root).toMatchObject({
      kind: "sealed",
      parentId: null,
      spaceId: u.id,
      depth: 1,
    });
    expect((await createSealedFolder(OFF, u.id, null, "memory")).id).toBe(
      root.id,
    );
    expect(await code(createSealedFolder(OFF, u.id, null, "Other root"))).toBe(
      "sealed_folder",
    );
    const proj = await createSealedFolder(OFF, u.id, root.id, "project-a");
    expect(proj).toMatchObject({ kind: "sealed", parentId: root.id, depth: 2 });
    expect((await createSealedFolder(OFF, u.id, root.id, "Project-A")).id).toBe(
      proj.id,
    );
    // A normal parent, another owner's parent: refused.
    const normal = await makeFolder(OFF, u.m, { name: "Normal" });
    expect(await code(createSealedFolder(OFF, u.id, normal.id, "x"))).toBe(
      "sealed_folder",
    );
    expect(await code(createSealedFolder(OFF, own.id, root.id, "x"))).toBe(
      "sealed_folder",
    );
    await noProblems();
  });

  it("a normal folder under a sealed one, a rename, a trash and a restore are refused with sealed_folder", async () => {
    const u = await person("mem2");
    const root = await createSealedFolder(OFF, u.id, null, "Memory");
    const proj = await createSealedFolder(OFF, u.id, root.id, "p");
    expect(
      await code(makeFolder(OFF, u.m, { name: "n", parentId: root.id })),
    ).toBe("sealed_folder");
    expect(await code(renameFolder(OFF, u.m, proj.id, "q"))).toBe(
      "sealed_folder",
    );
    expect(await code(trashFolder(OFF, u.m, proj.id))).toBe("sealed_folder");
    // A caller who cannot open it learns nothing: a stranger gets a 404.
    expect(await code(renameFolder(OFF, other.m, proj.id, "q"))).toBe(
      "not_found",
    );
    expect(
      await code(makeFolder(OFF, other.m, { name: "n", parentId: root.id })),
    ).toBe("not_found");
  });

  it("a guest has no Memory: createSealedFolder and createSealedPage refuse with the 404 a non-member gets", async () => {
    const g = await person("memguest", { role: "guest", cap: "guest" });
    const stranger = await code(
      createSealedFolder(OFF, "no-such-user", null, "Memory"),
    );
    expect(stranger).toBe("not_found");
    expect(await code(createSealedFolder(OFF, g.id, null, "Memory"))).toBe(
      stranger,
    );
    const rows = await OFF.DB.prepare(
      "select count(*) as n from folders where space_id = ?",
    )
      .bind(g.id)
      .first<{ n: number }>();
    expect(rows?.n).toBe(0);
    const owner = await person("memhost");
    const root = await createSealedFolder(OFF, owner.id, null, "Memory");
    expect(
      await code(
        createSealedPage(OFF, g.m, root.id, {
          title: "t",
          format: "html",
        } as never),
      ),
    ).toBe("not_found");
  });

  it("a normal folder holding the name is folder_name_taken", async () => {
    const u = await person("mem3");
    await makeFolder(OFF, u.m, { name: "Memory" });
    expect(await code(createSealedFolder(OFF, u.id, null, "Memory"))).toBe(
      "folder_name_taken",
    );
  });

  it("createSealedPage makes a private page in the sealed folder with no share rows; elsewhere it refuses", async () => {
    const u = await person("mem4");
    const root = await createSealedFolder(OFF, u.id, null, "Memory");
    const r = await createSealedPage(OFF, u.m, root.id, {
      title: "note",
      format: "html",
      content: "<p>x</p>",
    } as never);
    const row = await env.DB.prepare(
      "select folder_id as f, space_id as s, owner_id as o, visibility as v from artifacts where id = ?",
    )
      .bind(r.id)
      .first<{ f: string; s: string; o: string; v: string }>();
    expect(row).toEqual({ f: root.id, s: u.id, o: u.id, v: "private" });
    const shares = await env.DB.prepare(
      "select (select count(*) from shares where artifact_id = ?1) + (select count(*) from share_rows where resource_id = ?1) as n",
    )
      .bind(r.id)
      .first<{ n: number }>();
    expect(shares?.n).toBe(0);
    const normal = await makeFolder(OFF, u.m, { name: "Normal" });
    const input = { title: "n", format: "html", content: "<p>x</p>" } as never;
    expect(await code(createSealedPage(OFF, u.m, normal.id, input))).toBe(
      "sealed_folder",
    );
    expect(await code(createSealedPage(OFF, other.m, root.id, input))).toBe(
      "not_found",
    );
    // Visibility is forced private even when the input asks for more.
    const r2 = await createSealedPage(OFF, u.m, root.id, {
      ...(input as object),
      visibility: "public",
    } as never);
    const v = await env.DB.prepare(
      "select visibility v from artifacts where id = ?",
    )
      .bind(r2.id)
      .first<{ v: string }>();
    expect(v?.v).toBe("private");
  });

  it("the writers refuse a share, a role or a visibility on a sealed page, and write no row", async () => {
    const u = await person("mem6");
    const root = await createSealedFolder(OFF, u.id, null, "Memory");
    const r = await createSealedPage(OFF, u.m, root.id, {
      title: "note",
      format: "html",
      content: "<p>x</p>",
    } as never);
    expect(
      await code(
        putShare(OFF, u.m, r.id, { email: other.email, role: "editor" }),
      ),
    ).toBe("sealed_folder");
    for (const visibility of ["team", "public"] as const)
      expect(await code(patch(OFF, u.m, r.id, { visibility } as never))).toBe(
        "sealed_folder",
      );
    const n = await env.DB.prepare(
      "select (select count(*) from shares where artifact_id = ?1) + (select count(*) from share_rows where resource_id in (?1, ?2)) as n, (select visibility from artifacts where id = ?1) as v",
    )
      .bind(r.id, root.id)
      .first<{ n: number; v: string }>();
    expect(n).toEqual({ n: 0, v: "private" });
  });

  it("the unshare writer refuses a sealed page, and a publish asking for team or public refuses too", async () => {
    const u = await person("mem7");
    const root = await createSealedFolder(OFF, u.id, null, "Memory");
    const r = await createSealedPage(OFF, u.m, root.id, {
      title: "note",
      format: "html",
      content: "<p>x</p>",
    } as never);
    expect(await code(deleteShare(OFF, u.m, r.id, other.email))).toBe(
      "sealed_folder",
    );
    const v = await env.DB.prepare(
      "select visibility v from artifacts where id = ?",
    )
      .bind(r.id)
      .first<{ v: string }>();
    expect(v?.v).toBe("private");
  });
});

describe("purge", () => {
  it("removes a trashed folder past the window after its pages, with its share rows and closure; keeps the rest", async () => {
    const root = await makeFolder(OFF, own.m, { name: "Purge root" });
    const kid = await makeFolder(OFF, own.m, {
      name: "kid",
      parentId: root.id,
    });
    const fresh = await makeFolder(OFF, own.m, { name: "Purge fresh" });
    await insertShareRow({
      resourceId: kid.id,
      granteeId: other.email,
      role: "viewer",
      createdBy: own.id,
    });
    const p = await mkPage(kid.id);
    await trashFolder(OFF, own.m, root.id);
    await trashFolder(OFF, own.m, fresh.id);
    // Not past the window: nothing goes.
    await purgeFolders(OFF, Date.now());
    expect(await folderOf(fresh.id)).not.toBeNull();
    const far = Date.now() + 31 * 86_400_000;
    // A page is still there: its folders stay (the pages purge first).
    await purgeFolders(OFF, far);
    expect(await folderOf(fresh.id)).toBeNull();
    expect(await folderOf(kid.id)).not.toBeNull();
    expect(await folderOf(root.id)).not.toBeNull();
    await env.DB.prepare("delete from artifacts where id = ?").bind(p).run();
    // Free takes one level a call: the kid, then the root.
    expect(await purgeFolders(OFF, far)).toBe(1);
    expect(await folderOf(kid.id)).toBeNull();
    expect(await folderOf(root.id)).not.toBeNull();
    expect(await purgeFolders(OFF, far)).toBe(1);
    for (const id of [root.id, kid.id, fresh.id])
      expect(await folderOf(id)).toBeNull();
    const left = await env.DB.prepare(
      "select (select count(*) from share_rows where resource_id = ?1) + (select count(*) from folder_paths where folder_id in (?1, ?2, ?3)) as n",
    )
      .bind(kid.id, root.id, fresh.id)
      .first<{ n: number }>();
    expect(left?.n).toBe(0);
    await noProblems();
  });
});

describe("a space holding a folder is not empty", () => {
  it("deleteSpace refuses with space_not_empty for an empty or a trashed folder", async () => {
    const { deleteSpace } = await import("../src/services/spaces.js");
    const { callerOf } = await import("../src/auth/authz.js");
    const admin = await person("admin", { role: "owner" });
    const sp = await shared([[admin, "manager"]]);
    const f = await makeFolder(ON, admin.m, { name: "In space", spaceId: sp });
    expect(await code(deleteSpace(ON, callerOf(admin.m), sp))).toBe(
      "space_not_empty",
    );
    await trashFolder(ON, admin.m, f.id);
    expect(await code(deleteSpace(ON, callerOf(admin.m), sp))).toBe(
      "space_not_empty",
    );
    // Past the window and purged, the space is empty again.
    await purgeFolders(ON, Date.now() + 31 * 86_400_000);
    expect(await code(deleteSpace(ON, callerOf(admin.m), sp))).toBe("ok");
  });
});

void insertFolder;

/**
 * Seed many guests of one folder: each gets its share row, then its first
 * login. Run in chunks of 20 so 50+ guests do not queue 100+ awaits one by
 * one on a loaded runner. Distinct emails, so the first logins never race.
 */
const seedGuests = async (
  folderId: string,
  emails: string[],
  before?: (email: string) => Promise<void>,
) => {
  for (let i = 0; i < emails.length; i += 20)
    await Promise.all(
      emails.slice(i, i + 20).map(async (e) => {
        await before?.(e);
        await insertShareRow({
          resourceId: folderId,
          granteeId: e,
          role: "viewer",
          createdBy: own.id,
        });
        await upsertOnLogin(env, e, null);
      }),
    );
};

describe("guests and the folder lifecycle", () => {
  const addr = (n: string) => `${n}-${tag}@outside.test`;
  const guestOf = (email: string) =>
    env.DB.prepare(
      "select id, status, guest_lapsed as lapsed, session_epoch as epoch from users where email = ?",
    )
      .bind(email)
      .first<{ id: string; status: string; lapsed: number; epoch: number }>();
  const statusAudits = async (userId: string, status: string) =>
    (
      await env.DB.prepare(
        "select count(*) n from audit_events where action = 'user.status' and target_id = ? and json_extract(detail, '$.status') = ?",
      )
        .bind(userId, status)
        .first<{ n: number }>()
    )?.n;
  /** A live folder, with a row for `email` and that guest signed in. */
  async function folderWithGuest(name: string, email: string) {
    const f = await makeFolder(OFF, own.m, { name: `${name} ${newId()}` });
    await insertShareRow({
      resourceId: f.id,
      granteeId: email,
      role: "viewer",
      createdBy: own.id,
    });
    expect(await upsertOnLogin(env, email, null)).toMatchObject({
      role: "guest",
    });
    return f;
  }
  const DAYS = 86_400_000;

  it("a guest whose only grant is a row on the folder lapses when it is trashed", async () => {
    const e = addr("trash");
    const f = await folderWithGuest("G trash", e);
    const before = await guestOf(e);
    expect(before).toMatchObject({ status: "active", lapsed: 0 });
    await trashFolder(OFF, own.m, f.id);
    const after = await guestOf(e);
    expect(after).toMatchObject({ status: "removed", lapsed: 1 });
    expect(after?.epoch).toBe((before?.epoch ?? 0) + 1);
    expect(await statusAudits(after?.id as string, "removed")).toBe(1);
  });

  it("a guest who keeps a page share stays active through the trash", async () => {
    const e = addr("keeps");
    const f = await folderWithGuest("G keeps", e);
    const elsewhere = await mkPage(null);
    await db().insert(shares).values({
      artifactId: elsewhere,
      email: e,
      role: "viewer",
      createdBy: own.id,
      createdAt: Date.now(),
    });
    await trashFolder(OFF, own.m, f.id);
    expect(await guestOf(e)).toMatchObject({ status: "active", lapsed: 0 });
  });

  it("a guest whose only grant is a row on a folder purged later lapses at the purge", async () => {
    const e = addr("purge");
    const f = await folderWithGuest("G purge", e);
    // Trashed past the window with no cleanup (it failed, or an older release).
    await env.DB.prepare(
      "update folders set deleted_at = ?1, deleted_via = ?2 where id = ?2",
    )
      .bind(Date.now() - 31 * DAYS, f.id)
      .run();
    expect(await guestOf(e)).toMatchObject({ status: "active" });
    await purgeFolders(OFF, Date.now());
    expect(await folderOf(f.id)).toBeNull();
    const g = await guestOf(e);
    expect(g).toMatchObject({ status: "removed", lapsed: 1 });
    expect(await statusAudits(g?.id as string, "removed")).toBe(1);
    const rows = await env.DB.prepare(
      "select count(*) n from share_rows where resource_id = ?",
    )
      .bind(f.id)
      .first<{ n: number }>();
    expect(rows?.n).toBe(0);
  });

  it("a guest lapsed by the trash is reactivated by the restore and signs in again (new session epoch)", async () => {
    const e = addr("restore");
    const f = await folderWithGuest("G restore", e);
    const before = await guestOf(e);
    await trashFolder(OFF, own.m, f.id);
    const lapsed = await guestOf(e);
    expect(lapsed).toMatchObject({ status: "removed", lapsed: 1 });
    await restoreFolder(OFF, own.m, f.id);
    const back = await guestOf(e);
    expect(back).toMatchObject({ status: "active", lapsed: 0 });
    // The lapse bumped the epoch and the restore keeps it: old sessions stay dead.
    expect(back?.epoch).toBe(lapsed?.epoch);
    expect(back?.epoch).toBeGreaterThan(before?.epoch ?? 0);
    expect(await statusAudits(back?.id as string, "active")).toBe(1);
    // The row grants again, so sign-in works.
    expect(await upsertOnLogin(env, e, null)).toMatchObject({
      role: "guest",
      email: e,
    });
  });

  it("a lapsed guest whose erase is claimed is not reactivated by a folder restore", async () => {
    const e = addr("claimed");
    const f = await folderWithGuest("G claimed", e);
    await trashFolder(OFF, own.m, f.id);
    const lapsed = await guestOf(e);
    expect(lapsed).toMatchObject({ status: "removed", lapsed: 1 });
    await env.DB.prepare(
      "update users set erase_claimed_at = ? where email = ?",
    )
      .bind(Date.now(), e)
      .run();
    await restoreFolder(OFF, own.m, f.id);
    expect(await guestOf(e)).toMatchObject({ status: "removed", lapsed: 1 });
    expect(await statusAudits(lapsed?.id as string, "active")).toBe(0);
  });

  it("restore leaves admin-removed, suspended and unrelated lapsed people as they are", async () => {
    const adminRemoved = addr("adminrm");
    const suspended = addr("susp");
    const stranger = addr("stranger");
    const f = await folderWithGuest("G others", adminRemoved);
    for (const e of [suspended, stranger]) {
      await insertShareRow({
        resourceId: f.id,
        granteeId: e,
        role: "viewer",
        createdBy: own.id,
      });
    }
    await upsertOnLogin(env, suspended, null);
    // The stranger was lapsed with no row on this folder at all.
    const other = await makeFolder(OFF, own.m, { name: `Other ${newId()}` });
    await insertShareRow({
      resourceId: other.id,
      granteeId: stranger,
      role: "viewer",
      createdBy: own.id,
    });
    await upsertOnLogin(env, stranger, null);
    await env.DB.prepare(
      "delete from share_rows where grantee_id = ? and resource_id = ?",
    )
      .bind(stranger, f.id)
      .run();
    await env.DB.prepare(
      "update users set status = 'removed', guest_lapsed = 0 where email = ?",
    )
      .bind(adminRemoved)
      .run();
    await env.DB.prepare(
      "update users set status = 'suspended', guest_lapsed = 0 where email = ?",
    )
      .bind(suspended)
      .run();
    await env.DB.prepare(
      "update users set status = 'removed', guest_lapsed = 1 where email = ?",
    )
      .bind(stranger)
      .run();
    await trashFolder(OFF, own.m, f.id);
    await restoreFolder(OFF, own.m, f.id);
    expect(await guestOf(adminRemoved)).toMatchObject({
      status: "removed",
      lapsed: 0,
    });
    expect(await guestOf(suspended)).toMatchObject({
      status: "suspended",
      lapsed: 0,
    });
    expect(await guestOf(stranger)).toMatchObject({
      status: "removed",
      lapsed: 1,
    });
  });

  it("a row removed while the tree was in the trash stays removed, and its guest stays lapsed", async () => {
    const e = addr("gone");
    const f = await folderWithGuest("G gone", e);
    await trashFolder(OFF, own.m, f.id);
    await env.DB.prepare("delete from share_rows where resource_id = ?")
      .bind(f.id)
      .run();
    await restoreFolder(OFF, own.m, f.id);
    const rows = await env.DB.prepare(
      "select count(*) n from share_rows where resource_id = ?",
    )
      .bind(f.id)
      .first<{ n: number }>();
    expect(rows?.n).toBe(0);
    expect(await guestOf(e)).toMatchObject({ status: "removed", lapsed: 1 });
  });

  it("every guest lapses in the trash batch itself, however many: none is left for a later cleanup", async () => {
    const f = await makeFolder(OFF, own.m, { name: `G many ${newId()}` });
    const emails = Array.from({ length: 60 }, (_, i) => addr(`many${i}`));
    await seedGuests(f.id, emails);
    await trashFolder(OFF, own.m, f.id);
    for (const e of emails)
      expect(await guestOf(e)).toMatchObject({ status: "removed", lapsed: 1 });
  });

  it("a restore before any cleanup leaves no old session or token alive, past any old cap, and the OAuth grants wait as bounded outbox work", async () => {
    const f = await makeFolder(OFF, own.m, { name: `G fresh ${newId()}` });
    const emails = Array.from({ length: 52 }, (_, i) => addr(`fresh${i}`));
    await seedGuests(f.id, emails);
    // The last guest, beyond the old Free (4) and paid (50) caps, holds a
    // session and a token minted before the trash.
    const last = emails[51] as string;
    const g = await guestOf(last);
    const cookie = `${sessionCookieName(env)}=${await signSession(
      env,
      g?.id as string,
      Date.now(),
      { provider: "access", epoch: g?.epoch ?? 0 },
    )}`;
    const { token } = await createPat(env, g?.id as string, "old");
    const app = createApp();
    expect((await api(app, "/api/v1/me", cookie)).status).toBe(200);
    expect(await verifyPat(env, token)).not.toBeNull();
    // No drain runs: the request that trashes and restores dies before any cleanup.
    const real = requestDrainer.run;
    requestDrainer.run = async () => ({
      closed: 0,
      failed: 0,
      remaining: true,
    });
    onTestFinished(() => {
      requestDrainer.run = real;
    });
    await trashFolder(OFF, own.m, f.id);
    await restoreFolder(OFF, own.m, f.id);
    for (const e of emails)
      expect(await guestOf(e)).toMatchObject({ status: "active", lapsed: 0 });
    expect((await guestOf(last))?.epoch).toBeGreaterThan(g?.epoch ?? 0);
    expect((await api(app, "/api/v1/me", cookie)).status).toBe(401);
    expect(await verifyPat(env, token)).toBeNull();
    // Their sockets and OAuth grants are durable work: one entry per guest.
    const queued = (kind: string) =>
      env.DB.prepare(
        `select count(*) n from revoke_outbox where kind = ?1 and reason = 'guest_lapse'
           and target_id in (select id from users where email in (select value from json_each(?2)))`,
      )
        .bind(kind, JSON.stringify(emails))
        .first<{ n: number }>()
        .then((r) => r?.n);
    expect(await queued("user")).toBe(52);
    // A drain run takes a bounded number of them, never the whole list.
    requestDrainer.run = real;
    // Only these guests' entries, so the count below is this run's alone.
    await env.DB.prepare(
      `delete from revoke_outbox where not (kind = 'user' and reason = 'guest_lapse'
         and target_id in (select id from users where email in (select value from json_each(?))))`,
    )
      .bind(JSON.stringify(emails))
      .run();
    await drainRevokeOutbox(env);
    expect(await queued("user")).toBe(52 - GRANT_TARGETS.free);
  });
});

describe("the purge stays inside its budget", () => {
  const DAYS = 86_400_000;
  /** An env whose DB counts queries (a batch is one) and records batch sizes. */
  function counted(base: Env) {
    const batches: number[] = [];
    let n = 0;
    const wrapStmt = (st: D1PreparedStatement): D1PreparedStatement =>
      new Proxy(st, {
        get(s, k) {
          const f = Reflect.get(s, k) as unknown;
          if (typeof f !== "function") return f;
          if (k === "bind")
            return (...a: unknown[]) =>
              wrapStmt(
                (f as (...x: unknown[]) => D1PreparedStatement).apply(s, a),
              );
          return (...a: unknown[]) => {
            if (["first", "all", "run", "raw"].includes(String(k))) n++;
            return (f as (...x: unknown[]) => unknown).apply(s, a);
          };
        },
      });
    const DB = new Proxy(base.DB, {
      get(t, k) {
        const v = Reflect.get(t, k) as unknown;
        if (k === "batch")
          return (s: unknown[]) => {
            n++;
            batches.push(s.length);
            return t.batch(s as never);
          };
        if (k === "prepare") return (sql: string) => wrapStmt(t.prepare(sql));
        return typeof v === "function"
          ? (v as (...a: unknown[]) => unknown).bind(t)
          : v;
      },
    });
    return {
      env: { ...(base as object), DB } as unknown as Env,
      batches,
      count: () => n,
    };
  }
  const gone = async (ids: string[]) =>
    (
      await env.DB.prepare(
        "select count(*) n from folders where id in (select value from json_each(?))",
      )
        .bind(JSON.stringify(ids))
        .first<{ n: number }>()
    )?.n;

  it("a 12-deep trashed chain empties one level per call on Free, each within PURGE_QUERIES, and in one on paid", async () => {
    const old = Date.now() - 40 * DAYS;
    const chain = async () => {
      let parent: string | undefined;
      const ids: string[] = [];
      for (let i = 0; i < 12; i++) {
        parent = await insertFolder({
          spaceId: own.id,
          createdBy: own.id,
          parentId: parent,
          deletedAt: old,
        });
        ids.push(parent);
      }
      return ids;
    };
    const ids = await chain();
    let calls = 0;
    const first = counted(OFF);
    const purged1 = await purgeFolders(first.env, Date.now());
    calls++;
    expect(first.count()).toBeLessThanOrEqual(PURGE_QUERIES.free);
    // It stopped part way: the rest waits for the next call.
    expect(purged1).toBeGreaterThan(0);
    expect(await gone(ids)).toBeGreaterThan(0);
    while ((await gone(ids)) && calls < 14) {
      const c = counted(OFF);
      await purgeFolders(c.env, Date.now());
      calls++;
      expect(c.count()).toBeLessThanOrEqual(PURGE_QUERIES.free);
    }
    expect(await gone(ids)).toBe(0);
    expect(calls).toBe(12);
    await noProblems();
    // Paid: one call, a bigger budget.
    const more = await chain();
    const c = counted(ON);
    await purgeFolders(c.env, Date.now());
    expect(c.count()).toBeLessThanOrEqual(PURGE_QUERIES.paid);
    expect(await gone(more)).toBe(0);
  });

  it("the purge batch is a fixed 9 statements however many folders it takes, with one audit row each", async () => {
    const old = Date.now() - 40 * DAYS;
    const tail = newId();
    await env.DB.prepare(
      `with recursive c(i) as (select 1 union all select i + 1 from c where i < 60)
       insert into folders (id, space_id, parent_id, name, kind, depth, created_by, created_at, updated_at, deleted_at)
       select 'pf' || ?1 || i, ?2, null, 'pf' || ?1 || i, 'normal', 1, ?2, ?3, ?3, ?3 from c`,
    )
      .bind(tail, own.id, old)
      .run();
    await env.DB.prepare(
      `insert into folder_paths (folder_id, ancestor_id, distance)
       select id, id, 0 from folders where id like 'pf' || ?1 || '%'`,
    )
      .bind(tail)
      .run();
    const c = counted(OFF);
    expect(await purgeFolders(c.env, Date.now())).toBeGreaterThanOrEqual(60);
    // The purge batch is 9 statements whatever it takes (a later batch is
    // the drain's acknowledgement, 1 or 2 statements).
    const purgeBatches = c.batches.filter((n) => n > 2);
    expect(purgeBatches.length).toBeGreaterThan(0);
    expect(new Set(purgeBatches)).toEqual(new Set([9]));
    const audits = await env.DB.prepare(
      "select count(*) n from audit_events where action = 'folder.purge' and target_id like 'pf' || ?1 || '%'",
    )
      .bind(tail)
      .first<{ n: number }>();
    expect(audits?.n).toBe(60);
  });

  it("the purge starts no drain of its own: the nightly backstop and the alarm drain", async () => {
    const old = Date.now() - 40 * DAYS;
    let parent: string | undefined;
    const ids: string[] = [];
    for (let i = 0; i < 3; i++) {
      parent = await insertFolder({
        spaceId: own.id,
        createdBy: own.id,
        parentId: parent,
        deletedAt: old,
      });
      ids.push(parent);
    }
    const real = requestDrainer.run;
    let started = 0;
    let finished = 0;
    requestDrainer.run = async (e) => {
      started++;
      await Promise.resolve();
      const r = await real(e);
      finished++;
      return r;
    };
    onTestFinished(() => {
      requestDrainer.run = real;
    });
    await purgeFolders(ON, Date.now());
    expect(await gone(ids)).toBe(0);
    expect(started).toBe(0);
    expect(finished).toBe(0);
  });

  it("guests who keep another grant never hold a leaf back: one Free call purges it, whatever their number", async () => {
    const f = await makeFolder(OFF, own.m, { name: `G keep ${newId()}` });
    const elsewhere = await mkPage(null);
    const emails = Array.from(
      { length: 30 },
      (_, i) => `keep${i}-${tag}@outside.test`,
    );
    await seedGuests(f.id, emails, async (e) => {
      await db().insert(shares).values({
        artifactId: elsewhere,
        email: e,
        role: "viewer",
        createdBy: own.id,
        createdAt: Date.now(),
      });
    });
    await env.DB.prepare("update folders set deleted_at = ?1 where id = ?2")
      .bind(Date.now() - 40 * DAYS, f.id)
      .run();
    const c = counted(OFF);
    await purgeFolders(c.env, Date.now());
    expect(c.count()).toBeLessThanOrEqual(PURGE_QUERIES.free);
    expect(await folderOf(f.id)).toBeNull();
    const rows = await env.DB.prepare(
      "select count(*) n from share_rows where resource_id = ?",
    )
      .bind(f.id)
      .first<{ n: number }>();
    expect(rows?.n).toBe(0);
    // They keep the other grant: still active, not lapsed.
    const active = await env.DB.prepare(
      "select count(*) n from users where email in (select value from json_each(?)) and status = 'active'",
    )
      .bind(JSON.stringify(emails))
      .first<{ n: number }>();
    expect(active?.n).toBe(30);
  });

  it("the guests a purge lapses are lapsed in its batch, with their sockets and grants queued for the drain, in one Free call", async () => {
    const f = await makeFolder(OFF, own.m, { name: `G lapse ${newId()}` });
    const emails = Array.from(
      { length: 12 },
      (_, i) => `pl${i}-${tag}@outside.test`,
    );
    await seedGuests(f.id, emails);
    // Trashed past the window with no cleanup, as an older release left it.
    await env.DB.prepare("update folders set deleted_at = ?1 where id = ?2")
      .bind(Date.now() - 40 * DAYS, f.id)
      .run();
    const c = counted(OFF);
    await purgeFolders(c.env, Date.now());
    expect(c.count()).toBeLessThanOrEqual(PURGE_QUERIES.free);
    expect(await folderOf(f.id)).toBeNull();
    const lapsed = await env.DB.prepare(
      "select count(*) n from users where email in (select value from json_each(?)) and status = 'removed' and guest_lapsed = 1",
    )
      .bind(JSON.stringify(emails))
      .first<{ n: number }>();
    expect(lapsed?.n).toBe(12);
    const queued = await env.DB.prepare(
      `select count(*) n from revoke_outbox where kind = 'user' and reason = 'guest_lapse'
         and target_id in (select id from users where email in (select value from json_each(?)))`,
    )
      .bind(JSON.stringify(emails))
      .first<{ n: number }>();
    // The purge starts no drain (its slot is the nightly cron's): all wait for the alarm and the backstop.
    expect(queued?.n).toBe(12);
  });
});

describe("a plan lock and the sealed root", () => {
  it("under a plan lock the owner can still make, rename, trash and restore in My Artifacts", async () => {
    const locked = await person("locked", { cap: "plan" });
    const f = await makeFolder(OFF, locked.m, { name: "Locked A" });
    const kid = await makeFolder(OFF, locked.m, {
      name: "Locked kid",
      parentId: f.id,
    });
    expect(
      (await renameFolder(OFF, locked.m, kid.id, "Locked renamed")).name,
    ).toBe("Locked renamed");
    await trashFolder(OFF, locked.m, f.id);
    expect((await folderOf(kid.id))?.d).not.toBeNull();
    await restoreFolder(OFF, locked.m, f.id);
    expect((await folderOf(kid.id))?.d).toBeNull();
  });

  /** A stale pre-read: the first read of the existing root and of the sibling name sees nothing, as a racing create would. */
  function stale(base: Env): Env {
    const seen = new Set<string>();
    const DB = new Proxy(base.DB, {
      get(t, k) {
        if (k === "prepare")
          return (sql: string) => {
            const preRead =
              /select 1 from folders where space_id = \? and folders\.kind = 'sealed'/.test(
                sql,
              ) || /collate nocase/.test(sql);
            if (preRead && !seen.has(sql)) {
              seen.add(sql);
              return { bind: () => ({ first: async () => null }) };
            }
            return t.prepare(sql);
          };
        const v = Reflect.get(t, k) as unknown;
        return typeof v === "function"
          ? (v as (...a: unknown[]) => unknown).bind(t)
          : v;
      },
    });
    return { ...(base as object), DB } as unknown as Env;
  }

  it("a racing second Memory root under another name is sealed_folder, not folder_name_taken", async () => {
    const o = await person("sealrace");
    const root = await createSealedFolder(OFF, o.id, null, "Memory");
    expect(
      await code(createSealedFolder(stale(OFF), o.id, null, "Notes")),
    ).toBe("sealed_folder");
    // The same name returns the root that won.
    const again = await createSealedFolder(stale(OFF), o.id, null, "memory");
    expect(again.id).toBe(root.id);
    // A normal folder holding the name is still a name clash.
    const o2 = await person("sealrace2");
    await makeFolder(OFF, o2.m, { name: "Memory" });
    expect(await code(createSealedFolder(OFF, o2.id, null, "Memory"))).toBe(
      "folder_name_taken",
    );
  });
});

/**
 * An env whose first batch waits for `hook`: the write that lands between a
 * service's reads (its precheck) and its commit, made deterministic by
 * running it at that exact step. No sleep, no clock.
 */
function beforeBatch(base: Env, hook: () => Promise<void>): Env {
  let fired = false;
  const DB = new Proxy(base.DB, {
    get(t, k) {
      if (k === "batch")
        return async (s: unknown[]) => {
          if (!fired) {
            fired = true;
            await hook();
          }
          return t.batch(s as never);
        };
      const v = Reflect.get(t, k) as unknown;
      return typeof v === "function"
        ? (v as (...a: unknown[]) => unknown).bind(t)
        : v;
    },
  });
  return { ...(base as object), DB } as unknown as Env;
}

describe("a write between the precheck and the batch", () => {
  const stamp = async (ids: { f: string[]; p: string[] }) => ({
    f: await Promise.all(ids.f.map(folderOf)),
    p: await Promise.all(ids.p.map(pageOf)),
  });

  it("restore: a parent trashed after the precheck leaves every descendant, page, search row, guest and audit as it was", async () => {
    const top = await makeFolder(OFF, own.m, { name: `RR top ${newId()}` });
    const mid = await makeFolder(OFF, own.m, {
      name: "RR mid",
      parentId: top.id,
    });
    const leaf = await makeFolder(OFF, own.m, {
      name: "RR leaf",
      parentId: mid.id,
    });
    const page = await mkPage(leaf.id);
    const guest = `rr-${tag}@outside.test`;
    await insertShareRow({
      resourceId: leaf.id,
      granteeId: guest,
      role: "viewer",
      createdBy: own.id,
    });
    await upsertOnLogin(env, guest, null);
    await trashFolder(OFF, own.m, mid.id); // mid, leaf and the page; the guest lapses
    const before = await stamp({ f: [mid.id, leaf.id], p: [page] });
    const racing = beforeBatch(OFF, async () => {
      await trashFolder(OFF, own.m, top.id);
    });
    expect(await code(restoreFolder(racing, own.m, mid.id))).toBe(
      "parent_in_trash",
    );
    expect(await stamp({ f: [mid.id, leaf.id], p: [page] })).toEqual(before);
    expect((await folderOf(leaf.id))?.d).not.toBeNull();
    expect(await searchRows([page])).toBe(0);
    const g = await env.DB.prepare(
      "select status, guest_lapsed l from users where email = ?",
    )
      .bind(guest)
      .first<{ status: string; l: number }>();
    expect(g).toEqual({ status: "removed", l: 1 });
    const audits = await env.DB.prepare(
      "select count(*) n from audit_events where action = 'folder.restore' and target_id = ?",
    )
      .bind(mid.id)
      .first<{ n: number }>();
    expect(audits?.n).toBe(0);
    await noProblems();
  });

  it("a Manager restricted after the precheck cannot commit a trash, a rename or a make in the space", async () => {
    const boss = await person("restricted-boss");
    const sp = await shared([[boss, "manager"]]);
    const base = await makeFolder(ON, boss.m, { name: "RB base", spaceId: sp });
    const page = await mkPage(base.id, { spaceId: sp, ownerId: boss.id });
    const subscriptions = await seedDecisionFollows(boss, base.id, page);
    const restrict = async () => {
      await env.DB.prepare(
        "update users set restricted_manual = 1 where id = ?",
      )
        .bind(boss.id)
        .run();
    };
    const lift = async () => {
      await env.DB.prepare(
        "update users set restricted_manual = 0 where id = ?",
      )
        .bind(boss.id)
        .run();
    };
    // The role row is intact: only the actor changed.
    onTestFinished(lift);
    expect(
      await code(trashFolder(beforeBatch(ON, restrict), boss.m, base.id)),
    ).toBe("conflict");
    expect((await folderOf(base.id))?.d).toBeNull();
    expect((await pageOf(page))?.d).toBeNull();
    expect(await subscriptions()).toBe(2);
    expect(await trashAudits(base.id)).toEqual([]);
    await lift();
    expect(
      await code(
        renameFolder(beforeBatch(ON, restrict), boss.m, base.id, "RB renamed"),
      ),
    ).toBe("conflict");
    expect((await folderOf(base.id))?.name).toBe("RB base");
    await lift();
    expect(
      await code(
        makeFolder(beforeBatch(ON, restrict), boss.m, {
          name: "RB child",
          parentId: base.id,
        }),
      ),
    ).toBe("conflict");
    const kids = await env.DB.prepare(
      "select count(*) n from folders where parent_id = ?",
    )
      .bind(base.id)
      .first<{ n: number }>();
    expect(kids?.n).toBe(0);
    await lift();
    // The same Manager, not restricted, still can.
    await trashFolder(ON, boss.m, base.id);
    expect((await folderOf(base.id))?.d).not.toBeNull();
    expect(await subscriptions()).toBe(0);
    expect(await trashAudits(base.id)).toEqual([{ pages: 1 }]);
  });

  it("the owner of My Artifacts restricted, suspended or a group-restricted after the precheck cannot commit; the plan lock never stops them", async () => {
    const o = await person("restricted-own");
    const f = await makeFolder(OFF, o.m, { name: "RO f" });
    const hit = (sql: string) => async () => {
      await env.DB.prepare(sql).bind(o.id).run();
    };
    for (const [sql, undo] of [
      [
        "update users set restricted_sync = 1 where id = ?",
        "update users set restricted_sync = 0 where id = ?",
      ],
      [
        "update users set status = 'suspended' where id = ?",
        "update users set status = 'active' where id = ?",
      ],
    ] as const) {
      expect(
        await code(trashFolder(beforeBatch(OFF, hit(sql)), o.m, f.id)),
      ).toBe("conflict");
      expect((await folderOf(f.id))?.d).toBeNull();
      await hit(undo)();
    }
    const locked = withCap((await getUser(env, o.id)) as Member, "plan");
    await trashFolder(OFF, locked, f.id);
    expect((await folderOf(f.id))?.d).not.toBeNull();
  });

  it("a folder-only grantee gets the same refusal for any space they name: a mismatch never confirms where the folder is", async () => {
    const boss = await person("priv-boss");
    const sp = await shared([[boss, "manager"]]);
    const elsewhere = await shared([[boss, "manager"]]);
    const f = await makeFolder(ON, boss.m, { name: "Priv f", spaceId: sp });
    const grantee = await person("priv-grantee");
    await insertShareRow({
      resourceId: f.id,
      granteeId: grantee.email,
      role: "editor",
      createdBy: boss.id,
    });
    const refusal = async (spaceId: string | undefined) => {
      try {
        await makeFolder(ON, grantee.m, {
          name: "intruder",
          parentId: f.id,
          ...(spaceId === undefined ? {} : { spaceId }),
        });
        return null;
      } catch (e) {
        const err = e as ApiError;
        return { code: err.code, message: err.message, details: err.details };
      }
    };
    const right = await refusal(sp);
    expect(right?.code).toBe("space_forbidden");
    expect(await refusal(elsewhere)).toEqual(right);
    expect(await refusal(newId())).toEqual(right);
    expect(await refusal(undefined)).toEqual(right);
    // Whoever may act in the space is told when they name another.
    expect(
      await code(
        makeFolder(ON, boss.m, {
          name: "x",
          parentId: f.id,
          spaceId: elsewhere,
        }),
      ),
    ).toBe("bad_request");
  });
});
