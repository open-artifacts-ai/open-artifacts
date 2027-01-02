// The one module that reads page-linked data for a caller (docs/design/page-reads.md).
// Files outside src/page-reads/ never import the page-linked tables, never name
// them in a string, and never touch the runtime, doc room or file stores:
// test/node/page-reads-module-lint.test.ts holds them to it. Import only
// from this file; the others are private to the module.

// biome-ignore assist/source/organizeImports: leaf sealed exports must evaluate before modules that import services/spaces.ts
export {
  ABOUT_SEALED_AUDIT_SQL,
  AUDIT_ARTIFACT_DETAIL_ACTIONS,
  checkNothingLeft,
  dropAuditOfPage,
  ERASE_COUNTS_TRANSFERABLE_SQL,
  HUB_FTS_HITS_SQL,
  notSealedPageSql,
  notSealedRaw,
  notSealedSql,
  publicServableRaw,
  publicServableSql,
  purgeSealed,
  SEALED_PURGE_LIMITS,
  type SealedPurgeLimits,
  sealedArtifactIds,
  sealedOkRaw,
  sealedOkSql,
  sealedRaw,
  sealedSql,
} from "./sealed.js";
// Leaf grants exports must evaluate before modules that transitively import services/artifacts.ts (shareCountSql).
export {
  ABOVE_VIEWER_GRANTS,
  anyOutsideGrantRaw,
  commenterPathSql,
  distinctGranteeCountSql,
  folderCommenterSql,
  folderRankSql,
  folderSharedIdsSql,
  folderSharerSql,
  GUEST_OWNERS_SQL,
  holdsLiveGrantRaw,
  holdsLiveGrantSql,
  inheritedGrantExistsSql,
  type MergedShare,
  mergedLevelRankSql,
  mergedRankSql,
  mergedShareRoleSql,
  mergeShares,
  ownerGrantsSql,
  type PageRef,
  pageGranteeIsGuestRaw,
  pageGranteesRaw,
  SPACE_COVER_COUNT_SQL,
  shareRank,
  shareWordOf,
} from "./grants.js";

export {
  ASK_FOLLOW_COUNT,
  decisionFollowers,
  decisionSubscriptionsEnabled,
  ERASE_ASK_FOLLOWS_SQL,
  followDecisions,
  listDecisionFollows,
  pruneDecisionFollows,
  trashDecisionFollows,
  unfollowDecisions,
} from "./decision-follows.js";
export {
  agentAction,
  agentProfile,
  ownedAgentProfile,
  canReplayAgentAction,
  pagePublisher,
  settleQueuedAgentAction,
} from "./agent-api.js";
export { listAskCandidates, readableAskHomes } from "./ask-list.js";
export {
  type AttachedParentRow,
  type AttachmentRow,
  attachmentFilterSql,
  attachmentOnlyOf,
  attachmentsOf,
  inheritsAttachmentRead,
  type LinkResult,
  linkAttachment,
  MAX_ATTACHMENTS_PER_PAGE,
  promoteAttachment,
  readableParentsOf,
  unlinkAttachment,
} from "./attachments.js";
export {
  accessQuery,
  artifactColumns,
  levelSql,
  listFilterSql,
} from "./authz-sql.js";
export { artifactByImportKey, importKeysOf } from "./import-keys.js";
export {
  type TelemetryPageMetrics,
  readTelemetryPageMetrics,
} from "./telemetry.js";
export {
  type ChunkStored,
  type ChunkUpload,
  chunkParts,
  dropChunk,
  joinedChunks,
  loadChunkUpload,
  purgeUploadChunks,
  putChunk,
} from "./upload-chunks.js";
export type { RequestCaller } from "./caller.js";
export {
  CAPS_ACTIONS,
  type CapsInput,
  type CapsRowSql,
  type CapsStatic,
  type CapsVector,
  type CapsVectorSql,
  CTX_FIELD_SOURCE,
  capsActionSql,
  capsAllows,
  capsInputsSql,
  capsSql,
  capsStaticOf,
  capsVector,
  capsVectorSql,
  inheritedCommentAccessSql,
  SQL_ACTIONS,
  type SqlAction,
} from "./caps.js";
export {
  type DecisionRow,
  ERASE_USER_WORDS_SQL,
  listDecisionRows,
  listUserDecisions,
} from "./decisions.js";
export {
  ancestorLevelsQuery,
  type FolderAccess,
  type FolderLevelInput,
  type FolderRef,
  type FolderRefs,
  type FolderRow,
  folderLevel,
  folderRead,
  folderRefs,
  folderRefsBatch,
  folderSubtreeSql,
  inheritedShares,
  inTrashedFolder,
  listInheritedShares,
  notInTrashedFolderSql,
  openedAncestors,
  openLevel,
  pageFolderRefs,
  sharedByName,
} from "./folders.js";
export {
  type InboxDecisionActorHint,
  type InboxProjectRef,
  clearInboxLaterKeys,
  type InboxBulkTarget,
  type InboxSearchUpdateRow,
  markArtifactInboxUpdatesRead,
  markInboxItemsRead,
  markThreadInboxItemsDone,
  readAgentInboxItems,
  readInboxAskRows,
  readInboxAwayCount,
  readInboxBadge,
  readHeldAskStates,
  readHeldInboxRows,
  readInboxBulkTargetsByArtifact,
  readInboxBulkTargetsByIds,
  inboxProjectRef,
  readInboxAskAgents,
  readInboxDecisionActors,
  readInboxUnreadUpdateCount,
  readInboxUnreadUpdatesPage,
  readInboxUpdateRows,
  readInboxUpdatesPage,
  readProjectsForPages,
  readVisibleFoldersForPages,
  recordInboxLaterKeys,
  setInboxUpdateState,
} from "./inbox-search.js";
export {
  agentCommentStatements,
  backfillInboxThreads,
  inboxThreadStatements,
  VISIBLE_INBOX_THREAD_SQL,
} from "./inbox-threads.js";
export {
  asksForMeSql,
  compareTitleCursor,
  encodeListCursor,
  type ListCursorRow,
  listSortSpec,
  listWhereConditions,
  type PinnedScope,
  runListBatches,
  type TitleCursorRow,
  wantsAsksForMe,
} from "./list-sort.js";
export { listensFor } from "./listens.js";
export { designBoardInVersion } from "./design-boards.js";
export { type PinResult, pinPage } from "./pins.js";
export {
  type LinkedAgentOverrideRow,
  readLinkedAgentOverrideRow,
  writeLinkedAgentOverride,
} from "./relink-agent.js";
export { recheck } from "./guard.js";
export {
  authorizePage,
  callerOfProof,
  type PageProof,
  pageOf,
} from "./proof.js";
export { touchViewerAgentLater } from "./viewer-presence.js";
export {
  captureMovedPages,
  closeRuntimeTargets,
  MAX_CLOSE,
  type MoveGate,
  moveArtifactGate,
  type TargetResult,
  TRANSFER_PERSONAL_REASON,
  transferPersonalGate,
} from "./revoke.js";
export { storeCall } from "./store-call.js";
export { personalPagesForTestPurge } from "./test-purge.js";
export {
  apnsApprovalOption,
  askExistsInStore,
  type InboxSnoozeAskNoticeTarget,
  isAskUnanswered,
  loadAuditAskThreads,
  readCommentThreads,
  readInboxAskForSnoozeNotice,
  readMobileReceipt,
  releaseAskAnswerLock,
  reserveAskAnswerLock,
  currentDecisionAudience,
  recordDecisionRecipients,
  retractAskPick,
  editAssistantCommentInStore,
  setCommentReactionInStore,
  setThreadStatus,
  toggleCommentReactionInStore,
} from "./threads.js";
export {
  hasArtifactVersion,
  loadPdfExportRow,
  type PdfExportRow,
  readableTitles,
  titleIsOwn,
} from "./titles.js";
export {
  commitNativeVersion,
  copyPage,
  indexPageVersion,
  nativeCommandState,
  nativeCreateState,
  nativeSnapshot,
  pageVersions,
  publishOrdinary,
  readNativeHtmlBody,
  restorePageVersion,
  saveDocSnapshot,
} from "./version-api.js";
export { seedPageSearch, syncPageTitle } from "./version-statement-api.js";
export {
  cleanupArtifactGraph,
  getArtifactBacklinks,
  getArtifactEntities,
  getEntityTimeline,
  getKgAutoExtractRule,
  indexArtifactGraph,
  indexCommentGraph,
  linkSupersedesDecision,
  listEntities,
  removeCommentGraph,
  reviewArtifactEntity,
  setKgAutoExtractRule,
  tagArtifactEntity,
  unlinkSupersedesDecision,
  untagArtifactEntity,
} from "./knowledge-graph.js";
export {
  libraryDestination,
  libraryPageMade,
  reserveLibraryPage,
} from "./library-assistant.js";
export { libraryFolderName, pageIsMineAlone } from "./library-thread.js";
// Depends on services/artifacts.ts; must evaluate after grants.js and sealed.js.
export {
  createSealedFolder,
  createSealedPage,
  type FolderLifecycleRow,
  folderName,
  folderTarget,
  listTrashedFolders,
  MAX_FOLDER_DEPTH,
  MAX_FOLDER_NAME,
  type MakeFolderInput,
  makeFolder,
  PURGE_FOLDER_BATCH,
  PURGE_PASS_QUERIES,
  PURGE_QUERIES,
  purgeFolders,
  RESTORE_ENQUEUE_MAX,
  renameFolder,
  restoreFolder,
  sealedRoot,
  subtreePages,
  trashFolder,
} from "./folders-lifecycle.js";

export { readPresenterNotes } from "./slides.js";

export { slidesFilterConditions } from "./slide-writes.js";
export {
  applyPublishRevisionToDoc,
  buildStoreZip,
  buildVersionArchive,
  classifyMarkdownVersionManifest,
  isUnifyMarkdownEnabled,
  isUnifyMarkdownOn,
  loadVersionMarkdownForDoc,
  type MarkdownManifestClassification,
  type MarkdownReadOnlyReason,
  type MigrateMarkdownResult,
  markdownReadOnlyReason,
  markdownReadOnlyRefusal,
  migrateEligibleMarkdownBatch,
  migrateMarkdownArtifactToDoc,
  migratedDocSeedKey,
  planTransparentMarkdownAlias,
  readLiveDocCurrentVersion,
  withMarkdownUnification,
} from "./doc-migrate.js";
export { allocateVersion } from "./version-writes.js";
export {
  CONFIRM_TOKEN_TTL_MS,
  isWideningShareChange,
  WIDEN_MAX_FOLDERS,
  WIDEN_MAX_PAGES,
  widenBounds,
} from "./confirm-effect.js";
export {
  MERGE_UNDO_MAX_ITEMS,
  MERGE_UNDO_TTL_MS,
  type MergeFolderServiceResult,
  mergeFolder,
  type UndoMergeServiceResult,
  undoMergeFolder,
} from "./folder-merge.js";
export {
  type MoveOpts,
  type MovePreviewSnapshot,
  moveArtifactFolder,
  bulkMoveSchema,
  previewBulkFolderMove,
  commitBulkFolderMove,
  moveFolder,
} from "./folder-move.js";
export {
  type AccessChangePersonGain,
  type AccessChangePersonLoss,
  type AccessChangePersonRoleShift,
  cancelFolderMoveConfirm,
  decodeFolderPathLabel,
  discardConfirmTokenEffect,
  type FolderMoveAction,
  type MoveCardAction,
  type FolderMoveConfirmRow,
  findFolderMoveConfirmByCard,
  markFolderMoveConfirmStatus,
  type ResolvedAccessChanges,
  readActorMovePreviews,
  recordFolderMoveConfirm,
  resolveConfirmTokenPeople,
  verifyMovePreviewFresh,
} from "./folder-move-confirm.js";
export {
  deleteFolderShare,
  listFolderInheritedShares,
  listFolderShares,
  putFolderShare,
} from "./folder-shares.js";
export {
  backfillProjectLink,
  deleteProjectLink,
  linkedFolderFor,
  listProjectLinks,
  putProjectLink,
} from "./folder-project-links.js";
export {
  AUTO_FILE_MIN_SCORE,
  deriveSuggestedFolderName,
  resolveFolderPath,
  suggestFolders,
} from "./folder-suggest.js";
export {
  CLOSE_MATCHES,
  clearMemoryAlwaysOnOnRename,
  clearMemoryAlwaysOnStmts,
  ensureMemoryRoot,
  ensureProjectFolder,
  forgetMemory,
  formatMemoryReaches,
  type LoadedAlwaysOnItem,
  loadAlwaysOnForInstructions,
  loadMemory,
  MEMORY_FILE,
  MEMORY_ROOT_NAME,
  type MemoryConsentSummary,
  alwaysOnSessionCharsFor,
  liveMemoryMemberGuard,
  mayCreate as mayCreateMemory,
  memoryCloseMatches,
  memoryConsentSummary,
  memoryFolderMeta,
  memoryForgetTarget,
  demoteMemoryAlwaysOn,
  memoryItemForAlwaysOnToggle,
  parseStoredSources,
  projectFolder,
  projectFolderNames,
  SAVE_MESSAGE,
  type SaveMemoryCoreResult,
  saveMemory,
  saveMemoryCore,
  touchMemoryUsage,
  versionWrittenGuard,
} from "./memory.js";
export {
  confirmMemoryAlwaysOnProposal,
  deletePendingMemoryAlwaysOnProposal,
  discardMemoryAlwaysOnProposal,
  findMemoryAlwaysOnProposalByCard,
  findPendingMemoryAlwaysOnProposal,
  listRejectedMemoryAlwaysOnCards,
  type MemoryAlwaysOnCardRef,
  isDiscardedV1ProposalOption,
  MEMORY_ALWAYS_ON_CONFIRM_PREFIX,
  MEMORY_ALWAYS_ON_DISCARD_PREFIX,
  MEMORY_ALWAYS_ON_REJECT_PREFIX,
  type MemoryAlwaysOnProposalRow,
  readMemoryAlwaysOnDiscardState,
  recordMemoryAlwaysOnProposal,
  rejectMemoryAlwaysOnProposal,
} from "./memory-always-on.js";
export { memoryRead, memorySearch } from "./memory-l2.js";
export { purgeTenantRecall, reconcileTenantRecall } from "./recall-platform.js";
export { embedUserWords } from "./word-embeddings.js";
export {
  drainRecallDeletes,
  HAS_RECALL_VECTORS_SQL,
} from "./recall-vectors.js";
export { embedMemoryPages, reconcileUserWords } from "./memory-recall.js";
export { decodeLibraryCursor, searchSlice } from "./library-fusion.js";
export {
  type LibraryBenchMatrixQuery,
  type LibraryBenchMatrixResult,
  type LibraryBenchQueryInput,
  type LibraryBenchQueryResult,
  type LibraryBenchVectorStores,
  runLibraryBenchMatrix,
  runLibraryBenchQuery,
} from "./library-bench.js";
export { indexLibrary } from "./library-index.js";
export { runTestLibraryIndex } from "./test-library-index.js";
export {
  pageOpeningSql,
  pageVectorSql,
  type SearchCredential,
  stillReadable,
} from "./library-lookup.js";
export {
  isScopeCap,
  scopeCapStatements,
  scopeFullRefusal,
} from "./memory-cap.js";
export { dedupLegacyUserWords } from "./user-words.js";
export {
  memoryPredicate,
  refuseMemoryWrite,
  withMemoryShapeGuard,
} from "./memory-guard-check.js";
export {
  applyInlineEdit,
  applyInlineEditSource,
  assertInlineEditEligible,
  assertInlineEditSourceEligible,
  authorizeInlineEdit,
  buildSignatureRequestCreateStmts,
  connectInlineEditRoom,
  INLINE_EDIT_GC_GRACE_MS,
  type OnInlineEditCommitted,
  persistInlineEditFromRoom,
  readVersionSnapshotForSigning,
  type SignatureRequestCreateParams,
  type SigningManifestFile,
  type SigningVersionSnapshot,
  sweepSupersededInlineEditKeys,
} from "./inline-edit.js";
export {
  applySlidesEdit,
  authorizeSlidesEdit,
} from "./slides-edit.js";
export {
  assignArtifactSlug,
  clearSlugRedirectIfLiveStmt,
  deleteTransferredSlugRedirectsStmt,
  handleChangeStmts,
  isSlugUniqueConflict,
  MAX_SLUG_ATTEMPTS,
  ownerHandleOf,
  pickRestoreSlug,
  type PublicPageOg,
  publicOgForPage,
  type ResolvedSlugTarget,
  resolveSlugTarget,
  setArtifactSlug,
} from "./slugs.js";
export { docImageExists, getDocImage, uploadDocImage } from "./doc-images.js";

export { ownsRealPage } from "./owner-pages.js";
export { enqueueXShare, serveXShare, xShareSummary } from "./xshare.js";

export {
  matchesLiveQuote,
  readDocState,
  resolveLiveQuote,
  resolveVersionDocQuote,
} from "./doc-state.js";
export { applyLivePresentationAction } from "./live-presentation.js";
export {
  broadcastAiStatus,
  assistantFollowsThread,
  assistantPrivateRecordPage,
  assistantRestoreTarget,
  enqueueHostedAiCommentReply,
  pauseHostedAi,
  type HostedAiStatusFrame,
  mintHostedAiJobCaller,
  sameConfigActor,
  readLiveDocText,
} from "./hosted-ai.js";
export {
  tenantStores,
  transferDoSnapshot,
  type PageStores,
} from "./tenant-stores.js";

// Hosted access depends on grants.js and sealed.js.
export {
  reviewedAskTarget,
  reviewedPlacementGuard,
  withdrawReviewedAsk,
} from "./ask-change.js";
export {
  reviewedAttachment,
  applyReviewedAttachment,
} from "./attachment-change.js";

export {
  reviewedAccess,
  accessBatch,
  type AccessDecision,
} from "./access-review.js";
export {
  reviewedTrashTarget,
  trashBatch,
  type TrashDecision,
} from "./trash-review.js";
export { signatureCommitGuard } from "./signature-review.js";

export { readContinuationUpdates } from "./inbox-continuations.js";
export {
  type CapturedAttachmentInput,
  ensurePrivateCapturesFolder,
  publishCapturedAttachment,
  publishCapturedPdf,
  resolvePrivateCaptureFolder,
} from "./email-capture.js";
export {
  type PublishMeetingMarkdownInput,
  publishMeetingMarkdown,
  type ResolvedMeetingFolder,
  resolveMeetingFolder,
} from "./meeting-capture.js";
export {
  deleteAssistantAvatarBlob,
  getAssistantAvatarBlob,
  putAssistantAvatarBlob,
} from "./assistant-avatars.js";
export {
  claimLibraryPictures,
  deleteLibraryThreadPictures,
  getLibraryPicture,
  type LibraryPictureHit,
  libraryPicturesOf,
  libraryPictureStillOwned,
  putLibraryPicture,
  releaseLibraryPictures,
  reserveLibraryPicture,
  signLibraryPicture,
  sweepLibraryPictures,
} from "./library-thread-pictures.js";
