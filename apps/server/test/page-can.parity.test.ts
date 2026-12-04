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
  // A private page that only shareEditor holds a share on: another caller's
  // share row, on a page that caller cannot read (the colliding-name case).
  const solo = newId();
  await db.insert(artifacts).values({
    id: solo,
    ownerId: ids.memberA as string,
    spaceId: personal,
    title: "solo",
    format: "html",
    visibility: "private",
    createdAt: now,
    updatedAt: now,
  });
  await db.insert(shares).values({
    artifactId: solo,
    email: `shareEditor-${tag}@x.com`,
    role: "editor",
    createdBy: ids.memberA as string,
    createdAt: now,
  });
  pages.push({ id: solo, kind: "personal-private-solo" });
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
            isPubliclyServable({ visibility: r.v, deleted: r.d !== null }),
          )
          .map((r) => r.id),
      ),
    ).toEqual(want);
  });

  it("rejects an outer expression that is not one qualified column, or that names a private alias", () => {
    for (const bad of [
      "pc_a.id",
      "pc_s.id",
      "pc_sh.artifact_id",
      "id",
      "a.id or 1",
      "1",
      "a.id; select 1",
    ])
      expect(() => pageCanQuery(env, callers.owner, bad, "view"), bad).toThrow(
        /pageCanQuery/,
      );
    for (const bad of [
      sql`pc_a.id`,
      sql`"pc_sh"."artifact_id"`,
      sql`id`,
      sql`a.id or 1`,
      sql`${"x"}`,
    ])
      expect(() => pageCanSql(callers.owner, bad, "view")).toThrow(
        /pageCanSql/,
      );
  });

  it("does not decide write actions at run time either", () => {
    expect(() =>
      pageCanSql(callers.owner, sql`a.id`, "publish" as PageReadAction),
    ).toThrow(/does not decide/);
  });
});

// The guard in the same statement as rows of another page: the outer statement
// may use the bare table names (shares, spaces, artifacts) the old inner query
// bound for itself. Every row's guard must equal authorize() for THAT row's page.
describe("pageCanSql binds the outer page id, whatever the outer statement is named", () => {
  const ACTIONS_HERE: PageReadAction[] = ["view", "version.file"];
  const wantFor = async (w: Who, action: PageReadAction) => {
    const want: Record<string, boolean> = {};
    for (const p of pages) want[p.id] = await allowed(w, p.id, action);
    return want;
  };
  const check = (
    label: string,
    rows: { id: string; ok: number }[],
    want: Record<string, boolean>,
  ) => {
    expect(rows.length, label).toBeGreaterThan(0);
    for (const r of rows)
      expect(r.ok === 1, `${label} ${r.id}`).toBe(want[r.id]);
  };
  const ids = () => pages.map((p) => p.id);
  const marks = () =>
    ids()
      .map(() => "?")
      .join(",");

  it("an outer shares reader: one readable share does not release another page", async () => {
    let released = 0;
    for (const w of WHO)
      for (const action of ACTIONS_HERE) {
        const want = await wantFor(w, action);
        const raw = pageCanQuery(env, callers[w], "shares.artifact_id", action);
        const { results } = await env.DB.prepare(
          `select shares.artifact_id as id, ${raw.sql} as ok from shares
            where shares.artifact_id in (${marks()})`,
        )
          .bind(...raw.params, ...ids())
          .all<{ id: string; ok: number }>();
        check(`raw shares ${w}/${action}`, results, want);
        const rows = await getDb(env)
          .select({
            id: shares.artifactId,
            ok: pageCanSql(callers[w], sql`${shares.artifactId}`, action),
          })
          .from(shares)
          .where(inArray(shares.artifactId, ids()));
        check(`drizzle shares ${w}/${action}`, rows, want);
        // The solo page holds only another caller's share: never released.
        if (w === "shareViewer")
          expect(results.find((r) => r.id === pages.at(-1)?.id)?.ok).toBe(0);
        released += results.filter((r) => r.ok === 1).length;
      }
    expect(released).toBeGreaterThan(0);
  }, 180_000);

  it("outer statements that join shares, spaces and artifacts under their bare names", async () => {
    for (const w of WHO)
      for (const action of ACTIONS_HERE) {
        const want = await wantFor(w, action);
        for (const col of ["artifacts.id", "shares.artifact_id"]) {
          const raw = pageCanQuery(env, callers[w], col, action);
          const { results } = await env.DB.prepare(
            `select ${col} as id, ${raw.sql} as ok from artifacts
              join spaces on spaces.id = artifacts.space_id
              join shares on shares.artifact_id = artifacts.id
              where artifacts.id in (${marks()})`,
          )
            .bind(...raw.params, ...ids())
            .all<{ id: string; ok: number }>();
          if (results.length)
            check(`raw bare ${col} ${w}/${action}`, results, want);
        }
        const raw = pageCanQuery(env, callers[w], "artifacts.id", action);
        const { results } = await env.DB.prepare(
          `select artifacts.id as id, ${raw.sql} as ok from artifacts
            left join spaces on spaces.id = artifacts.space_id
            left join shares on shares.artifact_id = artifacts.id
            where artifacts.id in (${marks()})`,
        )
          .bind(...raw.params, ...ids())
          .all<{ id: string; ok: number }>();
        check(`raw left bare ${w}/${action}`, results, want);
        const rows = await getDb(env)
          .select({
            id: artifacts.id,
            ok: pageCanSql(callers[w], sql`${artifacts.id}`, action),
          })
          .from(artifacts)
          .leftJoin(spaces, sql`${spaces.id} = ${artifacts.spaceId}`)
          .leftJoin(shares, sql`${shares.artifactId} = ${artifacts.id}`)
          .where(inArray(artifacts.id, ids()));
        check(`drizzle bare ${w}/${action}`, rows, want);
      }
  }, 180_000);

  it("outer statements under other aliases", async () => {
    for (const w of ["shareViewer", "guest", "memberB", "anonymous"] as Who[])
      for (const action of ACTIONS_HERE) {
        const want = await wantFor(w, action);
        for (const alias of ["x", "sp", "pc"]) {
          const raw = pageCanQuery(
            env,
            callers[w],
            `${alias}.artifact_id`,
            action,
          );
          const { results } = await env.DB.prepare(
            `select ${alias}.artifact_id as id, ${raw.sql} as ok from shares ${alias}
              where ${alias}.artifact_id in (${marks()})`,
          )
            .bind(...raw.params, ...ids())
            .all<{ id: string; ok: number }>();
          check(`raw ${alias} ${w}/${action}`, results, want);
        }
      }
  }, 180_000);
});
