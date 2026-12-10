import { chmodSync, lstatSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { SyncFileKind } from "./safety.ts";

export type SyncedFileState = "synced" | "pending" | "offline" | "error";

export interface SyncedFolderRecord {
  readonly folderId: string;
  readonly instanceOrigin: string;
  readonly rootPath: string;
  readonly displayName: string;
  readonly paused: boolean;
  readonly createdAt: number;
}

export interface AddFolderInput {
  folderId: string;
  instanceOrigin: string;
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
  getFolder(folderId: string): SyncedFolderRecord | null;
  listFolders(instanceOrigin?: string): SyncedFolderRecord[];
  setFolderPaused(folderId: string, paused: boolean): void;
  /** Removes folder & file sync metadata only — NEVER touches files on disk. */
  removeFolder(folderId: string): void;
  upsertFile(record: SyncedFileRecord): void;
  getFile(folderId: string, relPath: string): SyncedFileRecord | null;
  listFiles(folderId: string): SyncedFileRecord[];
  deleteFile(folderId: string, relPath: string): void;
  close(): void;
}

interface FolderRow {
  folder_id: string;
  instance_origin: string;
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

function lstatOrNull(path: string) {
  try {
    return lstatSync(path);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw err;
  }
}

function rowToFolder(row: FolderRow): SyncedFolderRecord {
  return {
    folderId: row.folder_id,
    instanceOrigin: row.instance_origin,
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

/**
 * Opens a `node:sqlite` sync state store keyed by `instanceOrigin` (`#4283`-ready).
 * Supports `":memory:"` for unit tests and enforces `0o600` permissions + symlink refusal on disk.
 */
export function openSyncStateStore(
  dbPath: string,
  opts: { platform?: NodeJS.Platform } = {},
): SyncStateStore {
  const platform = opts.platform ?? process.platform;
  const isMemory = dbPath === ":memory:";

  if (!isMemory) {
    const existing = lstatOrNull(dbPath);
    if (existing?.isSymbolicLink()) {
      throw new Error(`Refusing symlink at sync state DB path: ${dbPath}`);
    }
    if (existing?.isDirectory()) {
      throw new Error(`Sync state DB path is a directory: ${dbPath}`);
    }
    mkdirSync(dirname(dbPath), {
      recursive: true,
      ...(platform !== "win32" ? { mode: 0o700 } : {}),
    });
  }

  const db = new DatabaseSync(dbPath);
  if (!isMemory) {
    db.exec("PRAGMA journal_mode = WAL;");
  }
  db.exec("PRAGMA foreign_keys = ON;");
  db.exec(`
    CREATE TABLE IF NOT EXISTS synced_folders (
      folder_id TEXT PRIMARY KEY,
      instance_origin TEXT NOT NULL,
      root_path TEXT NOT NULL,
      display_name TEXT NOT NULL,
      paused INTEGER NOT NULL DEFAULT 0,
      created_at INTEGER NOT NULL,
      UNIQUE(instance_origin, root_path)
    );
    CREATE TABLE IF NOT EXISTS synced_files (
      folder_id TEXT NOT NULL REFERENCES synced_folders(folder_id) ON DELETE CASCADE,
      rel_path TEXT NOT NULL,
      artifact_id TEXT,
      format TEXT NOT NULL,
      base_version INTEGER,
      base_hash TEXT,
      local_hash TEXT,
      local_mtime_ms INTEGER,
      yjs_state BLOB,
      sync_state TEXT NOT NULL,
      last_error TEXT,
      updated_at INTEGER NOT NULL,
      PRIMARY KEY (folder_id, rel_path)
    );
    CREATE INDEX IF NOT EXISTS idx_synced_folders_origin
      ON synced_folders(instance_origin);
  `);

  if (!isMemory && platform !== "win32") {
    chmodSync(dbPath, 0o600);
  }

  const insertFolderStmt = db.prepare(`
    INSERT INTO synced_folders (folder_id, instance_origin, root_path, display_name, paused, created_at)
    VALUES (?, ?, ?, ?, 0, ?)
  `);
  const getFolderStmt = db.prepare(
    "SELECT * FROM synced_folders WHERE folder_id = ?",
  );
  const listAllFoldersStmt = db.prepare(
    "SELECT * FROM synced_folders ORDER BY created_at ASC, folder_id ASC",
  );
  const listOriginFoldersStmt = db.prepare(
    "SELECT * FROM synced_folders WHERE instance_origin = ? ORDER BY created_at ASC, folder_id ASC",
  );
  const setPausedStmt = db.prepare(
    "UPDATE synced_folders SET paused = ? WHERE folder_id = ?",
  );
  const deleteFolderStmt = db.prepare(
    "DELETE FROM synced_folders WHERE folder_id = ?",
  );

  const upsertFileStmt = db.prepare(`
    INSERT INTO synced_files (
      folder_id, rel_path, artifact_id, format, base_version, base_hash,
      local_hash, local_mtime_ms, yjs_state, sync_state, last_error, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(folder_id, rel_path) DO UPDATE SET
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
  const getFileStmt = db.prepare(
    "SELECT * FROM synced_files WHERE folder_id = ? AND rel_path = ?",
  );
  const listFilesStmt = db.prepare(
    "SELECT * FROM synced_files WHERE folder_id = ? ORDER BY rel_path ASC",
  );
  const deleteFileStmt = db.prepare(
    "DELETE FROM synced_files WHERE folder_id = ? AND rel_path = ?",
  );

  return {
    addFolder(input: AddFolderInput): SyncedFolderRecord {
      const createdAt = input.createdAt ?? Date.now();
      insertFolderStmt.run(
        input.folderId,
        input.instanceOrigin,
        input.rootPath,
        input.displayName,
        createdAt,
      );
      return {
        folderId: input.folderId,
        instanceOrigin: input.instanceOrigin,
        rootPath: input.rootPath,
        displayName: input.displayName,
        paused: false,
        createdAt,
      };
    },

    getFolder(folderId: string): SyncedFolderRecord | null {
      const row = getFolderStmt.get(folderId) as FolderRow | undefined;
      return row ? rowToFolder(row) : null;
    },

    listFolders(instanceOrigin?: string): SyncedFolderRecord[] {
      const rows = (instanceOrigin !== undefined
        ? listOriginFoldersStmt.all(instanceOrigin)
        : listAllFoldersStmt.all()) as unknown as FolderRow[];
      return rows.map(rowToFolder);
    },

    setFolderPaused(folderId: string, paused: boolean): void {
      setPausedStmt.run(paused ? 1 : 0, folderId);
    },

    removeFolder(folderId: string): void {
      deleteFolderStmt.run(folderId);
    },

    upsertFile(record: SyncedFileRecord): void {
      upsertFileStmt.run(
        record.folderId,
        record.relPath,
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
    },

    getFile(folderId: string, relPath: string): SyncedFileRecord | null {
      const row = getFileStmt.get(folderId, relPath) as FileRow | undefined;
      return row ? rowToFile(row) : null;
    },

    listFiles(folderId: string): SyncedFileRecord[] {
      const rows = listFilesStmt.all(folderId) as unknown as FileRow[];
      return rows.map(rowToFile);
    },

    deleteFile(folderId: string, relPath: string): void {
      deleteFileStmt.run(folderId, relPath);
    },

    close(): void {
      db.close();
    },
  };
}
