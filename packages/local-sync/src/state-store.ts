import {
  chmodSync,
  closeSync,
  fchmodSync,
  constants as fsConstants,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  realpathSync,
  type Stats,
} from "node:fs";
import { dirname, resolve, sep } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { SyncFileKind } from "./safety.ts";

export type SyncedFileState = "synced" | "pending" | "offline" | "error";

export interface SyncedFolderRecord {
  readonly folderId: string;
  readonly instanceOrigin: string;
  readonly remoteFolderId: string | null;
  readonly rootPath: string;
  readonly displayName: string;
  readonly paused: boolean;
  readonly createdAt: number;
}

export interface AddFolderInput {
  folderId: string;
  instanceOrigin: string;
  remoteFolderId?: string | null;
  rootPath: string;
  displayName: string;
  createdAt?: number;
}

export interface SyncedFileRecord {
  readonly folderId: string;
  readonly relPath: string;
  readonly artifactId: string | null;
  readonly format: SyncFileKind;
  readonly baseVersion: number | null;
  readonly baseHash: string | null;
  readonly localHash: string | null;
  readonly localMtimeMs: number | null;
  readonly yjsState: Uint8Array | null;
  readonly syncState: SyncedFileState;
  readonly lastError: string | null;
  readonly updatedAt: number;
}

export interface SyncStateStore {
  addFolder(input: AddFolderInput): SyncedFolderRecord;
  getFolder(
    instanceOrigin: string,
    folderId: string,
  ): SyncedFolderRecord | null;
  /** Lists folders strictly scoped to a single `instanceOrigin` (`#4283` tenant isolation). */
  listFolders(instanceOrigin: string): SyncedFolderRecord[];
  /** Main-process startup/admin helper listing folders across all configured instances. */
  listAllFolders(): SyncedFolderRecord[];
  setFolderPaused(
    instanceOrigin: string,
    folderId: string,
    paused: boolean,
  ): void;
  /** Removes folder & file sync metadata only — NEVER touches files on disk. */
  removeFolder(instanceOrigin: string, folderId: string): void;
  upsertFile(instanceOrigin: string, record: SyncedFileRecord): void;
  getFile(
    instanceOrigin: string,
    folderId: string,
    relPath: string,
  ): SyncedFileRecord | null;
  listFiles(instanceOrigin: string, folderId: string): SyncedFileRecord[];
  deleteFile(instanceOrigin: string, folderId: string, relPath: string): void;
  close(): void;
}

interface FolderRow {
  folder_id: string;
  instance_origin: string;
  remote_folder_id: string | null;
  root_path: string;
  display_name: string;
  paused: number;
  created_at: number;
}

interface FileRow {
  folder_id: string;
  rel_path: string;
  artifact_id: string | null;
  format: SyncFileKind;
  base_version: number | null;
  base_hash: string | null;
  local_hash: string | null;
  local_mtime_ms: number | null;
  yjs_state: Uint8Array | null;
  sync_state: SyncedFileState;
  last_error: string | null;
  updated_at: number;
}

const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);
const SCHEMA_VERSION = 1;

function normalizeInstanceOrigin(raw: string): string {
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    throw new Error(`Invalid instanceOrigin: ${raw}`);
  }
  if (url.username || url.password) {
    throw new Error("instanceOrigin must not contain credentials");
  }
  const isHttps = url.protocol === "https:";
  const isLoopbackHttp =
    url.protocol === "http:" && LOOPBACK_HOSTS.has(url.hostname.toLowerCase());
  if (!isHttps && !isLoopbackHttp) {
    throw new Error(`Disallowed instanceOrigin scheme or host: ${raw}`);
  }
  if (!url.hostname || url.origin === "null") {
    throw new Error(`Invalid instanceOrigin hostname: ${raw}`);
  }
  return url.origin;
}

function lstatOrNull(path: string): Stats | null {
  try {
    return lstatSync(path);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw err;
  }
}

function isCaseInsensitivePlatform(platform: NodeJS.Platform): boolean {
  return platform === "darwin" || platform === "win32";
}

function normalizeRootPath(
  rawPath: string,
  platform: NodeJS.Platform,
): { rootPath: string; rootPathKey: string } {
  const trimmed = rawPath.trim();
  if (!trimmed) throw new Error("rootPath must not be empty");
  let canonical: string;
  const existing = lstatOrNull(trimmed);
  if (existing) {
    canonical = realpathSync.native(trimmed);
  } else {
    canonical = resolve(trimmed);
  }
  while (canonical.length > 1 && canonical.endsWith(sep)) {
    canonical = canonical.slice(0, -1);
  }
  const rootPathKey = isCaseInsensitivePlatform(platform)
    ? canonical.toLowerCase()
    : canonical;
  return { rootPath: canonical, rootPathKey };
}

function normalizeRelPathKey(
  relPath: string,
  platform: NodeJS.Platform,
): string {
  return isCaseInsensitivePlatform(platform) ? relPath.toLowerCase() : relPath;
}

function rowToFolder(row: FolderRow): SyncedFolderRecord {
  return {
    folderId: row.folder_id,
    instanceOrigin: row.instance_origin,
    remoteFolderId: row.remote_folder_id,
    rootPath: row.root_path,
    displayName: row.display_name,
    paused: row.paused !== 0,
    createdAt: row.created_at,
  };
}

function rowToFile(row: FileRow): SyncedFileRecord {
  return {
    folderId: row.folder_id,
    relPath: row.rel_path,
    artifactId: row.artifact_id,
    format: row.format,
    baseVersion: row.base_version,
    baseHash: row.base_hash,
    localHash: row.local_hash,
    localMtimeMs: row.local_mtime_ms,
    yjsState: row.yjs_state ? new Uint8Array(row.yjs_state) : null,
    syncState: row.sync_state,
    lastError: row.last_error,
    updatedAt: row.updated_at,
  };
}

function assertNoSymlinkPath(path: string, label: string): void {
  const st = lstatOrNull(path);
  if (st?.isSymbolicLink()) {
    throw new Error(`Refusing symlink at ${label}: ${path}`);
  }
  if (st?.isDirectory()) {
    throw new Error(`${label} is a directory: ${path}`);
  }
}

function hardenFileModeNoFollow(path: string): void {
  const expected = lstatOrNull(path);
  if (!expected) return;
  if (expected.isSymbolicLink()) {
    throw new Error(`Refusing symlink at SQLite state file: ${path}`);
  }
  if (!expected.isFile()) {
    throw new Error(`Refusing non-regular SQLite state file: ${path}`);
  }
  const flags =
    fsConstants.O_RDONLY |
    (fsConstants.O_NOFOLLOW ?? 0) |
    (fsConstants.O_NONBLOCK ?? 0);
  let fd: number | undefined;
  try {
    fd = openSync(path, flags);
    const st = fstatSync(fd);
    if (!st.isFile() || st.dev !== expected.dev || st.ino !== expected.ino) {
      throw new Error(`SQLite state file identity changed: ${path}`);
    }
    fchmodSync(fd, 0o600);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "ENOENT") return;
    if (code === "ELOOP") {
      throw new Error(`Refusing symlink at SQLite state file: ${path}`);
    }
    throw err;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

function hardenDbAndWalFiles(dbPath: string, platform: NodeJS.Platform): void {
  if (platform === "win32") return;
  hardenFileModeNoFollow(dbPath);
  hardenFileModeNoFollow(`${dbPath}-wal`);
  hardenFileModeNoFollow(`${dbPath}-shm`);
}

/**
 * Opens a `node:sqlite` sync state store keyed by `instanceOrigin` (`#4283`-ready).
 * Enforces per-instance tenant isolation across all folder and file operations, unique
 * canonical/case-folded `rootPath` across instances, `0o700` on newly created parent dirs,
 * `0o600` on DB+WAL+SHM files, atomic DB claim, and DB/WAL/SHM/journal symlink refusal.
 */
export function openSyncStateStore(
  dbPath: string,
  opts: { platform?: NodeJS.Platform } = {},
): SyncStateStore {
  const platform = opts.platform ?? process.platform;
  const isMemory = dbPath === ":memory:";
  const openFlags =
    (fsConstants.O_NOFOLLOW ?? 0) | (fsConstants.O_NONBLOCK ?? 0);

  if (!isMemory) {
    assertNoSymlinkPath(dbPath, "sync state DB path");
    assertNoSymlinkPath(`${dbPath}-wal`, "sync state WAL path");
    assertNoSymlinkPath(`${dbPath}-shm`, "sync state SHM path");
    assertNoSymlinkPath(`${dbPath}-journal`, "sync state journal path");

    const parentDir = dirname(dbPath);
    const parentExisted = lstatOrNull(parentDir) !== null;
    mkdirSync(parentDir, {
      recursive: true,
      ...(platform !== "win32" ? { mode: 0o700 } : {}),
    });
    // Only chmod newly created parent directories; never alter pre-existing shared dirs.
    if (
      !parentExisted &&
      platform !== "win32" &&
      !lstatOrNull(parentDir)?.isSymbolicLink()
    ) {
      chmodSync(parentDir, 0o700);
    }

    // Atomically claim dbPath with O_CREAT | O_EXCL | O_NOFOLLOW | O_NONBLOCK.
    let claimFd: number | undefined;
    try {
      claimFd = openSync(
        dbPath,
        fsConstants.O_WRONLY |
          fsConstants.O_CREAT |
          fsConstants.O_EXCL |
          openFlags,
        platform !== "win32" ? 0o600 : 0o666,
      );
      if (platform !== "win32") fchmodSync(claimFd, 0o600);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === "ELOOP") {
        throw new Error(`Refusing symlink at sync state DB path: ${dbPath}`);
      }
      if (code !== "EEXIST") throw err;
      assertNoSymlinkPath(dbPath, "sync state DB path");
    } finally {
      if (claimFd !== undefined) closeSync(claimFd);
    }

    assertNoSymlinkPath(`${dbPath}-wal`, "sync state WAL path");
    assertNoSymlinkPath(`${dbPath}-shm`, "sync state SHM path");
  }

  const db = new DatabaseSync(dbPath);
  if (!isMemory) {
    db.exec("PRAGMA journal_mode = WAL;");
  }
  db.exec("PRAGMA foreign_keys = ON;");
  db.exec(`PRAGMA user_version = ${SCHEMA_VERSION};`);
  db.exec(`
    CREATE TABLE IF NOT EXISTS synced_folders (
      folder_id TEXT PRIMARY KEY,
      instance_origin TEXT NOT NULL,
      remote_folder_id TEXT,
      root_path TEXT NOT NULL,
      root_path_key TEXT NOT NULL UNIQUE,
      display_name TEXT NOT NULL,
      paused INTEGER NOT NULL DEFAULT 0 CHECK (paused IN (0, 1)),
      created_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS synced_files (
      folder_id TEXT NOT NULL REFERENCES synced_folders(folder_id) ON DELETE CASCADE,
      rel_path TEXT NOT NULL,
      rel_path_key TEXT NOT NULL,
      artifact_id TEXT,
      format TEXT NOT NULL CHECK (format IN ('doc', 'html', 'pdf', 'docx', 'image', 'text')),
      base_version INTEGER,
      base_hash TEXT,
      local_hash TEXT,
      local_mtime_ms INTEGER,
      yjs_state BLOB,
      sync_state TEXT NOT NULL CHECK (sync_state IN ('synced', 'pending', 'offline', 'error')),
      last_error TEXT,
      updated_at INTEGER NOT NULL,
      PRIMARY KEY (folder_id, rel_path_key)
    );
    CREATE INDEX IF NOT EXISTS idx_synced_folders_origin
      ON synced_folders(instance_origin);
  `);

  if (!isMemory) {
    hardenDbAndWalFiles(dbPath, platform);
  }
  let walHardenedAfterWrite = false;
  const ensureWalHardened = (): void => {
    if (isMemory || walHardenedAfterWrite || platform === "win32") return;
    hardenDbAndWalFiles(dbPath, platform);
    walHardenedAfterWrite = true;
  };

  const insertFolderStmt = db.prepare(`
    INSERT INTO synced_folders (
      folder_id, instance_origin, remote_folder_id, root_path, root_path_key, display_name, paused, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, 0, ?)
  `);
  const getFolderStmt = db.prepare(
    "SELECT * FROM synced_folders WHERE instance_origin = ? AND folder_id = ?",
  );
  const listAllFoldersStmt = db.prepare(
    "SELECT * FROM synced_folders ORDER BY created_at ASC, folder_id ASC",
  );
  const listOriginFoldersStmt = db.prepare(
    "SELECT * FROM synced_folders WHERE instance_origin = ? ORDER BY created_at ASC, folder_id ASC",
  );
  const setPausedStmt = db.prepare(
    "UPDATE synced_folders SET paused = ? WHERE instance_origin = ? AND folder_id = ?",
  );
  const deleteFolderStmt = db.prepare(
    "DELETE FROM synced_folders WHERE instance_origin = ? AND folder_id = ?",
  );

  const upsertFileStmt = db.prepare(`
    INSERT INTO synced_files (
      folder_id, rel_path, rel_path_key, artifact_id, format, base_version, base_hash,
      local_hash, local_mtime_ms, yjs_state, sync_state, last_error, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(folder_id, rel_path_key) DO UPDATE SET
      rel_path = excluded.rel_path,
      artifact_id = excluded.artifact_id,
      format = excluded.format,
      base_version = excluded.base_version,
      base_hash = excluded.base_hash,
      local_hash = excluded.local_hash,
      local_mtime_ms = excluded.local_mtime_ms,
      yjs_state = excluded.yjs_state,
      sync_state = excluded.sync_state,
      last_error = excluded.last_error,
      updated_at = excluded.updated_at
  `);
  const getFileStmt = db.prepare(`
    SELECT sf.* FROM synced_files sf
    INNER JOIN synced_folders f ON f.folder_id = sf.folder_id
    WHERE f.instance_origin = ? AND sf.folder_id = ? AND sf.rel_path_key = ?
  `);
  const listFilesStmt = db.prepare(`
    SELECT sf.* FROM synced_files sf
    INNER JOIN synced_folders f ON f.folder_id = sf.folder_id
    WHERE f.instance_origin = ? AND sf.folder_id = ?
    ORDER BY sf.rel_path ASC
  `);
  const deleteFileStmt = db.prepare(`
    DELETE FROM synced_files
    WHERE folder_id = ? AND rel_path_key = ?
      AND EXISTS (SELECT 1 FROM synced_folders f WHERE f.folder_id = ? AND f.instance_origin = ?)
  `);

  return {
    addFolder(input: AddFolderInput): SyncedFolderRecord {
      const origin = normalizeInstanceOrigin(input.instanceOrigin);
      const { rootPath, rootPathKey } = normalizeRootPath(
        input.rootPath,
        platform,
      );
      const remoteFolderId = input.remoteFolderId ?? null;
      const createdAt = input.createdAt ?? Date.now();
      insertFolderStmt.run(
        input.folderId,
        origin,
        remoteFolderId,
        rootPath,
        rootPathKey,
        input.displayName,
        createdAt,
      );
      ensureWalHardened();
      return {
        folderId: input.folderId,
        instanceOrigin: origin,
        remoteFolderId,
        rootPath,
        displayName: input.displayName,
        paused: false,
        createdAt,
      };
    },

    getFolder(
      instanceOrigin: string,
      folderId: string,
    ): SyncedFolderRecord | null {
      const origin = normalizeInstanceOrigin(instanceOrigin);
      const row = getFolderStmt.get(origin, folderId) as FolderRow | undefined;
      return row ? rowToFolder(row) : null;
    },

    listFolders(instanceOrigin: string): SyncedFolderRecord[] {
      const origin = normalizeInstanceOrigin(instanceOrigin);
      const rows = listOriginFoldersStmt.all(origin) as unknown as FolderRow[];
      return rows.map(rowToFolder);
    },

    listAllFolders(): SyncedFolderRecord[] {
      const rows = listAllFoldersStmt.all() as unknown as FolderRow[];
      return rows.map(rowToFolder);
    },

    setFolderPaused(
      instanceOrigin: string,
      folderId: string,
      paused: boolean,
    ): void {
      const origin = normalizeInstanceOrigin(instanceOrigin);
      setPausedStmt.run(paused ? 1 : 0, origin, folderId);
      ensureWalHardened();
    },

    removeFolder(instanceOrigin: string, folderId: string): void {
      const origin = normalizeInstanceOrigin(instanceOrigin);
      deleteFolderStmt.run(origin, folderId);
      ensureWalHardened();
    },

    upsertFile(instanceOrigin: string, record: SyncedFileRecord): void {
      const origin = normalizeInstanceOrigin(instanceOrigin);
      const owner = getFolderStmt.get(origin, record.folderId) as
        | FolderRow
        | undefined;
      if (!owner) {
        throw new Error(
          `Folder "${record.folderId}" does not belong to instance ${origin}`,
        );
      }
      const relPathKey = normalizeRelPathKey(record.relPath, platform);
      upsertFileStmt.run(
        record.folderId,
        record.relPath,
        relPathKey,
        record.artifactId,
        record.format,
        record.baseVersion,
        record.baseHash,
        record.localHash,
        record.localMtimeMs,
        record.yjsState,
        record.syncState,
        record.lastError,
        record.updatedAt,
      );
      ensureWalHardened();
    },

    getFile(
      instanceOrigin: string,
      folderId: string,
      relPath: string,
    ): SyncedFileRecord | null {
      const origin = normalizeInstanceOrigin(instanceOrigin);
      const relPathKey = normalizeRelPathKey(relPath, platform);
      const row = getFileStmt.get(origin, folderId, relPathKey) as
        | FileRow
        | undefined;
      return row ? rowToFile(row) : null;
    },

    listFiles(instanceOrigin: string, folderId: string): SyncedFileRecord[] {
      const origin = normalizeInstanceOrigin(instanceOrigin);
      const rows = listFilesStmt.all(origin, folderId) as unknown as FileRow[];
      return rows.map(rowToFile);
    },

    deleteFile(
      instanceOrigin: string,
      folderId: string,
      relPath: string,
    ): void {
      const origin = normalizeInstanceOrigin(instanceOrigin);
      const relPathKey = normalizeRelPathKey(relPath, platform);
      deleteFileStmt.run(folderId, relPathKey, folderId, origin);
      ensureWalHardened();
    },

    close(): void {
      db.close();
    },
  };
}
