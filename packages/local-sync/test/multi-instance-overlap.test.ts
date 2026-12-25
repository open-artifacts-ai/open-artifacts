import {
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  FolderPathOverlapError,
  openSyncStateStore,
  pathsOverlap,
} from "../src/index.ts";

const tempDirs: string[] = [];
function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "oa-multi-sync-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe("multi-instance local folder isolation (#4283)", () => {
  it("checks path overlaps with strict boundary safety", () => {
    expect(pathsOverlap("/tmp/a", "/tmp/a")).toBe(true);
    expect(pathsOverlap("/tmp/a/", "/tmp/a")).toBe(true);
    expect(pathsOverlap("/tmp/a", "/tmp/a/child")).toBe(true);
    expect(pathsOverlap("/tmp/a/child", "/tmp/a")).toBe(true);
    expect(pathsOverlap("c:\\", "c:\\")).toBe(true);
    expect(pathsOverlap("c:\\", "c:\\users")).toBe(true);
    expect(pathsOverlap("/tmp/foo", "/tmp/foo2")).toBe(false);
    expect(pathsOverlap("/tmp/foo", "/tmp/bar")).toBe(false);
  });

  it("detects overlaps for non-existent paths under symlinked ancestors", () => {
    const root = makeTempDir();
    const realParent = join(root, "real-parent");
    const linkParent = join(root, "link-parent");
    mkdirSync(join(realParent, "existing"), { recursive: true });
    symlinkSync(realParent, linkParent);

    const store = openSyncStateStore(":memory:");
    try {
      store.addFolder({
        folderId: "fld_real",
        instanceId: "inst_a",
        instanceOrigin: "https://hq.open-artifacts.app",
        rootPath: join(realParent, "existing"),
        displayName: "Existing",
      });
      // Non-existent nested path under symlinked ancestor must still collide.
      expect(() =>
        store.addFolder({
          folderId: "fld_sym_child",
          instanceId: "inst_b",
          instanceOrigin: "https://personal.example.org",
          rootPath: join(linkParent, "existing", "not-created-yet", "deep"),
          displayName: "SymChild",
        }),
      ).toThrow(FolderPathOverlapError);
    } finally {
      store.close();
    }
  });

  it("rejects duplicate, parent, child, and symlink overlaps across instances", () => {
    const root = makeTempDir();
    const hqDir = join(root, "hq");
    const childDir = join(hqDir, "sub");
    const siblingDir = join(root, "hq-other");
    const linkDir = join(root, "hq-symlink");
    mkdirSync(childDir, { recursive: true });
    mkdirSync(siblingDir, { recursive: true });
    symlinkSync(hqDir, linkDir);

    const store = openSyncStateStore(":memory:");
    try {
      store.addFolder({
        folderId: "fld_hq",
        instanceId: "inst_hq",
        instanceOrigin: "https://hq.open-artifacts.app",
        remoteFolderId: "rf_hq",
        rootPath: hqDir,
        displayName: "HQ",
      });

      // Exact duplicate across instances
      expect(() =>
        store.addFolder({
          folderId: "fld_dup",
          instanceId: "inst_personal",
          instanceOrigin: "https://personal.example.org",
          remoteFolderId: "rf_personal",
          rootPath: hqDir,
          displayName: "Dup",
        }),
      ).toThrow(FolderPathOverlapError);

      // Child of existing across instances
      expect(() =>
        store.addFolder({
          folderId: "fld_child",
          instanceId: "inst_personal",
          instanceOrigin: "https://personal.example.org",
          remoteFolderId: "rf_child",
          rootPath: childDir,
          displayName: "Child",
        }),
      ).toThrow(FolderPathOverlapError);

      // Parent of existing across instances
      expect(() =>
        store.addFolder({
          folderId: "fld_parent",
          instanceId: "inst_personal",
          instanceOrigin: "https://personal.example.org",
          remoteFolderId: "rf_parent",
          rootPath: root,
          displayName: "Parent",
        }),
      ).toThrow(FolderPathOverlapError);

      // Symlink alias to existing across instances
      expect(() =>
        store.addFolder({
          folderId: "fld_link",
          instanceId: "inst_personal",
          instanceOrigin: "https://personal.example.org",
          remoteFolderId: "rf_link",
          rootPath: linkDir,
          displayName: "Link",
        }),
      ).toThrow(FolderPathOverlapError);

      // Path-boundary sibling prefix MUST be allowed
      const sibling = store.addFolder({
        folderId: "fld_sib",
        instanceId: "inst_personal",
        instanceOrigin: "https://personal.example.org",
        remoteFolderId: "rf_sib",
        rootPath: siblingDir,
        displayName: "HQ Other",
      });
      expect(sibling.instanceId).toBe("inst_personal");
      expect(store.listFolders("https://hq.open-artifacts.app")).toHaveLength(
        1,
      );
      expect(store.listFolders("https://personal.example.org")).toHaveLength(1);
      expect(store.listFoldersByInstanceId("inst_personal")).toHaveLength(1);
    } finally {
      store.close();
    }
  });

  it("tracks pending changes and removes only metadata per instance without touching disk", () => {
    const root = makeTempDir();
    const hqDir = join(root, "hq");
    const personalDir = join(root, "personal");
    mkdirSync(hqDir, { recursive: true });
    mkdirSync(personalDir, { recursive: true });
    const hqDocPath = join(hqDir, "notes.md");
    writeFileSync(hqDocPath, "# Keep me");

    const store = openSyncStateStore(":memory:");
    try {
      store.addFolder({
        folderId: "fld_hq",
        instanceOrigin: "https://hq.open-artifacts.app",
        remoteFolderId: "rf_hq",
        rootPath: hqDir,
        displayName: "HQ",
      });
      store.setFolderInstanceId(
        "https://hq.open-artifacts.app",
        "fld_hq",
        "inst_hq",
      );
      expect(
        store.getFolder("https://hq.open-artifacts.app", "fld_hq")?.instanceId,
      ).toBe("inst_hq");

      store.addFolder({
        folderId: "fld_personal",
        instanceId: "inst_personal",
        instanceOrigin: "https://personal.example.org",
        remoteFolderId: "rf_personal",
        rootPath: personalDir,
        displayName: "Personal",
      });

      // Add pending/offline edits strictly to HQ.
      store.upsertFile("https://hq.open-artifacts.app", {
        folderId: "fld_hq",
        relPath: "notes.md",
        artifactId: "art_1",
        format: "doc",
        baseVersion: 1,
        baseHash: "h1",
        localHash: "h2",
        localMtimeMs: 100,
        yjsState: new Uint8Array([1, 2]),
        syncState: "offline",
        lastError: null,
        updatedAt: 100,
      });
      store.stageDocUpdate(
        "https://hq.open-artifacts.app",
        "fld_hq",
        "art_2",
        "hash2",
        new Uint8Array([3, 4]),
      );
      // Duplicate pending_doc_edit for already-counted offline art_1 should NOT double count.
      store.stageDocUpdate(
        "https://hq.open-artifacts.app",
        "fld_hq",
        "art_1",
        "h2",
        new Uint8Array([5, 6]),
      );

      expect(store.countPendingChanges("https://hq.open-artifacts.app")).toBe(
        2,
      );
      expect(store.countPendingChanges("https://personal.example.org")).toBe(0);

      // Removing HQ metadata preserves local files AND leaves Personal untouched.
      const removed = store.removeAllFoldersForInstance(
        "https://hq.open-artifacts.app",
      );
      expect(removed).toBe(1);
      expect(store.listFolders("https://hq.open-artifacts.app")).toHaveLength(
        0,
      );
      expect(store.listFolders("https://personal.example.org")).toHaveLength(1);
      expect(store.countPendingChanges("https://hq.open-artifacts.app")).toBe(
        0,
      );
    } finally {
      store.close();
    }
  });
});
