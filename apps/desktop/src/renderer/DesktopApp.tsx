import {
  type ConnectorDocsId,
  type ConnectorId,
  type DesktopAuthIssue,
  type DesktopLoadError,
  type QuickCapturePayload,
  QuickCapturePayloadSchema,
} from "@oa/desktop-core";
import {
  GUIDED_APPS,
  type GuidedId,
} from "@oa/desktop-core/connector-registry";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  type LiveAgentSummary,
  parseLiveAgentSummaries,
} from "../live-agents.ts";
import type { DesktopTabSummary, TabBarSnapshot } from "../main/tab-manager.ts";
import type { ImportState } from "../main/workspace-files.ts";
import type { ChromeDesktopApi } from "../preload/chrome-bridge.ts";
import { signInFailure, signInFailureOrigin } from "../sign-in.ts";
import {
  hostedBaseDomainForSignupOrigin,
  PROD_HOSTED_DOMAIN,
  parseKnownHostedDomain,
  parseKnownSignupOrigin,
  SIGNUP_ORIGIN,
} from "../signup-origin.ts";
import {
  connectedMemoryHarnessesOf,
  useBackgroundMemoryImport,
} from "./background-memory-import.ts";
import { ImportDialog } from "./components/ImportDialog.tsx";
import {
  type ConnectorGrantOption,
  InstanceDialog,
  type InstanceDialogMode,
  InstanceSwitcherPopover,
  InstancesSettingsSection,
  type InstanceUiFolder,
  type InstanceUiStatus,
  type InstanceUiSummary,
} from "./components/InstancesUi.tsx";
import {
  type QuickCaptureFolderOption,
  QuickCaptureModal,
  type QuickCaptureSaveResult,
} from "./components/QuickCaptureModal.tsx";
import {
  type Section,
  SettingsView,
  toRedesignDesktopSection,
  useSettingsPortal,
} from "./components/SettingsView.tsx";
import {
  applyConnectorOutcomes,
  type ConnectorOutcome,
  type ConnectorOutcomes,
  outcomeFromConnectError,
  outcomeFromConnectResult,
  outcomeFromRestartResult,
  reconcileRepairs,
} from "./connector-outcomes.ts";
import { type DesktopChromeScreen, DesktopShell } from "./DesktopShell.tsx";
import { useDialogFocusTrap } from "./hooks/useDialogFocusTrap.ts";
import { detectNativeChrome } from "./native-chrome.ts";
import type {
  BusState,
  ConnectorItemState,
  ConnectorUiStatus,
  DesktopOs,
  DesktopTheme,
  FolderArtifact,
  QuickOpenItem,
  SignInMode,
  SkippedFileEntry,
  SoloRecovery,
  SyncedFolderState,
  UpdateBannerState,
} from "./types.ts";
import { formatSavedWorkspaceInput } from "./workspace-address.ts";

const DEFAULT_ORIGIN = "https://open-artifacts.app";

const SWITCH_ERRORS: Partial<Record<SignInMode, string>> = {
  timeout: "Sign-in timed out. Start a new sign-in to connect this workspace.",
  denied: "The connection was declined in your browser. You can try again.",
  cancelled: "Sign-in cancelled.",
  expired: "This link has expired. Sign in again.",
  error: "Sign-in failed. Try again.",
};

const EMPTY_TAB_SNAPSHOT: TabBarSnapshot = {
  homeTab: {
    id: "tab_home",
    url: `${DEFAULT_ORIGIN}/`,
    title: "Home",
    zone: "server",
    pinned: true,
    dirty: false,
  },
  visibleTabs: [],
  overflowTabs: [],
  activeTabId: "tab_home",
  dirtyTabIds: [],
};

const VALID_CONNECTOR_STATUSES = new Set<ConnectorUiStatus>([
  "settings_added",
  "auth",
  "wrong",
  "timeout",
  "checking",
  "unreadable",
  "connected",
  "not_installed",
  "installed",
  "config_error",
  "needs_reconnect",
  "update_available",
  "restart_needed",
  "failed",
  "remote_only",
]);

const VALID_FOLDER_STATUSES = new Set<SyncedFolderState["status"]>([
  "synced",
  "syncing",
  "paused",
  "error",
]);

function detectOs(): DesktopOs {
  if (typeof navigator !== "undefined" && /Win/i.test(navigator.platform)) {
    return "win";
  }
  return "mac";
}

function detectTheme(): DesktopTheme {
  if (
    typeof window !== "undefined" &&
    window.matchMedia?.("(prefers-color-scheme: dark)").matches
  ) {
    return "dark";
  }
  return "light";
}

function parseWorkspaceOriginOrUndefined(value: unknown): string | undefined {
  if (typeof value !== "string" || !value.trim()) return undefined;
  try {
    const parsed = new URL(value);
    if (!parsed.hostname) return undefined;
    if (parsed.protocol === "https:") return parsed.origin;
    if (
      parsed.protocol === "http:" &&
      (parsed.hostname === "127.0.0.1" ||
        parsed.hostname === "localhost" ||
        parsed.hostname === "[::1]")
    ) {
      return parsed.origin;
    }
    return undefined;
  } catch {
    return undefined;
  }
}

const AUTH_ISSUES = new Set<DesktopAuthIssue>([
  "expired",
  "keychain_unavailable",
  "unreachable",
]);

function parseAuthStatus(raw: unknown): {
  signedIn: boolean;
  instanceOrigin?: string;
  issue?: DesktopAuthIssue;
  loadError?: DesktopLoadError;
  signupOrigin?: string;
  hostedBaseDomain?: string;
} {
  if (!raw || typeof raw !== "object") {
    return { signedIn: false };
  }
  const obj = raw as Record<string, unknown>;
  const issue = AUTH_ISSUES.has(obj.issue as DesktopAuthIssue)
    ? (obj.issue as DesktopAuthIssue)
    : undefined;
  const signupOrigin = parseKnownSignupOrigin(obj.signupOrigin);
  const hostedBaseDomain =
    obj.hostedBaseDomain !== undefined
      ? parseKnownHostedDomain(obj.hostedBaseDomain)
      : signupOrigin
        ? hostedBaseDomainForSignupOrigin(signupOrigin)
        : undefined;
  return {
    signedIn: obj.signedIn === true,
    instanceOrigin: parseWorkspaceOriginOrUndefined(obj.instanceOrigin),
    issue,
    // The main process sends it only while the workspace is unreachable.
    loadError:
      issue === "unreachable" ? parseLoadError(obj.loadError) : undefined,
    signupOrigin,
    hostedBaseDomain,
  };
}

/** Reads `{ ok }` from a tab retry; anything else counts as a failed retry. */
function parseOk(raw: unknown): boolean {
  return (
    !!raw && typeof raw === "object" && (raw as { ok?: unknown }).ok === true
  );
}

/**
 * Reads `{ ok, needsRelaunch }` from `auth.retry()`. `needsRelaunch` means the
 * keychain will not answer until the app is reopened: the retry failed, and
 * the Keychain card's banner and its "quit and reopen" line say what to do.
 */
function parseAuthRetry(raw: unknown): { ok: boolean; needsRelaunch: boolean } {
  const needsRelaunch =
    !!raw &&
    typeof raw === "object" &&
    (raw as { needsRelaunch?: unknown }).needsRelaunch === true;
  return { ok: parseOk(raw) && !needsRelaunch, needsRelaunch };
}

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

/**
 * Reads `loadError: { url, code }`: the address that failed to load and the
 * network error. A part that is missing is left empty and is not drawn.
 */
function parseLoadError(raw: unknown): DesktopLoadError | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const obj = raw as Record<string, unknown>;
  const url = nonEmptyString(obj.url) ?? "";
  const code = nonEmptyString(obj.code) ?? "";
  return url || code ? { url, code } : undefined;
}

function parseTabSummary(raw: unknown): DesktopTabSummary | null {
  if (!raw || typeof raw !== "object") return null;
  const obj = raw as Record<string, unknown>;
  if (
    typeof obj.id !== "string" ||
    typeof obj.url !== "string" ||
    typeof obj.title !== "string"
  ) {
    return null;
  }
  return {
    id: obj.id,
    url: obj.url,
    title: obj.title,
    zone: obj.zone === "local-page" ? "local-page" : "server",
    canGoBack: obj.canGoBack === true,
    canGoForward: obj.canGoForward === true,
    pinned: obj.pinned === true,
    dirty: obj.dirty === true,
    ...(obj.loadFailed === true
      ? { loadFailed: true as const, loadError: parseLoadError(obj.loadError) }
      : {}),
  };
}

function parseTabBarSnapshot(raw: unknown): TabBarSnapshot | null {
  if (!raw || typeof raw !== "object") return null;
  const obj = raw as Record<string, unknown>;
  const homeTab = parseTabSummary(obj.homeTab);
  if (!homeTab || typeof obj.activeTabId !== "string") return null;
  const visibleTabs = Array.isArray(obj.visibleTabs)
    ? obj.visibleTabs
        .map(parseTabSummary)
        .filter((t): t is DesktopTabSummary => t !== null)
    : [];
  const overflowTabs = Array.isArray(obj.overflowTabs)
    ? obj.overflowTabs
        .map(parseTabSummary)
        .filter((t): t is DesktopTabSummary => t !== null)
    : [];
  const dirtyTabIds = Array.isArray(obj.dirtyTabIds)
    ? obj.dirtyTabIds.filter((id): id is string => typeof id === "string")
    : [];
  return {
    homeTab,
    visibleTabs,
    overflowTabs,
    activeTabId: obj.activeTabId,
    dirtyTabIds,
  };
}

function parseConnectors(raw: unknown): ConnectorItemState[] {
  if (!Array.isArray(raw)) return [];
  const out: ConnectorItemState[] = [];
  for (const item of raw) {
    if (!item || typeof item !== "object") continue;
    const obj = item as Record<string, unknown>;
    if (typeof obj.id !== "string" || typeof obj.displayName !== "string") {
      continue;
    }
    const status: ConnectorUiStatus =
      typeof obj.status === "string" &&
      VALID_CONNECTOR_STATUSES.has(obj.status as ConnectorUiStatus)
        ? (obj.status as ConnectorUiStatus)
        : "not_installed";
    out.push({
      id: obj.id as ConnectorItemState["id"],
      displayName: obj.displayName,
      subtitle: typeof obj.subtitle === "string" ? obj.subtitle : undefined,
      workspaceHost:
        typeof obj.workspaceHost === "string" ? obj.workspaceHost : undefined,
      configPath: typeof obj.configPath === "string" ? obj.configPath : null,
      detected: obj.detected === true,
      backup: obj.backup === true,
      configured: obj.configured === true,
      localVerified: obj.localVerified === true,
      memoryFailed: obj.memoryFailed === true,
      ...(typeof obj.canRestart === "boolean"
        ? { canRestart: obj.canRestart }
        : {}),
      error: typeof obj.error === "string" ? obj.error : undefined,
      proof:
        item.proof && typeof item.proof.delivered === "boolean"
          ? {
              artifactId:
                typeof item.proof.artifactId === "string"
                  ? item.proof.artifactId
                  : undefined,
              delivered: item.proof.delivered,
            }
          : undefined,
      status,
      note: typeof obj.note === "string" ? obj.note : undefined,
      manualSnippet:
        typeof obj.manualSnippet === "string" ? obj.manualSnippet : undefined,
    });
  }
  return out;
}

function parseSkippedFiles(raw: unknown): SkippedFileEntry[] {
  if (!Array.isArray(raw)) return [];
  const out: SkippedFileEntry[] = [];
  for (const entry of raw) {
    if (!entry || typeof entry !== "object") continue;
    const obj = entry as Record<string, unknown>;
    if (typeof obj.path === "string" && typeof obj.reason === "string") {
      out.push({ path: obj.path, reason: obj.reason });
    }
  }
  return out;
}

function parseArtifacts(raw: unknown): FolderArtifact[] {
  if (!Array.isArray(raw)) return [];
  const cards: FolderArtifact[] = [];
  for (const entry of raw) {
    if (!entry || typeof entry !== "object") continue;
    const { artifactId, relPath, format, version, state, syncedAt } = entry;
    if (
      typeof artifactId !== "string" ||
      !/^[\w-]+$/.test(artifactId) ||
      typeof relPath !== "string" ||
      !["doc", "pdf", "image", "html", "docx", "text"].includes(format) ||
      !["synced", "offline", "pending", "error"].includes(state)
    )
      continue;
    cards.push({
      artifactId,
      relPath,
      format,
      state,
      version: Number.isSafeInteger(version) && version > 0 ? version : null,
      syncedAt:
        state === "synced" && Number.isFinite(syncedAt) && syncedAt > 0
          ? syncedAt
          : null,
    });
  }
  return cards;
}

function parseFolders(raw: unknown): SyncedFolderState[] {
  if (!Array.isArray(raw)) return [];
  const out: SyncedFolderState[] = [];
  for (const item of raw) {
    if (!item || typeof item !== "object") continue;
    const obj = item as Record<string, unknown>;
    if (
      typeof obj.id !== "string" ||
      typeof obj.name !== "string" ||
      typeof obj.localPath !== "string"
    ) {
      continue;
    }
    const status: SyncedFolderState["status"] =
      typeof obj.status === "string" &&
      VALID_FOLDER_STATUSES.has(obj.status as SyncedFolderState["status"])
        ? (obj.status as SyncedFolderState["status"])
        : "synced";
    const syncedCount =
      typeof obj.syncedCount === "number" && Number.isFinite(obj.syncedCount)
        ? Math.max(0, Math.floor(obj.syncedCount))
        : 0;
    const nextRetryAt =
      typeof obj.nextRetryAt === "number" && Number.isFinite(obj.nextRetryAt)
        ? obj.nextRetryAt
        : undefined;
    const queuedEditCount =
      typeof obj.queuedEditCount === "number" &&
      Number.isSafeInteger(obj.queuedEditCount)
        ? Math.max(0, obj.queuedEditCount)
        : 0;
    let serverUnreachable: SyncedFolderState["serverUnreachable"];
    if (obj.serverUnreachable === true) {
      serverUnreachable = {
        retryInSeconds: nextRetryAt
          ? Math.max(0, Math.ceil((nextRetryAt - Date.now()) / 1000))
          : 0,
        queuedEdits: queuedEditCount,
      };
    }
    if (obj.serverUnreachable && typeof obj.serverUnreachable === "object") {
      const su = obj.serverUnreachable as Record<string, unknown>;
      if (
        typeof su.retryInSeconds === "number" &&
        Number.isFinite(su.retryInSeconds) &&
        typeof su.queuedEdits === "number" &&
        Number.isFinite(su.queuedEdits)
      ) {
        serverUnreachable = {
          retryInSeconds: Math.max(0, Math.floor(su.retryInSeconds)),
          queuedEdits: Math.max(0, Math.floor(su.queuedEdits)),
        };
      }
    }
    out.push({
      id: obj.id,
      name: obj.name,
      localPath: obj.localPath,
      syncedCount,
      hasCompletedScan: obj.hasCompletedScan === true,
      status,
      skippedFiles: parseSkippedFiles(obj.skippedFiles),
      artifacts: parseArtifacts(obj.artifacts),
      syncOff: obj.syncOff === true,
      errorMessage:
        typeof obj.errorMessage === "string" ? obj.errorMessage : undefined,
      nextRetryAt,
      queuedEditCount,
      serverUnreachable,
    });
  }
  return out;
}

function updateDescription(raw: unknown) {
  if (!raw || typeof raw !== "object" || !("automatic" in raw)) return;
  if (!raw.automatic) return "Manual downloads only.";
  if ("status" in raw) {
    switch (raw.status) {
      case "checking":
        return "Checking for updates…";
      case "downloading":
        return "Downloading automatically…";
      case "error":
        return "Update failed. Try again.";
      case "ready":
        return "Ready to restart.";
      case "up-to-date":
        return "Up to date · Automatic downloads on.";
    }
  }
  return "Automatic downloads on.";
}

function parseUpdateState(raw: unknown): UpdateBannerState {
  if (!raw || typeof raw !== "object") return { status: "idle" };
  const obj = raw as Record<string, unknown>;
  if (obj.status === "downloading" && typeof obj.version === "string") {
    const percent =
      typeof obj.percent === "number" && Number.isFinite(obj.percent)
        ? Math.max(0, Math.min(100, obj.percent))
        : 0;
    return { status: "downloading", version: obj.version, percent };
  }
  if (obj.status === "ready" && typeof obj.version === "string") {
    const releaseNotes = Array.isArray(obj.releaseNotes)
      ? obj.releaseNotes.filter((n): n is string => typeof n === "string")
      : [];
    return { status: "ready", version: obj.version, releaseNotes };
  }
  return { status: "idle" };
}

function clearPaused(outcomes: ConnectorOutcomes) {
  if (!Object.values(outcomes).some((o) => o.status === "stopped"))
    return outcomes;
  return Object.fromEntries(
    Object.entries(outcomes).filter(([, o]) => o.status !== "stopped"),
  );
}
function readBusStatus(raw: unknown): BusState | undefined {
  if (!raw || typeof raw !== "object") return;
  const value = raw as Record<string, unknown>;
  switch (value.state) {
    case "running":
      return value.hubConnected === true ? "running" : "offline";
    case "starting":
      return value.restarts ? "restarting" : "starting";
    case "error":
    case "stopped":
      return value.state;
    default:
      return;
  }
}

function parseAppStatus(raw: unknown): {
  localSyncEnabled?: boolean;
  desktopFirstOnboarding?: boolean;
  wizardOnboarding?: boolean;
  wizardResumeStep4?: boolean;
  contextBootstrapEnabled?: boolean;
  memoryDistillEnabled?: boolean;
  workspaceHosted?: boolean;
  busState?: BusState;
  offline?: boolean;
  liveAgentCount?: number;
  liveAgents?: LiveAgentSummary[];
  updateDescription?: string;
  update?: UpdateBannerState;
} {
  if (!raw || typeof raw !== "object") return {};
  const obj = raw as Record<string, unknown>;
  return {
    localSyncEnabled: obj.localSyncEnabled === true,
    desktopFirstOnboarding: obj.desktopFirstOnboarding === true,
    wizardOnboarding: obj.wizardOnboarding === true,
    wizardResumeStep4: obj.wizardResumeStep4 === true,
    contextBootstrapEnabled: obj.contextBootstrapEnabled === true,
    memoryDistillEnabled: obj.memoryDistillEnabled === true,
    workspaceHosted: obj.workspaceHosted === true,
    busState: readBusStatus(obj.busStatus),
    offline: typeof obj.offline === "boolean" ? obj.offline : undefined,
    liveAgentCount:
      typeof obj.liveAgentCount === "number" &&
      Number.isFinite(obj.liveAgentCount)
        ? Math.max(0, Math.floor(obj.liveAgentCount))
        : undefined,
    liveAgents:
      "liveAgents" in obj ? parseLiveAgentSummaries(obj.liveAgents) : undefined,
    updateDescription: updateDescription(obj.update),
    update: obj.update !== undefined ? parseUpdateState(obj.update) : undefined,
  };
}

function parseMultiInstanceSnapshot(raw: unknown): {
  activeInstanceId: string | null;
  instances: InstanceUiSummary[];
  connectorGrants: Record<string, readonly string[]>;
} | null {
  if (!raw || typeof raw !== "object") return null;
  const obj = raw as Record<string, unknown>;
  if (!Array.isArray(obj.instances)) return null;
  const instances: InstanceUiSummary[] = [];
  for (const item of obj.instances) {
    if (!item || typeof item !== "object") continue;
    const rec = item as Record<string, unknown>;
    if (
      typeof rec.instanceId !== "string" ||
      typeof rec.origin !== "string" ||
      typeof rec.label !== "string"
    ) {
      continue;
    }
    const status: InstanceUiStatus =
      rec.status === "connected" ||
      rec.status === "paused" ||
      rec.status === "needs_signin"
        ? rec.status
        : "needs_signin";
    const host =
      typeof rec.host === "string" && rec.host
        ? rec.host
        : (() => {
            try {
              return new URL(rec.origin).host;
            } catch {
              return rec.origin;
            }
          })();
    instances.push({
      instanceId: rec.instanceId,
      origin: rec.origin,
      host,
      label: rec.label,
      status,
      isActive: rec.isActive === true,
      folderCount:
        typeof rec.folderCount === "number" && Number.isFinite(rec.folderCount)
          ? Math.max(0, Math.floor(rec.folderCount))
          : 0,
      pendingChangesCount:
        typeof rec.pendingChangesCount === "number" &&
        Number.isFinite(rec.pendingChangesCount)
          ? Math.max(0, Math.floor(rec.pendingChangesCount))
          : 0,
      connectorIds: Array.isArray(rec.connectorIds)
        ? rec.connectorIds.filter(
            (id): id is ConnectorId => typeof id === "string",
          )
        : [],
      duplicateLabel: rec.duplicateLabel === true,
    });
  }
  const connectorGrants: Record<string, readonly string[]> = {};
  if (obj.connectorGrants && typeof obj.connectorGrants === "object") {
    for (const [k, v] of Object.entries(
      obj.connectorGrants as Record<string, unknown>,
    )) {
      if (Array.isArray(v)) {
        connectorGrants[k] = v.filter(
          (id): id is string => typeof id === "string",
        );
      }
    }
  }
  return {
    activeInstanceId:
      typeof obj.activeInstanceId === "string" ? obj.activeInstanceId : null,
    instances,
    connectorGrants,
  };
}

function parseInstanceFolders(raw: unknown): InstanceUiFolder[] {
  if (!Array.isArray(raw)) return [];
  const out: InstanceUiFolder[] = [];
  for (const item of raw) {
    if (!item || typeof item !== "object") continue;
    const rec = item as Record<string, unknown>;
    if (
      typeof rec.folderId !== "string" ||
      typeof rec.instanceOrigin !== "string" ||
      typeof rec.rootPath !== "string" ||
      typeof rec.displayName !== "string"
    ) {
      continue;
    }
    let instanceHost = rec.instanceOrigin;
    try {
      instanceHost = new URL(rec.instanceOrigin).host;
    } catch {
      // Keep origin string if URL parsing fails.
    }
    const status =
      rec.status === "synced" ||
      rec.status === "paused" ||
      rec.status === "pending" ||
      rec.status === "error"
        ? rec.status
        : rec.paused === true
          ? "paused"
          : "synced";
    out.push({
      folderId: rec.folderId,
      instanceId: typeof rec.instanceId === "string" ? rec.instanceId : null,
      instanceOrigin: rec.instanceOrigin,
      instanceHost,
      remoteFolderId:
        typeof rec.remoteFolderId === "string" ? rec.remoteFolderId : null,
      rootPath: rec.rootPath,
      displayName: rec.displayName,
      paused: rec.paused === true,
      status,
      pendingCount:
        typeof rec.pendingCount === "number" &&
        Number.isFinite(rec.pendingCount)
          ? Math.max(0, Math.floor(rec.pendingCount))
          : 0,
    });
  }
  return out;
}

export interface DesktopAppProps {
  bridge?: ChromeDesktopApi;
}

/**
 * Production top-level Chrome application that detects OS & theme, starts cleanly on
 * Sign-In when unauthenticated, and hydrates real state from the sandboxed
 * `window.oaDesktop` preload bridge when running inside Electron.
 */
export function DesktopApp({ bridge }: DesktopAppProps) {
  const [os] = useState<DesktopOs>(detectOs);
  const [nativeChrome] = useState(() => detectNativeChrome(os));
  const [theme, setTheme] = useState<DesktopTheme>(detectTheme);
  const [themePreference, setThemePreference] = useState<
    import("@oa/desktop-core").ThemePreference | undefined
  >(undefined);
  const [requestedSection, setRequestedSection] = useState<Section>();
  const [portalRedesign, setPortalRedesign] = useState(false);
  const [screen, setScreen] = useState<DesktopChromeScreen>("signin");
  const screenRef = useRef<DesktopChromeScreen>(screen);
  screenRef.current = screen;
  const exitSettings = useCallback(() => setScreen("workspace"), []);
  const [importState, setImportState] = useState<ImportState | null>(null);
  const [command, setCommand] = useState("");
  const [closingTab, setClosingTab] = useState(false);
  const commandDialog = useRef<HTMLDivElement>(null);
  const closeCommand = useCallback(() => setCommand(""), []);
  const [quickOpenRequest, requestQuickOpen] = useState(0);
  const [quickCaptureOpen, setQuickCaptureOpen] = useState(false);
  const [quickCapturePreview, setQuickCapturePreview] =
    useState<QuickCapturePayload | null>(null);
  const [quickCaptureFolders, setQuickCaptureFolders] = useState<
    readonly QuickCaptureFolderOption[]
  >([]);
  const [quickCaptureFoldersLoading, setQuickCaptureFoldersLoading] =
    useState(false);
  const [quickCaptureFoldersError, setQuickCaptureFoldersError] = useState("");
  const [quickCaptureDefaultFolder, setQuickCaptureDefaultFolder] = useState<
    string | null | undefined
  >(undefined);
  const qcFolderReqRef = useRef(0);
  const handleCloseQuickCapture = useCallback(() => {
    qcFolderReqRef.current += 1;
    setQuickCaptureOpen(false);
    setQuickCapturePreview(null);
  }, []);
  const [signInMode, setSignInMode] = useState<SignInMode>("input");
  const [signupOrigin, setSignupOrigin] = useState<string>(SIGNUP_ORIGIN);
  const [hostedBaseDomain, setHostedBaseDomain] =
    useState<string>(PROD_HOSTED_DOMAIN);
  const [workspaceOrigin, setWorkspaceOrigin] = useState("");
  const [signInWorkspaceInput, setSignInWorkspaceInput] = useState("");
  const [signInWaitingOrigin, setSignInWaitingOrigin] = useState<string | null>(
    null,
  );
  const [signInServerError, setSignInServerError] = useState<string | null>(
    null,
  );
  const [authIssue, setAuthIssue] = useState<DesktopAuthIssue | null>(null);
  // "Sign in again" leaves the Session Expired card for the browser sign-in.
  const [leftExpiredCard, setLeftExpiredCard] = useState(false);
  // The issue whose last "Try again" failed; its card shows the banner.
  const [authRetryFailedFor, setAuthRetryFailedFor] =
    useState<DesktopAuthIssue | null>(null);
  const [retryFailedTabId, setRetryFailedTabId] = useState<string | null>(null);
  const [workspaceLoadError, setWorkspaceLoadError] = useState<
    DesktopLoadError | undefined
  >(undefined);
  const authRetryInFlightRef = useRef(false);
  const tabRetryInFlightRef = useRef(new Set<string>());
  const hasEditedWorkspaceInputRef = useRef(false);
  const signInAttemptRef = useRef<symbol | null>(null);
  const signInWaitingAttemptRef = useRef<symbol | null>(null);
  const [localSyncEnabled, setLocalSyncEnabled] = useState(false);
  const [desktopFirstOnboarding, setDesktopFirstOnboarding] = useState(false);
  const [wizardOnboarding, setWizardOnboarding] = useState(false);
  const [wizardResumeStep4, setWizardResumeStep4] = useState(false);
  const [contextBootstrapEnabled, setContextBootstrapEnabled] = useState(false);
  const [memoryDistillEnabled, setMemoryDistillEnabled] = useState(false);
  const [workspaceHosted, setWorkspaceHosted] = useState(false);
  const [busState, setBusState] = useState<BusState>();
  const [offline, setOffline] = useState(false);
  const [liveAgentCount, setLiveAgentCount] = useState(0);
  const liveAgentCountRef = useRef(0);
  const [liveAgents, setLiveAgents] = useState<LiveAgentSummary[]>([]);
  const [tabSnapshot, setTabSnapshot] =
    useState<TabBarSnapshot>(EMPTY_TAB_SNAPSHOT);
  const [scanFailed, setScanFailed] = useState(false);
  const [guided, setGuided] = useState<GuidedId[]>([]);
  const [checkingApps, setCheckingApps] = useState(false);
  const [connectors, setConnectors] = useState<ConnectorItemState[]>([]);
  const [connectorOutcomes, setConnectorOutcomes] = useState<ConnectorOutcomes>(
    {},
  );
  const acceptDetection = useCallback((raw: unknown) => {
    if (raw === undefined) return;
    setScanFailed(!Array.isArray(raw));
    if (!Array.isArray(raw)) return;
    setGuided(
      GUIDED_APPS.filter((app) =>
        raw.some((row) => row?.id === app.id && row.detected === true),
      ).map((app) => app.id),
    );
    const detected = parseConnectors(raw);
    setConnectors(detected);
    setConnectorOutcomes((previous) => reconcileRepairs(detected, previous));
  }, []);
  const shownConnectors = useMemo(
    () => applyConnectorOutcomes(connectors, connectorOutcomes),
    [connectors, connectorOutcomes],
  );
  const bgMemoryImport = useBackgroundMemoryImport({
    workspaceKey: workspaceOrigin,
    memoryScan: bridge?.memoryScan,
    connectedHarnesses: connectedMemoryHarnessesOf(shownConnectors),
    active: Boolean(workspaceOrigin) && screen !== "signin",
  });
  const rememberOutcome = useCallback(
    (id: ConnectorId, outcome: ConnectorOutcome | null) => {
      setConnectorOutcomes((prev) => {
        const next = { ...prev };
        if (outcome) next[id] = outcome;
        else delete next[id];
        return next;
      });
    },
    [],
  );
  const [duplicateId, setDuplicateId] = useState<string>();
  const [selectedFolderId, setSelectedFolderId] = useState<string>();
  const [folders, setFolders] = useState<SyncedFolderState[]>([]);
  const folderRefresh = useRef(0);
  const tabPushSeq = useRef(0);
  const [multiInstances, setMultiInstances] = useState<InstanceUiSummary[]>([]);
  const [activeInstanceId, setActiveInstanceId] = useState<string | null>(null);
  const [connectorGrants, setConnectorGrants] = useState<
    Record<string, readonly string[]>
  >({});
  const [multiFolders, setMultiFolders] = useState<InstanceUiFolder[]>([]);
  const [instanceMenuOpen, setInstanceMenuOpen] = useState(false);
  const instanceTriggerRef = useRef<HTMLButtonElement | null>(null);
  const [instanceDialogMode, setInstanceDialogMode] =
    useState<InstanceDialogMode | null>(null);
  const instanceDialogModeRef = useRef<InstanceDialogMode | null>(
    instanceDialogMode,
  );
  instanceDialogModeRef.current = instanceDialogMode;
  const instanceSwitchSeqRef = useRef(0);
  const [instanceDialogTargetId, setInstanceDialogTargetId] = useState<
    string | null
  >(null);
  const lastInstanceDialogTargetRef = useRef<InstanceUiSummary | null>(null);
  const [instanceDialogConnector, setInstanceDialogConnector] =
    useState<ConnectorGrantOption | null>(null);
  const [instanceBusy, setInstanceBusy] = useState(false);
  const [instanceNotice, setInstanceNotice] = useState("");
  const [instanceError, setInstanceError] = useState("");
  const [folderError, setFolderError] = useState("");
  const [updateDetail, setUpdateDetail] = useState<string>();
  const [updateState, setUpdateState] = useState<UpdateBannerState>({
    status: "idle",
  });
  // Menu events can arrive in the same tick, before React commits the dialog.
  const modal = useRef({ importing: false, guarding: false });
  const [quitGuardDirtyTabs, updateDirtyTabs] = useState<DesktopTabSummary[]>(
    [],
  );

  const setQuitGuardDirtyTabs = useCallback((tabs: DesktopTabSummary[]) => {
    modal.current.guarding = tabs.length > 0;
    updateDirtyTabs(tabs);
  }, []);

  // The chrome document follows the resolved theme too, so its canvas and
  // scrollbars match when Appearance differs from the OS.
  useEffect(() => {
    const root = document.documentElement;
    root.dataset.theme = theme;
    root.style.colorScheme = theme;
  }, [theme]);

  useEffect(() => {
    const mq = window.matchMedia?.("(prefers-color-scheme: dark)");
    if (!mq || typeof mq.addEventListener !== "function") return;
    const onChange = (e: MediaQueryListEvent) => {
      setTheme(e.matches ? "dark" : "light");
    };
    mq.addEventListener("change", onChange);
    return () => mq.removeEventListener("change", onChange);
  }, []);

  const refreshState = useCallback(
    async (
      targetAfterSignIn: DesktopChromeScreen = "workspace",
      opts?: { forceScreen?: boolean },
    ) => {
      if (!bridge) return;
      try {
        const auth = parseAuthStatus(await bridge.auth.status());
        setSignupOrigin(auth.signupOrigin ?? SIGNUP_ORIGIN);
        const nextHostedBaseDomain =
          auth.hostedBaseDomain ?? PROD_HOSTED_DOMAIN;
        setHostedBaseDomain(nextHostedBaseDomain);

        if (auth.instanceOrigin) {
          setWorkspaceOrigin(auth.instanceOrigin);
          if (!hasEditedWorkspaceInputRef.current) {
            const formatted = formatSavedWorkspaceInput(
              auth.instanceOrigin,
              nextHostedBaseDomain,
            );
            if (formatted) {
              setSignInWorkspaceInput(formatted);
            }
          }
        }

        setAuthIssue(auth.issue ?? null);
        setWorkspaceLoadError(auth.loadError);
        if (auth.issue !== "expired") setLeftExpiredCard(false);
        if (!auth.issue) setAuthRetryFailedFor(null);

        // An unreachable workspace keeps its session: stay in the shell,
        // where the Home tab shows Launch Offline, and off Sign In.
        if (!auth.signedIn && auth.issue !== "unreachable") {
          folderRefresh.current += 1;
          setQuitGuardDirtyTabs([]);
          setImportState(null);
          modal.current.importing = false;
          setCommand("");
          setFolders([]);
          setDuplicateId(undefined);
          setSelectedFolderId(undefined);
          setLocalSyncEnabled(false);
          setDesktopFirstOnboarding(false);
          setContextBootstrapEnabled(false);
          setMemoryDistillEnabled(false);
          setWorkspaceHosted(false);
          liveAgentCountRef.current = 0;
          setLiveAgentCount(0);
          setLiveAgents([]);
          setScreen("signin");
          return;
        }

        // The sync flag can resolve while the initial connector scan is still
        // pending. Apply it in IPC reply order, even during interactive sign-in.
        const appStatusPromise = bridge.app
          .status()
          .catch(() => null)
          .then((raw) => {
            const status = parseAppStatus(raw);
            setLocalSyncEnabled(status.localSyncEnabled === true);
            setDesktopFirstOnboarding(status.desktopFirstOnboarding === true);
            setWizardOnboarding(status.wizardOnboarding === true);
            setWizardResumeStep4(
              status.wizardResumeStep4 === true ||
                (opts?.forceScreen === true &&
                  targetAfterSignIn === "onboarding" &&
                  status.wizardOnboarding === true),
            );
            const bootstrapOn = status.contextBootstrapEnabled === true;
            setContextBootstrapEnabled(bootstrapOn);
            setMemoryDistillEnabled(
              bootstrapOn && status.memoryDistillEnabled === true,
            );
            setWorkspaceHosted(status.workspaceHosted === true);
            if (!bootstrapOn) {
              setScreen((prev) =>
                prev === "memory-bootstrap" ? "workspace" : prev,
              );
            }
            return status;
          });

        // Main pushes signed-in state before startSignIn replies. Let the
        // interactive attempt load setup once, without flashing the workspace.
        // Auth errors above (including a locked keychain) still reach the UI.
        if (signInAttemptRef.current && targetAfterSignIn === "workspace")
          return;

        const request = ++folderRefresh.current;
        const tabSeqAtStart = tabPushSeq.current;
        const [tabsRaw, connectorsRaw, foldersRaw, appStatus, instancesRaw] =
          await Promise.all([
            bridge.tabs.list().catch(() => null),
            bridge.connectors.detect().catch(() => null),
            bridge.folders.list().catch(() => null),
            appStatusPromise,
            bridge.instances?.list().catch(() => null) ?? Promise.resolve(null),
          ]);

        const parsedInstances = parseMultiInstanceSnapshot(instancesRaw);
        if (parsedInstances) {
          if (request === folderRefresh.current) {
            setMultiInstances(parsedInstances.instances);
            setActiveInstanceId(parsedInstances.activeInstanceId);
            setConnectorGrants(parsedInstances.connectorGrants);
          }
          const instancesApi = bridge.instances;
          if (instancesApi && parsedInstances.instances.length > 0) {
            const folderLists = await Promise.all(
              parsedInstances.instances.map((inst) =>
                instancesApi
                  .listFolders(inst.instanceId)
                  .then(parseInstanceFolders)
                  .catch(() => [] as InstanceUiFolder[]),
              ),
            );
            if (request === folderRefresh.current) {
              setMultiFolders(folderLists.flat());
            }
          } else if (request === folderRefresh.current) {
            setMultiFolders([]);
          }
        }

        const parsedTabs = parseTabBarSnapshot(tabsRaw);
        if (
          parsedTabs &&
          request === folderRefresh.current &&
          tabSeqAtStart === tabPushSeq.current
        ) {
          setTabSnapshot(parsedTabs);
          const failedIds = new Set(
            [...parsedTabs.visibleTabs, ...parsedTabs.overflowTabs]
              .filter((tab) => tab.loadFailed)
              .map((tab) => tab.id),
          );
          setRetryFailedTabId((prev) =>
            prev && failedIds.has(prev) ? prev : null,
          );
        }
        acceptDetection(connectorsRaw);
        // A slow connector scan can hold an older folder list past a newer one.
        if (request === folderRefresh.current)
          setFolders(parseFolders(foldersRaw));

        setBusState(appStatus.busState);
        if (appStatus.busState === "running") setConnectorOutcomes(clearPaused);
        if (appStatus.offline !== undefined) setOffline(appStatus.offline);
        if (appStatus.liveAgentCount !== undefined) {
          const prevCount = liveAgentCountRef.current;
          liveAgentCountRef.current = appStatus.liveAgentCount;
          setLiveAgentCount(appStatus.liveAgentCount);
          if (appStatus.liveAgents !== undefined) {
            setLiveAgents(appStatus.liveAgents);
          } else if (
            appStatus.liveAgentCount === 0 ||
            appStatus.liveAgentCount !== prevCount
          ) {
            setLiveAgents([]);
          }
        } else if (appStatus.liveAgents !== undefined) {
          setLiveAgents(appStatus.liveAgents);
        }
        if (appStatus.update !== undefined) {
          setUpdateState(appStatus.update);
          setUpdateDetail(appStatus.updateDescription);
        }

        const resolvedTarget: DesktopChromeScreen =
          targetAfterSignIn === "onboarding" &&
          !opts?.forceScreen &&
          appStatus.wizardOnboarding &&
          !appStatus.wizardResumeStep4
            ? "workspace"
            : targetAfterSignIn;

        setScreen((prev) =>
          opts?.forceScreen ||
          prev === "signin" ||
          (prev === "switch" && targetAfterSignIn === "onboarding")
            ? resolvedTarget
            : prev,
        );
      } catch {
        setScreen("signin");
      }
    },
    [bridge, acceptDetection, setQuitGuardDirtyTabs],
  );

  useEffect(() => {
    void refreshState();
  }, [refreshState]);

  const handlePickFolder = useCallback(() => {
    if (!bridge) return;
    void bridge.folders
      .pickAndAdd()
      .then((response) => {
        if (response && typeof response === "object") {
          const picked = response as {
            duplicate?: boolean;
            folderId?: string;
            folder?: unknown;
          };
          const [added] = parseFolders([picked.folder]);
          const id = picked.duplicate ? picked.folderId : added?.id;
          if (typeof id === "string") {
            // Open with the picker result unless a newer snapshot arrived first.
            if (added)
              setFolders((current) =>
                current.some((folder) => folder.id === id)
                  ? current
                  : [...current, added],
              );
            setSelectedFolderId(id);
            setDuplicateId(picked.duplicate ? id : undefined);
            setScreen((current) =>
              !picked.duplicate && current === "onboarding"
                ? current
                : "folder",
            );
          }
        }
        return refreshState();
      })
      .catch(() => undefined);
  }, [bridge, refreshState]);

  useEffect(() => {
    if (!bridge?.events) return;
    const unsubQuit = bridge.events.onQuitGuard((payload) => {
      if (!payload || typeof payload !== "object") return;
      const rawTabs = (payload as Record<string, unknown>).dirtyTabs;
      if (!Array.isArray(rawTabs)) return;
      const parsed = rawTabs
        .map(parseTabSummary)
        .filter((t): t is DesktopTabSummary => t !== null);
      if (parsed.length > 0) {
        setClosingTab("reason" in payload && payload.reason === "tab");
        setCommand("");
        setQuitGuardDirtyTabs(parsed);
      }
    });
    const unsubState = bridge.events.onStateChanged((payload) => {
      if (payload && typeof payload === "object") {
        if ("update" in payload) {
          setUpdateState(parseUpdateState(payload.update));
          setUpdateDetail(updateDescription(payload.update));
          return;
        }
        if ("importState" in payload) {
          modal.current.importing = !!payload.importState;
          setImportState(payload.importState as ImportState | null);
          setCommand("");
          return;
        }
        if ("command" in payload && typeof payload.command === "string") {
          if (modal.current.importing || modal.current.guarding) return;
          // The picker is a native action. Dispatch it like the Settings button
          // instead of queuing it as React state behind the workspace view.
          if (payload.command === "pick-folder") {
            setCommand("");
            handlePickFolder();
          } else setCommand(payload.command);
          return;
        }
        if (
          "connector" in payload &&
          typeof payload.connector === "string" &&
          "phase" in payload
        ) {
          const phase = payload.phase;
          if (
            phase === "starting" ||
            phase === "retrying" ||
            phase === "repairing"
          )
            rememberOutcome(payload.connector as ConnectorId, {
              status: phase,
            });
          return;
        }
        if (
          "theme" in payload &&
          (payload.theme === "light" || payload.theme === "dark")
        ) {
          // Main resolved the dashboard Appearance against the OS.
          setTheme(payload.theme);
          return;
        }
        if (
          "themePreference" in payload &&
          (payload.themePreference === "system" ||
            payload.themePreference === "light" ||
            payload.themePreference === "dark")
        ) {
          setThemePreference(payload.themePreference);
          return;
        }
        if ("settingsClosed" in payload && payload.settingsClosed) {
          setScreen((prev) =>
            prev === "settings" || prev === "connectors" ? "workspace" : prev,
          );
          return;
        }
        if ("tabs" in payload) {
          const tabs = parseTabBarSnapshot(payload.tabs);
          if (tabs) {
            tabPushSeq.current += 1;
            setTabSnapshot(tabs);
          }
          return;
        }
        if (
          "liveAgentCount" in payload &&
          typeof payload.liveAgentCount === "number" &&
          Number.isFinite(payload.liveAgentCount)
        ) {
          const nextCount = Math.max(0, Math.floor(payload.liveAgentCount));
          const prevCount = liveAgentCountRef.current;
          liveAgentCountRef.current = nextCount;
          setLiveAgentCount(nextCount);
          if ("liveAgents" in payload) {
            setLiveAgents(parseLiveAgentSummaries(payload.liveAgents));
          } else if (nextCount === 0 || nextCount !== prevCount) {
            setLiveAgents([]);
          }
          return;
        }
        if ("screen" in payload && payload.screen === "onboarding") {
          if (
            "desktopFirstOnboarding" in payload &&
            typeof payload.desktopFirstOnboarding === "boolean"
          ) {
            setDesktopFirstOnboarding(payload.desktopFirstOnboarding);
          }
          if (
            "wizardOnboarding" in payload &&
            typeof payload.wizardOnboarding === "boolean"
          ) {
            setWizardOnboarding(payload.wizardOnboarding);
          }
          if (
            "wizardResumeStep4" in payload &&
            typeof payload.wizardResumeStep4 === "boolean"
          ) {
            setWizardResumeStep4(payload.wizardResumeStep4);
          }
          if (
            "contextBootstrapEnabled" in payload &&
            typeof payload.contextBootstrapEnabled === "boolean"
          ) {
            setContextBootstrapEnabled(payload.contextBootstrapEnabled);
          }
          const force = "force" in payload && payload.force === true;
          void refreshState("onboarding", { forceScreen: force });
          return;
        }
        if ("screen" in payload && payload.screen === "quick-open") {
          if (modal.current.importing || modal.current.guarding) return;
          setScreen("workspace");
          requestQuickOpen((n) => n + 1);
        }
        if ("screen" in payload && payload.screen === "quick-capture") {
          if (
            !bridge?.capture ||
            modal.current.importing ||
            modal.current.guarding
          ) {
            return;
          }
          const rawPreview =
            "clipboardPreview" in payload
              ? payload.clipboardPreview
              : undefined;
          const parsedPreview = rawPreview
            ? QuickCapturePayloadSchema.safeParse(rawPreview)
            : null;
          setQuickCapturePreview(
            parsedPreview?.success ? parsedPreview.data : null,
          );
          setQuickCaptureOpen(true);
          return;
        }
        if (
          "screen" in payload &&
          (payload.screen === "connectors" ||
            payload.screen === "folder" ||
            payload.screen === "settings" ||
            payload.screen === "workspace")
        ) {
          setDuplicateId(
            "duplicate" in payload &&
              payload.duplicate === true &&
              "folderId" in payload &&
              typeof payload.folderId === "string"
              ? payload.folderId
              : undefined,
          );
          setSelectedFolderId(
            "folderId" in payload && typeof payload.folderId === "string"
              ? payload.folderId
              : undefined,
          );
          const manage =
            payload.screen === "folder" &&
            !("folderId" in payload && payload.folderId);
          const payloadSection =
            "section" in payload &&
            (payload.section === "apps" ||
              payload.section === "folders" ||
              payload.section === "workspaces" ||
              payload.section === "app-updates")
              ? payload.section
              : undefined;
          setRequestedSection(
            payloadSection ??
              (manage
                ? "folders"
                : payload.screen === "connectors"
                  ? "apps"
                  : undefined),
          );
          setScreen(manage ? "settings" : payload.screen);
        }
      }
      void refreshState();
    });
    return () => {
      unsubQuit();
      unsubState();
    };
  }, [
    bridge,
    refreshState,
    rememberOutcome,
    setQuitGuardDirtyTabs,
    handlePickFolder,
  ]);

  const workspaceHost = (() => {
    if (!workspaceOrigin) return "";
    try {
      return new URL(workspaceOrigin).host;
    } catch {
      return "";
    }
  })();

  const handleStartSignIn = useCallback(
    (
      origin: string,
      opts?: { onInstanceFailure?: (message: string) => void },
    ) => {
      const attemptId = Symbol();
      signInAttemptRef.current = attemptId;
      signInWaitingAttemptRef.current = attemptId;
      setSignInServerError(null);
      setSignInWaitingOrigin(origin);
      setSignInMode("waiting");
      if (!bridge) return;
      void bridge.auth
        .startSignIn(origin)
        .then((result) => {
          if (signInWaitingAttemptRef.current === attemptId)
            signInWaitingAttemptRef.current = null;
          if (signInAttemptRef.current !== attemptId) return;
          const failure = signInFailure(result);
          if (failure) {
            const knownOrigin = signInFailureOrigin(result);
            if (knownOrigin) {
              setSignInWaitingOrigin(knownOrigin);
              const formatted = formatSavedWorkspaceInput(
                knownOrigin,
                hostedBaseDomain,
              );
              if (formatted) {
                hasEditedWorkspaceInputRef.current = true;
                setSignInWorkspaceInput(formatted);
              }
              if (origin === signupOrigin && failure === "error") {
                setSignInServerError(
                  "Your workspace was created, but we couldn’t finish signing in. Try again to connect.",
                );
              }
            }
            setSignInMode(failure);
            opts?.onInstanceFailure?.(
              SWITCH_ERRORS[failure] ??
                "Could not finish signing in. Try again.",
            );
            return;
          }
          setConnectorOutcomes({});
          setSelectedFolderId(undefined);
          setSignInWaitingOrigin(null);
          setSignInMode("opening");
          return refreshState("onboarding").finally(() => {
            if (signInAttemptRef.current === attemptId) setSignInMode("input");
          });
        })
        .catch(() => {
          if (signInWaitingAttemptRef.current === attemptId)
            signInWaitingAttemptRef.current = null;
          if (signInAttemptRef.current === attemptId) {
            setSignInMode("error");
            opts?.onInstanceFailure?.(
              "Could not finish signing in. Try again.",
            );
          }
        })
        .finally(() => {
          if (signInWaitingAttemptRef.current === attemptId)
            signInWaitingAttemptRef.current = null;
          if (signInAttemptRef.current === attemptId)
            signInAttemptRef.current = null;
        });
    },
    [bridge, hostedBaseDomain, refreshState, signupOrigin],
  );

  const handleReopenBrowser = (origin: string) => {
    const waitingAttempt = signInWaitingAttemptRef.current;
    if (!waitingAttempt) return;
    if (bridge?.auth.reopenBrowser) {
      void bridge.auth
        .reopenBrowser()
        .then((res) => {
          if (
            !parseOk(res) &&
            signInWaitingAttemptRef.current === waitingAttempt
          ) {
            handleStartSignIn(origin);
          }
        })
        .catch(() => undefined);
      return;
    }
    handleStartSignIn(origin);
  };

  const handleRetryAuth = useCallback(() => {
    if (!bridge?.auth.retry || authRetryInFlightRef.current) return;
    const issue = authIssue;
    authRetryInFlightRef.current = true;
    void bridge.auth
      .retry()
      .then(parseAuthRetry, () => ({ ok: false, needsRelaunch: false }))
      .then((result) => {
        setAuthRetryFailedFor(result.ok ? null : issue);
        return refreshState();
      })
      .finally(() => {
        authRetryInFlightRef.current = false;
      });
  }, [bridge, authIssue, refreshState]);

  const handleRetryTab = useCallback(
    (tabId: string) => {
      const inFlight = tabRetryInFlightRef.current;
      if (!bridge?.tabs.retry || inFlight.has(tabId)) return;
      inFlight.add(tabId);
      void bridge.tabs
        .retry(tabId)
        .then(parseOk, () => false)
        .then((ok) => {
          setRetryFailedTabId((prev) =>
            ok ? (prev === tabId ? null : prev) : tabId,
          );
          return refreshState();
        })
        .finally(() => {
          inFlight.delete(tabId);
        });
    },
    [bridge, refreshState],
  );

  const handleActivateTab = useCallback(
    (tabId: string) => {
      setScreen("workspace");
      setRetryFailedTabId(null);
      if (!bridge) return;
      void bridge.tabs
        .activate(tabId)
        .then(() => refreshState())
        .catch(() => undefined);
    },
    [bridge, refreshState],
  );

  const handleOpenAgents = useCallback(() => {
    if (!workspaceOrigin) return;
    let targetOrigin: string;
    try {
      targetOrigin = new URL(workspaceOrigin).origin;
    } catch {
      return;
    }
    const allTabs = [
      tabSnapshot.homeTab,
      ...tabSnapshot.visibleTabs,
      ...tabSnapshot.overflowTabs,
    ];
    const existing = allTabs.find((tab) => {
      if (tab.zone !== "server") return false;
      try {
        const parsed = new URL(tab.url);
        return (
          parsed.origin === targetOrigin &&
          parsed.pathname.replace(/\/+$/, "") === "/agents"
        );
      } catch {
        return false;
      }
    });
    if (existing) {
      handleActivateTab(existing.id);
      return;
    }
    setScreen("workspace");
    if (!bridge) return;
    void bridge.tabs
      .open(`${targetOrigin}/agents`)
      .then(() => refreshState())
      .catch(() => undefined);
  }, [workspaceOrigin, tabSnapshot, handleActivateTab, bridge, refreshState]);

  const closeInstanceDialog = useCallback(() => {
    lastInstanceDialogTargetRef.current = null;
    setInstanceDialogMode(null);
    setInstanceDialogTargetId(null);
    setInstanceDialogConnector(null);
    setInstanceError("");
  }, []);

  const applyInstanceSnapshot = useCallback((raw: unknown) => {
    const parsed = parseMultiInstanceSnapshot(raw);
    if (!parsed) return null;
    setMultiInstances(parsed.instances);
    setActiveInstanceId(parsed.activeInstanceId);
    setConnectorGrants(parsed.connectorGrants);
    return parsed;
  }, []);

  const handleSwitchInstance = useCallback(
    async (instanceId: string) => {
      const target = multiInstances.find((i) => i.instanceId === instanceId);
      if (!target) return;
      if (target.status !== "connected") {
        setInstanceDialogTargetId(instanceId);
        setInstanceError("");
        setInstanceDialogMode("manage");
        return;
      }
      const prevActiveId = activeInstanceId;
      const prevOrigin = workspaceOrigin;
      const switchSeq = ++instanceSwitchSeqRef.current;
      const screenAtStart = screenRef.current;
      // Optimistic switch with clean rollback on IPC refusal or error.
      setActiveInstanceId(instanceId);
      setWorkspaceOrigin(target.origin);
      setInstanceError("");
      setInstanceNotice("");
      if (!bridge?.instances) return;
      try {
        const res = await bridge.instances.switch(instanceId);
        if (switchSeq !== instanceSwitchSeqRef.current) return;
        if (
          res &&
          typeof res === "object" &&
          "ok" in res &&
          (res as { ok?: unknown }).ok === false
        ) {
          setActiveInstanceId(prevActiveId);
          setWorkspaceOrigin(prevOrigin);
          setInstanceError(
            (res as { error?: string }).error ?? "Could not switch instance.",
          );
          return;
        }
        applyInstanceSnapshot(res);
        // Never yank the user out of Settings or a modal if they navigated
        // away while the background instance switch IPC was still in flight.
        if (
          screenRef.current === screenAtStart &&
          instanceDialogModeRef.current === null
        ) {
          setScreen("workspace");
        }
        await refreshState("workspace");
      } catch {
        if (switchSeq !== instanceSwitchSeqRef.current) return;
        setActiveInstanceId(prevActiveId);
        setWorkspaceOrigin(prevOrigin);
        setInstanceError("Could not switch instance. Try again.");
      }
    },
    [
      multiInstances,
      activeInstanceId,
      workspaceOrigin,
      bridge,
      applyInstanceSnapshot,
      refreshState,
    ],
  );

  const handleOpenInstanceWindow = useCallback(
    async (instanceId: string) => {
      if (!bridge?.instances) return;
      setInstanceError("");
      try {
        const res = await bridge.instances.openWindow(instanceId);
        if (
          res &&
          typeof res === "object" &&
          "ok" in res &&
          (res as { ok?: unknown }).ok === false
        ) {
          setInstanceError(
            (res as { error?: string }).error ??
              "Could not open instance in a new window.",
          );
          return;
        }
        const target = multiInstances.find((i) => i.instanceId === instanceId);
        if (target) {
          setInstanceNotice(`Opened ${target.host} in a new window.`);
        }
        closeInstanceDialog();
      } catch {
        setInstanceError("Could not open instance in a new window.");
      }
    },
    [bridge, multiInstances, closeInstanceDialog],
  );

  const handleAddInstance = useCallback(
    async (origin: string) => {
      if (!bridge?.instances) return;
      setInstanceBusy(true);
      setInstanceError("");
      try {
        const res = (await bridge.instances.add({
          origin,
          setActive: false,
        })) as
          | {
              ok?: boolean;
              code?: string;
              error?: string;
              snapshot?: unknown;
              instance?: { origin?: string; host?: string };
            }
          | undefined;
        if (res?.ok === false) {
          setInstanceError(
            res.code === "DUPLICATE_ORIGIN"
              ? "Already added. Select this instance in the switcher."
              : (res.error ?? "Enter an HTTPS host without a path."),
          );
          return;
        }
        if (res?.snapshot) {
          applyInstanceSnapshot(res.snapshot);
        }
        closeInstanceDialog();
        setInstanceNotice(
          `Added ${new URL(origin).host}. Review AI apps and synced folders separately.`,
        );
        handleStartSignIn(origin, {
          onInstanceFailure: (message) => setInstanceError(message),
        });
      } catch {
        setInstanceError("Could not add this instance. Try again.");
      } finally {
        setInstanceBusy(false);
      }
    },
    [bridge, applyInstanceSnapshot, closeInstanceDialog, handleStartSignIn],
  );

  const handleSignOutInstance = useCallback(
    async (instanceId: string) => {
      if (!bridge?.instances) return;
      setInstanceBusy(true);
      setInstanceError("");
      try {
        const res = (await bridge.instances.signOut(instanceId)) as
          | {
              ok?: boolean;
              error?: string;
              origin?: string;
              requiresSignIn?: boolean;
              snapshot?: unknown;
            }
          | undefined;
        if (res?.ok === false) {
          setInstanceError(res.error ?? "Could not sign out of this instance.");
          return;
        }
        if (res?.snapshot) {
          applyInstanceSnapshot(res.snapshot);
        }
        const host =
          multiInstances.find((i) => i.instanceId === instanceId)?.host ??
          "instance";
        closeInstanceDialog();
        setInstanceBusy(false);
        if (res?.requiresSignIn) {
          setScreen("signin");
          return;
        }
        setInstanceNotice(
          `${host} signed out. Other instances stay connected.`,
        );
        await refreshState();
      } catch {
        setInstanceError("Could not sign out of this instance.");
      } finally {
        setInstanceBusy(false);
      }
    },
    [
      bridge,
      multiInstances,
      applyInstanceSnapshot,
      closeInstanceDialog,
      refreshState,
    ],
  );

  const handleRemoveInstance = useCallback(
    async (instanceId: string) => {
      if (!bridge?.instances) return;
      setInstanceBusy(true);
      setInstanceError("");
      try {
        const res = (await bridge.instances.remove(instanceId)) as
          | {
              ok?: boolean;
              error?: string;
              requiresSignIn?: boolean;
              snapshot?: unknown;
            }
          | undefined;
        if (res?.ok === false) {
          setInstanceError(res.error ?? "Could not remove this instance.");
          return;
        }
        const host =
          multiInstances.find((i) => i.instanceId === instanceId)?.host ??
          "instance";
        if (res?.snapshot) {
          applyInstanceSnapshot(res.snapshot);
        }
        closeInstanceDialog();
        setInstanceBusy(false);
        if (res?.requiresSignIn) {
          setScreen("signin");
          return;
        }
        setInstanceNotice(
          `${host} removed. Local files and remote content stay intact.`,
        );
        await refreshState();
      } catch {
        setInstanceError("Could not remove this instance.");
      } finally {
        setInstanceBusy(false);
      }
    },
    [
      bridge,
      multiInstances,
      applyInstanceSnapshot,
      closeInstanceDialog,
      refreshState,
    ],
  );

  const handleReconnectInstance = useCallback(
    (instanceId: string) => {
      const target = multiInstances.find((i) => i.instanceId === instanceId);
      if (!target) return;
      closeInstanceDialog();
      setInstanceNotice(`Reconnecting to ${target.host}.`);
      handleStartSignIn(target.origin, {
        onInstanceFailure: (message) => setInstanceError(message),
      });
    },
    [multiInstances, closeInstanceDialog, handleStartSignIn],
  );

  const handlePickFolderForInstance = useCallback(
    async (instanceId: string) => {
      if (!bridge?.instances) return;
      setInstanceBusy(true);
      setInstanceError("");
      setFolderError("");
      try {
        const res = (await bridge.instances.pickAndAddFolder(instanceId)) as
          | {
              canceled?: boolean;
              ok?: boolean;
              code?: string;
              error?: string;
              existingOrigin?: string;
            }
          | undefined;
        if (res?.canceled) {
          closeInstanceDialog();
          return;
        }
        if (res?.ok === false) {
          const overlapHost = (() => {
            if (!res.existingOrigin) return "";
            try {
              return new URL(res.existingOrigin).host;
            } catch {
              return res.existingOrigin;
            }
          })();
          const msg =
            res.code === "FOLDER_PATH_OVERLAP" && overlapHost
              ? `Already synced to ${overlapHost}. Choose another local path.`
              : (res.error ?? "Could not sync this folder.");
          setInstanceError(msg);
          setFolderError(msg);
          return;
        }
        closeInstanceDialog();
        setInstanceBusy(false);
        await refreshState();
      } catch {
        setInstanceError("Could not sync this folder. Try again.");
      } finally {
        setInstanceBusy(false);
      }
    },
    [bridge, closeInstanceDialog, refreshState],
  );

  const handleRetryMultiFolder = useCallback(
    async (instanceId: string, folderId: string) => {
      if (!bridge?.instances) return;
      setFolderError("");
      try {
        const res = (await bridge.instances.retryFolder(
          instanceId,
          folderId,
        )) as { ok?: boolean; error?: string } | undefined;
        if (res?.ok === false) {
          setFolderError(res.error ?? "Could not retry sync.");
          return;
        }
        await refreshState();
      } catch {
        setFolderError("Could not retry sync. Try again.");
      }
    },
    [bridge, refreshState],
  );

  const handlePauseMultiFolder = useCallback(
    async (instanceId: string, folderId: string) => {
      if (!bridge?.instances) return;
      setFolderError("");
      try {
        const res = (await bridge.instances.pauseFolder(
          instanceId,
          folderId,
        )) as { ok?: boolean; error?: string } | undefined;
        if (res?.ok === false) {
          setFolderError(res.error ?? "Could not pause sync.");
          return;
        }
        await refreshState();
      } catch {
        setFolderError("Could not pause sync. Try again.");
      }
    },
    [bridge, refreshState],
  );

  const handleResumeMultiFolder = useCallback(
    async (instanceId: string, folderId: string) => {
      if (!bridge?.instances) return;
      setFolderError("");
      try {
        const res = (await bridge.instances.resumeFolder(
          instanceId,
          folderId,
        )) as { ok?: boolean; error?: string } | undefined;
        if (res?.ok === false) {
          setFolderError(res.error ?? "Could not resume sync.");
          return;
        }
        await refreshState();
      } catch {
        setFolderError("Could not resume sync. Try again.");
      }
    },
    [bridge, refreshState],
  );

  const handleSaveConnectorGrants = useCallback(
    async (connectorId: ConnectorDocsId, instanceIds: string[]) => {
      if (!bridge?.instances) return;
      const previous = connectorGrants[connectorId] ?? [];
      setInstanceBusy(true);
      setInstanceError("");
      // Optimistic update, reconciled from confirmed connector result or rolled back cleanly.
      setConnectorGrants((curr) => ({ ...curr, [connectorId]: instanceIds }));
      try {
        const res = (await bridge.instances.setConnectorGrants(
          connectorId,
          instanceIds,
        )) as
          | {
              ok?: boolean;
              error?: string;
              grants?: readonly string[];
              snapshot?: unknown;
            }
          | undefined;
        if (!res || res.ok === false) {
          setConnectorGrants((curr) => ({
            ...curr,
            [connectorId]: res?.grants ?? previous,
          }));
          setInstanceError(
            res?.error ??
              "Could not update AI app access. Previous grants were kept.",
          );
          return;
        }
        if (res.snapshot) {
          applyInstanceSnapshot(res.snapshot);
        } else if (res.grants) {
          setConnectorGrants((curr) => ({
            ...curr,
            [connectorId]: res.grants ?? [],
          }));
        }
        closeInstanceDialog();
        setInstanceNotice("Access updated.");
      } catch {
        setConnectorGrants((curr) => ({ ...curr, [connectorId]: previous }));
        setInstanceError(
          "Could not update AI app access. Previous grants were kept.",
        );
      } finally {
        setInstanceBusy(false);
      }
    },
    [bridge, connectorGrants, applyInstanceSnapshot, closeInstanceDialog],
  );

  const quickOpenItems = useMemo<QuickOpenItem[]>(() => {
    const allTabs = [
      tabSnapshot.homeTab,
      ...tabSnapshot.visibleTabs,
      ...tabSnapshot.overflowTabs,
    ];
    const instanceItems: QuickOpenItem[] =
      multiInstances.length > 0
        ? [
            ...multiInstances.map(
              (inst): QuickOpenItem => ({
                id: `inst:switch:${inst.instanceId}`,
                title: `Switch to ${inst.label}`,
                // Always display full hostname so matching labels stay distinct.
                subtitle: inst.host,
                kind: "instance",
                badge:
                  inst.instanceId === activeInstanceId
                    ? "Current"
                    : inst.status === "connected"
                      ? "Connected"
                      : inst.status === "paused"
                        ? "Offline"
                        : "Sign in",
              }),
            ),
            ...multiInstances.map(
              (inst): QuickOpenItem => ({
                id: `inst:window:${inst.instanceId}`,
                title: `Open ${inst.host} in new window`,
                subtitle: inst.label,
                kind: "instance",
                badge: "Window",
              }),
            ),
            {
              id: "inst:add",
              title: "Add instance",
              subtitle: "Connect another Open Artifacts address",
              kind: "instance",
            },
            {
              id: "inst:manage",
              title: "Manage instances",
              subtitle: "Switch, reconnect, or remove instances",
              kind: "instance",
            },
          ]
        : [];
    const tabItems: QuickOpenItem[] = allTabs.map((tab) => ({
      id: `tab:${tab.id}`,
      title: tab.title,
      subtitle: tab.pinned ? "Home" : "Open tab",
      kind: "tab",
      badge: tab.id === tabSnapshot.activeTabId ? "Active" : undefined,
    }));
    const navItems: QuickOpenItem[] = [
      {
        id: "cmd:import",
        title: "Import Files from This Computer...",
        subtitle: "Choose files or a folder",
        kind: "action",
      },
      {
        id: "nav:workspace",
        title: "Workspace",
        subtitle: "Open tabs",
        kind: "action",
        badge: "View",
      },
      {
        id: "nav:settings",
        title: "Desktop Settings",
        subtitle: "Workspace and developer tools",
        kind: "action",
      },
      {
        id: "nav:onboarding",
        title: "1-Click Connect Setup",
        subtitle: "Connect AI apps & folders",
        kind: "action",
        badge: "View",
      },
      {
        id: "nav:connectors",
        title: "Agents & Connections",
        subtitle: "1-click MCP setup",
        kind: "action",
        badge: "View",
      },
      ...(contextBootstrapEnabled
        ? [
            {
              id: "nav:memory-bootstrap",
              title: "Import memories from conversations",
              subtitle: "Scan local AI sessions on this computer",
              kind: "action" as const,
              badge: "Memory",
            },
          ]
        : []),
      ...folders.map(
        (folder): QuickOpenItem => ({
          id: `folder:${folder.id}`,
          title: folder.name,
          subtitle: folder.localPath,
          kind: "folder",
          badge: folder.syncOff
            ? "Sync off"
            : folder.serverUnreachable
              ? "Offline"
              : folder.status[0].toUpperCase() + folder.status.slice(1),
        }),
      ),
      {
        id: "cmd:pick-folder",
        title: "Sync a local folder...",
        subtitle: "Choose a folder on disk",
        kind: "action",
        badge: "Folder",
      },
    ];
    if (
      allTabs.some(
        (tab) =>
          tab.id === tabSnapshot.activeTabId &&
          tab.zone === "server" &&
          !tab.loadFailed,
      )
    ) {
      navItems.unshift({
        id: "cmd:export",
        title: "Export current page as PDF",
        subtitle: "Save to this computer",
        kind: "export",
        badge: "PDF",
      });
    }
    return [...instanceItems, ...tabItems, ...navItems];
  }, [
    tabSnapshot,
    folders,
    multiInstances,
    activeInstanceId,
    contextBootstrapEnabled,
  ]);

  const handleSelectQuickOpen = useCallback(
    (id: string) => {
      if (id.startsWith("inst:switch:")) {
        void handleSwitchInstance(id.slice("inst:switch:".length));
        return;
      }
      if (id.startsWith("inst:window:")) {
        void handleOpenInstanceWindow(id.slice("inst:window:".length));
        return;
      }
      if (id === "inst:add") {
        setInstanceError("");
        setInstanceDialogTargetId(null);
        setInstanceDialogMode("add");
        return;
      }
      if (id === "inst:manage") {
        setRequestedSection("instances");
        setScreen("settings");
        return;
      }
      if (id === "cmd:import" || id === "cmd:export") {
        void bridge?.app
          .workspace?.({ action: id === "cmd:import" ? "import" : "export" })
          .catch(() => undefined);
        return;
      }
      if (id.startsWith("artifact:")) {
        void bridge?.app
          .workspace?.({ action: "open", id: id.slice(9) })
          .catch(() => undefined);
        return;
      }
      if (id === "nav:workspace") {
        setScreen("workspace");
        return;
      }
      if (id === "nav:settings") {
        setRequestedSection(undefined);
        setScreen("settings");
        return;
      }
      if (id === "nav:onboarding") {
        setScreen("onboarding");
        return;
      }
      if (id === "nav:connectors") {
        setRequestedSection("apps");
        setScreen("connectors");
        return;
      }
      if (id === "nav:memory-bootstrap" && contextBootstrapEnabled) {
        setScreen("memory-bootstrap");
        return;
      }
      if (id.startsWith("folder:")) {
        setSelectedFolderId(id.slice("folder:".length));
        setDuplicateId(undefined);
        setScreen("folder");
        return;
      }
      if (id === "cmd:pick-folder") {
        handlePickFolder();
        return;
      }
      if (id.startsWith("tab:")) {
        handleActivateTab(id.slice(4));
        return;
      }
      handleActivateTab(id);
    },
    [
      handleActivateTab,
      handlePickFolder,
      handleSwitchInstance,
      handleOpenInstanceWindow,
      bridge,
      contextBootstrapEnabled,
    ],
  );

  // Opens Sign In with the saved workspace address in the field.
  const handleUseCustomServer = useCallback(() => {
    setConnectorOutcomes({});
    setSignInWaitingOrigin(null);
    setSignInMode("input");
    const formatted = formatSavedWorkspaceInput(
      workspaceOrigin,
      hostedBaseDomain,
    );
    if (formatted) {
      hasEditedWorkspaceInputRef.current = true;
      setSignInWorkspaceInput(formatted);
    }
    setScreen("signin");
  }, [hostedBaseDomain, workspaceOrigin]);

  // "Switch workspace" (DoR v11 #7): signs out of this workspace and opens
  // Sign In, its address still in the field, with no confirm step.
  const handleSwitchWorkspace = useCallback(() => {
    if (!bridge) return;
    void bridge.auth
      .signOut()
      .then(() => {
        handleUseCustomServer();
        return refreshState();
      })
      .catch(() => undefined);
  }, [bridge, handleUseCustomServer, refreshState]);

  function openSwitch() {
    setSignInMode("input");
    setScreen("switch");
  }
  function cancelSwitch() {
    if (signInAttemptRef.current) {
      signInAttemptRef.current = null;
      signInWaitingAttemptRef.current = null;
      void bridge?.auth.cancelSignIn?.().catch(() => undefined);
    }
    setSignInWaitingOrigin(null);
    setSignInMode("input");
    setScreen("settings");
  }
  const selectedFolder = folders.find((f) => f.id === selectedFolderId);
  const soloRecovery: SoloRecovery | null =
    authIssue === "keychain_unavailable"
      ? "keychain_unavailable"
      : authIssue === "expired" && workspaceOrigin && !leftExpiredCard
        ? "expired"
        : null;

  const handleViewVisibleChange = useCallback(
    async (visible: boolean, tabBackdrop: boolean) => {
      if (!bridge?.app.setViewVisible) return;
      const result = await (tabBackdrop
        ? bridge.app.setViewVisible(false, true)
        : bridge.app.setViewVisible(visible)
      ).catch(() => undefined);
      if (
        result &&
        typeof result === "object" &&
        "backdrop" in result &&
        typeof result.backdrop === "string"
      )
        return result.backdrop;
    },
    [bridge],
  );

  const search = useCallback(
    async (query: string) => {
      const items = await bridge?.app.workspace?.({ action: "search", query });
      return Array.isArray(items) ? (items as QuickOpenItem[]) : [];
    },
    [bridge],
  );
  useEffect(() => {
    if (!command || command === "commands") return;
    const folder =
      selectedFolder ??
      (command === "skipped"
        ? folders.find((f) => f.skippedFiles?.length)
        : undefined) ??
      folders[0];
    if (!folder) handlePickFolder();
    else if (command === "reveal")
      void bridge?.folders.reveal?.(folder.id).catch(() => undefined);
    else {
      setSelectedFolderId(folder.id);
      setScreen("folder");
    }
    setCommand("");
  }, [command, selectedFolder, folders, handlePickFolder, bridge]);
  const dialogOpen =
    !importState && !quitGuardDirtyTabs.length && command === "commands";
  useDialogFocusTrap(commandDialog, dialogOpen, closeCommand);
  // Linux shares the Mac window styling, but uses Control for shortcuts.
  const mod = /Mac/i.test(navigator.platform) ? "⌘" : "Ctrl+";
  const settingsOpen = screen === "settings" || screen === "connectors";
  const portalSection = toRedesignDesktopSection(
    screen === "connectors" ? "apps" : requestedSection,
    localSyncEnabled,
  );
  const portal = useSettingsPortal(bridge?.app.settings, settingsOpen, theme, {
    section: portalSection,
    onRedesign: setPortalRedesign,
  });
  const showQuickCapture =
    quickCaptureOpen && Boolean(bridge?.capture) && !quitGuardDirtyTabs.length;
  const allowDevHttp =
    workspaceOrigin.startsWith("http://127.0.0.1") ||
    workspaceOrigin.startsWith("http://localhost") ||
    workspaceOrigin.startsWith("http://[::1]");
  const showWorkspaceInstanceError =
    Boolean(instanceError) &&
    instanceDialogMode === null &&
    screen !== "settings" &&
    screen !== "signin";
  const liveInstanceDialogTarget =
    multiInstances.find((i) => i.instanceId === instanceDialogTargetId) ?? null;
  if (liveInstanceDialogTarget) {
    lastInstanceDialogTargetRef.current = liveInstanceDialogTarget;
  } else if (instanceDialogMode === null) {
    lastInstanceDialogTargetRef.current = null;
  }
  const instanceDialogTarget =
    liveInstanceDialogTarget ??
    (instanceBusy &&
    lastInstanceDialogTargetRef.current?.instanceId === instanceDialogTargetId
      ? lastInstanceDialogTargetRef.current
      : null);
  const connectorAccessRows =
    multiInstances.length > 0 && bridge?.instances
      ? shownConnectors.filter((c) => c.detected && c.id !== "gemini")
      : [];
  const connectorAccessSection =
    connectorAccessRows.length > 0 ? (
      <div style={{ marginBottom: 18 }}>
        <h3>Instance access</h3>
        <div className="sub">
          Choose which instances each app can reach through the Desktop helper.
        </div>
        <div className="oa-inst-box">
          {connectorAccessRows.map((item) => {
            const grantedIds = connectorGrants[item.id] ?? [];
            const summary =
              multiInstances
                .filter((inst) => grantedIds.includes(inst.instanceId))
                .map((inst) =>
                  inst.status === "connected"
                    ? inst.host
                    : `${inst.host} (paused)`,
                )
                .join(" · ") || "No instances connected";
            return (
              <div key={item.id} className="oa-inst-row">
                <div className="oa-inst-row-meta">
                  <div className="oa-inst-row-title">
                    <strong>{item.displayName}</strong>
                  </div>
                  <span className="oa-inst-host">{summary}</span>
                </div>
                <div className="oa-inst-row-actions">
                  <button
                    type="button"
                    className="oa-inst-btn"
                    onClick={() => {
                      setInstanceError("");
                      setInstanceDialogConnector({
                        id: item.id as ConnectorDocsId,
                        displayName: item.displayName,
                      });
                      setInstanceDialogMode("apps");
                    }}
                  >
                    Configure
                  </button>
                </div>
              </div>
            );
          })}
        </div>
      </div>
    ) : undefined;
  const loadQuickCaptureFolders = useCallback(() => {
    const listFolders = bridge?.capture?.listFolders;
    if (!listFolders) return;
    const reqId = ++qcFolderReqRef.current;
    setQuickCaptureFoldersLoading(true);
    setQuickCaptureFoldersError("");
    void listFolders()
      .then((rows) => {
        if (qcFolderReqRef.current !== reqId) return;
        const parsed = Array.isArray(rows)
          ? rows
              .filter(
                (r): r is QuickCaptureFolderOption =>
                  Boolean(r) &&
                  typeof r === "object" &&
                  typeof (r as { id?: unknown }).id === "string" &&
                  typeof (r as { name?: unknown }).name === "string",
              )
              .map((r) => ({
                id: r.id,
                name: r.name,
                depth: typeof r.depth === "number" ? r.depth : 0,
                path: typeof r.path === "string" ? r.path : r.name,
              }))
          : [];
        setQuickCaptureFolders(parsed);
        setQuickCaptureFoldersLoading(false);
      })
      .catch((err: unknown) => {
        if (qcFolderReqRef.current !== reqId) return;
        setQuickCaptureFolders([]);
        setQuickCaptureFoldersError(
          err instanceof Error
            ? err.message
            : "Could not load workspace folders.",
        );
        setQuickCaptureFoldersLoading(false);
      });
  }, [bridge?.capture]);
  useEffect(() => {
    if (!showQuickCapture || !workspaceOrigin) return;
    setQuickCaptureFolders([]);
    try {
      const raw = window.localStorage.getItem(
        `oa.quickCaptureDefaultFolder:${workspaceOrigin}`,
      );
      setQuickCaptureDefaultFolder(
        raw === null ? undefined : raw === "__root__" ? null : raw,
      );
    } catch {
      setQuickCaptureDefaultFolder(undefined);
    }
    loadQuickCaptureFolders();
  }, [showQuickCapture, workspaceOrigin, loadQuickCaptureFolders]);
  const handleSaveQuickCaptureDefault = useCallback(
    (folderId: string | null | undefined) => {
      setQuickCaptureDefaultFolder(folderId);
      if (!workspaceOrigin) return;
      try {
        const key = `oa.quickCaptureDefaultFolder:${workspaceOrigin}`;
        if (folderId === undefined) {
          window.localStorage.removeItem(key);
        } else {
          window.localStorage.setItem(
            key,
            folderId === null ? "__root__" : folderId,
          );
        }
      } catch {
        // Ignore storage restrictions.
      }
    },
    [workspaceOrigin],
  );
  const showBgMemoryError =
    bgMemoryImport.state.status === "failed" &&
    screen === "workspace" &&
    !importState &&
    !dialogOpen &&
    !showQuickCapture &&
    instanceDialogMode === null &&
    !showWorkspaceInstanceError;
  const shell = (
    <DesktopShell
      dockedSettings={portal !== null}
      settingsRedesigned={portalRedesign && portal !== null}
      overlayOpen={
        !!importState ||
        dialogOpen ||
        showQuickCapture ||
        instanceDialogMode !== null ||
        showWorkspaceInstanceError ||
        showBgMemoryError
      }
      instances={multiInstances.length > 0 ? multiInstances : undefined}
      activeInstanceId={activeInstanceId}
      instanceMenuOpen={instanceMenuOpen}
      instanceTriggerRef={instanceTriggerRef}
      onToggleInstanceMenu={() => setInstanceMenuOpen((open) => !open)}
      instanceSwitcher={
        multiInstances.length > 0 ? (
          <InstanceSwitcherPopover
            open={instanceMenuOpen}
            instances={multiInstances}
            activeInstanceId={activeInstanceId}
            triggerRef={instanceTriggerRef}
            onSwitch={(id) => void handleSwitchInstance(id)}
            onOpenWindow={(id) => void handleOpenInstanceWindow(id)}
            onAdd={() => {
              setInstanceError("");
              setInstanceDialogTargetId(null);
              setInstanceDialogMode("add");
            }}
            onManage={() => {
              setRequestedSection("instances");
              setScreen("settings");
            }}
            onClose={() => setInstanceMenuOpen(false)}
          />
        ) : undefined
      }
      search={search}
      closingTab={closingTab}
      os={os}
      theme={theme}
      nativeChrome={nativeChrome}
      screen={screen}
      quickOpenRequest={quickOpenRequest}
      onAdvanced={() => {
        setRequestedSection("advanced");
        setScreen("settings");
      }}
      onOpenAgents={handleOpenAgents}
      onCheckHelper={async () => {
        if (!bridge?.app.settings) return;
        setBusState("starting");
        try {
          const status = parseAppStatus(await bridge.app.status());
          const current = status.busState;
          if (
            current !== "running" &&
            current !== "starting" &&
            current !== "restarting"
          )
            await bridge.app.settings(
              !status.offline &&
                authIssue !== "unreachable" &&
                (current === "stopped" || current === "error")
                ? "restart"
                : "recheck",
            );
          await refreshState();
        } catch {
          setBusState("error");
        }
      }}
      settingsView={(apps, reviewHelper) =>
        bridge && workspaceOrigin ? (
          <SettingsView
            themePreference={themePreference}
            updateDetail={updateDetail}
            portal={portal ?? undefined}
            os={os}
            theme={theme}
            origin={workspaceOrigin}
            section={requestedSection}
            hideSectionTabs={portalRedesign && portal !== null}
            helperState={busState}
            select={setRequestedSection}
            apps={apps}
            onHelper={reviewHelper}
            folders={folders}
            localSync={localSyncEnabled}
            onPickFolder={handlePickFolder}
            onRefresh={() => refreshState()}
            offline={offline || authIssue === "unreachable"}
            bridge={bridge}
            switching={screen === "switch"}
            waiting={signInMode === "waiting"}
            error={SWITCH_ERRORS[signInMode]}
            onSwitch={openSwitch}
            onCancel={cancelSwitch}
            onStart={handleStartSignIn}
            onExit={exitSettings}
            onSignOut={handleSwitchWorkspace}
            hostedBaseDomain={hostedBaseDomain}
            instancesSection={
              multiInstances.length > 0 && bridge.instances ? (
                <InstancesSettingsSection
                  instances={multiInstances}
                  activeInstanceId={activeInstanceId}
                  notice={instanceNotice}
                  error={instanceError}
                  redesigned={portalRedesign && portal !== null}
                  onSwitch={(id) => void handleSwitchInstance(id)}
                  onReconnect={handleReconnectInstance}
                  onManage={(id) => {
                    setInstanceError("");
                    setInstanceDialogTargetId(id);
                    setInstanceDialogMode("manage");
                  }}
                  onAdd={() => {
                    setInstanceError("");
                    setInstanceDialogTargetId(null);
                    setInstanceDialogMode("add");
                  }}
                />
              ) : undefined
            }
            multiFolders={
              multiInstances.length > 0 && bridge.instances
                ? multiFolders
                : undefined
            }
            folderError={folderError}
            onPickMultiFolder={() => {
              setInstanceError("");
              setFolderError("");
              setInstanceDialogMode("folder");
            }}
            onRetryMultiFolder={(instId, fldId) =>
              void handleRetryMultiFolder(instId, fldId)
            }
            onPauseMultiFolder={(instId, fldId) =>
              void handlePauseMultiFolder(instId, fldId)
            }
            onResumeMultiFolder={(instId, fldId) =>
              void handleResumeMultiFolder(instId, fldId)
            }
            connectorAccessSection={connectorAccessSection}
            contextBootstrapEnabled={contextBootstrapEnabled}
            onImportMemories={
              contextBootstrapEnabled
                ? () => {
                    exitSettings();
                    setScreen("memory-bootstrap");
                  }
                : undefined
            }
            onWindowMinimize={() => void bridge.window?.minimize()}
            onWindowMaximize={() => void bridge.window?.maximize()}
            onWindowClose={() => void bridge.window?.close()}
          />
        ) : null
      }
      signInMode={signInMode}
      signupOrigin={signupOrigin}
      hostedBaseDomain={hostedBaseDomain}
      signInWorkspaceInput={signInWorkspaceInput}
      signInWaitingOrigin={signInWaitingOrigin}
      signInServerError={signInServerError}
      workspaceHost={workspaceHost}
      workspaceOrigin={workspaceOrigin}
      soloRecovery={soloRecovery}
      workspaceUnreachable={authIssue === "unreachable"}
      workspaceLoadError={workspaceLoadError}
      authRetryFailed={
        authRetryFailedFor !== null && authRetryFailedFor === authIssue
      }
      retryFailedTabId={retryFailedTabId}
      mcpUrl={
        workspaceOrigin ? `${workspaceOrigin.replace(/\/$/, "")}/mcp` : ""
      }
      selectedFolderPath={selectedFolder?.localPath ?? null}
      offline={offline}
      localSyncEnabled={localSyncEnabled}
      desktopFirstOnboarding={desktopFirstOnboarding}
      wizardOnboarding={wizardOnboarding && wizardResumeStep4}
      contextBootstrapEnabled={contextBootstrapEnabled}
      memoryDistillEnabled={memoryDistillEnabled}
      workspaceHosted={workspaceHosted}
      memoryScan={bridge?.memoryScan}
      bgMemoryImportState={bgMemoryImport.state}
      onStartBgMemoryImport={bgMemoryImport.start}
      onRetryBgMemoryImport={bgMemoryImport.retry}
      onDismissBgMemoryImport={bgMemoryImport.dismiss}
      onOpenMemoryBootstrap={
        contextBootstrapEnabled
          ? () => setScreen("memory-bootstrap")
          : undefined
      }
      onOpenMemoryUrl={(path) => {
        if (!bridge || !workspaceOrigin) return;
        const target = `${workspaceOrigin.replace(/\/$/, "")}${path}`;
        void bridge.tabs
          .open(target)
          .then(() => {
            setScreen("workspace");
            return refreshState();
          })
          .catch(() => undefined);
      }}
      onOpenWizardStepUrl={(path) => {
        if (!bridge || !workspaceOrigin) return;
        const target = `${workspaceOrigin.replace(/\/$/, "")}${path}`;
        void bridge.tabs
          .open(target)
          .then(() => {
            setScreen("workspace");
            return refreshState();
          })
          .catch(() => undefined);
      }}
      busState={busState}
      liveAgentCount={liveAgentCount}
      liveAgents={liveAgents}
      folderStatuses={folders.map((folder) => folder.status)}
      tabSnapshot={tabSnapshot}
      updateState={updateState}
      quickOpenItems={quickOpenItems}
      quitGuardDirtyTabs={quitGuardDirtyTabs}
      guided={guided}
      scanFailed={scanFailed}
      checkingApps={checkingApps}
      connectors={shownConnectors}
      activeFolder={selectedFolder}
      duplicateFolder={!!duplicateId && selectedFolderId === duplicateId}
      onDismissDuplicate={() => setDuplicateId(undefined)}
      readDoc={bridge?.app.readCachedDoc}
      thumbnail={localSyncEnabled ? bridge?.folders.thumbnail : undefined}
      onOpenArtifact={(id) => {
        if (
          !bridge ||
          !workspaceOrigin ||
          !selectedFolder?.artifacts?.some((card) => card.artifactId === id)
        )
          return;
        void bridge.tabs
          .open(`${workspaceOrigin}/a/${encodeURIComponent(id)}`)
          .then(() => {
            setScreen("workspace");
            return refreshState();
          })
          .catch(() => undefined);
      }}
      onNewDocInFolder={localSyncEnabled ? bridge?.folders.newDoc : undefined}
      onPauseFolder={
        bridge?.folders.pause
          ? (id) => {
              void bridge.folders
                .pause?.(id)
                .then(() => refreshState())
                .catch(() => undefined);
            }
          : undefined
      }
      onLocateFolder={bridge?.folders.locate}
      onStartSignIn={handleStartSignIn}
      onReopenBrowser={handleReopenBrowser}
      onClearSignInError={() => setSignInServerError(null)}
      onCancelSignIn={() => {
        signInAttemptRef.current = null;
        signInWaitingAttemptRef.current = null;
        setSignInMode("cancelled");
        void bridge?.auth.cancelSignIn?.().catch(() => undefined);
      }}
      onSignInWorkspaceInputChange={(value) => {
        hasEditedWorkspaceInputRef.current = true;
        setSignInWorkspaceInput(value);
      }}
      onSignInModeChange={(nextMode) => {
        if (nextMode !== "waiting") signInWaitingAttemptRef.current = null;
        setSignInMode(nextMode);
      }}
      onUseCustomServer={
        screen === "onboarding" ? openSwitch : handleUseCustomServer
      }
      onCopyConnector={bridge?.connectors.copy}
      onDownloadConnector={
        bridge?.connectors.download
          ? (id) => void bridge.connectors.download?.(id).catch(() => {})
          : undefined
      }
      onDisconnectConnector={
        bridge?.connectors.disconnect
          ? async (id) => {
              rememberOutcome(id, { status: "disconnecting" });
              const result = (await bridge.connectors
                .disconnect?.(id)
                .catch(() => null)) as { ok?: boolean } | null;
              await refreshState();
              rememberOutcome(
                id,
                result?.ok
                  ? null
                  : {
                      status: "disconnect_failed",
                      note: "Could not disconnect. Check the file’s permissions and try again.",
                    },
              );
            }
          : undefined
      }
      onConnectConnector={(id, action) => {
        if (!bridge) return;
        if (action === "prove" || action === "open-proof") {
          return bridge.connectors
            .recover?.(id, action)
            .then(async (reply) => {
              if (!(reply as { ok?: boolean } | null)?.ok) return false;
              if (action === "open-proof") setScreen("workspace");
              await refreshState();
              return true;
            })
            .catch(() => false);
        }
        // Buttons disappear during progress. Retain the keyboard position
        // on this row until the confirmation moves focus to Cancel.
        const row = (
          portal?.ownerDocument ?? document
        ).activeElement?.closest<HTMLElement>("[data-setup-row]");
        if (row?.dataset.setupRow === id && action !== "show-backup")
          row.focus({ preventScroll: true });
        const item = connectors.find((c) => c.id === id) ?? {
          id,
          displayName: id,
        };
        if (action === "retry") {
          rememberOutcome(id, null);
          void refreshState();
          return;
        }
        if (
          action !== "show-backup" &&
          action !== "review" &&
          action !== "cancel"
        )
          rememberOutcome(id, {
            status:
              action === "repair"
                ? "backup"
                : action === "check"
                  ? "checking_request"
                  : "connecting",
          });
        const request = action
          ? bridge.connectors.recover?.(id, action)
          : bridge.connectors.connect(id);
        void request
          ?.then(async (res) => {
            if (action === "show-backup") return;
            await refreshState();
            rememberOutcome(id, outcomeFromConnectResult(res, item));
          })
          .catch(() => rememberOutcome(id, outcomeFromConnectError(item)));
      }}
      onRestartApp={
        bridge?.connectors.restartApp
          ? (id: ConnectorId) => {
              const item = connectors.find((c) => c.id === id) ?? {
                id,
                displayName: id,
              };
              void bridge.connectors
                .restartApp?.(id)
                .then(
                  (res) =>
                    rememberOutcome(id, outcomeFromRestartResult(res, item)),
                  () =>
                    rememberOutcome(id, outcomeFromRestartResult(null, item)),
                )
                .then(() => refreshState())
                .catch(() => undefined);
            }
          : undefined
      }
      onRedetectConnectors={() => {
        if (!bridge || checkingApps) return;
        setCheckingApps(true);
        void bridge.connectors
          .detect(true)
          .then(acceptDetection)
          .catch(() => setScanFailed(true))
          .finally(() => setCheckingApps(false));
      }}
      onPickFolder={handlePickFolder}
      onRevealFolder={
        bridge?.folders.reveal
          ? (folderId) => {
              void bridge.folders.reveal?.(folderId).catch(() => undefined);
            }
          : undefined
      }
      onResumeFolder={
        bridge?.folders.resume
          ? (folderId) => {
              void bridge.folders
                .resume?.(folderId)
                .then(() => refreshState())
                .catch(() => undefined);
            }
          : undefined
      }
      onRetryFolder={
        bridge?.folders.retry
          ? (folderId) => {
              void bridge.folders
                .retry?.(folderId)
                .then(() => refreshState())
                .catch(() => undefined);
            }
          : undefined
      }
      onConfirmUnlink={(folderId) => {
        if (!bridge) return;
        void bridge.folders
          .remove(folderId)
          .then(() => {
            setScreen("workspace");
            return refreshState();
          })
          .catch(() => undefined);
      }}
      onHistory={(direction) => {
        const action =
          direction === "back" ? bridge?.tabs.goBack : bridge?.tabs.goForward;
        void action?.().catch(() => undefined);
      }}
      onActivateTab={handleActivateTab}
      onCloseTab={(tabId) => {
        if (!bridge) return;
        void bridge.tabs
          .close(tabId)
          .then(() => refreshState())
          .catch(() => undefined);
      }}
      onRetryAuth={bridge?.auth.retry ? handleRetryAuth : undefined}
      onRetryTab={bridge?.tabs.retry ? handleRetryTab : undefined}
      onSignInAgain={
        workspaceOrigin
          ? () => {
              setLeftExpiredCard(true);
              handleStartSignIn(workspaceOrigin);
            }
          : undefined
      }
      onSwitchWorkspace={bridge ? handleSwitchWorkspace : undefined}
      onSelectQuickOpen={handleSelectQuickOpen}
      onRestartToUpdate={() => {
        if (!bridge) return;
        void bridge.app.restartToUpdate().catch(() => undefined);
      }}
      onCancelQuitGuard={() => {
        setQuitGuardDirtyTabs([]);
        void bridge?.app.submitQuitDecision?.("cancel").catch(() => undefined);
      }}
      onQuitAnyway={() => {
        setQuitGuardDirtyTabs([]);
        void bridge?.app
          .submitQuitDecision?.("quit-anyway")
          .catch(() => undefined);
      }}
      onWaitAndSave={() => {
        void bridge?.app
          .submitQuitDecision?.("wait-and-save")
          .then((result) => {
            if (
              result &&
              typeof result === "object" &&
              (("ok" in result && result.ok) ||
                ("updateUnavailable" in result && result.updateUnavailable))
            )
              setQuitGuardDirtyTabs([]);
          })
          .catch(() => undefined);
      }}
      onWindowMinimize={
        bridge?.window
          ? () => {
              void bridge.window?.minimize().catch(() => undefined);
            }
          : undefined
      }
      onWindowMaximize={
        bridge?.window
          ? () => {
              void bridge.window?.maximize().catch(() => undefined);
            }
          : undefined
      }
      onWindowClose={
        bridge?.window
          ? () => {
              void bridge.window?.close().catch(() => undefined);
            }
          : undefined
      }
      onViewVisibleChange={handleViewVisibleChange}
    />
  );
  return (
    <>
      {shell}
      <div data-theme={theme}>
        {importState && bridge?.app.workspace && !quitGuardDirtyTabs.length && (
          <ImportDialog
            key={importState.stage}
            state={importState}
            run={bridge.app.workspace}
            migration={() => {
              void bridge.app
                .workspace?.({ action: "cancel" })
                .then(() =>
                  bridge.tabs.open(`${workspaceOrigin}/skill/import.md`),
                )
                .then(() => setScreen("workspace"))
                .catch(() => undefined);
            }}
          />
        )}
        {showQuickCapture && (
          <QuickCaptureModal
            os={os}
            open={showQuickCapture}
            signedIn={
              Boolean(workspaceOrigin) &&
              authIssue !== "expired" &&
              authIssue !== "keychain_unavailable"
            }
            workspaceName={workspaceHost || "Workspace"}
            clipboardPreview={quickCapturePreview}
            folders={quickCaptureFolders}
            foldersLoading={quickCaptureFoldersLoading}
            foldersError={quickCaptureFoldersError}
            onRetryFolders={loadQuickCaptureFolders}
            defaultFolderId={quickCaptureDefaultFolder}
            onSaveDefaultFolder={handleSaveQuickCaptureDefault}
            onSave={async (payload) => {
              if (!bridge?.capture) {
                throw new Error("Quick capture is unavailable.");
              }
              const saved = await bridge.capture.quickSave(payload);
              return saved as QuickCaptureSaveResult;
            }}
            onOpenArtifact={(url) => {
              void bridge?.tabs
                .open(url)
                .then(() => {
                  setScreen("workspace");
                  return refreshState();
                })
                .catch(() => undefined);
            }}
            onSignIn={() => {
              setScreen("signin");
            }}
            onClose={handleCloseQuickCapture}
          />
        )}
        {instanceDialogMode && (
          <InstanceDialog
            mode={instanceDialogMode}
            target={instanceDialogTarget}
            instances={multiInstances}
            activeInstanceId={activeInstanceId}
            connector={instanceDialogConnector}
            connectorGrants={
              instanceDialogConnector
                ? (connectorGrants[instanceDialogConnector.id] ?? [])
                : []
            }
            allowDevHttp={allowDevHttp}
            busy={instanceBusy}
            error={instanceError}
            onClose={closeInstanceDialog}
            onAddSubmit={(origin) => void handleAddInstance(origin)}
            onOpenSignOut={(id) => {
              setInstanceError("");
              setInstanceDialogTargetId(id);
              setInstanceDialogMode("out");
            }}
            onOpenRemove={(id) => {
              setInstanceError("");
              setInstanceDialogTargetId(id);
              setInstanceDialogMode("remove");
            }}
            onSignIn={handleReconnectInstance}
            onConfirmSignOut={(id) => void handleSignOutInstance(id)}
            onConfirmRemove={(id) => void handleRemoveInstance(id)}
            onReconnect={handleReconnectInstance}
            onPickFolderForInstance={(id) =>
              void handlePickFolderForInstance(id)
            }
            onSaveConnectorGrants={(cid, ids) =>
              void handleSaveConnectorGrants(cid, ids)
            }
          />
        )}
        {showWorkspaceInstanceError && (
          <div className="oa-inst-veil">
            <div
              role="alertdialog"
              aria-modal="true"
              aria-labelledby="oa-inst-error-heading"
              className="oa-inst-modal"
            >
              <h2 id="oa-inst-error-heading">Instance action failed</h2>
              <div className="oa-inst-feedback" role="alert">
                {instanceError}
              </div>
              <footer className="oa-inst-modal-footer">
                <button
                  type="button"
                  className="oa-inst-btn primary"
                  onClick={() => setInstanceError("")}
                >
                  Dismiss
                </button>
              </footer>
            </div>
          </div>
        )}
        {showBgMemoryError && bgMemoryImport.state.status === "failed" && (
          <div className="oa-inst-veil">
            <div
              role="alertdialog"
              aria-modal="true"
              aria-labelledby="oa-bg-memory-error-heading"
              className="oa-inst-modal"
              data-bg-memory-error-dialog=""
            >
              <h2 id="oa-bg-memory-error-heading">Memory import failed</h2>
              <div className="oa-inst-feedback" role="alert">
                {bgMemoryImport.state.error}
              </div>
              <footer className="oa-inst-modal-footer">
                <button
                  type="button"
                  className="oa-inst-btn"
                  onClick={() => bgMemoryImport.dismiss()}
                >
                  Dismiss
                </button>
                <button
                  type="button"
                  className="oa-inst-btn primary"
                  onClick={() => bgMemoryImport.retry()}
                >
                  Retry import
                </button>
              </footer>
            </div>
          </div>
        )}
        {dialogOpen && (
          <div className="oa-glass-scrim">
            <div
              ref={commandDialog}
              role="dialog"
              aria-modal="true"
              aria-labelledby="desktop-command"
              className="oa-native-dialog"
            >
              <h2 id="desktop-command">Keyboard Shortcuts</h2>
              {Object.entries({
                T: "New Tab",
                "1-9": "Switch Tab",
                N: "New Doc",
                K: "Quick Open",
                F: "Find in Page",
                W: "Close Tab",
                ",": "Settings",
                "Shift+I": "Import Files",
                "Shift+S": "Sync a Local Folder",
              }).map(([key, label]) => (
                <div
                  key={key}
                  style={{
                    display: "flex",
                    justifyContent: "space-between",
                  }}
                >
                  {label}
                  <kbd>
                    {mod}
                    {key}
                  </kbd>
                </div>
              ))}
              <button
                type="button"
                className="oa-btn sm"
                onClick={closeCommand}
              >
                Done
              </button>
            </div>
          </div>
        )}
      </div>
    </>
  );
}
