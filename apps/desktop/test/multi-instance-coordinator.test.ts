import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  OAuthOriginMismatchError,
  originTokenKey,
  PendingChangesError,
  partitionForInstanceOrigin,
} from "@oa/desktop-core";
import { openSyncStateStore } from "@oa/local-sync";
import { afterEach, describe, expect, it } from "vitest";
import {
  clearInstancePartitionData,
  partitionSessionForOrigin,
} from "../src/main/electron-main.ts";
import {
  createFileInstanceRegistryStore,
  createMultiInstanceCoordinator,
} from "../src/main/instance-registry.ts";
import {
  type IpcInvokeEvent,
  registerDesktopIpc,
} from "../src/main/ipc-router.ts";
import { createTabManager } from "../src/main/tab-manager.ts";
import { instanceTabSessionPath } from "../src/main/tab-session.ts";
import { buildTrayMenuModel } from "../src/main/tray-menu.ts";

function makeFakeSafeStorage(available = true) {
  return {
    isEncryptionAvailable: async () => available,
    encryptString: async (plainText: string) =>
      Buffer.from(`ENC:${plainText}`, "utf8"),
    decryptString: async (encrypted: Buffer) => {
      const str = encrypted.toString("utf8");
      if (!str.startsWith("ENC:")) throw new Error("not encrypted");
      return str.slice(4);
    },
  };
}

const tempDirs: string[] = [];
function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "oa-desktop-multi-"));
  tempDirs.push(dir);
  return dir;
}

function makeMemoryTokenStore() {
  const map = new Map<string, Buffer>();
  return {
    map,
    get: (k: string) => map.get(k) ?? null,
    set: (k: string, v: Buffer) => {
      map.set(k, v);
    },
    delete: (k: string) => {
      map.delete(k);
    },
  };
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe("multi-instance coordinator & isolation (#4283)", () => {
  it("migrates legacy single-instance config preserving grants, tokens, and folder bindings", async () => {
    const dir = makeTempDir();
    const legacyConfigPath = join(dir, "instance-origin.json");
    const registryPath = join(dir, "instances.json");
    const folderDir = join(dir, "HQDocs");
    mkdirSync(folderDir, { recursive: true });
    writeFileSync(
      legacyConfigPath,
      JSON.stringify({ instanceOrigin: "https://hq.open-artifacts.app" }),
    );

    const syncStore = openSyncStateStore(":memory:");
    syncStore.addFolder({
      folderId: "fld_legacy",
      instanceOrigin: "https://hq.open-artifacts.app",
      remoteFolderId: "rf_1",
      rootPath: folderDir,
      displayName: "HQDocs",
    });

    const tokenStore = makeMemoryTokenStore();
    tokenStore.set("session_token", Buffer.from("legacy-enc-blob"));

    const registryStore = createFileInstanceRegistryStore({
      registryPath,
      legacyConfigPath,
      readLegacyConnectedConnectors: () => ["claude-code", "vscode"],
    });
    const coordinator = createMultiInstanceCoordinator({
      registryStore,
      tokenStore,
      safeStorage: makeFakeSafeStorage(),
      syncStore,
    });

    try {
      const snap = coordinator.list();
      expect(snap.instances).toHaveLength(1);
      const [hq] = snap.instances;
      if (!hq) throw new Error("Expected migrated instance");
      expect(hq.origin).toBe("https://hq.open-artifacts.app");
      expect(hq.isActive).toBe(true);
      expect([...hq.connectorIds].sort()).toEqual(["claude-code", "vscode"]);
      expect(existsSync(registryPath)).toBe(true);

      // Legacy folder backfilled with migrated instanceId.
      expect(
        syncStore.getFolder("https://hq.open-artifacts.app", "fld_legacy")
          ?.instanceId,
      ).toBe(hq.instanceId);

      // Legacy token migrated to scoped per-instance key AND deleted from legacy key.
      expect(tokenStore.get(originTokenKey(hq.instanceId))?.toString()).toBe(
        "legacy-enc-blob",
      );
      expect(tokenStore.get("session_token")).toBeNull();

      // Newly added instance starts with ZERO AI grants and needs_signin.
      const added = coordinator.addInstance({
        origin: "personal.example.org",
        label: "Personal",
      });
      expect(added.instance.status).toBe("needs_signin");
      expect(
        coordinator.isAiAccessAllowed("vscode", added.instance.instanceId),
      ).toBe(false);
      expect(coordinator.isAiAccessAllowed("vscode", hq.instanceId)).toBe(true);
    } finally {
      syncStore.close();
    }
  });

  it("enforces OAuth origin match, per-instance keychain/partition isolation, pending-changes guard, and secondary windows", async () => {
    const dir = makeTempDir();
    const hqFolder = join(dir, "hq-docs");
    const personalFolder = join(dir, "personal-docs");
    mkdirSync(hqFolder, { recursive: true });
    mkdirSync(personalFolder, { recursive: true });
    const hqFile = join(hqFolder, "spec.md");
    writeFileSync(hqFile, "important local content");

    const syncStore = openSyncStateStore(":memory:");
    const tokenStore = makeMemoryTokenStore();
    const clearedCookies: string[] = [];
    const clearedPartitions: string[] = [];
    const clearedTabs: string[] = [];
    const openedWindows: Array<{ instanceId: string; partition: string }> = [];
    const extraPending = new Map<string, number>();

    const coordinator = createMultiInstanceCoordinator({
      registryStore: createFileInstanceRegistryStore({
        registryPath: join(dir, "instances.json"),
      }),
      tokenStore,
      safeStorage: makeFakeSafeStorage(),
      syncStore,
      getExtraPendingChanges: (id) => extraPending.get(id) ?? 0,
      onClearSessionCookies: async (origin, partition) => {
        clearedCookies.push(`${origin}|${partition}`);
      },
      onClearPartitionData: async (origin, partition) => {
        clearedPartitions.push(`${origin}|${partition}`);
      },
      onClearInstanceTabs: async (id) => {
        clearedTabs.push(id);
      },
      onOpenInstanceWindow: async (inst, partition) => {
        openedWindows.push({ instanceId: inst.instanceId, partition });
      },
    });

    try {
      const hq = coordinator.addInstance({
        origin: "https://hq.open-artifacts.app",
        label: "HQ",
      }).instance;
      const personal = coordinator.addInstance({
        origin: "https://personal.example.org",
        label: "Personal",
      }).instance;

      // Reject mismatched OAuth callback origin.
      await expect(
        coordinator.completeInstanceSignIn({
          instanceId: hq.instanceId,
          callbackOrigin: "https://personal.example.org",
          sessionToken: "tok_wrong",
        }),
      ).rejects.toThrow(OAuthOriginMismatchError);

      await coordinator.completeInstanceSignIn({
        instanceId: hq.instanceId,
        callbackOrigin: "https://hq.open-artifacts.app",
        sessionToken: "tok_hq",
        tokenId: "123456789ABCDEFG",
      });
      await coordinator.completeInstanceSignIn({
        instanceId: personal.instanceId,
        callbackOrigin: "https://personal.example.org",
        sessionToken: "tok_personal",
      });

      // Bind distinct folders; reject overlap across instances.
      expect(
        coordinator.addFolderForInstance(hq.instanceId, hqFolder, "rf_hq").ok,
      ).toBe(true);
      const overlap = coordinator.addFolderForInstance(
        personal.instanceId,
        hqFolder,
        "rf_bad",
      );
      expect(overlap.ok).toBe(false);
      if (!overlap.ok) {
        expect(overlap.code).toBe("FOLDER_PATH_OVERLAP");
        expect(overlap.existingOrigin).toBe("https://hq.open-artifacts.app");
      }
      expect(
        coordinator.addFolderForInstance(
          personal.instanceId,
          personalFolder,
          "rf_personal",
        ).ok,
      ).toBe(true);

      // Opening second window pinned to Personal does NOT disrupt HQ active instance.
      const win = await coordinator.openInstanceWindow(personal.instanceId);
      expect(win.ok).toBe(true);
      expect(coordinator.list().activeInstanceId).toBe(hq.instanceId);
      expect(openedWindows).toEqual([
        {
          instanceId: personal.instanceId,
          partition: partitionForInstanceOrigin("https://personal.example.org"),
        },
      ]);

      // Pending changes block BOTH sign-out and removal.
      extraPending.set(hq.instanceId, 2);
      await expect(coordinator.signOutInstance(hq.instanceId)).rejects.toThrow(
        PendingChangesError,
      );
      await expect(coordinator.removeInstance(hq.instanceId)).rejects.toThrow(
        PendingChangesError,
      );
      extraPending.delete(hq.instanceId);

      // Sign-out pauses ONLY HQ and deletes ONLY HQ's credential.
      await coordinator.signOutInstance(hq.instanceId);
      expect(tokenStore.get(originTokenKey(hq.instanceId))).toBeNull();
      expect(
        tokenStore.get(originTokenKey(personal.instanceId)),
      ).not.toBeNull();
      expect(coordinator.getInstance(hq.instanceId)?.status).toBe("paused");
      expect(coordinator.getInstance(personal.instanceId)?.status).toBe(
        "connected",
      );
      expect(
        syncStore.listFolders("https://hq.open-artifacts.app")[0]?.paused,
      ).toBe(true);
      expect(
        syncStore.listFolders("https://personal.example.org")[0]?.paused,
      ).toBe(false);

      // Removal clears ONLY HQ's partition, tabs, and folder metadata — local file preserved!
      const rem = await coordinator.removeInstance(hq.instanceId);
      expect(rem.remainingCount).toBe(1);
      expect(rem.requiresSignIn).toBe(false);
      expect(rem.snapshot.activeInstanceId).toBe(personal.instanceId);
      expect(clearedTabs).toEqual([hq.instanceId]);
      expect(clearedPartitions).toHaveLength(1);
      expect(clearedPartitions[0]).toContain("https://hq.open-artifacts.app");
      expect(readFileSync(hqFile, "utf8")).toBe("important local content");
      expect(clearedCookies.length).toBeGreaterThanOrEqual(2);

      // Removing last instance leaves activeInstanceId null (returns to sign-in).
      const remLast = await coordinator.removeInstance(personal.instanceId);
      expect(remLast.remainingCount).toBe(0);
      expect(remLast.requiresSignIn).toBe(true);
      expect(remLast.snapshot.activeInstanceId).toBeNull();
    } finally {
      syncStore.close();
    }
  });

  it("retains previous connector grants when apply fails and reports per-host status in tray", async () => {
    const dir = makeTempDir();
    const syncStore = openSyncStateStore(":memory:");
    const tokenStore = makeMemoryTokenStore();
    let shouldFail = false;

    const coordinator = createMultiInstanceCoordinator({
      registryStore: createFileInstanceRegistryStore({
        registryPath: join(dir, "instances.json"),
      }),
      tokenStore,
      safeStorage: makeFakeSafeStorage(),
      syncStore,
      onApplyConnectorGrants: async () =>
        shouldFail ? { ok: false, error: "connector busy" } : { ok: true },
    });

    try {
      const hq = coordinator.addInstance({
        origin: "https://hq.open-artifacts.app",
        status: "connected",
      }).instance;
      const studio = coordinator.addInstance({
        origin: "https://studio.example.org",
        status: "paused",
      }).instance;

      const okRes = await coordinator.setConnectorGrants("vscode", [
        hq.instanceId,
      ]);
      expect(okRes.ok).toBe(true);

      // Failure retains previous grants unchanged.
      shouldFail = true;
      const failRes = await coordinator.setConnectorGrants("vscode", [
        hq.instanceId,
        studio.instanceId,
      ]);
      expect(failRes.ok).toBe(false);
      expect(failRes.grants).toEqual([hq.instanceId]);
      expect(coordinator.getConnectorGrants("vscode")).toEqual([hq.instanceId]);

      // Tray model includes per-host helper & folder status rows.
      const menu = buildTrayMenuModel({
        platform: "darwin",
        syncStatus: "synced",
        pendingDecisions: 0,
        paused: false,
        folders: [],
        instances: coordinator.getTrayInstancesStatus(),
      });
      const hqRow = menu.find((i) => i.id === `instance:${hq.instanceId}`);
      const studioRow = menu.find(
        (i) => i.id === `instance:${studio.instanceId}`,
      );
      expect(hqRow?.label).toBe("hq.open-artifacts.app");
      expect(hqRow?.sublabel).toBe("Helper connected · 0 synced folders");
      expect(studioRow?.label).toBe("studio.example.org");
      expect(studioRow?.sublabel).toBe("Helper paused · Sync paused");

      // Isolated tab session paths validate instanceId.
      expect(instanceTabSessionPath(dir, hq.instanceId)).toContain(
        join("instances", hq.instanceId, "tabs.json"),
      );
      expect(() => instanceTabSessionPath(dir, "../escape")).toThrow();
    } finally {
      syncStore.close();
    }
  });

  it("clears only the targeted Electron session partition and wires multi-instance IPC end-to-end", async () => {
    const cleared: string[] = [];
    const fakeElectron = {
      session: {
        fromPartition: (partition: string) => ({
          clearStorageData: async () => {
            cleared.push(`storage:${partition}`);
          },
          clearCache: async () => {
            cleared.push(`cache:${partition}`);
          },
        }),
      },
    };
    const hqPart = partitionSessionForOrigin(
      fakeElectron,
      "https://hq.open-artifacts.app",
    ).partition;
    await clearInstancePartitionData(
      fakeElectron,
      "https://hq.open-artifacts.app",
    );
    expect(cleared).toEqual([`storage:${hqPart}`, `cache:${hqPart}`]);

    const dir = makeTempDir();
    const syncStore = openSyncStateStore(":memory:");
    const tokenStore = makeMemoryTokenStore();
    const coordinator = createMultiInstanceCoordinator({
      registryStore: createFileInstanceRegistryStore({
        registryPath: join(dir, "instances.json"),
      }),
      tokenStore,
      safeStorage: makeFakeSafeStorage(),
      syncStore,
    });

    const handlers = new Map<
      string,
      (event: IpcInvokeEvent, payload: unknown) => Promise<unknown>
    >();
    registerDesktopIpc({
      ipcMain: {
        handle(ch, fn) {
          handlers.set(ch, fn);
        },
      },
      allowedInstanceOrigins: [],
      dialog: {
        showOpenDialog: async () => ({ canceled: true, filePaths: [] }),
      },
      tokenStore,
      tabs: {
        list: () => [],
        open: () => null,
        close: () => true,
        navigateHistory: () => false,
        activate: () => true,
        openExternally: () => false,
        retry: async () => false,
      },
      auth: {
        startSignIn: async () => ({}),
        retry: async () => false,
        isSignedIn: () => false,
        getInstanceOrigin: () => null,
      },
      connectors: {
        detect: async () => [],
        connect: async () => ({ ok: true }),
        updateAll: async () => ({}),
        openDocs: async () => ({}),
        restartApp: async () => ({}),
      },
      folders: {
        addPickedFolder: async () => null,
        list: () => [],
        remove: () => true,
        reveal: () => true,
        pause: () => true,
        resume: () => true,
        newDoc: async () => ({}),
        locate: async () => ({}),
        retry: () => true,
      },
      app: {
        quit: async () => ({}),
        status: () => ({}),
        checkUpdates: async () => ({}),
        restartToUpdate: async () => ({}),
        submitQuitDecision: () => ({}),
        setViewVisible: () => ({}),
      },
      window: {
        minimize: () => ({}),
        maximize: () => ({}),
        close: () => ({}),
      },
      instances: {
        list: () => coordinator.list(),
        add: (input) => coordinator.addInstance(input),
        switch: (id) => coordinator.switchInstance(id),
        openWindow: (id) => coordinator.openInstanceWindow(id),
        signOut: (id) => coordinator.signOutInstance(id),
        remove: (id) => coordinator.removeInstance(id),
        getConnectorGrants: (id) =>
          coordinator.getConnectorGrants(id as "vscode"),
        setConnectorGrants: (id, ids) =>
          coordinator.setConnectorGrants(id as "vscode", ids),
        listFolders: (id) => coordinator.listFolders(id),
        addPickedFolder: (id, path) =>
          coordinator.addFolderForInstance(id, path),
        removeFolder: (id, fid) => coordinator.removeFolderForInstance(id, fid),
        pauseFolder: (id, fid) => coordinator.pauseFolderForInstance(id, fid),
        resumeFolder: (id, fid) => coordinator.resumeFolderForInstance(id, fid),
        retryFolder: (id, fid) => coordinator.retryFolderForInstance(id, fid),
      },
    });

    const senderEvent: IpcInvokeEvent = {
      senderFrame: { url: "app://desktop/index.html", isMainFrame: true },
    };
    try {
      const added = (await handlers.get("instances:add")?.(senderEvent, {
        origin: "hq.open-artifacts.app",
      })) as { instance: { instanceId: string } };
      expect(added.instance.instanceId).toMatch(/^inst_/);

      // Duplicate returns typed IPC error envelope cleanly.
      const dup = (await handlers.get("instances:add")?.(senderEvent, {
        origin: "https://hq.open-artifacts.app/",
      })) as { ok: boolean; code: string };
      expect(dup.ok).toBe(false);
      expect(dup.code).toBe("DUPLICATE_ORIGIN");

      const list = (await handlers.get("instances:list")?.(
        senderEvent,
        {},
      )) as { instances: unknown[] };
      expect(list.instances).toHaveLength(1);
    } finally {
      syncStore.close();
    }
  });

  it("blocks legacy token resurrection after sign-out or removal across restarts (R1 #1)", async () => {
    const dir = makeTempDir();
    const legacyConfigPath = join(dir, "instance-origin.json");
    const registryPath = join(dir, "instances.json");
    writeFileSync(
      legacyConfigPath,
      JSON.stringify({ instanceOrigin: "https://hq.open-artifacts.app" }),
    );
    const tokenStore = makeMemoryTokenStore();
    tokenStore.set("session_token", Buffer.from("ENC:secret-legacy"));
    const syncStore = openSyncStateStore(":memory:");
    try {
      const c1 = createMultiInstanceCoordinator({
        registryStore: createFileInstanceRegistryStore({
          registryPath,
          legacyConfigPath,
        }),
        tokenStore,
        safeStorage: makeFakeSafeStorage(),
        syncStore,
      });
      const hqId = c1.list().instances[0]?.instanceId ?? "";
      expect(tokenStore.get("session_token")).toBeNull();

      // Sign out -> simulate attacker/leftover legacy token -> restart must NOT resurrect it.
      await c1.signOutInstance(hqId);
      tokenStore.set("session_token", Buffer.from("ENC:stale-legacy"));
      const c2 = createMultiInstanceCoordinator({
        registryStore: createFileInstanceRegistryStore({
          registryPath,
          legacyConfigPath,
        }),
        tokenStore,
        safeStorage: makeFakeSafeStorage(),
        syncStore,
      });
      expect(c2.getTokenBlob(hqId)).toBeNull();

      // Remove legacy -> add new instance -> restart must NOT leak legacy token onto new instance.
      await c2.removeInstance(hqId);
      const added = c2.addInstance({
        origin: "https://other.example.org",
        status: "connected",
      }).instance;
      const c3 = createMultiInstanceCoordinator({
        registryStore: createFileInstanceRegistryStore({
          registryPath,
          legacyConfigPath,
        }),
        tokenStore,
        safeStorage: makeFakeSafeStorage(),
        syncStore,
      });
      expect(c3.getTokenBlob(added.instanceId)).toBeNull();
    } finally {
      syncStore.close();
    }
  });

  it("fails closed without safeStorage and clears cookies if persistence fails (R1 #2)", async () => {
    const dir = makeTempDir();
    const syncStore = openSyncStateStore(":memory:");
    const tokenStore = makeMemoryTokenStore();
    const installedCookies: string[] = [];
    const clearedCookies: string[] = [];
    try {
      const noStorage = createMultiInstanceCoordinator({
        registryStore: createFileInstanceRegistryStore({
          registryPath: join(dir, "no-storage.json"),
        }),
        tokenStore,
        syncStore,
        onInstallSessionCookie: async (origin) => {
          installedCookies.push(origin);
        },
      });
      const inst = noStorage.addInstance({
        origin: "https://hq.open-artifacts.app",
      }).instance;
      await expect(
        noStorage.completeInstanceSignIn({
          instanceId: inst.instanceId,
          callbackOrigin: "https://hq.open-artifacts.app",
          sessionToken: "tok",
          webSessionCookie: {
            name: "__Host-oa_session",
            value: "v",
            path: "/",
            httpOnly: true,
            secure: true,
            sameSite: "lax",
          },
        }),
      ).rejects.toThrow(/keychain/i);
      expect(installedCookies).toHaveLength(0);
      expect(tokenStore.get(originTokenKey(inst.instanceId))).toBeNull();

      const failingPersistStore = createFileInstanceRegistryStore({
        registryPath: join(dir, "fail-persist.json"),
      });
      const cFail = createMultiInstanceCoordinator({
        registryStore: {
          ...failingPersistStore,
          save: (state) => {
            if (state.instances.some((i) => i.status === "connected")) {
              throw new Error("disk full");
            }
            failingPersistStore.save(state);
          },
        },
        tokenStore,
        safeStorage: makeFakeSafeStorage(),
        syncStore,
        onInstallSessionCookie: async (origin) => {
          installedCookies.push(origin);
        },
        onClearSessionCookies: async (origin) => {
          clearedCookies.push(origin);
        },
      });
      const inst2 = cFail.addInstance({
        origin: "https://hq.open-artifacts.app",
      }).instance;
      await expect(
        cFail.completeInstanceSignIn({
          instanceId: inst2.instanceId,
          callbackOrigin: "https://hq.open-artifacts.app",
          sessionToken: "tok",
          webSessionCookie: {
            name: "__Host-oa_session",
            value: "v",
            path: "/",
            httpOnly: true,
            secure: true,
            sameSite: "lax",
          },
        }),
      ).rejects.toThrow(/disk full/i);
      expect(clearedCookies).toEqual(["https://hq.open-artifacts.app"]);
      expect(tokenStore.get(originTokenKey(inst2.instanceId))).toBeNull();
    } finally {
      syncStore.close();
    }
  });

  it("pins TabManager strictly to instanceOrigin and blocks cross-instance navigation (R1 #3)", () => {
    const external: string[] = [];
    let navHandler:
      | ((e: { preventDefault: () => void }, url: string) => void)
      | undefined;
    let usedPartition: string | undefined;
    const manager = createTabManager({
      homeUrl: "https://a.example.org/",
      instanceOrigin: "https://a.example.org",
      allowedInstanceOrigins: [
        "https://a.example.org",
        "https://b.example.org",
      ],
      openExternal: (url) => external.push(url),
      createView: (prefs) => {
        usedPartition = prefs.partition;
        return {
          loadURL: async () => {},
          onWillNavigate: (h) => {
            navHandler = h;
          },
          onWillRedirect: () => {},
          onWillFrameNavigate: () => {},
          setWindowOpenHandler: () => {},
          destroy: () => {},
        };
      },
    });
    expect(usedPartition).toBe(
      partitionForInstanceOrigin("https://a.example.org"),
    );
    expect(() => manager.openTab("https://b.example.org/a/1")).toThrow();

    let prevented = false;
    navHandler?.(
      {
        preventDefault: () => {
          prevented = true;
        },
      },
      "https://b.example.org/secret",
    );
    expect(prevented).toBe(true);
    expect(external).toEqual(["https://b.example.org/secret"]);
  });

  it("enforces folder ownership, blocks resume when disconnected, serializes concurrent mutations, revokes on remove, and avoids duplicate tray separators (R1 #4 #5 #11 #12)", async () => {
    const dir = makeTempDir();
    const hqDir = join(dir, "hq");
    mkdirSync(hqDir, { recursive: true });
    const syncStore = openSyncStateStore(":memory:");
    const tokenStore = makeMemoryTokenStore();
    const folderActions: string[] = [];
    const revoked: string[] = [];
    const appliedGrants: Array<{ id: string; ids: string[] }> = [];
    let openShouldFail = true;

    const coordinator = createMultiInstanceCoordinator({
      registryStore: createFileInstanceRegistryStore({
        registryPath: join(dir, "instances.json"),
      }),
      tokenStore,
      safeStorage: makeFakeSafeStorage(),
      syncStore,
      onOpenInstanceWindow: async () => {
        if (openShouldFail) throw new Error("spawn failed");
      },
      onClearSessionCookies: async () => {
        throw new Error("cookie clear boom");
      },
      onRevokeRemoteSession: async (origin, tokenId) => {
        revoked.push(`${origin}:${tokenId}`);
      },
      onApplyConnectorGrants: async (id, instances) => {
        appliedGrants.push({ id, ids: instances.map((i) => i.instanceId) });
        return { ok: true };
      },
      onInstanceFolderAction: async (action, inst, folderId) => {
        folderActions.push(`${action}:${inst.origin}:${folderId}`);
      },
    });

    try {
      const hq = coordinator.addInstance({
        origin: "https://hq.open-artifacts.app",
      }).instance;
      const other = coordinator.addInstance({
        origin: "https://other.example.org",
      }).instance;
      await coordinator.completeInstanceSignIn({
        instanceId: hq.instanceId,
        callbackOrigin: "https://hq.open-artifacts.app",
        sessionToken: "tok_hq",
        tokenId: "123456789ABCDEFG",
      });

      const addFolder = coordinator.addFolderForInstance(
        hq.instanceId,
        hqDir,
        "rf_hq",
      );
      expect(addFolder.ok).toBe(true);
      if (!addFolder.ok) throw new Error("expected folder");
      const folderId = addFolder.folder.folderId;

      // Cross-instance folder actions must fail with FOLDER_NOT_FOUND without calling callback.
      for (const res of [
        await coordinator.removeFolderForInstance(other.instanceId, folderId),
        await coordinator.pauseFolderForInstance(other.instanceId, folderId),
        await coordinator.resumeFolderForInstance(other.instanceId, folderId),
        await coordinator.retryFolderForInstance(other.instanceId, folderId),
      ]) {
        expect(res.ok).toBe(false);
        if (!res.ok) expect(res.code).toBe("FOLDER_NOT_FOUND");
      }
      expect(folderActions).toHaveLength(0);

      // Failed openInstanceWindow must not leak pinned window entry.
      await expect(
        coordinator.openInstanceWindow(hq.instanceId),
      ).rejects.toThrow(/spawn failed/i);
      openShouldFail = false;
      const win = await coordinator.openInstanceWindow(hq.instanceId);
      expect(coordinator.getPinnedWindowInstance(win.windowKey)).toBe(
        hq.instanceId,
      );
      expect(coordinator.unregisterInstanceWindow(win.windowKey)).toBe(true);
      expect(
        coordinator.getPinnedWindowInstance(win.windowKey),
      ).toBeUndefined();

      // Grant connector access to HQ, then remove HQ while connected -> revokes token AND re-applies grants!
      await coordinator.setConnectorGrants("vscode", [hq.instanceId]);
      const rem = await coordinator.removeInstance(hq.instanceId);
      expect(rem.ok).toBe(true);
      expect(revoked).toEqual([
        "https://hq.open-artifacts.app:123456789ABCDEFG",
      ]);
      expect(appliedGrants.at(-1)).toEqual({ id: "vscode", ids: [] });
      expect(coordinator.getConnectorGrants("vscode")).toEqual([]);

      // Sign-out with failing cookie cleanup still persists "paused".
      await coordinator.completeInstanceSignIn({
        instanceId: other.instanceId,
        callbackOrigin: "https://other.example.org",
        sessionToken: "tok_other",
      });
      await coordinator.signOutInstance(other.instanceId);
      expect(coordinator.getInstance(other.instanceId)?.status).toBe("paused");

      // Resuming folder on paused instance is blocked.
      const otherFolder = coordinator.addFolderForInstance(
        other.instanceId,
        hqDir,
        "rf_other",
      );
      expect(otherFolder.ok).toBe(true);
      if (otherFolder.ok) {
        const res = await coordinator.resumeFolderForInstance(
          other.instanceId,
          otherFolder.folder.folderId,
        );
        expect(res.ok).toBe(false);
        if (!res.ok) expect(res.code).toBe("INSTANCE_NOT_CONNECTED");
      }

      // Tray menu with instances and zero folders has NO consecutive separators.
      const menu = buildTrayMenuModel({
        platform: "darwin",
        syncStatus: "synced",
        pendingDecisions: 0,
        paused: false,
        folders: [],
        instances: coordinator.getTrayInstancesStatus(),
      });
      for (let i = 1; i < menu.length; i++) {
        expect(
          menu[i]?.type === "separator" && menu[i - 1]?.type === "separator",
        ).toBe(false);
      }

      // Concurrent removeInstance + setConnectorGrants serialized cleanly (never resurrects removed instance).
      const concTarget = coordinator.addInstance({
        origin: "https://conc.example.org",
      }).instance;
      const [concRem, concGrant] = await Promise.allSettled([
        coordinator.removeInstance(concTarget.instanceId),
        coordinator.setConnectorGrants("cursor", [concTarget.instanceId]),
      ]);
      expect(concRem.status).toBe("fulfilled");
      expect(concGrant.status).toBe("rejected");
      expect(coordinator.getConnectorGrants("cursor")).toEqual([]);
      expect(coordinator.getInstance(concTarget.instanceId)).toBeUndefined();

      // clearInstancePartitionData omits storages filter so OPFS/filesystem are wiped.
      const storageArgs: unknown[] = [];
      await clearInstancePartitionData(
        {
          session: {
            fromPartition: () => ({
              clearStorageData: async (opts) => {
                storageArgs.push(opts);
              },
            }),
          },
        },
        "https://other.example.org",
      );
      expect(storageArgs).toEqual([undefined]);
    } finally {
      syncStore.close();
    }
  });
});
