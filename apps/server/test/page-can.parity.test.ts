import { env } from "cloudflare:workers";
import { type Member, newId, type Role, type Visibility } from "@oa/shared";
import { and, inArray, sql } from "drizzle-orm";
import { beforeAll, describe, expect, it } from "vitest";
import {
  authorize,
  type Caller,
  callerOf,
  type PageReadAction,
  pageCanQuery,
  pageCanSql,
  publicServableRaw,
  publicServableSql,
  withCap,
} from "../src/auth/authz.js";
import { isPubliclyServable } from "../src/auth/policy.js";
import { getDb } from "../src/db/client.js";
import {
  artifacts,
  directoryGroups,
  directoryMembers,
  orgGroupMappings,
  shares,
  spaceMembers,
  spaces,
} from "../src/db/schema.js";
import { ApiError } from "../src/http/errors.js";
import { getUser } from "../src/services/users.js";
import { insertFolder, insertShareRow } from "./folder-fixtures.js";
import { login } from "./helpers.js";

// pageCanSql / pageCanQuery are authorize() for the read-type actions, in SQL
// and in raw D1 form: every caller kind x every page kind x every action.

const tag = newId().slice(0, 6).toLowerCase();
const ACTIONS: PageReadAction[] = [
  "view",
  "versions",
  "version.file",
  "thumbnail.read",
  "content.mint",
  "data.read",
  "events",
  "subscribe",
  "comments.read",
];

type Who =
  | "owner"
  | "memberA"
  | "memberB"
  | "spaceViewer"
  | "spaceEditor"
  | "spaceManager"
  | "shareViewer"
  | "shareEditor"
  | "guest"
  | "guestShared"
  | "restricted"
  | "planCapped"
  | "everyViewer"
  | "admin"
  | "folderOnly"
  | "folderOnlyGuest"
  | "anonymous";
const ROLES: Record<Exclude<Who, "anonymous">, Role> = {
  owner: "owner",
  memberA: "member",
  memberB: "member",
  spaceViewer: "member",
  spaceEditor: "member",
  spaceManager: "member",
  shareViewer: "member",
  shareEditor: "member",
  guest: "guest",
  guestShared: "guest",
  restricted: "member",
  planCapped: "member",
  everyViewer: "member",
  admin: "admin",
  folderOnly: "member",
  folderOnlyGuest: "guest",
};
const WHO = [...Object.keys(ROLES), "anonymous"] as Who[];
const callers = {} as Record<Who, Caller>;
const pages: { id: string; kind: string }[] = [];

beforeAll(async () => {
  const db = getDb(env);
  const ids = {} as Record<string, string>;
  const users$ = {} as Record<string, Member>;
  for (const w of Object.keys(ROLES) as (keyof typeof ROLES)[]) {
    const { userId } = await login(`${w}-${tag}@x.com`, ROLES[w]);
    ids[w] = userId;
    if (w === "restricted")
      await db.run(
        sql`update users set restricted_sync = 1 where id = ${userId}`,
      );
    users$[w] = (await getUser(env, userId)) as Member;
    callers[w] = callerOf(
      w === "planCapped" ? withCap(users$[w], "plan") : users$[w],
    );
  }
  callers.anonymous = { kind: "anonymous" };
  const now = Date.now();
  const mkSpace = async (
    name: string,
    allMembersRole: "viewer" | "editor" | "manager" | null,
  ) => {
    const id = newId();
    await db.insert(spaces).values({
      id,
      kind: "shared",
      name: `${name}-${tag}`,
      allMembersRole,
      publicLinks: 1,
      createdAt: now,
    });
    return id;
  };
  const team = await mkSpace("team", null);
  const everyAll = await mkSpace("all", "viewer");
  const role = async (
    space: string,
    w: string,
    r: "viewer" | "editor" | "manager",
  ) =>
    db.insert(spaceMembers).values({
      spaceId: space,
      userId: ids[w] as string,
      role: r,
      source: "manual",
      createdAt: now,
    });
  for (const space of [team, everyAll]) {
    await role(space, "spaceViewer", "viewer");
    await role(space, "spaceEditor", "editor");
    await role(space, "spaceManager", "manager");
    await role(space, "guest", "viewer");
    await role(space, "restricted", "viewer");
    await role(space, "planCapped", "viewer");
  }
  const groupId = `g-${tag}`;
  await db.insert(directoryGroups).values({ groupId, email: `${groupId}@x` });
  await db
    .insert(orgGroupMappings)
    .values({ groupId, groupEmail: `${groupId}@x`, role: "viewer" });
  await db
    .insert(directoryMembers)
    .values({ groupId, userId: ids.everyViewer as string });
  const mk = async (
    kind: string,
    spaceId: string,
    visibility: Visibility,
    deleted = false,
    folderId: string | null = null,
  ) => {
    const id = newId();
    await db.insert(artifacts).values({
      id,
      ownerId: ids.memberA as string,
      spaceId,
      title: kind,
      format: "html",
      visibility,
      createdAt: now,
      updatedAt: now,
      deletedAt: deleted ? now : null,
      folderId,
    });
    for (const [w, r] of [
      ["shareViewer", "viewer"],
      ["shareEditor", "editor"],
      ["guestShared", "viewer"],
    ] as const)
      await db.insert(shares).values({
        artifactId: id,
        email: `${w}-${tag}@x.com`,
        role: r,
        createdBy: ids.memberA as string,
        createdAt: now,
      });
    pages.push({ id, kind });
  };
  const personal = ids.memberA as string;
  for (const v of ["private", "team", "public"] as const) {
    await mk(`personal-${v}`, personal, v);
    await mk(`personal-${v}-trashed`, personal, v, true);
    await mk(`shared-${v}`, team, v);
    await mk(`shared-${v}-trashed`, team, v, true);
    await mk(`allmembers-${v}`, everyAll, v);
  }
  // Folders (#1499): a live folder, a trashed one, a nested one under the live
  // folder, and each personal space's sealed folder (memory). The folder-only
  // grantees hold a row on a folder and no page share anywhere.
  const folderRow = async (folder: string) => {
    for (const [w, r] of [
      ["folderOnly", "viewer"],
      ["folderOnlyGuest", "editor"],
    ] as const)
      await insertShareRow({
        resourceId: folder,
        granteeId: `${w}-${tag}@x.com`.toLowerCase(),
        role: r,
        createdBy: ids.memberA as string,
      });
  };
  const live = await insertFolder({ spaceId: team, createdBy: personal });
  const nested = await insertFolder({
    spaceId: team,
    parentId: live,
    createdBy: personal,
  });
  const trashedFolder = await insertFolder({
    spaceId: team,
    createdBy: personal,
    deletedAt: now,
  });
  const trashedChild = await insertFolder({
    spaceId: team,
    parentId: trashedFolder,
    createdBy: personal,
  });
  const sealedFolder = await insertFolder({
    spaceId: personal,
    createdBy: personal,
    kind: "sealed",
  });
  for (const f of [live, trashedFolder, sealedFolder]) await folderRow(f);
  for (const v of ["private", "team", "public"] as const) {
    await mk(`folder-${v}`, team, v, false, live);
    await mk(`folder-${v}-trashed`, team, v, true, live);
    await mk(`nested-${v}`, team, v, false, nested);
    await mk(`in-trashed-folder-${v}`, team, v, false, trashedFolder);
    await mk(`in-trashed-child-${v}`, team, v, false, trashedChild);
    // Sealed: the owner's alone, whatever the rows (shares above, a folder
    // row, a public visibility, a team space) say; never public.
    await mk(`sealed-${v}`, personal, v, false, sealedFolder);
    await mk(`sealed-${v}-trashed`, personal, v, true, sealedFolder);
    await mk(`sealed-stray-in-team-${v}`, team, v, false, sealedFolder);
  }
  // A page with no share rows at all, so a share never explains the level.
  const bare = newId();
  await db.insert(artifacts).values({
    id: bare,
    ownerId: ids.memberA as string,
    spaceId: team,
    title: "bare",
    format: "html",
    visibility: "private",
    createdAt: now,
    updatedAt: now,
  });
  pages.push({ id: bare, kind: "shared-private-bare" });
});

const allowed = (w: Who, id: string, action: PageReadAction) =>
  authorize(env, callers[w], id, action).then(
    () => true,
    (e) => {
      if (e instanceof ApiError && e.code === "not_found") return false;
      throw e;
    },
  );

describe("pageCanSql equals authorize() for the read actions", () => {
  it("the fixture holds the cases the rule turns on", async () => {
    const view = async (w: Who, kind: string) =>
      allowed(
        w,
        (pages.find((p) => p.kind === kind) as { id: string }).id,
        "view",
      );
    // Sealed: the personal owner only, whatever the rows say.
    expect(await view("memberA", "sealed-public")).toBe(true);
    for (const w of [
      "memberB",
      "admin",
      "spaceManager",
      "shareEditor",
      "folderOnly",
      "anonymous",
    ] as Who[]) {
      expect(await view(w, "sealed-public")).toBe(false);
      expect(await view(w, "sealed-stray-in-team-public")).toBe(false);
    }
    // A folder grant reads the live folder's pages and nothing in a trashed one.
    expect(await view("folderOnly", "folder-private")).toBe(true);
    expect(await view("folderOnly", "nested-private")).toBe(true);
    expect(await view("folderOnly", "in-trashed-folder-private")).toBe(false);
    expect(await view("folderOnly", "in-trashed-child-private")).toBe(false);
    expect(await view("folderOnly", "folder-private-trashed")).toBe(false);
  }, 60_000);

  it("every caller x page x action, in drizzle and in raw D1", async () => {
    const db = getDb(env);
    let allowedCount = 0;
    let deniedCount = 0;
    const ids = pages.map((p) => p.id);
    for (const w of WHO)
      for (const action of ACTIONS) {
        const want: Record<string, boolean> = {};
        for (const p of pages) want[p.id] = await allowed(w, p.id, action);
        const rows = await db
          .select({
            id: sql<string>`a.id`,
            ok: pageCanSql(callers[w], sql`a.id`, action),
          })
          .from(sql`artifacts as a`)
          .where(sql`a.id in (${sql.join(ids, sql`, `)})`);
        const raw = pageCanQuery(env, callers[w], "a.id", action);
        const { results } = await env.DB.prepare(
          `select a.id as id, ${raw.sql} as ok from artifacts as a where a.id in (${ids.map(() => "?").join(",")})`,
        )
          .bind(...raw.params, ...ids)
          .all<{ id: string; ok: number }>();
        expect(rows).toHaveLength(pages.length);
        expect(results).toHaveLength(pages.length);
        const got = (rs: { id: string; ok: number }[]) =>
          Object.fromEntries(rs.map((r) => [r.id, r.ok === 1]));
        const label = (m: Record<string, boolean>) =>
          Object.fromEntries(
            pages.map((p) => [`${w}/${action}/${p.kind}`, m[p.id]]),
          );
        expect(label(got(rows))).toEqual(label(want));
        expect(label(got(results))).toEqual(label(want));
        for (const v of Object.values(want)) v ? allowedCount++ : deniedCount++;
      }
    // The fixture exercises both outcomes.
    expect(allowedCount).toBeGreaterThan(100);
    expect(deniedCount).toBeGreaterThan(100);
  }, 180_000);

  it("publicServable (raw and drizzle) is anonymous view is isPubliclyServable", async () => {
    const ids = pages.map((p) => p.id);
    const want = new Set<string>();
    for (const p of pages)
      if (await allowed("anonymous", p.id, "view")) want.add(p.id);
    expect(want.size).toBeGreaterThan(0);
    expect(want.size).toBeLessThan(ids.length);
    const { results } = await env.DB.prepare(
      `select a.id as id from artifacts a where a.id in (${ids.map(() => "?").join(",")}) and ${publicServableRaw("a")}`,
    )
      .bind(...ids)
      .all<{ id: string }>();
    expect(new Set(results.map((r) => r.id))).toEqual(want);
    const rows = await getDb(env)
      .select({ id: artifacts.id })
      .from(artifacts)
      .where(and(inArray(artifacts.id, ids), publicServableSql()));
    expect(new Set(rows.map((r) => r.id))).toEqual(want);
    const sealedIds = new Set(
      pages.filter((p) => p.kind.startsWith("sealed")).map((p) => p.id),
    );
    // A sealed page is never anonymous-readable, public visibility or not.
    for (const p of pages)
      if (p.kind.startsWith("sealed")) expect(want.has(p.id)).toBe(false);
    const all = await getDb(env)
      .select({
        id: artifacts.id,
        v: artifacts.visibility,
        d: artifacts.deletedAt,
      })
      .from(artifacts)
      .where(inArray(artifacts.id, ids));
    expect(
      new Set(
        all
          .filter((r) =>
            isPubliclyServable({
              visibility: r.v,
              deleted: r.d !== null,
              sealed: sealedIds.has(r.id),
            }),
          )
          .map((r) => r.id),
      ),
    ).toEqual(want);
  });

  it("refuses a bare outer id (it would compare the page with itself)", () => {
    expect(() =>
      pageCanSql(callers.owner, sql`${artifacts.id}`, "view"),
    ).toThrow(/aliased/);
    expect(() =>
      pageCanQuery(env, callers.owner, "artifacts.id", "view"),
    ).toThrow(/aliased/);
  });

  it("does not decide write actions at run time either", () => {
    expect(() =>
      pageCanSql(callers.owner, sql`a.id`, "publish" as PageReadAction),
    ).toThrow(/does not decide/);
  });
});
