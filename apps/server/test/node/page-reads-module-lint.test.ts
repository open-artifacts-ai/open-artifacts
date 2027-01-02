import { execFileSync } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";
import { join, relative, sep } from "node:path";
import ts from "typescript";
import { describe, expect, it } from "vitest";
import {
  ALLOW,
  type AllowEntry,
  type AllowTag,
} from "./page-reads-allowlist.js";
import {
  type Hit,
  moduleSpecifiers,
  resolveSpecifier,
  scanSource,
  stmtKey,
  TABLE_EXPORTS,
  taintedUnits,
} from "./page-reads-scan.js";

// docs/design/page-reads.md, "The lint". src/page-reads/ is the one module
// that reads page-linked data for a caller. Outside it, a file may not import
// the page-linked drizzle tables, reference or export any alias of them, name
// a page-linked table in any string, touch the runtime, doc room or file
// stores, reach a table through drizzle's relational API, or walk table
// metadata (getTableConfig, db._, Symbol.for, own-symbol reflection).
//
// Temporary ("not yet moved") allowlist entries are keyed per top-level unit
// (function/const/<imports>/<exports>). Permanent ("prose"/"declaration")
// entries are keyed per statement (stmtKey). Against the merge base, the
// allowlist may only shrink.

const ROOT = join(import.meta.dirname, "../../../..");
const SRC = join(import.meta.dirname, "../../src");
const MODULE = "page-reads/";
const ALLOWLIST_GIT_PATH = "apps/server/test/node/page-reads-allowlist.ts";

/** The module's public surface: only these leave src/page-reads/index.ts. */
const API = [
  "ASK_FOLLOW_COUNT",
  "decisionFollowers",
  "decisionSubscriptionsEnabled",
  "ERASE_ASK_FOLLOWS_SQL",
  "followDecisions",
  "listDecisionFollows",
  "pruneDecisionFollows",
  "trashDecisionFollows",
  "unfollowDecisions",

  "drainRecallDeletes",
  "HAS_RECALL_VECTORS_SQL",
  "purgeTenantRecall",
  "reconcileTenantRecall",
  "embedUserWords",
  "decodeLibraryCursor",
  "indexLibrary",
  "runTestLibraryIndex",
  "runLibraryBenchMatrix",
  "runLibraryBenchQuery",
  "searchSlice",
  "pageOpeningSql",
  "pageVectorSql",
  "stillReadable",
  "readTelemetryPageMetrics",
  "tenantStores",
  "titleIsOwn",
  "transferDoSnapshot",
  "enqueueXShare",
  "serveXShare",
  "xShareSummary",
  "saveDocSnapshot",
  "commitNativeVersion",
  "nativeCommandState",
  "nativeCreateState",
  "nativeSnapshot",
  "designBoardInVersion",
  "copyPage",
  "ownsRealPage",
  "indexPageVersion",
  "seedPageSearch",
  "syncPageTitle",
  "pageVersions",
  "publishOrdinary",
  "restorePageVersion",
  "ABOUT_SEALED_AUDIT_SQL",
  "ABOVE_VIEWER_GRANTS",
  "AUDIT_ARTIFACT_DETAIL_ACTIONS",
  "AUTO_FILE_MIN_SCORE",
  "CAPS_ACTIONS",
  "CLOSE_MATCHES",
  "CONFIRM_TOKEN_TTL_MS",
  "CTX_FIELD_SOURCE",
  "ERASE_COUNTS_TRANSFERABLE_SQL",
  "ERASE_USER_WORDS_SQL",
  "GUEST_OWNERS_SQL",
  "HUB_FTS_HITS_SQL",
  "INLINE_EDIT_GC_GRACE_MS",
  "MAX_ATTACHMENTS_PER_PAGE",
  "MAX_CLOSE",
  "MAX_FOLDER_DEPTH",
  "MAX_FOLDER_NAME",
  "MAX_SLUG_ATTEMPTS",
  "MEMORY_ALWAYS_ON_CONFIRM_PREFIX",
  "MEMORY_ALWAYS_ON_DISCARD_PREFIX",
  "MEMORY_ALWAYS_ON_REJECT_PREFIX",
  "MEMORY_FILE",
  "MEMORY_ROOT_NAME",
  "MERGE_UNDO_MAX_ITEMS",
  "MERGE_UNDO_TTL_MS",
  "PURGE_FOLDER_BATCH",
  "PURGE_PASS_QUERIES",
  "PURGE_QUERIES",
  "RESTORE_ENQUEUE_MAX",
  "SAVE_MESSAGE",
  "SEALED_PURGE_LIMITS",
  "SPACE_COVER_COUNT_SQL",
  "SQL_ACTIONS",
  "TRANSFER_PERSONAL_REASON",
  "VISIBLE_INBOX_THREAD_SQL",
  "WIDEN_MAX_FOLDERS",
  "WIDEN_MAX_PAGES",
  "accessQuery",
  "agentAction",
  "agentProfile",
  "ownedAgentProfile",
  "pagePublisher",
  "canReplayAgentAction",
  "settleQueuedAgentAction",
  "allocateVersion",
  "alwaysOnSessionCharsFor",
  "ancestorLevelsQuery",
  "anyOutsideGrantRaw",
  "apnsApprovalOption",
  "applyInlineEdit",
  "applyInlineEditSource",
  "applyLivePresentationAction",
  "applySlidesEdit",
  "artifactColumns",
  "askExistsInStore",
  "asksForMeSql",
  "assertInlineEditEligible",
  "assertInlineEditSourceEligible",
  "assignArtifactSlug",
  "attachmentFilterSql",
  "attachmentOnlyOf",
  "attachmentsOf",
  "applyReviewedAttachment",
  "accessBatch",
  "reviewedAccess",
  "reviewedAttachment",
  "reviewedTrashTarget",
  "trashBatch",
  "authorizeInlineEdit",
  "authorizePage",
  "authorizeSlidesEdit",
  "backfillInboxThreads",
  "backfillProjectLink",
  "broadcastAiStatus",
  "assistantFollowsThread",
  "assistantPrivateRecordPage",
  "assistantRestoreTarget",
  "enqueueHostedAiCommentReply",
  "pauseHostedAi",
  "buildSignatureRequestCreateStmts",
  "callerOfProof",
  "cancelFolderMoveConfirm",
  "capsActionSql",
  "capsAllows",
  "capsInputsSql",
  "capsSql",
  "capsStaticOf",
  "capsVector",
  "capsVectorSql",
  "captureMovedPages",
  "checkNothingLeft",
  "clearInboxLaterKeys",
  "clearMemoryAlwaysOnOnRename",
  "clearMemoryAlwaysOnStmts",
  "clearSlugRedirectIfLiveStmt",
  "closeRuntimeTargets",
  "commenterPathSql",
  "compareTitleCursor",
  "connectInlineEditRoom",
  "confirmMemoryAlwaysOnProposal",
  "createSealedFolder",
  "createSealedPage",
  "decodeFolderPathLabel",
  "dedupLegacyUserWords",
  "deleteFolderShare",
  "deletePendingMemoryAlwaysOnProposal",
  "deleteProjectLink",
  "deleteTransferredSlugRedirectsStmt",
  "demoteMemoryAlwaysOn",
  "deriveSuggestedFolderName",
  "discardConfirmTokenEffect",
  "discardMemoryAlwaysOnProposal",
  "distinctGranteeCountSql",
  "docImageExists",
  "dropAuditOfPage",
  "embedMemoryPages",
  "encodeListCursor",
  "ensureMemoryRoot",
  "ensureProjectFolder",
  "findFolderMoveConfirmByCard",
  "findMemoryAlwaysOnProposalByCard",
  "findPendingMemoryAlwaysOnProposal",
  "folderCommenterSql",
  "folderLevel",
  "folderName",
  "folderRankSql",
  "folderRead",
  "folderRefs",
  "folderRefsBatch",
  "folderSharedIdsSql",
  "folderSharerSql",
  "folderSubtreeSql",
  "folderTarget",
  "forgetMemory",
  "getDocImage",
  "handleChangeStmts",
  "hasArtifactVersion",
  "holdsLiveGrantRaw",
  "holdsLiveGrantSql",
  "inheritsAttachmentRead",
  "inTrashedFolder",
  "inheritedCommentAccessSql",
  "inheritedGrantExistsSql",
  "inheritedShares",
  "inboxProjectRef",
  "agentCommentStatements",
  "inboxThreadStatements",
  "isAskUnanswered",
  "isDiscardedV1ProposalOption",
  "isScopeCap",
  "isSlugUniqueConflict",
  "isWideningShareChange",
  "levelSql",
  "libraryDestination",
  "libraryFolderName",
  "libraryPageMade",
  "linkAttachment",
  "linkedFolderFor",
  "listAskCandidates",
  "listFilterSql",
  "listFolderInheritedShares",
  "listProjectLinks",
  "listUserDecisions",
  "listDecisionRows",
  "listFolderShares",
  "listInheritedShares",
  "listRejectedMemoryAlwaysOnCards",
  "listSortSpec",
  "listTrashedFolders",
  "listWhereConditions",
  "listensFor",
  "loadAuditAskThreads",
  "loadAlwaysOnForInstructions",
  "loadMemory",
  "loadPdfExportRow",
  "loadVersionMarkdownForDoc",
  "makeFolder",
  "markArtifactInboxUpdatesRead",
  "markInboxItemsRead",
  "markThreadInboxItemsDone",
  "markFolderMoveConfirmStatus",
  "memoryPredicate",
  "memoryRead",
  "memorySearch",
  "mergeFolder",
  "mergeShares",
  "mergedLevelRankSql",
  "mergedRankSql",
  "mergedShareRoleSql",
  "moveArtifactFolder",
  "bulkMoveSchema",
  "previewBulkFolderMove",
  "commitBulkFolderMove",
  "moveArtifactGate",
  "moveFolder",
  "notInTrashedFolderSql",
  "notSealedPageSql",
  "notSealedRaw",
  "notSealedSql",
  "openLevel",
  "openedAncestors",
  "ownerGrantsSql",
  "ownerHandleOf",
  "pageFolderRefs",
  "pageGranteeIsGuestRaw",
  "pageGranteesRaw",
  "pageIsMineAlone",
  "pageOf",
  "parseStoredSources",
  "persistInlineEditFromRoom",
  "personalPagesForTestPurge",
  "pickRestoreSlug",
  "pinPage",
  "projectFolder",
  "projectFolderNames",
  "promoteAttachment",
  "publicOgForPage",
  "publicServableRaw",
  "publicServableSql",
  "ensurePrivateCapturesFolder",
  "publishCapturedAttachment",
  "publishCapturedPdf",
  "resolvePrivateCaptureFolder",
  "publishMeetingMarkdown",
  "resolveMeetingFolder",
  "purgeFolders",
  "purgeSealed",
  "putFolderShare",
  "putProjectLink",
  "readableParentsOf",
  "readActorMovePreviews",
  "readAgentInboxItems",
  "readCommentThreads",
  "readContinuationUpdates",
  "matchesLiveQuote",
  "readDocState",
  "resolveLiveQuote",
  "resolveVersionDocQuote",
  "readLiveDocText",
  "readHeldAskStates",
  "readHeldInboxRows",
  "readInboxAskAgents",
  "readInboxAskForSnoozeNotice",
  "readInboxAskRows",
  "readInboxAwayCount",
  "readInboxBadge",
  "readInboxBulkTargetsByArtifact",
  "readInboxBulkTargetsByIds",
  "readInboxDecisionActors",
  "readInboxUnreadUpdateCount",
  "readInboxUnreadUpdatesPage",
  "readInboxUpdateRows",
  "readInboxUpdatesPage",
  "readLinkedAgentOverrideRow",
  "readMemoryAlwaysOnDiscardState",
  "readMobileReceipt",
  "readNativeHtmlBody",
  "readPresenterNotes",
  "readProjectsForPages",
  "readVersionSnapshotForSigning",
  "signatureCommitGuard",
  "readVisibleFoldersForPages",
  "readableAskHomes",
  "readableTitles",
  "reconcileUserWords",
  "recheck",
  "recordFolderMoveConfirm",
  "recordInboxLaterKeys",
  "setInboxUpdateState",
  "recordMemoryAlwaysOnProposal",
  "refuseMemoryWrite",
  "rejectMemoryAlwaysOnProposal",
  "releaseAskAnswerLock",
  "renameFolder",
  "reserveAskAnswerLock",
  "reserveLibraryPage",
  "resolveConfirmTokenPeople",
  "resolveFolderPath",
  "resolveSlugTarget",
  "restoreFolder",
  "currentDecisionAudience",
  "recordDecisionRecipients",
  "retractAskPick",
  "reviewedAskTarget",
  "reviewedPlacementGuard",
  "withdrawReviewedAsk",
  "runListBatches",
  "saveMemory",
  "saveMemoryCore",
  "scopeCapStatements",
  "scopeFullRefusal",
  "sealedArtifactIds",
  "sealedOkRaw",
  "sealedOkSql",
  "sealedRaw",
  "sealedRoot",
  "sealedSql",
  "editAssistantCommentInStore",
  "setCommentReactionInStore",
  "setArtifactSlug",
  "setThreadStatus",
  "shareRank",
  "shareWordOf",
  "sharedByName",
  "slidesFilterConditions",
  "storeCall",
  "subtreePages",
  "suggestFolders",
  "sweepSupersededInlineEditKeys",
  "toggleCommentReactionInStore",
  "touchMemoryUsage",
  "touchViewerAgentLater",
  "transferPersonalGate",
  "trashFolder",
  "undoMergeFolder",
  "unlinkAttachment",
  "uploadDocImage",
  "verifyMovePreviewFresh",
  "versionWrittenGuard",
  "wantsAsksForMe",
  "formatMemoryReaches",
  "liveMemoryMemberGuard",
  "mayCreateMemory",
  "memoryCloseMatches",
  "memoryConsentSummary",
  "memoryFolderMeta",
  "memoryForgetTarget",
  "memoryItemForAlwaysOnToggle",
  "mintHostedAiJobCaller",
  "sameConfigActor",
  "widenBounds",
  "withMemoryShapeGuard",
  "artifactByImportKey",
  "chunkParts",
  "dropChunk",
  "importKeysOf",
  "joinedChunks",
  "loadChunkUpload",
  "purgeUploadChunks",
  "putChunk",
  "writeLinkedAgentOverride",
  // #5718 Knowledge Graph Slice 1
  "cleanupArtifactGraph",
  "getArtifactBacklinks",
  "getArtifactEntities",
  "getEntityTimeline",
  "getKgAutoExtractRule",
  "indexArtifactGraph",
  "indexCommentGraph",
  "linkSupersedesDecision",
  "listEntities",
  "removeCommentGraph",
  "reviewArtifactEntity",
  "setKgAutoExtractRule",
  "tagArtifactEntity",
  "unlinkSupersedesDecision",
  "untagArtifactEntity",
  // #6022 Library @Assistant thread pictures
  "claimLibraryPictures",
  "deleteLibraryThreadPictures",
  "getLibraryPicture",
  "libraryPicturesOf",
  "libraryPictureStillOwned",
  "putLibraryPicture",
  "releaseLibraryPictures",
  "reserveLibraryPicture",
  "signLibraryPicture",
  "sweepLibraryPictures",
  // #6108 Per-member Assistant avatar blobs
  "deleteAssistantAvatarBlob",
  "getAssistantAvatarBlob",
  "putAssistantAvatarBlob",
  // #6162 Unified Markdown -> Collaborative Docs
  "applyPublishRevisionToDoc",
  "buildStoreZip",
  "buildVersionArchive",
  "classifyMarkdownVersionManifest",
  "isUnifyMarkdownEnabled",
  "isUnifyMarkdownOn",
  "markdownReadOnlyReason",
  "markdownReadOnlyRefusal",
  "migrateEligibleMarkdownBatch",
  "migrateMarkdownArtifactToDoc",
  "migratedDocSeedKey",
  "planTransparentMarkdownAlias",
  "readLiveDocCurrentVersion",
  "withMarkdownUnification",
].sort();

/** The only files outside src/page-reads/ allowed to import page-reads/caller.ts. */
const CALLER_MINTERS = new Set(["http/middleware.ts", "mcp/server.ts"]);
const TAGS: readonly AllowTag[] = ["not yet moved", "prose", "declaration"];

const rel = (abs: string) => relative(SRC, abs).split(sep).join("/");
function sources(dir: string): string[] {
  const out: string[] = [];
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, e.name);
    if (e.isDirectory()) out.push(...sources(p));
    else if (/\.([cm]?[jt]s|[jt]sx)$/.test(e.name)) out.push(p);
  }
  return out.sort();
}

/** Hits per file outside src/page-reads/ (db/schema.ts has its own structural check). */
function scanAll(): Map<string, Hit[]> {
  const out = new Map<string, Hit[]>();
  for (const f of sources(SRC)) {
    const r = rel(f);
    if (r.startsWith(MODULE) || r === "db/schema.ts") continue;
    const hits = scanSource(f, readFileSync(f, "utf8"));
    if (hits.length) out.set(r, hits);
  }
  return out;
}

const show = (file: string, hits: Hit[]) =>
  hits.map((h) => `${file}:${h.line} ${h.kind} in ${h.unit}: ${h.text}`);

const countBy = (
  hits: Hit[],
  key: (h: Hit) => string,
): Record<string, number> => {
  const out: Record<string, number> = {};
  for (const h of hits) {
    const k = key(h);
    out[k] = (out[k] ?? 0) + 1;
  }
  return out;
};

/**
 * S5: scan db/schema.ts. Only table definitions (`sqliteTable("...", ...)`),
 * foreign-key `.references(() => ...)` / `foreignKey(...)`, exported
 * `sqliteTable` variables, and type positions are permitted. Any query, store
 * access, metadata walk, or helper function referencing a page table fails.
 */
function checkSchemaFile(file: string, text: string): string[] {
  const sf = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
  const sqliteTableExports = new Set<string>();
  for (const st of sf.statements) {
    if (!ts.isVariableStatement(st)) continue;
    const isExp = ts
      .getModifiers(st)
      ?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword);
    if (!isExp) continue;
    for (const d of st.declarationList.declarations) {
      if (
        ts.isIdentifier(d.name) &&
        d.initializer &&
        ts.isCallExpression(d.initializer) &&
        ts.isIdentifier(d.initializer.expression) &&
        d.initializer.expression.text === "sqliteTable"
      )
        sqliteTableExports.add(d.name.text);
    }
  }
  const bad: string[] = [];
  for (const h of scanSource(file, text)) {
    if (h.inType) continue;
    if (h.kind === "sql" && h.tableName) continue;
    if (h.kind === "ref" && h.inForeignKey) continue;
    if (h.kind === "export" && sqliteTableExports.has(h.unit)) continue;
    bad.push(`db/schema.ts:${h.line} ${h.kind} in ${h.unit}: ${h.text}`);
  }
  return bad;
}

/** Extract the string literal elements of `const PAGE_LINKED = [...]` in db/client.ts. */
function extractPageLinked(file: string, text: string): string[] {
  const sf = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
  for (const st of sf.statements) {
    if (!ts.isVariableStatement(st)) continue;
    for (const d of st.declarationList.declarations) {
      if (!ts.isIdentifier(d.name) || d.name.text !== "PAGE_LINKED") continue;
      let init = d.initializer;
      while (
        init &&
        (ts.isAsExpression(init) ||
          ts.isSatisfiesExpression(init) ||
          ts.isParenthesizedExpression(init))
      )
        init = init.expression;
      if (init && ts.isArrayLiteralExpression(init))
        return init.elements.filter(ts.isStringLiteral).map((e) => e.text);
    }
  }
  return [];
}

/** Top-level value and type export names of a file. */
function exportedNames(file: string, text: string): string[] {
  const sf = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
  const out: string[] = [];
  for (const st of sf.statements) {
    const isExp =
      ts.canHaveModifiers(st) &&
      ts.getModifiers(st)?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword);
    if (isExp) {
      if (
        (ts.isFunctionDeclaration(st) ||
          ts.isClassDeclaration(st) ||
          ts.isTypeAliasDeclaration(st) ||
          ts.isInterfaceDeclaration(st)) &&
        st.name
      )
        out.push(st.name.text);
      else if (ts.isVariableStatement(st))
        for (const d of st.declarationList.declarations)
          if (ts.isIdentifier(d.name)) out.push(d.name.text);
    } else if (
      ts.isExportDeclaration(st) &&
      st.exportClause &&
      ts.isNamedExports(st.exportClause)
    ) {
      for (const el of st.exportClause.elements) out.push(el.name.text);
    }
  }
  return out.sort();
}

/**
 * S4: parse `export const ALLOW = { ... }` from a TypeScript allowlist file
 * using the TS AST (no eval). Used to compare the current allowlist against
 * the merge base.
 */
function parseAllowlistSource(text: string): Record<string, AllowEntry> | null {
  const sf = ts.createSourceFile(
    "allowlist.ts",
    text,
    ts.ScriptTarget.Latest,
    true,
  );
  const readValue = (n: ts.Expression): unknown => {
    if (ts.isStringLiteralLike(n)) return n.text;
    if (ts.isNumericLiteral(n)) return Number(n.text);
    if (ts.isObjectLiteralExpression(n)) {
      const obj: Record<string, unknown> = {};
      for (const p of n.properties) {
        if (!ts.isPropertyAssignment(p)) return undefined;
        const k =
          ts.isIdentifier(p.name) || ts.isStringLiteralLike(p.name)
            ? p.name.text
            : null;
        if (k === null) return undefined;
        obj[k] = readValue(p.initializer);
      }
      return obj;
    }
    return undefined;
  };
  for (const st of sf.statements) {
    if (!ts.isVariableStatement(st)) continue;
    for (const d of st.declarationList.declarations) {
      if (ts.isIdentifier(d.name) && d.name.text === "ALLOW" && d.initializer) {
        const val = readValue(d.initializer);
        if (val && typeof val === "object")
          return val as Record<string, AllowEntry>;
      }
    }
  }
  return null;
}

/**
 * S4: the allowlist may only shrink compared to `base`.
 * - No new file may be added.
 * - A file's tag may not change (in either direction, e.g. prose/declaration -> not yet moved).
 * - For "not yet moved": no new unit, and no unit's count may increase.
 * - Existing "prose" / "declaration" files may edit prose statements (e.g. skill-template.ts)
 *   because the independent content check already forbids table imports, query/meta hits,
 *   SQL-shaped strings, and store calls in those files.
 */
function checkOnlyShrinks(
  base: Readonly<Record<string, AllowEntry>>,
  current: Readonly<Record<string, AllowEntry>>,
): string[] {
  const bad: string[] = [];
  for (const [file, cur] of Object.entries(current)) {
    const prev = base[file];
    if (!prev) {
      bad.push(`${file}: new allowlist entry (allowlist may only shrink)`);
      continue;
    }
    if (prev.tag !== cur.tag) {
      bad.push(`${file}: tag changed from "${prev.tag}" to "${cur.tag}"`);
      continue;
    }
    if (cur.tag === "not yet moved" && prev.tag === "not yet moved") {
      for (const [unit, count] of Object.entries(cur.units)) {
        const prevCount = prev.units[unit];
        if (prevCount === undefined)
          bad.push(`${file}: new unit "${unit}" (${count}) in allowlist`);
        else if (count > prevCount)
          bad.push(
            `${file}: unit "${unit}" grew from ${prevCount} to ${count}`,
          );
      }
    }
  }
  return bad;
}

function readMergeBaseAllowlist(): Record<string, AllowEntry> | null {
  for (const ref of ["origin/main", "main"]) {
    try {
      const base = execFileSync("git", ["merge-base", "HEAD", ref], {
        cwd: ROOT,
        encoding: "utf8",
        stdio: ["ignore", "pipe", "ignore"],
      }).trim();
      if (!base) continue;
      const text = execFileSync(
        "git",
        ["show", `${base}:${ALLOWLIST_GIT_PATH}`],
        {
          cwd: ROOT,
          encoding: "utf8",
          stdio: ["ignore", "pipe", "ignore"],
        },
      );
      return parseAllowlistSource(text);
    } catch {
      // Base ref missing or allowlist did not exist yet at the merge base.
    }
  }
  return null;
}

describe("page-reads module lint", () => {
  const found = scanAll();

  it("no file outside src/page-reads/ reads page-linked data, unless listed per unit or per statement", () => {
    const bad: string[] = [];
    for (const [file, hits] of found) {
      const e = ALLOW[file];
      if (!e) {
        bad.push(
          `${file}: ${hits.length} unlisted hit(s); read through src/page-reads/ instead`,
          ...show(file, hits),
        );
        continue;
      }
      if (e.tag === "not yet moved") {
        const actual = countBy(hits, (h) => h.unit);
        const allUnits = new Set([
          ...Object.keys(actual),
          ...Object.keys(e.units),
        ]);
        for (const u of [...allUnits].sort()) {
          const got = actual[u] ?? 0;
          const want = e.units[u] ?? 0;
          if (got > want)
            bad.push(
              `${file} [${u}]: ${got} hits, allowlist says ${want}; a new read goes through src/page-reads/`,
              ...show(
                file,
                hits.filter((h) => h.unit === u),
              ),
            );
          else if (got < want)
            bad.push(
              `${file} [${u}]: ${got} hits, allowlist says ${want}; lower or remove the unit (the list only shrinks)`,
            );
        }
      } else {
        const actual = countBy(hits, stmtKey);
        const allStmts = new Set([
          ...Object.keys(actual),
          ...Object.keys(e.statements),
        ]);
        for (const s of [...allStmts].sort()) {
          const got = actual[s] ?? 0;
          const want = e.statements[s] ?? 0;
          if (got > want)
            bad.push(
              `${file}: statement "${s}" has ${got} hit(s), allowlist says ${want}`,
            );
          else if (got < want)
            bad.push(
              `${file}: statement "${s}" has ${got} hit(s), allowlist says ${want}; lower or remove it`,
            );
        }
      }
    }
    expect(bad).toEqual([]);
  });

  it("the allowlist has no stale entry, and every entry has a known tag and a reason where one is due", () => {
    const bad: string[] = [];
    for (const [file, e] of Object.entries(ALLOW)) {
      if (!found.has(file)) bad.push(`${file}: no hit left; delete the entry`);
      if (!TAGS.includes(e.tag)) bad.push(`${file}: unknown tag ${e.tag}`);
      if (e.tag === "not yet moved") {
        const vals = Object.values(e.units);
        if (vals.length === 0 || vals.some((n) => !(n > 0)))
          bad.push(`${file}: every unit count must be positive`);
      } else {
        if (!e.reason?.trim())
          bad.push(`${file}: a "${e.tag}" entry needs a reason`);
        const vals = Object.values(e.statements);
        if (vals.length === 0 || vals.some((n) => !(n > 0)))
          bad.push(`${file}: every statement count must be positive`);
      }
    }
    expect(bad).toEqual([]);
  });

  it("a prose or declaration entry carries no table import, no SQL-shaped string and no store call", () => {
    const bad: string[] = [];
    for (const [file, e] of Object.entries(ALLOW)) {
      if (e.tag === "not yet moved") continue;
      for (const h of found.get(file) ?? []) {
        const sqlish =
          /\b(select|insert|update|delete|returning|join)\b/i.test(h.text) ||
          /\bfrom\s+[a-z_.]+\s+(where|join|as|[a-z]\b)/i.test(h.text);
        // db/client.ts is the one declaration file that imports * as schema to
        // build outsideSchema (verified separately below).
        if (
          (h.kind === "table" && file !== "db/client.ts") ||
          h.kind === "query" ||
          h.kind === "meta" ||
          sqlish
        )
          bad.push(...show(file, [h]));
        if (e.tag === "prose" && h.kind === "store" && h.text !== "FILES")
          bad.push(...show(file, [h]));
      }
    }
    expect(bad).toEqual([]);
  });

  it("the allowlist only shrinks compared to the merge base (S4)", () => {
    const base = readMergeBaseAllowlist();
    if (!base) return; // Allowlist did not exist at merge base yet.
    // Ignore pre-redesign shape (old entries had `hits`, not `units`/`statements`).
    const first = Object.values(base)[0] as Record<string, unknown> | undefined;
    if (first && "hits" in first) return;
    expect(checkOnlyShrinks(base, ALLOW)).toEqual([]);
  });

  it("db/schema.ts and db/client.ts are scanned and db/client.ts PAGE_LINKED matches TABLE_EXPORTS (B2, S5)", () => {
    const schemaFile = join(SRC, "db", "schema.ts");
    expect(
      checkSchemaFile(schemaFile, readFileSync(schemaFile, "utf8")),
    ).toEqual([]);

    const clientFile = join(SRC, "db", "client.ts");
    const clientText = readFileSync(clientFile, "utf8");
    const pageLinked = extractPageLinked(clientFile, clientText);
    expect([...pageLinked].sort()).toEqual([...TABLE_EXPORTS].sort());
    expect(exportedNames(clientFile, clientText)).toEqual(["Db", "getDb"]);
    const clientHits = scanSource(clientFile, clientText);
    expect(
      clientHits.filter(
        (h) => h.kind === "store" || h.kind === "query" || h.kind === "meta",
      ),
    ).toEqual([]);
  });

  it("the module's API is exactly the reviewed list, and only index.ts (plus caller.ts from auth steps) is imported from outside (S2)", () => {
    const index = join(SRC, MODULE, "index.ts");
    const sf = ts.createSourceFile(
      index,
      readFileSync(index, "utf8"),
      ts.ScriptTarget.Latest,
      true,
    );
    const names: string[] = [];
    for (const st of sf.statements) {
      if (!ts.isExportDeclaration(st) || st.isTypeOnly) continue;
      const c = st.exportClause;
      expect(c && ts.isNamedExports(c)).toBe(true);
      if (c && ts.isNamedExports(c))
        for (const el of c.elements)
          if (!el.isTypeOnly) names.push(el.name.text);
    }
    expect(sf.statements.every((s) => ts.isExportDeclaration(s))).toBe(true);
    expect(names.sort()).toEqual(API);
    const bad: string[] = [];
    for (const f of sources(SRC)) {
      const r = rel(f);
      if (r.startsWith(MODULE)) continue;
      const text = readFileSync(f, "utf8");
      for (const spec of moduleSpecifiers(f, text)) {
        if (!spec.startsWith(".") && !spec.includes("page-reads")) continue;
        const resolved = spec.startsWith(".")
          ? resolveSpecifier(f, spec)
          : spec;
        const m = resolved.match(/\/src\/page-reads\/(.+)$/);
        if (!m) continue;
        const target = m[1];
        if (target === "index") continue;
        if (target === "caller" && CALLER_MINTERS.has(r)) continue;
        bad.push(`${r}: imports ${spec}; use src/page-reads/index.ts`);
      }
    }
    expect(bad).toEqual([]);
  });

  it("the scanner sees each kind of hit", () => {
    const f = join(SRC, "services", "probe.ts");
    const kinds = (text: string) => scanSource(f, text).map((h) => h.kind);
    expect(kinds(`import { artifacts } from "../db/schema.js";`)).toEqual([
      "table",
    ]);
    expect(kinds(`import * as s from "../db/schema.js";`)).toEqual(["table"]);
    expect(kinds(`import type { artifacts } from "../db/schema.js";`)).toEqual(
      [],
    );
    expect(kinds(`import { users } from "../db/schema.js";`)).toEqual([]);
    expect(kinds(`export { follows } from "../db/schema.js";`)).toEqual([
      "table",
    ]);
    expect(kinds(`const s = "SELECT title FROM Artifacts";`)).toEqual(["sql"]);
    expect(kinds("const s = `from/**/artifact_asks`;")).toEqual(["sql"]);
    expect(kinds(`const s = "/api/artifacts/x";`)).toEqual([]);
    expect(kinds(`const s = "Open Artifacts";`)).toEqual([]);
    expect(kinds(`const b = env.FILES;`)).toEqual(["store"]);
    expect(kinds(`const b = env["DOC_ROOM"];`)).toEqual(["store"]);
    expect(kinds(`runtimeStub(env, id).commentsList("all");`)).toEqual([
      "store",
    ]);
    expect(kinds(`db.query.inboxItems.findMany();`)).toEqual(["query"]);
    expect(kinds(`db.query[k].findMany();`)).toEqual(["query"]);
    expect(kinds(`c.req.query("status");`)).toEqual([]);
  });
});

describe("attack round 1 regression tests (B1, B2, S2, S3, S4, S5)", () => {
  const f = join(SRC, "services", "probe.ts");

  it("B1: counts every reference, tracks local aliases, keys by unit, and flags exports of table/store bindings", () => {
    const src = `
      import { artifacts } from "../db/schema.js";
      const t = artifacts;
      export const leaked = t;
      export function f1(db: any) { return db.select().from(artifacts); }
      export function f2(db: any) { return db.select().from(t); }
      export function f3(db: any) {
        const arr: any[] = [];
        arr.push(t);
        return db.select().from(arr[0]);
      }
      export function f4(env: any) {
        const b = env["FILES"];
        return b.get("k");
      }
    `;
    const hits = scanSource(f, src);
    const byUnit = countBy(hits, (h) => h.unit);
    expect(byUnit["<imports>"]).toBe(1);
    expect(byUnit.leaked).toBeGreaterThanOrEqual(2); // ref + export
    expect(byUnit.f1).toBeGreaterThanOrEqual(2); // ref + export
    expect(byUnit.f2).toBeGreaterThanOrEqual(2); // ref + export
    expect(byUnit.f3).toBeGreaterThanOrEqual(3); // ref t + ref arr + export
    expect(byUnit.f4).toBeGreaterThanOrEqual(3); // store + ref b + export
    expect(hits.some((h) => h.kind === "export" && h.unit === "leaked")).toBe(
      true,
    );
    // Export of an imported table via named re-export or default export.
    expect(
      scanSource(
        f,
        `import { artifacts } from "../db/schema.js"; export { artifacts };`,
      ).some((h) => h.kind === "export"),
    ).toBe(true);
    expect(
      scanSource(
        f,
        `import { artifacts } from "../db/schema.js"; export default artifacts;`,
      ).some((h) => h.kind === "export"),
    ).toBe(true);
  });

  it("B1: folds same-file string constants, folded store names, and catches SQL comments both raw and stripped", () => {
    const folded = scanSource(
      f,
      `const a = "arti"; const b = "facts"; const q = "select * from " + a + b;`,
    );
    expect(folded.some((h) => h.kind === "sql")).toBe(true);
    const quotedDash = scanSource(
      f,
      `const q = "select '--', title from artifacts";`,
    );
    expect(quotedDash.some((h) => h.kind === "sql")).toBe(true);
    for (const expr of [
      `env["FI" + "LES"]`,
      `env["DOC_" + "ROOM"]`,
      `env["ARTIFACT_" + "RUNTIME"]`,
      `env[\`\${'FI'}\${'LES'}\`]`,
    ]) {
      const hits = scanSource(f, `const x = ${expr};`);
      expect(
        hits.some((h) => h.kind === "store"),
        `expected store hit for ${expr}`,
      ).toBe(true);
    }
  });

  it("B2: flags drizzle metadata walks (getTableConfig, db._, Symbol.for, own-symbol reflection)", () => {
    const kinds = (text: string) => scanSource(f, text).map((h) => h.kind);
    expect(kinds(`getTableConfig(spaceMembers).foreignKeys;`)).toContain(
      "meta",
    );
    expect(kinds(`const s = db._.schema;`)).toContain("meta");
    expect(kinds(`const s = db["_"].fullSchema;`)).toContain("meta");
    expect(kinds(`Symbol.for("drizzle:SQLiteInlineForeignKeys");`)).toContain(
      "meta",
    );
    expect(kinds(`Object.getOwnPropertySymbols(spaceMembers);`)).toContain(
      "meta",
    );
    expect(kinds(`Reflect.ownKeys(spaceMembers);`)).toContain("meta");
  });

  it("S2: moduleSpecifiers catches dynamic import(), require(), and import() types into page-reads", () => {
    const specs = moduleSpecifiers(
      f,
      `
        const m = await import("../page-reads/db.js");
        const c = require("../page-reads/caller.js");
        type G = typeof import("../page-reads/guard.js");
      `,
    );
    expect(specs).toEqual([
      "../page-reads/db.js",
      "../page-reads/caller.js",
      "../page-reads/guard.js",
    ]);
  });

  it("S3: watches shares, uploads, and spaces as table imports, SQL words, and relational queries", () => {
    for (const name of ["shares", "uploads", "spaces"]) {
      expect(
        scanSource(f, `import { ${name} } from "../db/schema.js";`).map(
          (h) => h.kind,
        ),
      ).toEqual(["table"]);
      expect(
        scanSource(f, `const q = "select * from ${name}";`).map((h) => h.kind),
      ).toEqual(["sql"]);
      expect(
        scanSource(f, `db.query.${name}.findMany();`).map((h) => h.kind),
      ).toEqual(["query"]);
    }
  });

  it("S4: allowlist shrink checker rejects new files, new units, higher counts, and tag changes while allowing prose statement edits", () => {
    const base: Record<string, AllowEntry> = {
      "services/a.ts": { tag: "not yet moved", units: { foo: 3, bar: 2 } },
      "services/p.ts": {
        tag: "prose",
        reason: "copy",
        statements: { "msg [aaaaaaaaaaaa] const msg = 'spaces';": 1 },
      },
    };
    // Shrinking passes: lower count, drop a unit, or drop a file.
    expect(
      checkOnlyShrinks(base, {
        "services/a.ts": { tag: "not yet moved", units: { foo: 2 } },
      }),
    ).toEqual([]);
    // Adding a new file fails.
    expect(
      checkOnlyShrinks(base, {
        ...base,
        "services/new.ts": { tag: "not yet moved", units: { x: 1 } },
      }).length,
    ).toBeGreaterThan(0);
    // Adding a new unit fails.
    expect(
      checkOnlyShrinks(base, {
        ...base,
        "services/a.ts": {
          tag: "not yet moved",
          units: { foo: 3, bar: 2, baz: 1 },
        },
      }).length,
    ).toBeGreaterThan(0);
    // Increasing a unit count fails.
    expect(
      checkOnlyShrinks(base, {
        ...base,
        "services/a.ts": { tag: "not yet moved", units: { foo: 4, bar: 2 } },
      }).length,
    ).toBeGreaterThan(0);
    // Editing prose statements in an existing prose/declaration file is allowed
    // (the content check independently forbids SQL, table imports, query/meta, and store calls).
    expect(
      checkOnlyShrinks(base, {
        ...base,
        "services/p.ts": {
          tag: "prose",
          reason: "copy",
          statements: {
            "msg [bbbbbbbbbbbb] const msg = 'updated spaces copy';": 2,
          },
        },
      }),
    ).toEqual([]);
    // Changing a tag in either direction fails.
    expect(
      checkOnlyShrinks(base, {
        ...base,
        "services/a.ts": {
          tag: "prose",
          reason: "nope",
          statements: { "foo [aaaaaaaaaaaa] x": 1 },
        },
      }).length,
    ).toBeGreaterThan(0);
    expect(
      checkOnlyShrinks(base, {
        ...base,
        "services/p.ts": {
          tag: "not yet moved",
          units: { msg: 1 },
        },
      }).length,
    ).toBeGreaterThan(0);
    // Round-trip AST parser works on the real allowlist file.
    const parsed = parseAllowlistSource(
      readFileSync(
        join(import.meta.dirname, "page-reads-allowlist.ts"),
        "utf8",
      ),
    );
    expect(parsed).toEqual(ALLOW);
  });

  it("S5: schema check rejects a reader or query smuggled into db/schema.ts", () => {
    const schemaPath = join(SRC, "db", "schema.ts");
    const good = `
      export const spaces = sqliteTable("spaces", { id: text("id") });
      export const artifacts = sqliteTable("artifacts", {
        id: text("id"),
        spaceId: text("space_id").references(() => spaces.id),
      });
    `;
    expect(checkSchemaFile(schemaPath, good)).toEqual([]);
    const smuggled = `${good}
      export function leak(db: any) { return db.select().from(artifacts); }
    `;
    expect(checkSchemaFile(schemaPath, smuggled).length).toBeGreaterThan(0);
  });
});

describe("the 29 readers of attack round 2 fail the module lint", () => {
  const dir = join(import.meta.dirname, "fixtures", "page-reads");
  // Placed as if they were src/services/: outside the module.
  const at = (name: string) => join(SRC, "services", "attack", name);
  const files = new Map([
    [at("attacks.ts"), readFileSync(join(dir, "attacks.ts"), "utf8")],
    [at("names.ts"), readFileSync(join(dir, "names.ts"), "utf8")],
  ]);
  const ATTACKS = [
    "b1EqInSelect",
    "b2EqUnderOr",
    "b3DrizzleOrJoin",
    "b4NestedNotExists",
    "b5ScalarSubquery",
    "b6LevelAnyShare",
    "b7Distinct",
    "b7DistinctWhole",
    "b8QuotedStar",
    "b8MainQualified",
    "b8CommentBeforeTable",
    "b9UpdateReturning",
    "b9DeleteReturning",
    "b10Concat",
    "b11AliasArgOrder",
    "b12NsGetter",
    "b13FilesElem",
    "b13FilesRenamed",
    "b14SchemaNs",
    "b14Renamed",
    "b15DrizzleReturning",
    "b16ActionMismatch",
    "c1NotEq",
    "c2ScalarExistsField",
    "c3TableColumns",
    "c4ColsConst",
    "c5ImportedTableName",
    "c6RenamedImport",
    "c7LocalConst",
  ];

  it("lists all 29, each exported from the fixture", () => {
    expect(new Set(ATTACKS).size).toBe(29);
    const text = files.get(at("attacks.ts")) as string;
    for (const a of ATTACKS)
      expect(text).toMatch(new RegExp(`export function ${a}\\(`));
  });

  it("every one of them reaches a hit, so the lint fails it", () => {
    const tainted = taintedUnits(files).get(at("attacks.ts")) as Set<string>;
    expect(ATTACKS.filter((a) => !tainted.has(a))).toEqual([]);
  });

  it("each fixture file fails the lint on its own (unlisted hits)", () => {
    for (const [f, text] of files)
      expect(scanSource(f, text).length).toBeGreaterThan(0);
  });

  it("a reader written through the module's API has no hit (control)", () => {
    const f = at("good.ts");
    expect(scanSource(f, readFileSync(join(dir, "good.ts"), "utf8"))).toEqual(
      [],
    );
  });
});
