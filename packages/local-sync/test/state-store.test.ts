import {
  existsSync,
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

  it("isolates synced folders by instanceOrigin and supports pause/resume", () => {
    const store = openSyncStateStore(":memory:");
    try {
      store.addFolder({
        folderId: "fld_q4",
        instanceOrigin: "https://artifacts.leourbina.com",
        rootPath: "/Users/leo/Documents/Q4 Board",
        displayName: "Q4 Board",
        createdAt: 1000,
      });
      store.addFolder({
        folderId: "fld_mit",
        instanceOrigin: "https://mit-ai.open-artifacts.app",
        rootPath: "/Users/leo/Documents/Q4 Board",
        displayName: "Q4 Board",
        createdAt: 2000,
      });

      expect(store.listAllFolders().length).toBe(2);
      expect(
        store
          .listFolders("https://artifacts.leourbina.com")
          .map((f) => f.folderId),
      ).toEqual(["fld_q4"]);
      expect(
        store
          .listFolders("https://mit-ai.open-artifacts.app")
          .map((f) => f.folderId),
      ).toEqual(["fld_mit"]);

      store.setFolderPaused("fld_q4", true);
      expect(store.getFolder("fld_q4")?.paused).toBe(true);
      store.setFolderPaused("fld_q4", false);
      expect(store.getFolder("fld_q4")?.paused).toBe(false);
    } finally {
      store.close();
    }
  });

  it("roundtrips file metadata and Yjs state blobs, and unlinks folders non-destructively", () => {
    const dir = makeTempDir();
    const realFile = join(dir, "Summary.md");
    writeFileSync(realFile, "# Keep me safe on disk\n");

    const store = openSyncStateStore(":memory:");
    try {
      store.addFolder({
        folderId: "fld_1",
        instanceOrigin: "https://artifacts.leourbina.com",
        rootPath: dir,
        displayName: "Board",
        createdAt: 1000,
      });

      const yjsBlob = new Uint8Array([1, 2, 3, 4, 255]);
      store.upsertFile({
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

      const loaded = store.getFile("fld_1", "Summary.md");
      expect(loaded).not.toBeNull();
      expect(loaded?.artifactId).toBe("art_123");
      expect(loaded?.baseVersion).toBe(3);
      expect(Array.from(loaded?.yjsState ?? [])).toEqual([1, 2, 3, 4, 255]);

      // Removing folder deletes metadata only and cascades synced_files; disk file stays intact!
      store.removeFolder("fld_1");
      expect(store.getFolder("fld_1")).toBeNull();
      expect(store.listFiles("fld_1")).toEqual([]);
      expect(existsSync(realFile)).toBe(true);
      expect(readFileSync(realFile, "utf8")).toBe("# Keep me safe on disk\n");
    } finally {
      store.close();
    }
  });

  it("sets 0700 parent / 0600 DB, WAL, and SHM permissions and refuses symlink db/wal/shm paths", () => {
    const dir = makeTempDir();
    const stateDir = join(dir, "state");
    const dbPath = join(stateDir, "sync.sqlite");
    const store = openSyncStateStore(dbPath);
    try {
      store.addFolder({
        folderId: "fld_perm",
        instanceOrigin: "https://artifacts.leourbina.com",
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
