# Share rows and folders: the access contract (#1499, #1500)

Status: proposed, before any folders code. Code read at origin/main 9ec055412.
Spec: the folders page (https://artifacts.leourbina.com/a/cqhtKqDRUgMrSivB, v11),
"Ready to build" picked by Leo on 2026-12-04 01:27Z. Mockups of record:
https://artifacts.leourbina.com/a/e9DBUcdnK6MVTVUm.

A share row says who has access to what, and at which role. Today the only
row is `shares` (one page, one email address). Folders (#1499) add rows on
folders that flow down to everything inside. Groups (slice 3) add rows whose
grantee is a group. Sharing with other teams (#1500) adds rows whose grantee
lives on another instance. This file fixes one format for all of them, so
each slice adds kinds, not tables. It also fixes the folder model and the
sealed folder that memory (#1218) needs.

This is a security document. Every rule here is one the slice 1 tests pin
(last section). File and line references are to 9ec055412.

## Terms

- **Space**: today's `spaces` row, personal (My Artifacts) or shared. Slice 1
  does not change spaces. Slice 2 shows shared spaces as team folders.
- **Folder**: a new row inside one space. Its parent is another folder in the
  same space, or none (the top of the space).
- **Page**: an `artifacts` row. It sits in one space and in at most one folder
  (`folder_id`; null is the top of its space). No shortcuts.
- **Share row**: one grant of one role on one resource to one grantee.
- **Level**: what `decide()` returns (`apps/server/src/auth/policy.ts`):
  viewer, editor, manager, owner. A share row never yields manager or owner.
- **Grant**: "holds a live grant on page P" means a `shares` row on P, or an
  `email` share row on a live folder above P (rule 1).

## The share row

One logical format. Slice 1 stores folder rows in a new table, `share_rows`.
Page rows for email grantees stay in `shares`, which is already the
(page, email) projection of this format.

| Column | Type | Meaning |
|---|---|---|
| `id` | text PK | Opaque id, also the audit `shareId`. Never reused. |
| `resource_kind` | text | `folder` in slice 1. `artifact` is reserved (below). |
| `resource_id` | text | The folder or page id. No FK: purge deletes rows in code. |
| `grantee_kind` | text | `email` in slice 1. `group` (slice 3) and `remote` (#1500) are reserved. |
| `grantee_id` | text, BINARY | `email`: `normalizeEmail()` (trimmed, lowercased). `group`: the group id as issued, never its email. `remote`: defined by #1500, stored as issued. |
| `role` | text | `viewer`, `commenter` or `editor`, stored as the word. No `can_comment` flag. |
| `created_by` | text | users.id of the person who shared. |
| `created_at` | integer | ms. |

- **Unique** on (`resource_kind`, `resource_id`, `grantee_kind`, `grantee_id`):
  one row per grantee per resource. Sharing again updates the role.
- **Grantee index** `share_rows_grantee` on (`grantee_kind`, `grantee_id`,
  `resource_kind`, `resource_id`). It serves "what is shared with me" and the
  inheritance subquery, so neither plans on the unique index by
  `resource_kind` alone.
- **Collation**: no column is NOCASE. Every write and lookup binds the
  canonical value and compares with plain `=`, never `COLLATE NOCASE` or
  `lower()`, so the indexes serve every lookup. A CHECK keeps email rows
  canonical: `grantee_kind <> 'email' or grantee_id = lower(trim(grantee_id))`.
  Group and remote ids keep their case.
- **CHECKs list every kind this file defines**, built or not:
  `resource_kind in ('artifact', 'folder')`, `grantee_kind in ('email',
  'group', 'remote')`, `role in ('viewer', 'commenter', 'editor')`. A later
  slice adds code, not a table rebuild. **A kind the running release does
  not build grants nothing and counts for nothing** (fail closed): not in
  access, not in lists, not in guest sign-in. Tests pin this for `group`,
  `remote` and `artifact` rows in slice 1.
- **Cap**: at most 200 rows per resource, checked in the insert's SQL, as
  `MAX_SHARES` is for pages (`services/shares.ts:66`).
- **No manager or owner in a row.** Managing a folder comes from owning the
  space (My Artifacts) or a Manager role in a shared space, never from a row.

### Page rows: `shares` now, `share_rows` later

Page rows for email grantees stay in `shares` (PK artifact and email, role
`viewer`/`editor` plus `can_comment`). Slice 1 writes no `artifact` rows.
Before slice 3 or #1500 writes the first page row with another grantee kind,
its issue names one of: (a) moving `shares` into `share_rows` (two releases,
its own issue), or (b) this interim rule: `artifact` rows in `share_rows`
carry only grantee kinds other than `email`; access takes the max over both
tables; the 200 cap per page counts both tables in the insert's SQL; every
path that hard-deletes a page (purge cron, purge now, member erase) deletes
its `artifact` rows in the same batch; every reader that counts or lists a
page's shares reads both.

### Email grantees work exactly as page shares do

A folder row can name someone with no account yet. Every rule that today
reads `shares` to decide whether an address holds a grant reads `shares`
and live-folder `email` share rows together, through one shared SQL fragment
(so no path sees one table and misses the other):

- **Writes.** A folder share (new, or a changed role) runs `putShare`'s
  checks in the same order: no new shares under suspension
  (`shares.ts:225`), no sharing with yourself, `shareReach`, and
  `outside_sharing_off` for an outside address with no user row
  (`shares.ts:236-244`). A new row for a lapsed guest reactivates them
  (`REACTIVATE_GUEST`, with its lapse audit). No share row is written any
  other way.
- **Sign-in and guests.** First login creates the guest when a grant exists
  (`users.ts:326-334`). The `SHARED` query (code and link eligibility) and
  the `UNSHARED` fence (`identity.ts:299-306, 365-366`). `UNSHARED_GUEST` in
  `removeGuestIfUnshared` (`shares.ts:688-729`): a guest lapses only when no
  grant of either kind remains. The first-read outside-sharing default
  (`outside.ts:47-54`). Agent-request guest checks (`pageIsOpen`,
  `spaceHasGuest`, `agent-requests.ts:63-145`).
- **Removals.** Folder unshare, lowering a row to nothing, and trashing or
  purging a folder with rows run `removeGuestIfUnshared` for each address
  that lost a row.
- **Address changes.** An email change re-keys the rows (the higher role
  wins). Every treatment that drops an address's `shares` drops its email
  share rows too, in the same batch and behind the same gate:
  `moveUserEmail` (`email-move.ts`), member erase (`ERASE_WIPES`,
  `members.ts`) and the directory sync deletion (`DROP_SHARES` before
  `PLACEHOLDER`, `directory/apply.ts:270-271`). A sync revive leaves rows
  alone, as it does `shares`.
- A lint fails any new existence check on `from shares` that does not use the
  shared fragment.

## Folders

`folders` table (new):

| Column | Meaning |
|---|---|
| `id` | Opaque id, same alphabet as artifact ids. A folder's own link uses it. |
| `space_id` | The space it sits in, FK `spaces(id)` without cascade (as `artifacts.space_id`). |
| `parent_id` | Parent folder in the same space, or null for the top of the space. |
| `name` | 1 to 120 characters, trimmed, no `/`. Unique among live sibling folders, case-insensitive (below). |
| `kind` | `normal` or `sealed` (below). Only server code sets `sealed`. CHECK lists both. |
| `depth` | 1 for a top folder, at most 20. |
| `created_by`, `created_at`, `updated_at` | As for artifacts. |
| `deleted_at`, `deleted_via` | Trash. `deleted_via` is the folder whose trashing took this one. |

- **Names** are unique by a partial unique expression index on
  (`space_id`, `coalesce(parent_id, '')`, `name COLLATE NOCASE`) where
  `deleted_at is null`. The `coalesce` matters: SQLite treats NULLs as
  distinct in a unique index, so without it top folders would never clash.
  NOCASE folds ASCII only, as for emails. A make, rename, move or restore
  that would clash is refused with 409 `folder_name_taken`, also when the
  index itself refuses a racing write (never a 500). Nothing is renamed
  automatically. The same name in two spaces, or once in the trash and once
  live, is fine. Pages are not siblings for this rule.
- **`folder_paths`** (new), a closure table: (`folder_id`, `ancestor_id`,
  `distance`), one row per folder and each ancestor or itself, so at most 20
  rows per folder. PRIMARY KEY (`folder_id`, `ancestor_id`) WITHOUT ROWID
  answers "what is above this page"; index (`ancestor_id`, `folder_id`)
  answers "what is inside this folder". No query on the hot path recurses.
- **`artifacts`** gains `folder_id` and `deleted_via`, both nullable, both by
  `ALTER TABLE ADD`. Partial index on `folder_id` where `folder_id is not
  null and deleted_at is null`, and on `deleted_via` where it is not null
  (folders get the same two). A publish writes no new index row, so the
  `test/d1-rows.test.ts` pins hold for pages outside folders.
- **Migration**: tables, indexes and `ADD` columns only, so no marker is
  needed (`scripts/ci/check-migration-marker.py`). No triggers, no
  backfill. Every existing page keeps `folder_id` null and stays at the top
  of its space, so **nobody gains or loses access**. A node migration test
  in the house pattern computes every caller's level on every page before
  and after and finds them equal. Each new table gets a seed rule in
  `scripts/migration-seed.ts`.

### Invariants

Each is enforced in the write's own SQL (compare-and-set), never by a read
before the write, and pinned by tests.

1. A page's folder is in the page's space. A folder's parent is in the
   folder's space.
2. A page in My Artifacts keeps `space_id = owner_id`. Folders never change
   who owns a page.
3. Depth: no folder is deeper than 20. A make or move that would push any
   folder in the subtree past 20 is refused (`folder_too_deep`).
4. No cycles: a folder never moves into itself or anything below it
   (`folder_cycle`). A folder move is one D1 batch. Its first statement is a
   compare-and-set update of the folder's `parent_id` that matches only if,
   read from current rows in that statement: the target is not inside the
   folder (by `folder_paths`), the subtree stays within depth 20, the target
   is live and in the allowed space, the name is free there, and the
   folder's `parent_id` and `space_id` still hold the values the request
   read. Every later statement in the batch (the `folder_paths` delete and
   insert, the depth update, and for a cross-space move every `space_id`) is
   gated on that update having changed a row, and derives the subtree from
   `folder_paths` inside the batch, never from ids read before it. A refused
   move writes nothing. A test helper checks after every folder write in the
   tests that `folder_paths` equals the closure of `parent_id`, distances
   included, and that `depth` matches.
5. A live page or folder never sits in a trashed folder. Publish, copy, make
   and move into a folder check in the same statement that the target is
   live (`parent_in_trash` otherwise). Because a folder trash is atomic
   (below), a live folder implies live ancestors.
6. **Leaving a space leaves its folders.** Every write that changes a page's
   `space_id` or `owner_id` without moving its whole folder sets `folder_id`
   and `deleted_via` to null in the same update: today `moveArtifact`
   (`spaces.ts:1933`), `transferArtifact` (`:1999`) and `transferPersonal`
   (`:2182`), and any later one. The page lands at the top of its new space.
   A test lists every update of `artifacts.space_id` or `owner_id` in the
   source (the revocation-lint pattern), so a new one cannot skip this. As a
   second guard, both resolvers count a folder row only when the folder is
   live and `folders.space_id = artifacts.space_id`: a stale `folder_id`
   grants nothing.
7. A space holding any folder, live or trashed, is not empty: `deleteSpace`'s
   `empty` predicate (`spaces.ts:593-640`) adds `not exists (select 1 from
   folders where space_id = ?)`, still one statement, refusal still
   `space_not_empty`.

## How access resolves

`decide()` keeps its shape and order. One input changes: `shareRole` becomes
the highest of the page's own row and every folder row above it.

1. **Inherited role** for caller C on page P is the highest of:
   - C's `shares` row on P, read as its API role with `shareRoleSql()`
     (`db/share-role.ts`), which counts a preserved pre-#3269 Viewer as
     Commenter (`LEGACY_COMMENT`);
   - C's `email` share rows on every folder above P: `folder_paths` where
     `folder_id = P.folder_id`, joined to live folders in P's space
     (invariant 6), joined to `share_rows` on `resource_kind = 'folder'`.

   One shared SQL helper ranks both terms with one CASE: `editor` 3,
   `commenter` 2, `viewer` 1, anything else 0, and returns the word with the
   highest rank. `CanCtx` and the list's `shareRole` column get that word.
   For a level (`decide()`, `levelSql`, `listFilterSql`) commenter counts as
   viewer, as today. Nobody reuses `levelSql`'s two-value share CASE
   (`authz.ts:416`), under which a stored `commenter` would rank 0.
2. **Two query shapes, one answer.** Per-page level (`accessQuery`,
   `levelSql`) walks up with a scalar subquery in the select list, so it runs
   only on returned rows. The list filter (`listFilterSql`, scopes `shared`
   and `all`) never uses that correlated form. It adds an uncorrelated branch
   evaluated once, in the style of `sharedIds` (`authz.ts:831-837`):
   `space_id <> :me and deleted_at is null and folder_id in (select
   fp.folder_id from share_rows sr join folder_paths fp on fp.ancestor_id =
   sr.resource_id where sr.grantee_kind = 'email' and sr.grantee_id = :email
   and sr.resource_kind = 'folder')`, plus the same space and live checks.
   `test/query-plans.test.ts` pins list shared, list all, search and the
   `accessQuery` subquery, and fails on `SCAN share_rows`, `SCAN
   folder_paths` or a `share_rows` search keyed on `resource_kind` alone.
   The agreement test (list, search and `authorize()` give the same level
   per page, `test/list.spaces.test.ts:334-411`) gains folder trees.
3. **A page never has less access than its folder.** Rows only add. No row
   lowers access, and slice 1 has no limited folders. Removing a page's own
   row leaves the folder's grant in force.
4. **Caps apply after the max**, as today (`policy.ts:311-314`). A guest or
   restricted member is a Viewer whatever the rows say. Restricted members
   stay at Viewer through a folder (and, in slice 3, through a group).
5. **Commenting.** `comments.write`, and a capped guest's `data.write`, read
   the merged word (#3269): an inherited Commenter lets a member comment, an
   inherited Viewer does not. Every `comments.write` check uses a ctx with
   both the merged `shareRole` (null when there is no row) and
   `inheritedCommentAccess`, read from the `Access` that `authorize()` or
   `accessLevel()` returns, through one helper in `auth/`. Today GET agents
   (`routes/comments.ts:846`) checks with bare `canCtx()`, which fails open
   for every viewer-level caller. Slice 1 moves it to the full ctx and makes
   `can()` fail closed: for an uncapped viewer level, `comments.write` is
   refused when `shareRole` or `inheritedCommentAccess` is `undefined`.
   Space Viewers, team readers and public readers keep commenting through
   `inheritedCommentAccess`.
6. **Anonymous callers and embeds get no rows**, direct or inherited.
7. **Trash**: a trashed page grants nothing through rows, as today. A
   trashed folder grants nothing to anything.
8. **Folder level.** The same rules give a level on a folder: owner of My
   Artifacts; the space role in a shared space; else the highest row on the
   folder or any live folder above it in the same space. Nobody reaches a
   folder any other way.
9. **Folder references follow folder level.** Any response that carries a
   page or folder (REST, MCP, list, search, inbox, notices, content, shell,
   OG) includes a folder's id, name or parent, or a breadcrumb entry, only
   when the caller has a level on that folder (rule 8). Like `withSpace`
   (`artifacts.ts:1418-1438`), it shows nothing to anyone else: a direct
   page-share holder, a team or public reader, someone shared into a
   different folder, an anonymous caller or an embed. Someone who reaches a
   folder only through a row sees that folder and what is inside it, never
   the names of folders above it or of its space. Breadcrumbs start at the
   highest folder they can open. A caller who cannot open a page's own
   folder sees the page with no folder at all.
10. **General access stays per page in slice 1.** A folder has no public or
    team setting. Each page keeps its own `visibility`, and content, site, OG
    and sites code keep reading `artifacts.visibility` directly. Folder
    general access is slice 2's question, together with "team" becoming
    "anyone in the team with the link".

### Every reader of "is this shared" reads the merged grant

These read `shares` directly today and switch to the merged grant (page row
or folder row above, live folders, known kinds) in slice 1: `accessQuery`,
`levelSql`, `listFilterSql`; the audience chips `only_me` and `shared`
(`artifacts.ts:1642-1653`); `putThumbnail`'s first-thumbnail share check
(`artifacts.ts:2217-2245`); notices `GUEST_SHARE` and `myGuestShares`;
mention candidates; the outside default probe; the hosted mocks
`sharedLevel` and `artifactCan` (`packages/shared/src/mocks/hosted.ts`); and
the guest rules above. Direct-only on purpose: the `shares` write paths, and
`sharedByName` (it names the person who shared the page; for a guest let in
by a folder row it names that row's `created_by`).

### Lists and labels

- **Shared with me** lists the highest folders and pages the caller reaches
  only through rows, as folder and page entries (mock: rail and "Shared with
  me › Speakers"). Their contents show when the folder is opened, not at the
  top level. The flat API list (`scope=shared` or `all` on `GET /artifacts`,
  `list_artifacts`) returns every reachable page, so agents find them.
- **Labels count inherited rows.** A page with a row on itself or any folder
  above it is `shared`, never `only_me`. `shareCount` counts distinct
  grantees across the page's row and every row above it. The share panel and
  Who can see list inherited grantees as "From <folder>", read-only; Remove
  acts on direct rows only.
- `scope=mine` keeps meaning every page in the caller's My Artifacts, in any
  folder.

## Who can do what with folders

| Action | My Artifacts | Shared space |
|---|---|---|
| Open, list inside | owner; anyone with a row on it or above | space role, or a row on it or above |
| Make a folder, rename | owner | Editor or Manager space role |
| Add a page (publish, copy into) | owner | Editor or Manager space role |
| Move a page or folder within the space | owner | Manager |
| Move a page across spaces | as today's page move; it leaves its folder (invariant 6) | same |
| Move a folder across spaces (below) | owner, with the publish right on the target, as today's page move | Manager of the source, publish right on the target |
| Trash, restore | owner | Manager |
| Share, unshare a folder | owner | Manager |

- "Editor or Manager space role" is today's publish check:
  `orgCan("space.publish")` with the role from `roleRankSql`, so
  `allMembersRole` counts and any cap refuses.
- **A row on a folder** grants what the same row on each page would: Viewer
  reads, Commenter comments, Editor edits pages. In slice 1 it never grants
  make, add, move, trash or share, in either kind of space. A row-only caller
  who can open the folder is refused with 403 `folder_add_owner_only` in My
  Artifacts and today's `space_forbidden` in a shared space; one who cannot
  open it gets 404.
- **Caps**: a guest or restricted caller cannot make, rename, add, move or
  trash, whatever their space role or rows. Share and unshare keep today's
  page rule: allowed under the plan cap, not under a suspension.
- **No plan gate, no feature gate in My Artifacts** (spec: "Folders come to
  every install, hosted and self-hosted, with no plan gate"). Folder routes,
  folder MCP tools and filing a page in your own space never call
  `requireSpaces` or `requireTeamPlan` when the target is the caller's
  personal space. Filing within one space (a page's `folder_id`, a folder's
  `parent_id`) is its own policy action, `folder.file`, not in
  `PLAN_TEAM_ACTIONS`. Under a plan lock, `folder.file`, make, rename, trash
  and restore in My Artifacts are treated like the owner's own page edits.
  `move` and `transfer` keep their gates and cover cross-space moves only.
  Folders in a shared space keep the spaces feature gate, as the space does.
- Moving, trashing and sharing in a shared space need its Manager, as page
  move, trash and share do today (`can()` FULL actions). This covers the
  spec's "Moving out of a team folder needs its Manager, as in Drive".

### Placing pages: agent and list surfaces

- `publish_artifact` (and `POST /artifacts`, copy) takes an optional
  `folderId` on create only. On an existing id it is 400 `use_move`, as
  `spaceId` is (`artifacts.ts:307-322`). The folder fixes the space; a
  `spaceId` naming another space is 400 `folder_space_mismatch`.
  `publishTarget(..., 'create')` runs on that space, the caller's own
  personal space included. The insert's SQL re-checks that the folder is
  live, in that space and not sealed, and that the caller still holds the
  add right (as `roleRankQuery` does). With no `folderId`, the page goes to
  the top of the target space, and with no space either, to the top of My
  Artifacts (spec: "An agent's new page goes in My Artifacts unless it names
  a folder").
- `list_artifacts` and `search_artifacts` take `folderId`. Access is the
  folder level (rule 8), not `checkListSpace`, so a row-only person can list
  inside. A folder the caller cannot open is a 404, with no existence oracle.
  `list_artifacts` returns the folder's direct children, folders then pages;
  `search_artifacts` filters to the whole subtree through `folder_paths`.
  Both keep the per-page `levelSql` and `listFilterSql`.
- Page links never change when a page moves. A folder has its own link, by
  its id.

### Dry runs

Every move, share and unshare takes `dryRun`. It answers how many people gain
or lose access to how many pages: counts only, never names or addresses. A
dry run is the real request with the write left out: it makes every check the
real call makes, in the same order (`authorize()` on the source and the
target, same space, live, `sealed_folder`, depth, cycle, name, the 200 cap)
and returns the same error or 404 the real call would. It counts only after
every check passes. The counts are advisory; the real call checks everything
again. A caller who may not act gets the same 404 with or without `dryRun`.
The Move dialog that shows these counts is not drawn yet; the API answer is.

### Moving a folder across spaces

One D1 batch of set-based statements over the subtree from `folder_paths`,
never one statement per page: update every folder's `space_id` (the moved
folder's `parent_id` becomes the target folder or null); update every page's
`space_id`, and its `visibility` from public to team when the target has
public links off, as `moveArtifact` does (`spaces.ts:1924`), live and trashed,
compare-and-set on the source space; rewrite the subtree's `folder_paths`;
one audit row. The folder's own share rows travel with it. Refused for a
sealed folder (`sealed_folder`) and into another person's My Artifacts.
Revocation is per person (below).

## Trash and restore

- **Trashing folder F is one D1 batch** (one transaction), whatever its size,
  with a fixed number of set-based statements keyed on `folder_paths`: stamp
  F and every **live** folder below it, stamp every **live** page below it,
  all with one `deleted_at` T and `deleted_via = F`; delete those pages'
  search rows and follows; one `folder.trash` audit row gated on `changes()`,
  with the page count. No statement takes a list of ids, and nothing loops
  per page, so the tree changes all at once or not at all and invariant 5
  holds at every commit. A test pins the statement count: the same for 1 page
  and for 5,000, and under the Workers Free budget of 50 queries per
  invocation.
- Anything already in the trash, page or folder, keeps its own `deleted_at`
  and `deleted_via` and is not brought back with F. Trashing a single page or
  folder sets its `deleted_via` to null; every restore clears `deleted_via`
  on the rows it brings back.
- **Restoring F** is the mirror batch: it brings back exactly the rows with
  `deleted_via = F` and `deleted_at = T`, together, only if F's parent is
  live (else `parent_in_trash`) and F's name is free there (else
  `folder_name_taken`). Restoring a single page or folder whose folder is in
  the trash is refused with `parent_in_trash`. Restore finds rows through the
  `deleted_via` partial indexes, pinned in `test/query-plans.test.ts`.
- **After the commit**, the work that can be lost and must be safe to repeat
  never decides tree state: closing sockets (Revocation), invalidating the
  ask-slot cache, and on restore enqueueing search reindex in bounded chunks
  with ids bound through `json_each`, never `in (?, ?, ...)`.
- **Purge** removes pages (and any `artifact` share rows), then folders with
  their `folder` share rows and `folder_paths`, and runs
  `removeGuestIfUnshared` for the addresses that lost rows.

## Revocation

Every change that can shrink access closes live sockets in the same request.
Slice 1 adds SHRINK markers to `apps/server/test/node/revocation-lint.test.ts`
for each new way to shrink access, in SQL and drizzle form: `delete from
share_rows`, any write of `artifacts.folder_id`, any write of
`folders.parent_id` or `folders.deleted_at`, and `delete from folder_paths`.
Lowering a row's role is caught by the existing role marker. A function that
only widens access (a move into a folder, a restore, a publish into a folder,
an email re-key) goes in WIDENS with its reason. A self-test shows that a bare
`delete from share_rows` and a bare `update artifacts set folder_id = ?` with
no guard are reported.

The revoke set is a superset, never an exact before-and-after diff, and never
read before the write. Revoking too many is safe: a reconnect checks access
again.

- **Unshare or lower a folder row**: `revokeUsersLive` for that row's
  grantee, whether or not another grant still covers them.
- **Move a page or folder within a space**: `revokeUsersLive` for every user
  grantee of every row on a folder that is above the item before the move
  and not after it.
- **Move across spaces, transfer**: today's page move closes the page's
  sockets; a folder's pages close per page as for trash, plus
  `revokeUsersLive` for the grantees of rows that no longer cover them.
- **Trash a folder**: per page, because anonymous public readers and space
  members hold sockets that per-person revocation cannot reach. After the
  trash commits, new requests and reconnects are already refused. The request
  calls `closeRuntimeSockets` in chunks of `MAX_CLOSE` (50) up to a
  `folderCloseCap(env)` budget sized like `REVOKE_FANOUT_CAP` from the
  subrequest limit. Past it, it logs alert-level `revoke_fanout_truncated`
  with the folder, total and closed counts, and the remaining sockets end at
  the 10-minute socket TTL, the same bound `revokeUsersLive` accepts today.
  `closeRuntimeSockets` gains the same truncation log (it stops silently at
  50 today, `runtime/revoke.ts:11,27`).
- Past `REVOKE_FANOUT_CAP`, `revokeUsersLive` logs `revoke_fanout_truncated`
  as today; a test pins the log.

## The sealed folder (for memory, #1218)

The Manager's go-ahead, 2026-12-04, as step 1 of the memory plan Leo approved
(https://artifacts.leourbina.com/a/DtGCbTJg4i57bgNZ): server only, no UI, no
memory tools. Nothing user-visible makes a sealed folder in slice 1.

Where project memory lives is Leo's pick (typed, 2026-12-04 01:46Z, ask
5aSYkRBj6wGuCEax on that page): "Under my top Memory folder, one subfolder
per project". So a sealed folder never sits inside a folder that can be
shared, and no folder stops inheritance from its parent.

- `kind = 'sealed'` is set only by a server function,
  `createSealedFolder(ownerId, parentId | null, name)`, never by an API or
  MCP input. `parentId` is null (the top of the owner's personal space) or a
  sealed folder of the same owner; anything else is refused. Every folder
  inside a sealed folder is sealed, so "page P is sealed" is "P's folder has
  `kind = 'sealed'`", one column read in the write's statement. If a sealed
  folder of that name already exists there, it returns that folder. If a
  normal folder holds the name, it refuses with `folder_name_taken` and
  never adopts or converts that folder.
- New pages enter only through `createSealedPage(folderId, ...)`, which makes
  a new private page with no share rows. It never adopts an existing page.
- A sealed folder and every page in it:
  - is never shared: a share row on the folder and a page share on a page
    inside are refused;
  - is never team or public: pages stay private, and any visibility change is
    refused;
  - is never moved out, copied out, moved to another space, or transferred to
    another owner (single-page transfer);
  - takes nothing in through the folder or page API: publish, copy or upload
    with a sealed `folderId`, moving a page or folder into it, making a folder
    in it, and restoring something from elsewhere into it are refused;
  - cannot be renamed, moved or trashed through the folder API.
- **What the owner keeps**: reading, editing and publishing new versions of a
  sealed page, restoring an older version, trashing a single sealed page, and
  undeleting it back into its sealed folder (only while that folder is live).
  None of these moves anything out or grants anyone access.
- Refusal code `sealed_folder`. Memory maps it to its own wording.
- **Enforced in two places.** (a) In `auth/` (access resolution and `can()`)
  for every per-page action: REST, MCP, the share panel, copy, single-page
  transfer and bulk actions. (b) In the SQL of every write that rewrites
  `space_id` or `owner_id` without `can()`: the departed-member transfer
  (`transferPersonal`, `DEPARTED_PAGE`, `DEPARTED_COUNTS`,
  `transferSummary`, `TRANSFERABLE_SQL`) leaves sealed folders and their
  pages out, in the same statements, so a transfer still finishes (remaining
  reaches 0) and memory never passes to a successor or a shared space.
  Member erase then deletes the member's sealed folders and their pages (the
  same purge as emptying the trash) before its nothing-left check. Any later
  bulk rewrite adds the same clause; the space-id update list test from
  invariant 6 enforces it.
- Listing a sealed folder in the owner's Library, list and search is memory's
  call in its own step; slice 1 lists it like any of the owner's folders
  (nothing creates one yet).

## Calls made, and what is still open

- **A folder Editor edits what is inside, but cannot add pages to another
  person's My Artifacts folder** (Manager's call, 2026-12-04, logged on
  https://github.com/open-artifacts-ai/open-artifacts/issues/1499#issuecomment-7398120083).
  A page in My Artifacts belongs to the space's owner (`space_id = owner_id`),
  so who owns a page added by someone else is not defined yet. The refusal
  (`folder_add_owner_only`) says who can add pages there. The right comes from
  the role in `can()`, not from a stored flag, so allowing it later needs no
  migration. In a shared space, slice 1 also refuses adding through a row
  alone: Leo's "Yes, like shared drives" (the page belongs to the folder's
  space, counts against that team, and runs with no live data until an owner
  allows it) is built with team folders and #1500.
- **Sealed folders nest only inside sealed folders** (Leo's pick, above).
- **Open, for the Manager: may a row-only grantee see the name of the space
  their folder sits in?** Rule 9 hides it, matching `withSpace` today. The
  mockup's libMember screen names it ("In Organizers · you can comment
  through Speakers 2027", "The rest of Organizers stays with its members").
  That screen is slice 3 (groups); until it is decided the UI shows no space
  name to a row-only grantee. If yes, only the space name is added (never
  ids, siblings or folders between).

## What later slices add (reserved here, not built in slice 1)

- **Slice 2, team folders.** Spaces show as team folders with the same
  members and roles. Commenter cannot be added by widening the role CHECK on
  `space_members`, `group_mappings`, `org_group_mappings` and
  `spaces.all_members_role` (all `viewer, editor, manager`; widening is a
  table rebuild, and `spaces` has foreign keys into it). Slice 2 adds a
  nullable `can_comment` column by `ALTER TABLE ADD` to `space_members` and
  `group_mappings`, read only with role `viewer` (the `shares` 0040 pattern),
  and does not add `commenter` to `SpaceRoleSchema`. The non-member setting
  decides who may get an `email` row. Team pages and folder general access
  are settled then.
- **Slice 3, groups.** `grantee_kind = 'group'`. Membership is read live
  (through `directory_members` for synced groups, or the hand-made group's
  members), never copied into per-person rows. The list branch widens only
  its grantee predicate to the caller's groups. A group with a share row
  counts as a sync target in `TARGETS`, `PRUNE_UNTARGETED` and
  `DROP_UNTARGETED`, or the sync prunes its members.
- **Slice 4, limited folders.** A folder flag (`ALTER TABLE ADD`) that stops
  the space's member roles flowing into it while Managers keep access. Rows
  still only add.
- **#1500, other teams.** `grantee_kind = 'remote'`, stored so the sharer's
  instance re-checks the person's home and the outside-sharing control on
  every request. A row is kept while the control is off and grants nothing
  then.

## Tests slice 1 adds (one or more per rule)

- Migration: every caller's level on every page is equal before and after.
- Inherited role: a row on a folder 1, 2 and 20 levels up grants; a row on a
  sibling or a child does not; a row on a trashed folder grants nothing; a
  stale `folder_id` into another space grants nothing.
- Merge: page Viewer plus folder Commenter gives Commenter, and the reverse;
  page Editor plus folder Viewer gives Editor; a legacy Viewer share plus a
  folder Viewer row still comments; a folder Commenter alone is viewer level
  in list, search and `authorize()`.
- Commenting: space Viewer, team reader and public reader comment; an
  explicit or inherited Viewer on a private page cannot, and GET agents
  returns nothing to them.
- Caps: a guest or restricted member with a folder Editor row is a Viewer.
- Anonymous and embed callers get nothing from rows.
- Twins agree: list, search and `authorize()` give the same level for every
  caller on every page in a folder tree; query plans pinned.
- Unknown kinds: `group`, `remote` and `artifact` rows grant nothing, list
  nothing and admit no sign-in in slice 1.
- Guests: a person whose only grant is a folder row can get a code and sign
  in; keeps their account when a page share goes while a folder row
  remains; lapses when the last row of either kind goes (page unshare,
  folder unshare, folder trash and purge); comes back with a new folder row;
  outside sharing off refuses a folder share to a new outside address; a
  suspended member's folder share is refused; after an email move, an erase
  and a sync deletion no share row names the old address.
- References: a public page, a team page and a direct-share page inside a
  private nested folder show no folder fields or breadcrumb to their readers,
  nor to an anonymous caller, in get, list, search and OG; a person shared
  into a child folder sees only that folder and below.
- Lists: `scope=shared` and `all` include pages reached only through folder
  rows; Shared with me shows the top folder once and not its pages; a page
  in a shared folder is `shared`, never `only_me`; `shareCount` counts a
  person with rows on page and folder once.
- Placing: `folderId` on an existing id is `use_move` on REST and MCP; a
  create with only `folderId` lands in that folder's space; mismatched
  `spaceId`; a trashed target; publish into a folder by owner, space Editor,
  space Viewer with a folder Editor row (refused), guest with a folder
  Editor row (refused), folder-row Editor in My Artifacts
  (`folder_add_owner_only`) and no access (404); list by folder for a
  row-only person and for no access (404).
- Names: two concurrent top-level makes with one name in one space give one
  folder and one `folder_name_taken`; the same nested; restore and move into
  a clash refused; the same name in two spaces, or trashed and live, allowed.
- Moves: depth 20, cycles (A into B against B into A), cross-space page and
  folder moves, `transferArtifact` and `transferPersonal` of a page in a
  shared folder (its grantees lose access and their sockets close;
  `folder_id` and `deleted_via` null; the trashed page restores alone), the
  closure helper after every write, and every update of `space_id` or
  `owner_id` covered.
- Dry runs: each move, share and unshare with and without `dryRun` gives the
  same status for every role in the table; a dry run into a folder the
  caller cannot open is a 404 with no counts.
- Trash: together, in one batch with a fixed statement count; a subfolder or
  page trashed earlier stays in the trash when the parent is restored; a page
  restored with its folder and then trashed alone stays in the trash through
  the folder's next trash and restore; restore with a trashed parent or a
  taken name refused; the socket-close cap logs its alert and a reconnect to
  an unclosed page is refused.
- Spaces: a space holding only an empty or trashed folder refuses delete with
  `space_not_empty`.
- Gates: without the `spaces` feature, and for the org owner under a plan
  lock, a person can make, rename, file into, trash and restore folders in My
  Artifacts; in a shared space with the feature off, folder routes are 404.
- Sealed: each refusal above on REST and MCP, including make and move into
  it, publish and copy with a sealed `folderId`, single-page transfer, bulk
  actions; a departed-member transfer to a user and to a shared space moves
  every other page, no sealed page, and reaches `remaining: 0`; erase then
  leaves no sealed rows.
- Rights table: each action for owner, Manager, Editor, an Editor through
  `allMembersRole`, Commenter, Viewer, a folder-row Editor, a restricted
  member with an Editor space role, a plan-capped Editor and a person with no
  access (404).
- Revocation lint: each new SHRINK marker, and the self-test.
