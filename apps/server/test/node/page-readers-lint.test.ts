import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { type Hit, scanReaders } from "./page-readers-scan.js";

// Every read of data that hangs off a page (asks and comments, words, versions,
// titles and descriptions, search rows, inbox items, follows, held requests,
// listens, pictures, and the DO and R2 reads of a page) goes through the one
// guard: the same SQL statement carries pageCanSql / pageCanQuery / levelSql /
// listFilterSql / publicServable, or the read sits in a function that takes the
// Access authorize() returned (`Authorized<...>`). Anything else is listed in
// ALLOWED with a class and a reason, as `file:function`. A stale entry fails.
// Shaped like authz-lint.test.ts and revocation-lint.test.ts.

const SRC = join(import.meta.dirname, "../../src");
const FIXTURES = join(import.meta.dirname, "fixtures/page-readers");

type Class =
  | "access-source"
  | "after-authorize"
  | "after-guard"
  | "fragment"
  | "not-page-data"
  | "oversight"
  | "own-rows"
  | "per-recipient"
  | "public"
  | "signed"
  | "system"
  | "writer";

const ALLOWED: Readonly<Record<string, readonly [Class, string]>> = {
  // ---- the folders model (#1499): the access resolution and the share readers
  "auth/authz.ts:accessQuery": [
    "access-source",
    "the one statement authorize() reads: page, space, the caller's share, merged level inputs; it returns the Access that Authorized<A> brands",
  ],
  "auth/authz.ts:sharedIds": [
    "fragment",
    "the page-row half of listFilterSql, inside the guarded list statement",
  ],
  "auth/folders.ts:readFolder": [
    "access-source",
    "reads one folder's row for its level (rule 10) and names nothing of a page; a sealed folder answers no one but its owner",
  ],
  "auth/folders.ts:ancestorLevelsQuery": [
    "access-source",
    "the ancestors' levels for the visible trail (rule 10); built beside accessQuery and run in the same D1 batch (inheritedShares)",
  ],
  "auth/grants.ts:WALK": [
    "fragment",
    "the closure walk every merged-grant fragment composes; no words",
  ],
  "auth/grants.ts:folderSharedIdsSql": [
    "fragment",
    "the folder half of listFilterSql: yields page ids inside the guarded list statement",
  ],
  "auth/grants.ts:FOLDER_ROW_HELD": [
    "fragment",
    "existence only (does an address hold a live folder row); no words",
  ],
  "auth/grants.ts:NOT_SEALED_PAGE": [
    "fragment",
    "the sealed rule for the grant fragments; existence only",
  ],
  "auth/grants.ts:HOLDS_LIVE_GRANT": [
    "fragment",
    "existence only: the guest rules' held-grant test; no words",
  ],
  "auth/grants.ts:HOLDS_GRANT_ANY_PAGE": [
    "fragment",
    "existence only: the guest lapse rule's held-grant test; no words",
  ],
  "auth/grants.ts:anyOutsideGrantRaw": [
    "fragment",
    "existence only: an outside grant for the default-role rule; no words",
  ],
  "auth/grants.ts:distinctGranteeCountSql": [
    "fragment",
    "a count of distinct grantees (no addresses): a number inside a guarded statement",
  ],
  "auth/grants.ts:ABOVE_VIEWER_GRANTS": [
    "fragment",
    "the guest-share notice's grant list; embedded in notices statements that carry readsSharesSql and the sealed rule",
  ],
  "auth/grants.ts:pageGranteesRaw": [
    "fragment",
    "the page's grantees as a subquery of a guest check (existence); embedded, no words",
  ],
  "auth/sealed.ts:sealedSql": [
    "fragment",
    "the sealed rule itself: reads folders.kind for one page; no words",
  ],
  "auth/sealed.ts:notSealedPageSql": [
    "fragment",
    "the sealed rule for lists; reads the set of sealed folder ids, no words",
  ],
  "auth/sealed.ts:notSealedRaw": [
    "fragment",
    "the sealed rule for raw SQL; no words",
  ],
  "auth/sealed.ts:sealedRaw": [
    "fragment",
    "the sealed rule for raw SQL; no words",
  ],
  "onboarding/untouched.ts:untouchedWelcomeSql": [
    "fragment",
    "existence only: has any share touched the seeded Welcome; embedded in counts, no words",
  ],
  "services/artifacts.ts:sharedByName": [
    "after-guard",
    "called by getSummary only after accessLevel passed; names the sharer to a guest who holds that share, folder row as the fallback",
  ],
  "services/artifacts.ts:inTrashedFolder": [
    "writer",
    "undelete's check after authorize(undelete): a boolean about the page's own folder",
  ],
  "services/artifacts.ts:undelete": [
    "writer",
    "restores after authorize(undelete); reads the page's own folder state",
  ],
  "services/audit.ts:buildFilterWhere": [
    "oversight",
    "the audit reader: rows about a sealed page are excluded in VALID_EVENT_SQL; the share filter reads shares to match a logged share row by id",
  ],
  "services/email-move.ts:COPY_SHARES": [
    "system",
    "an address change re-keys the address's own rows; emits nothing",
  ],
  "services/email-move.ts:COPY_ROWS": [
    "system",
    "an address change re-keys the address's own folder rows; emits nothing",
  ],
  "services/email-move.ts:moveUserEmail": [
    "system",
    "an address change re-keys and deletes the address's own rows; emits nothing",
  ],
  "services/members.ts:removeMember": [
    "writer",
    "closes the removed member's sockets over their page shares; accessLevel rechecks every read",
  ],
  "services/members.ts:purgeSealed": [
    "writer",
    "member erase, after the erase claim: purges the erased person's sealed pages and folders; emits nothing",
  ],
  "services/notices.ts:ownerGrants": [
    "fragment",
    "the owner's guest-share list, embedded in myGuestShares and GUEST_SHARE statements that carry readsSharesSql; sealed pages excluded",
  ],
  "services/shares.ts:inheritedShares": [
    "after-authorize",
    "one D1 batch: accessQuery (the sharing caller's Access, 404 unless the owner or manager can share), then the ancestors' grants and levels, all single-snapshot; the source folder is named only when the viewer can open it",
  ],
  "services/shares.ts:listShares": [
    "after-authorize",
    "after ownerOnly (authorize share); lists the page's own rows",
  ],
  "services/shares.ts:SAME_SHARE": [
    "writer",
    "putShare's no-change test on the page's own row, after authorize(share)",
  ],
  "services/shares.ts:putShare": [
    "writer",
    "writes the page's own share row after authorize(share)",
  ],
  // ---- fragments: SQL pieces composed into a statement that carries levelSql + listFilterSql
  "services/artifacts.ts:listQuery": [
    "fragment",
    "the asks-for-you subqueries are built as consts and sit inside the one list statement that carries levelSql and listFilterSql",
  ],
  "services/artifacts.ts:lastPublisherSql": [
    "fragment",
    "a correlated subquery embedded in list, trash and search statements that carry the guard",
  ],
  "services/artifacts.ts:agentCandidateSql": [
    "fragment",
    "an agent-filter subquery embedded in the guarded list statement",
  ],
  "services/artifacts.ts:agentViaSql": [
    "fragment",
    "an agent-filter subquery embedded in the guarded list statement",
  ],
  "services/artifacts.ts:artifactFilterConditions": [
    "fragment",
    "filter conditions embedded in the guarded list statement",
  ],
  // ---- writers / system jobs: no caller, nothing is emitted
  "services/artifacts.ts:publish": [
    "writer",
    "writes a version after authorize(publish); the read is its own version number",
  ],
  "services/artifacts.ts:restoreVersion": [
    "writer",
    "copies a version after authorize(restore)",
  ],
  "services/artifacts.ts:sweepSql": [
    "system",
    "the purge cron's statement; no caller",
  ],
  "billing/caps.ts:STORED_BYTES": [
    "not-page-data",
    "byte sums for the storage cap",
  ],
  "billing/creators.ts:creatorStmt": [
    "not-page-data",
    "creator counts for billing",
  ],
  "docs/room.ts:restore": [
    "system",
    "the doc room restores its own saved state; no caller",
  ],
  "docs/room.ts:read": [
    "system",
    "the doc room reads its own files; the socket was authorized at connect and the revoke outbox bounds it",
  ],
  "docs/room.ts:currentSaved": [
    "system",
    "the doc room reads its own saved version",
  ],
  "docs/versions.ts:writeDocVersion": [
    "system",
    "the doc room's version save, after the socket check",
  ],
  "services/agent-usage.ts:countVersionStmt": [
    "not-page-data",
    "agent usage counters",
  ],
  "services/analytics.ts:claimMemberFirst": [
    "not-page-data",
    "activation events to PostHog: names an event, never a title",
  ],
  "services/search.ts:indexVersionOrThrow": ["system", "FTS indexing job"],
  "services/search.ts:seedSearchStmt": ["system", "FTS indexing job"],
  "services/search.ts:syncTitleStmt": ["system", "FTS indexing job"],
  "services/search.ts:putExtractedText": ["system", "FTS indexing job"],
  "services/thumbs.ts:writeThumbnail": ["system", "thumbnail writer"],
  "services/thumbs.ts:imageThumbnail": [
    "system",
    "thumbnail capture of an image the page owns",
  ],
  "services/thumbs.ts:captureThumbnail": [
    "system",
    "thumbnail capture, behind a MAC'd capture token",
  ],
  "services/uploads.ts:putUpload": [
    "writer",
    "signed PUT of an upload this user reserved (signature, not a page grant)",
  ],
  "services/manifest.ts:planEdits": [
    "writer",
    "publish with edits, after authorize(publish)",
  ],
  "services/manifest.ts:checkUploadedEntry": [
    "writer",
    "publish, after authorize(publish)",
  ],
  "services/members.ts:ERASE_WIPES": [
    "writer",
    "member erase deletes held requests; emits nothing",
  ],
  "services/user-word-recall.ts:embedUserWords": [
    "system",
    "embedding job over the member's own words",
  ],
  "services/comment-anchor.ts:verifyQuote": [
    "writer",
    "checks a quote inside an authorized comment write",
  ],
  "services/comment-anchor.ts:versionFormat": [
    "writer",
    "inside an authorized comment write",
  ],
  "services/comment-anchor.ts:versionEntryHash": [
    "writer",
    "inside an authorized comment write",
  ],
  "services/comment-element.ts:resolveElement": [
    "writer",
    "inside an authorized comment write",
  ],
  "services/comment-pictures.ts:reservePicture": [
    "writer",
    "picture reservation, after authorize(comments.write)",
  ],
  "services/comment-pictures.ts:deleteWhere": ["writer", "deletes pictures"],
  "services/inbox-later.ts:laterRows": [
    "own-rows",
    "the caller's own Later rows: ids and times",
  ],
  "services/inbox-later.ts:sweepInboxLater": ["system", "the Later sweep cron"],
  "services/asks.ts:askRows": [
    "writer",
    "the asks index reconcile, run inside an authorized comments.read",
  ],
  "services/first-comment-scan.ts:readPageFirsts": [
    "system",
    "first-comment backfill over a page's authors; emits times only",
  ],
  "bus/hub.ts:listRoleProposals": [
    "own-rows",
    "the member's own role follows in their own hub",
  ],
  "bus/hub.ts:run": [
    "own-rows",
    "the member's own role follows in their own hub",
  ],
  "bus/roles.ts:foldAutoRoleInto": [
    "own-rows",
    "the member's own role follows",
  ],
  "services/push.ts:recipients": [
    "writer",
    "push queue read of who to notify; payload is read and guarded at send (stillWanted)",
  ],
  "services/push.ts:pendingInsert": ["writer", "push queue writer"],
  "services/push.ts:deliverMemberPush": [
    "writer",
    "claims queued rows; stillWanted guards the words at send",
  ],
  "services/push.ts:returningItem": [
    "writer",
    "queues a Later return; stillWanted guards the words at send",
  ],
  "services/push.ts:queueLaterReturns": [
    "writer",
    "queues Later returns; stillWanted guards the words at send",
  ],
  // ---- own rows: keyed on the caller, ids they wrote or were given
  "services/agent-requests.ts:listListens": [
    "own-rows",
    "the owner's own entries; the page title and space name are guarded (readableTitles, spaceNamed) #3892",
  ],
  "services/agent-requests.ts:ownEntry": [
    "own-rows",
    "the owner's own entry by id",
  ],
  "services/agent-requests.ts:addListens": [
    "own-rows",
    "the owner's own entries; the title comes from the access check",
  ],
  "services/agent-requests.ts:listensTo": [
    "system",
    "a delivery decision (boolean); the sender's access is checked in the next line",
  ],
  "services/agent-requests.ts:SPACE_COVER_COUNT_SQL": [
    "fragment",
    "counts only (no words): run by spaceWithCover after spaceOf's role check, and it skips sealed pages (notSealedSql)",
  ],
  "services/agent-requests.ts:SPACE_COVERS": [
    "fragment",
    "a condition inside listensTo's statement",
  ],
  "services/agent-requests.ts:requestOf": [
    "own-rows",
    "the receiver's own held request by id",
  ],
  "services/agent-requests.ts:heldAfterEdit": [
    "writer",
    "re-holds after an edit; no emission",
  ],
  "services/agent-requests.ts:reconcileTargets": [
    "writer",
    "reconciles held items",
  ],
  "services/agent-requests.ts:reconcileHeld": [
    "writer",
    "reconciles held items",
  ],
  "services/agent-requests.ts:recordHoldsOnce": [
    "writer",
    "records holds at delivery",
  ],
  "services/agent-requests.ts:itemOf": [
    "after-guard",
    "reads a held comment for an item of a request listHeld selected under pageCanQuery",
  ],
  "services/agent-requests.ts:listHeld": [
    "after-guard",
    "the items statement is keyed by request ids that came from the guarded requests statement in the same call",
  ],
  "services/agent-requests.ts:allow": [
    "writer",
    "the receiver's allow, after receiverCanOpen",
  ],
  "services/agent-requests.ts:lapseHeld": ["writer", "lapses held items"],
  "services/inbox-mutes.ts:listMutes": [
    "own-rows",
    "the caller's own mutes; titles are read under listFilterSql",
  ],
  "services/inbox-mutes.ts:addMute": [
    "writer",
    "mute writer, after access checks",
  ],
  "services/inbox-mutes.ts:mutedSet": ["own-rows", "the caller's own mute ids"],
  "services/follows.ts:FOLLOW": ["writer", "follow writer, after accessLevel"],
  "services/follows.ts:FOLLOW_ROW": ["own-rows", "the agent's own follow row"],
  "services/follows.ts:moveFollows": [
    "own-rows",
    "copies the member's own follow rows between their own addresses; carried pages pass pageCanQuery",
  ],
  "services/follows.ts:pruneDeadFollows": [
    "writer",
    "deletes the member's own follows",
  ],
  "services/follows.ts:publisherAgentOf": [
    "per-recipient",
    "fan-out: checked with accessLevel per follower at send",
  ],
  "services/follows.ts:fanOut": [
    "per-recipient",
    "fan-out: accessLevel per follower at send",
  ],
  "services/github.ts:INSERT_GITHUB_FOLLOW": [
    "writer",
    "GitHub follow writer (not a page)",
  ],
  "services/comment-agents.ts:agentRoster": [
    "after-authorize",
    "the roster of a page the caller was authorized on, after accessLevel per follower",
  ],
  "services/bus.ts:transferCountsFor": [
    "own-rows",
    "counts of the member's own agents' asks; the pages count passes pageCanQuery",
  ],
  "services/inbox-items.ts:deliverSharedMentions": [
    "per-recipient",
    "accessLevels per recipient before an item is written",
  ],
  "services/inbox-items.ts:recordCommentItems": [
    "per-recipient",
    "accessLevels per recipient before an item is written",
  ],
  "services/inbox-items.ts:forgetCommentItems": [
    "writer",
    "deletes inbox items",
  ],
  "services/inbox-items.ts:recordDecisionItems": [
    "per-recipient",
    "accessLevels per recipient before an item is written",
  ],
  // ---- after authorize in the same call (REST and MCP handlers authorize first)
  "services/comments.ts:threadViews": [
    "after-authorize",
    "called by listComments/listThread/addThread after authorize; reads thread participants for masking",
  ],
  "services/comments.ts:withRequestFacts": [
    "after-authorize",
    "held-request facts for a thread the viewer was authorized on",
  ],
  "services/comments.ts:repairAsks": ["writer", "asks index repair"],
  "services/comments.ts:pagePublisher": [
    "after-authorize",
    "the publisher's roster entry, shown only after accessLevel of the publisher",
  ],
  "services/comments.ts:deliver": [
    "writer",
    "comment delivery to agents (per-recipient accessLevel)",
  ],
  "services/comments.ts:askingAddress": ["writer", "who asked, for delivery"],
  "services/comments.ts:threadReply": [
    "writer",
    "reply delivery after authorize(comments.write)",
  ],
  "services/comments.ts:storedAsk": [
    "writer",
    "an ask write path after authorize",
  ],
  "services/comments.ts:ownThreadAgentIdentity": [
    "after-authorize",
    "the member's own agent in a thread they can read (accessLevel just before)",
  ],
  "services/comments.ts:askComment": [
    "writer",
    "an ask write path after authorize",
  ],
  "services/comments.ts:setStatus": [
    "writer",
    "resolve and reopen, after authorize(comments.write)",
  ],
  "services/comments.ts:setThreadAgent": [
    "writer",
    "agent removal, after the owner check",
  ],
  "services/comments.ts:withdrawHeldFor": ["writer", "withdraws held notices"],
  "services/comments.ts:editComment": [
    "writer",
    "edit, after authorize(comments.write)",
  ],
  "services/comments.ts:noteMentionActivity": [
    "writer",
    "mention bookkeeping after a write",
  ],
  "services/comment-email.ts:recipients": [
    "per-recipient",
    "who to email; each recipient gets accessLevel before any title or excerpt",
  ],
  "services/comment-pictures.ts:picturesOf": [
    "after-authorize",
    "pictures of comment ids from a thread view built after authorize(comments.read)",
  ],
  "services/inbox.ts:tellAsker": [
    "after-guard",
    "the ids statement carries pageCanQuery; the thread read follows it in the same call",
  ],
  "services/mention-candidates.ts:defaultCandidateOrder": [
    "after-authorize",
    "orders candidates by a thread's authors, after authorize(comments.write)",
  ],
  "services/copy.ts:copyArtifact": [
    "after-authorize",
    "copies a page after authorize(copy): the copier may read the source",
  ],
  "services/copy.ts:copyComments": [
    "after-authorize",
    "copies threads after authorize(copy)",
  ],
  "services/chat.ts:getChatPicture": [
    "after-authorize",
    "authorize + chatOn run first in the same request; inventory row 72 accepts the gap",
  ],
  "services/chat.ts:listChat": [
    "after-authorize",
    "authorize + chatOn run first in the same request; inventory row 72 accepts the gap",
  ],
  "services/chat.ts:chatAgentOf": [
    "system",
    "the owner's chat agent, after a post's check",
  ],
  "services/chat.ts:deliverUnanswered": [
    "system",
    "delivers unanswered owner messages to the picked agent",
  ],
  "services/chat.ts:insertMessage": ["writer", "chat write after authorize"],
  "services/ask-slots.ts:slotsOfPage": [
    "after-authorize",
    "the route authorizes the page first; the 5 s slot cache is the contract's bound",
  ],
  "services/ask-slots.ts:placeAskSlot": [
    "writer",
    "slot write after authorize on both pages",
  ],
  "services/ask-slots-cache.ts:assertSlotAvailable": [
    "writer",
    "slot write check",
  ],
  "routes/artifacts.ts:mountArtifacts": [
    "after-authorize",
    "content mint: authorize(content.mint) runs first; the versions row is immutable",
  ],
  // ---- oversight: admins by org permission (#2458)
  "services/audit.ts:enrichEvents": [
    "oversight",
    "admin audit shows titles and ask option labels of private pages by decision #2458",
  ],
  // ---- public surfaces and signed URLs (rule 12, #3818)
  "content/app.ts:load": [
    "signed",
    "signed content URL: decided at mint, valid 600 s by design (#3818); public files use isPubliclyServable",
  ],
  "content/app.ts:serveFile": [
    "signed",
    "signed content URL: decided at mint, valid 600 s by design (#3818)",
  ],
  "site/app.ts:serveFile": [
    "public",
    "bytes of a version liveVersion just read under publicServableRaw",
  ],
  "site/hub-data.ts:pageMarkdown": [
    "public",
    "bytes of a version versionFiles read under publicServableRaw",
  ],
  "site/hub.ts:themeText": [
    "public",
    "bytes of a hub file after the live check in this request",
  ],
  "site/hub.ts:serveEntry": [
    "public",
    "bytes of a hub file after the live check in this request",
  ],
  // ---- copy: R2 and the doc room, read for a copier authorized to copy
};

const key = (h: Hit) => `${h.file}:${h.unit}`;
const unguarded = (hits: Hit[]) => hits.filter((h) => !h.guarded);

describe("page readers lint", () => {
  const hits = scanReaders(SRC);

  it("every read of page-linked data is guarded or listed with a reason", () => {
    const loose = [...new Set(unguarded(hits).map(key))].filter(
      (k) => !(k in ALLOWED),
    );
    expect(loose).toEqual([]);
  });

  it("no ALLOWED entry is stale", () => {
    const live = new Set(unguarded(hits).map(key));
    expect(Object.keys(ALLOWED).filter((k) => !live.has(k))).toEqual([]);
  });

  it("every entry has a class and a reason", () => {
    for (const [k, v] of Object.entries(ALLOWED)) {
      expect(v[0], k).toBeTruthy();
      expect(v[1].length, k).toBeGreaterThan(15);
    }
  });

  it("the scan sees the whole surface (guarded and listed sites)", () => {
    expect(hits.length).toBeGreaterThan(60);
    expect(hits.filter((h) => h.guarded).length).toBeGreaterThan(20);
    for (const kind of ["sql", "store"] as const)
      expect(hits.some((h) => h.kind === kind)).toBe(true);
  });
});

describe("page readers lint: the scan catches a bad reader", () => {
  const bad = scanReaders(FIXTURES).filter((h) => h.file === "bad.ts");
  it("reports each unguarded form", () => {
    const by = Object.fromEntries(unguarded(bad).map((h) => [h.unit, h.what]));
    expect(by).toMatchObject({
      rawInbox: "inbox_items",
      listensTitle: "artifacts.title",
      drizzleAsks: "artifactAsks",
      drizzleTitle: "artifacts.title",
      threadRead: ".commentsList",
      roomRead: ".markdown",
      fileRead: "FILES.get",
    });
  });
  it("passes a guarded statement and an Access-taking wrapper", () => {
    const good = scanReaders(FIXTURES).filter((h) => h.file === "good.ts");
    expect(good.length).toBeGreaterThanOrEqual(5);
    expect(unguarded(good)).toEqual([]);
  });
});
