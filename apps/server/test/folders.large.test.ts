// #3827. Real D1 transactions over a wide tree with a spine down to depth 20.
import { env } from "cloudflare:workers";
import {
  type AccessChangePreview,
  type Member,
  newId,
  type ShareRole,
} from "@oa/shared";
import { and, count, eq, sql } from "drizzle-orm";
import { describe, expect, it, onTestFinished } from "vitest";
import { accessLevel, callerOf } from "../src/auth/authz.js";
import { artifacts, shares, spaces } from "../src/db/schema.js";
import type { Env } from "../src/env.js";
import { levelSql } from "../src/page-reads/authz-sql.js";
import { parseConfirmTokenId } from "../src/page-reads/confirm-effect.js";
import { pageDb } from "../src/page-reads/db.js";
import { verifyMovePreviewFresh } from "../src/page-reads/folder-move.js";
import { resolveConfirmTokenPeople } from "../src/page-reads/folder-move-confirm.js";
import { folderLevel } from "../src/page-reads/folders.js";
import { requestDrainer } from "../src/runtime/revoke-outbox.js";
import {
  deleteFolderShare,
  makeFolder,
  mergeFolder,
  moveFolder,
  putFolderShare,
  restoreFolder,
  trashFolder,
  WIDEN_MAX_FOLDERS,
  WIDEN_MAX_PAGES,
} from "../src/services/folders.js";
import { getUser, upsertWithRole } from "../src/services/users.js";
import { closureProblems, insertShareRow } from "./folder-fixtures.js";

const ON = {
  ...env,
  FEATURES: "spaces",
  FLAG_OVERRIDES: "folders.enabled=true",
} as Env;
const interactive = { interactive: true };

/** Seed by set, including one independently trashed leaf and its page. */
async function tree(pages: number, folders: number) {
  const space = newId();
  const tag = space.slice(0, 8).toLowerCase();
  const person = async (name: string) => {
    const { id } = await upsertWithRole(ON, `${name}-${tag}@x.com`, "member");
    const user = await getUser(ON, id);
    if (!user) throw new Error("Missing test user");
    return user;
  };
  const manager = await person("manager");
  const grantee = await person("reader");
  const oldReader = await person("old");
  const now = Date.now();
  await ON.DB.batch([
    ON.DB.prepare(
      "insert into spaces (id, name, kind, created_at) values (?, ?, 'shared', ?)",
    ).bind(space, tag, now),
    ON.DB.prepare(
      "insert into space_members (space_id, user_id, role, source, created_at) values (?, ?, 'manager', 'manual', ?)",
    ).bind(space, manager.id, now),
  ]);
  const folder = async (name: string, parentId?: string) =>
    (await makeFolder(ON, manager, { name, spaceId: space, parentId })).id;
  const grand = await folder("Grand");
  const old = await folder("Old", grand);
  const root = await folder("Root", old);
  const dest = await folder("Destination");
  const grant = (resourceId: string, granteeId: string, role: ShareRole) =>
    insertShareRow({ resourceId, granteeId, role, createdBy: manager.id });
  await grant(grand, oldReader.email, "viewer");
  const child = (i: number) => `${tag}f${String(i).padStart(7, "0")}`;
  const page = (i: number) => `${tag}p${String(i).padStart(7, "0")}`;
  await ON.DB.batch([
    ON.DB.prepare(
      `with recursive seq(i) as (select 1 union all select i+1 from seq where i < ?1)
       insert into folders (id, space_id, parent_id, name, depth, created_by, created_at, updated_at, deleted_at, deleted_via)
       select ?2 || printf('f%07d',i), ?3,
              case when i between 2 and 17 then ?2 || printf('f%07d', i-1) else ?4 end,
              'child ' || i, case when i <= 17 then i+3 else 4 end, ?5, ?6, ?6,
              case when i=?1 then ?6 end, case when i=?1 then ?2 || printf('f%07d',i) end
       from seq`,
    ).bind(folders - 1, tag, space, root, manager.id, now),
    ON.DB.prepare(
      `with recursive paths(f,a,d) as (
         select id,id,0 from folders where space_id = ?1 and depth > 3
         union all
         select p.f,x.parent_id,p.d+1 from paths p join folders x on x.id=p.a where x.parent_id is not null
       ) insert into folder_paths (folder_id,ancestor_id,distance) select * from paths`,
    ).bind(space),
    ON.DB.prepare(
      `with recursive seq(i) as (select 1 union all select i+1 from seq where i < ?1)
       insert into artifacts (id, owner_id, space_id, folder_id, title, format, visibility, created_at, updated_at, deleted_at, deleted_via)
       select ?2 || printf('p%07d',i), ?3, ?4,
              case when i=?1 then ?5 else ?2 || printf('f%07d',1+(i-1)%?6) end,
              'page ' || i,'html','private',?7,?7,
              case when i=?1 then ?7 end, case when i=?1 then ?5 end from seq`,
    ).bind(pages, tag, manager.id, space, child(folders - 1), folders - 2, now),
  ]);
  const share = (role: ShareRole, confirmToken?: string, e = ON) =>
    putFolderShare(
      e,
      manager,
      root,
      { email: grantee.email, role, confirmToken },
      interactive,
    );
  const move = (confirmToken?: string, e = ON) =>
    moveFolder(e, manager, root, { parentId: dest, confirmToken }, interactive);
  const narrowPreview = () =>
    putFolderShare(
      ON,
      manager,
      root,
      { email: grantee.email, role: "viewer", preview: true },
      interactive,
    );
  const access = (user: Member, i: number) =>
    accessLevel(ON, callerOf(user), page(i));
  // Count every page through the list authorization path, independently
  // of the confirmation vectors. The trashed leaf must stay inaccessible.
  const checkPages = async (
    user: Member,
    level: "viewer" | "editor" | null,
  ) => {
    const levels = await pageDb(ON)
      .select({ level: levelSql(callerOf(user)), n: count() })
      .from(artifacts)
      .leftJoin(spaces, eq(spaces.id, artifacts.spaceId))
      .leftJoin(
        shares,
        and(eq(shares.artifactId, artifacts.id), eq(shares.email, user.email)),
      )
      .where(eq(artifacts.spaceId, space))
      .groupBy(sql`1`)
      .orderBy(sql`1`);
    expect(levels).toEqual(
      level === null
        ? [{ level: null, n: pages }]
        : [
            { level: null, n: 1 },
            { level, n: pages - 1 },
          ],
    );
  };
  // Observe the old audience before the normal request drain acknowledges it.
  const drain = requestDrainer.run;
  requestDrainer.run = async () => ({ closed: 0, failed: 0, remaining: true });
  onTestFinished(() => {
    requestDrainer.run = drain;
  });
  return {
    space,
    tag,
    manager,
    grantee,
    oldReader,
    grant,
    root,
    dest,
    old,
    child,
    page,
    share,
    move,
    narrowPreview,
    access,
    checkPages,
  };
}

function preview(value: unknown) {
  const p = value as AccessChangePreview;
  expect(p.preview).toBe(true);
  if (!p.confirmToken) throw new Error("Missing confirmation");
  return { ...p, confirmToken: p.confirmToken };
}

/** Measure the production statements. Optionally mutate at the preflight/batch
 * boundary or append a failing statement AFTER the audit and all writes. */
function instrument(
  options: { race?: () => Promise<void>; fail?: boolean } = {},
) {
  const batches: { statements: number; read: number; written: number }[] = [];
  let maxSql = 0;
  let maxBindings = 0;
  const DB = new Proxy(ON.DB, {
    get(db, key) {
      if (key === "prepare")
        return (sql: string) => {
          maxSql = Math.max(maxSql, new TextEncoder().encode(sql).length);
          const stmt = db.prepare(sql);
          return new Proxy(stmt, {
            get(t, k) {
              if (k === "bind")
                return (...args: unknown[]) => {
                  maxBindings = Math.max(maxBindings, args.length);
                  return t.bind(...args);
                };
              const v = Reflect.get(t, k);
              return typeof v === "function" ? v.bind(t) : v;
            },
          });
        };
      if (key === "batch")
        return async (stmts: D1PreparedStatement[]) => {
          await options.race?.();
          if (options.fail)
            stmts.push(
              db.prepare(
                "insert into revoke_outbox(id,kind,target_id,reason,created_at) values('fail','invalid','fail','fault',1)",
              ),
            );
          const results = await db.batch(stmts);
          batches.push({
            statements: stmts.length,
            read: results.reduce((n, r) => n + r.meta.rows_read, 0),
            written: results.reduce((n, r) => n + r.meta.rows_written, 0),
          });
          return results;
        };
      const v = Reflect.get(db, key);
      return typeof v === "function" ? v.bind(db) : v;
    },
  });
  return {
    env: { ...ON, DB } as Env,
    check(statements: number, maxRead: number, maxWritten: number) {
      expect(maxSql).toBeLessThan(100_000);
      expect(maxBindings).toBeLessThanOrEqual(100);
      expect(batches).toHaveLength(1);
      expect(batches[0]?.statements).toBe(statements);
      expect(statements).toBeLessThanOrEqual(50);
      expect(batches[0]?.read).toBeLessThanOrEqual(maxRead);
      expect(batches[0]?.written).toBeLessThanOrEqual(maxWritten);
    },
  };
}

describe("large folder confirmation", () => {
  it("shares, raises and moves at the bound with 5,000 synced members and 200 destination rows", async () => {
    const pages = WIDEN_MAX_PAGES;
    const folders = WIDEN_MAX_FOLDERS;
    expect(pages).toBeGreaterThan(2_000);
    expect(folders).toBeGreaterThan(501);
    const t = await tree(pages, folders);
    const now = Date.now();
    await ON.DB.batch([
      ON.DB.prepare(`with recursive seq(i) as (select 1 union all select i+1 from seq where i<5000)
        insert into users(id, email, name, role, created_at, last_seen_at)
        select ?1 || printf('u%07d',i), ?1 || i || '@x.com','Synced','member',?2,?2 from seq`).bind(
        t.tag,
        now,
      ),
      ON.DB.prepare(`insert into space_members(space_id,user_id,role,source,created_at)
        select ?1,id,'viewer','sync',?2 from users where substr(id,1,9)=?3`).bind(
        t.space,
        now,
        `${t.tag}u`,
      ),
      ON.DB.prepare(`insert into share_rows(id,resource_kind,resource_id,grantee_kind,grantee_id,role,created_by,created_at)
        select id,'folder',?1,'email',email,'editor',?2,?3 from users where substr(id,1,9)=?4 order by id limit 200`).bind(
        t.dest,
        t.manager.id,
        now,
        `${t.tag}u`,
      ),
    ]);
    const live = { pages: pages - 1, folders: folders - 1 };
    const trash = { pages: 1, folders: 1 };
    // Pin each batch's statements, rows read and rows written. Allow for
    // different index traversal orders as the generated ids vary.
    const sharePreview = instrument();
    const p = preview(await t.share("viewer", undefined, sharePreview.env));
    sharePreview.check(36, 650_000, 76_000);
    expect(p.gains).toEqual([{ role: "viewer", people: 1, ...live }]);
    expect(p.trashedOpens).toEqual({ people: 1, ...trash });
    await t.checkPages(t.grantee, null);
    const shareCommit = instrument();
    await t.share("viewer", p.confirmToken, shareCommit.env);
    shareCommit.check(39, 850_000, 26_000);
    expect(await t.access(t.grantee, 17)).toMatchObject({
      level: "viewer",
      shareRole: "viewer",
    });
    await t.checkPages(t.grantee, "viewer");
    const raisePreview = instrument();
    const upgrade = preview(
      await t.share("editor", undefined, raisePreview.env),
    );
    raisePreview.check(36, 950_000, 76_000);
    expect(upgrade.roleChanges).toEqual([
      { from: "viewer", to: "editor", people: 1, ...live },
    ]);
    expect(upgrade.trashedOpens).toEqual({ people: 1, ...trash });
    const raiseCommit = instrument();
    await t.share("editor", upgrade.confirmToken, raiseCommit.env);
    raiseCommit.check(38, 1_150_000, 26_000);
    expect(await t.access(t.grantee, pages - 1)).toMatchObject({
      level: "editor",
      shareRole: "editor",
    });
    expect(
      (await folderLevel(ON, callerOf(t.grantee), t.child(17)))?.level,
    ).toBe("editor");
    await t.checkPages(t.grantee, "editor");
    await t.checkPages(t.oldReader, "viewer");
    const promoted = await getUser(ON, `${t.tag}u0000200`);
    const untouched = await getUser(ON, `${t.tag}u0000201`);
    if (!promoted || !untouched) throw new Error("Missing synced members");
    await t.checkPages(promoted, "viewer");
    const movePreview = instrument();
    const move = preview(await t.move(undefined, movePreview.env));
    movePreview.check(38, 2_500_000, 226_000);
    expect(move.gains).toEqual([]);
    expect(move.roleChanges).toEqual([
      { from: "viewer", to: "editor", people: 200, ...live },
    ]);
    expect(move.losses).toEqual({ people: 1, ...live });
    expect(move.trashedOpens).toEqual({ people: 200, ...trash });
    const people = await resolveConfirmTokenPeople(ON, move.confirmToken);
    expect(people.roleChanges).toHaveLength(200);
    expect(
      people.roleChanges.every(
        (p) => p.pages === live.pages && p.folders === live.folders,
      ),
    ).toBe(true);
    expect(people.lost).toEqual([
      expect.objectContaining({ email: t.oldReader.email, ...live }),
    ]);
    const moveCommit = instrument();
    await t.move(move.confirmToken, moveCommit.env);
    moveCommit.check(43, 3_300_000, 101_000);
    expect(await closureProblems()).toEqual([]);
    await t.checkPages(t.oldReader, null);
    await t.checkPages(t.grantee, "editor");
    await t.checkPages(promoted, "editor");
    await t.checkPages(untouched, "viewer");
    expect(
      await ON.DB.prepare(
        "select count(*) n from shares s join artifacts a on a.id=s.artifact_id where a.space_id=?",
      )
        .bind(t.space)
        .first("n"),
    ).toBe(0);
    expect(
      await ON.DB.prepare(
        "select count(*) as n from share_rows where resource_id=?",
      )
        .bind(t.root)
        .first("n"),
    ).toBe(1);
    for (const token of [p, upgrade, move]) {
      const id = (await parseConfirmTokenId(ON, token.confirmToken))?.tokenId;
      expect(
        await ON.DB.prepare(
          `select (select count(*) from confirm_effects where token_id=?1)
           + (select count(*) from confirm_effect_members where token_id=?1) as remaining`,
        )
          .bind(id)
          .first("remaining"),
      ).toBe(0);
    }
    expect(
      await ON.DB.prepare(
        "select count(*) n from revoke_outbox where target_id=? and reason='folder moved'",
      )
        .bind(t.oldReader.id)
        .first("n"),
    ).toBe(1);
  }, 240_000);

  it("rolls back late failures in each transaction and lets the same token retry", async () => {
    const t = await tree(2_003, 1_003);
    const broken = instrument({ fail: true }).env;
    const state = () =>
      ON.DB.prepare(
        `select (select role from share_rows where resource_id=?1 and grantee_id=?2) as role,
              (select parent_id from folders where id=?1) as parent,
              (select count(*) from audit_events where target_id=?1 and action in ('folder.share','folder.move')) as audits,
              (select count(*) from revoke_outbox where target_id in (?3,?4)) as revoked`,
      )
        .bind(t.root, t.grantee.email, t.oldReader.id, t.grantee.id)
        .first();
    const before = await state();
    const effects = () =>
      ON.DB.prepare("select count(*) n from confirm_effects").first("n");
    const priorRows = await effects();
    // A poisoned final D1 statement runs after the token, grant, outbox,
    // closure and audit writes. A split transaction would leak one of them.
    await expect(t.share("viewer", undefined, broken)).rejects.toThrow(
      /CHECK constraint/,
    );
    expect(await effects()).toBe(priorRows);
    const p = preview(await t.share("viewer"));
    await expect(
      putFolderShare(
        ON,
        t.manager,
        t.root,
        {
          email: t.grantee.email,
          role: "viewer",
          confirmToken: p.confirmToken,
        },
        { interactive: false },
      ),
    ).rejects.toMatchObject({ code: "confirm_in_app" });
    await expect(t.share("viewer", p.confirmToken, broken)).rejects.toThrow(
      /CHECK constraint/,
    );
    expect(await state()).toEqual(before);
    await t.share("viewer", p.confirmToken);
    const upgrade = preview(await t.share("editor"));
    await expect(
      t.share("editor", upgrade.confirmToken, broken),
    ).rejects.toThrow(/CHECK constraint/);
    expect(await state()).toEqual({
      role: "viewer",
      parent: t.old,
      audits: 1,
      revoked: 0,
    });
    await t.share("editor", upgrade.confirmToken);
    expect(await t.narrowPreview()).toMatchObject({
      confirmToken: null,
      roleChanges: [
        {
          from: "editor",
          to: "viewer",
          people: 1,
          pages: 2_002,
          folders: 1_002,
        },
      ],
    });
    await t.grant(t.dest, "one@x.com", "commenter");
    await t.grant(t.dest, "two@x.com", "commenter");
    const m = preview(await t.move());
    await expect(t.move(m.confirmToken, broken)).rejects.toThrow(
      /CHECK constraint/,
    );
    expect(await state()).toEqual({
      role: "editor",
      parent: t.old,
      audits: 2,
      revoked: 1,
    });
    expect(await closureProblems()).toEqual([]);
    expect(await t.access(t.oldReader, 2_002)).toMatchObject({
      level: "viewer",
    });
    await t.move(m.confirmToken);
    expect(await state()).toEqual({
      role: "editor",
      parent: t.dest,
      audits: 3,
      revoked: 2,
    });
    expect(await closureProblems()).toEqual([]);
    expect(await t.access(t.oldReader, 2_002)).toBeNull();
    await expect(t.move(m.confirmToken)).rejects.toMatchObject({
      code: "preview_stale",
    });
  }, 120_000);

  it("rejects last-chunk changes after preflight, even when a stronger grant hides the changed page", async () => {
    const t = await tree(2_003, 1_003);
    const stale = { code: "preview_stale" };
    const p = preview(await t.share("viewer"));
    // The last live page no longer has a delta. Only stored EXCEPT
    // current sees the removed row, which must invalidate the token.
    const addDirect = async () => {
      await ON.DB.prepare(
        "insert into shares(artifact_id,email,role,created_by,created_at) values(?,?,'editor',?,?)",
      )
        .bind(t.page(2_002), t.grantee.email, t.manager.id, Date.now())
        .run();
    };
    await expect(
      t.share("viewer", p.confirmToken, instrument({ race: addDirect }).env),
    ).rejects.toMatchObject(stale);
    const masked = preview(await t.share("viewer"));
    expect(masked.gains).toEqual([
      { role: "viewer", people: 1, pages: 2_001, folders: 1_002 },
    ]);
    // It now leaves the subtree without modifying a single effect vector.
    await ON.DB.prepare("update artifacts set folder_id=null where id=?")
      .bind(t.page(2_002))
      .run();
    await expect(t.share("viewer", masked.confirmToken)).rejects.toMatchObject(
      stale,
    );
    const fresh = preview(await t.share("viewer"));
    await t.share("viewer", fresh.confirmToken);
    const raise = preview(await t.share("editor"));
    const addAtEnd = async () => {
      await ON.DB.prepare(`insert into artifacts(id,owner_id,space_id,folder_id,title,format,visibility,created_at,updated_at)
        values (?,?,?,?,'new','html','private',1,1)`)
        .bind(t.page(2_004), t.manager.id, t.space, t.root)
        .run();
    };
    await expect(
      t.share("editor", raise.confirmToken, instrument({ race: addAtEnd }).env),
    ).rejects.toMatchObject(stale);
    expect(await t.access(t.grantee, 2_004)).toMatchObject({ level: "viewer" });
    expect(await t.access(t.grantee, 2_002)).toMatchObject({ level: "editor" });
    const m = preview(await t.move());
    const edit = async () => {
      await ON.DB.prepare("update artifacts set current_version=2 where id=?")
        .bind(t.page(2_003))
        .run();
    };
    await expect(
      t.move(m.confirmToken, instrument({ race: edit }).env),
    ).rejects.toMatchObject(stale);
    expect(await t.access(t.oldReader, 2_004)).toMatchObject({
      level: "viewer",
    });
    expect(await closureProblems()).toEqual([]);
  }, 120_000);

  it("compares individual delivery changes on the last page range in both directions", async () => {
    const t = await tree(2_003, 502);
    const p = preview(await t.share("editor"));
    const now = Date.now();
    const listener = newId();
    await ON.DB.prepare(
      `insert into agent_listens (id,owner_id,member_id,scope,artifact_id,until,created_at,created_via)
       values (?,?,?,'page',?,?,?,'settings')`,
    )
      .bind(
        listener,
        t.manager.id,
        t.grantee.id,
        t.page(2_002),
        now + 86_400_000,
        now,
      )
      .run();
    const stale = { code: "preview_stale" };
    await expect(t.share("editor", p.confirmToken)).rejects.toMatchObject(
      stale,
    );
    const retry = preview(await t.share("editor"));
    expect(retry.gains).toEqual(p.gains);
    const id = (await parseConfirmTokenId(ON, retry.confirmToken))?.tokenId;
    expect(
      await ON.DB.prepare(
        "select principal,resource_id,before,after from confirm_effects where token_id=? and resource_kind='delivery'",
      )
        .bind(id)
        .first(),
    ).toEqual({
      principal: `u:${t.manager.id}`,
      resource_id: `${t.grantee.id}/${t.page(2_002)}`,
      before: "hold",
      after: "deliver",
    });
    await ON.DB.prepare("update agent_listens set removed_at=? where id=?")
      .bind(now, listener)
      .run();
    await expect(t.share("editor", retry.confirmToken)).rejects.toMatchObject(
      stale,
    );
    await ON.DB.prepare("update agent_listens set removed_at=null where id=?")
      .bind(listener)
      .run();
    await t.share("editor", retry.confirmToken);
    await t.checkPages(t.grantee, "editor");
  }, 60_000);

  it("rechecks the real limits inside each batch when the subtree grows after preflight", async () => {
    const t = await tree(2_003, WIDEN_MAX_FOLDERS);
    // Merge has separate effect and undo queries and retains its original cap.
    const over = { code: "folder_too_large" };
    await expect(
      mergeFolder(
        ON,
        t.manager,
        t.root,
        { targetFolderId: t.dest },
        interactive,
      ),
    ).rejects.toMatchObject(over);
    const m = preview(await t.move());
    const overflow = instrument({
      race: async () => {
        await makeFolder(ON, t.manager, {
          name: "Last child",
          spaceId: t.space,
          parentId: t.root,
        });
      },
    });
    await expect(t.move(m.confirmToken, overflow.env)).rejects.toMatchObject(
      over,
    );
    expect(await t.access(t.oldReader, 2_002)).toMatchObject({
      level: "viewer",
    });
    expect(await closureProblems()).toEqual([]);

    const other = await tree(WIDEN_MAX_PAGES, 502);
    const extra = instrument({
      race: async () => {
        await ON.DB.prepare(`insert into artifacts(id,owner_id,space_id,folder_id,title,format,visibility,created_at,updated_at)
        values (?,?,?,?,'extra','html','private',1,1)`)
          .bind(
            other.page(WIDEN_MAX_PAGES + 1),
            other.manager.id,
            other.space,
            other.root,
          )
          .run();
      },
    });
    await expect(
      other.share("viewer", undefined, extra.env),
    ).rejects.toMatchObject(over);
    expect(await other.access(other.grantee, 1)).toBeNull();
  }, 90_000);

  it("binds member identities, keeps exceptions independent and counts overlapping grants once", async () => {
    const t = await tree(2_003, 1_003);
    const first = "a@pending.test";
    const second = "b@pending.test";
    const direct = "direct@pending.test";
    const nested = "nested@pending.test";
    await t.grant(t.dest, first, "viewer");
    const swapped = await t.grant(t.dest, second, "viewer");
    await t.grant(t.dest, t.grantee.email, "viewer");
    await t.grant(t.dest, direct, "viewer");
    await t.grant(t.dest, nested, "viewer");
    await t.grant(t.child(17), nested, "editor");
    await t.grant(t.child(17), t.grantee.email, "editor");
    for (const email of [direct, t.grantee.email])
      await ON.DB.prepare(
        "insert into shares(artifact_id,email,role,created_by,created_at) values(?,?,'editor',?,?)",
      )
        .bind(t.page(2_002), email, t.manager.id, Date.now())
        .run();
    const m = preview(await t.move());
    expect(m.gains).toEqual([
      { role: "viewer", people: 5, pages: 2_002, folders: 1_002 },
    ]);
    const people = await resolveConfirmTokenPeople(ON, m.confirmToken);
    expect(people.gained).toHaveLength(5);
    expect(people.gained.find((p) => p.email === first)).toMatchObject({
      pages: 2_002,
      folders: 1_002,
    });
    // Pages 17 and 1,018 inherit the nested Editor grant, and page
    // 2,002 has its own Editor grant.
    expect(people.gained.find((p) => p.email === nested)).toMatchObject({
      pages: 2_000,
      folders: 1_001,
    });
    expect(people.gained.find((p) => p.email === direct)).toMatchObject({
      pages: 2_001,
      folders: 1_002,
    });
    expect(
      people.gained.find((p) => p.email === t.grantee.email),
    ).toMatchObject({ pages: 1_999, folders: 1_001 });
    const id = (await parseConfirmTokenId(ON, m.confirmToken))?.tokenId;
    expect(
      await ON.DB.prepare(
        "select count(*) n from confirm_effect_members where token_id=?",
      )
        .bind(id)
        .first("n"),
    ).toBe(2);
    const fresh = () =>
      verifyMovePreviewFresh(
        ON,
        t.manager,
        "folder.move",
        t.root,
        t.dest,
        m.confirmToken,
      );
    // Two new readers with identical access at both parents change neither
    // the effect nor its membership.
    for (const email of ["same1@pending.test", "same2@pending.test"]) {
      await t.grant(t.old, email, "viewer");
      await t.grant(t.dest, email, "viewer");
    }
    await fresh();
    // Same representative, vectors and totals. Only the membership changed.
    await ON.DB.prepare(
      "update share_rows set grantee_id='c@pending.test' where id=?",
    )
      .bind(swapped)
      .run();
    await expect(fresh()).rejects.toMatchObject({ code: "preview_stale" });
    await expect(t.move(m.confirmToken)).rejects.toMatchObject({
      code: "preview_stale",
    });
    const retry = preview(await t.move());
    expect(retry.gains).toEqual(m.gains);
    await t.move(retry.confirmToken);
    expect(await t.access(t.grantee, 17)).toMatchObject({ level: "editor" });
    expect(await t.access(t.grantee, 2_002)).toMatchObject({ level: "editor" });
    expect(await t.access(t.grantee, 2_001)).toMatchObject({ level: "viewer" });
  }, 120_000);

  for (const [pages, folders] of [
    [WIDEN_MAX_PAGES + 1, 502],
    [2_001, WIDEN_MAX_FOLDERS + 1],
  ]) {
    it(`counts Trash at ${pages} pages and ${folders} folders and never blocks narrowing or removal`, async () => {
      const t = await tree(pages, folders);
      // Size must not disclose a folder to someone who cannot act on it.
      const hidden = { code: "not_found" };
      await expect(
        putFolderShare(
          ON,
          t.grantee,
          t.root,
          { email: t.oldReader.email, role: "viewer" },
          interactive,
        ),
      ).rejects.toMatchObject(hidden);
      await expect(
        moveFolder(ON, t.grantee, t.root, { parentId: t.dest }, interactive),
      ).rejects.toMatchObject(hidden);
      const over = { code: "folder_too_large" };
      await expect(t.share("viewer")).rejects.toMatchObject(over);
      await expect(t.move()).rejects.toMatchObject(over);
      await t.grant(t.root, t.grantee.email, "editor");
      await expect(t.share("commenter")).rejects.toMatchObject(over);
      expect(await t.narrowPreview()).toMatchObject({
        overBound: true,
        confirmToken: null,
      });
      await t.share("viewer");
      expect(await t.access(t.grantee, pages - 1)).toMatchObject({
        level: "viewer",
      });
      await deleteFolderShare(ON, t.manager, t.root, t.grantee.email);
      expect(await t.access(t.grantee, pages - 1)).toBeNull();
      expect(await trashFolder(ON, t.manager, t.root)).toEqual({
        pages: pages - 1,
      });
      await restoreFolder(ON, t.manager, t.root);
      expect(await t.access(t.oldReader, pages - 1)).toMatchObject({
        level: "viewer",
      });
      expect(await t.access(t.oldReader, pages)).toBeNull();
      expect(await t.access(t.grantee, pages - 1)).toBeNull();
    }, 90_000);
  }
});
