# Share rows and folders: the access contract (#1499, #1500)

Status: proposed, before any folders code. Code read at origin/main 9ec055412
and 0f3f496e5. Revised after the security read of 9295d99d
(https://github.com/open-artifacts-ai/open-artifacts/pull/3815#issuecomment-7398399365):
moves need the destination's sharing authority and a bound confirmation,
revocation is captured in the write, and grants combine per capability.
Revised again after the re-read of 3ef7aa4c
(https://github.com/open-artifacts-ai/open-artifacts/pull/3815#issuecomment-7398545200):
the confirm token binds the grantee and the affected pages, the old audience
is captured before any mutation, the drain cannot lose its wake-up, and
removing access never waits on a size bound.
Revised a third time after the read of 1a204113
(https://github.com/open-artifacts-ai/open-artifacts/pull/3815#issuecomment-7398645340):
role changes are classified by capability, implicit members are bound by an
access revision, and the drainer keeps a durable pending signal.
Revised a fourth time after the read of 220c18f0
(https://github.com/open-artifacts-ai/open-artifacts/pull/3815#issuecomment-7398705831):
the token binds the capabilities the preview reports, not a list of
inputs; role changes are classed by gain and loss; "narrowing" has one
definition.
Revised a fifth time after the read of f548629a
(https://github.com/open-artifacts-ai/open-artifacts/pull/3815#issuecomment-7398787876):
one rule, the effect, defines the preview and the commit check, over
folders and pages and every person counted once. The stored effect
replaces the access revision.
Revised a sixth time after the read of 6573d027
(https://github.com/open-artifacts-ai/open-artifacts/pull/3815#issuecomment-7398856734):
the resources are exactly what the mutation rewrites, trashed ones
included; a folder carries the grant it passes to its contents; pending
email grantees and account effects are principals; and a coverage table
maps every `can()` action and every written column to the effect.
Revised a seventh time after the read of 6a26114b
(https://github.com/open-artifacts-ai/open-artifacts/pull/3815#issuecomment-7399132109):
the effect comes from the request authorization path per action, every
signed-in reader is a principal, agent-request delivery is compared as an
outcome, and the mutation inventory is complete, with transfers marked out
of it.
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
- **Share authority** on a place: owning it (My Artifacts) or being Manager
  of its shared space. Only share authority may add people to what a place
  grants.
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
  `remote` and `artifact` rows in slice 1. No API or MCP input can write a
  reserved kind in slice 1. The slice that builds a kind ships its writer
  and resolver together, and its migration first deletes any row of that
  kind written before it (none can be, through the API), so a dormant row
  can never turn into a grant without validation.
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
- **`revoke_outbox`** (new): who and what to close after a shrinking write
  (Revocation).
- **`confirm_effects`** and **`confirm_effect_members`** (new): the effect
  a preview computed, stored under its token id until commit or expiry
  (Previews and confirmation).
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
   (`folder_cycle`). A folder move is one D1 batch, in the order given in
   "The order of a move batch" (verify, capture, mutate). Its first **tree
   mutation** is a compare-and-set update of the folder's `parent_id` that
   matches only if,
   read from current rows in that statement: the target is not inside the
   folder (by `folder_paths`), the subtree stays within depth 20, the target
   is live and in the allowed space, the name is free there, and the
   folder's `parent_id` and `space_id` still hold the values the request
   read. Every later mutation in the batch (the `folder_paths` delete and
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

`decide()` keeps its shape and order. Its share input changes from one word
to the set of grant paths that reach the page, combined per capability.

1. **Grant paths.** For caller C on page P, the paths are:
   - C's `shares` row on P, read as its API role with `shareRoleSql()`
     (`db/share-role.ts`), which counts a preserved pre-#3269 Viewer as
     Commenter (`LEGACY_COMMENT`);
   - each of C's `email` share rows on a folder above P: `folder_paths`
     where `folder_id = P.folder_id`, joined to live folders in P's space
     (invariant 6), joined to `share_rows` on `resource_kind = 'folder'`.

   Each path keeps its granting resource (the page, or which folder) and its
   grantee kind, for explanations and previews. Inherited grants are never
   copied into `shares` or into any row a person could remove as direct.
2. **Combine per capability, then cap.** One shared helper in `auth/` turns
   the paths into the inputs `decide()` and `can()` read, so adding a path
   never removes a capability another path grants:
   - `shareRole`: the highest word by rank (`editor` 3, `commenter` 2,
     `viewer` 1, anything else 0). It feeds the level as today; commenter
     counts as viewer for the level.
   - `commenterPath`: true when any path's word is `commenter`.

   `can()` reads them like this. An uncapped caller may comment when its
   level is above viewer, or `shareRole` is not `viewer`, or
   `inheritedCommentAccess` holds, as today. A capped guest may comment, and
   write live data where `dataWriters` allows viewers, when `commenterPath`
   is true. So a guest with a direct Commenter row and an inherited Editor
   row keeps commenting. Today's rule reads only the exact word `commenter`
   (`policy.ts:428-445`), and the highest word alone would silence them. A
   guest whose only paths are Editor keeps today's behavior: capped to
   Viewer, no comments. A restricted member stays a Viewer with no comment
   or write rights through any path. Tests cover both orders of every pair.
   Nobody reuses `levelSql`'s two-value share CASE (`authz.ts:416`), under
   which a stored `commenter` would rank 0.
3. **Two query shapes, one answer.** Per-page level (`accessQuery`,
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
4. **A page never has less access than its folder.** Rows only add. No row
   lowers access, and slice 1 has no limited folders. Removing a page's own
   row leaves the folder's grant in force.
5. **Caps apply after combining**, as today (`policy.ts:311-314`). A guest
   or restricted member is a Viewer whatever the rows say. Restricted
   members stay at Viewer through a folder (and, in slice 3, through a
   group).
6. **Commenting ctx.** Every `comments.write` check uses a ctx with the
   combined inputs from rule 2 (null when there is no path) and
   `inheritedCommentAccess`, read from the `Access` that `authorize()` or
   `accessLevel()` returns, through one helper in `auth/`. Today GET agents
   (`routes/comments.ts:846`) checks with bare `canCtx()`, which fails open
   for every viewer-level caller. Slice 1 moves it to the full ctx and makes
   `can()` fail closed: for an uncapped viewer level, `comments.write` is
   refused when `shareRole` or `inheritedCommentAccess` is `undefined`.
   Space Viewers, team readers and public readers keep commenting through
   `inheritedCommentAccess`.
7. **Anonymous callers and embeds get no rows**, direct or inherited.
8. **Trash**: a trashed page grants nothing through rows, as today. A
   trashed folder grants nothing to anything.
9. **Folder level** is the explicit maximum of: owning My Artifacts (owner);
   the caller's space role in a shared space; and the highest row on the
   folder or any live folder above it in the same space, under the same
   caps. So a space Viewer with a folder Editor row is an Editor on that
   folder and on every page in it: the same answer on the folder and its
   pages. Filing, making, moving, trashing and sharing still need the
   separate space authority in "Who can do what". Nobody reaches a folder
   any other way.
10. **References follow folder level.** This is the Manager's answer of
    2026-12-04, keeping Leo's "Yes, that folder only": the space name stays
    private. Any response that carries a page or folder (REST, MCP, list,
    search, inbox, notices, previews, agent responses, content, shell, OG,
    and the share panel's "From <folder>") includes a folder's id, name or
    parent, a breadcrumb entry, or the space's id or name, only when the
    caller has a level on that folder or space (rule 9). As with `withSpace`
    (`artifacts.ts:1418-1438`), nothing reaches anyone else: a direct
    page-share holder, a team or public reader, someone shared into a
    different folder, an anonymous caller or an embed.
    - A person who reaches a folder only through a row sees its breadcrumb
      start at the highest folder they can open, under "Shared with me".
      They never see an unreadable parent's id or name, nor the space's.
    - Where an inherited grant comes from a folder the viewer cannot open,
      the panel labels it "Inherited access" with no source, the same label
      whatever the hidden folder is, so it confirms nothing about it.
    - `withSpace` also emits personal-space metadata when it is supplied,
      so the row-only case is tested in both a personal and a shared space.
11. **Errors never leak.** A refusal that names a reason (mismatch, sealed,
    trash, name taken, too deep, too large) is returned only after the
    caller is shown to have access to the resource it names. Otherwise the
    answer is the same 404 as for a missing id.
12. **General access stays per page in slice 1.** A folder has no public or
    team setting. Each page keeps its own `visibility`, and content, site,
    OG and sites code keep reading `artifacts.visibility` directly. Folder
    general access is slice 2's question, together with "team" becoming
    "anyone in the team with the link".
13. **One principal.** Every folder read and write takes the caller from
    `callerOf`, with current caps, never a cached role. MCP tools use
    `callerOf(ctx.user)`; PAT and OAuth load the member. Tests show the same
    member-visible result over cookie, PAT and MCP, after lost membership,
    for a lapsed guest, for an anonymous public read and for an embed.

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
  me › Speakers"), deduplicated by person across overlapping paths. Their contents show when the folder is opened, not at the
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
| Move a folder, or a page into or out of a folder, to another space | share authority at the source and at the destination; the destination is a shared space | same |
| Move a page from the top of one space to the top of a shared space | as today (Manager of the source, publish right at the destination) | same |
| Trash, restore | owner | Manager |
| Share, unshare a folder | owner | Manager |

- "Editor or Manager space role" is today's publish check:
  `orgCan("space.publish")` with the role from `roleRankSql`, so
  `allMembersRole` counts and any cap refuses.
- **A move never uses someone else's sharing authority.** A move adds the
  destination's audience to the item, and the item's own rows (and a page's
  own `shares`) to the destination. So a move needs share authority at both
  ends: the source's owner or Manager, and the destination's owner or
  Manager. Today's page move asks only for the publish right at the
  destination (`authz.ts:814-819`). In slice 1 that is no longer enough for
  a folder, or for a page leaving or entering a folder. Such a move is
  refused with `move_needs_share_right` (after rule 11's access check). A
  page moved from the top of one space to the top of another keeps today's
  rule (Manager of the source, publish right at the destination): it
  carries no folder rows and joins no folder's audience.
- **Moves into a personal space stay refused**, as on main
  (`authz.ts:814-820`: a move's destination must be a shared space). That
  holds for folders too, including into the mover's own My Artifacts, so a
  subtree holding other people's pages can never land in someone's personal
  space and break invariant 2. A test moves a mixed-owner subtree.
- **Every widening write is confirmed**: a move, a folder share, and a
  role change that adds a capability in any cap state (Previews and
  confirmation, below). An unshare or a narrowing role change never waits
  on a preview or a size bound.
- **A row on a folder** grants what the same row on each page would: Viewer
  reads, Commenter comments, Editor edits pages. In slice 1 it never grants
  make, add, move, trash or share, in either kind of space. A row-only
  caller who can open the folder is refused with 403 `folder_add_owner_only`
  in My Artifacts, and with today's `space_forbidden` in a shared space. One
  who cannot open it gets 404. This covers publish, copy and move into
  someone else's My Artifacts.
- **Caps**: a guest or restricted caller cannot make, rename, add, move or
  trash, whatever their space role or rows. Share and unshare keep today's
  page rule: allowed under the plan cap, not under a suspension.
- **No plan gate and no feature gate in My Artifacts.** The spec says
  "Folders come to every install, hosted and self-hosted, with no plan
  gate".
  - Folder routes, folder MCP tools and filing a page in your own space
    never call `requireSpaces` or `requireTeamPlan` when the target is the
    caller's personal space.
  - Filing within one space (a page's `folder_id`, a folder's `parent_id`)
    is its own policy action, `folder.file`, not in `PLAN_TEAM_ACTIONS`.
  - Under a plan lock, `folder.file`, make, rename, trash and restore in My
    Artifacts are treated like the owner's own page edits.
  - `move` and `transfer` keep their gates and cover cross-space moves
    only.
  - Folders in a shared space keep the spaces feature gate, as the space
    does.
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
  folder level (rule 9), not `checkListSpace`, so a row-only person can list
  inside. A folder the caller cannot open is a 404, with no existence oracle.
  `list_artifacts` returns the folder's direct children, folders then pages;
  `search_artifacts` filters to the whole subtree through `folder_paths`.
  Both keep the per-page `levelSql` and `listFilterSql`.
- Page links never change when a page moves. A folder has its own link, by
  its id.

### Previews and confirmation

Every widening write takes two steps: a preview and a commit. A narrowing
write never needs a token or a size check (below).

- **Widening**: a move, a new folder share, and any role change that adds a
  capability in **some** cap state of the grantee (uncapped, guest,
  restricted), whatever their state today, because a guest can become a
  member later. Widening writes are confirmed and bounded.
- **Narrowing**: an unshare, and a role change that adds no capability in
  any cap state. Narrowing writes run at any size, with no token.
- **Every actual role replacement enqueues the grantee** in the revoke
  outbox, widening or not, because a replacement can take a capability
  away in one cap state while it adds one in another. An unchanged role
  writes nothing.

  With the combining rule (How access resolves, rule 2), for a grantee whose
  only path is this row:

  | Change | Uncapped | Guest | Restricted | Confirm and bound | Enqueue |
  |---|---|---|---|---|---|
  | Viewer to Commenter | gains comment | gains comment, live-data writes | same | yes | yes |
  | Viewer to Editor | gains edit, comment | same | same | yes | yes |
  | Commenter to Editor | gains edit | **loses** comment, live-data writes | same | yes | yes |
  | Editor to Commenter | loses edit | **gains** comment, live-data writes | same | yes | yes |
  | Editor to Viewer | loses edit, comment | same | same | no | yes |
  | Commenter to Viewer | loses comment | loses comment, live-data writes | same | no | yes |
  | Remove | loses all | loses all | loses all | no | yes |

  A widening write's preview reports every gain and every loss ("4 guests
  can comment", "2 people can no longer comment").
- **Against the current row.** Every role change and unshare is written as
  a compare-and-set on the row's current role: `update ... where id = ? and
  role = :previewedOrReadRole` (or `delete ... where id = ? and role =
  ...`). If a concurrent write changed or removed the row, nothing is
  written and the answer is 409 `preview_stale`, so a concurrent unshare
  can never turn a narrowing change into a fresh grant.

**The effect: one rule.** The effect of a widening write is the set of rows
`(person, resource kind, resource id, capabilities before, capabilities
after)` where before and after differ, over every affected resource, folders
and pages, for every person with any path to it before or after, explicit
or implicit. Each person appears once per resource. The preview, the token
and the commit check all derive from this set, and nothing else is bound.

- **Affected resources** are exactly the rows the mutation writes or
  re-parents, found by the same subtree query the mutation runs
  (`folder_paths` from the item), **live and trashed alike**. A move: the
  moved folder or page and every descendant folder and page. A folder share
  or role change: the folder and every descendant folder and page. The
  moved folder counts even when it holds no page.
- **Capabilities of a page** are, for **every** `PolicyAction`, the
  outcome a request by that person for that action on that page would get
  from `authorize()`, the request path itself, not one read level fed to
  each action. So each action gets its own caller normalization
  (`sharingCaller(who, action)` before the level is resolved, which lets a
  plan-capped Manager keep share, unshare and visibility), the plan cap,
  suspension and its unshare exception, and the `ctx` that path builds: the
  page's effective `dataWriters`, anonymous writes, `personal`, `sealed`,
  `firstThumbnail`, the merged share word and `commenterPath`. The action
  list is generated from the `PolicyAction` type, and a test fails when an
  action is added without entering the list. A trashed page is evaluated
  as Trash sees it: the level `decide()` gives with `allowDeleted`, each action from that level, and
  whether the page is **listed in the person's Trash** (`listTrash`: their
  own personal space, or a shared space where their full role rank is
  Manager). Restore authority is `undelete` in that vector. A trashed
  resource also carries a second vector, **as if restored**: the same
  evaluation with `deleted` false. Restore needs no token, so what a trashed
  page or folder will open to people on restore is part of what the
  operation grants, and the preview reports it ("3 trashed pages open to
  them if restored").
- **Capabilities of a folder** are its folder level (How access resolves),
  each folder action (see it and its name, list it, file into it, make
  inside, rename, move, trash, restore, share, unshare), whether it is
  listed in the person's Trash, and the **grant it passes to its
  contents**: the inputs the folder's location gives any page filed in it,
  for this person. Those are the space and its kind, the person's full
  space role rank (`space_members`, `all_members_role`, the Every-space
  rank), the space's public-links setting, the merged word over the rows on
  the folder and its ancestors, `commenterPath`, and `sealed`. These are
  all of `decide()`'s and `can()`'s inputs that come from where a page sits,
  so two folders with the same contents grant give any future page the same
  access. A change of that grant (Viewer to Commenter on the destination)
  is a changed tuple even with no page inside.
- **Account effects** are one more resource per person, kind `account`:
  whether the person or address may sign in through a grant (the `SHARED`
  query, first-login guest creation), their status, whether a lapse was a
  share lapse (`guest_lapsed`, which separates it from an administrative
  removal), and whether credentials issued before the write stay fenced
  (`status_changed_at`, read by the OAuth check). The vector holds what
  these mean for the person, not the literal timestamp.
- **Agent-request delivery** is one more resource per receiver, sender and
  page, kind `delivery`: the outcome `decide()` in `agent-requests.ts`
  gives (`deliver`, `hold` or `off`), from the receiver's switch, their
  live listen entries, the page's space, whether the receiver published an
  agent version of the page, the sender's access and team standing, and
  whether the page is open. It is evaluated for every receiver whose live
  entry names a sender and covers an affected page before or after (scope
  `all`, the page, or a space at either end). So a receiver publishing
  their first agent version between preview and commit, which turns a
  move's outcome from held to delivered, makes the commit stale.
- **People.** Every user with any path before or after: the owner of a
  personal space at either end (owner level, `transfer`, `data.seed` and
  the personal Trash come from `space_id = caller.id`, not from a row), a
  row of their own (`shares`, share rows, `space_members`) on the resource
  or an ancestor at either end, the grantee, every member who reaches it
  with no row of their own (`all_members_role`, the Every-space rank), and
  **every signed-in person who reaches it through visibility alone**: team
  members on a team page, and every signed-in user on a public page.
  Each person appears once, whatever their paths. A **pending email
  grantee**, a canonical address in a row with no user yet, is a principal
  keyed by that address. The anonymous public reader is one principal on
  pages whose public link changes. It covers people with no account. A
  signed-in reader of a public page is a person, never the anonymous
  principal.
- **The same answer as the request path.** `effectSql` computes the set
  as the SQL form of `authorize()` per action (`capsSql` with the
  per-action caller normalization), the folder level SQL that the folder
  routes use, and the SQL form of agent-request `decide()`. The preview and
  the commit run the same statement, so they cannot disagree on method. A
  parity test holds it to the request path (One authorization, with a SQL
  form for the commit, below).
- **Grouping is storage only.** `effectSql` groups people only by their
  **full input tuple**: org role, cap state, guest status, outside-member
  standing, plan cap, whether they own each personal space involved, their
  full role rank in each space involved, and the word of each row they hold
  on an affected resource or ancestor. Delivery rows are never grouped.
  `decide()` and `can()` read nothing else about a person, so people with
  one tuple have identical before and after authority on every affected
  resource. Each class is stored once, with its member ids in
  `confirm_effect_members`. People with different tuples are never
  grouped. Every count the preview shows is of distinct people.

**Coverage.** Every capability `can()` decides, and every column a widening
write writes, with where it enters the effect or why it cannot change. A
capability or column missing from these tables is a finding, and a test
holds the first table to the `PolicyAction` type.

| `can()` action or other capability | Where it enters the effect |
|---|---|
| `view`, `versions`, `version.file`, `thumbnail.read`, `content.mint`, `data.read`, `events`, `subscribe`, `comments.read` (READ) | Page vector, from the level. |
| Every non-READ action below | Also plan, suspension and `personal`, through `planRefuses()`. |
| `data.write` | Page vector: level, cap, `commenterPath`, effective `dataWriters`, anonymous. |
| `anonId` | Page vector of the anonymous principal: `dataWriters`, visibility. |
| `comments.write` | Page vector: level, cap, share word, `commenterPath`, `inheritedCommentAccess`. |
| `comments.moderate`, `storage`, `copy`, `thumbnail.write` | Page vector: level, cap, anonymous, `firstThumbnail`. |
| `version.text`, `publish`, `restore`, `upload` (EDIT) | Page vector: level, cap. |
| `share`, `unshare`, `visibility`, `delete`, `undelete`, `data.reset`, `move` (FULL) | Page vector: level, cap, `sealed`. `undelete` on a trashed page is restore authority. |
| `transfer`, `data.seed` | Page vector: level, cap, anonymous, owner of the personal space. |
| Level on a trashed page (`allowDeleted`) | Page vector of a trashed page. |
| Listed in Trash (`listTrash`) | Page and folder vectors of trashed resources. |
| Folder level and folder actions | Folder vector. |
| What a folder passes to future contents | Folder vector, contents grant. |
| Sign-in through a grant, guest status | Account resource. |
| What a trashed resource opens on restore | Its as-if-restored vector. |
| `share`, `unshare`, `visibility` for a plan-capped or suspended caller | Page vector, through `sharingCaller(who, action)` per action. |
| First-thumbnail write for a visibility-only member | Page vector of that member (people include visibility-only readers). |
| Agent requests delivered, held or off | Delivery resource, as the outcome of `decide()` in `agent-requests.ts`. |

| Column written | Write | Where it enters the effect |
|---|---|---|
| `folders.parent_id`, `folder_paths` rows | move | Ancestors change the merged word, `commenterPath` and `sealed` of every resource in the subtree, and each folder's contents grant. |
| `folders.space_id`, `artifacts.space_id` (live and trashed) | cross-space move | Space, `personal`, space role rank, public links, plan and Trash listing for every resource in the subtree. |
| `artifacts.visibility` (public to team) | cross-space move | Page vectors, including the anonymous principal. |
| `artifacts.folder_id` | page move into or out of a folder | Same as `parent_id`, for that page. |
| `share_rows` insert, `share_rows.role` | share, role change | `resource_kind` and `resource_id` select the resource, `grantee_kind` and `grantee_id` the principal. Merged word and `commenterPath` of every resource in the folder's subtree, contents grant, account (pending address, sign-in) and delivery. |
| `users.status`, `users.guest_lapsed`, `users.status_changed_at` (`REACTIVATE_GUEST`) | share to a lapsed guest | Account resource: status, share lapse, credential fence. |
| `artifacts.deleted_via` | page move out of a folder | Cleared with `folder_id` by invariant 6. Inert: a page move applies only to a live page, whose `deleted_via` is already null. A folder move keeps `deleted_via`, so each trashed page keeps its restore root. A test pins both. |
| `settings` outside-sharing row and its audit row | share preflight (preview and commit) | First-read initialization: it stores the default the read already returned, so no outcome changes. It is not part of the grant. |
| `folders.depth`, `folders.updated_at`, `artifacts.updated_at`, `share_rows.id`, `created_by`, `created_at` | all | Read by no access rule. |
| `revoke_outbox`, audit rows | all | Read by no access rule. |
| `confirm_effects`, `confirm_effect_members` | preview writes, commit reads and deletes | Confirmation bookkeeping: the stored effect that the commit's first statement compares. Read by no access rule. |

**Out of this inventory: transfers.** `transferArtifact` writes `owner_id`
and `space_id`, gives the former owner an Editor share and removes the
successor's redundant one. `transferPersonal` rewrites ownership and
location in bulk and can rewrite visibility. Both clear `folder_id` and
`deleted_via` (invariant 6). They are not widening writes
here: they keep today's authorization and confirmation, and their revoke
capture is under Revocation.

1. **Preview.** A request without a token makes every check the write
   makes, in the same order: rule 11 first, then authority at both ends,
   same space, live, `sealed_folder`, depth, cycle, name, size bounds and the
   200 cap. It returns the same error the write would. Only when every check
   passes does it compute the effect and answer, with counts and never names
   or addresses, each derived from the effect:
   - people who gain access, by role, with how many pages and how many
     folders;
   - people who lose access, with how many pages and how many folders;
   - people whose role changes, from and to;
   - a change to a folder's audience is shown even when no page is
     affected ("1 new person can see this folder, 0 pages");
   - pages whose public link turns off (a page moving into a space with
     public links off becomes team), as a flag and a page count, because
     anonymous readers cannot be counted;
   - a `confirmToken`.
2. **What the token binds.** The server stores the effect in
   `confirm_effects` (and `confirm_effect_members`) under a fresh token id,
   kept for 10 minutes and swept by later previews and the daily cron. It
   signs a token that binds the token id and the canonical operation:
   actor, action, item, source, destination, **grantee kind and grantee
   id** (for a share), and role.

   **One authorization, with a SQL form for the commit.** The effect means
   what `authorize()` answers. D1 has no interactive transactions, so the
   commit's in-batch check needs it in SQL: `effectSql`, built from
   `capsSql` and the per-action caller normalization. A parity test runs
   `effectSql` against `authorize()` (and against `decide()` in
   `agent-requests.ts` for delivery) over fixtures that combine every field
   of `DecisionInput` and `CanCtx`, every `PolicyAction`, every cap, plan
   lock and suspension. It names `share`, `unshare` and `visibility` under a
   plan cap and under suspension. The fields and actions are read from the
   types, so a new field or action without its twin fails CI, as does any
   difference in result.
3. **Commit.** The write requires the `confirmToken`.
   - The batch's first statement recomputes the effect with `effectSql`
     **inside the D1 batch** and compares it with the stored set, both
     ways (`EXCEPT` each way, members included). If they differ at all, it
     fails (a guarded insert that breaks a CHECK), which rolls back the
     whole batch. So any change to what the operation grants or removes,
     on a folder or a page, for anyone, whether it comes from a share row,
     a space role, a cap, a directory group, `dataWriters` or a rule added
     later, makes the commit stale. A change that alters nothing the
     operation does leaves it valid, and the commit applies exactly the
     confirmed effect.
   - The capture of the old audience (Revocation) follows, then every write
     statement, in the same transaction, with today's compare-and-set
     rechecks of authority at both ends (as `moveArtifact` and
     `roleRankQuery` do).
   - A changed state answers 409 `preview_stale`, and the client previews
     again.
   - A token is refused for any other operation tuple. Tokens expire after
     10 minutes.
4. **The member confirms, not their agent.** A token only proves that
   someone fetched the preview. A widening write (a folder share, a
   widening role change or a move) that an
   agent starts takes effect only after the member confirms it themselves,
   outside the agent's credentials. How the member confirms is a product
   question the Manager has settled (Calls made, below): slice 1 ships no
   MCP tool that shares a folder, makes a widening role change or moves a
   page or folder between folders. Agents file new pages with
   `publish_artifact` and read with `list_artifacts` and
   `search_artifacts`, which is the agent surface slice 1 lists.
   The commit of a widening write needs a member's browser session. A
   commit sent with a PAT or OAuth token, on REST or MCP, is refused with
   403 `confirm_in_app`, even with a valid token. Previews and narrowing
   writes accept every credential.
5. A caller who may not act gets the same 404 at both steps.
6. **Narrowing writes.** Unshare and a narrowing role change need the same
   authority as sharing (owner or Manager), never a token or a size check.
   The row is removed or replaced in one batch that first writes the grantee
   to the revoke outbox (Revocation), then writes against the current role
   as above. An optional preview reports exact counts up to the size bound
   and sets `overBound` past it.

The Move dialog that shows these numbers is not drawn yet (#3806). The API
answer is defined here.

### The order of a move batch

Every move is one D1 batch of set-based statements over the subtree read from
`folder_paths`, never one statement per page. Its statements run in this
order, and any failure rolls back all of them:

1. **Verify.** Recompute the effect and compare it with the stored set. Then
   recheck authority at both ends, compare-and-set style.
2. **Capture.** Write the revoke outbox from the state **before** any
   mutation:
   - the user grantees of every row on **every** folder above the moved
     item: parent, grandparent and up, not only the old parent;
   - for a cross-space move or a transfer, every moved page as an `artifact`
     entry. Main's per-page closure for cross-space moves is kept, because
     the source audience includes people who read through
     `all_members_role` or the Every-space rank and hold no row of their
     own.
3. **Mutate.**
   - Update `parent_id`.
   - For a cross-space move, update every folder's and page's `space_id`,
     live and trashed, compare-and-set on the source space. A page's
     `visibility` changes from public to team when the target has public
     links off, as `moveArtifact` does (`spaces.ts:1924`).
   - Rewrite the subtree's `folder_paths`.
   - Write one audit row.

A folder's own rows travel with it, which is why the mover needs share
authority at the destination. A folder move across spaces is refused for a
sealed folder (`sealed_folder`) and into any personal space (Who can do
what).

### Size bounds

The closure bounds ancestors (20 per folder), not descendants. A folder can
grow past any bound through ordinary filing, so a bound may never stop
someone removing access.

- **Widening operations are bounded.** A folder share, a widening role
  change or a same-space folder move covers at most **20,000 pages and
  5,000 folders** including the root. Both counts include Trash. Past
  either limit the server returns `folder_too_large` after rule 11 and
  asks the caller to share or move a smaller folder. Folder merge has a
  separate preview and undo path and keeps its 2,000 page and 500 folder
  limits.
- **Exact confirmation at the larger bound (#3827).** After authorization
  the server reads up to one id past each limit through the closure,
  returning counts and a boundary every 2,000 page ids and 500 folder ids.
  The first and last ranges extend to the ends of the key space. A concurrent
  change cannot put an id between ranges. The preview and commit each
  recheck both limits in their own batch. The commit compares the current
  and stored effects over the same ranges with `EXCEPT` both ways, including
  delivery by page id. The token also binds the subtree ids when a stronger
  grant hides a page's access change.
- A same-space move evaluates identical members of the old and new parent
  audiences once per full input tuple (Previews and confirmation). A person
  with any grant inside the subtree gets their own calculation. The batch
  checks class membership both ways, even when counts are unchanged.
  Delivery stays per receiver, sender and page. Only the distinct people
  and resource ids per vector need to leave D1 to compute the counts.
- **Narrowing and lifecycle operations have no bound.** Unshare and a
  narrowing role change (Previews and confirmation) narrow access. Trash
  and restore are lifecycle operations, in neither class: trash removes
  access, and restore can bring access back (the revocation lint lists it
  in WIDENS). Both keep the authorization they have today (Restore). All
  four are single batches of a fixed number of set-based statements, so
  their cost grows with rows written, not with statements. They never
  depend on exact counts. Their outbox entry is the grantee (unshare, role
  change) or the pages (trash), so it is bounded by the rows they touch.
- Each operation is one D1 batch, so it fails whole or not at all.
- `folders.large.test.ts` pins statements, rows read and rows written for
  all six preview and commit batches on a wide tree reaching depth 20 at
  both limits, with 5,000 synced space members and 200 destination row
  holders. It checks the D1 bind and SQL length limits and injects a failure
  after the last write. Any further increase needs new measurements and
  a security review.

## Trash and restore

- **Trashing folder F is one D1 batch** (one transaction), whatever its size,
  with a fixed number of set-based statements keyed on `folder_paths`: stamp
  F and every **live** folder below it, stamp every **live** page below it,
  all with one `deleted_at` T and `deleted_via = F` (F itself too: a folder
  trashed directly is its own root); delete those pages'
  search rows and follows; one `folder.trash` audit row gated on `changes()`,
  with the page count. No statement takes a list of ids, and nothing loops
  per page, so the tree changes all at once or not at all and invariant 5
  holds at every commit. Trash and restore have no size bound (Size
  bounds): a test pins the statement count, the same for 1 page, for 2,000
  and for 20,000, under the Workers Free budget of 50 queries per
  invocation, and pins the rows written at 20,000.
- Anything already in the trash, page or folder, keeps its own `deleted_at`
  and `deleted_via` and is not brought back with F. One convention: a folder
  trashed directly has `deleted_via` = its own id; a page trashed directly
  has `deleted_via` null; every restore clears `deleted_via` on the rows it
  brings back.
- **Restoring F** is the mirror batch: it brings back exactly the rows with
  `deleted_via = F` and `deleted_at = T`, together, only if F's parent is
  live (else `parent_in_trash`) and F's name is free there (else
  `folder_name_taken`). Restoring a single page or folder whose folder is in
  the trash is refused with `parent_in_trash`. Restore finds rows through the
  `deleted_via` partial indexes, pinned in `test/query-plans.test.ts`.
- **Guests on restore.** Trashing a folder can lapse a guest whose only
  grant it held. Restoring it makes those rows live again without the new
  share that would reactivate them, so the restore reconciles in the same
  batch: a guest lapsed by the share cleanup (`guest_lapsed = 1`) whose
  address now holds a live grant is reactivated, as `REACTIVATE_GUEST` does,
  with its lapse audit. Suspended, admin-removed and directory-removed people
  stay as they are. A reactivated guest signs in again: lapsing bumped their
  session epoch, so old credentials stay dead. A row removed while the tree
  was in the trash stays removed.
- **After the commit**, the work that can be lost and must be safe to repeat
  never decides tree state: closing sockets (Revocation), invalidating the
  ask-slot cache, and on restore enqueueing search reindex in bounded chunks
  with ids bound through `json_each`, never `in (?, ?, ...)`.
- **Purge** removes pages (and any `artifact` share rows), then folders with
  their `folder` share rows and `folder_paths`, and runs
  `removeGuestIfUnshared` for the addresses that lost rows.

## Revocation

Every change that can shrink access closes live sessions. The list of whom
to close is captured **inside the write's own batch, before it mutates
anything** (move order above), so it cannot be lost when the closure table
is rewritten.

- **Revoke outbox.** A new table, `revoke_outbox`, with columns id, kind
  (`user` or `artifact`), target id, reason, created_at and attempts. Each
  shrinking write inserts the people and pages to close by `INSERT ...
  SELECT` from the old state:
  - unshare a folder row, or replace its role in either direction: the
    row's grantee;
  - move a page or folder within a space: the user grantees of every row on
    every folder above the moved item before the move;
  - move across spaces, or transfer (invariant 6): every moved page as an
    `artifact` entry, plus the user grantees of every row above it before
    the move;
  - trash a folder: every page in the subtree, as `artifact` entries.

  The set is a superset. Revoking too many is safe, because a reconnect
  checks access again. Reparenting never counts as widening.
- **Wake-up before commit, with a durable pending signal.** Before it
  sends the batch, the request records a pending marker (the write's id and
  time) in the drainer Durable Object's storage and sets its alarm 30
  seconds out. After the batch, the request clears the marker, whether the
  batch committed or failed. An alarm run that finds an empty outbox while a
  marker younger than 10 minutes remains does not stop: it sets the next
  alarm 30 seconds out. So an alarm that fires before a slow batch commits,
  followed by the request dying, still drains within 30 seconds of the
  commit. A marker older than 10 minutes (the socket lifetime) is cleared
  after one last drain. 30 seconds is the retry target; the socket lifetime
  is the hard bound.
- **Drain.** The request drains right after the commit in `waitUntil`, and
  each alarm run drains one budget (`REVOKE_FANOUT_CAP` users,
  `MAX_CLOSE` pages per call, up to the subrequest budget). It then sets the
  next alarm 30 seconds out while entries remain.
  - **Only acknowledged entries are deleted.** The close helpers change to
    return a result per target (`runtime/revoke.ts:20` returns nothing per
    target today, and logs failures while resolving). An entry whose close
    failed stays, and its `attempts` goes up.
  - `closeRuntimeSockets` gains the truncation log that `revokeUsersLive`
    already has; today it stops silently at 50 (`runtime/revoke.ts:11,27`).
  - **Backstop.** The daily cron drains anything left and logs an
    alert-level `revoke_outbox_stale` for any entry older than 10 minutes.
    That entry's sockets have already reached the end of their lifetime, so
    the alert means a broken drainer, not an open session.
- **Lint.** Slice 1 adds SHRINK markers to
  `apps/server/test/node/revocation-lint.test.ts`, in SQL and drizzle form,
  for each new way to shrink access:
  - `delete from share_rows`;
  - any write of `artifacts.folder_id`;
  - any write of `folders.parent_id` or `folders.deleted_at`;
  - `delete from folder_paths`.

  Each matching function must write `revoke_outbox` in the same batch,
  before its mutating statements. A new marker covers any update of
  `share_rows.role`, so every role replacement writes the outbox, and the
  existing `shares` role marker stays. Only a restore and a publish of a
  new page may be listed in WIDENS. A self-test shows that a bare `delete from share_rows`
  and a bare `update artifacts set folder_id = ?` are reported.
- **Groups (slice 3).** A change to a group's members, or to a group's row,
  writes the affected former members to the outbox in the same batch. For a
  synced group, "live" means the committed directory update, and the sync's
  write batch writes the outbox.

### How long a removed person can keep each surface

Let B be the number of drain budgets the outbox holds when the write commits.
B is 1 for almost every write: one unshare, or a move under a folder with up
to 450 grantees on a paid plan.

| Surface | Bound after the shrinking write commits |
|---|---|
| A new request, page load, API or MCP call, reconnect | None: every check reads committed rows. |
| Open runtime or doc socket, normal case | Closed by the request's own drain, within seconds. |
| Open runtime or doc socket, first retry | If the request's drain did not finish (budget, failure, or the request died), the first alarm run after commit. Target: within 30 seconds of the commit. Hard bound: the socket lifetime below. |
| Open runtime or doc socket, last entry of a backlog | Within B × 30 seconds, while that is under 10 minutes. |
| Open runtime or doc socket, worst case | The socket's remaining lifetime: at most 10 minutes from when it was opened or last renewed. This covers every drain failing and a backlog larger than 20 budgets. The cron backstop alerts after that. |
| A signed content URL already issued (frame, download) | The next fetch returns 404 if the viewer lost their last access path. Signed responses require browser revalidation. |
| Ask-slot responses cached on another isolate | At most 5 seconds (`ASK_SLOTS_CACHE_TTL_MS`). |

Trashing the page itself fences content fetches at once, as today. Tests
cover each row:
- a fresh request is refused at once;
- a socket is closed by the request's drain;
- with the request's drain disabled, a socket is closed by the first alarm;
- an alarm that fires before the batch commits finds nothing, keeps the
  pending marker, and the next alarm drains after the request dies
  post-commit (`revoke drain survives an early alarm and a lost request`);
- a backlog of three budgets drains in three alarm runs;
- a signed URL requires both an unexpired token and live viewer access.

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
  MCP input. Each owner has at most one top-level sealed folder, the Memory
  root, at the top of their personal space (a partial unique index on
  `folders (space_id)` where `kind = 'sealed' and parent_id is null and
  deleted_at is null`). Every other sealed folder sits below it: `parentId`
  is null (the root) or a sealed folder of the same owner; anything else is
  refused. No folder stops inheritance from its parent. Every folder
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
  None of these moves anything out or grants anyone access. A permitted
  version update never makes a sealed page public or team: publish (content
  and visibility in one call) and the settings update (`PATCH`, which has
  its own visibility path in `services/artifacts.ts`) both refuse a
  visibility other than private on a sealed page.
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
  same purge as emptying the trash) before its nothing-left check. It claims
  the erase first (`users.erase_claimed_at`, set only while the row is still
  erasable), and restore, directory revive and a lapsed guest's share revive
  refuse a claimed row, so a restore and the purge never both win. The purge
  is bounded per call (pages and folders); while more is left the answer is
  409 `erase_in_progress` and the retry resumes from the claim. Any later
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
- **The space name stays private from a folder-only grantee.** This is the
  Manager's answer of 2026-12-04, on Leo's "Yes, that folder only". Their
  breadcrumb starts at the highest folder they can open, under "Shared with
  me", and no unreadable parent id or name appears anywhere (rule 10). The
  mockup's libMember lines that name the space ("In Organizers · ...", "The
  rest of Organizers stays with its members") are not ported. That screen
  belongs to slice 3, and its copy goes back to Design before then.
- **Move authority and confirmation** follow the security reads: a move
  needs share authority at both ends, never lands in a personal space, and
  every move and folder share is confirmed with a token bound to the
  operation, the grantee and the affected pages and audience.
- **Slice 1 originally covered 2,000 pages and 500 folders.**
  This safety bound can rise with new measurements. Narrowing operations
  have no bound.
- **Agents and folder sharing** (the Manager's call, 2026-12-04, inside the
  spec's "asks before sharing a folder"): slice 1 ships no agent tool that
  shares a folder, makes a widening role change or moves between folders;
  members do that
  in the app. When the agent tool comes, the agent's request becomes an ask
  the member answers on Open Artifacts, then the server commits. No new
  confirm screen.
- **Folders past the bound** (the Manager's call, 2026-12-04). Keep
  `folder_too_large` and the advice to share or move a smaller folder.
  The increase in #3827 keeps exact previews and requires its own security
  read (Size bounds).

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

- Migration: every caller's level and capabilities (comment, live-data
  write, including legacy commenting and guest writes) on every page are
  equal before and after.
- Inherited role: a row on a folder 1, 2 and 20 levels up grants; a row on a
  sibling or a child does not; a row on a trashed folder grants nothing; a
  stale `folder_id` into another space grants nothing.
- Combine: a guest with a direct Commenter row plus an inherited Editor row
  still comments and writes live data, in both orders; a guest with only
  Editor paths is a Viewer without comments; a restricted member with any
  paths is a Viewer without comments; a space Viewer with a folder Editor
  row is an Editor on the folder and its pages, and still cannot file or
  manage.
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
- Previews:
  - without a token, each move, share and unshare gives the same status as
    the write, for every role in the table;
  - a preview into a folder the caller cannot open is a 404 with no counts;
  - a commit with nothing written is refused in each of these cases: no
    token, another actor's token, another destination's token, another
    grantee's token (two new recipients with the same prior rows), another
    role's token, or any change to the effect (a row added, a
    member added, a role changed, a cap changed, a visibility changed, a new
    private page filed into the shared folder after the preview);
  - an agent's folder share or move waits for the member's own
    confirmation and is not done by the agent's token alone;
  - a widening commit with a PAT or with an OAuth token, on REST and on
    MCP, is refused with `confirm_in_app` even with a valid token;
  - a restriction lifted, or a user added to a space with
    `all_members_role`, between preview and commit gives `preview_stale`;
  - on a private page with live data and an Editor-only guest, the page
    owner changes only `dataWriters` from editors to viewers between the
    preview of Editor to Commenter and its commit: the commit answers 409
    `preview_stale` with no row changed, and the fresh preview reports the
    live-data gain;
  - Commenter to Editor for a guest whose only comment path is that row
    needs a token, and its preview reports the comment loss. After commit,
    the guest's socket is closed;
  - every role replacement, either direction, writes the grantee to the
    outbox, and an unchanged role writes nothing;
  - `capsSql` and `can()` agree on the full input matrix;
  - an empty folder previewed for a move under a destination folder;
    before commit, another Manager gives a new person Viewer on the
    destination: the old commit answers 409 `preview_stale` and nothing
    moves, and a fresh preview reports one new folder viewer and 0 pages;
  - a private page moved from a space whose all-members role is Viewer to
    a space with none, with two uncapped members who have no row of their
    own, one with Every-space Editor through a directory group: the preview
    reports exactly one person losing access, and the other keeps edit;
  - a move of a folder across spaces, where a child folder holding a
    private page is made and trashed inside the moving tree between preview
    and commit: the old commit answers 409 `preview_stale` and nothing
    moves, and a fresh preview shows the destination Manager gaining the
    page in Trash and its restore;
  - an empty folder previewed for a move under a destination shared with a
    member as Viewer; before commit the destination Manager changes that
    member to Commenter: the old commit is `preview_stale`, and a fresh
    preview shows the inherited Commenter grant with 0 pages;
  - a pending email grantee (no user yet) on the destination: adding or
    changing that row between preview and commit makes the commit stale;
  - a share to a lapsed guest shows their reactivation in the preview;
  - pages trashed inside a folder before a share or move preview are
    reported as opening to the grantee on restore; restoring them after
    the commit opens nothing the preview did not show;
  - a folder moved from My Artifacts to a shared space where its owner is
    Manager through the Every-space rank: the owner is counted on their
    own, not with the other Every-space Managers;
  - the parity test's input fields equal the keys of `DecisionInput` and
    `CanCtx`;
  - the page vector's action list equals the `PolicyAction` type;
  - a public page with no thumbnail, moved to a space with public links
    off, becomes team: the server-side effect lists exactly the uncapped
    members with no share or space role who gain the first-thumbnail
    write, by id, and the preview response carries only the count (no
    member ids and no delivery pairs);
  - `effectSql` equals `authorize()` for `share`, `unshare` and
    `visibility` for a plan-capped Manager and under suspension;
  - a private page with an eligible sender and a destination-space listen
    entry: the receiver publishes their first agent version between
    preview and commit; the commit is `preview_stale`, and a fresh preview
    shows the delivery changing from held to delivered;
  - a move out of a folder keeps `deleted_via` null on the live page, and a
    folder move keeps each trashed page's `deleted_via`;
  - two members swap Every-space rank between preview and commit (same
    counts, different people): the commit is `preview_stale`;
  - the effect is stored and compared, never trusted from the client;
  - a capped guest's row changed from Editor to Commenter needs a token,
    its preview reports the comment gain, it succeeds below the bound and
    is `folder_too_large` above it, while Editor to Viewer and removal
    succeed above the bound with no token;
  - a narrowing role change racing an unshare writes nothing and answers
    `preview_stale`, never a fresh row;
  - the effect check runs inside the batch, so a change injected
    between the check and the write still rolls back;
  - an Editor of the destination who is not its Manager cannot move a
    shared folder in;
  - loss of a public link is reported.
- Outbox:
  - each shrinking write leaves the right outbox entries in its own batch;
  - the drain closes them;
  - the alarm closes entries over the budget;
  - after a move, a former grantee of the old parent and one of the old
    grandparent only lose their sockets;
  - after a cross-space move, a source reader admitted only through
    `all_members_role` loses their socket (per-page close);
  - a backlog of more than two drain budgets drains fully, and only
    acknowledged entries are deleted;
  - a request that dies after commit still gets drained (the alarm was set
    before the batch), and the daily backstop drains and alerts on an entry
    older than 10 minutes.
- Restore:
  - the root comes back;
  - a descendant trashed earlier stays in the trash;
  - a row removed while the tree was trashed stays removed;
  - a guest lapsed by the trash is reactivated and must sign in again;
  - a suspended guest stays suspended.
- Size: rows read, rows written and statement counts pinned at the bound
  for a wide and a 20-deep fixture; a share to a new person or a move one
  past the bound is `folder_too_large`, and so is a widening role change
  (Editor to Commenter); unshare, Editor to Viewer, Commenter to Viewer,
  trash and restore one past the bound (and at 20,000 pages) succeed,
  capture the grantee and close their sockets.
- References and errors:
  - in a personal and in a shared space, the row-only grantee sees no
    parent id, parent name or space name in get, list, search, notices,
    previews, the share panel or MCP;
  - a sealed, trashed or mismatched id the caller cannot open answers
    exactly like a missing id.
- Principal: identical member-visible results over cookie, PAT and MCP.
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
  it, publish and copy with a sealed `folderId`, a combined content plus
  visibility publish, a settings-only `PATCH`, upload finalization, copy
  with shares, single-page transfer, bulk transfer and erase, undelete back
  into the original live sealed folder (allowed) and into a trashed one
  (refused); a second top-level sealed folder for one owner is refused; a departed-member transfer to a user and to a shared space moves
  every other page, no sealed page, and reaches `remaining: 0`; erase then
  leaves no sealed rows.
- Rights table: each action for owner, Manager, Editor, an Editor through
  `allMembersRole`, Commenter, Viewer, a folder-row Editor, a restricted
  member with an Editor space role, a plan-capped Editor and a person with no
  access (404).
- Revocation lint: each new SHRINK marker, and the self-test.
