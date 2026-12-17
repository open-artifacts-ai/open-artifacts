import { readdirSync, readFileSync } from "node:fs";
import { join, posix, relative, sep } from "node:path";
import ts from "typescript";
import { describe, expect, it } from "vitest";

// P3 T7: every function that shrinks someone's access must also close the
// live sockets that access opened, through a revokedAt guard:
// - "user": the function calls revokeUserLive (UserPresence: every socket the
//   user holds, on every artifact; accepts authorized before revokedAt are
//   refused).
// - "artifact": the change is one artifact's, for possibly many actors; the
//   function calls closeRuntimeSockets, which records the change time in that
//   artifact's DO (accepts authorized before it are refused) and closes every
//   socket on it. Revoking each affected user would close their sockets on
//   unrelated artifacts too.
// A unit counts as access-shrinking when its code (comments stripped)
// matches SHRINK below. Units are the outermost functions wherever they sit
// (top level, inside blocks, object literals or call arguments) and each
// class method; a nested function counts toward the unit that contains it.
// A new one fails this test until it is listed here with its guard.

const SRC = join(import.meta.dirname, "../../src");

type Guard = "user" | "artifact" | "outbox";
const REGISTRY: Readonly<Record<string, Guard>> = {
  // Removes the user (soft, every install): every socket they hold closes
  // through setUserStatus ("user" below); its own guard is the
  // belt-and-braces close of the artifacts shared with them.
  "services/members.ts:removeMember": "artifact",
  // Parity 1 restore: removed -> active bumps session_epoch (sessions minted
  // before end) and moves status_changed_at (grants issued before stay
  // refused); their presence is revoked again, belt and braces.
  "services/members.ts:restoreMember": "user",
  // Directory sync's revive: the same rules, and the group restriction it
  // recomputes can raise a cap; their presence is revoked after the batch.
  "services/members.ts:reviveFromSync": "user",
  // #1204 erase: PATs, grants and memberships deleted on a removed row; its
  // presence is revoked again after the batch, belt and braces.
  "services/members.ts:eraseMember": "user",
  // Suspend or remove (P3 T6): PATs, grants and sessions revoked.
  "services/members.ts:setUserStatus": "user",
  // A role change ends their sessions; sockets were authorized under the old role.
  "services/members.ts:patchMember": "user",
  // #2590: turning outside sharing off bumps share-made guests' session_epoch
  // (ending their sessions) and closes their live sockets (revokeUsersLive).
  "services/members.ts:patchSettings": "user",
  // A guest's last share went: the guest is deactivated.
  "services/shares.ts:removeGuestIfUnshared": "user",
  // owner_only identity reset: sessions, PATs and grants revoked.
  "services/identity.ts:resetIdentity": "user",
  // #3087 slice 7: removing a sign-in method bumps session_epoch and closes live sockets.
  "services/identity.ts:removeSignInMethod": "user",
  // One share on one artifact: the artifact guard covers the race precisely;
  // the guest case is removeGuestIfUnshared above.
  "services/shares.ts:deleteShare": "artifact",
  // A share's role write: a downgrade to viewer closes the artifact's sockets.
  "services/shares.ts:putShare": "artifact",
  // Visibility or capability narrowing affects every viewer of the artifact.
  "services/artifacts.ts:patch": "artifact",
  "page-reads/version-writes.ts:publishNative": "artifact",
  "services/artifacts.ts:softDelete": "artifact",
  // P3 T9 spaces API. A member's manual row lowered, a frozen override or a
  // self-add below the current role: that user.
  "services/spaces.ts:putSpaceMember": "user",
  "services/spaces.ts:deleteSpaceMember": "user",
  "services/spaces.ts:selfAddSpace": "user",
  // A per-space or Every-space mapping lowered or removed: the group's
  // members (revokeUsersLive, pages of 50).
  "services/spaces.ts:putSpaceMapping": "user",
  "services/spaces.ts:deleteSpaceMapping": "user",
  "services/spaces.ts:putOrgMapping": "user",
  "services/spaces.ts:deleteOrgMapping": "user",
  // allMembersRole lowered or removed: every member it reached.
  "services/spaces.ts:patchSpace": "user",
  // Restricted flag or group set: the user, or the group's members.
  "services/spaces.ts:setMemberRestricted": "user",
  "services/spaces.ts:putRestrictedGroup": "user",
  // P3 T10. A move: the source space's members, and public viewers when it
  // becomes team, lose this one artifact.
  "services/spaces.ts:moveArtifact": "artifact",
  // A single transfer narrows the former owner to editor on this one
  // artifact: the artifact guard, not their sockets everywhere.
  "services/spaces.ts:transferArtifact": "artifact",
  // A departed transfer narrows the (inactive) former owner on up to a page
  // of artifacts: their presence again, plus the artifacts made team.
  "services/spaces.ts:transferPersonal": "user",
  // P3 T13/T14 DirectorySync: a synced group's diff removes members (their
  // Every-space and mapped roles are read through directory_members), drops
  // or lowers synced space roles and caps the newly restricted: the
  // narrowed and capped users.
  "directory/apply.ts:applyChunk": "user",
  // P3 T14: a directory deletion (or a recycled address): removed, its
  // address's shares and every membership gone.
  "directory/apply.ts:deleteUser": "user",
  // P3 T15: sync back after a freeze undoes frozen edits (a manager
  // override lowered, a restore below the override): the users whose role
  // dropped.
  "directory/thaw.ts:thawFrozenEdits": "user",
  // P3 T18: entering customer_mismatch denies every synced user (getUser and
  // the content load): their sockets close.
  "directory/sync.ts:SyncEngine.mismatch": "user",
  // P2.5 #16: a confirm that swaps in another Workspace suspends and
  // unbinds the previous one's users (sessions, PATs and grants end).
  "directory/retire.ts:retireTenant": "user",
  // P2.5 #5: the reconcile's full restricted_sync recompute caps whoever a
  // restricted group now holds.
  "directory/sync.ts:SyncEngine.recomputeRestricted": "user",
  // Hosted billing: a tier answer that locks the instance (free or
  // read-only) caps everyone but the org owner: their sockets close.
  "billing/store.ts:storePlan": "user",
  // #2458: revoking a PAT (it may hold sockets as its user): the user's
  // presence closes after the revoke and its audit row commit.
  "routes/tokens.ts:mountTokens": "user",
  // P3 T17 (test builds only): the session hook may lower the user's manual
  // space row.
  "test-hooks/index.ts:grantSpaces": "user",
  // #1499 folders. A folder trash takes every live page below it out of
  // everyone's reach: the batch writes the pages to revoke_outbox first and
  // the drain closes them (withRevokeDrain).
  "page-reads/folders-lifecycle.ts:trashFolder": "outbox",
  // The purge of trashed folders removes their share rows and closure; it
  // captures the row grantees first and drains.
  "page-reads/folders-lifecycle.ts:purgeFolderIds": "outbox",
  // #1499 PR 4: folder sharing and same-space moves write revoke_outbox before
  // mutating share_rows, folders.parent_id, folder_paths or artifacts.folder_id.
  "page-reads/folder-shares.ts:putFolderShare": "outbox",
  "page-reads/folder-shares.ts:deleteFolderShare": "outbox",
  "page-reads/folder-move.ts:moveFolder": "outbox",
  "page-reads/folder-move.ts:commitBulkFolderMove": "outbox",
  "page-reads/folder-move.ts:moveArtifactFolder": "outbox",
  // #1499 PR 5: folder merge and undo-merge write revoke_outbox before
  // mutating share_rows, folders.parent_id/deleted_at, folder_paths or artifacts.folder_id.
  "page-reads/folder-merge.ts:mergeFolder": "outbox",
  "page-reads/folder-merge.ts:undoMergeFolder": "outbox",
};

/**
 * Units that match a marker but only ever widen access, so no socket needs
 * to close. Each entry says why; a stale entry fails the test below.
 */
const WIDENS: Readonly<Record<string, string>> = {
  "auth/xshare.ts:sharingMember":
    "a read of the active local member's restriction flags",
  "page-reads/xshare.ts:liveGrant":
    "a read of restrictions on the existing grant and sender",
  "services/xshare-in.ts:receiveNote":
    "remote display role only, no sockets or local permissions. Each file needs a fresh grant from the source",
  // #2520: the invite box's preview reads whether the address belongs to a
  // removed person (status = 'removed' in a select); it writes nothing.
  "services/login.ts:reachFor": "a read: the removed-address preview",
  // Sign-in: the role is computed in SQL from the row's current role (guest
  // becomes member, every other role kept), or owner for OWNER_EMAIL while
  // no owner exists. It never writes back an earlier read, so it can't undo
  // a racing demotion.
  "services/users.ts:upsertOnLogin":
    "bootstraps an owner only when no active owner exists",
  "services/identity.ts:touch": "login promotion from the current role only",
  // Removing a restricted group only lifts caps (restricted_sync recomputed
  // from the groups that remain).
  "services/spaces.ts:deleteRestrictedGroup": "lifts a restriction only",
  // P3 T14: every address change (sign-in drift, sync) re-keys the person's shares to it (the
  // higher role on a conflict): their access stays or widens.
  "services/email-move.ts:moveUserEmail": "shares follow the person, max role",
  // P2.5 #17: the reconcile drops directory_members rows of groups that are
  // no longer targets; no mapping or restriction reads them.
  "directory/sync.ts:SyncEngine.targets": "rows nothing reads for access",
  // P2.5 #17: a deleted space's groups that nothing else targets lose their
  // directory_members rows (its own rows and mappings go by cascade).
  "services/spaces.ts:deleteSpace": "rows nothing reads for access",
  // #1499: member erase deletes a person's sealed folders. A sealed folder
  // takes no share row (the writers refuse it), so the delete closes no one.
  "page-reads/sealed.ts:purgeSealed": "sealed folders hold no share rows",
  // #4591: the UPDATE itself requires no previous folder and rejects
  // shared destinations. No inherited grant can be lost.
  "page-reads/folder-project-links.ts:backfillProjectLink":
    "unfiled pages only, same personal space, direct shares unchanged",
  // P3 T10: the transfer successor predicate reads restricted_* (no write).
  "services/spaces.ts:SUCCESSOR": "a read: the successor predicate",
  // #1499 PR 4: read-only SQL fragments that inspect user status/restrictions
  // in WHERE/SELECT clauses (never write users).
  "page-reads/confirm-effect.ts:folderShareEffectSql":
    "a read: computes preview/commit effect in SELECT",
  "page-reads/folder-move.ts:moveRightFrag":
    "a read: in-SQL move authority predicate",
  "page-reads/folder-shares.ts:shareRightFrag":
    "a read: in-SQL share authority predicate",
  "page-reads/confirm-effect.ts:SPACE_RANK_EXPR":
    "a read: in-SQL effective space role rank for effect computation",
  "page-reads/confirm-effect.ts:SENDER_CAN_EDIT_EXPR":
    "a read: in-SQL sender edit capability for delivery effect computation",
  // #1291: an agent's self-reported bus status (working, idle...), a column
  // of the BusHub's own agents table, never a member's status.
  "bus/status.ts:set": "a bus agent's self-reported status, not access",
  // #1291: a machine's first connect reads status, role and restricted_* in
  // its WHERE (the canConnect floor) and writes only last_used_at.
  "bus/routes.ts:connect": "a read: the first-use check's canConnect floor",
  // #1372: a role proposal's own status column (pending, applied, refused,
  // expired) in the BusHub, never a member's status.
  "bus/role-proposals.ts:expireProposals":
    "a role proposal's status, not access",
  "bus/role-proposals.ts:decideStored": "a role proposal's status, not access",
  "bus/role-proposals.ts:refuseFreedRoleProposals":
    "settles pending name proposals for a freed bus role",
  "bus/role-proposals.ts:closeStalePendingProposals":
    "refuses stale pending role proposals on read, not access",
  "bus/roles.ts:putRole": "marks a completed handover proposal applied",
  "bus/roles.ts:closeStaleProposalsForRole":
    "refuses pending role proposals invalidated by a role change",
  // #682: a comment thread's own status column (open, resolved) in the
  // artifact's DO, never a member's status.
  "runtime/do.ts:ArtifactRuntime.commentsStatus":
    "a comment thread's status, not access",
  // #1567: a link proposal's own status column in the BusHub, likewise.
  "bus/link-proposals.ts:expireLinkProposals":
    "a link proposal's status, not access",
  "bus/link-proposals.ts:decideLinkProposal":
    "a link proposal's status, not access",
  // #1403: a revoked credential's or machine's pending proposals expire.
  // They hold no socket: the revoke itself closed the machine's, and a PAT
  // or grant opens none on a hub (only a confirm link, which this kills).
  "bus/link-proposals.ts:expireLinkProposalsOfMachine":
    "a link proposal's status, not access",
  "bus/role-proposals.ts:expireByCredential":
    "a role proposal's status, not access",
  // #1346: a reach proposal's own status column in the BusHub, likewise; a
  // revoked machine's pending ones expire (it holds no socket, as above).
  "bus/reach-proposals.ts:expireReachProposals":
    "a reach proposal's status, not access",
  "bus/reach-proposals.ts:decideReachProposal":
    "a reach proposal's status, not access",
  "bus/reach-proposals.ts:expireReachProposalsOfMachine":
    "a reach proposal's status, not access",
  // #2619: GitHub repository visibility (never an artifact DO runtime socket).
  "services/github.ts:patchGithubRepo":
    "updates github_repos visibility and prunes follows (never opens artifact runtime sockets)",
  // #1499: the folder write right, as SQL: it reads the actor's status and
  // restriction columns (live, in the commit) and writes nothing.
  "page-reads/folders-lifecycle.ts:rightFrag":
    "a read: the actor's live eligibility",
  // #1499: a restore brings a folder and the rows taken with it back; nothing
  // is lost. (Only a restore and the publish of a new page may be listed here.)
  "page-reads/folders-lifecycle.ts:restoreFolder":
    "a restore brings access back",
  // #1499 PR 5: read-only SQL fragment that inspects actor status/restrictions
  // in WHERE/SELECT clauses (never writes users).
  "page-reads/folder-merge.ts:mergeRightFrag":
    "a read: in-SQL merge authority predicate",
  // #1499 PR 5: pure statement builder (never executes); its callers
  // (trashFolder, mergeFolder) run its statements (LAPSE_CAPTURE first) inside withRevokeDrain.
  "page-reads/folders-lifecycle.ts:guestLapseStmts":
    "statement builder only; callers trashFolder and mergeFolder execute it inside withRevokeDrain",
  // Fixed pure constructors only; execution remains in the private original
  // or bounded maintenance consumer. The AST assertion forbids DB/SDK work
  // in this module, so this classification cannot hide an executing producer.
  "mcp/oauth-refresh-sql.ts:refreshJoinStatements":
    "pure SQL constructor; private original runtime owns execution",
  "mcp/oauth-refresh-sql.ts:refreshAdmissionStatements":
    "pure SQL constructor; private original runtime owns execution",
  // Same per-key OAuth store primitive as TOMBSTONE_KEYS, now atomically
  // retaining its own exact Pin/group/root/ref. It does not narrow users,
  // PATs, artifact or bus rights and must never grow a generic mutation path.
  // The dedicated boundary assertion below keeps all writes in its two tables.
  "mcp/oauth-refresh-invalidation.ts:invalidatePinnedGrant":
    "canonical fixed-grant delete primitive; exact retained ownership and monotonic negative fences",
  // #3788: the pass-it-on picker's all_members_role scan reads restricted_* in
  // its WHERE clause so restricted members don't crowd out eligible editors;
  // it writes nothing (getUsers/accessLevels still authorize every candidate).
  "services/pass-roster.ts:passRoster":
    "a read: filters restricted members from the all-members candidate scan",
  // #4005, #4143: e-signing request/party workflow status columns, never user/artifact access.
  "page-reads/inline-edit.ts:buildSignatureRequestCreateStmts":
    "updates superseded signature request status, not access",
  "esigning/service.ts:signSignatureRequest":
    "updates signature party/request status on sign, not access",
  "esigning/service.ts:declineSignatureRequest":
    "updates signature party/request status on decline, not access",
  "esigning/service.ts:withdrawSignatureRequest":
    "updates signature request status on withdraw, not access",
  // #4730: these helpers only transition Ask workflow state. A move
  // still runs the guarded folder mutation and revocation outbox.
  "db/ask-effects.ts:expireEffects": "expires pending confirmations",
  "db/ask-effects.ts:saveEffectResult": "records an immutable answer receipt",
  "db/system-asks.ts:finishSystemAnswer":
    "releases a reservation or records a system Ask receipt",
  // #1499: MCP folder move confirmation card workflow status, never user/artifact access.
  "page-reads/folder-move-confirm.ts:markFolderMoveConfirmStatus":
    "updates folder move confirmation card status, not access",
  "page-reads/folder-move-confirm.ts:cancelFolderMoveConfirm":
    "updates folder move confirmation card status on cancel, not access",
  // #1218: always-on memory proposal confirmation card workflow status, never user/artifact access.
  "page-reads/memory-always-on.ts:recordMemoryAlwaysOnProposal":
    "updates superseded always-on memory proposal status, not access",
  "page-reads/memory-always-on.ts:confirmMemoryAlwaysOnProposal":
    "updates confirmed always-on memory proposal status, not access",
  "page-reads/memory-always-on.ts:rejectMemoryAlwaysOnProposal":
    "updates rejected always-on memory proposal status, not access",
  "page-reads/memory-always-on.ts:discardMemoryAlwaysOnProposal":
    "updates discarded always-on memory proposal status (softDelete/restoreVersion handles artifact revocation)",
  "page-reads/memory.ts:buildMemoryMetaStmts":
    "updates rejected always-on memory proposal status on edit/demote, not access",
  "page-reads/memory.ts:clearMemoryAlwaysOnStmts":
    "updates rejected always-on memory proposal status on dashboard rename/restore, not access",
  "page-reads/memory.ts:liveMemoryMemberGuard":
    "a read: in-SQL live active non-restricted non-suspended team member guard for #3895 memory writes",
  "page-reads/memory.ts:forgetMemory":
    "updates rejected always-on memory proposal status when forgetting (softDelete handles artifact revocation)",
};

/** Exempt from the scan: the primitives themselves. */
const SKIP_FILES = new Set(["runtime/revoke.ts", "mcp/oauth-api.ts"]);

/**
 * Module-level SQL constants, by "file:NAME", that match a marker but don't
 * count toward the units of their own file, each with why. Per statement,
 * never per file: a new oauth_kv write in mcp/oauth-store.ts fails until it
 * is listed here. Another file using one of them (an import) still counts.
 * A stale entry fails the test below.
 */
const STATEMENTS: Readonly<Record<string, string>> = {
  // The OAuth provider's store (KV-shaped, over oauth_kv): every write
  // below is the provider's own put or delete, or keeps D1 agreeing with
  // KV. The revocations that reach it (revokeAllGrants) are markers in
  // their callers.
  "mcp/oauth-store.ts:PUT":
    "the provider's put (KV's put); never over a tombstone",
  "mcp/oauth-store.ts:ADVANCE_ROTATION":
    "atomically advances a live grant's refresh hashes and wrapped keys, without changing access",
  "mcp/oauth-store.ts:TOMBSTONE_KEYS":
    "the provider's delete (every mode): a tombstone",
  "mcp/oauth-store.ts:DELETE_KEYS":
    "kv mode's put: drops D1's row, KV holds the value",
  "mcp/oauth-store.ts:SWEEP":
    "nightly: expired rows and old tombstones, which every read treats as missing",
  "mcp/oauth-store.ts:SWEEP_EXPIRED":
    "nightly: expired rows, which every read treats as missing",
  "mcp/oauth-store.ts:COPY":
    "the backfill: insert-or-ignore, never over a row D1 holds",
};

/**
 * #681: a dataWriters write ("editors" cuts every viewer's data writes),
 * SQL or a [column, value] pair.
 */
const DATA_WRITERS_WRITE =
  /\bdata_writers\s*=\s*\?|"data_writers",|\.set\(\{[^}]*\bdataWriters\b/;

/** A write to the OAuth store's table (SQL). */
const OAUTH_KV_WRITE = /\b(delete\s+from|insert\s+into|update)\s+oauth_kv\b/i;

/**
 * #1499, "Revocation" (Lint): each new way to shrink access through folders,
 * in SQL and drizzle form. Each matching function must also write
 * revoke_outbox in the same batch, before its mutating statements (the test
 * "writes revoke_outbox before it mutates" below).
 */
const FOLDER_SHRINK: readonly RegExp[] = [
  // Removing a share row, replacing its role.
  /\bdelete\s+from\s+share_rows\b/i,
  /\.delete\(shareRows\)/,
  /\bupdate\s+share_rows\s+set\b/i,
  /\.update\(shareRows\)/,
  // Any write of artifacts.folder_id (a page leaves or changes folder).
  /\bupdate\s+artifacts\s+set\s(?:(?!\bwhere\b|\breturning\b)[^;]){0,400}?\bfolder_id\s*=[^=]/i,
  /\.update\(artifacts\)\s*\.set\(\{[^}]*\bfolderId\b/,
  // Any write of folders.parent_id or folders.deleted_at.
  /\bupdate\s+folders\s+set\s(?:(?!\bwhere\b|\breturning\b)[^;]){0,400}?\b(parent_id|deleted_at)\s*=[^=]/i,
  /\.update\(folders\)\s*\.set\(\{[^}]*\b(parentId|deletedAt)\b/,
  // The closure.
  /\bdelete\s+from\s+folder_paths\b/i,
  /\.delete\(folderPaths\)/,
];

/** Access-shrinking markers in a unit's code. */
const SHRINK: readonly RegExp[] = [
  /\brevokeAllGrants\(/,
  // The OAuth store's rows (grants, tokens): any write, inline or in a
  // constant not listed in STATEMENTS, may revoke behind the provider's
  // back.
  OAUTH_KV_WRITE,
  /\bcloseRuntimeSockets\(/,
  /session_epoch \+ 1|sessionEpoch\} \+ 1/,
  /\.delete\((shares|identities)\)/,
  /delete from (shares|identities)\b/i,
  /status = 'removed'|status = 'suspended'|\bDEACTIVATE_GUEST\b/,
  // Status and role writes, SQL or drizzle (the value may be bound). A
  // bare `\bstatus\s*[:=]` flags every HTTP status, so these are scoped to
  // an SQL SET list (any earlier assignment, never past its WHERE or
  // RETURNING) or a drizzle .set({ ... }), shorthand included.
  /\bset\s(?:(?!\bwhere\b|\breturning\b)[^;]){0,400}?\b(status|role)\s*=[^=]/i,
  /\.set\(\{[^}]*\b(status|role)\b/,
  // A users or tokens update from a variable object (.set(patch)): the
  // fields aren't visible, so it counts.
  /\.update\((users|tokens)\)\s*\.set\((?!\s*\{)/,
  // Token revocation, SQL or drizzle.
  /update tokens set revoked_at/i,
  /\.delete\(tokens\)/,
  // Visibility writes (a narrowing cuts team or public viewers).
  /\.set\(\{[^}]*\bvisibility\s*:/,
  /\bset[^;`]*\bvisibility = \?|"visibility = \?"/i,
  // Space membership and group mapping removals.
  /\.delete\((spaceMembers|groupMappings|orgGroupMappings)\)/,
  /delete from (space_members|group_mappings|org_group_mappings)\b/i,
  // P3 T13: a synced group's membership rows (roles are read through them).
  /delete from directory_members\b|\bREMOVE_MEMBERS\b/i,
  // P3 T9: allMembersRole and the restriction caps (manual flag, group).
  /\ball_members_role\s*=[^=]|\.set\(\{[^}]*\ballMembersRole\b/,
  /\brestricted_(manual|sync)\s*=[^=]|\.set\(\{[^}]*\brestricted(Manual|Sync)\b/,
  /\binto restricted_groups\b/i,
  // P3 T18: the customer_mismatch state denies every synced user.
  /\bstate: "customer_mismatch"/,
  // Hosted billing: the cached tier; a lock caps everyone but the owner.
  /\bSTORE_PLAN\b|'billing\.plan'/,
  DATA_WRITERS_WRITE,
  // #1499: share rows and the folder tree. Any of these can take access away
  // (a row, a page's folder, a folder's parent or trash, the closure).
  ...FOLDER_SHRINK,
];
const CALLS: Record<Guard, RegExp> = {
  // #1499: the write captured who to close in revoke_outbox and drains it.
  outbox: /\bwithRevokeDrain\(/,
  // revokeUsersLive: revokeUserLive for many users (a group, every member).
  user: /\brevokeUsers?Live\(/,
  artifact: /\bcloseRuntimeSockets\(/,
};

function files(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const p = join(dir, e.name);
    if (e.isDirectory()) return files(p);
    return e.name.endsWith(".ts") && !e.name.endsWith(".generated.ts")
      ? [p]
      : [];
  });
}

const printer = ts.createPrinter({ removeComments: true });

const nameText = (n: ts.PropertyName | ts.BindingName | undefined) =>
  n &&
  (ts.isIdentifier(n) || ts.isStringLiteral(n) || ts.isPrivateIdentifier(n))
    ? n.text
    : undefined;

/** The unit's name: its declaration, variable, Class.method or obj.prop. */
function unitName(n: ts.Node, src: ts.SourceFile): string {
  const line = src.getLineAndCharacterOfPosition(n.getStart(src)).line + 1;
  if (ts.isFunctionDeclaration(n) && n.name) return n.name.text;
  if (
    ts.isMethodDeclaration(n) ||
    ts.isGetAccessorDeclaration(n) ||
    ts.isSetAccessorDeclaration(n) ||
    ts.isConstructorDeclaration(n)
  ) {
    const method = ts.isConstructorDeclaration(n)
      ? "constructor"
      : (nameText(n.name) ?? `<method@${line}>`);
    const owner = n.parent;
    if (ts.isClassLike(owner))
      return `${owner.name?.text ?? "<class>"}.${method}`;
    const v = owner.parent;
    if (ts.isObjectLiteralExpression(owner) && v && ts.isVariableDeclaration(v))
      return `${nameText(v.name) ?? "<object>"}.${method}`;
    return method;
  }
  const p = n.parent;
  if (p && ts.isVariableDeclaration(p))
    return nameText(p.name) ?? `<fn@${line}>`;
  if (p && ts.isPropertyAssignment(p)) {
    const obj = p.parent.parent;
    const prop = nameText(p.name) ?? `<prop@${line}>`;
    return obj && ts.isVariableDeclaration(obj)
      ? `${nameText(obj.name) ?? "<object>"}.${prop}`
      : prop;
  }
  return `<fn@${line}>`;
}

const isUnit = (n: ts.Node): n is ts.FunctionLikeDeclaration =>
  ts.isFunctionDeclaration(n) ||
  ts.isFunctionExpression(n) ||
  ts.isArrowFunction(n) ||
  ts.isMethodDeclaration(n) ||
  ts.isGetAccessorDeclaration(n) ||
  ts.isSetAccessorDeclaration(n) ||
  ts.isConstructorDeclaration(n);

const stringish = (e: ts.Expression): boolean =>
  ts.isStringLiteral(e) ||
  ts.isNoSubstitutionTemplateLiteral(e) ||
  ts.isTemplateExpression(e);

/** `x as const` / `x satisfies T` → x. */
const unwrap = (e: ts.Expression): ts.Expression =>
  ts.isAsExpression(e) || ts.isSatisfiesExpression(e)
    ? unwrap(e.expression)
    : e;

/**
 * Module-level string constants and the string properties of module-level
 * object literals (SQL kept outside the function): name → text.
 */
function moduleConsts(src: ts.SourceFile): Map<string, string> {
  const consts = new Map<string, string>();
  for (const st of src.statements) {
    if (!ts.isVariableStatement(st)) continue;
    for (const d of st.declarationList.declarations) {
      if (!ts.isIdentifier(d.name) || !d.initializer) continue;
      const init = unwrap(d.initializer);
      if (stringish(init)) consts.set(d.name.text, init.getText(src));
      else if (ts.isObjectLiteralExpression(init)) {
        const props = init.properties
          .filter(ts.isPropertyAssignment)
          .map((p) => unwrap(p.initializer))
          .filter(stringish)
          .map((e) => e.getText(src));
        if (props.length) consts.set(d.name.text, props.join("\n"));
      }
    }
  }
  return consts;
}

/** Named imports from other scanned files: local name → that file's constant. */
function importedConsts(
  rel: string,
  src: ts.SourceFile,
  all: ReadonlyMap<string, Map<string, string>>,
): Map<string, string> {
  const out = new Map<string, string>();
  for (const st of src.statements) {
    if (
      !ts.isImportDeclaration(st) ||
      !ts.isStringLiteral(st.moduleSpecifier) ||
      !st.moduleSpecifier.text.startsWith(".")
    )
      continue;
    const target = posix
      .normalize(posix.join(posix.dirname(rel), st.moduleSpecifier.text))
      .replace(/\.js$/, ".ts");
    const consts = all.get(target);
    const named = st.importClause?.namedBindings;
    if (!consts || !named || !ts.isNamedImports(named)) continue;
    for (const el of named.elements) {
      const v = consts.get((el.propertyName ?? el.name).text);
      if (v !== undefined) out.set(el.name.text, v);
    }
  }
  return out;
}

/**
 * "rel:name" → each unit's code with comments stripped, plus the text of
 * every module-level or imported constant it names. `sources` maps
 * src-relative paths ("/"-separated) to file text.
 */
function scan(sources: ReadonlyMap<string, string>): Map<string, string> {
  const parsed = new Map(
    [...sources].map(([rel, text]) => [
      rel,
      ts.createSourceFile(rel, text, ts.ScriptTarget.Latest, true),
    ]),
  );
  const consts = new Map(
    [...parsed].map(([rel, src]) => [rel, moduleConsts(src)]),
  );
  const out = new Map<string, string>();
  for (const [rel, src] of parsed) {
    if (SKIP_FILES.has(rel)) continue;
    const own = [...(consts.get(rel) ?? [])].filter(
      ([k]) => !(`${rel}:${k}` in STATEMENTS),
    );
    const known = new Map([...importedConsts(rel, src, consts), ...own]);
    const withConsts = (code: string) => {
      const used = [...known].filter(([k]) =>
        new RegExp(`\\b${k}\\b`).test(code),
      );
      return [code, ...used.map(([, v]) => v)].join("\n");
    };
    const visit = (n: ts.Node): void => {
      if (isUnit(n) && n.body) {
        let key = `${rel}:${unitName(n, src)}`;
        while (out.has(key)) key += "'";
        out.set(
          key,
          withConsts(printer.printNode(ts.EmitHint.Unspecified, n, src)),
        );
        // A nested function belongs to this unit: its code is in the text.
        return;
      }
      ts.forEachChild(n, visit);
    };
    visit(src);
  }
  return out;
}

/** One file's units (the self-tests). */
const unitsOf = (rel: string, text: string) => scan(new Map([[rel, text]]));

function units(root: string): Map<string, string> {
  return scan(
    new Map(
      files(root).map((f) => [
        relative(root, f).split(sep).join("/"),
        readFileSync(f, "utf8"),
      ]),
    ),
  );
}

/** Shrinking units with no registry entry, and registered units without their guard. */
function check(
  fns: Map<string, string>,
  registry: Readonly<Record<string, Guard>>,
) {
  const missing = [...fns]
    .filter(([, body]) => SHRINK.some((re) => re.test(body)))
    .map(([k]) => k)
    .filter((k) => !(k in registry) && !(k in WIDENS));
  const unguarded = Object.entries(registry)
    .filter(([k, g]) => {
      const body = fns.get(k);
      return body === undefined || !CALLS[g].test(body);
    })
    .map(([k]) => k);
  return { missing, unguarded };
}

const CAPTURE = /revoke_outbox|\bcaptureMovedPages\(/;

/**
 * Every statement of every `.batch(...)` in the unit, in order, as text: the
 * argument's array elements, a spread or a bare identifier resolved to the
 * `const` it names in the unit (an array of statements, or one statement),
 * so `...capture` counts only when `capture` is built from a capture call
 * and the batch really holds it. A `.batch(` whose argument cannot be
 * resolved yields its own text.
 */
function batchesOf(body: string): string[][] {
  const src = ts.createSourceFile("u.ts", body, ts.ScriptTarget.Latest, true);
  const decls = new Map<string, ts.Expression>();
  const collect = (n: ts.Node): void => {
    if (ts.isVariableDeclaration(n) && ts.isIdentifier(n.name) && n.initializer)
      decls.set(n.name.text, n.initializer);
    ts.forEachChild(n, collect);
  };
  collect(src);
  const flatten = (e: ts.Expression, seen: Set<string>): string[] => {
    const x = unwrap(e);
    if (ts.isArrayLiteralExpression(x))
      return x.elements.flatMap((el) =>
        flatten(ts.isSpreadElement(el) ? el.expression : el, seen),
      );
    if (ts.isIdentifier(x)) {
      const d = decls.get(x.text);
      if (d && !seen.has(x.text)) return flatten(d, new Set([...seen, x.text]));
    }
    return [x.getText(src)];
  };
  const out: string[][] = [];
  const visit = (n: ts.Node): void => {
    if (
      ts.isCallExpression(n) &&
      ts.isPropertyAccessExpression(n.expression) &&
      n.expression.name.text === "batch" &&
      n.arguments[0]
    )
      out.push(flatten(n.arguments[0], new Set()));
    ts.forEachChild(n, visit);
  };
  visit(src);
  return out;
}

/**
 * The unit captures who to close (revoke_outbox, or the capture helper) in
 * the SAME batch as its folder-shrinking statements and before the first of
 * them: a capture that is built but left out of the batch, or sits after the
 * mutation, fails. Every batch that shrinks must be so ordered, and the unit
 * must have one.
 */
function outboxFirst(body: string | undefined): boolean {
  if (body === undefined) return false;
  const shrinking = batchesOf(body).filter((b) =>
    b.some((st) => FOLDER_SHRINK.some((re) => re.test(st))),
  );
  if (!shrinking.length) return false;
  return shrinking.every((b) => {
    const cap = b.findIndex((st) => CAPTURE.test(st));
    const first = b.findIndex((st) => FOLDER_SHRINK.some((re) => re.test(st)));
    return cap >= 0 && cap < first;
  });
}

describe("revocation lint (P3 T7)", () => {
  const fns = units(SRC);

  it("every access-shrinking function is registered with a guard", () => {
    expect(check(fns, REGISTRY).missing).toEqual([]);
  });

  it("every registered function calls its guard", () => {
    expect(check(fns, REGISTRY).unguarded).toEqual([]);
  });

  it("refresh SQL constructors cannot execute DB or SDK work", () => {
    const text = readFileSync(join(SRC, "mcp/oauth-refresh-sql.ts"), "utf8");
    const src = ts.createSourceFile(
      "refresh.ts",
      text,
      ts.ScriptTarget.Latest,
      true,
    );
    const unexpected: string[] = [];
    const visit = (node: ts.Node) => {
      if (ts.isCallExpression(node)) {
        const callee = node.expression;
        const permitted = ts.isIdentifier(callee)
          ? [
              "quiescentCurrentSQL",
              "refreshOpenGroupSQL",
              "balanceFixedRefreshSQL",
            ].includes(callee.text)
          : ts.isPropertyAccessExpression(callee) &&
            ["map", "replaceAll"].includes(callee.name.text);
        if (!permitted) unexpected.push(callee.getText(src));
      }
      ts.forEachChild(node, visit);
    };
    visit(src);
    expect(unexpected).toEqual([]);
  });

  it("the fixed boolean balancing helper is CPU-only and cannot reach DB, SDK or asynchronous work", () => {
    const text = readFileSync(join(SRC, "mcp/oauth-refresh-state.ts"), "utf8");
    const src = ts.createSourceFile(
      "state.ts",
      text,
      ts.ScriptTarget.Latest,
      true,
    );
    const declaration = src.statements.find(
      (node): node is ts.FunctionDeclaration =>
        ts.isFunctionDeclaration(node) &&
        node.name?.text === "balanceFixedRefreshSQL",
    );
    expect(declaration?.body).toBeDefined();
    const unexpected: string[] = [];
    const visit = (node: ts.Node) => {
      if (
        ts.isCallExpression(node) &&
        ![
          "sql.match",
          "Math.floor",
          "terms.push",
          "token.toUpperCase",
          "boundaries.has",
          "level",
          "flush",
          "balanced",
        ].includes(node.expression.getText(src))
      )
        unexpected.push(node.expression.getText(src));
      if (
        ts.isAwaitExpression(node) ||
        ts.isTaggedTemplateExpression(node) ||
        (ts.isNewExpression(node) && node.expression.getText(src) !== "Set")
      )
        unexpected.push(node.getText(src));
      ts.forEachChild(node, visit);
    };
    if (declaration?.body) visit(declaration.body);
    expect(unexpected).toEqual([]);
  });

  it("every STATEMENTS entry names a module constant that matches a marker", () => {
    const stale = Object.keys(STATEMENTS).filter((id) => {
      const [rel, name] = id.split(":") as [string, string];
      const text = readFileSync(join(SRC, rel), "utf8");
      const src = ts.createSourceFile(rel, text, ts.ScriptTarget.Latest, true);
      const sql = moduleConsts(src).get(name);
      return sql === undefined || !SHRINK.some((re) => re.test(sql));
    });
    expect(stale).toEqual([]);
  });

  it("the private refresh invalidator cannot mutate persona, artifact or bus rights", () => {
    const code = fns.get(
      "mcp/oauth-refresh-invalidation.ts:invalidatePinnedGrant",
    );
    expect(code).toBeDefined();
    const writes = [
      ...(code ?? "").matchAll(
        /\b(?:insert\s+into|delete\s+from|update)\s+([a-z_]+)/gi,
      ),
    ]
      .map((m) => m[1])
      .filter((name) => name !== "set");
    expect(new Set(writes)).toEqual(new Set(["settings", "oauth_kv"]));
    expect(code).not.toMatch(
      /\b(?:revokeUsers?Live|closeRuntimeSockets|fetch|eval|Function)\s*\(/,
    );
    // Its only oauth_kv write is a negative grant+rotation tombstone. Normal
    // provider payloads, token bodies and arbitrary key collections cannot enter it.
    const oauthWrites = [
      ...(code ?? "").matchAll(
        /\b(?:insert\s+into|delete\s+from|update)\s+oauth_kv\b/gi,
      ),
    ];
    expect(oauthWrites).toHaveLength(1);
    expect(code).toContain("tombMetadata");
    expect(code).toContain('f("grantKey")');
    expect(code).toContain('f("rotationKey")');
    expect(code).toContain('f("now")');
  });

  it("mcp/oauth-store.ts is scanned: every oauth_kv write is a listed statement", () => {
    expect(SKIP_FILES.has("mcp/oauth-store.ts")).toBe(false);
    const text = readFileSync(join(SRC, "mcp/oauth-store.ts"), "utf8");
    const src = ts.createSourceFile("s.ts", text, ts.ScriptTarget.Latest, true);
    const writes = [...moduleConsts(src)]
      .filter(([, sql]) => OAUTH_KV_WRITE.test(sql))
      .map(([k]) => `mcp/oauth-store.ts:${k}`)
      .sort();
    expect(writes).toEqual(Object.keys(STATEMENTS).sort());
    expect(
      [...fns.keys()].some((k) => k.startsWith("mcp/oauth-store.ts:")),
    ).toBe(true);
  });

  it("an unlisted oauth_kv write in the store, inline or a new constant, counts; an imported listed one counts elsewhere", () => {
    const store = `
      const TOMBSTONE_KEYS = "insert into oauth_kv (key) select value from json_each(?)";
      const WIPE = "delete from oauth_kv";
      export async function listed(db: D1Database) { await db.prepare(TOMBSTONE_KEYS).run(); }
      export async function newConst(db: D1Database) { await db.prepare(WIPE).run(); }
      export async function inline(db: D1Database) {
        await db.prepare("update oauth_kv set expires_at = -1").run();
      }`;
    const other = `
      import { TOMBSTONE_KEYS } from "../mcp/oauth-store.js";
      export async function behindTheBack(db: D1Database) { await db.prepare(TOMBSTONE_KEYS).run(); }`;
    const fns = scan(
      new Map([
        ["mcp/oauth-store.ts", store],
        ["services/other.ts", other],
      ]),
    );
    expect(check(fns, {}).missing).toEqual([
      "mcp/oauth-store.ts:newConst",
      "mcp/oauth-store.ts:inline",
      "services/other.ts:behindTheBack",
    ]);
  });

  it("every widening exemption still names a unit that matches a marker", () => {
    const stale = Object.keys(WIDENS).filter((k) => {
      const body = fns.get(k);
      return body === undefined || !SHRINK.some((re) => re.test(body));
    });
    expect(stale).toEqual([]);
  });

  // #681: switching dataWriters to "editors" shrinks access; both writers
  // of the column are registered with the artifact guard.
  it("registers every dataWriters write (patch, publish)", () => {
    const writers = [...fns]
      .filter(([, body]) => DATA_WRITERS_WRITE.test(body))
      .map(([k]) => k)
      .sort();
    expect(writers).toEqual([
      "page-reads/version-writes.ts:publishNative",
      "services/artifacts.ts:patch",
    ]);
    for (const k of writers) expect(REGISTRY[k]).toBe("artifact");
    const src = `export async function f(env: Env) {
      await env.DB.prepare("update artifacts set data_writers = ? where id = ?").run();
    }`;
    expect(check(unitsOf("x.ts", src), {}).missing).toEqual(["x.ts:f"]);
  });

  // Parity 1: removal is soft on every install (no hard delete). The removal
  // keeps the shares addressed to the removed email: the removed row refuses
  // every sign-in. Restore is registered with the user guard.
  it("removal is soft everywhere and keeps shares; restore is registered with the user guard", () => {
    const drop = /\.delete\(shares\)|delete from shares\b/i;
    expect(fns.has("services/members.ts:deleteMember")).toBe(false);
    expect(fns.get("services/members.ts:removeMember")).toMatch(
      /setUserStatus\(/,
    );
    expect(fns.get("services/members.ts:removeMember")).not.toMatch(drop);
    expect(fns.get("services/members.ts:setUserStatus")).not.toMatch(drop);
    expect(REGISTRY["services/members.ts:setUserStatus"]).toBe("user");
    expect(fns.get("services/members.ts:restoreMember")).toMatch(/\bRESTORE\b/);
    expect(REGISTRY["services/members.ts:restoreMember"]).toBe("user");
  });

  // #1499: a write that shrinks access through a folder captures who to close
  // in revoke_outbox, in the same batch, before its first mutating statement.
  it("writes revoke_outbox before it mutates (folder trash, purge, moves, transfers)", () => {
    const units = [
      "page-reads/folders-lifecycle.ts:trashFolder",
      "page-reads/folders-lifecycle.ts:purgeFolderIds",
      "services/spaces.ts:moveArtifact",
      "services/spaces.ts:transferArtifact",
      "services/spaces.ts:transferPersonal",
    ];
    const bad = units.filter((k) => !outboxFirst(fns.get(k)));
    expect(bad).toEqual([]);
  });

  it("every function that matches a folder marker is registered, and the outbox ones capture first", () => {
    const matching = [...fns]
      .filter(([, body]) => FOLDER_SHRINK.some((re) => re.test(body)))
      .map(([k]) => k)
      .sort();
    for (const k of matching) expect(k in REGISTRY || k in WIDENS).toBe(true);
    const outbox = matching.filter(
      (k) =>
        REGISTRY[k] === "outbox" ||
        k.endsWith(":moveArtifact") ||
        k.endsWith(":transferArtifact") ||
        k.endsWith(":transferPersonal"),
    );
    expect(outbox.filter((k) => !outboxFirst(fns.get(k)))).toEqual([]);
  });

  it("a bare delete from share_rows or update of artifacts.folder_id is reported (self-test)", () => {
    const src = `
      export async function unshare(env: Env) {
        await env.DB.prepare("delete from share_rows where id = ?").run();
      }
      export async function refile(env: Env) {
        await env.DB.prepare("update artifacts set folder_id = ? where id = ?").run();
      }
      export async function drizzleRefile(db: Db) {
        await db.update(artifacts).set({ folderId: null }).where(eq(artifacts.id, id));
      }
      export async function reparent(env: Env) {
        await env.DB.prepare("update folders set parent_id = ? where id = ?").run();
      }
      export async function trash(env: Env) {
        await env.DB.prepare("update folders set updated_at = ?, deleted_at = ? where id = ?").run();
      }
      export async function role(env: Env) {
        await env.DB.prepare("update share_rows set role = ? where id = ?").run();
      }
      export async function rename(env: Env) {
        await env.DB.prepare("update folders set name = ? where id = ?").run();
      }
      export async function selectOnly(env: Env) {
        await env.DB.prepare("select 1 from artifacts where folder_id = ?").run();
      }
      export async function paths(env: Env) {
        await env.DB.prepare("delete from folder_paths where folder_id = ?").run();
      }`;
    expect(check(unitsOf("f.ts", src), {}).missing).toEqual([
      "f.ts:unshare",
      "f.ts:refile",
      "f.ts:drizzleRefile",
      "f.ts:reparent",
      "f.ts:trash",
      "f.ts:role",
      "f.ts:paths",
    ]);
    // A unit that mutates before it captures is caught.
    const late = `
      export async function late(env: Env) {
        await env.DB.batch([
          env.DB.prepare("update folders set deleted_at = ? where id = ?"),
          env.DB.prepare("insert into revoke_outbox (id) values (?)"),
        ]);
      }`;
    expect(outboxFirst(unitsOf("l.ts", late).get("l.ts:late"))).toBe(false);
    // A capture constructed but left out of the batch is caught, though its
    // word comes first in the text.
    const omitted = `
      export async function omitted(env: Env, ids: string[]) {
        const capture = captureMovedPages(env, "artifacts moved", ids);
        const move = env.DB.prepare("update artifacts set folder_id = null where id = ?");
        await env.DB.batch([move]);
        void capture;
      }`;
    expect(outboxFirst(unitsOf("o.ts", omitted).get("o.ts:omitted"))).toBe(
      false,
    );
    // Held in the batch (spread of the built capture) and first: accepted.
    const held = `
      export async function held(env: Env, ids: string[]) {
        const capture = captureMovedPages(env, "artifacts moved", ids);
        const move = env.DB.prepare("update artifacts set folder_id = null where id = ?");
        await env.DB.batch([...capture, move]);
      }`;
    expect(outboxFirst(unitsOf("h.ts", held).get("h.ts:held"))).toBe(true);
    // A capture in another batch than the mutation does not count.
    const apart = `
      export async function apart(env: Env, ids: string[]) {
        await env.DB.batch([...captureMovedPages(env, "artifacts moved", ids)]);
        await env.DB.batch([env.DB.prepare("update artifacts set folder_id = null where id = ?")]);
      }`;
    expect(outboxFirst(unitsOf("a.ts", apart).get("a.ts:apart"))).toBe(false);
  });

  it("finds a shrinking function that skips the guard (self-test)", () => {
    const body = "{ await revokeAllGrants(env, id); }";
    expect(SHRINK.some((re) => re.test(body))).toBe(true);
    expect(CALLS.user.test(body)).toBe(false);
  });

  it("a nested function that narrows visibility without the guard fails", () => {
    const src = `
      export async function outer(env: Env, id: string) {
        const narrow = async () => {
          await db.update(artifacts).set({ visibility: "private" }).where(eq(artifacts.id, id));
        };
        await narrow();
      }`;
    const fns = unitsOf("x.ts", src);
    expect(check(fns, {}).missing).toEqual(["x.ts:outer"]);
    expect(check(fns, { "x.ts:outer": "artifact" }).unguarded).toEqual([
      "x.ts:outer",
    ]);
  });

  it("scans class methods and object-literal methods", () => {
    const src = `
      class Sync { async apply() { await db.delete(spaceMembers).where(x); } }
      export const handler = { async run() { await env.DB.prepare("update users set role = ?").run(); } };`;
    expect(check(unitsOf("y.ts", src), {}).missing).toEqual([
      "y.ts:Sync.apply",
      "y.ts:handler.run",
    ]);
  });

  it("SQL in a module-level constant counts toward the function using it", () => {
    const src = `
      const SUSPEND = "update users set status = ?2 where id = ?1";
      export async function quiet(env: Env, id: string) {
        await env.DB.prepare(SUSPEND).bind(id, "suspended").run();
      }`;
    expect(check(unitsOf("c.ts", src), {}).missing).toEqual(["c.ts:quiet"]);
  });

  it("drizzle status writes and token deletes count", () => {
    const src = `
      export async function drop(id: string) {
        await db.update(users).set({ status: "removed" }).where(eq(users.id, id));
      }
      export async function forget(id: string) {
        await db.delete(tokens).where(eq(tokens.userId, id));
      }
      export async function revokeAll(env: Env, id: string) {
        await env.DB.prepare("update tokens set revoked_at = ? where user_id = ?").bind(1, id).run();
      }`;
    expect(check(unitsOf("d.ts", src), {}).missing).toEqual([
      "d.ts:drop",
      "d.ts:forget",
      "d.ts:revokeAll",
    ]);
  });

  it("e5: a status write after a comma in an earlier SET expression counts", () => {
    const src = `
      export async function rename(env: Env) {
        await env.DB.prepare("update users set name = coalesce(?3, name), status = ?2 where id = ?1").run();
      }
      export async function promote(env: Env) {
        await env.DB.prepare("update users set name = coalesce(?3, name), role = 'admin' where id = ?1").run();
      }
      export async function touch(env: Env) {
        await env.DB.prepare("update users set last_seen_at = ? where status = 'active'").run();
      }`;
    expect(check(unitsOf("e5.ts", src), {}).missing).toEqual([
      "e5.ts:rename",
      "e5.ts:promote",
    ]);
  });

  it("e6: drizzle shorthand .set({ status }) and .set({ role }) count", () => {
    const src = `
      export async function a(status: string) { await db.update(users).set({ status }); }
      export async function b(role: string) { await db.update(users).set({ name, role }); }`;
    expect(check(unitsOf("e6.ts", src), {}).missing).toEqual([
      "e6.ts:a",
      "e6.ts:b",
    ]);
  });

  it("e7: a users or tokens update from a variable object counts", () => {
    const src = `
      export async function a(patch: object) { await db.update(users).set(patch); }
      export async function b(patch: object) { await db.update(tokens)
        .set(patch); }
      export async function c(patch: object) { await db.update(versions).set(patch); }`;
    expect(check(unitsOf("e7.ts", src), {}).missing).toEqual([
      "e7.ts:a",
      "e7.ts:b",
    ]);
  });

  it("e8: SQL in a module-level object or an imported constant counts", () => {
    const sql = `
      export const TOKENS_SQL = {
        revoke: "update tokens set revoked_at = ? where user_id = ?",
      } as const;
      export const SUSPEND = \`update users set status = 'suspended' where id = ?\`;`;
    const local = `
      const TOKENS_SQL = { revoke: "update tokens set revoked_at = ? where user_id = ?" };
      export async function viaObject(env: Env) {
        await env.DB.prepare(TOKENS_SQL.revoke).run();
      }`;
    const user = `
      import { SUSPEND as S, TOKENS_SQL } from "../db/sql.js";
      export async function viaImport(env: Env) { await env.DB.prepare(S).run(); }
      export async function viaImportedObject(env: Env) {
        await env.DB.prepare(TOKENS_SQL.revoke).run();
      }`;
    const fns = scan(
      new Map([
        ["db/sql.ts", sql],
        ["services/local.ts", local],
        ["services/user.ts", user],
      ]),
    );
    expect(check(fns, {}).missing).toEqual([
      "services/local.ts:viaObject",
      "services/user.ts:viaImport",
      "services/user.ts:viaImportedObject",
    ]);
  });

  it("T9: allMembersRole and restriction writes count; revokeUsersLive guards", () => {
    const src = `
      export async function lower(env: Env) {
        await env.DB.prepare("update spaces set all_members_role = ?2 where id = ?1").run();
      }
      export async function cap(env: Env) {
        await env.DB.prepare("update users set restricted_manual = 1 where id = ?").run();
      }
      export async function group(env: Env) {
        await env.DB.prepare("insert or ignore into restricted_groups (group_id) values (?)").run();
        await revokeUsersLive(env, ids, "restricted");
      }`;
    const fns = unitsOf("t9.ts", src);
    expect(check(fns, {}).missing).toEqual([
      "t9.ts:lower",
      "t9.ts:cap",
      "t9.ts:group",
    ]);
    expect(check(fns, { "t9.ts:group": "user" }).unguarded).toEqual([]);
  });

  it("a guard named only in a comment does not count", () => {
    const src = `
      export async function sneaky(env: Env) {
        // revokeUserLive(env, id) is not called here
        await revokeAllGrants(env, id);
      }`;
    expect(
      check(unitsOf("z.ts", src), { "z.ts:sneaky": "user" }).unguarded,
    ).toEqual(["z.ts:sneaky"]);
  });
});
