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
import { basename, dirname, join, resolve, sep } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { diskIdentity, pathsOverlap } from "./path-utils.ts";
import type { SyncFileKind } from "./safety.ts";
import { mergeYjsUpdates } from "./yjs-doc-sync.ts";

export type SyncedFileState = "synced" | "pending" | "offline" | "error";

export class FolderPathOverlapError extends Error {
  readonly code = "FOLDER_PATH_OVERLAP" as const;
  constructor(
    readonly candidatePath: string,
    readonly existingPath: string,
    readonly existingOrigin: string,
    readonly existingFolderId: string,
  ) {
    super(
      `This folder overlaps an existing synced folder (${existingPath}) bound to ${existingOrigin}.`,
    );
    this.name = "FolderPathOverlapError";
  }
}

export interface SyncedFolderRecord {
  readonly rootId?: string | null;
  readonly instanceId?: string | null;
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
  instanceId?: string | null;
  instanceOrigin: string;
  remoteFolderId?: string | null;
  rootPath: string;
  displayName: string;
  createdAt?: number;
}

export interface SyncedFileRecord {
  readonly diskId?: string | null;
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

export type SyncPrompt =
  | { kind: "attach" }
  | { kind: "confirm-delete"; artifactIds: string[] };

export interface FolderArtifact {
  artifactId: string;
  relPath: string;
  format: SyncFileKind;
  version: number | null;
  syncedAt: number | null;
  state: SyncedFileState;
}

export interface SyncStateStore {
  hasFolderArtifact(
    origin: string,
    folderId: string,
    artifactId: string,
  ): boolean;
  listFolderArtifacts(origin: string, folderId: string): FolderArtifact[];
  locateFolder(origin: string, folderId: string, pickedPath: string): boolean;
  /** Reuse the same Yjs struct IDs if the room accepted an edit but the reply was lost. */
  stageDocUpdate(
    origin: string,
    folderId: string,
    artifactId: string,
    hash: string,
    update: Uint8Array,
  ): Uint8Array;
  /** Only a successful sync may authorize a cached replica for this session. */
  setCacheSession(origin: string, session: string | null): void;
  cachedDocs(
    origin: string,
    session: string,
  ): Array<{ artifactId: string; name: string; folder: string }>;
  readCachedDoc(
    origin: string,
    session: string,
    artifactId: string,
  ): string | null;
  bindFolder(
    instanceOrigin: string,
    folderId: string,
    remoteFolderId: string,
  ): void;
  getPrompt(instanceOrigin: string, folderId: string): SyncPrompt | undefined;
  setDeletePrompt(
    instanceOrigin: string,
    folderId: string,
    artifactIds: string[] | null,
  ): void;
  detachFile(
    instanceOrigin: string,
    folderId: string,
    artifactId: string,
  ): void;
  detachedIds(instanceOrigin: string, folderId: string): Set<string>;
  renameFile(
    instanceOrigin: string,
    folderId: string,
    oldPath: string,
    newPath: string,
  ): void;
  addFolder(input: AddFolderInput): SyncedFolderRecord;
  getFolder(
    instanceOrigin: string,
    folderId: string,
  ): SyncedFolderRecord | null;
  /** Lists folders strictly scoped to a single `instanceOrigin` (`#4283` tenant isolation). */
  listFolders(instanceOrigin: string): SyncedFolderRecord[];
  /** Lists folders explicitly bound to an `instanceId` (`#4283`). */
  listFoldersByInstanceId(instanceId: string): SyncedFolderRecord[];
  /** Backfills `instanceId` on an existing folder binding during single-to-multi migration. */
  setFolderInstanceId(
    instanceOrigin: string,
    folderId: string,
    instanceId: string,
  ): void;
  /** Counts pending/offline/error file sync records and queued doc edits for an instance. */
  countPendingChanges(instanceOrigin: string): number;
  /** Removes all folder & file sync metadata for an instance — NEVER touches local files. */
  removeAllFoldersForInstance(instanceOrigin: string): number;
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
  root_id: string | null;
  instance_id: string | null;
  folder_id: string;
  instance_origin: string;
  remote_folder_id: string | null;
  root_path: string;
  root_path_key: string;
  display_name: string;
  paused: number;
  created_at: number;
}

interface FileRow {
  disk_id: string | null;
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
const SCHEMA_VERSION = 3;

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

function isWindowsDriveRoot(path: string): boolean {
  return /^[A-Za-z]:[\\/]+$/i.test(path);
}

function resolveWithExistingAncestor(trimmed: string): string {
  const absolute = resolve(trimmed);
  const existing = lstatOrNull(absolute);
  if (existing) {
    return realpathSync.native(absolute);
  }
  const missingSegments: string[] = [];
  let cursor = absolute;
  for (;;) {
    const parent = dirname(cursor);
    if (parent === cursor) {
      return absolute;
    }
    missingSegments.unshift(basename(cursor));
    cursor = parent;
    if (lstatOrNull(cursor)) {
      const realAncestor = realpathSync.native(cursor);
      return join(realAncestor, ...missingSegments);
    }
  }
}

function normalizeRootPath(
  rawPath: string,
  platform: NodeJS.Platform,
): { rootPath: string; rootPathKey: string } {
  const trimmed = rawPath.trim();
  if (!trimmed) throw new Error("rootPath must not be empty");
  let canonical = resolveWithExistingAncestor(trimmed);
  while (
    canonical.length > 1 &&
    !isWindowsDriveRoot(canonical) &&
    (canonical.endsWith(sep) ||
      canonical.endsWith("/") ||
      canonical.endsWith("\\"))
  ) {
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
    instanceId: row.instance_id ?? null,
    instanceOrigin: row.instance_origin,
    remoteFolderId: row.remote_folder_id,
    rootPath: row.root_path,
    rootId: row.root_id,
    displayName: row.display_name,
    paused: row.paused !== 0,
    createdAt: row.created_at,
  };
}

function rowToFile(row: FileRow): SyncedFileRecord {
  return {
    folderId: row.folder_id,
    diskId: row.disk_id,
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
  const version = db.prepare("PRAGMA user_version").get()?.user_version;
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
    CREATE TABLE IF NOT EXISTS sync_prompts (
      folder_id TEXT PRIMARY KEY REFERENCES synced_folders(folder_id) ON DELETE CASCADE,
      delete_ids TEXT
    );
    CREATE TABLE IF NOT EXISTS pending_doc_edits (
      folder_id TEXT NOT NULL REFERENCES synced_folders(folder_id) ON DELETE CASCADE,
      artifact_id TEXT NOT NULL,
      disk_hash TEXT NOT NULL,
      delta BLOB NOT NULL,
      PRIMARY KEY(folder_id, artifact_id)
    );
    CREATE TABLE IF NOT EXISTS cached_docs (
      folder_id TEXT NOT NULL REFERENCES synced_folders(folder_id) ON DELETE CASCADE,
      artifact_id TEXT NOT NULL,
      session TEXT NOT NULL,
      PRIMARY KEY(folder_id, artifact_id)
    );
    CREATE TABLE IF NOT EXISTS detached_files (
      folder_id TEXT NOT NULL REFERENCES synced_folders(folder_id) ON DELETE CASCADE,
      artifact_id TEXT NOT NULL,
      PRIMARY KEY(folder_id, artifact_id)
    );
  `);
  // Only pre-existing unbound roots were whole-Library mirrors. A new root
  // may legitimately await its first connection across several restarts.
  if (Number(version) < 2) {
    db.exec("BEGIN IMMEDIATE");
    if (
      !db
        .prepare("PRAGMA table_info(synced_files)")
        .all()
        .some((c) => c.name === "disk_id")
    )
      db.exec("ALTER TABLE synced_files ADD COLUMN disk_id TEXT");
    if (
      !db
        .prepare("PRAGMA table_info(synced_folders)")
        .all()
        .some((c) => c.name === "root_id")
    )
      db.exec("ALTER TABLE synced_folders ADD COLUMN root_id TEXT");
    db.exec(`
      -- Older stores could map several local roots to the same remote folder.
      -- Treat the ambiguous bindings just like the unbound mirrors.
      UPDATE synced_folders SET remote_folder_id = NULL
      WHERE (instance_origin, remote_folder_id) IN (
        SELECT instance_origin, remote_folder_id FROM synced_folders
        WHERE remote_folder_id IS NOT NULL GROUP BY instance_origin, remote_folder_id
        HAVING COUNT(*) > 1
      ) OR trim(remote_folder_id) = '';
      INSERT OR IGNORE INTO sync_prompts(folder_id)
        SELECT folder_id FROM synced_folders WHERE remote_folder_id IS NULL;
      CREATE UNIQUE INDEX IF NOT EXISTS idx_synced_folders_remote
        ON synced_folders(instance_origin, remote_folder_id) WHERE remote_folder_id IS NOT NULL;
      PRAGMA user_version = 2;
      COMMIT;`);
  }
  if (Number(version) < 3) {
    db.exec("BEGIN IMMEDIATE");
    if (
      !db
        .prepare("PRAGMA table_info(synced_folders)")
        .all()
        .some((c) => c.name === "instance_id")
    ) {
      db.exec("ALTER TABLE synced_folders ADD COLUMN instance_id TEXT");
    }
    db.exec(`
      CREATE INDEX IF NOT EXISTS idx_synced_folders_instance_id
        ON synced_folders(instance_id);
      PRAGMA user_version = ${SCHEMA_VERSION};
      COMMIT;`);
  }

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
      folder_id, instance_id, instance_origin, remote_folder_id, root_path, root_path_key, display_name, paused, created_at, root_id
    ) VALUES (?, ?, ?, ?, ?, ?, ?, 0, ?, ?)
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
  const listByInstanceIdStmt = db.prepare(
    "SELECT * FROM synced_folders WHERE instance_id = ? ORDER BY created_at ASC, folder_id ASC",
  );
  const setFolderInstanceIdStmt = db.prepare(
    "UPDATE synced_folders SET instance_id = ? WHERE instance_origin = ? AND folder_id = ?",
  );
  const deleteAllOriginFoldersStmt = db.prepare(
    "DELETE FROM synced_folders WHERE instance_origin = ?",
  );
  const countPendingFilesStmt = db.prepare(`
    SELECT COUNT(*) AS count FROM synced_files sf
    INNER JOIN synced_folders f ON f.folder_id = sf.folder_id
    WHERE f.instance_origin = ? AND sf.sync_state IN ('pending', 'offline', 'error')
  `);
  const countPendingDocEditsStmt = db.prepare(`
    SELECT COUNT(*) AS count FROM pending_doc_edits p
    INNER JOIN synced_folders f ON f.folder_id = p.folder_id
    WHERE f.instance_origin = ?
      AND NOT EXISTS (
        SELECT 1 FROM synced_files sf
        WHERE sf.folder_id = p.folder_id
          AND sf.artifact_id = p.artifact_id
          AND sf.sync_state IN ('pending', 'offline', 'error')
      )
  `);
  const setPausedStmt = db.prepare(
    "UPDATE synced_folders SET paused = ? WHERE instance_origin = ? AND folder_id = ?",
  );
  const deleteFolderStmt = db.prepare(
    "DELETE FROM synced_folders WHERE instance_origin = ? AND folder_id = ?",
  );

  const upsertFileStmt = db.prepare(`
    INSERT INTO synced_files (
      folder_id, rel_path, rel_path_key, artifact_id, format, base_version, base_hash,
      local_hash, local_mtime_ms, yjs_state, sync_state, last_error, updated_at, disk_id
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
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
      disk_id = excluded.disk_id,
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
  // Folder cards need only the mapped rows, never SQLite's potentially large
  // Yjs blobs or the cached transport errors.
  const cards = db.prepare(`
    SELECT s.artifact_id,s.rel_path,s.format,s.base_version,s.sync_state,s.updated_at
    FROM synced_files s JOIN synced_folders f USING(folder_id)
    WHERE f.instance_origin=? AND f.folder_id=? AND f.remote_folder_id IS NOT NULL
      AND s.artifact_id IS NOT NULL
    ORDER BY s.rel_path COLLATE NOCASE
  `);
  const hasCard = db.prepare(`
    SELECT 1 FROM synced_files s JOIN synced_folders f USING(folder_id)
    WHERE f.instance_origin=? AND f.folder_id=? AND f.remote_folder_id IS NOT NULL
      AND s.artifact_id=? AND s.sync_state='synced'
  `);
  const deleteFileStmt = db.prepare(`
    DELETE FROM synced_files
    WHERE folder_id = ? AND rel_path_key = ?
      AND EXISTS (SELECT 1 FROM synced_folders f WHERE f.folder_id = ? AND f.instance_origin = ?)
  `);

  function requireFolder(instanceOrigin: string, folderId: string) {
    const row = getFolderStmt.get(
      normalizeInstanceOrigin(instanceOrigin),
      folderId,
    ) as FolderRow | undefined;
    if (!row) throw new Error("Unknown synced folder");
    return row;
  }

  // Reuse the private SQLite replica. Neither discovery nor reading touches
  // the live filesystem, which may have changed (or disappeared) offline.
  const sessions = new Map<string, string>();
  const cachedFrom = `FROM cached_docs c
    JOIN synced_files s ON c.folder_id=s.folder_id AND c.artifact_id=s.artifact_id
    JOIN synced_folders f ON f.folder_id=s.folder_id
    WHERE f.instance_origin=? AND c.session=? AND s.format='doc'
      AND s.yjs_state IS NOT NULL AND s.base_hash IS NOT NULL`;
  return {
    stageDocUpdate(origin, folderId, artifactId, hash, update) {
      requireFolder(normalizeInstanceOrigin(origin), folderId);
      const old = db
        .prepare(
          "SELECT delta FROM pending_doc_edits WHERE folder_id=? AND artifact_id=? AND disk_hash=?",
        )
        .get(folderId, artifactId, hash);
      if (old?.delta instanceof Uint8Array) return old.delta;
      db.prepare(
        "INSERT OR REPLACE INTO pending_doc_edits VALUES(?,?,?,?)",
      ).run(folderId, artifactId, hash, update);
      return update;
    },
    setCacheSession(instanceOrigin, session) {
      const origin = normalizeInstanceOrigin(instanceOrigin);
      if (session) sessions.set(origin, session);
      else {
        sessions.delete(origin);
        db.prepare(
          "DELETE FROM cached_docs WHERE folder_id IN (SELECT folder_id FROM synced_folders WHERE instance_origin=?)",
        ).run(origin);
      }
    },
    cachedDocs(instanceOrigin, session) {
      const origin = normalizeInstanceOrigin(instanceOrigin);
      return db
        .prepare(
          `SELECT s.artifact_id,s.rel_path,f.display_name ${cachedFrom} ORDER BY f.display_name,s.rel_path`,
        )
        .all(origin, session)
        .map((row) => ({
          artifactId: String(row.artifact_id),
          name: String(row.rel_path).split("/").pop() ?? "",
          folder: String(row.display_name),
        }));
    },
    readCachedDoc(instanceOrigin, session, id) {
      const origin = normalizeInstanceOrigin(instanceOrigin);
      const row = db
        .prepare(`SELECT s.yjs_state ${cachedFrom} AND c.artifact_id=?`)
        .get(origin, session, id);
      if (!(row?.yjs_state instanceof Uint8Array)) return null;
      return mergeYjsUpdates([row.yjs_state]).markdown;
    },
    getPrompt(instanceOrigin, folderId) {
      requireFolder(instanceOrigin, folderId);
      const row = db
        .prepare("SELECT delete_ids FROM sync_prompts WHERE folder_id=?")
        .get(folderId);
      if (!row) return undefined;
      return row.delete_ids === null
        ? { kind: "attach" }
        : {
            kind: "confirm-delete",
            artifactIds: JSON.parse(String(row.delete_ids)),
          };
    },
    setDeletePrompt(instanceOrigin, folderId, ids) {
      if (!requireFolder(instanceOrigin, folderId).remote_folder_id)
        throw new Error("Choose a workspace folder first");
      if (ids)
        db.prepare(
          "INSERT OR REPLACE INTO sync_prompts(folder_id,delete_ids) VALUES (?,?)",
        ).run(folderId, JSON.stringify(ids));
      else
        db.prepare("DELETE FROM sync_prompts WHERE folder_id=?").run(folderId);
    },
    bindFolder(instanceOrigin, folderId, remoteFolderId) {
      if (
        !remoteFolderId.trim() ||
        requireFolder(instanceOrigin, folderId).remote_folder_id !== null
      )
        throw new Error("Invalid workspace folder binding");
      db.exec("BEGIN IMMEDIATE");
      try {
        db.prepare(
          "UPDATE synced_folders SET remote_folder_id=? WHERE folder_id=?",
        ).run(remoteFolderId, folderId);
        // Old Library ids must never drive local deletes or updates in the new folder.
        const removed = db
          .prepare("DELETE FROM sync_prompts WHERE folder_id=?")
          .run(folderId);
        if (removed.changes)
          db.prepare("DELETE FROM synced_files WHERE folder_id=?").run(
            folderId,
          );
        db.exec("COMMIT");
      } catch (err) {
        db.exec("ROLLBACK");
        throw err;
      }
    },
    detachFile(instanceOrigin, folderId, artifactId) {
      requireFolder(instanceOrigin, folderId);
      db.prepare("INSERT OR IGNORE INTO detached_files VALUES (?,?)").run(
        folderId,
        artifactId,
      );
      db.prepare(
        "DELETE FROM synced_files WHERE folder_id=? AND artifact_id=?",
      ).run(folderId, artifactId);
    },
    detachedIds(instanceOrigin, folderId) {
      requireFolder(instanceOrigin, folderId);
      return new Set(
        db
          .prepare("SELECT artifact_id FROM detached_files WHERE folder_id=?")
          .all(folderId)
          .map((row) => String(row.artifact_id)),
      );
    },
    renameFile(instanceOrigin, folderId, oldPath, newPath) {
      requireFolder(instanceOrigin, folderId);
      const from = normalizeRelPathKey(oldPath, platform);
      const to = normalizeRelPathKey(newPath, platform);
      // An offline scan may have queued the new name before the rename was detected.
      if (from !== to)
        db.prepare(
          "DELETE FROM synced_files WHERE folder_id=? AND rel_path_key=? AND artifact_id IS NULL",
        ).run(folderId, to);
      db.prepare(
        "UPDATE synced_files SET rel_path=?,rel_path_key=? WHERE folder_id=? AND rel_path_key=?",
      ).run(newPath, to, folderId, from);
    },
    addFolder(input: AddFolderInput): SyncedFolderRecord {
      const origin = normalizeInstanceOrigin(input.instanceOrigin);
      const { rootPath, rootPathKey } = normalizeRootPath(
        input.rootPath,
        platform,
      );
      for (const row of listAllFoldersStmt.all() as unknown as FolderRow[]) {
        const other = String(row.root_path_key);
        if (pathsOverlap(other, rootPathKey)) {
          throw new FolderPathOverlapError(
            rootPath,
            row.root_path,
            row.instance_origin,
            row.folder_id,
          );
        }
      }
      const instanceId = input.instanceId?.trim() || null;
      const remoteFolderId = input.remoteFolderId?.trim() || null;
      const createdAt = input.createdAt ?? Date.now();
      const stat = lstatOrNull(rootPath);
      const rootId = stat ? diskIdentity(stat) : null;
      insertFolderStmt.run(
        input.folderId,
        instanceId,
        origin,
        remoteFolderId,
        rootPath,
        rootPathKey,
        input.displayName,
        createdAt,
        rootId,
      );
      ensureWalHardened();
      return {
        folderId: input.folderId,
        instanceId,
        instanceOrigin: origin,
        remoteFolderId,
        rootPath,
        displayName: input.displayName,
        rootId,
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

    listFoldersByInstanceId(instanceId: string): SyncedFolderRecord[] {
      const rows = listByInstanceIdStmt.all(
        instanceId,
      ) as unknown as FolderRow[];
      return rows.map(rowToFolder);
    },

    setFolderInstanceId(
      instanceOrigin: string,
      folderId: string,
      instanceId: string,
    ): void {
      const origin = normalizeInstanceOrigin(instanceOrigin);
      requireFolder(origin, folderId);
      setFolderInstanceIdStmt.run(instanceId, origin, folderId);
      ensureWalHardened();
    },

    countPendingChanges(instanceOrigin: string): number {
      const origin = normalizeInstanceOrigin(instanceOrigin);
      const fileRow = countPendingFilesStmt.get(origin) as
        | { count: number }
        | undefined;
      const docRow = countPendingDocEditsStmt.get(origin) as
        | { count: number }
        | undefined;
      return Number(fileRow?.count ?? 0) + Number(docRow?.count ?? 0);
    },

    removeAllFoldersForInstance(instanceOrigin: string): number {
      const origin = normalizeInstanceOrigin(instanceOrigin);
      const res = deleteAllOriginFoldersStmt.run(origin);
      ensureWalHardened();
      return Number(res.changes ?? 0);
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
      requireFolder(origin, record.folderId);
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
        record.diskId ?? null,
      );
      if (
        record.syncState === "synced" &&
        record.artifactId &&
        record.format === "doc"
      ) {
        db.prepare(
          "DELETE FROM pending_doc_edits WHERE folder_id=? AND artifact_id=?",
        ).run(record.folderId, record.artifactId);
      }
      const session = sessions.get(origin);
      if (
        session &&
        record.syncState === "synced" &&
        record.artifactId &&
        record.yjsState
      ) {
        db.prepare("INSERT OR REPLACE INTO cached_docs VALUES(?,?,?)").run(
          record.folderId,
          record.artifactId,
          session,
        );
      }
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

    hasFolderArtifact(origin, folderId, artifactId) {
      return !!hasCard.get(
        normalizeInstanceOrigin(origin),
        folderId,
        artifactId,
      );
    },
    listFolderArtifacts(instanceOrigin, folderId) {
      return cards
        .all(normalizeInstanceOrigin(instanceOrigin), folderId)
        .map((row) => ({
          artifactId: String(row.artifact_id),
          relPath: String(row.rel_path),
          format: row.format as SyncFileKind,
          version: row.base_version as number | null,
          state: row.sync_state as SyncedFileState,
          syncedAt: row.sync_state === "synced" ? Number(row.updated_at) : null,
        }));
    },
    locateFolder(instanceOrigin, folderId, pickedPath) {
      const origin = normalizeInstanceOrigin(instanceOrigin);
      const rec = requireFolder(origin, folderId);
      const { rootPath, rootPathKey } = normalizeRootPath(pickedPath, platform);
      const stat = lstatOrNull(rootPath);
      // Pointing a mapping at an unrelated directory could propagate deletes.
      if (
        !rec.root_id ||
        !stat?.isDirectory() ||
        diskIdentity(stat) !== rec.root_id
      )
        return false;
      for (const row of listAllFoldersStmt.all()) {
        if (row.folder_id === folderId) continue;
        const other = String(row.root_path_key);
        if (pathsOverlap(other, rootPathKey)) return false;
      }
      db.prepare(
        "UPDATE synced_folders SET root_path=?,root_path_key=? WHERE instance_origin=? AND folder_id=?",
      ).run(rootPath, rootPathKey, origin, folderId);
      return true;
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
