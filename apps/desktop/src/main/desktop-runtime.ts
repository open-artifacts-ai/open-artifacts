import { createHash, randomUUID } from "node:crypto";
import { lstatSync, realpathSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import type { ConnectorAction } from "@oa/desktop-core";
import {
  CONNECTOR_DOCS_URLS,
  type ConnectorDocsId,
  type ConnectorId,
  type DesktopAuthIssue,
  type DesktopSettingsSection,
  type HardenedWebPreferences,
  type InstanceRecord,
  isDesktopFocusAttempt,
  isDesktopFocusLink,
  normalizeInstanceOrigin,
  OAuthOriginMismatchError,
  originTokenKey,
  parseDesktopHandoffLink,
  partitionForInstanceOrigin,
  type QuickCapturePayload,
  resolveWorkspaceLink,
  updateInstanceStatus,
} from "@oa/desktop-core";
import {
  createFolderSyncEngine,
  createHttpRemoteSyncClient,
  describeSkip,
  diskIdentity,
  FOLDER_UNAVAILABLE,
  type FolderArtifact,
  FolderPathOverlapError,
  type FolderSyncEngine,
  type FolderSyncEngineOptions,
  type FolderSyncSnapshot,
  type FolderSyncStatus,
  openSyncStateStore,
  type RemoteSyncClient,
  type SyncStateStore,
  scanSyncedFolder,
} from "@oa/local-sync";
import {
  CONTEXT_BOOTSTRAP_FLAG,
  ONBOARDING_DESKTOP_FIRST_FLAG,
  ONBOARDING_WIZARD_V1_FLAG,
  type OnboardingEvent,
  OnboardingEventSchema,
  R,
} from "@oa/shared";
import {
  EMPTY_LIVE_AGENTS,
  type LiveAgentsSnapshot,
  sameLiveAgentsSnapshot,
} from "../live-agents.ts";
import type { QuitDecisionAction } from "../preload/chrome-bridge.ts";
import { SignInError } from "../sign-in.ts";
import {
  type DesktopSignupTarget,
  getDesktopSignupTarget,
  isTrustedProvisionedInstanceOrigin,
} from "../signup-origin.ts";
import {
  compareArtifactUrls,
  matchArtifactTabs,
} from "./artifact-tab-match.ts";
import type {
  ConnectConnectorResult,
  DetectedConnector,
} from "./connector-executor.ts";
import type { RestartConnectorAppResult } from "./connector-restart.ts";
import {
  type FeedHost,
  newDocument,
  startDesktopFeed,
} from "./desktop-feed.ts";
import type { SettingsDiagnosticsContext } from "./desktop-settings.ts";
import {
  createMultiInstanceCoordinator,
  type InstanceRegistryStore,
  type MultiInstanceCoordinator,
} from "./instance-registry.ts";
import type { SettingsAction } from "./ipc-router.ts";
import {
  type EncryptedTokenStore,
  type IpcMainAdapter,
  type OpenDialogAdapter,
  registerDesktopIpc,
  type SafeStorageAdapter,
} from "./ipc-router.ts";
import {
  createFilePendingReceiptStore,
  createMemoryBootstrapController,
  type MemoryBootstrapControllerOptions,
  type PendingReceiptStore,
} from "./memory-bootstrap.ts";
import {
  type DesktopWebSessionCookie,
  parseDesktopWebSessionCookie,
} from "./oauth-loopback.ts";
import { connectorAttempts, connectorFailure } from "./onboarding-events.ts";
import type { SettingsScopeResult } from "./page-commands.ts";
import { listQuickCaptureFolders, saveQuickCapture } from "./quick-capture.ts";
import {
  createTabManager,
  type DesktopTabSummary,
  type QuitGuardDecision,
  type TabManager,
  type WebContentsViewAdapter,
} from "./tab-manager.ts";
import {
  buildTrayMenuModel,
  type TrayMenuItem,
  type TrayMenuState,
  type TraySyncStatus,
} from "./tray-menu.ts";
import { machineForOrigin, type WorkspaceBus } from "./workspace-bus.ts";
import { workspaceFiles } from "./workspace-files.ts";
import {
  isWorkspaceDocument,
  registerWorkspaceIpc,
  type WorkspaceContents,
  workspaceFolder,
} from "./workspace-ipc.ts";

export const TITLEBAR_HEIGHT_PX = 40;

export interface ContentBounds {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

export interface HostWebContentsViewAdapter extends WebContentsViewAdapter {
  workspaceContents?: WorkspaceContents;
  openPresenter?(url: string): Promise<void>;
  command?(
    action: string,
    query?: string,
  ): Promise<SettingsScopeResult | undefined>;
  setHistoryState?(back: boolean, forward: boolean): void;
  cancelSwipe?(): void;
  notifyWorkspace?(
    dispatch: (
      payload: unknown,
      frame: WorkspaceContents["mainFrame"],
    ) => Promise<unknown>,
  ): Promise<void>;
  ensureWorkspaceReady?(
    dispatch: (
      payload: unknown,
      frame: WorkspaceContents["mainFrame"],
    ) => Promise<unknown>,
  ): Promise<void>;
  invalidate?(): void;
  captureBackdrop?(): Promise<string | undefined>;
  onReady?(handler: () => void): void;
  setBounds(bounds: ContentBounds): void;
  setVisible(visible: boolean): void;
}

export interface DesktopWindowHost {
  /** The dashboard's Appearance choice. Main applies it to native theming. */
  setTheme?(preference: import("@oa/desktop-core").ThemePreference): void;
  settingsSlot?(
    sender: unknown,
    rect: import("@oa/desktop-core").SettingsSlot | null,
  ): void;
  updateHistory?(back: boolean, forward: boolean): void;
  onWheelHistoryCommit?(direction: "back" | "forward"): void;
  canAcceptIframeKey?(direction: "back" | "forward"): boolean;
  minimize(): void;
  maximize(): void;
  close(): void;
  focus(): void;
  focusActiveTab?(): void;
  showLinkNotice?(
    reason: "invalid" | "mismatch" | "handoff_blocked" | "handoff_failed",
  ): void;
  /**
   * #5851: Explicit user confirmation before redeeming an `open-artifacts://handoff`
   * deep link for an origin that is not already saved or enrolled on this machine.
   * Must clearly display the exact `origin` and default to Cancel.
   */
  confirmHandoffOrigin?(origin: string): Promise<boolean>;
  getContentBounds(): { width: number; height: number };
  sendToChrome(
    channel: "app:quit-guard" | "app:state-changed",
    payload: unknown,
  ): void;
}

export interface DesktopShellHost {
  openExternal(url: string): void;
  showItemInFolder(fullPath: string): void;
}

export interface DesktopAppHost {
  quitNow(): void;
  restartToUpdate(): Promise<unknown>;
  updateState?: () => { status: string };
  checkUpdates?: () => Promise<unknown>;
}

export interface DesktopTrayHost {
  updateMenu(items: readonly TrayMenuItem[], state: TrayMenuState): void;
}

export interface InstanceConfigStore {
  getInstanceOrigin(): string | null;
  setInstanceOrigin(origin: string): void;
  clearInstanceOrigin?(): void;
}

export interface DesktopFolderSummary {
  readonly id: string;
  readonly name: string;
  readonly localPath: string;
  readonly syncedCount: number;
  readonly hasCompletedScan: boolean;
  readonly status: "synced" | "syncing" | "paused" | "error";
  readonly errorMessage?: string;
  readonly serverUnreachable?: boolean;
  readonly queuedEditCount?: number;
  readonly nextRetryAt?: number | null;
  readonly syncOff?: boolean;
  readonly artifacts?: FolderArtifact[];
  readonly skippedFiles: ReadonlyArray<{
    readonly path: string;
    readonly reason: string;
  }>;
}

export interface DesktopRuntimeOptions {
  homeDir?: string;
  onSyncStatus?(status: FolderSyncStatus | "stopped"): void;
  notice?(message: string): void;
  tabSession?: ReturnType<typeof import("./tab-session.ts").tabSession>;
  homeUrl: string;
  signupTarget?: DesktopSignupTarget;
  reportFeedFailure?: FeedHost["report"];
  notify?: FeedHost["notify"];
  notification?(
    test: boolean,
  ): "unknown" | "unavailable" | "failed" | "requested";
  settings?: (
    action: Exclude<SettingsAction, "restart">,
    context?: SettingsDiagnosticsContext,
  ) => Promise<unknown>;
  readAgentCount?: (origin: string) => Promise<number>;
  readLiveAgents?: (origin: string) => Promise<LiveAgentsSnapshot>;
  allowedInstanceOrigins: readonly string[];
  allowDevHttp?: boolean;
  localPreviewOrigin?: string;
  syncDbPath: string;
  platform?: NodeJS.Platform;
  ipcMain: IpcMainAdapter;
  expectedSender?: unknown;
  windowHost: DesktopWindowHost;
  createView: (prefs: HardenedWebPreferences) => HostWebContentsViewAdapter;
  dialog: OpenDialogAdapter;
  safeStorage: SafeStorageAdapter;
  tokenStore: EncryptedTokenStore;
  tokenKey?: string;
  instanceConfigStore?: InstanceConfigStore;
  shell: DesktopShellHost;
  appHost: DesktopAppHost;
  trayHost?: DesktopTrayHost;
  busSupervisor?: WorkspaceBus;
  /** #5309: optional Desktop local stdio MCP relay manager; torn down on sign-out, instance removal, and quit. */
  localStdioRelay?: {
    shutdownInstance(origin: string): Promise<void>;
    shutdownAll(): Promise<void>;
  };
  revokeSession?: (
    origin: string,
    tokenId: string,
    token: string,
  ) => Promise<void>;
  signInRunner: (instanceOrigin: string) => Promise<{
    sessionToken: string;
    tokenId?: string;
    busMachine?: unknown;
    instanceOrigin: string;
    webSessionCookie?: DesktopWebSessionCookie;
  }>;
  reopenSignIn?: () => Promise<boolean> | boolean;
  cancelSignIn?: () => Promise<void> | void;
  hasWebSession?: (instanceOrigin: string) => Promise<boolean>;
  onInstallSessionCookie?: (
    instanceOrigin: string,
    cookie: DesktopWebSessionCookie,
  ) => Promise<void> | void;
  onClearSessionCookies?: (instanceOrigin: string) => Promise<void> | void;
  guidedApps?: () => readonly { id: string; detected: boolean }[];
  detectConnectorsFn: (
    refresh?: boolean,
  ) => Promise<readonly DetectedConnector[]>;
  copyConnectorFn?: (origin: string, id?: ConnectorId) => void;
  disconnectConnectorFn?: (id: ConnectorId) => Promise<ConnectConnectorResult>;
  connectConnectorFn: (
    id: ConnectorId,
    action?: ConnectorAction,
  ) => Promise<ConnectConnectorResult>;
  /**
   * Quits and reopens an AI app so it loads its new config. Only ever called
   * for an explicit click in the chrome. Without it the request is refused and
   * the screen asks the person to restart the app.
   */
  restartConnectorAppFn?: (
    id: ConnectorId,
  ) => Promise<RestartConnectorAppResult>;
  /** Optional clipboard capture reader invoked when Quick Capture opens. */
  readClipboardCapture?: () => QuickCapturePayload | null;
  flushDirtyTabs?: (dirtyTabs: readonly DesktopTabSummary[]) => Promise<void>;
  /**
   * Optional static override for Quonfig `desktop.local_sync`. When omitted,
   * the runtime queries `GET <instanceOrigin>/api/v1/me` with the stored Bearer
   * PAT and fails closed (`false`) unless `flags["desktop.local_sync"] === true`.
   */
  localSyncEnabled?: boolean;
  /** Optional custom async resolver for `desktop.local_sync`. */
  resolveLocalSyncEnabled?: (args: {
    instanceOrigin: string;
    token: string;
  }) => Promise<boolean>;
  /**
   * Optional static override for `#5643` (`memory.enabled` + `onboarding.context_bootstrap`).
   * When omitted, fails closed (`false`) until `/api/v1/me` confirms both flags.
   */
  contextBootstrapEnabled?: boolean;
  /** Optional static override for `agents.hosted_ai` memory distillation availability. */
  memoryDistillEnabled?: boolean;
  /** Optional static override for whether the active workspace is hosted (`HOSTED=1`). */
  workspaceHosted?: boolean;
  /** Optional overrides for local-scan filesystem root/env/functions (used in tests). */
  memoryBootstrapHome?: string;
  memoryBootstrapEnv?: Record<string, string | undefined>;
  memoryReceiptStore?: PendingReceiptStore;
  scanMemoriesFn?: MemoryBootstrapControllerOptions["scanMemoriesFn"];
  detectSourcesFn?: MemoryBootstrapControllerOptions["detectSourcesFn"];
  /** Optional injected RemoteSyncClient (defaults to `createHttpRemoteSyncClient`). */
  remoteSyncClient?: RemoteSyncClient;
  /** Optional tuning/watcher overrides for `createFolderSyncEngine`. */
  syncEngineOptions?: Pick<
    FolderSyncEngineOptions,
    | "debounceMs"
    | "pollIntervalMs"
    | "remotePollIntervalMs"
    | "baseRetryMs"
    | "maxRetryMs"
    | "watchFn"
    | "now"
  >;
  /** Optional fetch implementation for runtime flag checks and HTTP sync client. */
  fetchFn?: typeof fetch;
  /** Optional multi-instance coordinator (#4283). */
  instanceCoordinator?: MultiInstanceCoordinator;
  /** Optional registry store used to create a coordinator sharing this runtime's syncStore (#4283). */
  instanceRegistryStore?: InstanceRegistryStore;
  /** Optional partition-cleanup hook invoked when an instance is removed (#4283). */
  onClearInstancePartitionData?: (
    origin: string,
    partition: `persist:oa-${string}`,
  ) => Promise<void> | void;
  /** Optional cookie-cleanup hook invoked when an instance signs out (#4283). */
  onClearInstanceCookies?: (
    origin: string,
    partition: `persist:oa-${string}`,
  ) => Promise<void> | void;
  /** Optional hook to open a dedicated secondary BrowserWindow for an instance (#4283). */
  onOpenInstanceWindow?: (
    instance: InstanceRecord,
    partition: `persist:oa-${string}`,
  ) => Promise<unknown> | unknown;
  /** Optional hook to close secondary windows bound to an instance on sign-out/removal (#4283). */
  onCloseInstanceWindows?: (instanceId: string) => Promise<void> | void;
  /** Optional hook to apply AI app connector grants across instances (#4283). */
  onApplyConnectorGrants?: (
    connectorId: ConnectorId,
    targetInstances: readonly InstanceRecord[],
    allInstances: readonly InstanceRecord[],
  ) => Promise<{ ok: boolean; error?: string }>;
  /**
   * Interval in ms between periodic `desktop.local_sync` re-checks while signed in
   * (supports runtime kill-switch enforcement and offline-start recovery). Defaults
   * to `DEFAULT_FLAG_POLL_INTERVAL_MS` (5 minutes); set to `0` to disable polling.
   */
  flagPollIntervalMs?: number;
}

export interface DesktopRuntime {
  connectorSession(): AbortSignal | null;
  connectionQuery(
    origin: string,
    start?: { client: ConnectorId; attempt: string },
    prove?: boolean,
  ): Promise<unknown>;
  readonly tabManager: TabManager;
  readonly syncStore: SyncStateStore;
  start(): void;
  stop(): void;
  handleWindowResize(): void;
  navigateHistory(direction: "back" | "forward"): boolean;
  cancelSwipe?(): void;
  handleWorkspaceLink(link: string): void;
  openFile(path: string): void;
  command(action: string): Promise<void>;
  isWorkspace(contents: WorkspaceContents): boolean;
  closeTab(id: string): Promise<boolean>;
  handleCloseAttempt(): Promise<QuitGuardDecision>;
  handleTrayAction(itemId: string): Promise<void>;
  openQuickCapture(): Promise<{
    ok: boolean;
    clipboardPreview: QuickCapturePayload | null;
  }>;
  quickSave(payload: QuickCapturePayload): Promise<unknown>;
  refreshTrayMenu(): void;
  pollFeed(): void;
}

const DEFAULT_TOKEN_KEY = "session_token";
const DESKTOP_LOCAL_SYNC_FLAG = "desktop.local_sync";
const FLAG_FETCH_TIMEOUT_MS = 10_000;
// Enrollment and registration can include a cold workspace start and a
// database write. Each local MCP probe has its own deadline and retry.
const CONNECTOR_SETUP_TIMEOUT_MS = 15_000;
const CONNECTOR_POLL_TIMEOUT_MS = 5_000;
export const DEFAULT_FLAG_POLL_INTERVAL_MS = 5 * 60_000;

type LocalSyncFlagState = "on" | "off" | "unknown";

type DesktopFlags = {
  sync: LocalSyncFlagState;
  onboarding?: boolean;
  desktopFirst?: boolean;
  wizardV1?: boolean;
  wizardResumeStep4?: boolean;
  contextBootstrap?: boolean;
  memoryDistill?: boolean;
  hosted?: boolean;
};

async function fetchDesktopFlags(
  instanceOrigin: string,
  token: string,
  fetchImpl: typeof fetch = fetch,
): Promise<DesktopFlags> {
  const controller = new AbortController();
  const timer = setTimeout(
    () => controller.abort("timeout"),
    FLAG_FETCH_TIMEOUT_MS,
  );
  try {
    const res = await fetchImpl(new URL("/api/v1/me", instanceOrigin).href, {
      method: "GET",
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: "application/json",
      },
      redirect: "error",
      signal: controller.signal,
    });
    if (res.status === 401 || res.status === 403) {
      return {
        sync: "off",
        desktopFirst: false,
        wizardV1: false,
        wizardResumeStep4: false,
        contextBootstrap: false,
        memoryDistill: false,
        hosted: false,
      };
    }
    if (!res.ok) return { sync: "unknown" };
    const body = (await res.json()) as {
      flags?: Record<string, unknown>;
      instance?: { hosted?: boolean };
      user?: { role?: string };
      auth?: { readOnly?: boolean };
      canConnect?: boolean;
    };
    const hosted = body?.instance?.hosted === true;
    const contextBootstrap =
      body?.flags?.["memory.enabled"] === true &&
      body?.flags?.[CONTEXT_BOOTSTRAP_FLAG] === true &&
      body?.canConnect !== false &&
      body?.user?.role !== "guest" &&
      body?.auth?.readOnly !== true;
    const memoryDistill =
      contextBootstrap && body?.flags?.["agents.hosted_ai"] === true;
    const wizardV1 = body?.flags?.[ONBOARDING_WIZARD_V1_FLAG] === true;
    let wizardResumeStep4 = false;
    if (
      wizardV1 &&
      body?.user?.role !== "guest" &&
      body?.auth?.readOnly !== true
    ) {
      try {
        const wizRes = await fetchImpl(
          new URL("/api/v1/onboarding/wizard", instanceOrigin).href,
          {
            method: "GET",
            headers: {
              Authorization: `Bearer ${token}`,
              Accept: "application/json",
            },
            redirect: "error",
            signal: controller.signal,
          },
        );
        if (wizRes.ok) {
          const wizBody = (await wizRes.json()) as {
            shouldShow?: unknown;
            currentStep?: unknown;
          };
          wizardResumeStep4 =
            wizBody?.shouldShow === true && wizBody?.currentStep === 4;
        }
      } catch {
        // Fail closed to workspace on transient error; never trap returning users in Step 4.
        wizardResumeStep4 = false;
      }
    }
    return {
      sync: body?.flags?.[DESKTOP_LOCAL_SYNC_FLAG] === true ? "on" : "off",
      desktopFirst: body?.flags?.[ONBOARDING_DESKTOP_FIRST_FLAG] === true,
      wizardV1,
      wizardResumeStep4,
      onboarding:
        hosted && body?.user?.role !== "guest" && body?.auth?.readOnly !== true,
      contextBootstrap,
      memoryDistill,
      hosted,
    };
  } catch {
    return { sync: "unknown" };
  } finally {
    clearTimeout(timer);
  }
}

function canonicalOrRaw(pathValue: string): string {
  try {
    return realpathSync.native(pathValue);
  } catch {
    return pathValue;
  }
}

/**
 * Computes the flush `WebContentsView` content bounds positioned directly beneath
 * the native 40px Desktop titlebar.
 */
export function computeContentViewBounds(windowSize: {
  width: number;
  height: number;
}): ContentBounds {
  return {
    x: 0,
    y: TITLEBAR_HEIGHT_PX,
    width: Math.max(0, Math.floor(windowSize.width)),
    height: Math.max(0, Math.floor(windowSize.height - TITLEBAR_HEIGHT_PX)),
  };
}

/**
 * Orchestrates the Electron main-process runtime: strict multi-tab `WebContentsView`
 * bounds/visibility + partition isolation, signed IPC dispatch with optional `expectedSender`,
 * `safeStorage` auth token storage + persistent custom instance origin, `@oa/local-sync`
 * SQLite folder state & resilient safety scans, connector actions, bundled `oa-bus`
 * supervision, tray menu actions, idempotent shutdown, and the 3-second unsaved Quit Guard.
 */
export function createDesktopRuntime(
  opts: DesktopRuntimeOptions,
): DesktopRuntime {
  const tokenKey = opts.tokenKey ?? DEFAULT_TOKEN_KEY;
  const platform = opts.platform ?? process.platform;
  const syncStore = openSyncStateStore(opts.syncDbPath);
  const viewsByTabId = new Map<string, HostWebContentsViewAdapter>();
  const folderScanCache = new Map<
    string,
    {
      syncedCount: number;
      skippedFiles: Array<{ path: string; reason: string }>;
      error?: string;
    }
  >();

  const defaultOrigin = normalizeInstanceOrigin(opts.homeUrl, {
    allowDevHttp: opts.allowDevHttp,
  });
  let currentInstanceOrigin = defaultOrigin;
  let initialHomeUrl = opts.homeUrl;

  // Home needs the new origin before it can verify a browser hand-off.
  // Keep the durable workspace unchanged until that navigation settles.
  type PendingHome = {
    origin: string;
    installed: boolean;
    discard?: () => void;
  };
  let pendingHome: PendingHome | undefined;

  let coordinatorReady = false;
  const instanceCoordinator =
    opts.instanceCoordinator ??
    (opts.instanceRegistryStore
      ? createMultiInstanceCoordinator({
          registryStore: opts.instanceRegistryStore,
          tokenStore: opts.tokenStore,
          safeStorage: opts.safeStorage,
          syncStore,
          allowDevHttp: opts.allowDevHttp,
          legacyTokenKey: tokenKey,
          onClearPartitionData: opts.onClearInstancePartitionData,
          onClearSessionCookies:
            opts.onClearInstanceCookies ?? opts.onClearSessionCookies,
          onRevokeRemoteSession: opts.revokeSession,
          onOpenInstanceWindow: opts.onOpenInstanceWindow,
          onClearInstanceTabs: (instanceId) => {
            const inst = instanceCoordinator?.getInstance(instanceId);
            if (!inst || inst.origin === currentInstanceOrigin) {
              opts.tabSession?.clear();
            }
          },
          getExtraPendingChanges: (_instanceId, origin) => {
            if (
              !coordinatorReady ||
              !signedIn ||
              origin !== currentInstanceOrigin
            )
              return 0;
            return tabManager
              .listTabs()
              .filter(
                (t) =>
                  t.dirty &&
                  t.zone === "server" &&
                  URL.parse(t.url)?.origin === origin,
              ).length;
          },
          getHelperStatus: (inst) => {
            if (inst.status === "paused") return "paused";
            if (inst.status !== "connected") return "offline";
            if (inst.origin === currentInstanceOrigin && opts.busSupervisor) {
              const st = opts.busSupervisor.getStatus();
              if (st.state === "running" && st.hubConnected !== false) {
                return "connected";
              }
              if (st.state === "starting") {
                return "starting";
              }
              if (st.state === "error") return "error";
              return "offline";
            }
            return "connected";
          },
          onApplyConnectorGrants: async (connectorId, targetInstances) => {
            const allInstances =
              opts.instanceRegistryStore?.getState().instances ?? [];
            if (opts.onApplyConnectorGrants) {
              return opts.onApplyConnectorGrants(
                connectorId,
                targetInstances,
                allInstances,
              );
            }
            const wantsCurrent = targetInstances.some(
              (i) => i.origin === currentInstanceOrigin,
            );
            if (wantsCurrent) {
              const res = await opts.connectConnectorFn(connectorId);
              if (!res.ok) {
                return {
                  ok: false,
                  error: res.error || "Could not update AI app access.",
                };
              }
              return { ok: true };
            }
            if (targetInstances.length === 0 && opts.disconnectConnectorFn) {
              const res = await opts.disconnectConnectorFn(connectorId);
              if (!res.ok) {
                return {
                  ok: false,
                  error: res.error || "Could not update AI app access.",
                };
              }
            }
            return { ok: true };
          },
          onInstanceFolderAction: async (action, instance, folderId) => {
            const engine =
              liveSyncEngine !== null &&
              liveSyncActiveOrigin === instance.origin
                ? liveSyncEngine
                : null;
            if (action === "pause") {
              if (engine) {
                engine.pauseFolder(folderId);
              }
              syncOfflineState();
              notifyStateChanged();
              return;
            }
            if (action === "resume") {
              if (engine) {
                await engine.resumeFolder(folderId);
              } else if (
                instance.origin === currentInstanceOrigin &&
                signedIn &&
                opts.localSyncEnabled !== false
              ) {
                pendingRetryFolderIds.add(folderId);
                ensureFlagPollTimer();
                void startOrRefreshLiveSync();
              }
              notifyStateChanged();
              return;
            }
            if (action === "remove") {
              pendingDocs.delete(folderId);
              pendingRetryFolderIds.delete(folderId);
              if (engine) {
                engine.stopFolder(folderId);
              }
              folderSnapshots.delete(folderId);
              folderScanCache.delete(folderId);
              syncOfflineState();
              notifyStateChanged();
              return;
            }
            if (action === "retry") {
              const rec = syncStore.getFolder(instance.origin, folderId);
              if (rec) {
                scanAndCacheFolderSafe(rec.folderId, rec.rootPath);
              }
              if (engine && rec && !rec.paused) {
                if (engine.getSnapshot(folderId)) {
                  await engine.syncNow(folderId);
                } else {
                  await engine.startFolder(folderId);
                }
              } else if (
                instance.origin === currentInstanceOrigin &&
                signedIn &&
                opts.localSyncEnabled !== false
              ) {
                pendingRetryFolderIds.add(folderId);
                ensureFlagPollTimer();
                void startOrRefreshLiveSync();
              }
              notifyStateChanged();
              return { retried: true };
            }
          },
          onStateChanged: () => {
            if (!coordinatorReady || stopped) return;
            refreshTrayMenu();
            opts.windowHost.sendToChrome("app:state-changed", {});
          },
        })
      : undefined);

  const persistedOrigin =
    opts.instanceRegistryStore?.getInstanceOrigin() ??
    (instanceCoordinator
      ? (() => {
          const snap = instanceCoordinator.list();
          return (
            snap.instances.find((i) => i.instanceId === snap.activeInstanceId)
              ?.origin ?? null
          );
        })()
      : null) ??
    opts.instanceConfigStore?.getInstanceOrigin();
  if (persistedOrigin) {
    try {
      const normalizedPersisted = normalizeInstanceOrigin(persistedOrigin, {
        allowDevHttp: opts.allowDevHttp,
      });
      currentInstanceOrigin = normalizedPersisted;
      if (normalizedPersisted !== defaultOrigin) {
        initialHomeUrl = `${normalizedPersisted}/`;
      }
    } catch {
      // Ignore corrupt persisted origin fail-closed.
    }
  }

  const getAllowedInstanceOrigins = (): readonly string[] => {
    const set = new Set<string>(opts.allowedInstanceOrigins);
    set.add(currentInstanceOrigin);
    if (pendingHome) set.add(pendingHome.origin);
    if (instanceCoordinator) {
      for (const inst of instanceCoordinator.list().instances) {
        set.add(inst.origin);
      }
    }
    return [...set];
  };

  // The native child sits above the entire renderer, including Sign In.
  let viewVisible = false;
  let settingsOwner: HostWebContentsViewAdapter | undefined;
  let signedIn = false;
  let authIssue: DesktopAuthIssue | undefined;
  let offline = false;
  let feed: ReturnType<typeof startDesktopFeed> | undefined;
  function show(screen: string, folderId?: string) {
    opts.windowHost.focus();
    opts.windowHost.sendToChrome("app:state-changed", { screen, folderId });
  }
  let artifactOpenGeneration = 0;
  function showArtifact(url: string, title: string) {
    const origin = signedInOrigin();
    const parsed = URL.parse(url);
    if (
      !origin ||
      !parsed ||
      parsed.origin !== origin ||
      parsed.username ||
      parsed.password
    )
      return;
    const openGen = ++artifactOpenGeneration;
    const targetUrl = parsed.href;
    const activeTabId = tabManager.getTabBarSnapshot().activeTabId;
    const match = matchArtifactTabs(
      wrappedTabManager.listTabs(),
      targetUrl,
      activeTabId,
    );
    if (match.exact) {
      wrappedTabManager.activateTab(match.exact.id);
      sendTabs();
      show("workspace");
      return;
    }
    if (match.sameArtifact.length === 0) {
      openWorkspaceTab(targetUrl, title);
      show("workspace");
      return;
    }
    const needsAsync = match.sameArtifact.some(({ tab, sameVersion }) => {
      const view = viewsByTabId.get(tab.id);
      return (
        (!tab.dirty && !!view?.blocksClose) ||
        (sameVersion && !tab.loadFailed && !!view?.navigateInPage)
      );
    });
    if (!needsAsync) {
      const clean = match.sameArtifact.find(({ tab }) => !tab.dirty);
      if (clean && wrappedTabManager.navigateTab(clean.tab.id, targetUrl)) {
        sendTabs();
        show("workspace");
        return;
      }
      openWorkspaceTab(targetUrl, title);
      show("workspace");
      return;
    }
    const generation = signInGeneration;
    const stillCurrent = () =>
      !stopped &&
      generation === signInGeneration &&
      openGen === artifactOpenGeneration &&
      signedInOrigin() === origin;
    void (async () => {
      const dirtyCandidates: Array<(typeof match.sameArtifact)[number]> = [];
      for (const candidate of match.sameArtifact) {
        if (!stillCurrent()) return;
        const live = wrappedTabManager
          .listTabs()
          .find((t) => t.id === candidate.tab.id);
        if (!live) continue;
        let dirty = live.dirty;
        if (!dirty) {
          const view = viewsByTabId.get(live.id);
          if (view?.blocksClose) {
            try {
              dirty = (await view.blocksClose(false)) !== false;
            } catch {
              dirty = true;
            }
          }
        }
        if (!stillCurrent()) return;
        const refreshed = wrappedTabManager
          .listTabs()
          .find((t) => t.id === live.id);
        if (!refreshed) continue;
        const cmp = compareArtifactUrls(refreshed.url, targetUrl);
        if (cmp.kind === "none") continue;
        if (cmp.kind === "exact" && !refreshed.loadFailed) {
          wrappedTabManager.activateTab(refreshed.id);
          sendTabs();
          show("workspace");
          return;
        }
        const sameVersion = cmp.kind === "exact" ? true : cmp.sameVersion;
        if (dirty || refreshed.dirty) {
          dirtyCandidates.push({ tab: refreshed, sameVersion });
          continue;
        }
        const view = viewsByTabId.get(refreshed.id);
        if (sameVersion && !refreshed.loadFailed && view?.navigateInPage) {
          const jumped = await wrappedTabManager.navigateTabInPage(
            refreshed.id,
            targetUrl,
            stillCurrent,
          );
          if (!stillCurrent()) return;
          if (jumped) {
            sendTabs();
            show("workspace");
            return;
          }
        }
        const beforeLoad = wrappedTabManager
          .listTabs()
          .find((t) => t.id === refreshed.id);
        if (!beforeLoad) continue;
        const cmpAfter = compareArtifactUrls(beforeLoad.url, targetUrl);
        if (cmpAfter.kind === "none") continue;
        if (cmpAfter.kind === "exact" && !beforeLoad.loadFailed) {
          wrappedTabManager.activateTab(beforeLoad.id);
          sendTabs();
          show("workspace");
          return;
        }
        if (beforeLoad.dirty) {
          dirtyCandidates.push({
            tab: beforeLoad,
            sameVersion:
              cmpAfter.kind === "exact" ? true : cmpAfter.sameVersion,
          });
          continue;
        }
        if (wrappedTabManager.navigateTab(beforeLoad.id, targetUrl)) {
          sendTabs();
          show("workspace");
          return;
        }
      }
      for (const candidate of dirtyCandidates) {
        if (!stillCurrent()) return;
        const live = wrappedTabManager
          .listTabs()
          .find((t) => t.id === candidate.tab.id);
        if (!live || live.loadFailed) continue;
        const cmp = compareArtifactUrls(live.url, targetUrl);
        if (cmp.kind === "none") continue;
        if (cmp.kind === "exact") {
          wrappedTabManager.activateTab(live.id);
          sendTabs();
          show("workspace");
          return;
        }
        if (!cmp.sameVersion) continue;
        if (!viewsByTabId.get(live.id)?.navigateInPage) continue;
        const jumped = await wrappedTabManager.navigateTabInPage(
          live.id,
          targetUrl,
          stillCurrent,
        );
        if (!stillCurrent()) return;
        if (jumped) {
          sendTabs();
          show("workspace");
          return;
        }
      }
      if (!stillCurrent()) return;
      openWorkspaceTab(targetUrl, title);
      show("workspace");
    })();
  }
  let pendingView: HostWebContentsViewAdapter | null = null;
  let stopped = false;
  let quitting = false;

  const signedInOrigin = () =>
    signedIn && !stopped ? currentInstanceOrigin : null;
  // The same origin may be signed into twice. Stop its running stdio
  // helper as soon as the session changes, even without another detect.
  let connectorController: AbortController | undefined;
  function connectorSession() {
    if (!signedInOrigin()) return null;
    connectorController ??= new AbortController();
    return connectorController.signal;
  }
  function cancelConnectorSession() {
    connectorController?.abort();
    connectorController = undefined;
  }
  function* workspaceContents() {
    for (const view of viewsByTabId.values()) {
      if (view.workspaceContents) yield view.workspaceContents;
    }
  }
  function notifyView(view: HostWebContentsViewAdapter) {
    const contents = view.workspaceContents;
    if (!contents || !isWorkspace(contents)) return;
    if (view.notifyWorkspace)
      void view.notifyWorkspace((payload, frame) =>
        dispatchWorkspace({ sender: contents, senderFrame: frame }, payload),
      );
    else contents.mainFrame.send("workspace:changed");
  }
  function notifySidebar() {
    for (const view of viewsByTabId.values()) notifyView(view);
  }
  let liveAgentsSnapshot: LiveAgentsSnapshot = EMPTY_LIVE_AGENTS;
  let connectedAppCount = 0;
  let rosterGeneration = 0;
  let rosterTimer: ReturnType<typeof setInterval> | undefined;
  function stopRoster() {
    rosterGeneration++;
    feed?.stop();
    feed = undefined;
    clearInterval(rosterTimer);
    liveAgentsSnapshot = EMPTY_LIVE_AGENTS;
    connectedAppCount = 0;
  }
  function startRoster(token: string) {
    stopRoster();
    if (opts.notify)
      feed = startDesktopFeed(
        currentInstanceOrigin,
        token,
        opts.fetchFn ?? fetch,
        {
          report: opts.reportFeedFailure,
          notify: opts.notify,
          changed: refreshTrayMenu,
          open: showArtifact,
        },
      );
    const readRoster = opts.readLiveAgents;
    const readCount = opts.readAgentCount;
    if (!readRoster && !readCount) return;
    const generation = rosterGeneration;
    const refresh = async () => {
      const next: LiveAgentsSnapshot = readRoster
        ? await readRoster(currentInstanceOrigin).catch(() => EMPTY_LIVE_AGENTS)
        : readCount
          ? {
              count: await readCount(currentInstanceOrigin).catch(() => 0),
              agents: [],
            }
          : EMPTY_LIVE_AGENTS;
      if (
        !signedInOrigin() ||
        generation !== rosterGeneration ||
        sameLiveAgentsSnapshot(liveAgentsSnapshot, next)
      )
        return;
      liveAgentsSnapshot = next;
      notifySidebar();
      opts.windowHost.sendToChrome("app:state-changed", {
        liveAgentCount: liveAgentsSnapshot.count,
        liveAgents: liveAgentsSnapshot.agents,
      });
    };
    void refresh();
    rosterTimer = setInterval(refresh, 30000);
    rosterTimer.unref();
  }

  const pendingDocs = new Map<string, Set<string>>();
  let syncDisabled = opts.localSyncEnabled === false;
  let desktopFirstOnboarding = false;
  let wizardOnboarding = false;
  let wizardResumeStep4 = false;
  let contextBootstrapFlag = false;
  let memoryDistillFlag = false;
  let workspaceHostedFlag = false;
  const folderSnapshots = new Map<string, FolderSyncSnapshot>();
  let liveSyncEngine: FolderSyncEngine | null = null;
  let liveSyncActiveOrigin: string | null = null;
  let flagCheckGeneration = 0;
  let liveSyncEngineGeneration = 0;
  const pendingRetryFolderIds = new Set<string>();
  let flagPollTimer: ReturnType<typeof setInterval> | null = null;
  const flagPollIntervalMs =
    opts.flagPollIntervalMs ?? DEFAULT_FLAG_POLL_INTERVAL_MS;

  const readTokenBlob = (
    origin: string = currentInstanceOrigin,
  ): Buffer | null => {
    let normalized: string;
    try {
      normalized = normalizeInstanceOrigin(origin, {
        allowDevHttp: opts.allowDevHttp,
      });
    } catch {
      return null;
    }
    if (instanceCoordinator) {
      const inst = instanceCoordinator.getInstanceByOrigin(normalized);
      return inst ? instanceCoordinator.getTokenBlob(inst.instanceId) : null;
    }
    return normalized === currentInstanceOrigin
      ? opts.tokenStore.get(tokenKey)
      : null;
  };

  // Bind offline access to this saved sign-in, even across a cold launch.
  // Never send a token, local path or Yjs binary to the renderer.
  const cacheSession = () => {
    if (!signedIn || stopped || opts.localSyncEnabled === false) return null;
    const encrypted = readTokenBlob(currentInstanceOrigin);
    return encrypted
      ? createHash("sha256").update(encrypted).digest("hex")
      : null;
  };

  const storedSession = async (origin: string) => {
    try {
      const normalized = normalizeInstanceOrigin(origin, {
        allowDevHttp: opts.allowDevHttp,
      });
      const encrypted = readTokenBlob(normalized);
      if (!encrypted) return null;
      if (!(await opts.safeStorage.isEncryptionAvailable())) return null;
      const plain = (await opts.safeStorage.decryptString(encrypted)).trim();
      if (!plain) return null;
      // Previous releases encrypted just the PAT. Never accept an origin-less
      // token for any origin other than the exact single persisted origin.
      if (!plain.startsWith("{")) {
        const singleLegacyOrigin = instanceCoordinator
          ? (() => {
              const list = instanceCoordinator.list().instances;
              return list.length === 1 && list[0]?.origin === normalized
                ? list[0].origin
                : null;
            })()
          : (opts.instanceConfigStore?.getInstanceOrigin() ??
            currentInstanceOrigin);
        if (singleLegacyOrigin !== normalized) return null;
        return { token: plain, tokenId: undefined, machineId: undefined };
      }
      const saved = JSON.parse(plain) as {
        origin?: string;
        token?: string;
        tokenId?: string;
        machineId?: string;
      };
      return saved.origin === normalized &&
        typeof saved.token === "string" &&
        saved.token.length > 0
        ? {
            origin: saved.origin,
            token: saved.token,
            tokenId: saved.tokenId,
            machineId: saved.machineId,
          }
        : null;
    } catch {
      return null;
    }
  };

  const getStoredSessionToken = async () =>
    (await storedSession(currentInstanceOrigin))?.token ?? null;
  // Keep the Desktop PAT and the returned machine credential in main.
  // Never follow a redirect or finish a write across a workspace switch.
  async function desktopRequest(origin: string, path: string, body?: object) {
    const generation = signInGeneration;
    if (origin !== signedInOrigin()) return;
    const token = await getStoredSessionToken();
    if (
      !token ||
      generation !== signInGeneration ||
      origin !== signedInOrigin()
    )
      return;
    const signal = AbortSignal.timeout(
      body ? CONNECTOR_SETUP_TIMEOUT_MS : CONNECTOR_POLL_TIMEOUT_MS,
    );
    let response: Response;
    let result: unknown;
    try {
      response = await (opts.fetchFn ?? fetch)(origin + path, {
        method: "POST",
        redirect: "error",
        signal,
        headers: {
          Authorization: `Bearer ${token}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify(body ?? {}),
      });
      if (generation !== signInGeneration || origin !== signedInOrigin())
        return;
      if (path === R.onboardingEvents) return;
      result = await response.json().catch((error: unknown) => {
        if (response.ok || signal.aborted) throw error;
        return null;
      });
    } catch (error) {
      if (generation !== signInGeneration || origin !== signedInOrigin())
        return;
      // DOMException.code is numeric. Never misreport it as a file error
      // or leak the request, response body or token into the renderer.
      const step =
        path === R.desktopEnrollMachine
          ? "enroll this computer"
          : "verify this app";
      if (
        signal.aborted ||
        (error instanceof Error && error.name === "TimeoutError")
      )
        throw new Error(
          `The workspace took too long to ${step}. Check your connection and retry.`,
        );
      throw new Error(
        `Could not ${step} with this workspace. Check your connection and retry.`,
      );
    }
    if (generation !== signInGeneration || origin !== signedInOrigin()) return;
    if (!response.ok) {
      if (path !== R.desktopEnrollMachine) return;
      if (response.status === 404) return { unsupported: true };
      const error =
        result && typeof result === "object" && "error" in result
          ? result.error
          : undefined;
      switch (error) {
        case "machine_limit":
          throw new Error(
            "Machine limit reached. Remove an unused computer in Settings and retry.",
          );
        case "different_account":
          throw new Error(
            "This computer is linked to a different account on this workspace.",
          );
        case "plan_capped":
          throw new Error("This workspace’s plan does not allow new machines.");
        case "bus_off":
          throw new Error("The bus is disabled on this workspace.");
        default:
          throw new Error(
            `The workspace could not enroll this computer (HTTP ${response.status}).`,
          );
      }
    }
    return result;
  }
  opts.busSupervisor?.setEnrollmentHandler?.((origin, fingerprint) =>
    desktopRequest(origin, R.desktopEnrollMachine, {
      bus_machine_label: "Desktop",
      credential_sha256: fingerprint,
    }),
  );
  const revokeSaved = async (
    origin: string,
    saved: Awaited<ReturnType<typeof storedSession>>,
  ) => {
    if (saved?.tokenId)
      await opts
        .revokeSession?.(origin, saved.tokenId, saved.token)
        .catch(() => {});
  };

  const createRemoteClientForEngine = (
    engineOrigin: string,
    engineGen: number,
  ): RemoteSyncClient =>
    opts.remoteSyncClient ??
    createHttpRemoteSyncClient({
      getToken: async () => {
        if (
          stopped ||
          engineGen !== liveSyncEngineGeneration ||
          engineOrigin !== currentInstanceOrigin
        ) {
          return null;
        }
        const token = await getStoredSessionToken();
        return !stopped && engineGen === liveSyncEngineGeneration
          ? token
          : null;
      },
      allowDevHttp: opts.allowDevHttp,
      platform,
      fetchFn: opts.fetchFn,
    });

  const syncOfflineState = (): void => {
    offline = [...folderSnapshots.values()].some((s) => s.status === "offline");
  };

  const clearFlagPollTimer = (): void => {
    if (flagPollTimer !== null) {
      clearInterval(flagPollTimer);
      flagPollTimer = null;
    }
  };

  const isContextBootstrapEnabled = (): boolean => {
    if (!signedIn || stopped) return false;
    if (opts.contextBootstrapEnabled !== undefined) {
      return opts.contextBootstrapEnabled;
    }
    return contextBootstrapFlag;
  };
  const isMemoryDistillEnabled = (): boolean => {
    if (!isContextBootstrapEnabled()) return false;
    if (opts.memoryDistillEnabled !== undefined) {
      return opts.memoryDistillEnabled;
    }
    return memoryDistillFlag;
  };
  const isWorkspaceHosted = (): boolean => {
    if (opts.workspaceHosted !== undefined) return opts.workspaceHosted;
    return workspaceHostedFlag;
  };

  const memoryBootstrap = createMemoryBootstrapController({
    isEnabled: isContextBootstrapEnabled,
    isDistillEnabled: isMemoryDistillEnabled,
    getOrigin: () => signedInOrigin(),
    getToken: getStoredSessionToken,
    getGeneration: () => signInGeneration,
    fetchFn: opts.fetchFn ?? fetch,
    home: opts.memoryBootstrapHome,
    env: opts.memoryBootstrapEnv,
    receiptStore:
      opts.memoryReceiptStore ??
      createFilePendingReceiptStore(
        join(dirname(opts.syncDbPath), "memory-distill-receipt.json"),
      ),
    scanMemoriesFn: opts.scanMemoriesFn,
    detectSourcesFn: opts.detectSourcesFn,
    onSuggestionsReady: ({ origin, pending }) => {
      if (stopped || !signedIn || origin !== signedInOrigin()) return;
      opts.notify?.({
        title: `${pending} suggested ${pending === 1 ? "memory" : "memories"}`,
        body: "Review suggestions before saving them to Memory.",
        open: () =>
          showArtifact(`${origin}/memory/review`, "Suggested memories"),
        snooze: () => {},
      });
    },
    onWizardBackgroundSubmitReady: ({ origin, generation, token }) => {
      if (
        stopped ||
        !signedIn ||
        !wizardOnboarding ||
        generation !== signInGeneration ||
        origin !== signedInOrigin() ||
        !token
      ) {
        return;
      }
      void (opts.fetchFn ?? fetch)(new URL(R.onboarding, origin).href, {
        method: "PATCH",
        redirect: "error",
        headers: {
          Authorization: `Bearer ${token}`,
          "Content-Type": "application/json",
          Accept: "application/json",
        },
        body: JSON.stringify({ bgMemoryOptIn: true }),
      }).catch(() => {});
    },
  });

  const resetBootstrapState = (): void => {
    desktopFirstOnboarding = false;
    wizardOnboarding = false;
    wizardResumeStep4 = false;
    contextBootstrapFlag = false;
    memoryDistillFlag = false;
    workspaceHostedFlag = false;
    memoryBootstrap.resetForSessionChange();
  };

  const stopBootstrapRuntime = (): void => {
    desktopFirstOnboarding = false;
    wizardOnboarding = false;
    wizardResumeStep4 = false;
    contextBootstrapFlag = false;
    memoryDistillFlag = false;
    workspaceHostedFlag = false;
    memoryBootstrap.dispose();
  };

  const stopLiveSync = (): void => {
    flagCheckGeneration += 1;
    liveSyncEngineGeneration += 1;
    if (liveSyncEngine) {
      liveSyncEngine.stopAll();
      liveSyncEngine = null;
      opts.onSyncStatus?.("stopped");
    }
    liveSyncActiveOrigin = null;
    folderSnapshots.clear();
    pendingDocs.clear();
    syncDisabled = opts.localSyncEnabled === false;
    pendingRetryFolderIds.clear();
    offline = false;
  };

  // Reuse the normal /me read. Early clicks wait for that verdict in the
  // background, without prompting, storing events or delaying setup.
  let onboardingGate:
    | { generation: number; flags: Promise<DesktopFlags> }
    | undefined;
  function trackOnboarding(event: OnboardingEvent) {
    const gate = onboardingGate;
    const origin = signedInOrigin();
    if (!origin || !gate || gate.generation !== signInGeneration) return;
    void gate.flags
      .then(({ onboarding }) => {
        if (
          !onboarding ||
          gate !== onboardingGate ||
          gate.generation !== signInGeneration
        )
          return;
        const parsed = OnboardingEventSchema.safeParse(event);
        if (parsed.success)
          return desktopRequest(origin, R.onboardingEvents, parsed.data);
      })
      .catch(() => {});
  }

  const resolveDesktopFlags = async (
    origin: string,
    token: string,
  ): Promise<DesktopFlags> => {
    if (opts.localSyncEnabled !== undefined) {
      return { sync: opts.localSyncEnabled ? "on" : "off" };
    }
    if (opts.resolveLocalSyncEnabled) {
      try {
        return {
          sync: (await opts.resolveLocalSyncEnabled({
            instanceOrigin: origin,
            token,
          }))
            ? "on"
            : "off",
        };
      } catch {
        return { sync: "unknown" };
      }
    }
    return fetchDesktopFlags(origin, token, opts.fetchFn);
  };

  const startOrRefreshLiveSync = async (
    initialToken?: string,
    showSetup = false,
  ): Promise<void> => {
    if (stopped || !signedIn) return;
    const origin = currentInstanceOrigin;
    const checkGen = ++flagCheckGeneration;
    const token = initialToken ?? (await getStoredSessionToken());
    if (stopped || checkGen !== flagCheckGeneration) return;
    if (!token) {
      clearFlagPollTimer();
      stopLiveSync();
      resetBootstrapState();
      notifyStateChanged();
      return;
    }

    const flags = resolveDesktopFlags(origin, token);
    onboardingGate = { generation: signInGeneration, flags };
    if (showSetup)
      trackOnboarding({
        event: "onboarding_step_viewed",
        stage: "connect_apps",
        surface: "desktop",
      });
    const resolvedFlags = await flags;
    const {
      sync: flagState,
      desktopFirst,
      wizardV1,
      wizardResumeStep4: nextResumeStep4,
    } = resolvedFlags;
    if (
      stopped ||
      checkGen !== flagCheckGeneration ||
      origin !== currentInstanceOrigin
    ) {
      return;
    }
    let flagsChanged = false;
    if (
      typeof desktopFirst === "boolean" &&
      desktopFirst !== desktopFirstOnboarding
    ) {
      desktopFirstOnboarding = desktopFirst;
      flagsChanged = true;
    }
    if (typeof wizardV1 === "boolean" && wizardV1 !== wizardOnboarding) {
      wizardOnboarding = wizardV1;
      flagsChanged = true;
    }
    if (
      typeof nextResumeStep4 === "boolean" &&
      nextResumeStep4 !== wizardResumeStep4
    ) {
      wizardResumeStep4 = nextResumeStep4;
      flagsChanged = true;
    }
    if (
      resolvedFlags.contextBootstrap !== undefined &&
      resolvedFlags.contextBootstrap !== contextBootstrapFlag
    ) {
      contextBootstrapFlag = resolvedFlags.contextBootstrap;
      flagsChanged = true;
    }
    if (
      resolvedFlags.memoryDistill !== undefined &&
      resolvedFlags.memoryDistill !== memoryDistillFlag
    ) {
      memoryDistillFlag = resolvedFlags.memoryDistill;
      flagsChanged = true;
    }
    if (
      resolvedFlags.hosted !== undefined &&
      resolvedFlags.hosted !== workspaceHostedFlag
    ) {
      workspaceHostedFlag = resolvedFlags.hosted;
      flagsChanged = true;
    }
    if (flagsChanged) notifyStateChanged();
    const retryIds = [...pendingRetryFolderIds];
    pendingRetryFolderIds.clear();

    if (flagState === "on") syncStore.setCacheSession(origin, cacheSession());
    if (flagState === "off") {
      syncStore.setCacheSession(origin, null);
      if (liveSyncEngine) stopLiveSync();
      if (!syncDisabled) {
        syncDisabled = true;
        notifyStateChanged();
      }
      return;
    }

    if (flagState === "unknown") {
      // Fail closed on cold start (never start a new engine on unknown),
      // but preserve an already-running engine & offline indicator during transient outages.
      if (!liveSyncEngine || liveSyncActiveOrigin !== origin) {
        return;
      }
      for (const fid of retryIds) {
        const rec = syncStore.getFolder(origin, fid);
        if (rec && !rec.paused) {
          if (liveSyncEngine.getSnapshot(fid)) {
            void liveSyncEngine.syncNow(fid);
          } else {
            void liveSyncEngine.startFolder(fid);
          }
        }
      }
      return;
    }

    syncDisabled = false;
    if (!liveSyncEngine || liveSyncActiveOrigin !== origin) {
      liveSyncEngine?.stopAll();
      folderSnapshots.clear();
      offline = false;
      const engineGen = ++liveSyncEngineGeneration;
      const engineOrigin = origin;
      liveSyncActiveOrigin = engineOrigin;
      liveSyncEngine = createFolderSyncEngine({
        store: syncStore,
        remote: createRemoteClientForEngine(engineOrigin, engineGen),
        instanceOrigin: engineOrigin,
        platform,
        ...opts.syncEngineOptions,
        requireLiveDoc: (id, path) => pendingDocs.get(id)?.has(path) ?? false,
        onSnapshot: (snap) => {
          if (
            stopped ||
            engineGen !== liveSyncEngineGeneration ||
            engineOrigin !== currentInstanceOrigin
          ) {
            return;
          }
          if (folderSnapshots.get(snap.folderId)?.status !== snap.status)
            opts.onSyncStatus?.(snap.status);
          folderSnapshots.set(snap.folderId, snap);
          // A watcher pass may already be in flight when New Doc is clicked.
          // Wait for this specific file's room acknowledgement, even on retry.
          if (snap.status !== "syncing" && snap.status !== "paused")
            openReadyDocs(snap.folderId);
          syncOfflineState();
          notifyStateChanged();
        },
      });
      // A first-run workspace has no folder snapshot to announce the flag.
      notifyStateChanged();
    }

    const activeEngine = liveSyncEngine;
    const justStarted = new Set<string>();
    for (const rec of syncStore.listFolders(origin)) {
      // Paused folders restore their bindings without attaching a watcher or contacting the server.
      if (!activeEngine.getSnapshot(rec.folderId)) {
        justStarted.add(rec.folderId);
        void activeEngine.startFolder(rec.folderId);
      }
    }
    for (const fid of retryIds) {
      if (justStarted.has(fid)) continue;
      const rec = syncStore.getFolder(origin, fid);
      if (rec && !rec.paused) {
        void activeEngine.syncNow(fid);
      }
    }
  };

  const ensureFlagPollTimer = (): void => {
    if (
      stopped ||
      flagPollTimer !== null ||
      flagPollIntervalMs <= 0 ||
      opts.localSyncEnabled !== undefined ||
      !signedIn
    ) {
      return;
    }
    flagPollTimer = setInterval(() => {
      if (!stopped) {
        void startOrRefreshLiveSync();
      }
    }, flagPollIntervalMs);
    flagPollTimer.unref?.();
  };

  function persistTabs() {
    const origin = signedInOrigin();
    if (!origin || restoringTabs) return;
    if (instanceCoordinator) {
      saveCurrentInstanceTabs();
    }
    if (!opts.tabSession) return;
    const token = readTokenBlob(origin);
    if (token)
      opts.tabSession.save(
        origin,
        token,
        tabManager.listTabs(),
        tabManager.getTabBarSnapshot().activeTabId,
      );
  }
  let restoringTabs = false;
  let busStopped: void | Promise<void>;
  const stopOnce = (): void => {
    if (stopped) return;
    try {
      persistTabs();
      stopped = true;
      clearWorkspace();
      stopRoster();
      void discardPendingHome();
      clearFlagPollTimer();
      stopLiveSync();
      stopBootstrapRuntime();
      busStopped = opts.busSupervisor?.stop();
    } finally {
      stopped = true;
      syncStore.close();
    }
  };

  const shutdownAndQuit = async () => {
    if (quitting) return false;
    if (pendingUpdate && opts.appHost.updateState?.().status !== "ready") {
      pendingUpdate = false;
      viewVisible = true;
      syncBoundsAndVisibility();
      return false;
    }
    quitting = true;
    const installUpdate = pendingUpdate;
    stopOnce();
    if (busStopped) await busStopped;
    if (opts.localStdioRelay) {
      await opts.localStdioRelay.shutdownAll().catch(() => {});
    }
    // The guard has already cleared every page or the user chose to discard.
    for (const view of viewsByTabId.values()) view.destroy();
    viewsByTabId.clear();
    if (installUpdate) await opts.appHost.restartToUpdate();
    else opts.appHost.quitNow();
    return true;
  };

  function activeTab(snapshot = tabManager.getTabBarSnapshot()) {
    const { activeTabId, homeTab, visibleTabs, overflowTabs } = snapshot;
    return activeTabId === homeTab.id
      ? homeTab
      : (visibleTabs.find((t) => t.id === activeTabId) ??
          overflowTabs.find((t) => t.id === activeTabId));
  }

  function historyAvailable(tab: DesktopTabSummary | undefined) {
    return (
      viewVisible &&
      tab &&
      !tab.loadFailed &&
      URL.parse(tab.url)?.origin === signedInOrigin()
    );
  }

  function updateHistory(tab: DesktopTabSummary | undefined) {
    const active = historyAvailable(tab) ? tab : undefined;
    const back = !!active?.canGoBack;
    const forward = !!active?.canGoForward;
    opts.windowHost.updateHistory?.(back, forward);
    for (const [id, view] of viewsByTabId.entries()) {
      view.setHistoryState?.(
        active?.id === id && back,
        active?.id === id && forward,
      );
    }
  }

  function navigateHistory(direction: "back" | "forward") {
    return (
      !!historyAvailable(activeTab()) && tabManager.navigateHistory(direction)
    );
  }

  const syncBoundsAndVisibility = (): void => {
    const active = activeTab();
    updateHistory(active);
    const bounds = computeContentViewBounds(opts.windowHost.getContentBounds());
    for (const [id, view] of viewsByTabId.entries()) {
      view.setBounds(bounds);
      view.setVisible(
        viewVisible &&
          (!opts.hasWebSession || signedIn) &&
          id === active?.id &&
          !active.loadFailed,
      );
    }
  };

  const tabManager = createTabManager({
    homeUrl: initialHomeUrl,
    perInstancePartition: Boolean(instanceCoordinator),
    onTabsChanged: () => sendTabs(),
    openWorkspaceTab: (url, origin) => {
      if (origin !== signedInOrigin()) return false;
      openWorkspaceTab(url);
      return true;
    },
    deferHomeLoad: !!opts.hasWebSession,
    onLoadStateChanged: () => {
      if (stopped) return;
      syncBoundsAndVisibility();
      notifyStateChanged();
    },
    onLoginRedirect: (origin) => {
      if (stopped || origin !== (pendingHome?.origin ?? currentInstanceOrigin))
        return;
      authIssue = "expired";
      clearWorkspace();
      void opts.busSupervisor?.stop(true);
      signedIn = false;
      stopRoster();
      syncStore.setCacheSession(origin, null);
      clearFlagPollTimer();
      stopLiveSync();
      syncBoundsAndVisibility();
      notifyStateChanged();
    },
    allowedInstanceOrigins: getAllowedInstanceOrigins,
    allowDevHttp: opts.allowDevHttp,
    localPreviewOrigin: opts.localPreviewOrigin,
    openExternal: (url) => opts.shell.openExternal(url),
    createView: (prefs) => {
      const view = opts.createView(prefs);
      if (view.workspaceContents) view.onReady?.(() => notifyView(view));
      pendingView = view;
      return view;
    },
  });

  function sendTabs() {
    if (stopped) return;
    const tabs = tabManager.getTabBarSnapshot();
    if (settingsOwner && viewsByTabId.get(tabs.activeTabId) !== settingsOwner) {
      const previous = settingsOwner;
      settingsOwner = undefined;
      opts.windowHost.settingsSlot?.(previous.workspaceContents, null);
      void previous.command?.("settings-scope", "dismiss").catch(() => {});
    }
    persistTabs();
    updateHistory(activeTab(tabs));
    opts.windowHost.sendToChrome("app:state-changed", { tabs });
  }
  function openWorkspaceTab(url: string, title?: string) {
    wrappedTabManager.openTab(url, title);
    sendTabs();
  }

  function openReadyDocs(id: string) {
    const paths = pendingDocs.get(id);
    if (!paths || !signedInOrigin()) return;
    for (const path of paths) {
      const file = syncStore.getFile(currentInstanceOrigin, id, path);
      if (
        !file?.artifactId ||
        file.syncState !== "synced" ||
        !file.yjsState ||
        file.format !== "doc"
      )
        continue;
      paths.delete(path);
      openWorkspaceTab(
        `${currentInstanceOrigin}/a/${encodeURIComponent(file.artifactId)}`,
        path,
      );
      opts.windowHost.sendToChrome("app:state-changed", {
        screen: "workspace",
      });
    }
    if (paths.size === 0) pendingDocs.delete(id);
  }

  // Only keep the most recent valid request in memory. A saved workspace
  // or the tab allowlist is not evidence of an authenticated session.
  let pendingLink: string | undefined;
  function isTrustedHandoffOrigin(origin: string): boolean {
    const saved = opts.instanceConfigStore?.getInstanceOrigin();
    if (saved) {
      try {
        if (
          normalizeInstanceOrigin(saved, {
            allowDevHttp: opts.allowDevHttp,
          }) === origin
        ) {
          return true;
        }
      } catch {
        // Ignore malformed saved origin.
      }
    }
    const enrolled = instanceCoordinator?.list().instances ?? [];
    for (const inst of enrolled) {
      try {
        if (
          normalizeInstanceOrigin(inst.origin, {
            allowDevHttp: opts.allowDevHttp,
          }) === origin
        ) {
          return true;
        }
      } catch {
        // Ignore malformed registry entry.
      }
    }
    return false;
  }

  let handoffInFlight = false;
  async function redeemDesktopHandoff(origin: string, code: string) {
    if (stopped || handoffInFlight || signedInOrigin()) return;
    handoffInFlight = true;
    try {
      if (!isTrustedHandoffOrigin(origin)) {
        if (!opts.windowHost.confirmHandoffOrigin) {
          opts.windowHost.showLinkNotice?.("handoff_blocked");
          return;
        }
        const confirmed = await opts.windowHost
          .confirmHandoffOrigin(origin)
          .catch(() => false);
        if (!confirmed || stopped || signedInOrigin()) return;
      }

      const fetchImpl = opts.fetchFn ?? fetch;
      const osName =
        platform === "darwin"
          ? "macos"
          : platform === "win32"
            ? "windows"
            : "linux";
      const body = new URLSearchParams({
        grant_type: "handoff_code",
        code,
        os: osName,
        bus_machine_label: "Open Artifacts Desktop",
      });
      let res: Response;
      try {
        res = await fetchImpl(new URL("/auth/desktop/token", origin).href, {
          method: "POST",
          headers: {
            "Content-Type": "application/x-www-form-urlencoded",
            Accept: "application/json",
          },
          body: body.toString(),
          redirect: "error",
        });
      } catch {
        opts.windowHost.showLinkNotice?.("handoff_failed");
        return;
      }
      if (!res.ok) {
        opts.windowHost.showLinkNotice?.("handoff_failed");
        return;
      }
      let payload: Record<string, unknown>;
      try {
        payload = (await res.json()) as Record<string, unknown>;
      } catch {
        opts.windowHost.showLinkNotice?.("handoff_failed");
        return;
      }
      const sessionToken =
        typeof payload.session_token === "string"
          ? payload.session_token
          : typeof payload.access_token === "string"
            ? payload.access_token
            : undefined;
      if (!sessionToken) {
        opts.windowHost.showLinkNotice?.("handoff_failed");
        return;
      }
      const tokenId =
        typeof payload.token_id === "string" ? payload.token_id : undefined;
      const webSessionCookie = parseDesktopWebSessionCookie(
        res.headers,
        origin,
        opts.allowDevHttp === true,
      );
      const busMachine =
        payload.bus_machine && typeof payload.bus_machine === "object"
          ? (payload.bus_machine as Awaited<
              ReturnType<typeof opts.signInRunner>
            >["busMachine"])
          : undefined;
      try {
        await commitSignIn(
          origin,
          {
            instanceOrigin: origin,
            sessionToken,
            tokenId,
            webSessionCookie,
            busMachine,
          },
          ++signInGeneration,
          { awaitFlags: true },
        );
        const wizardOn = signedIn && wizardOnboarding;
        const resumeStep4 = wizardOn && wizardResumeStep4;
        const handoffScreen =
          wizardOn && !resumeStep4 ? "workspace" : "onboarding";
        opts.windowHost.sendToChrome("app:state-changed", {
          screen: handoffScreen,
          desktopFirstOnboarding: signedIn && desktopFirstOnboarding,
          ...(wizardOn
            ? {
                wizardOnboarding: true,
                wizardResumeStep4: resumeStep4,
                ...(resumeStep4 ? { force: true } : {}),
              }
            : {}),
          contextBootstrapEnabled: isContextBootstrapEnabled(),
        });
      } catch {
        opts.windowHost.showLinkNotice?.("handoff_failed");
      }
    } finally {
      handoffInFlight = false;
    }
  }

  let deepLinkRouteGeneration = 0;

  function openOrActivateWorkspaceUrl(url: string) {
    const existing = wrappedTabManager
      .listTabs()
      .find((tab) => tab.zone === "server" && tab.url === url);
    if (existing) {
      wrappedTabManager.activateTab(existing.id);
      sendTabs();
    } else {
      openWorkspaceTab(url);
    }
    opts.windowHost.sendToChrome("app:state-changed", { screen: "workspace" });
  }

  function handleWorkspaceLink(link: string) {
    if (stopped) return;
    if (isDesktopFocusLink(link)) {
      opts.windowHost.focus();
      return;
    }
    if (isDesktopFocusAttempt(link)) {
      // Malformed/parameterized focus links fail closed without raising focus.
      return;
    }
    const routeGen = ++deepLinkRouteGeneration;
    const handoff = parseDesktopHandoffLink(link, {
      allowDevHttp: opts.allowDevHttp,
    });
    if (handoff) {
      opts.windowHost.focus();
      const current = signedInOrigin();
      if (current) {
        if (
          normalizeInstanceOrigin(current, {
            allowDevHttp: opts.allowDevHttp,
          }) === handoff.origin
        ) {
          opts.windowHost.sendToChrome("app:state-changed", {
            screen: "workspace",
          });
        } else {
          // Never silently switch or overwrite an active signed-in workspace (#5851).
          opts.windowHost.showLinkNotice?.("handoff_blocked");
        }
        return;
      }
      void redeemDesktopHandoff(handoff.origin, handoff.code);
      return;
    }
    const current = signedInOrigin();
    const decision = resolveWorkspaceLink(link, current, {
      allowDevHttp: opts.allowDevHttp,
    });
    opts.windowHost.focus();
    if (decision.action === "reject") {
      if (decision.reason === "mismatch" && current && instanceCoordinator) {
        for (const inst of instanceCoordinator.list().instances) {
          if (inst.status !== "connected") continue;
          const alt = resolveWorkspaceLink(link, inst.origin, {
            allowDevHttp: opts.allowDevHttp,
          });
          if (alt.action !== "open") continue;
          void (async () => {
            try {
              const switched = await switchToInstance(inst.instanceId);
              if (stopped || routeGen !== deepLinkRouteGeneration) return;
              const failed =
                switched &&
                typeof switched === "object" &&
                "ok" in switched &&
                (switched as { ok?: unknown }).ok === false;
              if (failed || signedInOrigin() !== inst.origin) {
                opts.windowHost.showLinkNotice?.("mismatch");
                return;
              }
              openOrActivateWorkspaceUrl(alt.url);
            } catch {
              if (!stopped && routeGen === deepLinkRouteGeneration) {
                opts.windowHost.showLinkNotice?.("mismatch");
              }
            }
          })();
          return;
        }
      }
      opts.windowHost.showLinkNotice?.(decision.reason);
      return;
    }
    if (decision.action === "pending") {
      pendingLink = link;
      return;
    }
    openOrActivateWorkspaceUrl(decision.url);
  }
  function completeSignIn() {
    cancelConnectorSession();
    signedIn = true;
    attemptConnector = connectorAttempts(platform, trackOnboarding);
    // Home loaded while signed out. The shell can already be visible when
    // switching workspaces, so it may not send another visibility change.
    syncBoundsAndVisibility();
    const link = pendingLink;
    pendingLink = undefined;
    if (link) handleWorkspaceLink(link);
    if (pendingFile) {
      const file = pendingFile;
      pendingFile = undefined;
      openFile(file);
    }
  }

  const registerHomeView = () => {
    if (!pendingView) return;
    viewsByTabId.set(tabManager.getTabBarSnapshot().homeTab.id, pendingView);
    pendingView = null;
  };
  registerHomeView();

  const origOpenTab = tabManager.openTab.bind(tabManager);
  const origOpenLocalPreview = tabManager.openLocalPreview.bind(tabManager);
  const origNavigateHome = tabManager.navigateHome.bind(tabManager);
  const origNavigateTab = tabManager.navigateTab.bind(tabManager);
  const origNavigateTabInPage = tabManager.navigateTabInPage.bind(tabManager);
  const origActivateTab = tabManager.activateTab.bind(tabManager);
  const origCloseTab = tabManager.closeTab.bind(tabManager);

  const wrappedTabManager: TabManager = {
    ...tabManager,
    openTab(url: string, title?: string) {
      const summary = origOpenTab(url, title);
      if (pendingView) {
        viewsByTabId.set(summary.id, pendingView);
        pendingView = null;
      }
      syncBoundsAndVisibility();
      return summary;
    },
    openLocalPreview(url: string, title?: string) {
      const summary = origOpenLocalPreview(url, title);
      if (pendingView) {
        viewsByTabId.set(summary.id, pendingView);
        pendingView = null;
      }
      syncBoundsAndVisibility();
      return summary;
    },
    navigateHome(url: string) {
      const navigation = origNavigateHome(url);
      registerHomeView();
      syncBoundsAndVisibility();
      return navigation;
    },
    navigateTab(tabId: string, url: string, navOpts?: { inPage?: boolean }) {
      const summary = origNavigateTab(tabId, url, navOpts);
      if (summary) {
        if (pendingView) {
          viewsByTabId.set(summary.id, pendingView);
          pendingView = null;
        }
        syncBoundsAndVisibility();
        persistTabs();
      }
      return summary;
    },
    async navigateTabInPage(
      tabId: string,
      url: string,
      shouldCommit?: () => boolean,
    ) {
      const ok = await origNavigateTabInPage(tabId, url, shouldCommit);
      if (ok) {
        syncBoundsAndVisibility();
        persistTabs();
      }
      return ok;
    },
    activateTab(tabId: string) {
      const ok = origActivateTab(tabId);
      if (ok) {
        syncBoundsAndVisibility();
        persistTabs();
      }
      return ok;
    },
    closeTab(tabId: string) {
      const ok = origCloseTab(tabId);
      if (ok) {
        viewsByTabId.delete(tabId);
        syncBoundsAndVisibility();
      }
      return ok;
    },
  };

  function resetViews() {
    for (const view of viewsByTabId.values()) view.setVisible(false);
    viewsByTabId.clear();
    tabManager.resetSession();
    folderScanCache.clear();
    sendTabs();
  }

  const scanAndCacheFolderSafe = (
    folderId: string,
    rootPath: string,
  ): {
    syncedCount: number;
    skippedFiles: Array<{ path: string; reason: string }>;
    error?: string;
  } => {
    try {
      const scan = scanSyncedFolder(rootPath);
      const entry = {
        syncedCount: scan.files.length,
        skippedFiles: scan.skipped.map((s) => ({
          path: s.relPath,
          reason: describeSkip(s),
        })),
      };
      folderScanCache.set(folderId, entry);
      return entry;
    } catch {
      const entry = {
        syncedCount: 0,
        skippedFiles: [],
        error: FOLDER_UNAVAILABLE,
      };
      folderScanCache.set(folderId, entry);
      return entry;
    }
  };

  const resolveFolderStatus = (
    folderId: string,
    paused: boolean,
    cached: { syncedCount: number; error?: string },
  ): DesktopFolderSummary["status"] => {
    if (cached.error) return "error";
    if (paused) return "paused";
    if (cached.syncedCount === 0) return "synced";
    const tracked = syncStore.listFiles(currentInstanceOrigin, folderId);
    if (
      tracked.length >= cached.syncedCount &&
      tracked.every((f) => f.syncState === "synced")
    ) {
      return "synced";
    }
    return "syncing";
  };

  const listFolderSummaries = (
    includeArtifacts = false,
  ): DesktopFolderSummary[] => {
    if (stopped) return [];
    const records = syncStore.listFolders(currentInstanceOrigin);
    return records.map((rec) => {
      const artifacts =
        includeArtifacts && signedIn && rec.remoteFolderId
          ? syncStore.listFolderArtifacts(currentInstanceOrigin, rec.folderId)
          : undefined;
      const liveSnap = liveSyncEngine
        ? folderSnapshots.get(rec.folderId)
        : undefined;
      if (liveSnap) {
        const status: DesktopFolderSummary["status"] =
          liveSnap.status === "offline" ? "error" : liveSnap.status;
        return {
          id: rec.folderId,
          name: rec.displayName,
          localPath: rec.rootPath,
          syncedCount: liveSnap.syncedCount,
          hasCompletedScan: liveSnap.lastSyncedAt !== null,
          status,
          artifacts,
          serverUnreachable: liveSnap.serverUnreachable,
          nextRetryAt: liveSnap.nextRetryAt,
          queuedEditCount: liveSnap.queuedEditCount,
          errorMessage:
            liveSnap.errorMessage === "Failed to publish remote artifact (400)"
              ? "The workspace could not accept this file. Check its format and try again."
              : liveSnap.errorMessage,
          skippedFiles: liveSnap.skippedFiles.map((s) => ({
            path: s.relPath,
            reason: describeSkip(s),
          })),
        };
      }
      const cached =
        folderScanCache.get(rec.folderId) ??
        scanAndCacheFolderSafe(rec.folderId, rec.rootPath);
      return {
        id: rec.folderId,
        name: rec.displayName,
        localPath: rec.rootPath,
        syncedCount: cached.syncedCount,
        hasCompletedScan: !cached.error,
        status: resolveFolderStatus(rec.folderId, rec.paused, cached),
        artifacts,
        syncOff: syncDisabled,
        errorMessage: cached.error,
        skippedFiles: cached.skippedFiles,
      };
    });
  };

  const refreshTrayMenu = (): void => {
    if (!opts.trayHost || stopped) return;
    const localSyncEnabled =
      signedIn &&
      !!liveSyncEngine &&
      liveSyncActiveOrigin === currentInstanceOrigin;
    const folders = localSyncEnabled ? listFolderSummaries() : [];
    const allPaused =
      folders.length > 0 && folders.every((f) => f.status === "paused");
    const anySyncing = folders.some((f) => f.status === "syncing");
    const syncStatus: TraySyncStatus =
      offline || authIssue === "unreachable"
        ? "offline"
        : folders.some((f) => f.status === "error")
          ? "error"
          : folders.some((f) => f.status === "paused")
            ? "paused"
            : anySyncing
              ? "syncing"
              : "synced";
    const state: TrayMenuState = {
      signedIn,
      localSyncEnabled,
      syncStatus,
      pendingDecisions: feed?.count ?? 0,
      decisions: feed?.decisions() ?? [],
      paused: allPaused,
      folders: folders.map((f) => ({
        folderId: f.id,
        displayName: f.localPath,
        status: folderSnapshots.get(f.id)?.status ?? f.status,
        fileCount: f.syncedCount,
        paused: f.status === "paused",
      })),
      ...(instanceCoordinator
        ? { instances: instanceCoordinator.getTrayInstancesStatus() }
        : {}),
      platform,
    };
    opts.trayHost.updateMenu(buildTrayMenuModel(state), state);
  };

  // Bumped by every sign-in start, cancel and sign-out. An attempt commits
  // its token, cookie and workspace only while it is still the latest.
  let signInGeneration = 0;
  let signInCommittingGeneration: number | null = null;
  // Renderer hydration and startup race. Share one restore, keeping only
  // its completion (never the decrypted PAT) for subsequent status reads.
  let restore: Promise<void> | undefined;
  const restoreSession = async (generation: number): Promise<void> => {
    if (stopped) return;
    if (!readTokenBlob(currentInstanceOrigin)) return;
    if (opts.hasWebSession) {
      const hasPersisted = instanceCoordinator
        ? Boolean(
            instanceCoordinator.getInstanceByOrigin(currentInstanceOrigin),
          )
        : Boolean(opts.instanceConfigStore?.getInstanceOrigin());
      if (!hasPersisted) return;
      if (!(await opts.hasWebSession(currentInstanceOrigin))) return;
      if (signInGeneration !== generation || stopped) return;
    }
    const session = await storedSession(currentInstanceOrigin);
    const token = session?.token;
    if (signInGeneration !== generation || stopped) return;
    if (!token) {
      authIssue = "keychain_unavailable";
      notifyStateChanged();
      return;
    }
    authIssue = undefined;
    const encrypted = readTokenBlob(currentInstanceOrigin);
    const instSavedTabs = instanceCoordinator?.getInstanceByOrigin(
      currentInstanceOrigin,
    )?.savedTabs;
    const saved =
      instSavedTabs && instSavedTabs.urls.length > 0
        ? {
            urls: [...instSavedTabs.urls],
            active: instSavedTabs.activeIndex,
          }
        : encrypted
          ? opts.tabSession?.read(currentInstanceOrigin, encrypted)
          : undefined;
    if (opts.hasWebSession) {
      await wrappedTabManager.navigateHome(
        saved?.urls[0] ?? `${currentInstanceOrigin}/`,
      );
      if (signInGeneration !== generation || stopped || authIssue) return;
    }
    if (saved) {
      restoringTabs = true;
      try {
        const ids = [tabManager.getTabBarSnapshot().homeTab.id];
        for (const url of saved.urls.slice(1))
          ids.push(wrappedTabManager.openTab(url).id);
        wrappedTabManager.activateTab(ids[saved.active] ?? "tab_home");
      } finally {
        restoringTabs = false;
      }
    }
    completeSignIn();
    if (saved) sendTabs();
    opts.busSupervisor?.start(
      currentInstanceOrigin,
      undefined,
      session?.machineId,
    );
    startRoster(token);
    refreshTrayMenu();
    notifySidebar();
    ensureFlagPollTimer();
    void startOrRefreshLiveSync(token);
  };
  const ensureRestored = () => {
    restore ??= restoreSession(signInGeneration).catch(() => {
      // A transient profile read must not poison every later status check.
      restore = undefined;
    });
    return restore;
  };

  // Serialize cookie mutations, never navigation. Cancelling a stalled Home
  // must clear its cookie before a replacement can install one at the same origin.
  let cookieWrites = Promise.resolve();
  const writeCookies = (operation: () => Promise<void> | void) => {
    const result = cookieWrites.then(operation);
    cookieWrites = result.catch(() => {});
    return result;
  };
  const discardPendingHome = () => {
    const pending = pendingHome;
    pendingHome = undefined;
    pending?.discard?.();
    if (pending?.installed) {
      return writeCookies(() => opts.onClearSessionCookies?.(pending.origin));
    }
  };

  const restartsInFlight = new Map<
    ConnectorId,
    Promise<RestartConnectorAppResult>
  >();

  const notifyStateChanged = (): void => {
    notifySidebar();
    refreshTrayMenu();
    opts.windowHost.sendToChrome("app:state-changed", {});
  };

  function saveCurrentInstanceTabs() {
    if (!instanceCoordinator || !signedIn || restoringTabs) return;
    const currentInst = instanceCoordinator.getInstanceByOrigin(
      currentInstanceOrigin,
    );
    if (!currentInst) return;
    const liveTabs = tabManager
      .listTabs()
      .filter(
        (t) =>
          t.zone === "server" &&
          URL.parse(t.url)?.origin === currentInst.origin,
      );
    if (liveTabs.length === 0) return;
    const activeId = tabManager.getTabBarSnapshot().activeTabId;
    const activeIndex = Math.max(
      0,
      liveTabs.findIndex((t) => t.id === activeId),
    );
    try {
      instanceCoordinator.saveInstanceTabs(currentInst.instanceId, {
        urls: liveTabs.map((t) => t.url),
        activeIndex,
      });
    } catch {
      // Ignore if instance was just removed.
    }
  }

  const teardownSignedInRuntime = async (forgetBus = true): Promise<void> => {
    deepLinkRouteGeneration += 1;
    clearWorkspace();
    opts.tabSession?.clear();
    closingTab = undefined;
    pendingLink = undefined;
    syncStore.setCacheSession(currentInstanceOrigin, null);
    signInGeneration += 1;
    signInCommittingGeneration = null;
    signedIn = false;
    const busStop = opts.busSupervisor?.stop(forgetBus);
    const stdioStop = opts.localStdioRelay
      ?.shutdownInstance(currentInstanceOrigin)
      .catch(() => {});
    stopRoster();
    resetViews();
    authIssue = undefined;
    syncBoundsAndVisibility();
    clearFlagPollTimer();
    stopLiveSync();
    resetBootstrapState();
    refreshTrayMenu();
    await busStop;
    if (stdioStop) await stdioStop;
    notifyStateChanged();
  };

  const switchToInstance = async (instanceId: string) => {
    if (!instanceCoordinator) {
      throw new Error("Multi-instance unavailable");
    }
    const target = instanceCoordinator.getInstance(instanceId);
    if (!target) {
      // Let coordinator throw InstanceNotFoundError so ipc-router formats it.
      return instanceCoordinator.switchInstance(instanceId);
    }
    if (target.status !== "connected") {
      return {
        ok: false as const,
        code: "INSTANCE_NOT_CONNECTED" as const,
        error: `Sign in to ${target.origin} before switching.`,
      };
    }
    const session = await storedSession(target.origin);
    if (!session?.token) {
      return {
        ok: false as const,
        code: "INSTANCE_NOT_CONNECTED" as const,
        error: `Sign in to ${target.origin} before switching.`,
      };
    }
    if (opts.hasWebSession && !(await opts.hasWebSession(target.origin))) {
      return {
        ok: false as const,
        code: "INSTANCE_NOT_CONNECTED" as const,
        error: `Session expired for ${target.origin}. Sign in again.`,
      };
    }
    if (
      signedIn &&
      currentInstanceOrigin === target.origin &&
      instanceCoordinator.list().activeInstanceId === target.instanceId
    ) {
      return instanceCoordinator.list();
    }

    saveCurrentInstanceTabs();
    const generation = ++signInGeneration;
    signInCommittingGeneration = null;
    clearWorkspace();
    stopLiveSync();
    resetBootstrapState();
    stopRoster();
    void opts.busSupervisor?.stop(false);

    const snapshot = instanceCoordinator.switchInstance(target.instanceId);
    currentInstanceOrigin = target.origin;
    opts.instanceConfigStore?.setInstanceOrigin(target.origin);
    authIssue = undefined;

    restoringTabs = true;
    try {
      resetViews();
      const savedUrls = target.savedTabs?.urls ?? [];
      await wrappedTabManager.navigateHome(savedUrls[0] ?? `${target.origin}/`);
      if (signInGeneration !== generation || stopped) {
        return instanceCoordinator.list();
      }
      if (savedUrls.length > 1) {
        const ids = [tabManager.getTabBarSnapshot().homeTab.id];
        for (const url of savedUrls.slice(1)) {
          ids.push(wrappedTabManager.openTab(url).id);
        }
        const activeIdx = target.savedTabs?.activeIndex ?? 0;
        wrappedTabManager.activateTab(ids[activeIdx] ?? "tab_home");
      }
    } finally {
      restoringTabs = false;
    }

    completeSignIn();
    sendTabs();
    opts.busSupervisor?.start(target.origin, undefined, session.machineId);
    startRoster(session.token);
    ensureFlagPollTimer();
    void startOrRefreshLiveSync(session.token);
    notifyStateChanged();
    return snapshot;
  };

  let decisionGeneration = 0;
  let closingTab: string | undefined;
  let pendingUpdate = false;
  let checking = false;
  async function closeTab(id: string, force = false) {
    if (
      checking ||
      pendingUpdate ||
      (closingTab !== undefined && closingTab !== id) ||
      quitting ||
      !tabManager.listTabs().some((t) => t.id === id && !t.pinned)
    )
      return false;
    checking = true;
    try {
      if (!force) {
        const decision = await wrappedTabManager.requestQuit({ tabId: id });
        if (decision.action === "prompt") {
          closingTab = id;
          show("workspace");
          opts.windowHost.sendToChrome("app:quit-guard", {
            dirtyTabs: decision.dirtyTabs,
            reason: "tab",
          });
          return false;
        }
      }
      closingTab = undefined;
      const closed = wrappedTabManager.closeTab(id);
      sendTabs();
      return closed;
    } finally {
      checking = false;
    }
  }
  const handleCloseAttempt = async (): Promise<QuitGuardDecision> => {
    if (quitting) return { action: "proceed" };
    if (checking || closingTab || pendingUpdate)
      return {
        action: "prompt",
        dirtyTabs: tabManager.listTabs().filter((t) => t.dirty),
      };
    checking = true;
    const decision = await wrappedTabManager
      .requestQuit({
        flushDirty: opts.flushDirtyTabs,
      })
      .finally(() => {
        checking = false;
      });
    if (decision.action === "proceed") {
      await shutdownAndQuit();
      return decision;
    }
    if (
      !viewsByTabId.get(tabManager.getTabBarSnapshot().activeTabId)
        ?.captureBackdrop
    ) {
      viewVisible = false;
      syncBoundsAndVisibility();
    }
    show("workspace");
    opts.windowHost.sendToChrome("app:quit-guard", {
      dirtyTabs: decision.dirtyTabs,
    });
    return decision;
  };

  const addPickedFolder = async (pickedPath: string) => {
    const canonicalPicked = canonicalOrRaw(pickedPath);
    const existing = syncStore.listFolders(currentInstanceOrigin);
    const duplicate = existing.find(
      (rec) => canonicalOrRaw(rec.rootPath) === canonicalPicked,
    );
    if (duplicate) {
      opts.windowHost.sendToChrome("app:state-changed", {
        screen: "folder",
        folderId: duplicate.folderId,
        duplicate: true,
      });
      return {
        folderId: duplicate.folderId,
        duplicate: true,
        error: "This folder is already synced with Open Artifacts.",
      };
    }

    const folderId = `fld_${randomUUID().replace(/-/g, "").slice(0, 12)}`;
    const displayName = basename(pickedPath) || "Synced Folder";
    try {
      syncStore.addFolder({
        folderId,
        instanceOrigin: currentInstanceOrigin,
        rootPath: pickedPath,
        displayName,
      });
    } catch (err) {
      if (err instanceof FolderPathOverlapError) {
        return {
          folderId: err.existingFolderId,
          duplicate: true,
          overlap: true,
          existingOrigin: err.existingOrigin,
          existingPath: err.existingPath,
          error: err.message,
        };
      }
      throw err;
    }

    let scan: ReturnType<typeof scanSyncedFolder>;
    try {
      scan = scanSyncedFolder(pickedPath);
    } catch (err) {
      syncStore.removeFolder(currentInstanceOrigin, folderId);
      throw new Error(
        err instanceof Error
          ? `Could not inspect folder: ${err.message}`
          : "Could not inspect selected folder",
      );
    }

    const cached = {
      syncedCount: scan.files.length,
      skippedFiles: scan.skipped.map((s) => ({
        path: s.relPath,
        reason: describeSkip(s),
      })),
    };
    folderScanCache.set(folderId, cached);
    const engine =
      liveSyncActiveOrigin === currentInstanceOrigin ? liveSyncEngine : null;
    if (engine) void engine.startFolder(folderId);
    notifyStateChanged();
    return {
      id: folderId,
      name: displayName,
      localPath: pickedPath,
      syncedCount: cached.syncedCount,
      // Even an empty local directory still needs its first workspace listing.
      hasCompletedScan: !engine,
      status: engine ? "syncing" : resolveFolderStatus(folderId, false, cached),
      skippedFiles: cached.skippedFiles,
    } satisfies DesktopFolderSummary;
  };

  let pendingFile: string | undefined;
  const notice = (message: string) => opts.notice?.(message);
  const files = workspaceFiles({
    origin: signedInOrigin,
    token: getStoredSessionToken,
    generation: () => signInGeneration,
    dialog: opts.dialog,
    store: syncStore,
    home: opts.homeDir,
    request: (input, init) => (opts.fetchFn ?? fetch)(input, init),
    show: (state) => {
      if (stopped) return;
      if (state) opts.windowHost.focus();
      opts.windowHost.sendToChrome("app:state-changed", { importState: state });
    },
    synced: (id) =>
      Array.from(folderSnapshots.values()).some(
        (s) => s.status === "synced" && s.syncedArtifactIds?.includes(id),
      ),
    canSync: () =>
      !!liveSyncEngine && liveSyncActiveOrigin === signedInOrigin(),
    sync: async (path) => {
      const result = await addPickedFolder(path);
      show("folder", "id" in result ? result.id : result.folderId);
    },
    navigate: (path) => {
      if (path.startsWith("folder:")) show("folder", path.slice(7));
      else {
        openWorkspaceTab(currentInstanceOrigin + path);
        show("workspace");
      }
    },
  });
  function clearWorkspace() {
    cancelConnectorSession();
    artifactOpenGeneration++;
    decisionGeneration++;
    pendingUpdate = false;
    closingTab = undefined;
    pendingFile = undefined;
    files.reset();
    for (const view of viewsByTabId.values()) {
      view.cancelSwipe?.();
      view.invalidate?.();
    }
  }
  function openFile(path: string) {
    opts.windowHost.focus();
    if (!signedInOrigin()) {
      pendingFile = path;
      return;
    }
    if (!files.openFile(path))
      notice(
        "Choose a supported local file, or finish the current import first.",
      );
  }
  function isWorkspace(contents: WorkspaceContents) {
    return (
      Array.from(workspaceContents()).includes(contents) &&
      isWorkspaceDocument(contents, signedInOrigin())
    );
  }
  async function command(action: string) {
    const origin = signedInOrigin();
    if (!origin) return;
    const tab = activeTab();
    if (action === "new-tab") {
      openWorkspaceTab(`${origin}/`, "Workspace");
      show("workspace");
      return;
    }
    const digit = /^tab-([1-9])$/.exec(action)?.[1];
    if (digit || action === "next" || action === "previous") {
      const tabs = tabManager.listTabs();
      let target: DesktopTabSummary | undefined;
      if (digit) {
        target = digit === "9" ? tabs.at(-1) : tabs[Number(digit) - 1];
      } else {
        const index = tabs.findIndex((t) => t.id === tab?.id);
        const step = action === "next" ? 1 : -1;
        target = tabs[(index + step + tabs.length) % tabs.length];
      }
      if (!target) return;
      wrappedTabManager.activateTab(target.id);
      sendTabs();
      show("workspace");
      opts.windowHost.focusActiveTab?.();
      return;
    }
    if (action === "import") {
      await files.action({ action: "import" });
      return;
    }
    if (["pick-folder", "skipped", "reveal", "commands"].includes(action)) {
      opts.windowHost.focus();
      opts.windowHost.sendToChrome("app:state-changed", { command: action });
      return;
    }
    if (!tab || tab.loadFailed || (action === "find" && !viewVisible)) return;
    const view = viewsByTabId.get(tab.id);
    if (!view?.workspaceContents || !isWorkspace(view.workspaceContents))
      return;
    if (action === "export" && !viewVisible) {
      show("workspace");
      viewVisible = true;
      syncBoundsAndVisibility();
    }
    if (action === "presenter" && view.ensureWorkspaceReady) {
      const contents = view.workspaceContents;
      await view.ensureWorkspaceReady((payload, frame) =>
        dispatchWorkspace({ sender: contents, senderFrame: frame }, payload),
      );
    }
    try {
      await view.command?.(action);
    } catch {
      notice(
        action === "export"
          ? "Could not save this page as a PDF. Choose another location and try again."
          : "This action is unavailable on the current page.",
      );
    }
  }

  const dispatchWorkspace = registerWorkspaceIpc({
    ipcMain: opts.ipcMain,
    dialog: opts.dialog,
    origin: signedInOrigin,
    notification(sender, test) {
      const view = viewsByTabId.get(tabManager.getTabBarSnapshot().activeTabId);
      if (view?.workspaceContents !== sender)
        throw new Error("Inactive workspace");
      return opts.notification?.(test) ?? "unavailable";
    },
    settingsSlot(sender, rect) {
      const activeId = tabManager.getTabBarSnapshot().activeTabId;
      if (
        settingsOwner &&
        settingsOwner === viewsByTabId.get(activeId) &&
        settingsOwner.workspaceContents === sender
      ) {
        if (!rect) settingsOwner = undefined;
        opts.windowHost.settingsSlot?.(sender, rect);
      }
    },
    setTheme: (_sender, preference) => opts.windowHost.setTheme?.(preference),
    navigateHistory: (sender, direction, source) => {
      const activeId = tabManager.getTabBarSnapshot().activeTabId;
      if (viewsByTabId.get(activeId)?.workspaceContents === sender) {
        if (source === "iframe-key") {
          if (!opts.windowHost.canAcceptIframeKey?.(direction)) {
            return;
          }
        }
        const navigated = navigateHistory(direction);
        if (navigated && (source === "wheel" || source === "iframe-wheel")) {
          opts.windowHost.onWheelHistoryCommit?.(direction);
        }
      }
    },
    generation: () => signInGeneration,
    async openPresenter(sender, url) {
      const view = viewsByTabId.get(tabManager.getTabBarSnapshot().activeTabId);
      if (!view?.openPresenter || view.workspaceContents !== sender)
        throw new Error("Inactive workspace");
      await view.openPresenter(url);
    },
    contents: workspaceContents,
    state: () => ({
      liveAgentCount: liveAgentsSnapshot.count,
      connectedAppCount,
      folders: listFolderSummaries().map((folder) =>
        workspaceFolder(folder, folderSnapshots.get(folder.id)),
      ),
    }),
    showPanel: (screen, folderId, section) => {
      if (screen === "onboarding" && signedIn && wizardOnboarding) {
        wizardResumeStep4 = true;
      }
      opts.windowHost.sendToChrome(
        "app:state-changed",
        screen === "onboarding"
          ? {
              screen,
              desktopFirstOnboarding: signedIn && desktopFirstOnboarding,
              ...(signedIn && wizardOnboarding
                ? {
                    force: true,
                    wizardOnboarding: true,
                    wizardResumeStep4: true,
                  }
                : {}),
              contextBootstrapEnabled: isContextBootstrapEnabled(),
            }
          : { screen, folderId, ...(section ? { section } : {}) },
      );
    },
    openTab: openWorkspaceTab,
    addFolder: addPickedFolder,
  });

  // Only deliberate one-click actions enter this funnel. Auto-checks,
  // discovery, bulk updates, review and cancellation are separate paths.
  let attemptConnector = connectorAttempts(platform, trackOnboarding);
  async function connectApp(id: ConnectorId, action?: ConnectorAction) {
    const session = connectorSession();
    if (!session) throw new Error("Sign in to connect");
    const finish =
      action === undefined || action === "repair"
        ? attemptConnector(id)
        : undefined;
    let result: ConnectConnectorResult;
    try {
      result = await opts.connectConnectorFn(id, action);
    } catch (error) {
      if (!session.aborted) finish?.("other");
      throw error;
    }
    if (session.aborted) return;
    finish?.(connectorFailure(result));
    if (action === "prove" && result.ok)
      trackOnboarding({
        event: "onboarding_prompt_copied",
        source: "connections",
        surface: "desktop",
      });
    notifyStateChanged();
    return result;
  }

  async function commitSignIn(
    origin: string,
    result: Awaited<ReturnType<typeof opts.signInRunner>>,
    generation: number = ++signInGeneration,
    options: { awaitFlags?: boolean } = {},
  ) {
    const nextOrigin = normalizeInstanceOrigin(result.instanceOrigin, {
      allowDevHttp: opts.allowDevHttp,
    });
    const machine = machineForOrigin(result.busMachine, nextOrigin);
    const cleanup: Promise<unknown>[] = [];
    if (generation === signInGeneration && !stopped) {
      signInCommittingGeneration = generation;
    }
    try {
      try {
        // Cancel, a newer attempt or sign-out moved on while the browser
        // hand-off was in flight: drop this result before it is stored.
        if (generation !== signInGeneration || stopped) {
          throw new SignInError("cancelled");
        }
        const signupTarget = opts.signupTarget ?? getDesktopSignupTarget();
        if (origin !== signupTarget.signupOrigin) {
          const expectedOrigin = normalizeInstanceOrigin(origin, {
            allowDevHttp: opts.allowDevHttp,
          });
          if (nextOrigin !== expectedOrigin) {
            throw new OAuthOriginMismatchError(expectedOrigin, nextOrigin);
          }
        } else if (
          !isTrustedProvisionedInstanceOrigin(nextOrigin, signupTarget)
        ) {
          throw new OAuthOriginMismatchError(
            signupTarget.signupOrigin,
            nextOrigin,
          );
        }
        if (opts.hasWebSession && !result.webSessionCookie) {
          throw new Error("Sign-in failed: missing workspace session cookie");
        }
        let encrypted: Buffer;
        try {
          if (!(await opts.safeStorage.isEncryptionAvailable()))
            throw new Error("unavailable");
          if (generation !== signInGeneration || stopped)
            throw new SignInError("cancelled");
          encrypted = await opts.safeStorage.encryptString(
            JSON.stringify({
              origin: nextOrigin,
              token: result.sessionToken,
              ...(result.tokenId ? { tokenId: result.tokenId } : {}),
              ...(machine?.machine_id ? { machineId: machine.machine_id } : {}),
            }),
          );
        } catch {
          if (generation !== signInGeneration || stopped)
            throw new SignInError("cancelled");
          if (!signedIn) authIssue = "keychain_unavailable";
          notifyStateChanged();
          throw new Error("OS keychain encryption is unavailable");
        }
        if (generation !== signInGeneration || stopped) {
          throw new SignInError("cancelled");
        }
        authIssue = undefined;
        const cookie = result.webSessionCookie;
        const previousOrigin = currentInstanceOrigin;
        const pending: PendingHome = {
          origin: nextOrigin,
          installed: false,
        };
        pendingHome = pending;
        try {
          if (cookie) {
            await writeCookies(async () => {
              if (pendingHome !== pending || stopped)
                throw new SignInError("cancelled");
              await opts.onInstallSessionCookie?.(nextOrigin, cookie);
              if (pendingHome !== pending || stopped) {
                await opts.onClearSessionCookies?.(nextOrigin);
                throw new SignInError("cancelled");
              }
              pending.installed = true;
            });
          }
          if (pendingHome !== pending || stopped)
            throw new SignInError("cancelled");
          const switching = signedIn;
          const candidate = switching
            ? tabManager.prepareHome(`${nextOrigin}/`)
            : undefined;
          const nextView = pendingView;
          if (candidate) {
            pendingView = null;
            pending.discard = candidate.discard;
            const loaded = await candidate.loaded;
            if (pendingHome !== pending || stopped)
              throw new SignInError("cancelled");
            if (!loaded || !nextView)
              throw new Error("Could not open workspace");
          } else {
            await wrappedTabManager.navigateHome(`${nextOrigin}/`);
          }
          if (pendingHome !== pending || stopped)
            throw new SignInError("cancelled");
          if (authIssue) throw new Error("Workspace session expired");

          if (instanceCoordinator) {
            // Multi-instance mode: persist token strictly under the target
            // instance's scoped keychain key and NEVER revoke/clear another
            // connected instance's credentials, cookies, or bus enrollment.
            if (switching && previousOrigin !== nextOrigin) {
              saveCurrentInstanceTabs();
            }
            let targetInst =
              instanceCoordinator.getInstanceByOrigin(nextOrigin);
            if (!targetInst) {
              targetInst = instanceCoordinator.addInstance({
                origin: nextOrigin,
                setActive: false,
                status: "needs_signin",
              }).instance;
            }
            await instanceCoordinator.completeInstanceSignIn({
              instanceId: targetInst.instanceId,
              callbackOrigin: nextOrigin,
              sessionToken: result.sessionToken,
              tokenId: result.tokenId,
              machineId: machine?.machine_id,
            });
            if (pendingHome !== pending || stopped) {
              throw new SignInError("cancelled");
            }
            if (switching) clearWorkspace();
            instanceCoordinator.switchInstance(targetInst.instanceId);
            opts.tabSession?.clear();
            opts.instanceConfigStore?.setInstanceOrigin(nextOrigin);
            stopLiveSync();
            resetBootstrapState();
            stopRoster();
            if (candidate && nextView) {
              void opts.busSupervisor?.stop(false);
              candidate.commit();
              viewsByTabId.clear();
              folderScanCache.clear();
              viewsByTabId.set(
                tabManager.getTabBarSnapshot().homeTab.id,
                nextView,
              );
              sendTabs();
            }
            if (
              !switching &&
              previousOrigin !== nextOrigin &&
              !instanceCoordinator.getInstanceByOrigin(previousOrigin)
            ) {
              cleanup.push(
                writeCookies(() =>
                  opts.onClearSessionCookies?.(previousOrigin),
                ),
              );
              syncStore.setCacheSession(previousOrigin, null);
            }
          } else {
            // Legacy single-instance mode (no multi-instance registry).
            const oldSession = switching
              ? storedSession(previousOrigin)
              : undefined;
            if (switching) clearWorkspace();
            opts.tokenStore.set(tokenKey, encrypted);
            opts.tabSession?.clear();
            opts.instanceConfigStore?.setInstanceOrigin(nextOrigin);
            stopLiveSync();
            resetBootstrapState();
            stopRoster();
            if (candidate && nextView) {
              void opts.busSupervisor?.stop(true);
              candidate.commit();
              viewsByTabId.clear();
              folderScanCache.clear();
              viewsByTabId.set(
                tabManager.getTabBarSnapshot().homeTab.id,
                nextView,
              );
              sendTabs();
              if (oldSession)
                cleanup.push(
                  oldSession.then((saved) =>
                    revokeSaved(previousOrigin, saved),
                  ),
                );
            }
            if (previousOrigin !== nextOrigin) {
              cleanup.push(
                writeCookies(() =>
                  opts.onClearSessionCookies?.(previousOrigin),
                ),
              );
              syncStore.setCacheSession(previousOrigin, null);
            }
          }
          currentInstanceOrigin = nextOrigin;
          pendingHome = undefined;
        } catch (error) {
          if (pendingHome === pending) await discardPendingHome();
          throw error;
        }
      } catch (error) {
        // The exchange can finish after a cancellation or before a failed
        // cookie install. Its PAT also owns any newly enrolled machine.
        if (result.tokenId)
          await opts
            .revokeSession?.(nextOrigin, result.tokenId, result.sessionToken)
            .catch(() => {});
        const signupTarget = opts.signupTarget ?? getDesktopSignupTarget();
        if (
          origin === signupTarget.signupOrigin &&
          !(error instanceof SignInError)
        ) {
          throw new SignInError("error", nextOrigin);
        }
        throw error;
      }
      completeSignIn();
      opts.busSupervisor?.start(nextOrigin, machine, machine?.machine_id);
      startRoster(result.sessionToken);
      ensureFlagPollTimer();
      if (options.awaitFlags) {
        await startOrRefreshLiveSync(result.sessionToken, true).catch(() => {});
      } else {
        // This push precedes the IPC reply. DesktopApp keeps interactive
        // sign-in on the waiting card until that reply starts setup.
        notifyStateChanged();
        void startOrRefreshLiveSync(result.sessionToken, true);
      }
      await Promise.allSettled(cleanup);
      return { ok: true, instanceOrigin: currentInstanceOrigin };
    } finally {
      if (signInCommittingGeneration === generation) {
        signInCommittingGeneration = null;
      }
    }
  }

  registerDesktopIpc({
    ipcMain: opts.ipcMain,
    expectedSender: opts.expectedSender,
    allowedInstanceOrigins: getAllowedInstanceOrigins,
    allowDevHttp: opts.allowDevHttp,
    dialog: opts.dialog,
    tokenStore: opts.tokenStore,
    tokenKey,
    tabs: {
      list: () => wrappedTabManager.getTabBarSnapshot(),
      openExternally: (id) => signedIn && wrappedTabManager.openExternally(id),
      retry: async (id) => signedIn && wrappedTabManager.retryTab(id),
      open: (url) => {
        const opened = wrappedTabManager.openTab(url);
        notifyStateChanged();
        return opened;
      },
      close: closeTab,
      navigateHistory,
      activate: (tabId) => {
        const ok = wrappedTabManager.activateTab(tabId);
        notifyStateChanged();
        return ok;
      },
    },
    auth: {
      getLoadError: () => tabManager.getTabBarSnapshot().homeTab.loadError,
      getIssue: () =>
        authIssue ??
        (signedIn && tabManager.getTabBarSnapshot().homeTab.loadFailed
          ? "unreachable"
          : undefined),
      retry: async () => {
        if (signedIn)
          return wrappedTabManager.retryTab(
            tabManager.getTabBarSnapshot().homeTab.id,
          );
        if (authIssue !== "keychain_unavailable") return false;
        restore = undefined;
        await ensureRestored();
        notifyStateChanged();
        return signedIn;
      },
      isSignedIn: async () => {
        if (signInGeneration === 0) await ensureRestored();
        return signedIn;
      },
      startSignIn: async (origin) => {
        const generation = ++signInGeneration;
        signInCommittingGeneration = null;
        cancelConnectorSession();
        void discardPendingHome();
        const result = await opts.signInRunner(origin);
        return commitSignIn(origin, result, generation);
      },
      getInstanceOrigin: () => currentInstanceOrigin,
      getSavedInstanceOrigin: () =>
        opts.instanceConfigStore?.getInstanceOrigin() ?? null,
      getSignupOrigin: () => {
        const signupTarget = opts.signupTarget ?? getDesktopSignupTarget();
        return signupTarget.env === "staging"
          ? signupTarget.signupOrigin
          : undefined;
      },
      getHostedBaseDomain: () => {
        const signupTarget = opts.signupTarget ?? getDesktopSignupTarget();
        return signupTarget.env === "staging"
          ? signupTarget.hostedBaseDomain
          : undefined;
      },
      reopenSignIn: async () => {
        if (
          !stopped &&
          signInCommittingGeneration !== null &&
          signInCommittingGeneration === signInGeneration
        ) {
          return { ok: true };
        }
        return { ok: Boolean(await opts.reopenSignIn?.()) };
      },
      cancelSignIn: async () => {
        signInGeneration += 1;
        signInCommittingGeneration = null;
        cancelConnectorSession();
        await Promise.all([discardPendingHome(), opts.cancelSignIn?.()]);
      },
      onSignOut: async () => {
        deepLinkRouteGeneration += 1;
        clearWorkspace();
        opts.tabSession?.clear();
        closingTab = undefined;
        pendingLink = undefined;
        syncStore.setCacheSession(currentInstanceOrigin, null);
        signInGeneration += 1;
        signInCommittingGeneration = null;
        signedIn = false;
        desktopFirstOnboarding = false;
        wizardOnboarding = false;
        wizardResumeStep4 = false;
        const busStop = opts.busSupervisor?.stop(true);
        const origin = currentInstanceOrigin;
        const stdioStop = opts.localStdioRelay
          ?.shutdownInstance(origin)
          .catch(() => {});
        const revoke = storedSession(origin).then((saved) =>
          revokeSaved(origin, saved),
        );
        if (instanceCoordinator) {
          const activeInst = instanceCoordinator.getInstanceByOrigin(origin);
          if (activeInst) {
            opts.tokenStore.delete(originTokenKey(activeInst.instanceId));
            await opts.onCloseInstanceWindows?.(activeInst.instanceId);
            if (opts.instanceRegistryStore) {
              const state = opts.instanceRegistryStore.getState();
              if (
                state.instances.some(
                  (i) => i.instanceId === activeInst.instanceId,
                )
              ) {
                opts.instanceRegistryStore.save(
                  updateInstanceStatus(state, activeInst.instanceId, "paused"),
                );
              }
            }
          }
        }
        stopRoster();
        refreshTrayMenu();
        resetViews();
        authIssue = undefined;
        syncBoundsAndVisibility();
        clearFlagPollTimer();
        stopLiveSync();
        resetBootstrapState();
        const clearingCurrent =
          pendingHome?.installed && pendingHome.origin === origin;
        const cleanup = discardPendingHome();
        await (clearingCurrent
          ? cleanup
          : writeCookies(() => opts.onClearSessionCookies?.(origin)));
        await (stdioStop
          ? Promise.all([busStop, revoke, stdioStop])
          : Promise.all([busStop, revoke]));
        notifyStateChanged();
      },
    },
    connectors: {
      detect: async (refresh) => {
        const session = connectorSession();
        const detected = await opts.detectConnectorsFn(refresh);
        if (session !== connectorSession()) return;
        const count = detected.filter((c) => c.status === "connected").length;
        if (session && count !== connectedAppCount) {
          connectedAppCount = count;
          notifySidebar();
        }
        return session && opts.guidedApps
          ? [...detected, ...opts.guidedApps()]
          : detected;
      },
      copy: (id) => {
        const origin = signedInOrigin();
        if (!origin || !opts.copyConnectorFn)
          throw new Error("Copy unavailable");
        opts.copyConnectorFn(origin, id);
      },
      disconnect: async (id) => {
        if (!signedInOrigin() || !opts.disconnectConnectorFn)
          throw new Error("Disconnect unavailable");
        const result = await opts.disconnectConnectorFn(id);
        notifyStateChanged();
        return result;
      },
      recover: async (id, action) => {
        if (!signedInOrigin()) throw new Error("Sign in to connect");
        if (action === "open-proof") {
          const origin = signedInOrigin();
          const generation = signInGeneration;
          const row = (await opts.detectConnectorsFn()).find(
            (r) => r.id === id,
          );
          const artifact = row?.proof?.artifactId;
          if (
            !origin ||
            generation !== signInGeneration ||
            row?.status !== "connected" ||
            !artifact ||
            !/^[1-9A-HJ-NP-Za-km-z]{16}$/.test(artifact)
          )
            throw new Error("Open the proof from the connected app.");
          showArtifact(`${origin}/a/${artifact}`, "Hello");
          return { ok: true };
        }
        return connectApp(id, action);
      },
      connect: connectApp,
      updateAll: async () => {
        const session = connectorSession();
        if (!session) throw new Error("Sign in to connect");
        const detected = await opts.detectConnectorsFn();
        let updated = 0;
        for (const item of detected) {
          if (session.aborted) break;
          if (item.detected && item.status === "update_available") {
            const res = await opts.connectConnectorFn(item.id);
            if (!session.aborted && res.ok) updated += 1;
          }
        }
        if (!session.aborted) notifyStateChanged();
        return { updated };
      },
      restartApp: (id) => {
        const restart = opts.restartConnectorAppFn;
        if (!restart) {
          return Promise.resolve<RestartConnectorAppResult>({
            ok: false,
            id,
            reason: "unsupported",
          });
        }
        // A second click while the app is still quitting joins the first.
        const running = restartsInFlight.get(id);
        if (running) return running;
        const run = restart(id).finally(() => {
          restartsInFlight.delete(id);
          notifyStateChanged();
        });
        restartsInFlight.set(id, run);
        return run;
      },
      download: (id) => {
        const urls: Partial<Record<ConnectorId, string>> = {
          "claude-desktop": "https://claude.com/download",
          vscode: "https://code.visualstudio.com/download",
          cursor: "https://cursor.com/download",
          "claude-code": "https://code.claude.com/docs/en/setup",
          codex: "https://developers.openai.com/codex/cli/",
          antigravity: "https://antigravity.google/download",
          opencode: "https://opencode.ai",
          windsurf: "https://windsurf.com",
        };
        const url = urls[id];
        if (url) opts.shell.openExternal(url);
      },
      openDocs: (connectorId: ConnectorDocsId) => {
        const docsUrl = CONNECTOR_DOCS_URLS[connectorId];
        opts.shell.openExternal(docsUrl);
        return { ok: true };
      },
    },
    folders: {
      addPickedFolder,
      list: () => listFolderSummaries(true),
      // Only a thumbnail of a mapped page from the current signed-in origin.
      // No arbitrary URL, redirects, SVG, credentials or file paths cross IPC.
      async thumbnail(id, artifactId) {
        const origin = signedInOrigin();
        const engine = liveSyncEngine;
        if (
          !engine ||
          !origin ||
          liveSyncActiveOrigin !== origin ||
          !syncStore.hasFolderArtifact(origin, id, artifactId)
        )
          return null;
        const current = () =>
          engine === liveSyncEngine &&
          origin === signedInOrigin() &&
          syncStore.hasFolderArtifact(origin, id, artifactId);
        try {
          const token = await getStoredSessionToken();
          if (!token || !current()) return null;
          const response = await (opts.fetchFn ?? fetch)(
            origin +
              "/api/v1/artifacts/" +
              encodeURIComponent(artifactId) +
              "/thumbnail",
            {
              headers: { Authorization: `Bearer ${token}` },
              redirect: "error",
              signal: AbortSignal.timeout(5000),
            },
          );
          const mime = response.headers.get("content-type");
          const size = Number(response.headers.get("content-length"));
          if (
            !response.ok ||
            !response.body ||
            !mime ||
            !/^image\/(webp|png|jpeg|gif)$/.test(mime) ||
            !(size > 0 && size <= 1024 * 1024)
          ) {
            await response.body?.cancel();
            return null;
          }
          const reader = response.body.getReader();
          const chunks: Uint8Array[] = [];
          let length = 0;
          while (true) {
            const { done, value } = await reader.read();
            if (done) break;
            length += value.byteLength;
            if (length > size) {
              await reader.cancel();
              return null;
            }
            chunks.push(value);
          }
          return length === size && current()
            ? "data:" +
                mime +
                ";base64," +
                Buffer.concat(chunks).toString("base64")
            : null;
        } catch {
          return null;
        }
      },
      async newDoc(id) {
        const engine = liveSyncEngine;
        const origin = signedInOrigin();
        if (!engine || !origin || liveSyncActiveOrigin !== origin)
          return { ok: false };
        const rec = syncStore.getFolder(origin, id);
        if (!rec || rec.paused || syncStore.getPrompt(origin, id))
          return { ok: false };
        try {
          const stat = lstatSync(rec.rootPath);
          if (
            !stat.isDirectory() ||
            realpathSync.native(rec.rootPath) !== rec.rootPath ||
            (rec.rootId && diskIdentity(stat) !== rec.rootId)
          )
            throw new Error();
          // Never reuse a mapped name (including a pending delete), or follow
          // an existing symlink. Concurrent requests compete via O_EXCL.
          for (let index = 1; index <= 10000; index++) {
            const name = index === 1 ? "Untitled.md" : `Untitled ${index}.md`;
            if (syncStore.getFile(origin, id, name)) continue;
            try {
              writeFileSync(join(rec.rootPath, name), "", {
                flag: "wx",
                mode: 0o600,
              });
            } catch (err) {
              if ((err as NodeJS.ErrnoException).code === "EEXIST") continue;
              throw err;
            }
            const paths = pendingDocs.get(id) ?? new Set<string>();
            paths.add(name);
            pendingDocs.set(id, paths);
            void engine.syncNow(id);
            return { ok: true };
          }
        } catch {
          void engine.syncNow(id);
        }
        return { ok: false, errorMessage: FOLDER_UNAVAILABLE };
      },
      async locate(id) {
        const origin = signedInOrigin();
        const engine = liveSyncEngine;
        if (!origin || !engine || !syncStore.getFolder(origin, id))
          return { ok: false };
        const picked = await opts.dialog.showOpenDialog({
          title: "Locate folder...",
          properties: ["openDirectory"],
        });
        if (picked.canceled || !picked.filePaths[0]) return { canceled: true };
        if (engine !== liveSyncEngine || origin !== signedInOrigin())
          return { ok: false };
        const rec = syncStore.getFolder(origin, id);
        if (
          !rec ||
          rec.paused ||
          !syncStore.locateFolder(origin, id, picked.filePaths[0])
        )
          return { ok: false };
        engine.stopFolder(id);
        folderScanCache.delete(id);
        void engine.startFolder(id);
        return { ok: true };
      },
      remove: (folderId) => {
        pendingDocs.delete(folderId);
        pendingRetryFolderIds.delete(folderId);
        liveSyncEngine?.stopFolder(folderId);
        folderSnapshots.delete(folderId);
        syncStore.removeFolder(currentInstanceOrigin, folderId);
        folderScanCache.delete(folderId);
        syncOfflineState();
        notifyStateChanged();
        return { ok: true };
      },
      reveal: (folderId) => {
        const rec = syncStore.getFolder(currentInstanceOrigin, folderId);
        if (!rec) return { ok: false };
        opts.shell.showItemInFolder(rec.rootPath);
        return { ok: true };
      },
      pause: (folderId) => {
        if (liveSyncEngine) {
          liveSyncEngine.pauseFolder(folderId);
        } else {
          syncStore.setFolderPaused(currentInstanceOrigin, folderId, true);
        }
        syncOfflineState();
        notifyStateChanged();
        return { ok: true };
      },
      resume: (folderId) => {
        if (liveSyncEngine) {
          void liveSyncEngine.resumeFolder(folderId);
        } else {
          syncStore.setFolderPaused(currentInstanceOrigin, folderId, false);
        }
        notifyStateChanged();
        return { ok: true };
      },
      retry: (folderId) => {
        const rec = syncStore.getFolder(currentInstanceOrigin, folderId);
        if (!rec) return { ok: false };
        scanAndCacheFolderSafe(rec.folderId, rec.rootPath);
        if (opts.localSyncEnabled !== false && signedIn) {
          pendingRetryFolderIds.add(folderId);
          ensureFlagPollTimer();
          void startOrRefreshLiveSync();
        }
        notifyStateChanged();
        return { ok: true };
      },
    },
    app: {
      workspace: async (req) => {
        if (!signedInOrigin()) return;
        if (req.action === "open") {
          openWorkspaceTab(`${currentInstanceOrigin}/a/${req.id}`);
          show("workspace");
          return;
        }
        if (req.action === "export") return command(req.action);
        return files.action(req);
      },
      drop: (paths) => files.drop(paths),
      cachedDocs: () => {
        const session = cacheSession();
        return session
          ? syncStore.cachedDocs(currentInstanceOrigin, session)
          : [];
      },
      readCachedDoc: (artifactId) => {
        const session = cacheSession();
        return session
          ? syncStore.readCachedDoc(currentInstanceOrigin, session, artifactId)
          : null;
      },
      settings: async (action, section) => {
        const origin = signedInOrigin();
        if (!origin) throw new Error("Sign in to open settings");
        if (
          action === "desktop" ||
          action === "dismiss" ||
          action === "profile" ||
          action === "members" ||
          action === "return"
        ) {
          return openSettingsScope(action, section);
        }
        if (action === "diagnostics") {
          return opts.settings?.("diagnostics", {
            origin,
            offline,
            helperState: opts.busSupervisor?.getStatus().state,
          });
        }
        if (action !== "restart" && action !== "recheck")
          return opts.settings?.(action);
        const bus = opts.busSupervisor;
        if (!bus) throw new Error("Bus unavailable");
        const generation = signInGeneration;
        const saved = await storedSession(origin);
        if (
          !saved ||
          generation !== signInGeneration ||
          origin !== signedInOrigin()
        )
          throw new Error("Session changed");
        await bus.recheck?.();
        const { state } = bus.getStatus();
        if (
          action === "recheck" ||
          state === "running" ||
          state === "starting" ||
          generation !== signInGeneration ||
          origin !== signedInOrigin()
        )
          return;
        await bus.stop();
        if (generation === signInGeneration && origin === signedInOrigin())
          bus.start(origin, undefined, saved.machineId);
      },
      quit: handleCloseAttempt,
      status: () => ({
        offline,
        liveAgentCount: liveAgentsSnapshot.count,
        liveAgents: liveAgentsSnapshot.agents,
        localSyncEnabled:
          signedIn &&
          liveSyncEngine !== null &&
          liveSyncActiveOrigin === currentInstanceOrigin,
        desktopFirstOnboarding: signedIn && desktopFirstOnboarding,
        wizardOnboarding: signedIn && wizardOnboarding,
        wizardResumeStep4: signedIn && wizardOnboarding && wizardResumeStep4,
        contextBootstrapEnabled: isContextBootstrapEnabled(),
        memoryDistillEnabled: isMemoryDistillEnabled(),
        workspaceHosted: isWorkspaceHosted(),
        update: opts.appHost.updateState?.(),
        busStatus: opts.busSupervisor?.getStatus() ?? null,
      }),
      checkUpdates: async () =>
        opts.appHost.checkUpdates
          ? opts.appHost.checkUpdates()
          : { status: "idle" },
      restartToUpdate: async () => {
        if (
          quitting ||
          checking ||
          closingTab ||
          pendingUpdate ||
          opts.appHost.updateState?.().status !== "ready"
        )
          return { ok: false };
        checking = true;
        const generation = ++decisionGeneration;
        try {
          const decision = await wrappedTabManager.requestQuit({
            flushDirty: opts.flushDirtyTabs,
          });
          if (generation !== decisionGeneration) return { ok: false };
          pendingUpdate = true;
          if (decision.action === "prompt") {
            viewVisible = false;
            syncBoundsAndVisibility();
            opts.windowHost.sendToChrome("app:quit-guard", {
              dirtyTabs: decision.dirtyTabs,
              reason: "update",
            });
            return {
              ok: false,
              blockedByDirtyTabs: true,
              dirtyTabs: decision.dirtyTabs,
            };
          }
          return { ok: await shutdownAndQuit() };
        } finally {
          checking = false;
        }
      },
      submitQuitDecision: async (decision: QuitDecisionAction) => {
        const generation = ++decisionGeneration;
        if (decision === "cancel") {
          pendingUpdate = false;
          closingTab = undefined;
          viewVisible = true;
          syncBoundsAndVisibility();
          return { ok: true };
        }
        const tabId = closingTab;
        if (decision === "wait-and-save") {
          const retry = await wrappedTabManager.requestQuit({
            tabId,
            waitForSave: true,
            flushDirty: opts.flushDirtyTabs,
          });
          // Cancel, discard, sign-out or a newer decision wins during a save.
          if (generation !== decisionGeneration || tabId !== closingTab)
            return { ok: false };
          if (retry.action === "prompt") return retry;
        }
        if (tabId) return { ok: await closeTab(tabId, true) };
        return (await shutdownAndQuit())
          ? { ok: true }
          : { ok: false, updateUnavailable: true };
      },
      setViewVisible: async (visible, tabBackdrop) => {
        // The native child sits above HTML popovers. Keep a still of just
        // the current view behind Open Tabs, in privileged chrome only.
        const tabId = tabManager.getTabBarSnapshot().activeTabId;
        const view = viewsByTabId.get(tabId);
        const generation = signInGeneration;
        const capture =
          !visible &&
          viewVisible &&
          tabBackdrop &&
          view?.workspaceContents &&
          isWorkspaceDocument(view.workspaceContents, signedInOrigin())
            ? view.captureBackdrop?.()
            : undefined;
        viewVisible = visible;
        syncBoundsAndVisibility();
        const backdrop = await capture?.catch(() => undefined);
        if (
          !viewVisible &&
          signedInOrigin() &&
          generation === signInGeneration &&
          tabId === tabManager.getTabBarSnapshot().activeTabId &&
          backdrop
        )
          return { ok: true, backdrop };
        return { ok: true };
      },
    },
    window: {
      minimize: () => {
        opts.windowHost.minimize();
        return { ok: true };
      },
      maximize: () => {
        opts.windowHost.maximize();
        return { ok: true };
      },
      close: () => {
        opts.windowHost.close();
        return { ok: true };
      },
    },
    capture: {
      openQuickCapture: () => openQuickCapture(),
      listFolders: () => listCaptureFolders(),
      quickSave: (payload) => quickSave(payload),
    },
    ...(instanceCoordinator
      ? {
          instances: {
            list: () => instanceCoordinator.list(),
            add: (input) => instanceCoordinator.addInstance(input),
            switch: (instanceId) => {
              deepLinkRouteGeneration += 1;
              return switchToInstance(instanceId);
            },
            openWindow: async (instanceId) => {
              const target = instanceCoordinator.getInstance(instanceId);
              if (!target) {
                return instanceCoordinator.openInstanceWindow(instanceId);
              }
              if (target.status !== "connected") {
                return {
                  ok: false as const,
                  code: "INSTANCE_NOT_CONNECTED" as const,
                  error: `Sign in to ${target.origin} before opening a new window.`,
                };
              }
              if (!opts.onOpenInstanceWindow && !opts.instanceCoordinator) {
                return {
                  ok: false as const,
                  code: "WINDOW_UNSUPPORTED" as const,
                  error: "Opening a separate window is unavailable.",
                };
              }
              try {
                return await instanceCoordinator.openInstanceWindow(instanceId);
              } catch (error) {
                return {
                  ok: false as const,
                  error:
                    error instanceof Error
                      ? error.message
                      : "Could not open instance in a new window.",
                };
              }
            },
            signOut: async (instanceId) => {
              const targetBefore = instanceCoordinator.getInstance(instanceId);
              const wasActive = targetBefore?.origin === currentInstanceOrigin;
              const res = await instanceCoordinator.signOutInstance(instanceId);
              await opts.onCloseInstanceWindows?.(instanceId);
              const nextConnected = res.snapshot.instances.find(
                (i) => i.status === "connected",
              );
              if (wasActive || !nextConnected) {
                if (nextConnected) {
                  await switchToInstance(nextConnected.instanceId);
                } else {
                  await teardownSignedInRuntime(true);
                }
              }
              return {
                ...res,
                requiresSignIn: !nextConnected,
                snapshot: instanceCoordinator.list(),
              };
            },
            remove: async (instanceId) => {
              const targetBefore = instanceCoordinator.getInstance(instanceId);
              const wasActive = targetBefore?.origin === currentInstanceOrigin;
              const res = await instanceCoordinator.removeInstance(instanceId);
              if (targetBefore?.origin) {
                await opts.localStdioRelay
                  ?.shutdownInstance(targetBefore.origin)
                  .catch(() => {});
              }
              await opts.onCloseInstanceWindows?.(instanceId);
              if (res.remainingCount === 0) {
                opts.instanceConfigStore?.clearInstanceOrigin?.();
                await teardownSignedInRuntime(true);
              } else if (wasActive) {
                const preferred = res.snapshot.activeInstanceId
                  ? res.snapshot.instances.find(
                      (i) => i.instanceId === res.snapshot.activeInstanceId,
                    )
                  : undefined;
                const nextConnected =
                  preferred?.status === "connected"
                    ? preferred
                    : res.snapshot.instances.find(
                        (i) => i.status === "connected",
                      );
                if (nextConnected) {
                  await switchToInstance(nextConnected.instanceId);
                } else {
                  await teardownSignedInRuntime(true);
                }
              }
              if (targetBefore?.origin && opts.onClearInstancePartitionData) {
                const removedPartition = partitionForInstanceOrigin(
                  targetBefore.origin,
                  { allowDevHttp: opts.allowDevHttp },
                );
                await Promise.resolve()
                  .then(() =>
                    opts.onClearInstancePartitionData?.(
                      targetBefore.origin,
                      removedPartition,
                    ),
                  )
                  .catch(() => {});
              }
              const latest = instanceCoordinator.list();
              return {
                ...res,
                requiresSignIn:
                  res.remainingCount === 0 ||
                  !latest.instances.some((i) => i.status === "connected"),
                snapshot: latest,
              };
            },
            getConnectorGrants: (connectorId) =>
              instanceCoordinator.getConnectorGrants(
                connectorId as ConnectorId,
              ),
            setConnectorGrants: (connectorId, instanceIds) =>
              instanceCoordinator.setConnectorGrants(
                connectorId as ConnectorId,
                instanceIds,
              ),
            listFolders: (instanceId) =>
              instanceCoordinator.listFolders(instanceId),
            addPickedFolder: (instanceId, pickedPath) => {
              const res = instanceCoordinator.addFolderForInstance(
                instanceId,
                pickedPath,
              );
              if (
                res.ok &&
                res.folder.instanceOrigin === currentInstanceOrigin
              ) {
                scanAndCacheFolderSafe(
                  res.folder.folderId,
                  res.folder.rootPath,
                );
                if (
                  liveSyncEngine &&
                  liveSyncActiveOrigin === currentInstanceOrigin
                ) {
                  void liveSyncEngine.startFolder(res.folder.folderId);
                }
                notifyStateChanged();
              }
              return res;
            },
            removeFolder: (instanceId, folderId) =>
              instanceCoordinator.removeFolderForInstance(instanceId, folderId),
            pauseFolder: (instanceId, folderId) =>
              instanceCoordinator.pauseFolderForInstance(instanceId, folderId),
            resumeFolder: (instanceId, folderId) =>
              instanceCoordinator.resumeFolderForInstance(instanceId, folderId),
            retryFolder: (instanceId, folderId) =>
              instanceCoordinator.retryFolderForInstance(instanceId, folderId),
          },
        }
      : {}),
    memoryScan: memoryBootstrap,
  });
  coordinatorReady = true;

  async function openQuickCapture(): Promise<{
    ok: boolean;
    clipboardPreview: QuickCapturePayload | null;
  }> {
    if (stopped) {
      return { ok: false, clipboardPreview: null };
    }
    const origin = signedInOrigin();
    if (!origin) {
      throw new Error("Sign in to use Quick Capture.");
    }
    let clipboardPreview: QuickCapturePayload | null = null;
    try {
      clipboardPreview = opts.readClipboardCapture?.() ?? null;
    } catch {
      clipboardPreview = null;
    }
    opts.windowHost.focus();
    opts.windowHost.sendToChrome("app:state-changed", {
      screen: "quick-capture",
      clipboardPreview,
    });
    return { ok: true, clipboardPreview };
  }

  async function listCaptureFolders() {
    const generation = signInGeneration;
    const origin = signedInOrigin();
    if (!origin) {
      throw new Error("Sign in to load folders.");
    }
    const token = await getStoredSessionToken();
    if (
      !token ||
      generation !== signInGeneration ||
      origin !== signedInOrigin()
    ) {
      throw new Error("Sign in to load folders.");
    }
    const folders = await listQuickCaptureFolders({
      origin,
      token,
      fetchFn: opts.fetchFn ?? fetch,
    });
    if (generation !== signInGeneration || origin !== signedInOrigin()) {
      throw new Error("Session changed while loading folders.");
    }
    return folders;
  }

  async function quickSave(payload: QuickCapturePayload) {
    const generation = signInGeneration;
    const origin = signedInOrigin();
    if (!origin) {
      throw new Error("Sign in to save a quick capture.");
    }
    const token = await getStoredSessionToken();
    if (
      !token ||
      generation !== signInGeneration ||
      origin !== signedInOrigin()
    ) {
      throw new Error("Sign in to save a quick capture.");
    }
    const saved = await saveQuickCapture({
      origin,
      token,
      payload,
      fetchFn: opts.fetchFn ?? fetch,
    });
    if (generation !== signInGeneration || origin !== signedInOrigin()) {
      throw new Error("Session changed during capture.");
    }
    return saved;
  }

  let creating = false;
  async function openSettingsScope(
    action: "desktop" | "dismiss" | "profile" | "members" | "return",
    section?: DesktopSettingsSection,
  ): Promise<boolean | { ok: true; redesign: boolean }> {
    const origin = signedInOrigin();
    if (!origin) return false;
    const tab = activeTab();
    const view = tab && viewsByTabId.get(tab.id);
    if (
      view?.workspaceContents &&
      isWorkspace(view.workspaceContents) &&
      view.command
    ) {
      try {
        if (action === "desktop") settingsOwner = view;
        if (action === "dismiss") {
          if (settingsOwner !== view) return false;
          settingsOwner = undefined;
          opts.windowHost.settingsSlot?.(view.workspaceContents, null);
        }
        const scopeDetail =
          action === "desktop" && section ? `desktop:${section}` : action;
        const result = await view.command("settings-scope", scopeDetail);
        if (action === "desktop") {
          if (settingsOwner !== view) return false;
          const redesign = Boolean(
            result && typeof result === "object" && result.redesign === true,
          );
          return redesign ? { ok: true, redesign: true } : true;
        }
        return true;
      } catch {
        if (action === "desktop") settingsOwner = undefined;
        /* A workspace running an older dashboard has no listener. */
      }
    }
    if (action === "desktop" || action === "dismiss") return false;
    if (action !== "return") openWorkspaceTab(`${origin}/settings/${action}`);
    return action !== "return";
  }

  const handleTrayAction = async (itemId: string): Promise<void> => {
    if (stopped) return;
    if (itemId === "quit") {
      await handleCloseAttempt();
      return;
    }
    const origin = signedInOrigin();
    if (!origin) {
      opts.windowHost.focus();
      return;
    }
    if (itemId.startsWith("instance:") && instanceCoordinator) {
      const instanceId = itemId.slice("instance:".length);
      const inst = instanceCoordinator.getInstance(instanceId);
      if (!inst) return;
      if (inst.status !== "connected") {
        opts.windowHost.focus();
        show("settings");
        return;
      }
      const switched = await switchToInstance(instanceId);
      if (
        switched &&
        typeof switched === "object" &&
        "ok" in switched &&
        (switched as { ok?: unknown }).ok === false
      ) {
        opts.windowHost.focus();
        show("settings");
        return;
      }
      opts.windowHost.focus();
      show("workspace");
      return;
    }
    if (itemId === "open-workspace") {
      wrappedTabManager.activateTab(tabManager.getTabBarSnapshot().homeTab.id);
      sendTabs();
      show("workspace");
    } else if (itemId === "settings") {
      await openSettingsScope("profile");
      show("workspace");
    } else if (itemId === "quick-open" || itemId === "agents") {
      show(itemId === "agents" ? "connectors" : itemId);
    } else if (itemId === "quick-capture") {
      await openQuickCapture();
    } else if (itemId === "needs-decision") {
      const first = feed?.decisions()[0];
      if (first) feed?.select(first.id);
    } else if (itemId.startsWith("decision:")) {
      feed?.select(itemId.slice("decision:".length));
    } else if (itemId === "new-doc" && !creating) {
      creating = true;
      const active = feed;
      try {
        const token = await getStoredSessionToken();
        if (!token || active !== feed || origin !== signedInOrigin()) return;
        const url = await newDocument(origin, token, opts.fetchFn ?? fetch);
        if (active === feed) showArtifact(url, "Untitled");
      } finally {
        creating = false;
      }
    } else if (liveSyncEngine && liveSyncActiveOrigin === origin) {
      if (itemId.startsWith("folder:")) {
        const folderId = itemId.slice("folder:".length);
        if (syncStore.getFolder(origin, folderId)) show("folder", folderId);
        return;
      }
      const records = syncStore.listFolders(origin);
      const allPaused = records.every((r) => r.paused);
      for (const rec of records) {
        if (itemId !== "toggle-pause" && itemId !== `pause:${rec.folderId}`)
          continue;
        if (itemId === "toggle-pause" ? allPaused : rec.paused)
          void liveSyncEngine.resumeFolder(rec.folderId);
        else liveSyncEngine.pauseFolder(rec.folderId);
      }
      syncOfflineState();
      notifyStateChanged();
    }
  };

  return {
    connectorSession,
    connectionQuery: (origin, start, prove) =>
      desktopRequest(
        origin,
        R.desktopConnections,
        start ? (prove ? { prove: start } : { start }) : undefined,
      ),
    tabManager: wrappedTabManager,
    navigateHistory,
    cancelSwipe() {
      for (const view of viewsByTabId.values()) view.cancelSwipe?.();
    },
    handleWorkspaceLink,
    openFile,
    command,
    isWorkspace,
    syncStore,
    start() {
      opts.busSupervisor?.subscribe?.(notifyStateChanged);
      syncBoundsAndVisibility();
      refreshTrayMenu();
      void ensureRestored();
    },
    stop() {
      stopOnce();
    },
    handleWindowResize() {
      syncBoundsAndVisibility();
    },
    closeTab,
    handleCloseAttempt,
    handleTrayAction,
    openQuickCapture,
    quickSave,
    pollFeed: () => {
      void feed?.poll();
    },
    refreshTrayMenu,
  };
}
