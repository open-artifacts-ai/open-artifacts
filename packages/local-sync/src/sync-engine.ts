import { createHash } from "node:crypto";
import { lstatSync, readFileSync } from "node:fs";
import { join } from "node:path";
import * as Y from "yjs";
import {
  deleteLocalFileSafe,
  LocalConcurrentEditError,
  writeLocalFileAtomic,
} from "./atomic-write.ts";
import { decideSyncAction, writeConflictCopySafe } from "./conflict-policy.ts";
import { diskIdentity } from "./path-utils.ts";
import {
  assertContainedLocalFile,
  isConflictCopy,
  LocalSafetyError,
  type ScannedFile,
  type SkippedFile,
  type SyncFileKind,
  scanSyncedFolder,
} from "./safety.ts";
import type {
  SyncedFileRecord,
  SyncPrompt,
  SyncStateStore,
} from "./state-store.ts";
import {
  type FolderWatchHandle,
  type WatcherMode,
  type WatchFn,
  watchWithFallback,
} from "./watcher.ts";
import {
  applyMarkdownToYDoc,
  includesDocUpdate,
  mergeYjsUpdates,
} from "./yjs-doc-sync.ts";

export interface RemoteArtifactEntry {
  readonly artifactId: string;
  /** Valid local relative path, or `null` if the web title is extensionless or unsafe as a local path. */
  readonly relPath: string | null;
  readonly format: SyncFileKind;
  readonly remoteFormat?: string;
  readonly version: number;
  /** Real SHA-256 hex if known from listing, or `null` when summary omits digest (`ArtifactSummarySchema`). */
  readonly contentHash: string | null;
  readonly deleted?: boolean;
  readonly owned?: boolean;
}

export interface RemoteVersionMeta {
  readonly version: number;
  readonly entry: string;
  readonly contentHash: string | null;
}

export interface RemoteArtifactContent {
  readonly artifactId: string;
  readonly version: number;
  readonly contentHash: string;
  readonly bytes: Uint8Array;
  readonly yjsUpdate?: Uint8Array | null;
}

export interface RemotePublishResult {
  readonly liveDoc?: boolean;
  readonly yjsState?: Uint8Array;
  readonly artifactId: string;
  readonly version: number;
  readonly contentHash: string;
}

interface RemoteAction {
  instanceOrigin: string;
  artifactId: string;
  signal?: AbortSignal;
}

export interface RemoteSyncClient {
  fetchLiveDoc?(
    opts: RemoteAction,
  ): Promise<RemoteArtifactContent & { yjsUpdate: Uint8Array }>;
  /** Adapters without folder provisioning use the local folder id as their namespace. */
  createRemoteFolder?(opts: {
    instanceOrigin: string;
    name: string;
    signal?: AbortSignal;
  }): Promise<string>;
  renameRemoteFile?(opts: RemoteAction & { relPath: string }): Promise<void>;
  restoreRemoteFile?(opts: RemoteAction): Promise<void>;
  listRemoteFiles(opts: {
    instanceOrigin: string;
    remoteFolderId: string | null;
    signal?: AbortSignal;
  }): Promise<readonly RemoteArtifactEntry[]>;
  fetchRemoteVersionMeta?(opts: {
    instanceOrigin: string;
    artifactId: string;
    version?: number;
    signal?: AbortSignal;
  }): Promise<RemoteVersionMeta>;
  fetchRemoteContent(opts: {
    instanceOrigin: string;
    artifactId: string;
    version?: number;
    signal?: AbortSignal;
  }): Promise<RemoteArtifactContent>;
  publishFile(opts: {
    requireLiveDoc?: boolean;
    instanceOrigin: string;
    remoteFolderId: string | null;
    artifactId: string | null;
    relPath: string;
    format: SyncFileKind;
    remoteFormat?: string;
    bytes: Uint8Array;
    yjsUpdate?: Uint8Array | null;
    expectedVersion: number | null;
    signal?: AbortSignal;
  }): Promise<RemotePublishResult>;
  archiveRemoteFile?(opts: {
    instanceOrigin: string;
    artifactId: string;
    signal?: AbortSignal;
  }): Promise<void>;
}

export class OfflineSyncError extends Error {
  constructor(
    message: string,
    readonly statusCode?: number,
  ) {
    super(message);
    this.name = "OfflineSyncError";
  }
}

export class VersionConflictError extends Error {
  constructor(
    readonly currentVersion: number | null,
    message = "Remote artifact version conflict",
  ) {
    super(message);
    this.name = "VersionConflictError";
  }
}

const OFFLINE_NODE_CODES = new Set([
  "ECONNREFUSED",
  "ECONNRESET",
  "ENOTFOUND",
  "ETIMEDOUT",
  "EAI_AGAIN",
  "ENETUNREACH",
  "EHOSTUNREACH",
  "UND_ERR_CONNECT_TIMEOUT",
  "UND_ERR_SOCKET",
]);

function isAbortError(err: unknown): boolean {
  return err instanceof Error && err.name === "AbortError";
}

function throwIfAborted(signal?: AbortSignal): void {
  if (!signal?.aborted) return;
  const err = new Error("Sync pass aborted");
  err.name = "AbortError";
  throw err;
}

/**
 * Classifies genuine offline/network transport failures without misclassifying
 * AbortError, HTTP redirect rejections, or programming TypeErrors.
 */
export function isOfflineSyncError(err: unknown): boolean {
  if (err instanceof OfflineSyncError) return true;
  if (isAbortError(err)) return false;
  if (err && typeof err === "object") {
    const code = (err as { code?: unknown }).code;
    if (typeof code === "string" && OFFLINE_NODE_CODES.has(code)) return true;
    const cause = (err as { cause?: unknown }).cause;
    if (cause && typeof cause === "object") {
      const causeCode = (cause as { code?: unknown }).code;
      if (typeof causeCode === "string" && OFFLINE_NODE_CODES.has(causeCode)) {
        return true;
      }
    }
  }
  if (err instanceof TypeError) {
    return (
      !/redirect/i.test(err.message) &&
      /fetch failed|failed to fetch|network/i.test(err.message)
    );
  }
  return false;
}

export type FolderSyncStatus =
  | "synced"
  | "syncing"
  | "paused"
  | "offline"
  | "error";

interface FolderActions {
  /** Confirmed artifact bindings. Inactive folders keep their last verified files. */
  readonly syncedArtifactIds?: readonly string[];
  readonly prompt?: SyncPrompt;
  readonly trashedFiles?: readonly { artifactId: string; relPath: string }[];
}

export interface FolderSyncPassResult extends FolderActions {
  readonly queuedEditCount?: number;
  readonly folderId: string;
  readonly status: FolderSyncStatus;
  readonly syncedCount: number;
  readonly pendingCount: number;
  readonly uploaded: number;
  readonly pulled: number;
  readonly merged: number;
  readonly conflictCopies: number;
  readonly deletedLocal: number;
  readonly archivedRemote: number;
  readonly skippedFiles: readonly SkippedFile[];
  readonly needsRescan?: boolean;
  readonly errorMessage?: string;
}

// Do not pass through arbitrary server bodies, OS errors or credentials to chrome.
export const FOLDER_UNAVAILABLE = "Folder unavailable on this computer";
function publicFailure(message?: string): string {
  if (message === "Failed to publish remote artifact (400)") return message;
  if (
    message === FOLDER_UNAVAILABLE ||
    /^(EACCES|EPERM|ENOENT|ENOTDIR):/.test(message ?? "")
  )
    return FOLDER_UNAVAILABLE;
  if (message === "Failed to list remote artifacts (404)")
    return "The workspace folder could not be found.";
  if (message === "401 Unauthorized" || message?.endsWith("(401)"))
    return "Sign in again to sync this folder (401).";
  if (message?.startsWith("Could not create live Doc"))
    return "The workspace could not create this Doc. Your file is saved on disk.";
  if (message === "403 Forbidden" || message?.endsWith("(403)"))
    return "You no longer have permission to sync this folder.";
  if (
    message ===
      "The folder appears empty. Check that the drive is connected." ||
    message === "Could not rename this page."
  )
    return message;
  return "Could not sync this folder. Check your workspace access and file permissions.";
}

export interface FolderSyncSnapshot extends FolderActions {
  readonly serverUnreachable: boolean;
  readonly queuedEditCount: number;
  readonly nextRetryAt: number | null;
  readonly folderId: string;
  readonly status: FolderSyncStatus;
  readonly syncedCount: number;
  readonly pendingCount: number;
  readonly skippedFiles: readonly SkippedFile[];
  readonly lastSyncedAt: number | null;
  readonly errorMessage?: string;
  readonly watcherMode: WatcherMode | null;
}

export interface SyncFolderOnceOptions {
  readonly requireLiveDoc?: (folderId: string, path: string) => boolean;
  readonly confirmedDeletes?: readonly string[];
  readonly restorePaths?: ReadonlyMap<string, string>;
  readonly store: SyncStateStore;
  readonly remote: RemoteSyncClient;
  readonly instanceOrigin: string;
  readonly folderId: string;
  readonly signal?: AbortSignal;
  readonly now?: () => number;
  readonly platform?: NodeJS.Platform;
  readonly maxFileBytes?: number;
}

function groupByHash<T>(files: T[], key: (f: T) => string | null) {
  const groups = new Map<string, T[]>();
  for (const file of files) {
    const hash = key(file);
    if (!hash) continue;
    const group = groups.get(hash);
    if (group) group.push(file);
    else groups.set(hash, [file]);
  }
  return groups;
}

function sha256Hex(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

function buildYjsStateFromMarkdown(
  baseState: Uint8Array | null,
  markdown: string,
):
  | { ok: true; state: Uint8Array; update: Uint8Array; markdown: string }
  | { ok: false; error: string } {
  const doc = new Y.Doc();
  try {
    if (baseState && baseState.byteLength > 0) {
      Y.applyUpdate(doc, baseState);
    }
    const applied = applyMarkdownToYDoc(doc, markdown);
    if (!applied.ok) {
      return {
        ok: false,
        error: `Document exceeds max collaborative doc size (${applied.sizeBytes} > ${applied.limitBytes} bytes)`,
      };
    }
    return {
      ok: true,
      state: Y.encodeStateAsUpdate(doc),
      update: applied.update,
      markdown: applied.markdown,
    };
  } catch (err) {
    return {
      ok: false,
      error: err instanceof Error ? err.message : "Failed to update Yjs doc",
    };
  } finally {
    doc.destroy();
  }
}

function buildRemoteYjsState(
  baseState: Uint8Array | null,
  remoteContent: RemoteArtifactContent,
): Uint8Array {
  const doc = new Y.Doc();
  try {
    if (baseState && baseState.byteLength > 0) {
      Y.applyUpdate(doc, baseState);
    }
    if (remoteContent.yjsUpdate && remoteContent.yjsUpdate.byteLength > 0) {
      Y.applyUpdate(doc, remoteContent.yjsUpdate);
    } else {
      const md = Buffer.from(remoteContent.bytes).toString("utf8");
      const applied = applyMarkdownToYDoc(doc, md);
      if (!applied.ok) {
        throw new LocalSafetyError(
          "oversized",
          `Remote doc exceeds limit (${applied.sizeBytes} bytes)`,
        );
      }
    }
    return Y.encodeStateAsUpdate(doc);
  } finally {
    doc.destroy();
  }
}

/**
 * Executes a single two-way reconciliation pass for one synced folder.
 * Honors Q5 (`yjs_plus_versions_no_diff_ui`) and protects against TOCTOU overwrites,
 * skipped/truncated/unmounted-root bulk archiving, and web rename churn.
 */
export async function syncFolderOnce(
  opts: SyncFolderOnceOptions,
): Promise<FolderSyncPassResult> {
  throwIfAborted(opts.signal);
  const now = opts.now ?? Date.now;
  const folder = opts.store.getFolder(opts.instanceOrigin, opts.folderId);
  if (!folder) {
    throw new Error(`Unknown synced folder: ${opts.folderId}`);
  }

  const { store, instanceOrigin, folderId } = opts;
  const prompt = store.getPrompt(instanceOrigin, folderId);
  // An ID alone can be a pending upload or an unhydrated Doc. A completed
  // baseline survives a local edit while the remote is unavailable.
  const inactiveBindings = (
    files: readonly SyncedFileRecord[],
    excluded = isConflictCopy,
  ) =>
    files.flatMap((f) =>
      f.artifactId &&
      !excluded(f.relPath) &&
      (f.syncState === "synced" ||
        (f.baseVersion !== null &&
          f.baseHash &&
          (f.format !== "doc" || f.yjsState)))
        ? [f.artifactId]
        : [],
    );
  const paused = (action?: SyncPrompt): FolderSyncPassResult => {
    const files =
      action?.kind === "attach"
        ? []
        : store.listFiles(instanceOrigin, folderId);
    return {
      folderId,
      status: "paused",
      prompt: action,
      syncedArtifactIds: folder.remoteFolderId ? inactiveBindings(files) : [],
      syncedCount: action
        ? 0
        : files.filter((f) => f.syncState === "synced").length,
      pendingCount:
        action?.kind === "confirm-delete" ? action.artifactIds.length : 0,
      uploaded: 0,
      pulled: 0,
      merged: 0,
      conflictCopies: 0,
      deletedLocal: 0,
      archivedRemote: 0,
      skippedFiles: [],
    };
  };
  if (
    folder.paused ||
    prompt?.kind === "attach" ||
    (prompt && !opts.confirmedDeletes)
  )
    return paused(prompt);

  const verifyRoot = () => {
    const stat = lstatSync(folder.rootPath);
    if (
      !stat.isDirectory() ||
      (folder.rootId && diskIdentity(stat) !== folder.rootId)
    )
      throw new Error(
        "The synced folder has changed. Check that the drive is connected.",
      );
  };
  let scan: ReturnType<typeof scanSyncedFolder>;
  try {
    verifyRoot();
    scan = scanSyncedFolder(folder.rootPath, {
      platform: opts.platform,
      maxFileBytes: opts.maxFileBytes,
    });
  } catch {
    const tracked = opts.store.listFiles(opts.instanceOrigin, folder.folderId);
    return {
      folderId: folder.folderId,
      status: "error",
      syncedArtifactIds: folder.remoteFolderId ? inactiveBindings(tracked) : [],
      syncedCount: tracked.filter((f) => f.syncState === "synced").length,
      pendingCount: tracked.filter((f) => f.syncState !== "synced").length,
      uploaded: 0,
      pulled: 0,
      merged: 0,
      conflictCopies: 0,
      deletedLocal: 0,
      archivedRemote: 0,
      skippedFiles: [],
      errorMessage: FOLDER_UNAVAILABLE,
    };
  }

  const storedFiles = opts.store.listFiles(
    opts.instanceOrigin,
    folder.folderId,
  );
  const storedByPath = new Map<string, SyncedFileRecord>();
  const storedByArtifactId = new Map<string, SyncedFileRecord>();
  for (const rec of storedFiles) {
    storedByPath.set(rec.relPath, rec);
    if (rec.artifactId) {
      storedByArtifactId.set(rec.artifactId, rec);
    }
  }

  const localByPath = new Map<string, ScannedFile>();
  for (const file of scan.files) {
    localByPath.set(file.relPath, file);
  }
  const skippedSet = new Set<string>(scan.skipped.map((s) => s.relPath));

  const protectedPath = (path: string) => {
    if (isConflictCopy(path)) return true;
    let parent = path;
    while (parent) {
      if (skippedSet.has(parent)) return true;
      const slash = parent.lastIndexOf("/");
      if (slash < 0) return false;
      parent = parent.slice(0, slash);
    }
    return false;
  };
  let remoteFolderId = folder.remoteFolderId;
  let remoteEntries: readonly RemoteArtifactEntry[];
  try {
    if (!remoteFolderId) {
      remoteFolderId = opts.remote.createRemoteFolder
        ? await opts.remote.createRemoteFolder({
            instanceOrigin,
            name: folder.displayName,
            signal: opts.signal,
          })
        : folderId;
      throwIfAborted(opts.signal);
      store.bindFolder(instanceOrigin, folderId, remoteFolderId);
    }
    const detached = store.detachedIds(instanceOrigin, folderId);
    const entries = await opts.remote.listRemoteFiles({
      instanceOrigin: opts.instanceOrigin,
      remoteFolderId,
      signal: opts.signal,
    });
    remoteEntries = entries
      .filter((entry) => !detached.has(entry.artifactId))
      .map((entry) => {
        const path = opts.restorePaths?.get(entry.artifactId);
        return path ? { ...entry, relPath: path } : entry;
      });
  } catch (err) {
    if (isAbortError(err)) throw err;
    if (isOfflineSyncError(err)) {
      let pendingCount = 0;
      const ts = now();
      for (const local of scan.files) {
        const stored = storedByPath.get(local.relPath);
        if (
          !protectedPath(local.relPath) &&
          (!stored || stored.baseHash !== local.sha256)
        ) {
          pendingCount += 1;
          opts.store.upsertFile(opts.instanceOrigin, {
            folderId: folder.folderId,
            relPath: local.relPath,
            artifactId: stored?.artifactId ?? null,
            format: local.kind,
            baseVersion: stored?.baseVersion ?? null,
            baseHash: stored?.baseHash ?? null,
            localHash: local.sha256,
            diskId: local.diskId,
            localMtimeMs: local.mtimeMs,
            yjsState: stored?.yjsState ?? null,
            syncState: "offline",
            lastError: "Offline — queued for sync",
            updatedAt: ts,
          });
        }
      }
      return {
        folderId: folder.folderId,
        status: "offline",
        syncedArtifactIds: remoteFolderId
          ? inactiveBindings(storedFiles, protectedPath)
          : [],
        syncedCount: opts.store
          .listFiles(opts.instanceOrigin, folder.folderId)
          .filter((f) => f.syncState === "synced" && !protectedPath(f.relPath))
          .length,
        pendingCount,
        uploaded: 0,
        pulled: 0,
        merged: 0,
        conflictCopies: 0,
        deletedLocal: 0,
        archivedRemote: 0,
        skippedFiles: scan.skipped,
        errorMessage: err instanceof Error ? err.message : "Offline",
      };
    }
    return {
      folderId: folder.folderId,
      status: "error",
      syncedArtifactIds: remoteFolderId
        ? inactiveBindings(storedFiles, protectedPath)
        : [],
      syncedCount: storedFiles.filter(
        (f) => f.syncState === "synced" && !protectedPath(f.relPath),
      ).length,
      pendingCount: storedFiles.filter((f) => f.syncState !== "synced").length,
      uploaded: 0,
      pulled: 0,
      merged: 0,
      conflictCopies: 0,
      deletedLocal: 0,
      archivedRemote: 0,
      skippedFiles: scan.skipped,
      errorMessage: err instanceof Error ? err.message : String(err),
    };
  }

  throwIfAborted(opts.signal);

  const remoteById = new Map(
    remoteEntries.filter((e) => !e.deleted).map((e) => [e.artifactId, e]),
  );
  const missing = storedFiles.filter(
    (f) =>
      f.artifactId &&
      f.baseHash &&
      remoteById.has(f.artifactId) &&
      !localByPath.has(f.relPath) &&
      !protectedPath(f.relPath),
  );
  const pendingDeletes: string[] = [];
  if (!scan.truncated) {
    // Match before handling either end of a move, regardless of path ordering.
    // Unknown-id rows can be the destination queued during an offline pass.
    const candidates = scan.files.filter(
      (f) => !storedByPath.get(f.relPath)?.artifactId,
    );
    const byIdentity = new Map(
      candidates.filter((f) => f.diskId).map((f) => [f.diskId, f]),
    );
    const moves = new Map(
      missing.map((f) => [f, byIdentity.get(f.diskId ?? null)]),
    );
    const used = new Set(moves.values());
    const byHash = groupByHash(
      candidates.filter((f) => !used.has(f)),
      (f) => f.sha256,
    );
    const oldByHash = groupByHash(
      missing.filter((f) => !moves.get(f)),
      (f) => f.localHash,
    );
    for (const prior of missing) {
      const id = prior.artifactId;
      if (!id) continue;
      const sameFile = moves.get(prior);
      const matches = sameFile ? [sameFile] : byHash.get(prior.localHash ?? "");
      if (!matches?.length) {
        pendingDeletes.push(id);
        continue;
      }
      if (
        matches.length !== 1 ||
        (!sameFile && oldByHash.get(matches[0].sha256)?.length !== 1)
      ) {
        return {
          ...paused(),
          status: "error",
          errorMessage:
            "Several files have the same contents. Rename one at a time to keep their history.",
        };
      }
      const next = matches[0];
      if (!next || !opts.remote.renameRemoteFile)
        return {
          ...paused(),
          status: "error",
          errorMessage: "Could not rename this page.",
        };
      try {
        throwIfAborted(opts.signal);
        await opts.remote.renameRemoteFile({
          instanceOrigin,
          artifactId: id,
          relPath: next.relPath,
          signal: opts.signal,
        });
        throwIfAborted(opts.signal);
        store.renameFile(instanceOrigin, folderId, prior.relPath, next.relPath);
        const moved = { ...prior, relPath: next.relPath };
        storedByPath.delete(prior.relPath);
        storedByPath.set(next.relPath, moved);
        storedByArtifactId.set(id, moved);
      } catch (err) {
        if (isAbortError(err)) throw err;
        return {
          ...paused(),
          status: isOfflineSyncError(err) ? "offline" : "error",
          queuedEditCount: scan.files.filter(
            (f) =>
              !protectedPath(f.relPath) &&
              storedByPath.get(f.relPath)?.baseHash !== f.sha256,
          ).length,
          errorMessage: err instanceof Error ? err.message : String(err),
        };
      }
    }

    // Confirmation is for the precise batch presented, never a generic resume.
    const confirmed =
      prompt?.kind === "confirm-delete" &&
      opts.confirmedDeletes &&
      pendingDeletes.length === opts.confirmedDeletes.length &&
      pendingDeletes.every(
        (id, i) =>
          id === opts.confirmedDeletes?.[i] && id === prompt.artifactIds[i],
      );
    if (
      (pendingDeletes.length > 5 || prompt) &&
      pendingDeletes.length &&
      !confirmed
    ) {
      store.setDeletePrompt(instanceOrigin, folderId, pendingDeletes);
      return paused({ kind: "confirm-delete", artifactIds: pendingDeletes });
    }
    if (prompt) store.setDeletePrompt(instanceOrigin, folderId, null);
    if (
      !folder.rootId &&
      !confirmed &&
      scan.files.length === 0 &&
      scan.skipped.length === 0 &&
      storedFiles.length >= 2
    ) {
      return {
        ...paused(),
        status: "error",
        errorMessage:
          "The folder appears empty. Check that the drive is connected.",
      };
    }
  }

  const remoteByPath = new Map<string, RemoteArtifactEntry>();
  // A tracked path can be nested or have an extension omitted from its title.
  // Always bind by id, even when the file is absent on disk.
  const boundArtifactIds = new Set<string>();
  for (const entry of remoteEntries) {
    if (entry.deleted) continue;
    const existing = storedByArtifactId.get(entry.artifactId);
    if (!existing) continue;
    boundArtifactIds.add(entry.artifactId);
    remoteByPath.set(existing.relPath, entry);
  }
  // Pass 2: Map remaining untracked remote artifacts with valid local relPaths, sorted
  // deterministically by artifactId so duplicate remote titles never silently clobber
  // a tracked binding or an earlier entry.
  const untrackedRemote = remoteEntries
    .filter(
      (entry): entry is RemoteArtifactEntry & { readonly relPath: string } =>
        !entry.deleted &&
        !boundArtifactIds.has(entry.artifactId) &&
        entry.relPath !== null,
    )
    .sort((a, b) => a.artifactId.localeCompare(b.artifactId));
  for (const entry of untrackedRemote) {
    if (
      remoteByPath.has(entry.relPath) ||
      storedByPath.get(entry.relPath)?.artifactId
    )
      continue;
    remoteByPath.set(entry.relPath, entry);
  }

  const allPaths = new Set<string>([
    ...localByPath.keys(),
    ...remoteByPath.keys(),
    ...storedByPath.keys(),
  ]);
  const sortedPaths = [...allPaths].sort();

  let uploaded = 0;
  let pulled = 0;
  let merged = 0;
  let conflictCopies = 0;
  let deletedLocal = 0;
  const trashedFiles: { artifactId: string; relPath: string }[] = [];
  let sawOffline = false;
  let sawError = scan.truncated;
  let needsRescan = false;
  let firstErrorMessage: string | undefined = scan.truncated
    ? "Local folder scan truncated; skipped remote archiving"
    : undefined;

  const readContainedBytes = (relPath: string): Uint8Array => {
    const info = assertContainedLocalFile(folder.rootPath, relPath, {
      platform: opts.platform,
      maxFileBytes: opts.maxFileBytes,
    });
    return readFileSync(info.realPath);
  };

  const pullIntoLocal = async (
    relPath: string,
    remoteEntry: RemoteArtifactEntry,
    expectedPreWriteSha256: string | null,
    prefetched?: RemoteArtifactContent,
  ): Promise<void> => {
    const content =
      prefetched ??
      (await opts.remote.fetchRemoteContent({
        instanceOrigin: opts.instanceOrigin,
        artifactId: remoteEntry.artifactId,
        version: remoteEntry.version,
        signal: opts.signal,
      }));
    throwIfAborted(opts.signal);
    const written = writeLocalFileAtomic(
      folder.rootPath,
      relPath,
      content.bytes,
      {
        platform: opts.platform,
        maxFileBytes: opts.maxFileBytes,
        expectedPreWriteSha256,
      },
    );
    let nextYjsState: Uint8Array | null = null;
    if (remoteEntry.format === "doc") {
      nextYjsState = buildRemoteYjsState(null, content);
    }
    opts.store.upsertFile(opts.instanceOrigin, {
      folderId: folder.folderId,
      relPath,
      artifactId: content.artifactId,
      format: remoteEntry.format,
      baseVersion: content.version,
      baseHash: written.sha256,
      localHash: written.sha256,
      diskId: written.diskId,
      localMtimeMs: written.mtimeMs,
      yjsState: nextYjsState,
      syncState: "synced",
      lastError: null,
      updatedAt: now(),
    });
    pulled += 1;
  };

  const runYjsMerge = async (
    relPath: string,
    localBytes: Uint8Array,
    localSha: string,
    remoteEntry: RemoteArtifactEntry,
    stored: SyncedFileRecord | undefined,
    prefetched?: RemoteArtifactContent,
  ): Promise<void> => {
    const remoteContent =
      prefetched ??
      (await opts.remote.fetchRemoteContent({
        instanceOrigin: opts.instanceOrigin,
        artifactId: remoteEntry.artifactId,
        version: remoteEntry.version,
        signal: opts.signal,
      }));
    throwIfAborted(opts.signal);
    const baseState = stored?.yjsState ?? null;
    const localUtf8 = Buffer.from(localBytes).toString("utf8");
    const localBuilt = buildYjsStateFromMarkdown(baseState, localUtf8);
    if (!localBuilt.ok) {
      sawError = true;
      firstErrorMessage ??= localBuilt.error;
      opts.store.upsertFile(opts.instanceOrigin, {
        folderId: folder.folderId,
        relPath,
        artifactId: remoteEntry.artifactId,
        format: "doc",
        baseVersion: stored?.baseVersion ?? null,
        baseHash: stored?.baseHash ?? null,
        localHash: localSha,
        diskId: localByPath.get(relPath)?.diskId,
        localMtimeMs: localByPath.get(relPath)?.mtimeMs ?? null,
        yjsState: baseState,
        syncState: "error",
        lastError: localBuilt.error,
        updatedAt: now(),
      });
      return;
    }

    const remoteState = buildRemoteYjsState(baseState, remoteContent);
    const updates: Uint8Array[] = [];
    if (baseState && baseState.byteLength > 0) updates.push(baseState);
    updates.push(localBuilt.state, remoteState);

    const converged = mergeYjsUpdates(updates);
    const mergedBytes = Buffer.from(converged.markdown, "utf8");

    // Publish FIRST before mutating local disk so any publish failure (500, offline, 409,
    // doc-format refusal) leaves disk and base untouched and retries never duplicate text.
    const published = await opts.remote.publishFile({
      instanceOrigin: opts.instanceOrigin,
      remoteFolderId,
      artifactId: remoteContent.artifactId,
      relPath,
      format: "doc",
      remoteFormat: remoteEntry.remoteFormat,
      bytes: mergedBytes,
      yjsUpdate: converged.state,
      expectedVersion: remoteContent.version,
      signal: opts.signal,
    });

    try {
      const written = writeLocalFileAtomic(
        folder.rootPath,
        relPath,
        mergedBytes,
        {
          platform: opts.platform,
          maxFileBytes: opts.maxFileBytes,
          expectedPreWriteSha256: localSha,
        },
      );

      opts.store.upsertFile(opts.instanceOrigin, {
        folderId: folder.folderId,
        relPath,
        artifactId: published.artifactId,
        format: "doc",
        baseVersion: published.version,
        baseHash: written.sha256,
        localHash: written.sha256,
        diskId: written.diskId,
        localMtimeMs: written.mtimeMs,
        yjsState: converged.state,
        syncState: "synced",
        lastError: null,
        updatedAt: now(),
      });
      merged += 1;
    } catch (writeErr) {
      // Publish already succeeded on the server while disk still starts from `localSha`
      // (`localBuilt.state`). Always record `localSha` / `localBuilt.state` as the common
      // ancestor on EVERY post-publish write failure (concurrent edit, EBUSY/EPERM, ENOSPC,
      // EACCES, size cap) so retries pull or merge cleanly with zero duplication.
      const isConcurrent = writeErr instanceof LocalConcurrentEditError;
      const errMsg =
        writeErr instanceof Error ? writeErr.message : String(writeErr);
      opts.store.upsertFile(opts.instanceOrigin, {
        folderId: folder.folderId,
        relPath,
        artifactId: published.artifactId,
        format: "doc",
        baseVersion: stored?.baseVersion ?? null,
        baseHash: localSha,
        localHash: localSha,
        diskId: localByPath.get(relPath)?.diskId,
        localMtimeMs: localByPath.get(relPath)?.mtimeMs ?? null,
        yjsState: localBuilt.state,
        syncState: isConcurrent ? "pending" : "error",
        lastError: isConcurrent ? null : errMsg,
        updatedAt: now(),
      });
      if (isConcurrent) {
        needsRescan = true;
        return;
      }
      throw writeErr;
    }
  };

  const runQuietSiblingCopy = async (
    relPath: string,
    localBytes: Uint8Array,
    localSha: string,
    remoteEntry: RemoteArtifactEntry,
    prefetched?: RemoteArtifactContent,
  ): Promise<void> => {
    const remoteContent =
      prefetched ??
      (await opts.remote.fetchRemoteContent({
        instanceOrigin: opts.instanceOrigin,
        artifactId: remoteEntry.artifactId,
        version: remoteEntry.version,
        signal: opts.signal,
      }));
    throwIfAborted(opts.signal);

    // Verify TOCTOU before creating the sibling copy so we do not emit a stale copy
    // if the user edited the local file while the remote download was in flight.
    const currentLocalBytes = readContainedBytes(relPath);
    if (sha256Hex(currentLocalBytes) !== localSha) {
      throw new LocalConcurrentEditError(relPath);
    }

    // Write the conflict copy BEFORE overwriting the canonical file so an ENOSPC/EACCES
    // or symlink refusal on the sibling copy can never lose the user's local bytes.
    const conflictRelPath = writeConflictCopySafe(
      folder.rootPath,
      relPath,
      localBytes,
      new Date(now()),
      {
        platform: opts.platform,
      },
    );

    let written: ReturnType<typeof writeLocalFileAtomic>;
    try {
      written = writeLocalFileAtomic(
        folder.rootPath,
        relPath,
        remoteContent.bytes,
        {
          platform: opts.platform,
          maxFileBytes: opts.maxFileBytes,
          expectedPreWriteSha256: localSha,
        },
      );
    } catch (writeErr) {
      // Clean up the newly written sibling copy on ANY canonical write failure
      // (concurrent edit, Windows EBUSY/EPERM lock, ENOSPC, EACCES, size cap)
      // so retries never leak or upload duplicate conflict copies.
      try {
        deleteLocalFileSafe(folder.rootPath, conflictRelPath, localSha, {
          platform: opts.platform,
        });
      } catch {
        // Best-effort cleanup of orphan sibling copy on canonical write failure.
      }
      throw writeErr;
    }
    conflictCopies += 1;

    opts.store.upsertFile(opts.instanceOrigin, {
      folderId: folder.folderId,
      relPath,
      artifactId: remoteContent.artifactId,
      format: remoteEntry.format,
      baseVersion: remoteContent.version,
      baseHash: written.sha256,
      localHash: written.sha256,
      diskId: written.diskId,
      localMtimeMs: written.mtimeMs,
      yjsState: remoteContent.yjsUpdate ?? null,
      syncState: "synced",
      lastError: null,
      updatedAt: now(),
    });
  };

  // The saved version can lag the room. Keep two baselines: exact disk
  // bytes (including CRLF, trailing whitespace etc.) and the room replica.
  // Never synthesize the latter by separately importing the same Markdown:
  // independent Yjs client IDs would duplicate every paragraph on merge.
  const syncLiveDoc = async (
    local: ScannedFile,
    entry: RemoteArtifactEntry,
    stored: SyncedFileRecord | undefined,
    remote: RemoteArtifactContent & { yjsUpdate: Uint8Array },
  ) => {
    const { relPath } = local;
    if (local.kind !== "doc")
      throw new Error("Keep the .md extension when renaming a synced Doc");
    const hash = local.sha256;
    const base = stored?.yjsState;
    const changedHere = hash !== stored?.baseHash;
    const current = Buffer.from(remote.bytes).toString("utf8");
    const changedThere = base
      ? mergeYjsUpdates([base]).markdown !== current
      : stored?.baseHash !== remote.contentHash;
    // The local Markdown may intentionally differ from the room's canonical
    // spelling. Only parse it again after an edit or the first room read.
    if (base && !changedHere && changedThere) {
      await pullIntoLocal(relPath, entry, hash, remote);
      return;
    }
    let state = remote.yjsUpdate;
    let version = remote.version;
    if (changedHere || !base) {
      const disk = readContainedBytes(relPath);
      if (sha256Hex(disk) !== hash) throw new LocalConcurrentEditError(relPath);
      const text = new TextDecoder("utf-8", { fatal: true }).decode(disk);
      const edit = buildYjsStateFromMarkdown(
        changedThere && base ? base : state,
        text,
      );
      if (!edit.ok) throw new Error(edit.error);
      const canonical = edit.markdown;
      if (!base && changedThere && canonical !== current) {
        if (!changedHere) await pullIntoLocal(relPath, entry, hash, remote);
        else await runQuietSiblingCopy(relPath, disk, hash, entry, remote);
        return;
      }
      if (changedHere && canonical !== current) {
        // The socket may have disconnected after acceptance. Replaying a
        // new transaction here would insert the local change twice.
        const delta = edit.update.length
          ? store.stageDocUpdate(
              instanceOrigin,
              folderId,
              entry.artifactId,
              hash,
              edit.update,
            )
          : null;
        if (delta && !includesDocUpdate(state, delta)) {
          const result = await opts.remote.publishFile({
            instanceOrigin,
            remoteFolderId,
            relPath,
            artifactId: entry.artifactId,
            format: "doc",
            remoteFormat: "doc",
            bytes: disk,
            yjsUpdate: delta,
            expectedVersion: version,
            signal: opts.signal,
          });
          if (!result.yjsState)
            throw new Error("Missing Doc room acknowledgement");
          state = result.yjsState;
          version = result.version;
          uploaded++;
        }
        throwIfAborted(opts.signal);
        const markdown = mergeYjsUpdates([state]).markdown;
        if (changedThere || markdown !== canonical) {
          await runQuietSiblingCopy(relPath, disk, hash, entry, {
            ...remote,
            version,
            bytes: Buffer.from(markdown),
            yjsUpdate: state,
          });
          merged++;
          return;
        }
      }
    }
    opts.store.upsertFile(instanceOrigin, {
      folderId,
      relPath,
      artifactId: entry.artifactId,
      format: "doc",
      baseVersion: version,
      baseHash: hash,
      localHash: hash,
      diskId: local.diskId,
      localMtimeMs: local.mtimeMs,
      yjsState: state,
      syncState: "synced",
      lastError: null,
      // A room poll without a change is not a new edit.
      updatedAt:
        stored?.syncState === "synced" &&
        !changedHere &&
        !changedThere &&
        stored.baseVersion === version
          ? stored.updatedAt
          : now(),
    });
  };

  const uploadLocal = async (
    relPath: string,
    local: ScannedFile,
    remoteEntry: RemoteArtifactEntry | undefined,
    stored: SyncedFileRecord | undefined,
    forceNewArtifact = false,
  ): Promise<void> => {
    const localBytes = readContainedBytes(relPath);
    const actualHash = sha256Hex(localBytes);
    let yjsState: Uint8Array | null = stored?.yjsState ?? null;
    let yjsUpdate: Uint8Array | null = null;

    if (local.kind === "doc") {
      const built = buildYjsStateFromMarkdown(
        yjsState,
        Buffer.from(localBytes).toString("utf8"),
      );
      if (!built.ok) {
        sawError = true;
        firstErrorMessage ??= built.error;
        opts.store.upsertFile(opts.instanceOrigin, {
          folderId: folder.folderId,
          relPath,
          artifactId: stored?.artifactId ?? remoteEntry?.artifactId ?? null,
          format: local.kind,
          baseVersion: stored?.baseVersion ?? null,
          baseHash: stored?.baseHash ?? null,
          localHash: actualHash,
          diskId: local.diskId,
          localMtimeMs: local.mtimeMs,
          yjsState,
          syncState: "error",
          lastError: built.error,
          updatedAt: now(),
        });
        return;
      }
      yjsState = built.state;
      yjsUpdate = built.update;
    }

    try {
      const published = await opts.remote.publishFile({
        instanceOrigin: opts.instanceOrigin,
        remoteFolderId,
        requireLiveDoc: opts.requireLiveDoc?.(folderId, relPath),
        artifactId: forceNewArtifact
          ? null
          : (stored?.artifactId ?? remoteEntry?.artifactId ?? null),
        relPath,
        format: local.kind,
        remoteFormat: forceNewArtifact ? undefined : remoteEntry?.remoteFormat,
        bytes: localBytes,
        yjsUpdate,
        expectedVersion: forceNewArtifact
          ? null
          : (stored?.baseVersion ?? null),
        signal: opts.signal,
      });

      if (published.liveDoc && opts.remote.fetchLiveDoc) {
        // Persist the binding before another network operation. A disconnect
        // after creation must never cause a duplicate POST on retry.
        const pending: SyncedFileRecord = {
          folderId,
          relPath,
          artifactId: published.artifactId,
          format: "doc",
          baseVersion: published.version,
          baseHash: published.contentHash,
          localHash: actualHash,
          diskId: local.diskId,
          localMtimeMs: local.mtimeMs,
          yjsState: null,
          syncState: "pending",
          lastError: null,
          updatedAt: now(),
        };
        store.upsertFile(instanceOrigin, pending);
        const remote = await opts.remote.fetchLiveDoc({
          instanceOrigin,
          artifactId: published.artifactId,
          signal: opts.signal,
        });
        throwIfAborted(opts.signal);
        await syncLiveDoc(
          local,
          { ...published, relPath, format: "doc", remoteFormat: "doc" },
          pending,
          remote,
        );
        if (published.contentHash === actualHash) uploaded++;
        return;
      }
      opts.store.upsertFile(opts.instanceOrigin, {
        folderId: folder.folderId,
        relPath,
        artifactId: published.artifactId,
        format: local.kind,
        baseVersion: published.version,
        baseHash: published.contentHash,
        localHash: actualHash,
        diskId: local.diskId,
        localMtimeMs: local.mtimeMs,
        yjsState,
        syncState: "synced",
        lastError: null,
        updatedAt: now(),
      });
      uploaded += 1;
    } catch (err) {
      if (err instanceof VersionConflictError && remoteEntry) {
        const latestVersion = err.currentVersion ?? remoteEntry.version;
        const freshEntry: RemoteArtifactEntry = {
          ...remoteEntry,
          version: latestVersion,
        };
        if (local.kind === "doc") {
          await runYjsMerge(
            relPath,
            localBytes,
            actualHash,
            freshEntry,
            stored,
          );
        } else {
          await runQuietSiblingCopy(
            relPath,
            localBytes,
            actualHash,
            freshEntry,
          );
        }
        return;
      }
      throw err;
    }
  };

  for (const relPath of sortedPaths) {
    throwIfAborted(opts.signal);

    // Never delete or archive a file that was skipped locally (symlink, oversized, unreadable, etc.).
    if (
      protectedPath(relPath) ||
      (scan.truncated && !localByPath.has(relPath))
    ) {
      continue;
    }

    const local = localByPath.get(relPath);
    const remoteEntry = remoteByPath.get(relPath);
    const stored = storedByPath.get(relPath);
    const kind: SyncFileKind =
      local?.kind ?? remoteEntry?.format ?? stored?.format ?? "text";

    try {
      // Resolve effective remote hash when `ArtifactSummarySchema` omitted `contentHash`.
      let effectiveRemoteHash: string | null = remoteEntry?.contentHash ?? null;
      let prefetchedRemote: RemoteArtifactContent | undefined;

      if (remoteEntry?.remoteFormat === "doc" && opts.remote.fetchLiveDoc) {
        const live = await opts.remote.fetchLiveDoc({
          instanceOrigin,
          artifactId: remoteEntry.artifactId,
          signal: opts.signal,
        });
        throwIfAborted(opts.signal);
        if (local) {
          await syncLiveDoc(local, remoteEntry, stored, live);
          continue;
        }
        prefetchedRemote = live;
        effectiveRemoteHash =
          stored?.yjsState &&
          mergeYjsUpdates([stored.yjsState]).markdown ===
            Buffer.from(live.bytes).toString("utf8")
            ? stored.baseHash
            : live.contentHash;
      } else if (remoteEntry && effectiveRemoteHash === null) {
        if (
          stored?.artifactId === remoteEntry.artifactId &&
          stored.baseVersion === remoteEntry.version &&
          stored.baseHash !== null
        ) {
          // Remote version has not changed since our last sync: zero extra HTTP requests!
          effectiveRemoteHash = stored.baseHash;
        } else if (opts.remote.fetchRemoteVersionMeta) {
          const meta = await opts.remote.fetchRemoteVersionMeta({
            instanceOrigin: opts.instanceOrigin,
            artifactId: remoteEntry.artifactId,
            version: remoteEntry.version,
            signal: opts.signal,
          });
          if (meta.contentHash) {
            effectiveRemoteHash = meta.contentHash;
          } else {
            prefetchedRemote = await opts.remote.fetchRemoteContent({
              instanceOrigin: opts.instanceOrigin,
              artifactId: remoteEntry.artifactId,
              version: remoteEntry.version,
              signal: opts.signal,
            });
            effectiveRemoteHash = prefetchedRemote.contentHash;
          }
        } else {
          prefetchedRemote = await opts.remote.fetchRemoteContent({
            instanceOrigin: opts.instanceOrigin,
            artifactId: remoteEntry.artifactId,
            version: remoteEntry.version,
            signal: opts.signal,
          });
          effectiveRemoteHash = prefetchedRemote.contentHash;
        }
      }

      const decision = decideSyncAction({
        kind,
        baseHash: stored?.baseHash ?? null,
        localHash: local?.sha256 ?? null,
        remoteHash: effectiveRemoteHash,
        baseVersion: stored?.baseVersion ?? null,
        remoteVersion: remoteEntry?.version ?? null,
      });

      switch (decision) {
        case "noop": {
          if (local && remoteEntry && effectiveRemoteHash !== null) {
            if (
              stored?.syncState !== "synced" ||
              stored.diskId !== local.diskId ||
              stored.localHash !== local.sha256 ||
              stored.baseHash !== effectiveRemoteHash ||
              stored.baseVersion !== remoteEntry.version
            ) {
              opts.store.upsertFile(opts.instanceOrigin, {
                folderId: folder.folderId,
                relPath,
                artifactId: remoteEntry.artifactId,
                format: kind,
                baseVersion: remoteEntry.version,
                baseHash: effectiveRemoteHash,
                localHash: local.sha256,
                diskId: local.diskId,
                localMtimeMs: local.mtimeMs,
                yjsState: stored?.yjsState ?? null,
                syncState: "synced",
                lastError: null,
                updatedAt: now(),
              });
            }
          }
          break;
        }
        case "upload-new-version": {
          if (local) {
            await uploadLocal(relPath, local, remoteEntry, stored);
          }
          break;
        }
        case "pull-new": {
          if (remoteEntry) {
            await pullIntoLocal(relPath, remoteEntry, null, prefetchedRemote);
          }
          break;
        }
        case "pull-remote": {
          if (remoteEntry) {
            await pullIntoLocal(
              relPath,
              remoteEntry,
              local?.sha256 ?? null,
              prefetchedRemote,
            );
          }
          break;
        }
        case "yjs-merge": {
          if (local && remoteEntry) {
            const localBytes = readContainedBytes(relPath);
            await runYjsMerge(
              relPath,
              localBytes,
              sha256Hex(localBytes),
              remoteEntry,
              stored,
              prefetchedRemote,
            );
          }
          break;
        }
        case "quiet-sibling-copy": {
          if (local && remoteEntry) {
            const localBytes = readContainedBytes(relPath);
            await runQuietSiblingCopy(
              relPath,
              localBytes,
              sha256Hex(localBytes),
              remoteEntry,
              prefetchedRemote,
            );
          }
          break;
        }
        case "local-deleted": {
          if (
            scan.truncated ||
            !stored?.artifactId ||
            stored.artifactId !== remoteEntry?.artifactId
          )
            break;
          throwIfAborted(opts.signal);
          verifyRoot();
          try {
            lstatSync(join(folder.rootPath, relPath));
            needsRescan = true;
            break;
          } catch (err) {
            if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
          }
          if (!remoteEntry.owned) {
            store.detachFile(instanceOrigin, folderId, stored.artifactId);
            break;
          }
          if (!opts.remote.archiveRemoteFile)
            throw new Error("Cannot move this page to Trash.");
          await opts.remote.archiveRemoteFile({
            instanceOrigin,
            artifactId: stored.artifactId,
            signal: opts.signal,
          });
          trashedFiles.push({ artifactId: stored.artifactId, relPath });
          store.deleteFile(instanceOrigin, folderId, relPath);
          break;
        }
        case "remote-deleted": {
          const del = deleteLocalFileSafe(
            folder.rootPath,
            relPath,
            stored?.baseHash ?? undefined,
            { platform: opts.platform },
          );
          if (del.deleted) {
            deletedLocal += 1;
            opts.store.deleteFile(
              opts.instanceOrigin,
              folder.folderId,
              relPath,
            );
          } else if (del.reason === "missing") {
            opts.store.deleteFile(
              opts.instanceOrigin,
              folder.folderId,
              relPath,
            );
          } else if (local) {
            await uploadLocal(relPath, local, undefined, stored, true);
          }
          break;
        }
        case "edit-delete-conflict": {
          if (local) {
            await uploadLocal(relPath, local, undefined, stored, true);
          } else if (remoteEntry) {
            await pullIntoLocal(relPath, remoteEntry, null, prefetchedRemote);
          }
          break;
        }
      }
    } catch (err) {
      if (isAbortError(err)) throw err;
      const latestStored =
        opts.store.getFile(opts.instanceOrigin, folder.folderId, relPath) ??
        stored;
      if (err instanceof LocalConcurrentEditError) {
        // User edited the file while our network request was in flight: preserve their edit
        // and immediately request a fresh reconciliation pass.
        needsRescan = true;
        if (local) {
          opts.store.upsertFile(opts.instanceOrigin, {
            folderId: folder.folderId,
            relPath,
            artifactId:
              latestStored?.artifactId ?? remoteEntry?.artifactId ?? null,
            format: kind,
            baseVersion: latestStored?.baseVersion ?? null,
            baseHash: latestStored?.baseHash ?? null,
            localHash: local.sha256,
            diskId: local.diskId,
            localMtimeMs: local.mtimeMs,
            yjsState: latestStored?.yjsState ?? null,
            syncState: "pending",
            lastError: null,
            updatedAt: now(),
          });
        }
      } else if (isOfflineSyncError(err)) {
        sawOffline = true;
        firstErrorMessage ??= err instanceof Error ? err.message : "Offline";
        if (local) {
          opts.store.upsertFile(opts.instanceOrigin, {
            folderId: folder.folderId,
            relPath,
            artifactId:
              latestStored?.artifactId ?? remoteEntry?.artifactId ?? null,
            format: kind,
            baseVersion: latestStored?.baseVersion ?? null,
            baseHash: latestStored?.baseHash ?? null,
            localHash: local.sha256,
            diskId: local.diskId,
            localMtimeMs: local.mtimeMs,
            yjsState: latestStored?.yjsState ?? null,
            syncState: "offline",
            lastError: "Offline — queued for sync",
            updatedAt: now(),
          });
        }
      } else {
        sawError = true;
        const msg = err instanceof Error ? err.message : String(err);
        firstErrorMessage ??= msg;
        if (local) {
          opts.store.upsertFile(opts.instanceOrigin, {
            folderId: folder.folderId,
            relPath,
            artifactId:
              latestStored?.artifactId ?? remoteEntry?.artifactId ?? null,
            format: kind,
            baseVersion: latestStored?.baseVersion ?? null,
            baseHash: latestStored?.baseHash ?? null,
            localHash: local.sha256,
            diskId: local.diskId,
            localMtimeMs: local.mtimeMs,
            yjsState: latestStored?.yjsState ?? null,
            syncState: "error",
            lastError: msg,
            updatedAt: now(),
          });
        }
      }
    }
  }

  const finalTracked = opts.store.listFiles(
    opts.instanceOrigin,
    folder.folderId,
  );
  const synced = finalTracked.filter(
    (f) => f.syncState === "synced" && !protectedPath(f.relPath),
  );
  const pendingCount = finalTracked.filter(
    (f) => f.syncState !== "synced",
  ).length;

  const status: FolderSyncStatus = sawOffline
    ? "offline"
    : sawError
      ? "error"
      : "synced";

  return {
    folderId: folder.folderId,
    status,
    syncedCount: synced.length,
    syncedArtifactIds:
      status === "synced"
        ? synced.flatMap((f) => (f.artifactId ? [f.artifactId] : []))
        : inactiveBindings(finalTracked, protectedPath),
    pendingCount,
    queuedEditCount: finalTracked.filter(
      (f) =>
        f.syncState === "offline" &&
        f.localHash !== f.baseHash &&
        !protectedPath(f.relPath),
    ).length,
    uploaded,
    pulled,
    merged,
    conflictCopies,
    deletedLocal,
    archivedRemote: trashedFiles.length,
    trashedFiles,
    skippedFiles: scan.skipped,
    needsRescan: needsRescan || undefined,
    errorMessage: firstErrorMessage,
  };
}

export interface FolderSyncEngineOptions {
  readonly requireLiveDoc?: SyncFolderOnceOptions["requireLiveDoc"];
  readonly store: SyncStateStore;
  readonly remote: RemoteSyncClient;
  readonly instanceOrigin: string;
  readonly debounceMs?: number;
  readonly pollIntervalMs?: number;
  /** Periodic remote reconciliation interval after a synced pass (defaults to 30_000 ms; 0 disables). */
  readonly remotePollIntervalMs?: number;
  readonly baseRetryMs?: number;
  readonly maxRetryMs?: number;
  readonly platform?: NodeJS.Platform;
  readonly maxFileBytes?: number;
  readonly now?: () => number;
  readonly onSnapshot?: (snapshot: FolderSyncSnapshot) => void;
  readonly watchFn?: WatchFn;
  readonly scheduleTimer?: (fn: () => void, ms: number) => unknown;
  readonly clearTimer?: (handle: unknown) => void;
  readonly scheduleInterval?: (fn: () => void, ms: number) => unknown;
  readonly clearIntervalFn?: (handle: unknown) => void;
}

export interface FolderSyncEngine {
  attachFolder(
    folderId: string,
    remoteFolderId: string,
  ): Promise<FolderSyncSnapshot>;
  confirmDeletes(
    folderId: string,
    artifactIds: readonly string[],
  ): Promise<FolderSyncSnapshot>;
  undoTrash(folderId: string, artifactId: string): Promise<FolderSyncSnapshot>;
  startFolder(folderId: string): Promise<FolderSyncSnapshot>;
  stopFolder(folderId: string): void;
  syncNow(folderId: string): Promise<FolderSyncSnapshot>;
  pauseFolder(folderId: string): FolderSyncSnapshot;
  resumeFolder(folderId: string): Promise<FolderSyncSnapshot>;
  getSnapshot(folderId: string): FolderSyncSnapshot | undefined;
  stopAll(): void;
}

const DEFAULT_BASE_RETRY_MS = 5_000;
const DEFAULT_MAX_RETRY_MS = 60_000;
const DEFAULT_REMOTE_POLL_INTERVAL_MS = 30_000;

interface ManagedFolderState {
  // Retain undo across watcher reruns. The next batch replaces these paths.
  recentTrash: Map<string, string>;
  watcher: FolderWatchHandle | null;
  retryTimer: unknown;
  remotePollTimer: unknown;
  retryAttempt: number;
  generation: number;
  abortController: AbortController | null;
  inFlight: Promise<FolderSyncSnapshot> | null;
  rerunRequested: boolean;
  snapshot: FolderSyncSnapshot;
}

/**
 * Live folder sync engine coordinating `watchWithFallback`, per-folder serialized
 * and abortable reconciliation passes, pause/resume controls, periodic remote polling,
 * and exponential backoff retry.
 */
export function createFolderSyncEngine(
  opts: FolderSyncEngineOptions,
): FolderSyncEngine {
  const now = opts.now ?? Date.now;
  const baseRetryMs = opts.baseRetryMs ?? DEFAULT_BASE_RETRY_MS;
  const maxRetryMs = opts.maxRetryMs ?? DEFAULT_MAX_RETRY_MS;
  const remotePollIntervalMs =
    opts.remotePollIntervalMs ?? DEFAULT_REMOTE_POLL_INTERVAL_MS;
  const scheduleTimer = opts.scheduleTimer ?? setTimeout;
  const clearTimer =
    opts.clearTimer ??
    ((h: unknown) => clearTimeout(h as ReturnType<typeof setTimeout>));

  const managed = new Map<string, ManagedFolderState>();
  // Tracks the latest active promise per folderId across stopFolder -> startFolder
  // and pauseFolder -> resumeFolder cycles so two sync passes can NEVER overlap.
  const activeRunByFolder = new Map<string, Promise<unknown>>();
  let stopped = false;

  const isLive = (
    folderId: string,
    state: ManagedFolderState,
    runGen: number,
  ): boolean =>
    !stopped && managed.get(folderId) === state && state.generation === runGen;

  const emitSnapshot = (state: ManagedFolderState): FolderSyncSnapshot => {
    try {
      opts.onSnapshot?.(state.snapshot);
    } catch {
      // Isolate listener errors so background passes never leak unhandled rejections.
    }
    return state.snapshot;
  };

  const clearRetry = (state: ManagedFolderState): void => {
    if (state.retryTimer !== undefined) {
      clearTimer(state.retryTimer);
      state.retryTimer = undefined;
    }
  };

  const clearRemotePoll = (state: ManagedFolderState): void => {
    if (state.remotePollTimer !== undefined) {
      clearTimer(state.remotePollTimer);
      state.remotePollTimer = undefined;
    }
  };

  const ensureState = (folderId: string): ManagedFolderState => {
    const existing = managed.get(folderId);
    if (existing) return existing;
    const created: ManagedFolderState = {
      watcher: null,
      retryTimer: undefined,
      remotePollTimer: undefined,
      recentTrash: new Map(),
      retryAttempt: 0,
      generation: 0,
      abortController: null,
      inFlight: null,
      rerunRequested: false,
      snapshot: {
        folderId,
        serverUnreachable: false,
        nextRetryAt: null,
        queuedEditCount: 0,
        status: "syncing",
        syncedCount: 0,
        pendingCount: 0,
        skippedFiles: [],
        lastSyncedAt: null,
        watcherMode: null,
      },
    };
    managed.set(folderId, created);
    return created;
  };

  const scheduleRemotePoll = (
    folderId: string,
    state: ManagedFolderState,
    runGen: number,
  ): void => {
    clearRemotePoll(state);
    if (remotePollIntervalMs <= 0 || !isLive(folderId, state, runGen)) return;
    state.remotePollTimer = scheduleTimer(() => {
      state.remotePollTimer = undefined;
      if (!isLive(folderId, state, runGen) || state.inFlight) return;
      void runSerializedSync(folderId);
    }, remotePollIntervalMs);
  };

  const scheduleRetry = (
    folderId: string,
    state: ManagedFolderState,
    runGen: number,
  ): void => {
    if (!isLive(folderId, state, runGen)) return;
    clearRetry(state);
    clearRemotePoll(state);
    const delay = Math.min(
      maxRetryMs,
      baseRetryMs * 2 ** Math.min(state.retryAttempt, 10),
    );
    state.snapshot = { ...state.snapshot, nextRetryAt: now() + delay };
    state.retryAttempt += 1;
    state.retryTimer = scheduleTimer(() => {
      state.retryTimer = undefined;
      if (!isLive(folderId, state, runGen)) return;
      void runSerializedSync(folderId);
    }, delay);
  };

  const runSerializedSync = async (
    folderId: string,
    confirmedDeletes?: readonly string[],
  ): Promise<FolderSyncSnapshot> => {
    const state = ensureState(folderId);
    if (stopped) return state.snapshot;

    if (state.inFlight) {
      state.rerunRequested = true;
      return state.inFlight;
    }

    const runGen = state.generation;
    const prior = activeRunByFolder.get(folderId);
    const controller = new AbortController();
    state.abortController = controller;

    const execute = async (): Promise<FolderSyncSnapshot> => {
      try {
        // Wait for any previous aborted pass on this folderId to finish settling before starting.
        if (prior) {
          await prior.catch(() => undefined);
        }
        if (!isLive(folderId, state, runGen) || controller.signal.aborted) {
          return state.snapshot;
        }

        clearRetry(state);
        clearRemotePoll(state);
        const folderRec = opts.store.getFolder(opts.instanceOrigin, folderId);
        if (folderRec && !folderRec.paused) {
          state.snapshot = {
            ...state.snapshot,
            status: "syncing",
            nextRetryAt: null,
            serverUnreachable: false,
            errorMessage: undefined,
          };
          emitSnapshot(state);
        }

        const result = await syncFolderOnce({
          requireLiveDoc: opts.requireLiveDoc,
          confirmedDeletes,
          restorePaths: state.recentTrash,
          store: opts.store,
          remote: opts.remote,
          instanceOrigin: opts.instanceOrigin,
          folderId,
          signal: controller.signal,
          now,
          platform: opts.platform,
          maxFileBytes: opts.maxFileBytes,
        });

        if (!isLive(folderId, state, runGen) || controller.signal.aborted) {
          return state.snapshot;
        }

        if (result.trashedFiles?.length) {
          state.recentTrash = new Map(
            result.trashedFiles.map((f) => [f.artifactId, f.relPath]),
          );
        }
        if (result.status === "paused") {
          state.watcher?.close();
          state.watcher = null;
          state.rerunRequested = false;
        }
        const lastSyncedAt =
          result.status === "synced" ? now() : state.snapshot.lastSyncedAt;

        state.snapshot = {
          folderId,
          status: result.status,
          prompt: result.prompt,
          trashedFiles: result.trashedFiles,
          syncedCount: result.syncedCount,
          syncedArtifactIds: result.syncedArtifactIds,
          pendingCount: result.pendingCount,
          skippedFiles: result.skippedFiles,
          lastSyncedAt,
          serverUnreachable: result.status === "offline",
          nextRetryAt: null,
          queuedEditCount:
            result.status === "offline"
              ? (result.queuedEditCount ?? result.pendingCount)
              : 0,
          errorMessage:
            result.status === "error"
              ? publicFailure(result.errorMessage)
              : result.status === "offline"
                ? (result.errorMessage?.match(
                    /^Server temporarily unavailable \((?:408|429|502|503|504)\)$/,
                  )?.[0] ?? "Could not reach server")
                : undefined,
          watcherMode: state.watcher?.mode ?? null,
        };

        if (result.needsRescan) {
          state.rerunRequested = true;
        }

        if (result.status === "synced") {
          state.retryAttempt = 0;
          clearRetry(state);
          scheduleRemotePoll(folderId, state, runGen);
        } else if (result.status === "paused") {
          state.retryAttempt = 0;
          clearRetry(state);
          clearRemotePoll(state);
        } else if (result.status === "offline" || result.status === "error") {
          scheduleRetry(folderId, state, runGen);
        }

        return emitSnapshot(state);
      } catch (err) {
        if (
          isAbortError(err) ||
          !isLive(folderId, state, runGen) ||
          controller.signal.aborted
        ) {
          return state.snapshot;
        }
        const status: FolderSyncStatus = isOfflineSyncError(err)
          ? "offline"
          : "error";
        state.snapshot = {
          ...state.snapshot,
          status,
          serverUnreachable: status === "offline",
          errorMessage:
            status === "error"
              ? publicFailure(err instanceof Error ? err.message : undefined)
              : undefined,
          watcherMode: state.watcher?.mode ?? null,
        };
        scheduleRetry(folderId, state, runGen);
        return emitSnapshot(state);
      }
    };

    const promise = execute().finally(() => {
      if (state.abortController === controller) {
        state.abortController = null;
      }
      if (state.inFlight === promise) {
        state.inFlight = null;
      }
      if (activeRunByFolder.get(folderId) === promise) {
        activeRunByFolder.delete(folderId);
      }
      if (
        state.rerunRequested &&
        state.inFlight === null &&
        isLive(folderId, state, runGen)
      ) {
        state.rerunRequested = false;
        void runSerializedSync(folderId);
      }
    });

    state.inFlight = promise;
    activeRunByFolder.set(folderId, promise);
    return promise;
  };

  const attachWatcher = (folderId: string, state: ManagedFolderState): void => {
    if (state.watcher) {
      state.watcher.close();
      state.watcher = null;
    }
    const folderRec = opts.store.getFolder(opts.instanceOrigin, folderId);
    if (!folderRec || folderRec.paused) return;

    const watchGen = state.generation;
    try {
      state.watcher = watchWithFallback({
        rootPath: folderRec.rootPath,
        debounceMs: opts.debounceMs,
        pollIntervalMs: opts.pollIntervalMs,
        platform: opts.platform,
        watchFn: opts.watchFn,
        scheduleTimer: opts.scheduleTimer,
        clearTimer: opts.clearTimer,
        scheduleInterval: opts.scheduleInterval,
        clearIntervalFn: opts.clearIntervalFn,
        onBatch: () => {
          if (!isLive(folderId, state, watchGen)) return;
          void runSerializedSync(folderId);
        },
        onModeChange: (mode) => {
          if (!isLive(folderId, state, watchGen)) return;
          state.snapshot = { ...state.snapshot, watcherMode: mode };
          emitSnapshot(state);
        },
        onRootUnavailable: () => {
          if (!isLive(folderId, state, watchGen)) return;
          state.snapshot = {
            ...state.snapshot,
            status: "error",
            serverUnreachable: false,
            errorMessage: FOLDER_UNAVAILABLE,
          };
          scheduleRetry(folderId, state, watchGen);
          emitSnapshot(state);
        },
      });
      state.snapshot = {
        ...state.snapshot,
        watcherMode: state.watcher.mode,
      };
    } catch {
      state.snapshot = {
        ...state.snapshot,
        status: "error",
        serverUnreachable: false,
        errorMessage: FOLDER_UNAVAILABLE,
        watcherMode: null,
      };
      emitSnapshot(state);
    }
  };

  return {
    async attachFolder(folderId, remoteFolderId) {
      if (
        opts.store.getPrompt(opts.instanceOrigin, folderId)?.kind !== "attach"
      )
        throw new Error("This folder does not need attaching");
      opts.store.bindFolder(opts.instanceOrigin, folderId, remoteFolderId);
      attachWatcher(folderId, ensureState(folderId));
      return runSerializedSync(folderId);
    },
    async confirmDeletes(folderId, ids) {
      const state = ensureState(folderId);
      if (state.snapshot.prompt?.kind !== "confirm-delete")
        throw new Error("No pending deletions");
      attachWatcher(folderId, state);
      return runSerializedSync(folderId, [...ids]);
    },
    async undoTrash(folderId, artifactId) {
      const state = managed.get(folderId);
      if (!opts.remote.restoreRemoteFile || !state?.recentTrash.has(artifactId))
        throw new Error("Restore this page from Trash.");
      await opts.remote.restoreRemoteFile({
        instanceOrigin: opts.instanceOrigin,
        artifactId,
      });
      if (stopped || managed.get(folderId) !== state) return state.snapshot;
      const snapshot = await runSerializedSync(folderId);
      if (snapshot.status === "synced") state.recentTrash.delete(artifactId);
      return snapshot;
    },
    async startFolder(folderId: string): Promise<FolderSyncSnapshot> {
      const state = ensureState(folderId);
      if (!opts.store.getPrompt(opts.instanceOrigin, folderId))
        attachWatcher(folderId, state);
      return runSerializedSync(folderId);
    },

    stopFolder(folderId: string): void {
      const state = managed.get(folderId);
      if (!state) return;
      state.generation += 1;
      state.abortController?.abort("stopped");
      state.abortController = null;
      state.inFlight = null;
      clearRetry(state);
      clearRemotePoll(state);
      state.watcher?.close();
      state.watcher = null;
      state.rerunRequested = false;
      managed.delete(folderId);
    },

    async syncNow(folderId: string): Promise<FolderSyncSnapshot> {
      const state = ensureState(folderId);
      state.retryAttempt = 0;
      clearRetry(state);
      clearRemotePoll(state);
      return runSerializedSync(folderId);
    },

    pauseFolder(folderId: string): FolderSyncSnapshot {
      opts.store.setFolderPaused(opts.instanceOrigin, folderId, true);
      const state = ensureState(folderId);
      state.generation += 1;
      state.abortController?.abort("paused");
      state.abortController = null;
      state.inFlight = null;
      clearRetry(state);
      clearRemotePoll(state);
      state.watcher?.close();
      state.watcher = null;
      state.rerunRequested = false;
      state.snapshot = {
        ...state.snapshot,
        status: "paused",
        serverUnreachable: false,
        nextRetryAt: null,
        errorMessage: undefined,
        watcherMode: null,
      };
      return emitSnapshot(state);
    },

    async resumeFolder(folderId: string): Promise<FolderSyncSnapshot> {
      opts.store.setFolderPaused(opts.instanceOrigin, folderId, false);
      const state = ensureState(folderId);
      state.retryAttempt = 0;
      clearRetry(state);
      clearRemotePoll(state);
      attachWatcher(folderId, state);
      return runSerializedSync(folderId);
    },

    getSnapshot(folderId: string): FolderSyncSnapshot | undefined {
      return managed.get(folderId)?.snapshot;
    },

    stopAll(): void {
      if (stopped) return;
      stopped = true;
      for (const state of managed.values()) {
        state.generation += 1;
        state.abortController?.abort("stopped");
        state.abortController = null;
        state.inFlight = null;
        clearRetry(state);
        clearRemotePoll(state);
        state.watcher?.close();
        state.watcher = null;
        state.rerunRequested = false;
      }
      managed.clear();
    },
  };
}
