import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { describe, expect, it } from "vitest";

// #1499, "Email grantees work exactly as page shares do": every rule that asks
// whether an address holds a grant reads `shares` and the live-folder `email`
// share rows together, through the one fragment in auth/grants.ts
// (holdsLiveGrantSql / holdsLiveGrantRaw). This fails on any other place in
// src that reads the `shares` table, so a new existence check cannot see one
// table and miss the other. A site that reads `shares` on purpose is listed
// below with its reason; a stale entry fails too.

const SRC = join(import.meta.dirname, "../../src");

/**
 * `from shares`, `join shares`, the drizzle interpolations `from ${shares}` and
 * `join ${shares}`, `.from(shares)` and `.leftJoin/.innerJoin/.rightJoin/.fullJoin(shares, ...)`.
 */
const READ =
  /(?:\b(?:from|join)\s+(?:\$\{\s*)?shares\b|\.from\(shares\)|\.(?:left|inner|right|full)Join\(\s*shares\s*,)/gi;

type Site = { file: string; contains: string; reason: string };
const ALLOWED: readonly Site[] = [
  {
    file: "auth/grants.ts",
    contains: "",
    reason:
      "the shared fragments' own home: each reads shares beside the folder rows",
  },
  {
    file: "auth/authz.ts",
    contains: ".leftJoin(",
    reason:
      "accessQuery joins the caller's own page row; folder rows come in through mergedShareRoleSql",
  },
  {
    file: "auth/authz.ts",
    contains: "from ${shares}",
    reason:
      "sharedIds: the page-row half of the list filter; folderSharedIdsSql sits beside it for the folder rows",
  },
  {
    file: "services/artifacts.ts",
    contains: "select s.created_by from shares s",
    reason:
      "sharedByName: the page's own row first, folderSharerSql as its fallback",
  },
  {
    file: "services/artifacts.ts",
    contains: "not exists (select 1 from shares sc",
    reason:
      "only_me chip: the page's own rows, with inheritedGrantExistsSql on the next line",
  },
  {
    file: "services/artifacts.ts",
    contains: "exists (select 1 from shares sc",
    reason:
      "shared chip: the page's own rows, with inheritedGrantExistsSql beside it",
  },
  {
    file: "services/artifacts.ts",
    contains: ".leftJoin(",
    reason:
      "the list row's own page share for the caller; folder rows come through the merged level SQL",
  },
  {
    file: "auth/authz.ts",
    contains: "left join shares ${sql.raw(GUARD_ALIASES.sh)}",
    reason:
      "pageCanSql feeds levelSql the way accessQuery does, over its private alias pc_sh: the caller's own page row; folder rows come through the merged level SQL (mergedLevelRankSql), hung off pc_a alone",
  },
  {
    file: "services/trash.ts",
    contains: ".leftJoin(",
    reason:
      "listTrash feeds levelSql the caller's own page row (unused by decide()'s trash branch); folder rows come through the merged level SQL",
  },
  {
    file: "services/notices.ts",
    contains: ".leftJoin(",
    reason:
      "the guest's own page shares; folder rows come through ABOVE_VIEWER_GRANTS",
  },
  {
    file: "services/notices.ts",
    contains: "join shares s on s.artifact_id = a.id and s.role <> 'viewer'",
    reason:
      "ownerGrants: the page-row half of the owner's guest-share list; its union branch reads the folder rows",
  },
  {
    file: "services/search.ts",
    contains: ".leftJoin(",
    reason:
      "the caller's own page share on a hit; folder rows come through the merged level SQL",
  },
  {
    file: "services/user-words.ts",
    contains: "left join shares on shares.artifact_id=artifacts.id",
    reason:
      "the caller's own page share for levelSql on their decisions; folder rows come through the merged level SQL",
  },
  {
    file: "services/spaces.ts",
    contains: "delete from shares",
    reason: "write path: a page leaving a space drops its page shares",
  },
  {
    file: "services/shares.ts",
    contains: ".from(shares)",
    reason:
      "the share panel lists the page's own rows; inherited rows are listed apart",
  },
  {
    file: "services/shares.ts",
    contains: "FROM shares WHERE artifact_id = ? AND email = ? AND role",
    reason: "write path: putShare's no-change test on the page's own row",
  },
  {
    file: "services/shares.ts",
    contains: "FROM shares WHERE artifact_id = ?1",
    reason:
      "write path: putShare's per-page share cap and its existing-row test",
  },
  {
    file: "services/shares.ts",
    contains: "from shares where artifact_id = ? and email = ?",
    reason: "write path: the ids an audit detail names",
  },
  {
    file: "services/shares.ts",
    contains: "DELETE FROM shares",
    reason: "write path: removing the page's own row",
  },
  {
    file: "services/members.ts",
    contains: ".from(shares)",
    reason:
      "removal closes the sockets of the removed member's page shares; accessLevel rechecks every read",
  },
  {
    file: "services/members.ts",
    contains: "delete from shares",
    reason:
      "write path: member erase drops page shares (folder rows go in the same treatment)",
  },
  {
    file: "services/audit.ts",
    contains: "exists (select 1 from shares s join users u",
    reason: "audit history: matches a logged share row by its id",
  },
  {
    file: "services/audit.ts",
    contains: "from shares s left join users u",
    reason: "audit history: names the grantee of logged share rows by id",
  },
  {
    file: "services/email-move.ts",
    contains: "from shares",
    reason: "write path: an address change re-keys the page's own rows",
  },
  {
    file: "services/email-move.ts",
    contains: "delete from shares",
    reason: "write path: an address change drops the old address's page rows",
  },
  {
    file: "services/copy.ts",
    contains: ".from(shares)",
    reason: "copy carries the source page's own rows to the copy",
  },
  {
    file: "services/copy.ts",
    contains: "from shares where artifact_id = ? and email = ?",
    reason: "write path: the ids an audit detail names",
  },
  {
    file: "directory/apply.ts",
    contains: "delete from shares",
    reason:
      "write path: a directory sync deletion drops the user's page shares",
  },
  {
    file: "onboarding/untouched.ts",
    contains: "from shares h",
    reason:
      "the seeded Welcome page is never filed in a folder: any page share touches it",
  },
];

function files(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const p = join(dir, e.name);
    if (e.isDirectory()) return files(p);
    return e.name.endsWith(".ts") && !e.name.endsWith(".generated.ts")
      ? [p]
      : [];
  });
}

/** Every read of the shares table in src outside comments: file and the line it starts on. */
function reads(): { file: string; line: string }[] {
  const out: { file: string; line: string }[] = [];
  for (const path of files(SRC)) {
    const file = relative(SRC, path);
    if (file.startsWith("db/migrations") || file === "db/schema.ts") continue;
    const text = readFileSync(path, "utf8");
    const lines = text.split("\n");
    for (const m of text.matchAll(READ)) {
      const n = text.slice(0, m.index).split("\n").length - 1;
      const line = (lines[n] as string).trim();
      if (/^(\*|\/\/|\/\*)/.test(line)) continue;
      out.push({ file, line });
    }
  }
  return out;
}

describe("reads of the shares table", () => {
  const found = reads();

  it("each is a listed site (a grant check uses holdsLiveGrantSql or holdsLiveGrantRaw)", () => {
    const stray = found.filter(
      (f) =>
        !ALLOWED.some((a) => a.file === f.file && f.line.includes(a.contains)),
    );
    expect(stray).toEqual([]);
  });

  it("reports a drizzle interpolation and every join flavor (the pattern itself works)", () => {
    const hits = (src: string) => [...src.matchAll(READ)].length;
    expect(hits("sql`x in (select a from ${shares} where b)`")).toBe(1);
    expect(hits("sql`select 1 from ${ shares } s`")).toBe(1);
    expect(hits("sql`x join ${shares} s on s.a = a.id`")).toBe(1);
    for (const j of ["left", "inner", "right", "full"])
      expect(hits(`db.select().from(t).${j}Join(shares, eq(a, b))`)).toBe(1);
    expect(hits("select 1 from shares_other")).toBe(0);
    expect(hits("select 1 from share_rows")).toBe(0);
  });

  it("finds the sites it guards (the scan itself works)", () => {
    expect(found.length).toBeGreaterThan(25);
    expect(found.some((f) => f.file === "services/shares.ts")).toBe(true);
  });

  it("lists no stale site", () => {
    const stale = ALLOWED.filter(
      (a) =>
        !found.some((f) => a.file === f.file && f.line.includes(a.contains)),
    );
    expect(stale).toEqual([]);
  });

  it("gives every site a reason", () => {
    for (const a of ALLOWED) expect(a.reason.length).toBeGreaterThan(10);
  });
});
