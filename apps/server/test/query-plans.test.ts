// #248: artifacts has no non-partial owner/visibility index (each index entry
// is a billed D1 row write). Every query that could have used one still plans
// as an index SEARCH, never a full SCAN of the table.
import { env } from "cloudflare:workers";
import { type ListQuery, type Member, newId } from "@oa/shared";
import { sql } from "drizzle-orm";
import { beforeAll, describe, expect, it } from "vitest";
import { accessQuery, listFilterSql } from "../src/auth/authz.js";
import { getDb } from "../src/db/client.js";
import { artifacts } from "../src/db/schema.js";
import {
  pageGranteeIsGuestRaw,
  SPACE_COVER_COUNT_SQL,
} from "../src/services/agent-requests.js";
import { encodeCursor, listQuery } from "../src/services/artifacts.js";
import {
  CHILD_FOLDERS_AFTER_SQL,
  CHILD_FOLDERS_SQL,
} from "../src/services/folder-read.js";
import { subtreePages } from "../src/services/folders.js";
import { myGuestShares } from "../src/services/notices.js";
import { searchQuery } from "../src/services/search.js";
import { getUser } from "../src/services/users.js";
import { login } from "./helpers.js";

type Q = { sql: string; params?: unknown[] };
async function plan(q: Q): Promise<string> {
  const { results } = await env.DB.prepare(`explain query plan ${q.sql}`)
    .bind(...(q.params ?? []))
    .all<{ detail: string }>();
  return results.map((r) => r.detail).join("\n");
}

let member: Member;
const user = () => ({ kind: "user" as const, user: member });
const list = (q: Partial<ListQuery>) =>
  listQuery(env, user(), {
    scope: "all",
    limit: 25,
    includeDeleted: false,
    ...q,
  }).toSQL();
// The list filter alone (no projection): no correlated subquery per row.
const filterOnly = (scope: ListQuery["scope"]) =>
  getDb(env)
    .select({ id: artifacts.id })
    .from(artifacts)
    .where(listFilterSql(user(), scope))
    .toSQL();
// The member-removal transfer (services/members.ts), live and deleted halves.
const transfer = (deleted: boolean) =>
  getDb(env)
    .update(artifacts)
    .set({ ownerId: "b" })
    .where(
      sql`${artifacts.ownerId} = ${"a"} and ${artifacts.deletedAt} is ${sql.raw(deleted ? "not null" : "null")}`,
    )
    .toSQL();

const OWNER = "artifacts_owner_updated_live_idx";
const SPACE = "artifacts_space_live_idx";
const VIS = "artifacts_visibility_updated_live_idx";
const TRASH = "artifacts_owner_deleted_idx";
/** A share_rows row by its whole unique key (kind, id, grantee kind, grantee). */
const SR_BY_KEY =
  "SEARCH sr USING INDEX share_rows_key \\(resource_kind=\\? AND resource_id=\\? AND grantee_kind=\\? AND grantee_id=\\?\\)";
const s = (...parts: string[]) => new RegExp(parts.join("[\\s\\S]*"));
/** The spaces branches: role rows, then allMembersRole and Every-space spaces. */
const SPACES = [
  "SEARCH sm USING COVERING INDEX space_members_user_idx",
  `SEARCH artifacts USING INDEX ${SPACE}`,
  `SEARCH artifacts USING INDEX ${SPACE}`,
];
/** MULTI-INDEX OR over mine, shared-with-me, team and spaces (P3 T4). */
const ALL = s(
  "MULTI-INDEX OR",
  `SEARCH artifacts USING INDEX ${OWNER}`,
  "SEARCH artifacts USING INDEX sqlite_autoindex_artifacts_1",
  `SEARCH artifacts USING INDEX ${VIS}`,
  ...SPACES,
);

/** name → query, and what its plan must contain. */
const queries: Record<string, { q: () => Q; plan: RegExp; not?: RegExp }> = {
  // Walks the ordered index and stops at the limit: no full sort (only the
  // id tiebreak, "FOR LAST TERM OF ORDER BY", as before spaces).
  "list mine": {
    q: () => list({ scope: "mine" }),
    plan: s(`SEARCH artifacts USING INDEX ${OWNER}`),
    not: /TEMP B-TREE FOR ORDER BY/,
  },
  "list spaces": {
    q: () => list({ scope: "spaces" }),
    plan: s("MULTI-INDEX OR", ...SPACES),
  },
  "list space": {
    q: () => list({ scope: "space", spaceId: "s" }),
    plan: s(`SEARCH artifacts USING INDEX ${SPACE}`),
  },
  "list team": {
    q: () => list({ scope: "team" }),
    plan: s(`SEARCH artifacts USING INDEX ${VIS}`),
  },
  "list shared": {
    q: () => list({ scope: "shared" }),
    plan: s("SEARCH artifacts USING INDEX sqlite_autoindex_artifacts_1"),
  },
  "list all": { q: () => list({ scope: "all" }), plan: ALL },
  "list all, cursor": {
    q: () => list({ scope: "all", cursor: encodeCursor({ u: 1, i: newId() }) }),
    plan: ALL,
  },
  "list all, visibility=public": {
    q: () => list({ scope: "all", visibility: "public" }),
    plan: s(`SEARCH artifacts USING INDEX ${VIS}`),
  },
  "list all, owner filter": {
    q: () => list({ scope: "all", owner: "x@x.com" }),
    plan: s(`SEARCH artifacts USING INDEX ${OWNER}`),
  },
  "list all, q": {
    q: () => list({ scope: "all", q: "hello" }),
    plan: s("SEARCH artifacts USING INTEGER PRIMARY KEY"),
  },
  "trash: list mine, includeDeleted": {
    q: () => list({ scope: "mine", includeDeleted: true }),
    plan: s(
      "MULTI-INDEX OR",
      `SEARCH artifacts USING INDEX ${OWNER}`,
      `SEARCH artifacts USING INDEX ${TRASH}`,
    ),
  },
  "trash: list team, includeDeleted": {
    q: () => list({ scope: "team", includeDeleted: true }),
    plan: s(
      `SEARCH artifacts USING INDEX ${VIS}`,
      `SEARCH artifacts USING INDEX ${TRASH}`,
    ),
  },
  "trash: list all, includeDeleted": {
    q: () => list({ scope: "all", includeDeleted: true }),
    plan: s(
      "MULTI-INDEX OR",
      `SEARCH artifacts USING INDEX ${OWNER}`,
      "sqlite_autoindex_artifacts_1",
      `SEARCH artifacts USING INDEX ${VIS}`,
      ...SPACES,
      `SEARCH artifacts USING INDEX ${TRASH}`,
    ),
  },
  search: {
    q: () => searchQuery(env, user(), '"hello"', 0, 25).toSQL(),
    plan: s("SEARCH artifacts USING INTEGER PRIMARY KEY"),
  },
  // #1499: the folder branch is uncorrelated and walks the closure by its
  // ancestor index: the grantee index for the caller's rows, the folder_live
  // partial index for the pages (the scan checks below fail on a table scan).
  "list shared reaches pages through folder rows": {
    q: () => list({ scope: "shared" }),
    plan: s(
      "MULTI-INDEX OR",
      "SEARCH artifacts USING INDEX sqlite_autoindex_artifacts_1",
      "SEARCH sr USING (COVERING )?INDEX share_rows_grantee",
      "SEARCH fp USING (COVERING )?INDEX folder_paths_ancestor",
      "SEARCH pa USING (COVERING )?INDEX artifacts_folder_live \\(folder_id=\\? AND space_id=\\?",
    ),
    // Folders are reached by primary key, never by walking a whole space.
    not: /SEARCH (pf|f) USING INDEX folders_(sibling_name_live|space_deleted|parent_live)/,
  },
  "list all reaches pages through folder rows": {
    q: () => list({ scope: "all" }),
    plan: s(
      "SEARCH pa USING (COVERING )?INDEX artifacts_folder_live \\(folder_id=\\? AND space_id=\\?",
    ),
  },
  // #1499: the sealed predicate (a sealed folder's pages list only for their
  // owner) is one uncorrelated pass over the partial index of sealed folders.
  "list all excludes sealed pages by an uncorrelated set": {
    q: () => filterOnly("all"),
    plan: s("MULTI-INDEX OR", "SCAN sf USING COVERING INDEX folders_sealed"),
    not: /CORRELATED/,
  },
  "list team excludes sealed pages by an uncorrelated set": {
    q: () => filterOnly("team"),
    plan: s(
      `SEARCH artifacts USING INDEX ${VIS}`,
      "SCAN sf USING COVERING INDEX folders_sealed",
    ),
    not: /CORRELATED/,
  },
  "search walks up through folder rows per returned row": {
    q: () => searchQuery(env, user(), '"hello"', 0, 25).toSQL(),
    plan: s(
      "SEARCH artifacts USING INTEGER PRIMARY KEY",
      "SEARCH fp USING PRIMARY KEY \\(folder_id=\\?",
      SR_BY_KEY,
    ),
  },
  "accessQuery walks up from the page's folder": {
    q: () => accessQuery(env, user(), newId()).toSQL(),
    plan: s(
      "SEARCH artifacts USING INDEX sqlite_autoindex_artifacts_1",
      "SEARCH fp USING PRIMARY KEY \\(folder_id=\\?",
      SR_BY_KEY,
    ),
  },
  // #1499: a folder trash reads the pages under it through the closure and
  // artifacts_folder_live, never by walking every live page of the space (its
  // rows read then grow with the space, not with the folder).
  "folder trash reaches its pages through the closure": {
    q: () => {
      const f = subtreePages("f", "s");
      return { sql: `select a.id ${f.sql}`, params: f.params };
    },
    plan: s(
      "SEARCH fp USING (COVERING )?INDEX folder_paths_ancestor",
      "SEARCH a USING (COVERING )?INDEX artifacts_folder_live \\(folder_id=\\? AND space_id=\\?",
    ),
    not: /SEARCH a USING INDEX artifacts_space_live_idx/,
  },
  // #1499: the guest-share notice starts from the caller's own live pages and
  // walks to share rows by key; it never scans the shares or share_rows tables.
  "my guest shares start from the owner's pages": {
    q: () => myGuestShares(env, member, 6).toSQL(),
    plan: s(
      `SEARCH a USING INDEX ${OWNER}`,
      "SEARCH s USING (COVERING )?INDEX (shares_artifact|sqlite_autoindex_shares_1|shares_[a-z_]+)",
      "SEARCH fp USING PRIMARY KEY \\(folder_id=\\?",
      "SEARCH sr USING INDEX share_rows_key \\(resource_kind=\\? AND resource_id=\\? AND grantee_kind=\\?",
    ),
    not: /SCAN (shares|s)\b/,
  },
  // #1499: the guest check starts from the page's grantees and looks each user
  // up by the unique email index; it never scans users.
  "agent request: page open to a guest": {
    q: () => ({
      sql: `select 1 as x where ${pageGranteeIsGuestRaw("?1")}`,
      params: [newId()],
    }),
    plan: s("SEARCH u USING (COVERING )?INDEX users_email_unique \\(email=\\?"),
    not: /SCAN (users|u)\b/,
  },
  "agent request: pages a space entry covers": {
    q: () => ({ sql: SPACE_COVER_COUNT_SQL, params: ["s", "r"] }),
    plan: s(
      "SEARCH a USING INDEX artifacts_space_live_idx",
      "SEARCH u USING (COVERING )?INDEX users_email_unique \\(email=\\?",
    ),
    not: /SCAN (users|u)\b/,
  },
  // #1499: list by folder reads that folder's pages by the folder_live index.
  "list by folderId reads the folder's pages by its index": {
    q: () => list({ scope: "all", folderId: newId() }),
    plan: s(
      "SEARCH artifacts USING INDEX artifacts_folder_live \\(folder_id=\\? AND space_id=\\?",
    ),
  },
  // #1499: search by folderId walks the closure by its ancestor key, then the
  // pages by artifacts_folder_live; never a scan of folder_paths or artifacts,
  // and never every live page of the space. The shape is the one search()
  // runs: no outer spaceId (it would make the planner read the whole space),
  // the space check inside the set.
  "search by folderId reaches pages through the closure": {
    q: () =>
      searchQuery(env, user(), null, 0, 25, undefined, undefined, {
        folderId: newId(),
        folderSpaceId: newId(),
        scope: "all",
      }).toSQL(),
    plan: s(
      "SEARCH artifacts USING INDEX sqlite_autoindex_artifacts_1 \\(id=\\?\\)",
      "SEARCH fp USING (COVERING )?INDEX folder_paths_ancestor",
      "SEARCH fa USING INDEX artifacts_folder_live \\(folder_id=\\? AND space_id=\\?",
    ),
    not: /artifacts_space_live_idx|MULTI-INDEX OR/,
  },
  "search by folderId with words reaches pages through the closure": {
    q: () =>
      searchQuery(env, user(), '"hello"', 0, 25, undefined, undefined, {
        folderId: newId(),
        folderSpaceId: newId(),
        scope: "all",
      }).toSQL(),
    plan: s(
      "SEARCH fp USING (COVERING )?INDEX folder_paths_ancestor",
      "SEARCH fa USING INDEX artifacts_folder_live \\(folder_id=\\? AND space_id=\\?",
    ),
  },
  // #1499: a folder's child folders ride the live sibling-name index, the
  // statements folder-read.ts runs. A later page seeks (`name>?`), it does not
  // walk the siblings from the first name.
  "folder children ride the sibling-name index": {
    q: () => ({ sql: CHILD_FOLDERS_SQL, params: ["s", "p", 26] }),
    plan: s("SEARCH folders USING (COVERING )?INDEX folders_sibling_name_live"),
    not: /USE TEMP B-TREE/,
  },
  "folder children after a cursor seek on the sibling-name index": {
    q: () => ({ sql: CHILD_FOLDERS_AFTER_SQL, params: ["s", "p", 26, "m"] }),
    plan: s(
      "SEARCH folders USING (COVERING )?INDEX folders_sibling_name_live \\(space_id=\\? AND <expr>=\\? AND name>\\?\\)",
    ),
    not: /USE TEMP B-TREE/,
  },
  "purge cron": {
    q: () => ({
      sql: `select id, rowid as rid, purge_attempts as attempts from artifacts
     where deleted_at is not null and deleted_at < ?
       and (purge_after is null or purge_after <= ?)
     order by purge_attempts, deleted_at limit ?`,
      params: [1, 1, 50],
    }),
    plan: s("SEARCH artifacts USING INDEX artifacts_deleted_idx"),
  },
  "reindex cron": {
    q: () => ({
      sql: `select a.id, a.current_version as v from artifacts a
     join versions v on v.artifact_id = a.id and v.version = a.current_version
     where a.deleted_at is null and v.text_indexed = 0
       and coalesce(v.format, a.format) <> 'pdf' and a.updated_at < ?
     order by a.updated_at limit ?`,
      params: [1, 50],
    }),
    // Unchanged by #248: walks a live partial index (live rows only). 0009's
    // narrower artifacts_space_live_idx reads the same live rows and SQLite
    // now prefers it; either is a live-only scan, never the table.
    plan: s(`SCAN a USING INDEX (artifacts_space_live_idx|${OWNER})`),
  },
  "member removal: transfer live": {
    q: () => transfer(false),
    plan: s(`SEARCH artifacts USING INDEX ${OWNER}`),
  },
  "member removal: transfer deleted": {
    q: () => transfer(true),
    plan: s(`SEARCH artifacts USING COVERING INDEX ${TRASH}`),
  },
};

describe("artifacts query plans (#248)", () => {
  beforeAll(async () => {
    const { userId } = await login("plans@x.com");
    member = (await getUser(env, userId)) as Member;
  });

  for (const [name, { q, plan: want, not }] of Object.entries(queries)) {
    it(name, async () => {
      const p = await plan(q());
      // A bare "SCAN artifacts" (or its alias a) reads the whole table.
      expect(p).not.toMatch(/^SCAN (artifacts|a)$/m);
      // #1499: the share rows and the closure are only ever searched by key:
      // never scanned, and never a share_rows search keyed on resource_kind alone.
      expect(p).not.toMatch(/SCAN (share_rows|folder_paths|sr|fp)\b/);
      // ... and a share_rows search never rides on its first column alone,
      // nor on the grantee index's first column alone (a whole-kind walk).
      expect(p).not.toMatch(/share_rows_grantee \(grantee_kind=\?\)\s*$/m);
      expect(p).not.toMatch(/share_rows[^\n]*\(resource_kind=\?\)\s*$/m);
      expect(p).toMatch(want);
      if (not) expect(p).not.toMatch(not);
    });
  }
});
