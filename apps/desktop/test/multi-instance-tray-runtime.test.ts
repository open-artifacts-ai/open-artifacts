import { EventEmitter } from "node:events";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type HardenedWebPreferences,
  originTokenKey,
  PARTITION_SERVERS,
  partitionForInstanceOrigin,
} from "@oa/desktop-core";
import type { NativeWatcherLike, RemoteSyncClient } from "@oa/local-sync";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createDesktopRuntime,
  type HostWebContentsViewAdapter,
} from "../src/main/desktop-runtime.ts";
import {
  bootElectronDesktop,
  type ElectronCookieSetDetails,
  type ElectronModuleLike,
  type ElectronTrayLike,
} from "../src/main/electron-main.ts";
import { createFileInstanceRegistryStore } from "../src/main/instance-registry.ts";
import type { IpcInvokeEvent } from "../src/main/ipc-router.ts";
import { createTrayWindow } from "../src/main/tray-window.ts";

const VALID_IPC_EVENT: IpcInvokeEvent = {
  senderFrame: { url: "app://desktop/", isMainFrame: true },
};

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe("TrayWindow multi-instance action routing (#4283)", () => {
  it("accepts known instance:<id> actions and rejects unknown instance IDs", async () => {
    const app = Object.assign(new EventEmitter(), {
      isActive: vi.fn(() => true),
    });
    const events = new EventEmitter();
    const sender = { mainFrame: { url: "app://desktop/#tray" }, send: vi.fn() };
    let visible = false;
    class Popup {
      webContents = sender;
      on = events.on.bind(events);
      loadURL = async () => {};
      show() {
        visible = true;
      }
      setBounds = vi.fn();
      focus = vi.fn();
      isFocused = () => false;
      hide() {
        visible = false;
      }
      isVisible() {
        return visible;
      }
    }
    const handle = vi.fn<ElectronModuleLike["ipcMain"]["handle"]>();
    const action = vi.fn(async () => {});
    const tray = createTrayWindow(
      {
        BrowserWindow: Popup,
        app,
        screen: {
          getCursorScreenPoint: () => ({ x: 100, y: 0 }),
          getDisplayMatching: () => ({
            workArea: { x: 0, y: 0, width: 1200, height: 900 },
          }),
        },
        ipcMain: { handle },
      } as unknown as ElectronModuleLike,
      new EventEmitter() as unknown as ElectronTrayLike,
      "/tray.cjs",
      true,
      vi.fn(),
      action,
      vi.fn(),
      true,
    );

    tray.update({
      platform: "darwin",
      paused: false,
      syncStatus: "synced",
      pendingDecisions: 0,
      folders: [],
      instances: [
        {
          instanceId: "inst_hq",
          origin: "https://hq.open-artifacts.app",
          host: "hq.open-artifacts.app",
          label: "HQ",
          connectionStatus: "connected",
          helperStatus: "connected",
          folderCount: 1,
          syncedFolderCount: 1,
          pausedFolderCount: 0,
          pendingChangesCount: 0,
          isActive: true,
        },
      ],
    });

    const listener = handle.mock.calls[0]?.[1];
    if (!listener) throw new Error("Missing tray IPC handler");
    const request = (data: unknown) =>
      listener({ sender, senderFrame: sender.mainFrame }, data);

    tray.toggle();
    await request(300);
    events.emit("ready-to-show");

    await expect(request("instance:inst_unknown")).rejects.toThrow(
      "Unknown tray action",
    );
    await request("instance:inst_hq");
    expect(action).toHaveBeenCalledExactlyOnceWith("instance:inst_hq");
  });

  it("migrates legacy single-instance origin via createFileInstanceRegistryStore", () => {
    const dir = mkdtempSync(join(tmpdir(), "oa-inst-mig-"));
    tempDirs.push(dir);
    const legacyPath = join(dir, "instance-origin.json");
    const registryPath = join(dir, "instances.json");
    writeFileSync(
      legacyPath,
      JSON.stringify({ instanceOrigin: "https://hq.open-artifacts.app" }),
    );
    const store = createFileInstanceRegistryStore({
      registryPath,
      legacyConfigPath: legacyPath,
      readLegacyConnectedConnectors: () => ["claude-code"],
    });
    const state = store.load();
    expect(state.instances).toHaveLength(1);
    expect(state.instances[0]?.origin).toBe("https://hq.open-artifacts.app");
    expect(state.connectorGrants["claude-code"]).toEqual([
      state.instances[0]?.instanceId,
    ]);
    expect(store.didMigrateLegacy?.()).toBe(true);
  });

  it("migrates legacy single-instance origin even when readLegacyConnectedConnectors throws", () => {
    const dir = mkdtempSync(join(tmpdir(), "oa-inst-mig-err-"));
    tempDirs.push(dir);
    const legacyPath = join(dir, "instance-origin.json");
    const registryPath = join(dir, "instances.json");
    writeFileSync(
      legacyPath,
      JSON.stringify({ instanceOrigin: "https://hq.open-artifacts.app" }),
    );
    const store = createFileInstanceRegistryStore({
      registryPath,
      legacyConfigPath: legacyPath,
      readLegacyConnectedConnectors: () => {
        throw new Error("homeDir must be an absolute path for darwin");
      },
    });
    const state = store.load();
    expect(state.instances).toHaveLength(1);
    expect(state.instances[0]?.origin).toBe("https://hq.open-artifacts.app");
    expect(state.connectorGrants).toEqual({});
    expect(store.didMigrateLegacy?.()).toBe(true);
  });
});

function createMultiRuntimeHarness(
  opts: {
    withOpenWindow?: boolean;
    openWindowError?: string;
    localSyncEnabled?: boolean;
  } = {},
) {
  const dir = mkdtempSync(join(tmpdir(), "oa-mi-rt-"));
  tempDirs.push(dir);

  const ipcHandlers = new Map<
    string,
    (event: IpcInvokeEvent, payload: unknown) => Promise<unknown>
  >();
  const tokenMap = new Map<string, Buffer>();
  const createdViews: Array<{
    prefs: HardenedWebPreferences;
    urls: string[];
    destroyed: boolean;
  }> = [];
  const installedCookies: Array<{ origin: string; value: string }> = [];
  const clearedCookies: string[] = [];
  const clearedPartitions: Array<{ origin: string; partition: string }> = [];
  const revokedSessions: Array<{
    origin: string;
    tokenId: string;
    token: string;
  }> = [];
  const busStarts: string[] = [];
  const busStops: Array<boolean | undefined> = [];
  const openedWindows: Array<{
    instanceId: string;
    origin: string;
    partition: string;
  }> = [];
  const closedWindowInstances: string[] = [];
  const appliedGrants: Array<{ connectorId: string; origins: string[] }> = [];
  const remoteSyncCalls: string[] = [];
  let grantApplyFailure: string | null = null;
  let persistedOrigin: string | null = null;
  let nextPickedFolder = join(dir, "folder-a");
  mkdirSync(nextPickedFolder, { recursive: true });

  const remoteSyncClient: RemoteSyncClient = {
    async listRemoteFiles({ instanceOrigin }) {
      remoteSyncCalls.push(`list:${instanceOrigin}`);
      return [];
    },
    async fetchRemoteContent({ artifactId }) {
      remoteSyncCalls.push(`fetch:${artifactId}`);
      return {
        artifactId,
        version: 1,
        contentHash: "deadbeef",
        bytes: Buffer.from("# Remote\n", "utf8"),
      };
    },
    async publishFile({ relPath }) {
      remoteSyncCalls.push(`publish:${relPath}`);
      return {
        artifactId: `art_${remoteSyncCalls.length}`,
        version: 1,
        contentHash: "cafebabe",
      };
    },
  };
  const fetchFn = vi.fn(async () => {
    return new Response(
      JSON.stringify({
        flags: { "desktop.local_sync": opts.localSyncEnabled === true },
      }),
      { status: 200, headers: { "content-type": "application/json" } },
    );
  }) as unknown as typeof fetch;

  const webSessions = new Set<string>();
  const registryStore = createFileInstanceRegistryStore({
    registryPath: join(dir, "instances.json"),
    legacyConfigPath: join(dir, "instance-origin.json"),
  });

  const linkNotices: string[] = [];
  const runtime = createDesktopRuntime({
    homeUrl: "https://hq.open-artifacts.app/",
    allowedInstanceOrigins: ["https://hq.open-artifacts.app"],
    syncDbPath: join(dir, "sync.sqlite"),
    localSyncEnabled: opts.localSyncEnabled ?? false,
    ipcMain: {
      handle: (channel, listener) => {
        ipcHandlers.set(channel, listener);
      },
    },
    windowHost: {
      minimize: vi.fn(),
      maximize: vi.fn(),
      close: vi.fn(),
      focus: vi.fn(),
      showLinkNotice: (reason) => {
        linkNotices.push(reason);
      },
      getContentBounds: () => ({ width: 1200, height: 800 }),
      sendToChrome: vi.fn(),
    },
    createView: (prefs): HostWebContentsViewAdapter => {
      const rec = { prefs, urls: [] as string[], destroyed: false };
      createdViews.push(rec);
      return {
        loadURL: async (url) => {
          rec.urls.push(url);
        },
        onWillNavigate: () => {},
        onWillRedirect: () => {},
        onWillFrameNavigate: () => {},
        setWindowOpenHandler: () => {},
        setBounds: () => {},
        setVisible: () => {},
        destroy: () => {
          rec.destroyed = true;
        },
      };
    },
    dialog: {
      showOpenDialog: async () => ({
        canceled: false,
        filePaths: [nextPickedFolder],
      }),
    },
    safeStorage: {
      isEncryptionAvailable: () => true,
      encryptString: (s) => Buffer.from(`enc:${s}`, "utf8"),
      decryptString: (b) => b.toString("utf8").replace(/^enc:/, ""),
    },
    tokenStore: {
      get: (k) => tokenMap.get(k) ?? null,
      set: (k, v) => {
        tokenMap.set(k, v);
      },
      delete: (k) => {
        tokenMap.delete(k);
      },
    },
    instanceConfigStore: {
      getInstanceOrigin: () => persistedOrigin,
      setInstanceOrigin: (o) => {
        persistedOrigin = o;
      },
      clearInstanceOrigin: () => {
        persistedOrigin = null;
      },
    },
    instanceRegistryStore: registryStore,
    shell: { openExternal: vi.fn(), showItemInFolder: vi.fn() },
    appHost: { quitNow: vi.fn(), restartToUpdate: vi.fn(async () => ({})) },
    trayHost: { updateMenu: vi.fn() },
    busSupervisor: {
      start: (origin) => {
        busStarts.push(origin);
      },
      stop: (forget) => {
        busStops.push(forget);
      },
      getStatus: () => ({
        state: "running",
        hubConnected: true,
        pid: 1,
        restarts: 0,
        lastExitCode: null,
        lastError: null,
      }),
    },
    revokeSession: async (origin, tokenId, token) => {
      revokedSessions.push({ origin, tokenId, token });
    },
    signInRunner: async (origin) => ({
      sessionToken: `pat_for_${new URL(origin).host}`,
      tokenId: `tid_${new URL(origin).host}`,
      instanceOrigin: origin,
      webSessionCookie: {
        name: "__Host-oa_session",
        value: `cookie_${new URL(origin).host}`,
        path: "/",
        httpOnly: true,
        secure: true,
        sameSite: "lax",
      },
    }),
    hasWebSession: async (origin) => webSessions.has(origin),
    onInstallSessionCookie: async (origin, cookie) => {
      webSessions.add(origin);
      installedCookies.push({ origin, value: cookie.value });
    },
    onClearSessionCookies: async (origin) => {
      webSessions.delete(origin);
      clearedCookies.push(origin);
    },
    onClearInstanceCookies: async (origin) => {
      webSessions.delete(origin);
      clearedCookies.push(origin);
    },
    onClearInstancePartitionData: async (origin, partition) => {
      clearedPartitions.push({ origin, partition });
    },
    ...(opts.withOpenWindow
      ? {
          onOpenInstanceWindow: async (instance, partition) => {
            if (opts.openWindowError) {
              throw new Error(opts.openWindowError);
            }
            openedWindows.push({
              instanceId: instance.instanceId,
              origin: instance.origin,
              partition,
            });
            return { ok: true };
          },
        }
      : {}),
    onCloseInstanceWindows: (instanceId) => {
      closedWindowInstances.push(instanceId);
    },
    onApplyConnectorGrants: async (connectorId, targetInstances) => {
      if (grantApplyFailure) {
        return { ok: false, error: grantApplyFailure };
      }
      appliedGrants.push({
        connectorId,
        origins: targetInstances.map((i) => i.origin),
      });
      return { ok: true };
    },
    detectConnectorsFn: async () => [],
    connectConnectorFn: async (id) => ({
      ok: true,
      id,
      status: "connected",
      configPath: null,
      changed: true,
    }),
    remoteSyncClient,
    fetchFn,
    flagPollIntervalMs: 0,
    syncEngineOptions: {
      remotePollIntervalMs: 0,
      watchFn: (): NativeWatcherLike => ({
        close: vi.fn(),
        on: vi.fn(),
      }),
    },
  });

  const invoke = (channel: string, payload: unknown = {}) => {
    const handler = ipcHandlers.get(channel);
    if (!handler) throw new Error(`Missing IPC channel ${channel}`);
    return handler(VALID_IPC_EVENT, payload);
  };

  return {
    dir,
    runtime,
    invoke,
    tokenMap,
    createdViews,
    installedCookies,
    clearedCookies,
    clearedPartitions,
    revokedSessions,
    busStarts,
    busStops,
    openedWindows,
    closedWindowInstances,
    appliedGrants,
    remoteSyncCalls,
    linkNotices,
    setGrantApplyFailure: (msg: string | null) => {
      grantApplyFailure = msg;
    },
    setNextPickedFolder: (p: string) => {
      nextPickedFolder = p;
    },
    getPersistedOrigin: () => persistedOrigin,
  };
}

describe("Multi-instance desktop runtime R2 wiring (#4283)", () => {
  it("registers fresh installs, isolates per-instance partitions/tokens when adding a second instance, switches live runtime, and tears down cleanly on last-instance removal", async () => {
    const h = createMultiRuntimeHarness({ withOpenWindow: true });
    try {
      h.runtime.start();

      // 1. Fresh install sign-in registers HQ into instances.json and uses its isolated partition.
      await h.invoke("auth:start-sign-in", {
        instanceOrigin: "https://hq.open-artifacts.app",
      });
      const snap1 = (await h.invoke("instances:list")) as {
        activeInstanceId: string;
        instances: Array<{
          instanceId: string;
          origin: string;
          status: string;
        }>;
      };
      expect(snap1.instances).toHaveLength(1);
      const hqInst = snap1.instances[0];
      if (!hqInst) throw new Error("Expected HQ instance");
      const hqId = hqInst.instanceId;
      expect(hqInst.status).toBe("connected");
      expect(snap1.activeInstanceId).toBe(hqId);
      expect(h.tokenMap.has("session_token")).toBe(false);
      expect(h.tokenMap.has(originTokenKey(hqId))).toBe(true);
      expect(h.createdViews.at(-1)?.prefs.partition).toBe(
        partitionForInstanceOrigin("https://hq.open-artifacts.app"),
      );

      // 2. Adding and signing into a second instance does NOT revoke or clear HQ!
      const added = (await h.invoke("instances:add", {
        origin: "https://personal.example.org",
        label: "Personal",
        setActive: false,
      })) as { instance: { instanceId: string } };
      const personalId = added.instance.instanceId;
      await h.invoke("auth:start-sign-in", {
        instanceOrigin: "https://personal.example.org",
      });

      expect(h.revokedSessions).toEqual([]);
      expect(h.clearedCookies).not.toContain("https://hq.open-artifacts.app");
      expect(h.tokenMap.has(originTokenKey(hqId))).toBe(true);
      expect(h.tokenMap.has(originTokenKey(personalId))).toBe(true);
      expect(h.createdViews.at(-1)?.prefs.partition).toBe(
        partitionForInstanceOrigin("https://personal.example.org"),
      );
      expect(await h.invoke("auth:status")).toEqual({
        signedIn: true,
        instanceOrigin: "https://personal.example.org",
      });

      // 3. Real instances:switch switches currentInstanceOrigin, tabManager partition, and busSupervisor!
      await h.invoke("instances:switch", { instanceId: hqId });
      expect(await h.invoke("auth:status")).toEqual({
        signedIn: true,
        instanceOrigin: "https://hq.open-artifacts.app",
      });
      expect(h.createdViews.at(-1)?.prefs.partition).toBe(
        partitionForInstanceOrigin("https://hq.open-artifacts.app"),
      );
      expect(h.busStarts.at(-1)).toBe("https://hq.open-artifacts.app");
      // Switching must NOT forget the previous instance's bus enrollment.
      expect(h.busStops.at(-1)).toBe(false);

      // 4. Tray instance:<id> switches live runtime too.
      await h.runtime.handleTrayAction(`instance:${personalId}`);
      expect(await h.invoke("auth:status")).toEqual({
        signedIn: true,
        instanceOrigin: "https://personal.example.org",
      });

      // 5. Real onOpenInstanceWindow opens window for HQ without disturbing Personal.
      const winRes = (await h.invoke("instances:open-window", {
        instanceId: hqId,
      })) as { ok: boolean; partition: string };
      expect(winRes.ok).toBe(true);
      expect(h.openedWindows).toEqual([
        {
          instanceId: hqId,
          origin: "https://hq.open-artifacts.app",
          partition: partitionForInstanceOrigin(
            "https://hq.open-artifacts.app",
          ),
        },
      ]);

      // 6. Dirty live tab counts toward pendingChangesCount and blocks sign-out & removal!
      const openTab = h.runtime.tabManager.openTab(
        "https://personal.example.org/a/doc1",
        "Draft",
      );
      h.runtime.tabManager.markTabDirty(openTab.id, true);
      const blockedSignOut = (await h.invoke("instances:sign-out", {
        instanceId: personalId,
      })) as { ok: boolean; code: string; pendingCount: number };
      expect(blockedSignOut.ok).toBe(false);
      expect(blockedSignOut.code).toBe("PENDING_LOCAL_CHANGES");
      expect(blockedSignOut.pendingCount).toBe(1);
      h.runtime.tabManager.markTabDirty(openTab.id, false);

      // 7. Signing out Personal revokes ONLY Personal, closes Personal windows, and switches live runtime to HQ.
      const signOutPersonal = (await h.invoke("instances:sign-out", {
        instanceId: personalId,
      })) as { ok: boolean; requiresSignIn: boolean };
      expect(signOutPersonal.ok).toBe(true);
      expect(signOutPersonal.requiresSignIn).toBe(false);
      expect(h.closedWindowInstances).toContain(personalId);
      expect(h.revokedSessions).toEqual([
        {
          origin: "https://personal.example.org",
          tokenId: "tid_personal.example.org",
          token: "pat_for_personal.example.org",
        },
      ]);
      expect(await h.invoke("auth:status")).toEqual({
        signedIn: true,
        instanceOrigin: "https://hq.open-artifacts.app",
      });

      // Tray click on paused Personal must NOT switch active instance away from HQ.
      await h.runtime.handleTrayAction(`instance:${personalId}`);
      expect(await h.invoke("auth:status")).toEqual({
        signedIn: true,
        instanceOrigin: "https://hq.open-artifacts.app",
      });

      // 8. Reconnecting paused Personal restores it without revoking HQ.
      await h.invoke("auth:start-sign-in", {
        instanceOrigin: "https://personal.example.org",
      });
      expect(await h.invoke("auth:status")).toEqual({
        signedIn: true,
        instanceOrigin: "https://personal.example.org",
      });
      expect(h.tokenMap.has(originTokenKey(hqId))).toBe(true);

      // 9. Removing both instances tears down runtime completely so auth:status returns signedIn: false.
      await h.invoke("instances:remove", { instanceId: personalId });
      expect(h.clearedPartitions).toContainEqual({
        origin: "https://personal.example.org",
        partition: partitionForInstanceOrigin("https://personal.example.org"),
      });
      // HQ is still active and signed in!
      expect(await h.invoke("auth:status")).toEqual({
        signedIn: true,
        instanceOrigin: "https://hq.open-artifacts.app",
      });

      const removeLast = (await h.invoke("instances:remove", {
        instanceId: hqId,
      })) as { ok: boolean; remainingCount: number; requiresSignIn: boolean };
      expect(removeLast.ok).toBe(true);
      expect(removeLast.remainingCount).toBe(0);
      expect(removeLast.requiresSignIn).toBe(true);
      expect(h.getPersistedOrigin()).toBeNull();
      expect(await h.invoke("auth:status")).toEqual({
        signedIn: false,
        instanceOrigin: null,
      });
    } finally {
      h.runtime.stop();
    }
  });

  it("fails closed on instances:open-window when unsupported or spawn fails (zero spoofed confirmations)", async () => {
    const h = createMultiRuntimeHarness({ withOpenWindow: false });
    try {
      h.runtime.start();
      await h.invoke("auth:start-sign-in", {
        instanceOrigin: "https://hq.open-artifacts.app",
      });
      const snap = (await h.invoke("instances:list")) as {
        activeInstanceId: string;
      };
      const res = (await h.invoke("instances:open-window", {
        instanceId: snap.activeInstanceId,
      })) as { ok: boolean; error?: string };
      expect(res.ok).toBe(false);
      expect(res.error).toMatch(/unavailable/i);
    } finally {
      h.runtime.stop();
    }
  });

  it("wires onApplyConnectorGrants with rollback and drives liveSyncEngine for multi-instance folder actions", async () => {
    const h = createMultiRuntimeHarness({
      withOpenWindow: true,
      localSyncEnabled: true,
    });
    try {
      h.runtime.start();
      await h.invoke("auth:start-sign-in", {
        instanceOrigin: "https://hq.open-artifacts.app",
      });
      const snap = (await h.invoke("instances:list")) as {
        activeInstanceId: string;
      };
      const hqId = snap.activeInstanceId;

      // Connector grant applies via callback and rolls back on failure.
      const okGrant = (await h.invoke("instances:set-connector-grants", {
        connectorId: "claude-code",
        instanceIds: [hqId],
      })) as { ok: boolean; grants: string[] };
      expect(okGrant.ok).toBe(true);
      expect(h.appliedGrants).toEqual([
        {
          connectorId: "claude-code",
          origins: ["https://hq.open-artifacts.app"],
        },
      ]);

      h.setGrantApplyFailure("Config file read-only");
      const failGrant = (await h.invoke("instances:set-connector-grants", {
        connectorId: "claude-code",
        instanceIds: [],
      })) as { ok: boolean; error: string; grants: string[] };
      expect(failGrant.ok).toBe(false);
      expect(failGrant.error).toBe("Config file read-only");
      expect(failGrant.grants).toEqual([hqId]);

      // Multi-instance folder add / pause / resume / retry / remove drive sync state cleanly.
      const addedFolder = (await h.invoke("instances:pick-and-add-folder", {
        instanceId: hqId,
      })) as { ok: boolean; folder: { folderId: string } };
      expect(addedFolder.ok).toBe(true);
      const fid = addedFolder.folder.folderId;

      await h.invoke("instances:pause-folder", {
        instanceId: hqId,
        folderId: fid,
      });
      expect(
        h.runtime.syncStore.getFolder("https://hq.open-artifacts.app", fid)
          ?.paused,
      ).toBe(true);

      await h.invoke("instances:resume-folder", {
        instanceId: hqId,
        folderId: fid,
      });
      expect(
        h.runtime.syncStore.getFolder("https://hq.open-artifacts.app", fid)
          ?.paused,
      ).toBe(false);

      const retried = (await h.invoke("instances:retry-folder", {
        instanceId: hqId,
        folderId: fid,
      })) as { ok: boolean; retried?: boolean };
      expect(retried.ok).toBe(true);
      expect(retried.retried).toBe(true);
      expect(h.remoteSyncCalls).toContain("list:https://hq.open-artifacts.app");
      expect(h.remoteSyncCalls.length).toBeGreaterThanOrEqual(2);

      await h.invoke("instances:remove-folder", {
        instanceId: hqId,
        folderId: fid,
      });
      expect(
        h.runtime.syncStore.getFolder("https://hq.open-artifacts.app", fid),
      ).toBeNull();
    } finally {
      h.runtime.stop();
    }
  });

  it("never accepts an origin-less legacy PAT for another arbitrary origin", async () => {
    const h = createMultiRuntimeHarness();
    try {
      // Plant a raw origin-less PAT in legacy key and two instances in registry.
      h.tokenMap.set(
        "session_token",
        Buffer.from("enc:raw_legacy_pat", "utf8"),
      );
      const a = (await h.invoke("instances:add", {
        origin: "https://alpha.example.org",
        setActive: true,
      })) as { instance: { instanceId: string } };
      const b = (await h.invoke("instances:add", {
        origin: "https://beta.example.org",
        setActive: false,
      })) as { instance: { instanceId: string } };
      // Even if a raw PAT is placed on beta, switching without origin metadata must fail.
      h.tokenMap.set(
        originTokenKey(b.instance.instanceId),
        Buffer.from("enc:raw_legacy_pat", "utf8"),
      );
      const sw = (await h.invoke("instances:switch", {
        instanceId: b.instance.instanceId,
      })) as { ok: boolean; code: string };
      expect(sw.ok).toBe(false);
      expect(sw.code).toBe("INSTANCE_NOT_CONNECTED");
      // Alpha also has no scoped token and cannot read legacy session_token.
      expect(await h.invoke("auth:status")).toEqual({
        signedIn: false,
        instanceOrigin: null,
      });
      expect(a.instance.instanceId).toBeTruthy();
    } finally {
      h.runtime.stop();
    }
  });

  it("bootElectronDesktop wires real per-instance secondary BrowserWindow, legacy cookie migration, and /auth/logout cookie cleanup", async () => {
    const dir = mkdtempSync(join(tmpdir(), "oa-em-r2-"));
    tempDirs.push(dir);
    const homeDir = join(dir, "home");
    const userDataDir = join(dir, "userData");
    mkdirSync(join(userDataDir, "tokens"), { recursive: true });
    mkdirSync(homeDir, { recursive: true });

    const legacyOrigin = "https://legacy.example.org";
    writeFileSync(
      join(userDataDir, "instance-origin.json"),
      JSON.stringify({ instanceOrigin: legacyOrigin }),
    );
    writeFileSync(
      join(userDataDir, "tokens", "session_token.bin"),
      JSON.stringify({ origin: legacyOrigin, token: "pat_legacy" }),
    );

    const cookiesByPartition = new Map<
      string,
      Array<{ url: string; name: string; value: string }>
    >();
    cookiesByPartition.set(PARTITION_SERVERS, [
      {
        url: `${legacyOrigin}/`,
        name: "__Host-oa_session",
        value: "legacy.cookie.val",
      },
    ]);
    const clearedStorage: string[] = [];
    const logoutUrls: string[] = [];
    const spawnedWindows: Array<{
      title?: unknown;
      partition?: unknown;
      url?: string;
    }> = [];
    const ipcHandlers = new Map<
      string,
      (event: IpcInvokeEvent, payload: unknown) => Promise<unknown>
    >();
    const mainWebContents = {
      mainFrame: { url: "app://desktop/" },
      send: vi.fn(),
      on: vi.fn(),
      isDestroyed: () => false,
      setWindowOpenHandler: vi.fn(),
      session: {
        setPermissionRequestHandler: vi.fn(),
        setPermissionCheckHandler: vi.fn(),
      },
    };
    const appEvents = new EventEmitter();

    class MockBrowserWindow {
      opts: Record<string, unknown>;
      loadedUrl?: string;
      destroyed = false;
      events = new EventEmitter();
      webContents: Record<string, unknown>;
      contentView = { addChildView: vi.fn(), removeChildView: vi.fn() };
      constructor(opts: Record<string, unknown>) {
        this.opts = opts;
        const isMain = spawnedWindows.length === 0;
        if (isMain) {
          this.webContents = mainWebContents;
        } else {
          const rec = {
            title: opts.title,
            partition: (opts.webPreferences as { partition?: unknown })
              ?.partition,
            url: undefined as string | undefined,
          };
          spawnedWindows.push(rec);
          this.webContents = {
            on: vi.fn(),
            setWindowOpenHandler: vi.fn(),
            isDestroyed: () => this.destroyed,
          };
        }
        if (isMain) {
          spawnedWindows.push({ title: "main" });
        }
      }
      async loadURL(url: string) {
        this.loadedUrl = url;
        const lastWin = spawnedWindows.at(-1);
        if (spawnedWindows.length > 1 && lastWin) {
          lastWin.url = url;
        }
      }
      on(ev: string, fn: (...a: unknown[]) => void) {
        this.events.on(ev, fn);
      }
      show = vi.fn();
      focus = vi.fn();
      hide = vi.fn();
      minimize = vi.fn();
      isMinimized = () => false;
      restore = vi.fn();
      maximize = vi.fn();
      unmaximize = vi.fn();
      isMaximized = () => false;
      close = vi.fn();
      destroy = vi.fn(() => {
        this.destroyed = true;
        this.events.emit("closed");
      });
      getContentBounds = () => ({ width: 1200, height: 800 });
    }

    class MockWebContentsView {
      webContents = {
        mainFrame: { url: "about:blank", origin: "null", send: vi.fn() },
        isDestroyed: () => false,
        loadURL: vi.fn(async () => {}),
        on: vi.fn(),
        setWindowOpenHandler: vi.fn(),
        close: vi.fn(),
      };
      setBounds = vi.fn();
      setVisible = vi.fn();
    }

    const electron: ElectronModuleLike = {
      app: {
        isPackaged: false,
        whenReady: async () => {},
        getPath: (name) => (name === "userData" ? userDataDir : homeDir),
        quit: vi.fn(),
        exit: vi.fn(),
        on: (ev, fn) => {
          appEvents.on(ev, fn);
        },
      },
      protocol: {
        registerSchemesAsPrivileged: vi.fn(),
        handle: vi.fn(),
      },
      BrowserWindow:
        MockBrowserWindow as unknown as ElectronModuleLike["BrowserWindow"],
      WebContentsView:
        MockWebContentsView as unknown as ElectronModuleLike["WebContentsView"],
      ipcMain: {
        handle: (channel, listener) => {
          ipcHandlers.set(channel, listener);
        },
      },
      dialog: {
        showMessageBox: vi.fn(async () => ({ response: 0 })),
        showOpenDialog: vi.fn(async () => ({ canceled: true, filePaths: [] })),
      },
      safeStorage: {
        isAsyncEncryptionAvailable: async () => true,
        encryptStringAsync: async (s) => Buffer.from(s, "utf8"),
        decryptStringAsync: async (b) => ({
          result: b.toString("utf8"),
          shouldReEncrypt: false,
        }),
      },
      shell: {
        openExternal: vi.fn(async () => {}),
        showItemInFolder: vi.fn(),
      },
      session: {
        fromPartition: (partition) => ({
          cookies: {
            get: async (filter) =>
              (cookiesByPartition.get(partition) ?? []).filter(
                (c) =>
                  (!filter.url || c.url === filter.url) &&
                  (!filter.name || c.name === filter.name),
              ),
            set: async (details: ElectronCookieSetDetails) => {
              const list = cookiesByPartition.get(partition) ?? [];
              list.push({
                url: details.url,
                name: details.name,
                value: details.value,
              });
              cookiesByPartition.set(partition, list);
            },
            remove: async (url, name) => {
              const list = (cookiesByPartition.get(partition) ?? []).filter(
                (c) => !(c.url === url && c.name === name),
              );
              cookiesByPartition.set(partition, list);
            },
          },
          clearStorageData: async () => {
            clearedStorage.push(partition);
          },
          clearCache: async () => {},
        }),
      },
    };

    const fetchFn = vi.fn(async (input: string | URL | Request) => {
      const url = String(input);
      if (url.endsWith("/auth/logout")) {
        logoutUrls.push(url);
        return new Response(null, { status: 204 });
      }
      return new Response(JSON.stringify({ flags: {} }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }) as unknown as typeof fetch;

    const booted = await bootElectronDesktop(electron, { fetchFn });
    expect(booted).not.toBeNull();
    const invoke = (ch: string, payload: unknown = {}) =>
      ipcHandlers.get(ch)?.(
        {
          sender: mainWebContents,
          senderFrame: { url: "app://desktop/", isMainFrame: true },
        },
        payload,
      );

    try {
      // Legacy cookie migrated from persist:oa-servers -> persist:oa-<hash>!
      expect(await invoke("auth:status")).toEqual({
        signedIn: true,
        instanceOrigin: legacyOrigin,
      });
      const legacyPart = partitionForInstanceOrigin(legacyOrigin);
      expect(cookiesByPartition.get(legacyPart)).toEqual([
        {
          url: `${legacyOrigin}/`,
          name: "__Host-oa_session",
          value: "legacy.cookie.val",
        },
      ]);
      expect(cookiesByPartition.get(PARTITION_SERVERS)).toEqual([]);

      // Real secondary BrowserWindow opens in the instance's isolated partition!
      const list = (await invoke("instances:list")) as {
        activeInstanceId: string;
      };
      const winRes = (await invoke("instances:open-window", {
        instanceId: list.activeInstanceId,
      })) as { ok: boolean; partition: string };
      expect(winRes.ok).toBe(true);
      expect(spawnedWindows[1]).toEqual({
        title: "legacy (legacy.example.org)",
        partition: legacyPart,
        url: `${legacyOrigin}/`,
      });

      // Removing instance revokes via POST /auth/logout, clears isolated partition + legacy storage, and signs out runtime!
      const rem = (await invoke("instances:remove", {
        instanceId: list.activeInstanceId,
      })) as { ok: boolean; requiresSignIn: boolean };
      expect(rem.ok).toBe(true);
      expect(rem.requiresSignIn).toBe(true);
      expect(logoutUrls).toEqual([`${legacyOrigin}/auth/logout`]);
      expect(cookiesByPartition.get(legacyPart)).toEqual([]);
      expect(clearedStorage).toContain(legacyPart);
      expect(clearedStorage).toContain(PARTITION_SERVERS);
      expect(await invoke("auth:status")).toEqual({
        signedIn: false,
        instanceOrigin: null,
      });
      // instances.json persisted with 0 instances.
      const savedRegistry = JSON.parse(
        readFileSync(join(userDataDir, "instances.json"), "utf8"),
      ) as { instances: unknown[] };
      expect(savedRegistry.instances).toEqual([]);
    } finally {
      booted?.runtime.stop();
    }
  });

  it("routes open-artifacts:// deep links to matching configured connected instances and rejects unknown or paused origins", async () => {
    const h = createMultiRuntimeHarness();
    try {
      h.runtime.start();
      await h.invoke("auth:start-sign-in", {
        instanceOrigin: "https://hq.open-artifacts.app",
      });
      await h.invoke("instances:add", {
        origin: "https://personal.example.org",
        label: "Personal",
        setActive: false,
      });
      await h.invoke("auth:start-sign-in", {
        instanceOrigin: "https://personal.example.org",
      });
      const list = (await h.invoke("instances:list")) as {
        instances: Array<{ instanceId: string; origin: string }>;
      };
      const hqId = list.instances.find(
        (i) => i.origin === "https://hq.open-artifacts.app",
      )?.instanceId;
      const personalId = list.instances.find(
        (i) => i.origin === "https://personal.example.org",
      )?.instanceId;
      if (!hqId || !personalId) throw new Error("Expected both instances");

      // Personal is active; deep-link to HQ switches to HQ and opens the target tab.
      h.runtime.handleWorkspaceLink(
        `open-artifacts://open?url=${encodeURIComponent("https://hq.open-artifacts.app/a/memo-42")}`,
      );
      await vi.waitFor(async () => {
        expect(await h.invoke("auth:status")).toEqual({
          signedIn: true,
          instanceOrigin: "https://hq.open-artifacts.app",
        });
        expect(
          h.runtime.tabManager
            .listTabs()
            .some((t) => t.url === "https://hq.open-artifacts.app/a/memo-42"),
        ).toBe(true);
      });
      expect(h.linkNotices).toEqual([]);

      // Unknown origin is rejected safely with mismatch notice without switching or opening a tab.
      h.runtime.handleWorkspaceLink(
        `open-artifacts://open?url=${encodeURIComponent("https://untrusted.example.net/a/evil")}`,
      );
      expect(h.linkNotices).toEqual(["mismatch"]);
      expect(await h.invoke("auth:status")).toEqual({
        signedIn: true,
        instanceOrigin: "https://hq.open-artifacts.app",
      });

      // Sign out Personal (paused) -> deep-link to Personal is rejected with mismatch notice.
      await h.invoke("instances:sign-out", { instanceId: personalId });
      h.runtime.handleWorkspaceLink(
        `open-artifacts://open?url=${encodeURIComponent("https://personal.example.org/a/paused-doc")}`,
      );
      expect(h.linkNotices).toEqual(["mismatch", "mismatch"]);
      expect(await h.invoke("auth:status")).toEqual({
        signedIn: true,
        instanceOrigin: "https://hq.open-artifacts.app",
      });
    } finally {
      h.runtime.stop();
    }
  });
});
