import { env } from "cloudflare:workers";
import { type Member, newId } from "@oa/shared";
import { beforeAll, describe, expect, it } from "vitest";
import { withCap } from "../src/auth/authz.js";
import { getDb } from "../src/db/client.js";
import { artifacts, spaceMembers, spaces } from "../src/db/schema.js";
import type { Env } from "../src/env.js";
import { ApiError } from "../src/http/errors.js";
import { patch, undelete } from "../src/services/artifacts.js";
import {
  createSealedFolder,
  createSealedPage,
  makeFolder,
  purgeFolders,
  purgeSealedOf,
  renameFolder,
  restoreFolder,
  trashFolder,
} from "../src/services/folders.js";
import { seedSearchStmt } from "../src/services/search.js";
import { putShare } from "../src/services/shares.js";
import { getUser } from "../src/services/users.js";
import {
  closureProblems,
  insertFolder,
  insertShareRow,
} from "./folder-fixtures.js";
import { login } from "./helpers.js";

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
  /** An env whose DB records the length of every batch. */
  function counting(base: Env) {
    const batches: number[] = [];
    const DB = new Proxy(base.DB, {
      get(t, k) {
        if (k === "batch")
          return (s: unknown[]) => {
            batches.push(s.length);
            return t.batch(s as never);
          };
        const v = Reflect.get(t, k) as unknown;
        return typeof v === "function"
          ? (v as (...a: unknown[]) => unknown).bind(t)
          : v;
      },
    });
    return { env: { ...(base as object), DB } as unknown as Env, batches };
  }

  async function bulk(folderId: string, n: number) {
    const tail = newId();
    await env.DB.prepare(
      `with recursive c(i) as (select 1 union all select i + 1 from c where i < ?1)
       insert into artifacts (id, owner_id, space_id, folder_id, title, format, visibility, created_at, updated_at)
       select 'b' || ?2 || i, ?3, ?3, ?4, 'bulk', 'html', 'private', ?5, ?5 from c`,
    )
      .bind(n, tail, own.id, folderId, Date.now())
      .run();
  }

  for (const n of [1, 2000]) {
    it(`trash and restore are 6 and 5 statements for ${n} page(s)`, async () => {
      const f = await makeFolder(OFF, own.m, { name: `count ${n}` });
      await bulk(f.id, n);
      const t = counting(OFF);
      const r = await trashFolder(t.env, own.m, f.id);
      expect(r.pages).toBe(n);
      expect(t.batches).toEqual([6]);
      const rs = counting(OFF);
      await restoreFolder(rs.env, own.m, f.id);
      expect(rs.batches).toEqual([5]);
      const left = await env.DB.prepare(
        "select count(*) n from artifacts where folder_id = ? and deleted_at is null",
      )
        .bind(f.id)
        .first<{ n: number }>();
      expect(left?.n).toBe(n);
    });
  }

  it("20,000 pages: still one batch of 6, and the rows written match", async () => {
    const f = await makeFolder(OFF, own.m, { name: "count 20000" });
    await bulk(f.id, 20_000);
    const t = counting(OFF);
    const r = await trashFolder(t.env, own.m, f.id);
    expect(r.pages).toBe(20_000);
    expect(t.batches).toEqual([6]);
    const n = await env.DB.prepare(
      "select (select count(*) from artifacts where deleted_via = ?1 and deleted_at is not null) as pages, (select count(*) from revoke_outbox where reason = 'folder_trash' and target_id in (select id from artifacts where deleted_via = ?1)) as outbox",
    )
      .bind(f.id)
      .first<{ pages: number; outbox: number }>();
    expect(n).toEqual({ pages: 20_000, outbox: 20_000 });
    const rs = counting(OFF);
    await restoreFolder(rs.env, own.m, f.id);
    expect(rs.batches).toEqual([5]);
  }, 120_000);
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

  it("purgeSealedOf removes a person's sealed folders and pages, trash included", async () => {
    const u = await person("mem5");
    const root = await createSealedFolder(OFF, u.id, null, "Memory");
    const proj = await createSealedFolder(OFF, u.id, root.id, "p");
    const p1 = await mkPage(proj.id, { ownerId: u.id });
    const p2 = await mkPage(root.id, { ownerId: u.id, deletedAt: Date.now() });
    const keep = await mkPage(null, { ownerId: u.id });
    expect(await purgeSealedOf(OFF, u.id)).toBe(2);
    for (const id of [p1, p2]) expect(await pageOf(id)).toBeNull();
    expect(await pageOf(keep)).not.toBeNull();
    expect(await folderOf(root.id)).toBeNull();
    expect(await folderOf(proj.id)).toBeNull();
    await noProblems();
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
    expect(await purgeFolders(OFF, far)).toBeGreaterThanOrEqual(2);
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
