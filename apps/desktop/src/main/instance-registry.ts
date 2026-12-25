import { randomUUID } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname } from "node:path";
import {
  addInstanceToRegistry,
  assertOAuthCallbackOriginMatch,
  type ConnectorId,
  createEmptyRegistryState,
  getConnectorInstanceGrants,
  getInstanceById,
  getInstanceByOrigin,
  hasConnectorGrant,
  type InstanceConnectionStatus,
  type InstanceRecord,
  type InstanceRegistryState,
  type InstanceTabState,
  listDuplicateLabels,
  migrateLegacySingleInstanceState,
  normalizeInstanceOrigin,
  OAuthOriginMismatchError,
  originTokenKey,
  PendingChangesError,
  partitionForInstanceOrigin,
  removeInstanceFromRegistry,
  requireInstance,
  setConnectorInstanceGrants,
  signOutInstanceInRegistry,
  switchActiveInstance,
  updateInstanceSavedTabs,
  updateInstanceStatus,
  validateInstanceRegistryState,
} from "@oa/desktop-core";
import {
  FolderPathOverlapError,
  type SyncedFolderRecord,
  type SyncStateStore,
} from "@oa/local-sync";
import type { EncryptedTokenStore, SafeStorageAdapter } from "./ipc-router.ts";
import type { DesktopWebSessionCookie } from "./oauth-loopback.ts";
import type { TrayInstanceStatus } from "./tray-menu.ts";

export interface InstanceRegistryStore {
  load(): InstanceRegistryState;
  save(state: InstanceRegistryState): void;
  getState(): InstanceRegistryState;
  /** Backwards-compatible active instance origin getter matching `InstanceConfigStore`. */
  getInstanceOrigin(): string | null;
}

export interface FileInstanceRegistryStoreOptions {
  registryPath: string;
  legacyConfigPath?: string;
  allowDevHttp?: boolean;
  /** Optional provider supplying connected connector IDs during one-time legacy migration. */
  readLegacyConnectedConnectors?: () => readonly string[];
  now?: () => number;
}

function writeAtomicJson(path: string, data: unknown): void {
  const dir = dirname(path);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const tmp = `${path}.${randomUUID()}.tmp`;
  try {
    writeFileSync(tmp, JSON.stringify(data, null, 2), {
      flag: "wx",
      mode: 0o600,
    });
    renameSync(tmp, path);
  } catch (err) {
    try {
      unlinkSync(tmp);
    } catch {
      // Ignore cleanup errors on read-only filesystems.
    }
    throw err;
  }
}

/**
 * File-backed multi-instance registry store with automatic one-time migration
 * from legacy single-instance `instance-origin.json` (#4283).
 */
export function createFileInstanceRegistryStore(
  opts: FileInstanceRegistryStoreOptions,
): InstanceRegistryStore {
  let cached: InstanceRegistryState | null = null;

  const persist = (state: InstanceRegistryState): void => {
    writeAtomicJson(opts.registryPath, state);
    cached = state;
  };

  const load = (): InstanceRegistryState => {
    if (existsSync(opts.registryPath)) {
      try {
        const raw = JSON.parse(readFileSync(opts.registryPath, "utf8"));
        const validated = validateInstanceRegistryState(raw, {
          allowDevHttp: opts.allowDevHttp,
        });
        cached = validated;
        return validated;
      } catch {
        // Fall through to empty state fail-closed if file is corrupt.
        const empty = createEmptyRegistryState();
        cached = empty;
        return empty;
      }
    }

    // One-time migration from legacy single-instance config while preserving grants.
    if (opts.legacyConfigPath && existsSync(opts.legacyConfigPath)) {
      try {
        const legacy = JSON.parse(
          readFileSync(opts.legacyConfigPath, "utf8"),
        ) as { instanceOrigin?: unknown };
        const legacyOrigin =
          typeof legacy.instanceOrigin === "string"
            ? legacy.instanceOrigin
            : null;
        const connectedConnectorIds =
          opts.readLegacyConnectedConnectors?.() ?? [];
        const migrated = migrateLegacySingleInstanceState(
          {
            instanceOrigin: legacyOrigin,
            connectedConnectorIds,
            now: opts.now?.(),
          },
          { allowDevHttp: opts.allowDevHttp },
        );
        persist(migrated);
        return migrated;
      } catch {
        // Corrupt legacy file migrates cleanly to empty state.
      }
    }

    const empty = createEmptyRegistryState();
    cached = empty;
    return empty;
  };

  return {
    load,
    save: persist,
    getState() {
      return cached ?? load();
    },
    getInstanceOrigin() {
      const state = cached ?? load();
      if (!state.activeInstanceId) return null;
      return getInstanceById(state, state.activeInstanceId)?.origin ?? null;
    },
  };
}

export interface InstanceFolderSummary {
  readonly folderId: string;
  readonly instanceId: string | null;
  readonly instanceOrigin: string;
  readonly remoteFolderId: string | null;
  readonly rootPath: string;
  readonly displayName: string;
  readonly paused: boolean;
  readonly status: "synced" | "paused" | "pending" | "error";
  readonly pendingCount: number;
}

export interface MultiInstanceSummary {
  readonly instanceId: string;
  readonly origin: string;
  readonly host: string;
  readonly label: string;
  readonly status: InstanceConnectionStatus;
  readonly isActive: boolean;
  readonly partition: `persist:oa-${string}`;
  readonly folderCount: number;
  readonly pendingChangesCount: number;
  readonly connectorIds: readonly ConnectorId[];
  readonly duplicateLabel: boolean;
  readonly savedTabs?: InstanceTabState;
}

export interface MultiInstanceSnapshot {
  readonly activeInstanceId: string | null;
  readonly instances: readonly MultiInstanceSummary[];
  readonly connectorGrants: InstanceRegistryState["connectorGrants"];
}

export interface MultiInstanceCoordinatorOptions {
  readonly registryStore: InstanceRegistryStore;
  readonly tokenStore: EncryptedTokenStore;
  readonly safeStorage?: SafeStorageAdapter;
  readonly syncStore: SyncStateStore;
  readonly allowDevHttp?: boolean;
  readonly legacyTokenKey?: string;
  readonly now?: () => number;
  readonly getExtraPendingChanges?: (
    instanceId: string,
    origin: string,
  ) => number;
  readonly getHelperStatus?: (
    instance: InstanceRecord,
  ) => "connected" | "starting" | "paused" | "offline" | "error";
  readonly onInstallSessionCookie?: (
    origin: string,
    cookie: DesktopWebSessionCookie,
    partition: `persist:oa-${string}`,
  ) => Promise<void> | void;
  readonly onClearSessionCookies?: (
    origin: string,
    partition: `persist:oa-${string}`,
  ) => Promise<void> | void;
  readonly onClearPartitionData?: (
    origin: string,
    partition: `persist:oa-${string}`,
  ) => Promise<void> | void;
  readonly onRevokeRemoteSession?: (
    origin: string,
    tokenId: string,
    token: string,
  ) => Promise<void>;
  readonly onClearInstanceTabs?: (instanceId: string) => Promise<void> | void;
  readonly onOpenInstanceWindow?: (
    instance: InstanceRecord,
    partition: `persist:oa-${string}`,
  ) => Promise<unknown> | unknown;
  readonly onApplyConnectorGrants?: (
    connectorId: ConnectorId,
    instances: readonly InstanceRecord[],
  ) => Promise<{ ok: boolean; error?: string }>;
  readonly onInstanceFolderAction?: (
    action: "pause" | "resume" | "retry" | "remove",
    instance: InstanceRecord,
    folderId: string,
  ) => Promise<unknown> | unknown;
  readonly onStateChanged?: (snapshot: MultiInstanceSnapshot) => void;
}

/**
 * Coordinates 0..N isolated Open Artifacts instances (#4283):
 * - Canonical origin validation & duplicate rejection
 * - Strict OAuth callback origin pinning
 * - Per-instance OS keychain (`safeStorage`) tokens & Electron session partitions
 * - Pending-changes safety guard blocking sign-out & removal
 * - Per-instance folder binding & cross-instance path overlap rejection
 * - Explicit per-connector AI app access grants (unchanged on instance switch!)
 * - Secondary window spawning without disrupting the primary window
 */
export function createMultiInstanceCoordinator(
  opts: MultiInstanceCoordinatorOptions,
) {
  const allowDevHttp = opts.allowDevHttp === true;
  const legacyTokenKey = opts.legacyTokenKey ?? "session_token";
  const now = opts.now ?? Date.now;
  const liveTokenIds = new Map<string, string>();
  const pinnedWindowInstances = new Map<string, string>();

  // Backfill `instanceId` on migrated legacy folders whose origin matches an existing instance.
  const backfillMigratedBindings = (): void => {
    const state = opts.registryStore.getState();
    for (const instance of state.instances) {
      const legacyFolders = opts.syncStore.listFolders(instance.origin);
      for (const folder of legacyFolders) {
        if (!folder.instanceId) {
          opts.syncStore.setFolderInstanceId(
            instance.origin,
            folder.folderId,
            instance.instanceId,
          );
        }
      }
      // Migrate legacy single-instance token entry if the per-instance entry is absent.
      if (
        state.instances.length === 1 &&
        state.activeInstanceId === instance.instanceId
      ) {
        const scopedKey = originTokenKey(instance.instanceId);
        if (!opts.tokenStore.get(scopedKey)) {
          const legacyBlob = opts.tokenStore.get(legacyTokenKey);
          if (legacyBlob) {
            opts.tokenStore.set(scopedKey, legacyBlob);
          }
        }
      }
    }
  };
  backfillMigratedBindings();

  const getPendingChangesCount = (instance: InstanceRecord): number => {
    const syncPending = opts.syncStore.countPendingChanges(instance.origin);
    const extra = opts.getExtraPendingChanges?.(
      instance.instanceId,
      instance.origin,
    );
    return syncPending + Math.max(0, extra ?? 0);
  };

  const folderSummariesForInstance = (
    instance: InstanceRecord,
  ): InstanceFolderSummary[] => {
    return opts.syncStore
      .listFolders(instance.origin)
      .map((rec: SyncedFolderRecord) => {
        const files = opts.syncStore.listFiles(instance.origin, rec.folderId);
        const pendingCount = files.filter(
          (f) => f.syncState !== "synced",
        ).length;
        const hasError = files.some((f) => f.syncState === "error");
        const status: InstanceFolderSummary["status"] = rec.paused
          ? "paused"
          : hasError
            ? "error"
            : pendingCount > 0
              ? "pending"
              : "synced";
        return {
          folderId: rec.folderId,
          instanceId: rec.instanceId ?? instance.instanceId,
          instanceOrigin: rec.instanceOrigin,
          remoteFolderId: rec.remoteFolderId,
          rootPath: rec.rootPath,
          displayName: rec.displayName,
          paused: rec.paused,
          status,
          pendingCount,
        };
      });
  };

  const buildSnapshot = (): MultiInstanceSnapshot => {
    const state = opts.registryStore.getState();
    const duplicateLabels = new Set(listDuplicateLabels(state));
    const instances: MultiInstanceSummary[] = state.instances.map((inst) => {
      const connectorIds: ConnectorId[] = [];
      for (const [connectorId, granted] of Object.entries(
        state.connectorGrants,
      )) {
        if (granted?.includes(inst.instanceId)) {
          connectorIds.push(connectorId as ConnectorId);
        }
      }
      const folders = opts.syncStore.listFolders(inst.origin);
      return {
        instanceId: inst.instanceId,
        origin: inst.origin,
        host: new URL(inst.origin).host,
        label: inst.label,
        status: inst.status,
        isActive: inst.instanceId === state.activeInstanceId,
        partition: partitionForInstanceOrigin(inst.origin, { allowDevHttp }),
        folderCount: folders.length,
        pendingChangesCount: getPendingChangesCount(inst),
        connectorIds,
        duplicateLabel: duplicateLabels.has(inst.label.trim().toLowerCase()),
        ...(inst.savedTabs ? { savedTabs: inst.savedTabs } : {}),
      };
    });
    return {
      activeInstanceId: state.activeInstanceId,
      instances,
      connectorGrants: state.connectorGrants,
    };
  };

  const emitChange = (): MultiInstanceSnapshot => {
    const snap = buildSnapshot();
    opts.onStateChanged?.(snap);
    return snap;
  };

  const saveAndEmit = (next: InstanceRegistryState): MultiInstanceSnapshot => {
    opts.registryStore.save(next);
    return emitChange();
  };

  const getTokenBlob = (instanceId: string): Buffer | null => {
    const state = opts.registryStore.getState();
    requireInstance(state, instanceId);
    return opts.tokenStore.get(originTokenKey(instanceId));
  };

  return {
    list(): MultiInstanceSnapshot {
      return buildSnapshot();
    },

    getInstance(instanceId: string): InstanceRecord | undefined {
      return getInstanceById(opts.registryStore.getState(), instanceId);
    },

    getInstanceByOrigin(origin: string): InstanceRecord | undefined {
      return getInstanceByOrigin(opts.registryStore.getState(), origin, {
        allowDevHttp,
      });
    },

    getPartition(instanceId: string): `persist:oa-${string}` {
      const instance = requireInstance(
        opts.registryStore.getState(),
        instanceId,
      );
      return partitionForInstanceOrigin(instance.origin, { allowDevHttp });
    },

    getTokenBlob,

    addInstance(input: {
      origin: string;
      label?: string;
      setActive?: boolean;
      status?: InstanceConnectionStatus;
    }) {
      const current = opts.registryStore.getState();
      const { state, instance } = addInstanceToRegistry(
        current,
        {
          origin: input.origin,
          label: input.label,
          setActive: input.setActive,
          status: input.status ?? "needs_signin",
          allowBareHost: true,
          now: now(),
        },
        { allowDevHttp },
      );
      const snapshot = saveAndEmit(state);
      return {
        instance,
        partition: partitionForInstanceOrigin(instance.origin, {
          allowDevHttp,
        }),
        snapshot,
      };
    },

    /**
     * Completes sign-in for a specific instance. Rejects any OAuth callback whose
     * origin does not strictly match the target instance's canonical origin.
     */
    async completeInstanceSignIn(input: {
      instanceId: string;
      callbackOrigin: string;
      sessionToken: string;
      tokenId?: string;
      webSessionCookie?: DesktopWebSessionCookie;
    }) {
      const current = opts.registryStore.getState();
      const target = requireInstance(current, input.instanceId);
      let actualOrigin: string;
      try {
        actualOrigin = normalizeInstanceOrigin(input.callbackOrigin, {
          allowDevHttp,
        });
      } catch {
        throw new OAuthOriginMismatchError(target.origin, input.callbackOrigin);
      }
      try {
        assertOAuthCallbackOriginMatch(target.origin, actualOrigin, {
          allowDevHttp,
        });
      } catch {
        throw new OAuthOriginMismatchError(target.origin, actualOrigin);
      }
      if (!input.sessionToken.trim()) {
        throw new Error("Missing session token");
      }

      const partition = partitionForInstanceOrigin(target.origin, {
        allowDevHttp,
      });
      if (input.webSessionCookie) {
        await opts.onInstallSessionCookie?.(
          target.origin,
          input.webSessionCookie,
          partition,
        );
      }

      const serialized = JSON.stringify({
        origin: target.origin,
        token: input.sessionToken,
        ...(input.tokenId ? { tokenId: input.tokenId } : {}),
      });
      let encrypted: Buffer;
      if (opts.safeStorage) {
        const available = await opts.safeStorage.isEncryptionAvailable();
        if (!available) {
          throw new Error("OS keychain encryption is unavailable");
        }
        encrypted = await opts.safeStorage.encryptString(serialized);
      } else {
        encrypted = Buffer.from(serialized, "utf8");
      }
      opts.tokenStore.set(originTokenKey(target.instanceId), encrypted);
      if (input.tokenId) {
        liveTokenIds.set(target.instanceId, input.tokenId);
      }

      const next = updateInstanceStatus(
        opts.registryStore.getState(),
        target.instanceId,
        "connected",
        now(),
      );
      const snapshot = saveAndEmit(next);
      return {
        ok: true as const,
        instanceId: target.instanceId,
        partition,
        snapshot,
      };
    },

    /**
     * Switches ONLY the active instance in the primary window.
     * Never alters AI app connector grants, background sync, or other instances' status.
     */
    switchInstance(instanceId: string): MultiInstanceSnapshot {
      const next = switchActiveInstance(
        opts.registryStore.getState(),
        instanceId,
      );
      return saveAndEmit(next);
    },

    /**
     * Opens a second window pinned to `instanceId` without disrupting the primary
     * window's active instance or saved tab state.
     */
    async openInstanceWindow(instanceId: string) {
      const target = requireInstance(opts.registryStore.getState(), instanceId);
      const partition = partitionForInstanceOrigin(target.origin, {
        allowDevHttp,
      });
      const windowKey = `win_${randomUUID().slice(0, 8)}`;
      pinnedWindowInstances.set(windowKey, target.instanceId);
      const result = await opts.onOpenInstanceWindow?.(target, partition);
      return {
        ok: true as const,
        windowKey,
        instanceId: target.instanceId,
        origin: target.origin,
        partition,
        ...(result && typeof result === "object" ? result : {}),
      };
    },

    getPinnedWindowInstance(windowKey: string): string | undefined {
      return pinnedWindowInstances.get(windowKey);
    },

    saveInstanceTabs(instanceId: string, savedTabs: InstanceTabState): void {
      const next = updateInstanceSavedTabs(
        opts.registryStore.getState(),
        instanceId,
        savedTabs,
        { allowDevHttp, now: now() },
      );
      opts.registryStore.save(next);
    },

    /**
     * Signs out a single instance: refuses if it has pending local changes,
     * otherwise pauses only that instance's connection & folders and revokes
     * only that instance's local credentials.
     */
    async signOutInstance(instanceId: string) {
      const state = opts.registryStore.getState();
      const target = requireInstance(state, instanceId);
      const pendingCount = getPendingChangesCount(target);
      const next = signOutInstanceInRegistry(
        state,
        instanceId,
        pendingCount,
        now(),
      );

      // Capture encrypted token for best-effort server revocation before deleting locally.
      const scopedKey = originTokenKey(target.instanceId);
      const encrypted = opts.tokenStore.get(scopedKey);
      let revokeInfo: { tokenId?: string; token?: string } | undefined;
      if (encrypted) {
        try {
          const raw = opts.safeStorage
            ? await opts.safeStorage.decryptString(encrypted)
            : encrypted.toString("utf8");
          const parsed = JSON.parse(raw) as {
            origin?: string;
            token?: string;
            tokenId?: string;
          };
          if (parsed.origin === target.origin && parsed.token) {
            revokeInfo = {
              tokenId: parsed.tokenId ?? liveTokenIds.get(target.instanceId),
              token: parsed.token,
            };
          }
        } catch {
          // Proceed with local credential removal even if keychain cannot decrypt.
        }
      }

      opts.tokenStore.delete(scopedKey);
      liveTokenIds.delete(target.instanceId);

      // Pause ONLY this instance's folders. Never touch other instances.
      for (const folder of opts.syncStore.listFolders(target.origin)) {
        opts.syncStore.setFolderPaused(target.origin, folder.folderId, true);
      }
      opts.syncStore.setCacheSession(target.origin, null);

      const partition = partitionForInstanceOrigin(target.origin, {
        allowDevHttp,
      });
      await opts.onClearSessionCookies?.(target.origin, partition);

      if (revokeInfo?.tokenId && revokeInfo.token) {
        await opts
          .onRevokeRemoteSession?.(
            target.origin,
            revokeInfo.tokenId,
            revokeInfo.token,
          )
          .catch(() => {});
      }

      const snapshot = saveAndEmit(next);
      return {
        ok: true as const,
        instanceId: target.instanceId,
        origin: target.origin,
        snapshot,
      };
    },

    /**
     * Removes a single instance after verifying zero pending local changes.
     * Clears ONLY that instance's local session, partition cache, saved tabs,
     * sync folder bindings (preserving local files and remote content!), and
     * AI app connector grants. Returns `activeInstanceId: null` when none remain.
     */
    async removeInstance(instanceId: string) {
      const state = opts.registryStore.getState();
      const target = requireInstance(state, instanceId);
      const pendingCount = getPendingChangesCount(target);
      const next = removeInstanceFromRegistry(state, instanceId, pendingCount);

      opts.tokenStore.delete(originTokenKey(target.instanceId));
      liveTokenIds.delete(target.instanceId);
      opts.syncStore.setCacheSession(target.origin, null);
      opts.syncStore.removeAllFoldersForInstance(target.origin);

      const partition = partitionForInstanceOrigin(target.origin, {
        allowDevHttp,
      });
      await opts.onClearSessionCookies?.(target.origin, partition);
      await opts.onClearPartitionData?.(target.origin, partition);
      await opts.onClearInstanceTabs?.(target.instanceId);

      for (const [windowKey, pinnedId] of pinnedWindowInstances.entries()) {
        if (pinnedId === target.instanceId) {
          pinnedWindowInstances.delete(windowKey);
        }
      }

      const snapshot = saveAndEmit(next);
      return {
        ok: true as const,
        removedInstanceId: target.instanceId,
        removedOrigin: target.origin,
        remainingCount: snapshot.instances.length,
        requiresSignIn: snapshot.activeInstanceId === null,
        snapshot,
      };
    },

    getConnectorGrants(connectorId: ConnectorId): readonly string[] {
      return getConnectorInstanceGrants(
        opts.registryStore.getState(),
        connectorId,
      );
    },

    /**
     * Applies AI app connector access grants only after confirmed connector success.
     * If applying fails, retains previous grants unchanged and returns `{ ok: false, error, grants }`.
     */
    async setConnectorGrants(
      connectorId: ConnectorId,
      instanceIds: readonly string[],
    ) {
      const current = opts.registryStore.getState();
      const previousGrants = getConnectorInstanceGrants(current, connectorId);
      const candidate = setConnectorInstanceGrants(
        current,
        connectorId,
        instanceIds,
      );
      const targetIds = getConnectorInstanceGrants(candidate, connectorId);
      const targetInstances = targetIds.map((id) =>
        requireInstance(candidate, id),
      );

      if (opts.onApplyConnectorGrants) {
        const applied = await opts.onApplyConnectorGrants(
          connectorId,
          targetInstances,
        );
        if (!applied.ok) {
          return {
            ok: false as const,
            connectorId,
            error: applied.error ?? "Failed to update AI app access",
            grants: previousGrants,
          };
        }
      }

      const snapshot = saveAndEmit(candidate);
      return {
        ok: true as const,
        connectorId,
        grants: targetIds,
        snapshot,
      };
    },

    isAiAccessAllowed(connectorId: ConnectorId, instanceId: string): boolean {
      return hasConnectorGrant(
        opts.registryStore.getState(),
        connectorId,
        instanceId,
        { requireConnected: true },
      );
    },

    listFolders(instanceId: string): InstanceFolderSummary[] {
      const target = requireInstance(opts.registryStore.getState(), instanceId);
      return folderSummariesForInstance(target);
    },

    addFolderForInstance(
      instanceId: string,
      pickedPath: string,
      remoteFolderId?: string | null,
    ) {
      const target = requireInstance(opts.registryStore.getState(), instanceId);
      const folderId = `fld_${randomUUID().replace(/-/g, "").slice(0, 12)}`;
      const displayName = basename(pickedPath) || "Synced Folder";
      try {
        const record = opts.syncStore.addFolder({
          folderId,
          instanceId: target.instanceId,
          instanceOrigin: target.origin,
          remoteFolderId: remoteFolderId ?? null,
          rootPath: pickedPath,
          displayName,
          createdAt: now(),
        });
        emitChange();
        return { ok: true as const, folder: record };
      } catch (err) {
        if (err instanceof FolderPathOverlapError) {
          return {
            ok: false as const,
            code: err.code,
            error: err.message,
            existingOrigin: err.existingOrigin,
            existingPath: err.existingPath,
            existingFolderId: err.existingFolderId,
          };
        }
        throw err;
      }
    },

    async removeFolderForInstance(instanceId: string, folderId: string) {
      const target = requireInstance(opts.registryStore.getState(), instanceId);
      await opts.onInstanceFolderAction?.("remove", target, folderId);
      opts.syncStore.removeFolder(target.origin, folderId);
      emitChange();
      return { ok: true as const, instanceId, folderId };
    },

    async pauseFolderForInstance(instanceId: string, folderId: string) {
      const target = requireInstance(opts.registryStore.getState(), instanceId);
      opts.syncStore.setFolderPaused(target.origin, folderId, true);
      await opts.onInstanceFolderAction?.("pause", target, folderId);
      emitChange();
      return { ok: true as const, instanceId, folderId, paused: true };
    },

    async resumeFolderForInstance(instanceId: string, folderId: string) {
      const target = requireInstance(opts.registryStore.getState(), instanceId);
      opts.syncStore.setFolderPaused(target.origin, folderId, false);
      await opts.onInstanceFolderAction?.("resume", target, folderId);
      emitChange();
      return { ok: true as const, instanceId, folderId, paused: false };
    },

    async retryFolderForInstance(instanceId: string, folderId: string) {
      const target = requireInstance(opts.registryStore.getState(), instanceId);
      const result = await opts.onInstanceFolderAction?.(
        "retry",
        target,
        folderId,
      );
      emitChange();
      return {
        ok: true as const,
        instanceId,
        folderId,
        origin: target.origin,
        ...(result && typeof result === "object" ? result : {}),
      };
    },

    getPendingChangesCount(instanceId: string): number {
      const target = requireInstance(opts.registryStore.getState(), instanceId);
      return getPendingChangesCount(target);
    },

    /**
     * Builds per-host helper and folder status entries for the macOS Menu Bar
     * and Windows System Tray (#4283 DoR).
     */
    getTrayInstancesStatus(): TrayInstanceStatus[] {
      const state = opts.registryStore.getState();
      return state.instances.map((inst) => {
        const folders = opts.syncStore.listFolders(inst.origin);
        const pausedFolderCount = folders.filter((f) => f.paused).length;
        const syncedFolderCount = folders.filter((f) => !f.paused).length;
        const helperStatus =
          opts.getHelperStatus?.(inst) ??
          (inst.status === "connected"
            ? "connected"
            : inst.status === "paused"
              ? "paused"
              : "offline");
        return {
          instanceId: inst.instanceId,
          origin: inst.origin,
          host: new URL(inst.origin).host,
          label: inst.label,
          connectionStatus: inst.status,
          helperStatus,
          folderCount: folders.length,
          syncedFolderCount,
          pausedFolderCount,
          pendingChangesCount: getPendingChangesCount(inst),
          isActive: inst.instanceId === state.activeInstanceId,
        };
      });
    },
  };
}

export { PendingChangesError };
export type MultiInstanceCoordinator = ReturnType<
  typeof createMultiInstanceCoordinator
>;
