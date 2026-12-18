import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { openSyncStateStore } from "../src/state-store.ts";

const ORIGIN_A = "https://artifacts.leourbina.com";
const ORIGIN_B = "https://mit-ai.open-artifacts.app";

describe("node:sqlite multi-instance sync state store (#4283-ready)", () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop();
      if (dir) rmSync(dir, { recursive: true, force: true });
    }
  });

  function makeTempDir(): string {
    const dir = mkdtempSync(join(tmpdir(), "oa-local-sync-db-"));
    tempDirs.push(dir);
    return dir;
  }

  it("enforces strict per-instance tenant isolation, normalizes origins, stores remoteFolderId, and prevents one local folder syncing to two instances", () => {
    const store = openSyncStateStore(":memory:", { platform: "darwin" });
    try {
      const addedA = store.addFolder({
        folderId: "fld_q4",
        instanceOrigin: "HTTPS://ARTIFACTS.LEOURBINA.COM/extra/path",
        rootPath: "/Users/leo/Documents/Q4 Board",
        displayName: "Q4 Board",
        remoteFolderId: "rfld_123",
        createdAt: 1000,
      });
      expect(addedA.instanceOrigin).toBe(ORIGIN_A);
      expect(addedA.remoteFolderId).toBe("rfld_123");

      // Same local folder (even different case on macOS/Windows) CANNOT bind to another instance.
      expect(() =>
        store.addFolder({
          folderId: "fld_mit_dup",
          instanceOrigin: ORIGIN_B,
          rootPath: "/users/leo/documents/q4 board",
          displayName: "Q4 Board",
          createdAt: 1500,
        }),
      ).toThrow();

      store.addFolder({
        folderId: "fld_mit",
        instanceOrigin: ORIGIN_B,
        rootPath: "/Users/leo/Documents/MIT Notes",
        displayName: "MIT Notes",
        createdAt: 2000,
      });

      expect(store.listAllFolders().length).toBe(2);
      expect(store.listFolders(ORIGIN_A).map((f) => f.folderId)).toEqual([
        "fld_q4",
      ]);
      expect(store.listFolders(ORIGIN_B).map((f) => f.folderId)).toEqual([
        "fld_mit",
      ]);

      // Cross-instance get/pause/remove/file ops are isolated.
      expect(store.getFolder(ORIGIN_B, "fld_q4")).toBeNull();
      store.setFolderPaused(ORIGIN_B, "fld_q4", true);
      expect(store.getFolder(ORIGIN_A, "fld_q4")?.paused).toBe(false);

      store.setFolderPaused(ORIGIN_A, "fld_q4", true);
      expect(store.getFolder(ORIGIN_A, "fld_q4")?.paused).toBe(true);
      store.setFolderPaused(ORIGIN_A, "fld_q4", false);
      expect(store.getFolder(ORIGIN_A, "fld_q4")?.paused).toBe(false);

      expect(() =>
        store.upsertFile(ORIGIN_B, {
          folderId: "fld_q4",
          relPath: "Summary.md",
          artifactId: "art_x",
          format: "doc",
          baseVersion: 1,
          baseHash: "h1",
          localHash: "h1",
          localMtimeMs: 100,
          yjsState: null,
          syncState: "synced",
          lastError: null,
          updatedAt: 1000,
        }),
      ).toThrow();

      // Cross-instance removeFolder must NOT delete instance A's folder.
      store.removeFolder(ORIGIN_B, "fld_q4");
      expect(store.getFolder(ORIGIN_A, "fld_q4")).not.toBeNull();
    } finally {
      store.close();
    }
  });

  it("roundtrips file metadata, folds case-colliding relPaths on macOS/Windows, and unlinks non-destructively", () => {
    const dir = makeTempDir();
    const realFile = join(dir, "Summary.md");
    writeFileSync(realFile, "# Keep me safe on disk\n");

    const store = openSyncStateStore(":memory:", { platform: "darwin" });
    try {
      store.addFolder({
        folderId: "fld_1",
        instanceOrigin: ORIGIN_A,
        rootPath: dir,
        displayName: "Board",
        createdAt: 1000,
      });

      const yjsBlob = new Uint8Array([1, 2, 3, 4, 255]);
      store.upsertFile(ORIGIN_A, {
        folderId: "fld_1",
        relPath: "Summary.md",
        artifactId: "art_123",
        format: "doc",
        baseVersion: 3,
        baseHash: "abc",
        localHash: "abc",
        localMtimeMs: 123456,
        yjsState: yjsBlob,
        syncState: "synced",
        lastError: null,
        updatedAt: 5000,
      });

      // Case-colliding relPath lookup & upsert updates the same row on macOS/Windows.
      const loadedLower = store.getFile(ORIGIN_A, "fld_1", "summary.md");
      expect(loadedLower).not.toBeNull();
      expect(loadedLower?.artifactId).toBe("art_123");
      expect(Array.from(loadedLower?.yjsState ?? [])).toEqual([
        1, 2, 3, 4, 255,
      ]);

      store.upsertFile(ORIGIN_A, {
        folderId: "fld_1",
        relPath: "summary.md",
        artifactId: "art_123",
        format: "doc",
        baseVersion: 4,
        baseHash: "def",
        localHash: "def",
        localMtimeMs: 123999,
        yjsState: yjsBlob,
        syncState: "synced",
        lastError: null,
        updatedAt: 6000,
      });
      expect(store.listFiles(ORIGIN_A, "fld_1").length).toBe(1);
      expect(store.getFile(ORIGIN_A, "fld_1", "Summary.md")?.baseVersion).toBe(
        4,
      );
      expect(store.getFile(ORIGIN_B, "fld_1", "Summary.md")).toBeNull();
      expect(store.listFiles(ORIGIN_B, "fld_1")).toEqual([]);

      // Removing folder deletes metadata only and cascades synced_files; disk file stays intact.
      store.removeFolder(ORIGIN_A, "fld_1");
      expect(store.getFolder(ORIGIN_A, "fld_1")).toBeNull();
      expect(store.listFiles(ORIGIN_A, "fld_1")).toEqual([]);
      expect(existsSync(realFile)).toBe(true);
      expect(readFileSync(realFile, "utf8")).toBe("# Keep me safe on disk\n");
    } finally {
      store.close();
    }
  });

  it("sets 0700 only on newly created parent dirs, 0600 on DB/WAL/SHM, and refuses symlink db/wal/shm paths", () => {
    const dir = makeTempDir();
    const stateDir = join(dir, "state");
    const dbPath = join(stateDir, "sync.sqlite");
    const store = openSyncStateStore(dbPath);
    try {
      store.addFolder({
        folderId: "fld_perm",
        instanceOrigin: ORIGIN_A,
        rootPath: "/Users/leo/Documents/Board",
        displayName: "Board",
        createdAt: 1000,
      });

      if (process.platform !== "win32") {
        expect(statSync(stateDir).mode & 0o777).toBe(0o700);
        expect(statSync(dbPath).mode & 0o777).toBe(0o600);
        for (const suffix of ["-wal", "-shm"]) {
          const sibling = `${dbPath}${suffix}`;
          if (existsSync(sibling)) {
            expect(statSync(sibling).mode & 0o777).toBe(0o600);
          }
        }
      }
    } finally {
      store.close();
    }

    // Pre-existing parent dir permissions must NOT be clobbered.
    const existingParent = join(dir, "preexisting");
    mkdirSync(existingParent);
    if (process.platform !== "win32") {
      chmodSync(existingParent, 0o755);
    }
    const existingDbPath = join(existingParent, "sync.sqlite");
    const store2 = openSyncStateStore(existingDbPath);
    store2.close();
    if (process.platform !== "win32") {
      expect(statSync(existingParent).mode & 0o777).toBe(0o755);
      expect(statSync(existingDbPath).mode & 0o777).toBe(0o600);
    }

    const linkDb = join(dir, "link.sqlite");
    symlinkSync(dbPath, linkDb);
    expect(() => openSyncStateStore(linkDb)).toThrow();

    // Pre-planted -wal symlink must be refused without touching victim.
    const victim = join(dir, "victim.txt");
    writeFileSync(victim, "untouched");
    const walAttackDb = join(dir, "wal-attack.sqlite");
    symlinkSync(victim, `${walAttackDb}-wal`);
    expect(() => openSyncStateStore(walAttackDb)).toThrow();
    expect(readFileSync(victim, "utf8")).toBe("untouched");

    // Pre-planted -shm symlink must be refused without touching victim.
    const shmAttackDb = join(dir, "shm-attack.sqlite");
    symlinkSync(victim, `${shmAttackDb}-shm`);
    expect(() => openSyncStateStore(shmAttackDb)).toThrow();
    expect(readFileSync(victim, "utf8")).toBe("untouched");
  });
});
