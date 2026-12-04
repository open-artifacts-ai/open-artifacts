import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import {
  type CanCtx,
  can,
  type DecisionInput,
  decide,
} from "../../src/auth/policy.ts";

// #1499 slice 1, stage A: migration NNNN_folders (found by suffix, never by
// number). It adds tables, indexes and two nullable columns only: the
// migrated rows are the old rows, plus null columns and empty tables. This file
// proves that shape against decide() (the policy reference). That the new
// resolver SQL (accessLevel, the list filter) then gives the same level on a
// pre-migration-shaped page is proven against the real SQL in
// test/folders.legacy-parity.test.ts.
const DIR = join(import.meta.dirname, "../../migrations");
const files = readdirSync(DIR)
  .filter((f) => f.endsWith(".sql"))
  .sort();
const at = files.findIndex((f) => f.endsWith("_folders.sql"));
const sql = (f: string) => readFileSync(join(DIR, f), "utf8");

const preMigration = () => {
  const db = new DatabaseSync(":memory:");
  // Seeded rows name users and spaces, which the seed inserts itself.
  db.exec("PRAGMA foreign_keys = OFF");
  for (const f of files.slice(0, at)) db.exec(sql(f));
  return db;
};

const ROLES = ["owner", "admin", "member", "guest"] as const;
const SPACE_ROLES = ["viewer", "editor", "manager"] as const;
const SHARES = ["viewer", "editor"] as const;
const VISIBILITIES = ["private", "team", "public"] as const;
const LEVEL_OF = (a: string | null) => a;

/** Users, spaces, memberships, shares and one page per kind of space, visibility and state. */
function seed(db: DatabaseSync) {
  const user = db.prepare(
    "insert or ignore into users (id, email, name, role, created_at) values (?, ?, ?, ?, 1)",
  );
  const space = db.prepare(
    "insert or ignore into spaces (id, kind, name, owner_user_id, all_members_role, public_links, created_at) values (?, ?, ?, ?, ?, 1, 1)",
  );
  for (const r of ROLES) user.run(`u-${r}`, `${r}@x.test`, r, r);
  for (const r of SPACE_ROLES) user.run(`m-${r}`, `m-${r}@x.test`, r, "member");
  for (const r of SHARES) user.run(`s-${r}`, `s-${r}@x.test`, r, "member");
  // An explicit Viewer (the legacy comment row is cleared) beside the preserved one.
  user.run("s-plain", "s-plain@x.test", "plain", "member");
  user.run("u-none", "none@x.test", "none", "member");
  for (const id of db
    .prepare("select id from users")
    .all()
    .map((x) => (x as { id: string }).id))
    space.run(id, "personal", id, id, null);
  // One shared space with no all-members role, one with Viewer for everyone.
  space.run("sp-closed", "shared", "closed", null, null);
  space.run("sp-open", "shared", "open", null, "viewer");
  const member = db.prepare(
    "insert into space_members (space_id, user_id, role, source, created_at) values (?, ?, ?, 'manual', 1)",
  );
  for (const sp of ["sp-closed", "sp-open"])
    for (const r of SPACE_ROLES) member.run(sp, `m-${r}`, r);
  const art = db.prepare(
    `insert into artifacts (id, owner_id, space_id, title, format, visibility, created_at, updated_at, deleted_at)
     values (?, 'u-owner', ?, 't', 'html', ?, 1, 1, ?)`,
  );
  const share = db.prepare(
    "insert into shares (artifact_id, email, role, can_comment, created_by, created_at) values (?, ?, ?, ?, 'u-owner', 1)",
  );
  const pages: string[] = [];
  for (const sp of ["u-owner", "sp-closed", "sp-open"])
    for (const v of VISIBILITIES)
      for (const deleted of [null, 2]) {
        const id = `${sp}:${v}:${deleted ? "trash" : "live"}`;
        pages.push(id);
        art.run(id, sp, v, deleted);
        for (const r of SHARES) {
          share.run(id, `s-${r}@x.test`, r, 0);
        }
        share.run(id, "guest@x.test", "viewer", 1);
        share.run(id, "s-plain@x.test", "viewer", 0);
        // The trigger wrote a legacy comment row for each member Viewer
        // (preserved, pre-#3269); an explicit assignment clears it.
        db.prepare(
          "delete from legacy_viewer_comments where artifact_id = ? and email = 's-plain@x.test'",
        ).run(id);
      }
  return pages;
}

type Out = Record<string, string | null>;

/** Every caller's level on every page, the way authz.ts gathers it, through the live decide(). */
function levels(db: DatabaseSync, pages: string[]): Out {
  const users = db.prepare("select id, email, role from users").all() as {
    id: string;
    email: string;
    role: NonNullable<DecisionInput["caller"]>["orgRole"];
  }[];
  const out: Out = {};
  const page = db.prepare(
    `select a.visibility, a.deleted_at is not null deleted, s.kind, s.public_links, s.all_members_role
       from artifacts a join spaces s on s.id = a.space_id where a.id = ?`,
  );
  const spaceRole = db.prepare(
    "select role from space_members where space_id = ? and user_id = ? order by case role when 'manager' then 3 when 'editor' then 2 else 1 end desc limit 1",
  );
  const shareRole = db.prepare(
    "select role, can_comment from shares where artifact_id = ? and email = ?",
  );
  for (const id of pages) {
    const p = page.get(id) as {
      visibility: DecisionInput["artifact"]["visibility"];
      deleted: number;
      kind: "personal" | "shared";
      public_links: number;
      all_members_role: DecisionInput["space"]["allMembersRole"];
    };
    const spaceId = id.split(":")[0] as string;
    for (const caller of [null, ...users]) {
      const sr = caller
        ? (shareRole.get(id, caller.email) as
            | { role: "viewer" | "editor"; can_comment: number }
            | undefined)
        : undefined;
      const mr = caller
        ? (spaceRole.get(spaceId, caller.id) as
            | { role: "viewer" | "editor" | "manager" }
            | undefined)
        : undefined;
      for (const allowDeleted of [false, true])
        out[`${id}|${caller?.id ?? "anon"}|${allowDeleted}`] = LEVEL_OF(
          decide({
            caller: caller ? { id: caller.id, orgRole: caller.role } : null,
            cap: caller?.role === "guest" ? "guest" : null,
            artifact: {
              spaceId,
              spaceKind: p.kind,
              visibility: p.visibility,
              deleted: p.deleted === 1,
            },
            space: {
              publicLinks: p.public_links === 1,
              allMembersRole: p.all_members_role,
            },
            spaceRole: mr?.role ?? null,
            shareRole: sr
              ? sr.role === "viewer" && sr.can_comment
                ? "commenter"
                : sr.role
              : null,
            allowDeleted,
          }),
        );
    }
  }
  return out;
}

/**
 * Every caller's comment and live-data capability on every page, from the rows
 * as they stand: the share word as the resolver reads it (a stored Viewer with
 * its legacy comment row, or can_comment, is a Commenter), then can().
 */
function capabilities(db: DatabaseSync, pages: string[]): Out {
  const users = db.prepare("select id, email, role from users").all() as {
    id: string;
    email: string;
    role: NonNullable<DecisionInput["caller"]>["orgRole"];
  }[];
  const out: Out = {};
  const page = db.prepare(
    `select a.visibility, a.deleted_at is not null deleted, s.kind, s.public_links, s.all_members_role
       from artifacts a join spaces s on s.id = a.space_id where a.id = ?`,
  );
  const spaceRole = db.prepare(
    "select role from space_members where space_id = ? and user_id = ? order by case role when 'manager' then 3 when 'editor' then 2 else 1 end desc limit 1",
  );
  const share = db.prepare(
    `select role, can_comment, (select lc.can_comment from legacy_viewer_comments lc
       where lc.artifact_id = shares.artifact_id and lc.email = shares.email order by lc.id desc limit 1) as legacy
       from shares where artifact_id = ? and email = ?`,
  );
  for (const id of pages) {
    const p = page.get(id) as {
      visibility: DecisionInput["artifact"]["visibility"];
      deleted: number;
      kind: "personal" | "shared";
      public_links: number;
      all_members_role: DecisionInput["space"]["allMembersRole"];
    };
    const spaceId = id.split(":")[0] as string;
    for (const caller of [null, ...users]) {
      const sr = caller
        ? (share.get(id, caller.email) as
            | {
                role: "viewer" | "editor";
                can_comment: number;
                legacy: number | null;
              }
            | undefined)
        : undefined;
      const mr = caller
        ? (spaceRole.get(spaceId, caller.id) as
            | { role: "viewer" | "editor" | "manager" }
            | undefined)
        : undefined;
      const word: DecisionInput["shareRole"] = sr
        ? sr.role === "viewer" && (sr.can_comment === 1 || sr.legacy === 1)
          ? "commenter"
          : sr.role
        : null;
      const capped = caller?.role === "guest";
      const team = caller !== null && caller.role !== "guest";
      const level = decide({
        caller: caller ? { id: caller.id, orgRole: caller.role } : null,
        cap: capped ? "guest" : null,
        artifact: {
          spaceId,
          spaceKind: p.kind,
          visibility: p.visibility,
          deleted: p.deleted === 1,
        },
        space: {
          publicLinks: p.public_links === 1,
          allMembersRole: p.all_members_role,
        },
        spaceRole: mr?.role ?? null,
        shareRole: word,
        allowDeleted: false,
      });
      const spaceRank =
        p.kind === "shared"
          ? Math.max(mr ? 1 : 0, team && p.all_members_role ? 1 : 0)
          : 0;
      const ctx: CanCtx = {
        cap: capped ? "guest" : null,
        personal: p.kind !== "shared",
        anonymous: caller === null,
        shareRole: word,
        commenterPath: word === "commenter",
        inheritedCommentAccess:
          spaceRank > 0 ||
          p.visibility === "public" ||
          (p.visibility === "team" && team),
      };
      out[`${id}|${caller?.id ?? "anon"}`] = JSON.stringify({
        comment: can(level, "comments.write", ctx),
        liveViewers: can(level, "data.write", {
          ...ctx,
          dataWriters: "viewers",
        }),
        liveEditors: can(level, "data.write", {
          ...ctx,
          dataWriters: "editors",
        }),
      });
    }
  }
  return out;
}

describe("0070 folders migration", () => {
  it("leaves every comment and live-data capability unchanged, preserved Viewer and capped guest included", () => {
    const db = preMigration();
    const pages = seed(db);
    const was = capabilities(db, pages);
    const legacy = db
      .prepare("select * from legacy_viewer_comments order by id")
      .all();
    // The seed reaches both answers.
    const vals = Object.values(was).map((v) => JSON.parse(v as string));
    expect(new Set(vals.map((v) => v.comment))).toEqual(new Set([true, false]));
    expect(new Set(vals.map((v) => v.liveViewers))).toEqual(
      new Set([true, false]),
    );
    const idOf = (email: string) =>
      (
        db.prepare("select id from users where email = ?").get(email) as {
          id: string;
        }
      ).id;
    const pick = (email: string) =>
      JSON.parse(was[`u-owner:private:live|${idOf(email)}`] as string);
    // The preserved Viewer comments; the explicit Viewer does not; the capped
    // guest on a Commenter share comments and writes where viewers may.
    expect(pick("s-viewer@x.test").comment).toBe(true);
    expect(pick("s-plain@x.test").comment).toBe(false);
    expect(pick("guest@x.test")).toEqual({
      comment: true,
      liveViewers: true,
      liveEditors: false,
    });
    db.exec(sql(files[at] as string));
    expect(capabilities(db, pages)).toEqual(was);
    expect(
      db.prepare("select * from legacy_viewer_comments order by id").all(),
    ).toEqual(legacy);
  });

  it("leaves every row, and so every decide() level, unchanged", () => {
    const db = preMigration();
    const pages = seed(db);
    const was = levels(db, pages);
    // The seed must cover real levels, not only refusals.
    expect(new Set(Object.values(was))).toEqual(
      new Set(["owner", "manager", "editor", "viewer", null]),
    );
    const rows = db.prepare("select * from artifacts order by id").all();
    const shares = db.prepare("select * from shares order by rowid").all();
    db.exec(sql(files[at] as string));
    expect(levels(db, pages)).toEqual(was);
    // Existing rows are untouched apart from the two new null columns.
    expect(db.prepare("select * from artifacts order by id").all()).toEqual(
      rows.map((r) => ({
        ...(r as object),
        folder_id: null,
        deleted_via: null,
      })),
    );
    expect(db.prepare("select * from shares order by rowid").all()).toEqual(
      shares,
    );
    for (const t of [
      "folders",
      "folder_paths",
      "share_rows",
      "revoke_outbox",
      "confirm_effects",
      "confirm_effect_members",
    ])
      expect(db.prepare(`select count(*) c from ${t}`).get()).toEqual({ c: 0 });
  });

  describe("constraints", () => {
    const migrated = () => {
      const db = preMigration();
      seed(db);
      db.exec(sql(files[at] as string));
      return db;
    };
    const folder = (
      db: DatabaseSync,
      id: string,
      space: string,
      name: string,
      deletedAt: number | null = null,
    ) =>
      db
        .prepare(
          "insert into folders (id, space_id, parent_id, name, depth, created_by, created_at, updated_at, deleted_at) values (?, ?, null, ?, 1, 'u-owner', 1, 1, ?)",
        )
        .run(id, space, name, deletedAt);

    it("refuses two live top folders whose names differ only by ASCII case", () => {
      const db = migrated();
      folder(db, "f1", "sp-closed", "Plans");
      expect(() => folder(db, "f2", "sp-closed", "pLANS")).toThrow(/UNIQUE/);
    });

    it("allows the same name in two spaces, and a trashed plus a live pair", () => {
      const db = migrated();
      folder(db, "f1", "sp-closed", "Plans");
      folder(db, "f2", "sp-open", "Plans");
      folder(db, "f3", "sp-closed", "Old", 5);
      folder(db, "f4", "sp-closed", "old");
      expect(db.prepare("select count(*) c from folders").get()).toEqual({
        c: 4,
      });
    });

    it("refuses a depth outside 1 to 20 and an unknown kind", () => {
      const db = migrated();
      const put = (depth: number, kind: string) =>
        db
          .prepare(
            "insert into folders (id, space_id, name, kind, depth, created_by, created_at, updated_at) values (?, 'sp-open', ?, ?, ?, 'u-owner', 1, 1)",
          )
          .run(`d${depth}${kind}`, `n${depth}${kind}`, kind, depth);
      expect(() => put(0, "normal")).toThrow(/CHECK/);
      expect(() => put(21, "normal")).toThrow(/CHECK/);
      expect(() => put(5, "other")).toThrow(/CHECK/);
      put(20, "sealed");
    });

    it("allows one live top-level sealed folder per space, and sealed folders below it", () => {
      const db = migrated();
      const put = (
        id: string,
        parent: string | null,
        depth: number,
        deletedAt: number | null = null,
      ) =>
        db
          .prepare(
            "insert into folders (id, space_id, parent_id, name, kind, depth, created_by, created_at, updated_at, deleted_at) values (?, 'u-owner', ?, ?, 'sealed', ?, 'u-owner', 1, 1, ?)",
          )
          .run(id, parent, id, depth, deletedAt);
      put("mem", null, 1);
      put("mem-proj", "mem", 2);
      expect(() => put("mem2", null, 1)).toThrow(/UNIQUE/);
      // A trashed root does not block a new one.
      db.prepare("update folders set deleted_at = 5 where id = 'mem'").run();
      put("mem3", null, 1);
    });

    it("refuses an unknown revoke outbox kind", () => {
      const db = migrated();
      const put = db.prepare(
        "insert into revoke_outbox (id, kind, target_id, reason, created_at) values (?, ?, 'x', 'test', 1)",
      );
      put.run("o1", "user");
      put.run("o2", "artifact");
      expect(() => put.run("o3", "group")).toThrow(/CHECK/);
    });

    const row = (
      db: DatabaseSync,
      id: string,
      kind: string,
      grantee: string,
      role = "viewer",
    ) =>
      db
        .prepare(
          "insert into share_rows (id, resource_kind, resource_id, grantee_kind, grantee_id, role, created_by, created_at) values (?, 'folder', 'f1', ?, ?, ?, 'u-owner', 1)",
        )
        .run(id, kind, grantee, role);

    it("refuses an email grantee that is not canonical", () => {
      const db = migrated();
      expect(() => row(db, "r1", "email", "Ann@X.test")).toThrow(/CHECK/);
      expect(() => row(db, "r2", "email", " ann@x.test")).toThrow(/CHECK/);
      row(db, "r3", "email", "ann@x.test");
      // Group and remote ids keep their case.
      row(db, "r4", "group", "GroupId");
      row(db, "r5", "remote", "Remote:ID");
    });

    it("keeps one row per grantee per resource, and refuses unknown kinds and roles", () => {
      const db = migrated();
      row(db, "r1", "email", "ann@x.test");
      expect(() => row(db, "r2", "email", "ann@x.test", "editor")).toThrow(
        /UNIQUE/,
      );
      expect(() => row(db, "r3", "email", "bob@x.test", "manager")).toThrow(
        /CHECK/,
      );
      expect(() => row(db, "r4", "team", "x")).toThrow(/CHECK/);
      // BINARY: two group ids that differ only by case are two grantees.
      row(db, "r5", "group", "abc");
      row(db, "r6", "group", "ABC");
    });
  });
});
