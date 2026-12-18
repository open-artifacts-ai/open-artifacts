# One module for page reads (#1499 slice 1, replaces the shape of #3898)

Status: design and spike, for the user's pick. Spike on branch `design/page-reads`.

Every reader of page-linked data must check that the caller may read the page.
PR #3898 tried to hold that rule with a shared SQL guard, a proof type, store
wrappers and a static lint over SQL text. This note proposes a different shape:
one module owns every such read, so the lint only has to check names.

## 1. The problem, with evidence

### What #3898 built

- `pageCanSql(c, pageId, action)`: an access predicate to paste into any
  statement keyed by another table.
- `Authorized<A>`: a proof that `authorize()` passed, carried by store reads.
- Store wrappers in `services/page-reads.ts` (threads, doc text, thumbnails,
  version files, pictures, data), each with a recheck after the fetch.
- A lint (`page-readers-scan.ts`) that read SQL text and drizzle chains in
  every file and decided whether a guard filters the row each read releases.
  Exceptions were markers with a class and a reason.

### Two blocks from the security reader

Block 1 (head `6cc25254`), four findings:
1. The guard could authorize a different page from the row returned (an outer
   column could resolve inside the guard's own query).
2. A plain `Access` satisfied the proof type, and the scanner approved any store
   read in a function that had a proof in scope, whatever page it read.
3. The lint passed readers that filter nothing: a wildcard read of `artifacts`,
   a guard projected in SELECT, a second read inheriting a function's marker.
4. Existing readers still checked in one statement and read in another: the
   version manifest, the held-request list and its words fetched from the DO.

Block 2 (head `5f48c4fe`): 1 and 2 were resolved; 3 and 4 were not.
- The scanner credited a guard in a LEFT JOIN's ON, which keeps the row when it
  fails. Its CASE check redacted a title while releasing chat text beside it.
  Its "good" store fixture read `access.artifact.id`, which can differ from the
  authorized page.
- Comment reads and MCP's live document read fetched mutable content after the
  check and returned it with no fresh check. The thumbnail key can be
  replaced. The picture row SELECT bound the page id with no access check.

### Two adversarial rounds after that

Round 1, lint lens (head `e726df135`): eight block or should findings, all
reproduced by running the PR's own scanner on small readers:
- a guard credited by its variable NAME from another function, by a ternary,
  by a helper that ORs it away, by a string that mentions it;
- NOT, `= 0` and a trailing OR around the guard still counted as a filter;
  drizzle `notInArray`, `notExists` and a guard inside `sql`...`` too;
- a guard on page A credited rows of page B (`a9OtherPage`), or any readable
  page (`a17Uncorrelated`: `exists (... where guard)` with no correlation);
- reads the scanner never saw: comma joins, quoted names, `${table}`,
  `db.query.inboxItems`, `alias()`, `fullJoin`, `const b = env.FILES`;
- DO reads through a marked accessor alias (`stub(env, other).query(...)`);
- a proof in scope credited SQL that merely bound its id; a shadowed proof
  variable; one marker covering two statements.

Round 1, runtime lens: the data store and `copyArtifact` read mutable content
with no recheck (proven by test: a reader got `SECRET-after-revoke`). The
recheck used the caller frozen in the proof, so a demotion was not seen.

Round 2, lint lens (head `aab4bb665`): **27 of 29 deliberately bad readers
passed the lint**, and the other 2 passed by the scanner's own rules. Six of
them type-check against the real schema. Shapes, by finding:
- F1: an equality anywhere in the text tied the guard to the row. The fixture
  `select m.question, a.id = m.artifact_id as same from artifact_asks m, artifacts a where <guard>`
  returns every question once one page is readable (b1). `not a.id = m.artifact_id`
  returns only OTHER pages' questions (c1). See also b2, b3.
- F2: a guard in a nested builder's `.where` counted for the outer statement:
  `where(sql\`not exists ${guarded subquery}\`)` returns exactly the unreadable
  pages' questions (b4). The c2 and b5 examples put it in a select field.
- F3: `levelSql` is right only when `shares` is joined as the caller's share;
  a join on any share passed (b6).
- F4: `selectDistinct`, `getTableColumns(artifacts)` and a columns const were
  invisible (b7, c3, c4).
- F5: `"a".*`, `main.inbox_items`, `from/**/inbox_items`, `update ... returning`,
  `delete ... returning`, a split literal, an imported table name, a namespace
  or renamed import, a local const, `env["FILES"]`, `{ FILES: bucket }` (b8 to
  b15, c5 to c7).
- F6: an alias whose id is another argument (b11); every non-read method
  through a marked alias.

Round 2, runtime lens: two blocks.
- **Stale cap.** `callerNow` kept the request's cap when it was non-null. A
  member who came in with the billing cap `plan` and was restricted mid-read
  still passed the recheck (`plan` does not narrow reads). Proven.
- **Writes that return content.** `setStatus` (REST PATCH a thread, MCP
  `resolve_comment` verbose) returns the whole stored thread, with every other
  person's comments, and took no proof and made no recheck. Proven: a reader
  revoked mid-request got `SECRET-REPLY-after-revoke` in a 200. Also
  `recordComment`, `answerAsk`, `passAsk`, `takeBackAsk`. The scanner listed
  only read-named DO methods, so these produced no hit at all.

### Conclusion

Each round closed the shapes it was shown and the next round found new ones.
A scanner over SQL text has to decide whether a predicate filters the row a
statement releases: that is a question about SQL semantics, and every new
construct (a join kind, a subquery position, a drizzle helper) is a new way to
get it wrong. The shape is wrong, not the patches. The Manager agreed.

## 2. The new shape: one module

`apps/server/src/page-reads/` owns every read of page-linked data and every
access to page content in a store:
- **D1 tables:** `artifacts` (all active columns, see "Open questions"),
  `versions`, `version_contributors`,
  `shares`, `uploads`, `spaces`, `legacy_viewer_comments`, `artifact_asks`,
  `artifact_ask_slots`, `held_requests`, `held_request_items`,
  `listed_deliveries`, `agent_listens`, `inbox_items`, `inbox_later`,
  `inbox_mutes`, `push_pending`, `follows`, `comment_pictures`, `user_words`
  and its search and vector tables, `artifact_search`. The lint and `getDb()`
  continue to block access to the retired tables until the follow-up
  migration (#4651).
- **Stores:** the runtime DO (`ARTIFACT_RUNTIME`, `runtimeStub`: threads, asks,
  data store, storage), the doc room (`DOC_ROOM`: live doc text), R2 (`FILES`:
  version files, thumbnails, pictures).
- **Split Drizzle client:** `db/client.ts` builds `getDb()` over `outsideSchema`
  (omitting all page-linked tables), so `db.query`, `db._.schema`, and
  `db._.fullSchema` reach no page table outside the module at compile time or
  run time. Inside the module, `pageDb()` registers no schema. Readers
  import tables explicitly and use `artifactColumns` for full artifact
  reads to omit retired fields while they still exist in D1.

Callers outside the module never write SQL against those tables and never
touch those stores. They call module functions. Each function takes the
caller, or a proof minted by `authorizePage()`, and builds the access predicate
into its own statement. The predicate itself (`readableSql`, `callerShareOn`)
is private to the module, so nobody outside can paste it into the wrong place,
and the module always joins `shares` as the caller's share (F3).

### Two rules every function keeps

- **Rule 11, unreadable equals missing.** A page the caller cannot read now
  answers exactly like a missing page: `not_found` for a point read, absent
  from a list, `null` for a reference field inside another response. No
  refusal reason before access is shown.
- **Rule 10, names follow level.** A space (and later a folder) name or id
  appears in a response only when the caller holds a level on that space or
  folder now. The module returns names through its own guarded statements
  (`spaceNames`, and folder refs later), never through a raw join.

### The API, by family

Signatures are TypeScript. Every list and every proof starts from a
`RequestCaller`, minted only by the request's auth step (`http/middleware.ts`
for REST, `mcp/server.ts` for MCP), deeply frozen and registered in a
module-private WeakSet; a `Caller` literal does not compile, and a cast or copy
fails at run time (`requestCallerOf`). `PageProof<A>` is what
`authorizePage(env, who, id, A)` returns: the `authorize()` result plus the
page, the action and the `RequestCaller`, frozen and registered in a
module-private WeakSet. A cast or a copy is refused at run time (`pageOf`), and
an object literal does not compile.

**Proofs.** Built in the spike.
- `authorizePage<A>(env, who: RequestCaller, id, action: A, opts?): Promise<PageProof<A>>`.
  Refuses exactly as `authorize()` does.
- `pageOf(proof, action): string`, `callerOfProof(proof, action): RequestCaller`.

**Lists (one statement each: the rows and the guard together).**
- `listensFor(env, who, now?): ListensList`. Built. Own rows; the page title
  only where `readableSql(who)` holds in the same statement; the space name in
  its own statement with `roleRankSql > 0` (rule 10).
- `libraryList(env, who, q)`, `searchPages(env, who, q)`, `trashList(env, who)`,
  `firstPageOf(env, who)`, `waitingMarks(env, who, ids)`: the existing
  `listFilterSql` plus `levelSql` statements, moved, not rewritten.
- `inboxFor(env, who, q)`, `heldRequestsFor(env, who)`, `askHistoryFor`,
  `followingFor(env, who)`, `mutesFor(env, who)`.
- Each returns rows the caller may read now and nothing else. No list takes a
  page id from the caller without its guard.

**Single reads (a proof in, the content out).**
- `pageSummary(env, proof<"view">)`, `versionsList(env, proof<"versions">, q)`,
  `versionFile(env, proof<"version.file">, version, path)` (manifest selected
  under the guard, bytes immutable), `contentUrlCheck(env, proof<"content.mint">, v)`.
- Store reads: `docMarkdown(env, proof<"view">)`, `thumbnail(env, proof<"thumbnail.read">)`,
  `dataGet / dataList / dataQuery / dataCount(env, proof<"data.read">, ...)`,
  `picture(env, proof<"comments.read">, id)`.
- `readCommentThreads(env, proof<"comments.read">, q, present)`. Built. Also
  `readThread(env, proof, threadId, opts, present)`.

**Titles and names for references.**
- `readableTitles(env, who, ids): Map<id, title>`. Built. Used for a replaced
  ask's other page; later for inbox rows, ask slots and held requests.
- `spaceNames(env, who, ids): Map<id, name>` (rule 10), and folder refs in
  slice 1 of folders.

**Counts.** `askCounts(env, who, ids)`, `inboxBadge(env, who)`,
`transferCounts(env, who)`: counts carry the guard like lists do, so a count
never includes a page the caller cannot read.

**Writes that return content.** See section 4.
- `setThreadStatus(env, proof<"comments.write">, input, present)`. Built.
- `recordComment`, `editComment`, `answerAsk`, `passAsk`, `takeBackAsk`,
  `withdrawAsk`, `copyPage` (reads the source under its proof and rechecks
  before the commit).

**Per recipient (the reader is not the caller).** `recipientsWhoCanRead(env, page, recipients)`
for inbox items, comment email, follows notices and push send: the check per
recipient, in the statement that reads what is sent.

**System facts (no content).** `pageFacts(env, id)`: owner, space, visibility,
deleted, comments on, current version. For jobs and writers that must look at
a page but never return its words. It never returns a title, a description or
content, so it needs no caller.

**Public (rule 12).** `publicPage(env, id)`, hub reads, OG: the public
predicate (`visibility = 'public' and deleted_at is null`) in the statement.

**Oversight (admin).** `auditTitles(env, admin, ids)` and the members, notices
and transfer counts: the oversight predicate for an org admin, as #2458 decided.

What each function guarantees:
1. The access predicate is in the statement that returns the words, built from
   the module's own joins, or the content comes from a store under a proof
   and passes the recheck before it is returned.
2. The page comes from the proof, never from a second argument.
3. Unreadable answers as missing (rule 11); names follow level (rule 10).

### What the spike moved

| Reader | Old site | Now |
|---|---|---|
| Listens list (SQL list; a live leak today: #3892) | `services/agent-requests.ts` `listListens` | `listensFor`; route `GET R.agentListens` and `shortenListen` call it |
| Comment threads (DO read) | `services/comments.ts` `listComments` (REST GET comments, MCP `list_comments`, ask slots) | `readCommentThreads`; routes and MCP pass their proof |
| Resolve and reopen (write that returns) | `services/comments.ts` `setStatus` (REST PATCH thread, MCP `resolve_comment`) | `setThreadStatus`; routes and MCP pass their proof |
| Replaced-ask titles (ref titles) | `services/comments.ts` `fillReplacedTitles` | `readableTitles` |

`listComments` and `setStatus` keep their names and take `PageProof` only (the
string-id overloads are dropped; routes, MCP, and tests pass a minted proof).
`listensFor` and `readableTitles` take `RequestCaller` only.

## 3. The lint, exactly

`apps/server/test/node/page-reads-module-lint.test.ts`, scanner in
`page-reads-scan.ts`. Every JS/TS source file (`.ts`, `.tsx`, `.mts`, `.cts`,
`.js`, `.jsx`, `.mjs`, `.cjs`) under `apps/server/src/` outside
`src/page-reads/` is scanned (including `db/schema.ts` and `db/client.ts`). Each
of these is a **hit**:
1. **table:** an import, re-export or dynamic import (`import()`, `require()`)
   from the drizzle schema module that names a page-linked table (including
   `shares`, `uploads`, and `spaces`), or any namespace or default import of it,
   or any `export *` from it. Type-only imports are not hits.
2. **ref:** every reference to a binding that holds page access (an imported
   page table, a store, the schema namespace, or any same-file alias propagated
   through variables, destructuring, assignments, container mutators, function
   parameters, callbacks, or `for...of`, resolved by the TypeScript checker).
3. **export:** any export of a table, store, or alias binding (`export const`,
   `export function`, `export { ... }`, `export default`).
4. **sql:** a string of any kind (quoted, template, every template part, plus
   same-file constant/template/`+` folding) that names a page-linked table as a
   word, checked both raw and with SQL comments stripped, in any case. A word is
   not preceded by a letter, digit, `_`, `$`, `/` or `-`, and not followed by
   one; a `.` before it still counts (`main.inbox_items`). The product name
   "Open Artifacts" is not a hit.
5. **store:** the identifier, property name or string `ARTIFACT_RUNTIME`,
   `DOC_ROOM`, `FILES` or `runtimeStub`, wherever it appears.
6. **query:** drizzle's relational API reaching a table: `X.query.<table>` or
   `X.query[...]`.
7. **meta:** drizzle and JS metadata that walks from an allowed table to a page
   table or to every table (`getTableConfig`, `InlineForeignKeys`,
   `ExtraConfigBuilder`, `extractTablesRelationalConfig`, `fullSchema`,
   `tableNamesMap`, `db._`, `db["_"]`, `Symbol.for`, `"drizzle:..."`,
   `getOwnPropertySymbols`, `getOwnPropertyDescriptors`, `ownKeys`).

`db/schema.ts` and `db/client.ts` are scanned with structural checks:
- `db/schema.ts` allows only `sqliteTable("...", ...)` name arguments, foreign
  key `.references(() => ...)` / `foreignKey(...)` refs, exported `sqliteTable`
  definitions, and type positions; any query, store, metadata walk, or helper
  referencing a page table fails.
- `db/client.ts` is checked per statement in the allowlist, its `PAGE_LINKED`
  list must equal `TABLE_EXPORTS`, it may export only `Db` and `getDb`, and it
  may have no `store`, `query`, or `meta` hits.

A file passes only with zero hits, or with an exact entry in
`page-reads-allowlist.ts`:
- Temporary (`not yet moved`) entries are keyed **per top-level unit**
  (function, const, `<imports>`, `<exports>`, `default`, `<top>`), with exact
  hit counts.
- Permanent (`prose`, `declaration`) entries need a reason, are keyed **per
  statement** (unit + SHA-256 of the collapsed statement text), and may hold no
  table import (except `db/client.ts`), no `query`/`meta` hit, no SQL-shaped
  string, and no store call.
- Against the merge base, the allowlist may **only shrink** for temporary
  entries: no new allowlisted file, no tag change (in either direction,
  including `prose`/`declaration` -> `not yet moved`), and no new unit or higher
  count in `not yet moved` files. Existing `prose` and `declaration` files may
  edit prose statements (for example `skill-template.ts`) without freezing copy,
  because the independent content check already forbids table imports,
  `query`/`meta` hits, SQL-shaped strings, and store calls in every
  `prose`/`declaration` statement.
- `src/page-reads/index.ts` exports exactly the reviewed API list, and only
  functions and types; using AST `moduleSpecifiers` (static imports, re-exports,
  `import()`, `require()`, `import("...")` types), no file outside may import
  any module file other than `index.ts`, except `http/middleware.ts` and
  `mcp/server.ts` importing `caller.ts` to mint `RequestCaller`.
- The scanner tests itself on each kind of hit, on near misses
  (`/api/artifacts/x`, `c.req.query("status")`, a type-only import), and on
  regressions for B1, B2, S2, S3, S4, and S5.

**Why it is decidable.** Each hit is a fact about names in the syntax tree: is
this import from that module, does this string contain that word, is this
identifier that name. The answer is yes or no, with no judgement about what a
query does. The lint never asks whether a guard filters the released row; it
asks whether the file can reach the table or the store at all. A query shape
nobody thought of (a new join kind, a subquery position, a drizzle helper)
still has to name the table or import it, and that is the hit.

**The limit.** A name built at run time from pieces (`"inbox_" + "items"`,
`String.fromCharCode`) is not a word in any string, so it is not a hit. This
is deliberate obfuscation rather than a mistake, and review catches it. Open
question 3 proposes a run-time backstop for it.

**On the attack fixtures.** All 29 round-2 readers are in
`test/node/fixtures/page-reads/attacks.ts`, adapted to main (the tables are
real imports; the guard helpers stay declared, since main has none). Placed
outside the module, **all 29 fail** the new lint. The test traces each reader
to the hit it depends on: a string hit (b1, b2, b8, b9, b10, c1), a table import
(b3 to b7, b14, b15, c2 to c4, c6, c7 through `const T`), a store name (b11
through its alias, b12 through its getter, b13, b16), or a table name in
another file (c5, through `names.ts`). None needed a rule written for it. A
control reader written through the module's API has no hit.

## 4. Writes that return content

A write that hands back stored content is a read of that content. The rule:
- The write runs under a proof for the write action (`comments.write`).
- What it returns is what the module's read would return for the same caller:
  shaped the same way, and released only after the same recheck, as a read
  (every read action is the same check, "has a level").
- If the caller lost access between the check and the release, the write
  stands (it was authorized when it ran), and the answer is `not_found` with
  no words. The spike's test checks both halves.
- A write that returns only what the caller wrote, or ids, needs no recheck.
  That is a property the module's function states, not a lint class.

So `setStatus`, `recordComment`, `answerAsk`, `passAsk`, `takeBackAsk` and
`withdrawAsk` move into the module with their readers. A writer outside the
module may not return page content at all. Writers that return nothing to a
caller (index writes, the push queue, the revoke outbox) can stay outside on a
per-statement allowlist with a reason each.

## 5. The recheck for store content, and stale caller state

Content in a store that can change (a DO, a replaceable R2 key) is released
only after a recheck that runs AFTER the fetch:
1. `callerNow`: reload the user (`getUser`). Gone or inactive: refuse. Role,
   status and restriction come from the row. The cap only ever tightens: a cap
   that narrows reads (`guest`, `restricted`) wins from either side; `plan`
   never hides a restriction made since (round 2, runtime 1).
2. ONE statement: the access predicate for that caller on that page, plus an
   `exists` on the users row being still active, with the same role, and no
   restriction flag unless already capped. So a demotion or a restriction that
   lands between step 1 and step 2 is seen too.
3. Refused: `not_found` (rule 11), and the fetched content is dropped.

`present`, the shaping callback, runs AFTER the first recheck and BEFORE a
second recheck (`release`: recheck -> present -> recheck), so code outside the
module never sees raw stored content before the caller is rechecked, and
whatever `present` reads (names, pictures, held facts) is released under the
second check. When the comments family moves, `threadViews` moves into the
module and the callback goes.

Immutable content (a version's files, a picture's bytes) needs no recheck when
its row is selected under the guard in the same statement.

Signed content URLs recheck viewer access on each private fetch (#3818). The
ask-slots cache (5 s, #2536) and open sockets (the revoke outbox) retain their
own bounds.

## 6. Migration order

1. **Module and lint first** (this spike, as one PR): the module skeleton, the
   lint, and the allowlist of every file not yet moved, each with its exact
   hit count. From that merge on, no new reader can be written outside the
   module, and the list only shrinks.
2. **Then families, in small PRs, ordered by risk** (live leaks and mutable
   stores first):
   1. Comments, asks, pictures (DO and R2 content, and the writes that
      return threads).
   2. Inbox, push, follows, agent requests, held requests (words and titles
      sent to other people and devices).
   3. Page, versions, files, data store, doc text, copy, thumbnails.
   4. Lists, search, trash, onboarding.
   5. Public surfaces.
   6. Admin oversight.
   7. System jobs and writers: move each statement in, or give it a
      per-statement entry with a reason.
3. Each PR moves a family's statements into the module, points its call sites
   at the module, lowers the allowlist counts, and carries that family's
   revoke tests (stale proof, revoke between fetch and release, and a control
   with access kept).
4. When the list holds only `prose` and `declaration` entries, the migration is
   done.

## 7. Size estimate

From the inventory (122 readers) and from the lint's own count at the spike's
head (counting every reference, alias, export, and `shares`/`uploads`/`spaces`):
72 `not yet moved` files (2,464 hits, keyed per unit) plus 18 permanent `prose`
or `declaration` files (333 hits, keyed per statement), with `db/schema.ts`
scanned structurally. The per-family breakdown below reflects the original
inventory and PR count (~17 family PRs plus the module PR):

| Family | Inventory rows | Files | Hits | PRs |
|---|---|---|---|---|
| Comments, asks, chat, pictures | 18 (E) | 15 | 90 | 3 |
| Inbox, push, follows, agent requests, bus | 26 (F) | 9 | 139 | 4 |
| Page, versions, files, data, docs, copy | 17 (C) | 17 | 149 | 4 |
| Lists, search, trash, onboarding, spaces | 12 (B, less folders) | 6 | 50 | 2 |
| Public surfaces | 8 (D) | 4 | 12 | 1 |
| Admin oversight | 22 (A) | 5 | 28 | 1 |
| System jobs and writers | 15 (H) + part of G | 11 | 36 | 2 |
| **Total** | **118 of 122** (4 are not page data) | **67** | **504** | **17**, plus the module PR |

A hit is a string, an import or a store name, not a reader: one reader is often
2 to 4 hits. Most moves are mechanical (the statement moves as it is, its call
site calls the module). The work that is not mechanical is the stores (a recheck
per release) and the writes that return content. Rough size: 18 PRs of 200 to
600 lines each, about two to three builder weeks with one reviewer, less with
two families in parallel (they touch different files).

## 8. What this delays in folders, and what can go on

**Parked until the module lands:** #3875 (data model and access resolution),
#3883 (lifecycle, sealed folders, revocation) and #3896 (folder API, MCP,
publish, list and search by folder). They are stacked on #3898's guard, and
each adds readers of page-linked data. On the module, folder readers go into
it: `listTopFolders`, `childFolders`, `getFolder` and the breadcrumb, the
share panel's inherited grantees, folder refs under rule 10, and the folder
level in the predicate (rule 9) inside `readableSql`.

**Can go on meanwhile:**
- The additive migrations (folder tables, `revoke_outbox`) and their writers,
  which return no page content.
- The revoke outbox and the sockets work.
- The access contract (`share-row.md`) and its open questions.
- UI work against the mock API.
- The first family PR (comments), which does not touch folders.

The three leak fixes in #3898 (upload rule 11, replaced refs, listens) do not
need to wait: the listens fix is in this spike, the replaced-ref titles go
through `readableTitles`, and the upload check is a small separate PR.

## 9. The alternative, and why it does not converge

The alternative is to keep a check per reader and make the scanner smarter: a
TypeScript type checker for names, a SQL parser for positions, union-find for
which column a guard covers.

The rounds show why that does not converge:
- Round 1 found eight shapes; fixing them took scope resolution, a position
  test, a union-find over key equalities and per-statement markers.
- Round 2 still passed 27 of 29 new readers, using constructs the fixes did not
  model: an equality in the select list or under NOT (F1), a nested builder's
  WHERE (F2), the share join behind `levelSql` (F3), `selectDistinct` and
  `getTableColumns` (F4), a quoted alias, a schema prefix, RETURNING, a split
  literal and five ways to name a table or a bucket (F5).
- Each fix answers one construct. The scanner has to model SQL's meaning
  (filters, joins, null handling, subquery positions) and drizzle's builders,
  and any construct it does not model either passes or must be refused as
  unclassifiable, which buries real code under exceptions (block 1 already
  had 114 markers; round 1 added 31).
- The exception list itself was wrong in places (round 1, finding 5: a marker
  whose reason was false; round 2, F7: an `own-rows` marker over a statement
  with no user filter).

The module shape moves the judgement from a scanner to reviewed code in one
place, with tests, and leaves the lint a question it can answer.

## 10. Open questions for the user

1. **Does the whole `artifacts` table move, or only its content columns?** The
   lint today treats every `artifacts` string as a hit, so id, owner and
   visibility reads move too (as `pageFacts`). The alternative splits the
   drizzle table into `artifactKeys` (no title, description or content) for
   outside use. Recommendation: move all of it for now; split later only if
   the system-facts family turns out large. One rule is easier to hold.
2. **Should the module's own SQL have a parity test against `authorize()`?**
   Recommendation: yes, before the first family PR. Carry #3898's
   `page-can.parity.test.ts` over to `readableSql`, with the extra callers
   round 2 listed (org admin, commenter share, capped owner, all-members
   editor, public links off, code-session guest).
3. **Add a run-time backstop for names built at run time?** In the test
   environment only, wrap `env.DB` so a statement that names a page-linked
   table fails unless the call comes from `src/page-reads/` or a listed file.
   Recommendation: yes, tracked (SHOULD #2) to land before the migration
   completes; cheap and it catches the one class the lint cannot.
4. **Allowlist granularity and schema closure (resolved in spike).** Temporary
   `not yet moved` entries are keyed per function/unit (so a file cannot add a
   read in another function or silently add references), permanent entries
   (`prose`, `declaration`, and later writers/system) are keyed per statement
   text hash, and `checkOnlyShrinks` against the merge base forbids new files,
   tag changes, and any growth in `not yet moved` units while letting existing
   `prose`/`declaration` files edit prose statements under the independent
   content check. Foreign-key closure of `outsideSchema` (Q1) was verified safe:
   no allowed table can reach a page-linked table through Drizzle metadata
   outside `src/page-reads/`.
5. **Park the three folder PRs (#3875, #3883, #3896) and close #3898 in favor of
   the module PR?** Recommendation: yes. Land the module and lint first, then
   the comments family, then rebase folders onto the module.
6. **A write whose answer is refused: say so, or not?** The spike returns
   `not_found` after the write stands. Recommendation: keep it. Saying "done,
   but you can no longer read it" names a reason (rule 11).
