import type {
  ConnectorId,
  DesktopLoadError,
  MemoryScanHarnessId,
} from "@oa/desktop-core";
import type { GuidedId } from "@oa/desktop-core/connector-registry";
import { isPaletteKey } from "@oa/shared";
import { useCallback, useEffect, useRef, useState } from "react";
import type { LiveAgentSummary } from "../live-agents.ts";
import type { DesktopTabSummary, TabBarSnapshot } from "../main/tab-manager.ts";
import type { TrayMenuState } from "../main/tray-menu.ts";
import type { ChromeDesktopApi } from "../preload/chrome-bridge.ts";
import type { BackgroundMemoryImportState } from "./background-memory-import.ts";
import { ConnectorsPanel } from "./components/ConnectorsPanel.tsx";
import { HelperPopover } from "./components/HelperPopover.tsx";
import type { InstanceUiSummary } from "./components/InstancesUi.tsx";
import { MemoryBootstrapView } from "./components/MemoryBootstrapView.tsx";
import { OnboardingConnectView } from "./components/OnboardingConnectView.tsx";
import { QuickOpenModal } from "./components/QuickOpenModal.tsx";
import { QuitGuardDialog } from "./components/QuitGuardDialog.tsx";
import {
  KeychainUnavailableView,
  LaunchOfflineCard,
  SessionExpiredView,
  TabFailedCard,
} from "./components/RecoveryViews.tsx";
import { SignInView } from "./components/SignInView.tsx";
import { SyncedFolderPanel } from "./components/SyncedFolderPanel.tsx";
import { Titlebar } from "./components/Titlebar.tsx";
import { TrayPopover } from "./components/TrayPopover.tsx";
import { UpdatePopover } from "./components/UpdatePopover.tsx";
import { useDismissablePopover } from "./hooks/useDialogFocusTrap.ts";
import type { NativeChrome } from "./native-chrome.ts";
import type {
  BusState,
  ConnectorItemState,
  DesktopOs,
  DesktopTheme,
  QuickOpenItem,
  SignInMode,
  SoloRecovery,
  SyncedFolderState,
  UpdateBannerState,
} from "./types.ts";

function hostOfUrl(url: string): string {
  try {
    return new URL(url).host;
  } catch {
    return "";
  }
}

export type DesktopChromeScreen =
  | "settings"
  | "switch"
  | "signin"
  | "onboarding"
  | "memory-bootstrap"
  | "workspace"
  | "connectors"
  | "folder"
  | "tray";

export interface DesktopShellProps {
  os: DesktopOs;
  theme: DesktopTheme;
  /** Set when the operating system draws the window buttons itself (macOS Electron window). */
  nativeChrome?: NativeChrome;
  screen: DesktopChromeScreen;
  dockedSettings?: boolean;
  settingsRedesigned?: boolean;
  settingsView?: (
    apps: React.ReactNode,
    reviewHelper: () => void,
  ) => React.ReactNode;
  onAdvanced?: () => void;
  onOpenAgents?: () => void;
  onCheckHelper?: () => void;
  quickOpenRequest?: number;
  search?: (query: string) => Promise<QuickOpenItem[]>;
  overlayOpen?: boolean;
  closingTab?: boolean;
  signInMode?: SignInMode;
  signupOrigin?: string;
  hostedBaseDomain?: string;
  signInServerError?: string | null;
  signInWorkspaceInput?: string;
  signInWaitingOrigin?: string | null;
  workspaceHost?: string;
  /** The saved workspace as an origin; Session Expired signs in to it again. */
  workspaceOrigin?: string;
  /**
   * A recovery card that takes the place of Sign In (DoR v11 #7). Needs
   * `screen="signin"`; Session Expired also needs `workspaceOrigin`.
   */
  soloRecovery?: SoloRecovery | null;
  /** The signed-in workspace cannot be reached; Home shows Launch Offline. */
  workspaceUnreachable?: boolean;
  /** What failed when the workspace could not be reached (Launch Offline). */
  workspaceLoadError?: DesktopLoadError;
  /** The last workspace or keychain "Try again" failed. */
  authRetryFailed?: boolean;
  /** The tab whose last "Try again" failed. */
  retryFailedTabId?: string | null;
  mcpUrl?: string;
  selectedFolderPath?: string | null;
  localSyncEnabled?: boolean;
  desktopFirstOnboarding?: boolean;
  /** #6109: When true (`onboarding.wizard_v1`), Screen 4 embeds ConnectorSetup + background memory opt-in. */
  wizardOnboarding?: boolean;
  contextBootstrapEnabled?: boolean;
  memoryDistillEnabled?: boolean;
  workspaceHosted?: boolean;
  memoryScan?: ChromeDesktopApi["memoryScan"];
  bgMemoryImportState?: BackgroundMemoryImportState;
  onStartBgMemoryImport?: (harnesses: readonly MemoryScanHarnessId[]) => void;
  onRetryBgMemoryImport?: () => void;
  onDismissBgMemoryImport?: () => void;
  onOpenMemoryBootstrap?: () => void;
  onOpenMemoryUrl?: (
    path: "/memory" | "/memory/import" | "/memory/review",
  ) => void;
  onOpenWizardStepUrl?: (path: string) => void;
  offline?: boolean;
  busState?: BusState;
  onDisconnectConnector?: (id: ConnectorId) => void;
  onCopyConnector?: (id?: ConnectorId) => Promise<unknown>;
  onDownloadConnector?: (id: ConnectorId) => void;
  liveAgentCount?: number;
  liveAgents?: readonly LiveAgentSummary[];
  folderStatuses?: readonly SyncedFolderState["status"][];
  tabSnapshot: TabBarSnapshot;
  overflowOpenDefault?: boolean;
  updateState?: UpdateBannerState;
  updatePopoverOpenDefault?: boolean;
  quickOpenDefault?: boolean;
  quickOpenItems?: readonly QuickOpenItem[];
  quitGuardDirtyTabs?: readonly DesktopTabSummary[];
  guided?: readonly GuidedId[];
  scanFailed?: boolean;
  checkingApps?: boolean;
  connectors?: readonly ConnectorItemState[];
  activeFolder?: SyncedFolderState;
  duplicateFolder?: boolean;
  onDismissDuplicate?: () => void;
  thumbnail?: (folderId: string, artifactId: string) => Promise<string | null>;
  readDoc?: (id: string) => Promise<string | null>;
  onOpenArtifact?: (id: string) => void;
  onPauseFolder?: (id: string) => void;
  onLocateFolder?: (id: string) => Promise<unknown>;
  unlinkConfirmOpenDefault?: boolean;
  trayState?: TrayMenuState;
  trayDecisionPreview?: string;
  onStartSignIn?: (origin: string) => void;
  onReopenBrowser?: (origin: string) => void;
  onCancelSignIn?: () => void;
  onSignInWorkspaceInputChange?: (value: string) => void;
  onSignInModeChange?: (mode: SignInMode) => void;
  onClearSignInError?: () => void;
  onConnectConnector?: import("./components/ConnectorSetup.tsx").OnSetup;
  onRedetectConnectors?: () => void;
  onRestartApp?: (id: ConnectorId) => void;
  onPickFolder?: () => void;
  onUseCustomServer?: () => void;
  onRevealFolder?: (folderId: string) => void;
  onNewDocInFolder?: (folderId: string) => unknown;
  onResumeFolder?: (folderId: string) => void;
  onRetryFolder?: (folderId: string) => void;
  onConfirmUnlink?: (folderId: string) => void;
  onHistory?: (direction: "back" | "forward") => void;
  onActivateTab?: (tabId: string) => void;
  onCloseTab?: (tabId: string) => void;
  /** "Try again" on Launch Offline and Keychain Unavailable. */
  onRetryAuth?: () => void;
  /** "Try again" on Tab Failed. */
  onRetryTab?: (tabId: string) => void;
  onSignInAgain?: () => void;
  /** "Switch workspace": signs out and opens Sign In. */
  onSwitchWorkspace?: () => void;
  onSelectQuickOpen?: (id: string) => void;
  onRestartToUpdate?: () => void;
  onCancelQuitGuard?: () => void;
  onQuitAnyway?: () => void;
  onWaitAndSave?: () => void;
  onTrayAction?: (itemId: string) => void;
  onWindowMinimize?: () => void;
  onWindowMaximize?: () => void;
  onWindowClose?: () => void;
  onViewVisibleChange?: (
    visible: boolean,
    tabBackdrop: boolean,
  ) => Promise<string | undefined>;
  instances?: readonly InstanceUiSummary[];
  activeInstanceId?: string | null;
  instanceMenuOpen?: boolean;
  instanceTriggerRef?: React.RefObject<HTMLButtonElement | null>;
  onToggleInstanceMenu?: () => void;
  instanceSwitcher?: React.ReactNode;
}

/**
 * Top-level privileged Chrome renderer shell (`oa-app://chrome`) orchestrating
 * Sign-In, 1-Click Connect Onboarding, Multi-Tab Titlebar + Overflow + Auto-Update,
 * Agents & Connections, Synced Folder Edge States, Spotlight Quick Open, Quit Guard,
 * and Tray Popover strictly per DoR v6 (`nfjrqptjXWYuWGpH`) + Companion DoR v4 (`8JEC9LSv77PPVd8a`).
 */
export function DesktopShell({
  os,
  theme,
  nativeChrome = null,
  screen,
  dockedSettings,
  settingsRedesigned = false,
  settingsView,
  onAdvanced,
  onOpenAgents,
  onCheckHelper,
  quickOpenRequest,
  search,
  overlayOpen,
  closingTab,
  signInMode = "input",
  signupOrigin,
  hostedBaseDomain,
  signInServerError = null,
  signInWorkspaceInput,
  signInWaitingOrigin = null,
  workspaceHost = "open-artifacts.app",
  workspaceOrigin = "",
  soloRecovery = null,
  workspaceUnreachable = false,
  workspaceLoadError,
  authRetryFailed = false,
  retryFailedTabId = null,
  mcpUrl = "https://open-artifacts.app/mcp",
  selectedFolderPath = null,
  localSyncEnabled = false,
  desktopFirstOnboarding = false,
  wizardOnboarding = false,
  contextBootstrapEnabled = false,
  memoryDistillEnabled = false,
  workspaceHosted = false,
  memoryScan,
  bgMemoryImportState,
  onStartBgMemoryImport,
  onRetryBgMemoryImport,
  onDismissBgMemoryImport,
  onOpenMemoryBootstrap,
  onOpenMemoryUrl,
  onOpenWizardStepUrl,
  offline = false,
  busState,
  onDisconnectConnector,
  onDownloadConnector,
  onCopyConnector,
  liveAgentCount = 0,
  liveAgents = [],
  folderStatuses,
  tabSnapshot,
  overflowOpenDefault = false,
  updateState = { status: "idle" },
  updatePopoverOpenDefault = false,
  quickOpenDefault = false,
  quickOpenItems = [],
  quitGuardDirtyTabs,
  guided,
  scanFailed,
  checkingApps,
  connectors = [],
  activeFolder,
  duplicateFolder,
  onDismissDuplicate,
  onOpenArtifact,
  onPauseFolder,
  onLocateFolder,
  thumbnail,
  readDoc,
  unlinkConfirmOpenDefault = false,
  trayState,
  trayDecisionPreview,
  onStartSignIn,
  onReopenBrowser,
  onCancelSignIn,
  onSignInWorkspaceInputChange,
  onSignInModeChange,
  onClearSignInError,
  onConnectConnector,
  onRedetectConnectors,
  onRestartApp,
  onPickFolder,
  onUseCustomServer,
  onRevealFolder,
  onNewDocInFolder,
  onResumeFolder,
  onRetryFolder,
  onConfirmUnlink,
  onHistory,
  onActivateTab,
  onCloseTab,
  onRetryAuth,
  onRetryTab,
  onSignInAgain,
  onSwitchWorkspace,
  onSelectQuickOpen,
  onRestartToUpdate,
  onCancelQuitGuard,
  onQuitAnyway,
  onWaitAndSave,
  onTrayAction,
  onWindowMinimize,
  onWindowMaximize,
  onWindowClose,
  onViewVisibleChange,
  instances,
  activeInstanceId,
  instanceMenuOpen = false,
  instanceTriggerRef,
  onToggleInstanceMenu,
  instanceSwitcher,
}: DesktopShellProps) {
  const [localSignInMode, setLocalSignInMode] =
    useState<SignInMode>(signInMode);
  const [updatePopoverOpen, setUpdatePopoverOpen] = useState(
    updatePopoverOpenDefault,
  );
  const [helperOpen, setHelperOpen] = useState(false);
  const helperRef = useRef<HTMLDivElement>(null);
  const helperTrigger = useRef<HTMLButtonElement>(null);
  const closeHelper = useCallback(() => setHelperOpen(false), []);
  const reviewHelper = () => setHelperOpen(true);
  useDismissablePopover(helperOpen, helperRef, closeHelper, helperTrigger);
  const helper = helperOpen && (
    <HelperPopover
      panel={helperRef}
      close={closeHelper}
      state={busState}
      offline={offline || workspaceUnreachable}
      syncing={Boolean(folderStatuses?.includes("syncing"))}
      liveAgentCount={liveAgentCount}
      liveAgents={liveAgents}
      host={workspaceHost}
      check={onCheckHelper}
      onOpenAgents={onOpenAgents}
      advanced={() => {
        closeHelper();
        onAdvanced?.();
      }}
    />
  );
  const [overflowOpen, setOverflowOpen] = useState(overflowOpenDefault);
  const [quickOpen, setQuickOpen] = useState(quickOpenDefault);
  const consumedQuickOpen = useRef(0);
  const [showQuitGuard, setShowQuitGuard] = useState(
    Boolean(quitGuardDirtyTabs && quitGuardDirtyTabs.length > 0),
  );
  const updatePopoverRef = useRef<HTMLDivElement | null>(null);
  const updateTriggerRef = useRef<HTMLButtonElement | null>(null);
  const closeUpdatePopover = useCallback(() => setUpdatePopoverOpen(false), []);

  useEffect(() => {
    const request = quickOpenRequest ?? 0;
    const fresh = request !== consumedQuickOpen.current;
    consumedQuickOpen.current = request;
    if (overlayOpen || showQuitGuard || quitGuardDirtyTabs?.length)
      setQuickOpen(false);
    else if (fresh && request) setQuickOpen((open) => !open);
  }, [overlayOpen, showQuitGuard, quitGuardDirtyTabs, quickOpenRequest]);
  const webviewVisible =
    !overlayOpen &&
    (screen === "workspace" || !!dockedSettings) &&
    !helperOpen &&
    !quickOpen &&
    !instanceMenuOpen &&
    !updatePopoverOpen &&
    !overflowOpen &&
    !showQuitGuard;

  const [backdrop, setBackdrop] = useState<string>();
  const showBackdrop = screen === "workspace" && !webviewVisible;
  useEffect(() => {
    let current = true;
    setBackdrop(undefined);
    const result = onViewVisibleChange?.(webviewVisible, showBackdrop);
    if (showBackdrop)
      void result?.then((image) => {
        if (current) setBackdrop(image);
      });
    return () => {
      current = false;
    };
  }, [webviewVisible, showBackdrop, onViewVisibleChange]);

  useDismissablePopover(
    updatePopoverOpen && updateState.status !== "idle",
    updatePopoverRef,
    closeUpdatePopover,
    updateTriggerRef,
  );

  useEffect(() => {
    setLocalSignInMode(signInMode);
  }, [signInMode]);

  useEffect(() => {
    setShowQuitGuard(
      Boolean(quitGuardDirtyTabs && quitGuardDirtyTabs.length > 0),
    );
  }, [quitGuardDirtyTabs]);

  useEffect(() => {
    document.documentElement.setAttribute("data-theme", theme);
    document.documentElement.setAttribute("data-os", os);
  }, [theme, os]);

  useEffect(() => {
    if (nativeChrome) {
      document.documentElement.setAttribute("data-native-chrome", nativeChrome);
    } else {
      document.documentElement.removeAttribute("data-native-chrome");
    }
  }, [nativeChrome]);

  useEffect(() => {
    if (
      screen === "signin" ||
      screen === "onboarding" ||
      screen === "memory-bootstrap" ||
      screen === "settings" ||
      screen === "switch"
    ) {
      setQuickOpen(false);
      setOverflowOpen(false);
      setUpdatePopoverOpen(false);
      return;
    }
    const onKeyDown = (e: KeyboardEvent) => {
      if (isPaletteKey(e)) {
        if (showQuitGuard || overlayOpen) return;
        e.preventDefault();
        setQuickOpen((prev) => !prev);
      } else if (e.key === "Escape") {
        setQuickOpen(false);
        setUpdatePopoverOpen(false);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [screen, showQuitGuard, overlayOpen]);

  if (screen === "switch") return settingsView?.(null, reviewHelper);
  if (screen === "signin" && soloRecovery === "keychain_unavailable") {
    return (
      <main className="oa-solo-main" data-os={os} data-theme={theme}>
        <KeychainUnavailableView
          os={os}
          theme={theme}
          retryFailed={authRetryFailed}
          onRetry={onRetryAuth}
          onWindowMinimize={onWindowMinimize}
          onWindowMaximize={onWindowMaximize}
          onWindowClose={onWindowClose}
        />
      </main>
    );
  }

  if (screen === "signin" && soloRecovery === "expired" && workspaceOrigin) {
    return (
      <main className="oa-solo-main" data-os={os} data-theme={theme}>
        <SessionExpiredView
          os={os}
          theme={theme}
          workspaceOrigin={workspaceOrigin}
          hostedBaseDomain={hostedBaseDomain}
          onSignInAgain={onSignInAgain}
          onSwitchWorkspace={onSwitchWorkspace}
          onWindowMinimize={onWindowMinimize}
          onWindowMaximize={onWindowMaximize}
          onWindowClose={onWindowClose}
        />
      </main>
    );
  }

  if (screen === "signin") {
    return (
      <main className="oa-solo-main" data-os={os} data-theme={theme}>
        <SignInView
          os={os}
          theme={theme}
          mode={localSignInMode}
          signupOrigin={signupOrigin}
          hostedBaseDomain={hostedBaseDomain}
          workspaceInput={signInWorkspaceInput}
          waitingOrigin={signInWaitingOrigin}
          serverError={signInServerError}
          onWorkspaceInputChange={onSignInWorkspaceInputChange}
          onModeChange={(nextMode) => {
            setLocalSignInMode(nextMode);
            onSignInModeChange?.(nextMode);
          }}
          onClearError={onClearSignInError}
          onStartSignIn={(origin) => {
            setLocalSignInMode("waiting");
            onStartSignIn?.(origin);
          }}
          onReopenBrowser={(origin) => {
            if (onReopenBrowser) {
              onReopenBrowser(origin);
            } else {
              onStartSignIn?.(origin);
            }
          }}
          onCancelSignIn={() => {
            setLocalSignInMode("cancelled");
            onCancelSignIn?.();
          }}
          onWindowMinimize={onWindowMinimize}
          onWindowMaximize={onWindowMaximize}
          onWindowClose={onWindowClose}
        />
      </main>
    );
  }

  if (screen === "memory-bootstrap" && contextBootstrapEnabled && memoryScan) {
    return (
      <main className="oa-solo-main" data-os={os} data-theme={theme}>
        {helper}
        <MemoryBootstrapView
          key={workspaceOrigin || workspaceHost}
          os={os}
          theme={theme}
          workspaceHost={workspaceHost}
          hosted={workspaceHosted}
          distillEnabled={memoryDistillEnabled}
          memoryScan={memoryScan}
          busState={busState}
          offline={offline || workspaceUnreachable}
          helperOpen={helperOpen}
          onHelper={() => setHelperOpen((open) => !open)}
          helperTriggerRef={helperTrigger}
          onSkip={() => onActivateTab?.(tabSnapshot.homeTab.id)}
          onOpenWebImport={() => onOpenMemoryUrl?.("/memory/import")}
          onOpenMemoryReview={() => onOpenMemoryUrl?.("/memory/review")}
          onOpenMemory={() => onOpenMemoryUrl?.("/memory")}
          onWindowMinimize={onWindowMinimize}
          onWindowMaximize={onWindowMaximize}
          onWindowClose={onWindowClose}
        />
      </main>
    );
  }

  if (screen === "onboarding") {
    return (
      <main className="oa-solo-main" data-os={os} data-theme={theme}>
        {helper}
        <OnboardingConnectView
          offline={offline || workspaceUnreachable}
          onDisconnect={onDisconnectConnector}
          onHelper={() => setHelperOpen((open) => !open)}
          helperOpen={helperOpen}
          helperTriggerRef={helperTrigger}
          busState={busState}
          os={os}
          theme={theme}
          workspaceHost={workspaceHost}
          mcpUrl={mcpUrl}
          selectedFolderPath={selectedFolderPath}
          localSyncEnabled={localSyncEnabled}
          desktopFirst={desktopFirstOnboarding}
          wizardV1={wizardOnboarding}
          memoryScan={memoryScan}
          bgMemoryImportState={bgMemoryImportState}
          onStartBgMemoryImport={onStartBgMemoryImport}
          onRetryBgMemoryImport={onRetryBgMemoryImport}
          onDismissBgMemoryImport={onDismissBgMemoryImport}
          contextBootstrapEnabled={contextBootstrapEnabled}
          onWizardStep={(nextStep, opts) => {
            if (onOpenWizardStepUrl) {
              const bgParam =
                opts.bgMemoryOptIn === true
                  ? "&bgMemory=1"
                  : opts.bgMemoryOptIn === false
                    ? "&bgMemory=0"
                    : "";
              const qs = `/?wizardStep=${nextStep}${bgParam}${
                opts.skipped ? "&skipped=1" : ""
              }`;
              onOpenWizardStepUrl(qs);
            } else {
              onActivateTab?.(tabSnapshot.homeTab.id);
            }
          }}
          onImportMemories={onOpenMemoryBootstrap}
          guided={guided}
          scanFailed={scanFailed}
          checkingApps={checkingApps}
          connectors={connectors}
          onConnect={(id, action) => onConnectConnector?.(id, action)}
          onPickFolder={() => onPickFolder?.()}
          onUseCustomServer={onUseCustomServer}
          onOpenWorkspace={() => onActivateTab?.(tabSnapshot.homeTab.id)}
          onCopyMcpUrl={() => void onCopyConnector?.("chatgpt").catch(() => {})}
          onRedetect={() => onRedetectConnectors?.()}
          onRestartApp={onRestartApp}
          onWindowMinimize={onWindowMinimize}
          onWindowMaximize={onWindowMaximize}
          onWindowClose={onWindowClose}
        />
      </main>
    );
  }

  if (screen === "tray" && trayState) {
    return (
      <main
        style={{
          minHeight: "100vh",
          display: "flex",
          alignItems: "center",
          justifyContent: "center",
          padding: 16,
        }}
        data-os={os}
        data-theme={theme}
      >
        <TrayPopover
          os={os}
          trayState={trayState}
          decisionPreview={trayDecisionPreview}
          onAction={(itemId) => onTrayAction?.(itemId)}
        />
      </main>
    );
  }

  // Recovery & Offline (DoR v11 #7): the main process hides the page of a
  // tab that failed to load, and one of these cards shows in its place.
  const homeTab = tabSnapshot.homeTab;
  const homeUnreachable = workspaceUnreachable || homeTab.loadFailed === true;
  const activeTab =
    tabSnapshot.activeTabId === homeTab.id
      ? homeTab
      : [...tabSnapshot.visibleTabs, ...tabSnapshot.overflowTabs].find(
          (tab) => tab.id === tabSnapshot.activeTabId,
        );
  // Native panels suppress the active tab. Updates, workspace connectivity
  // and folder trouble still take priority over the bus in the titlebar.
  const apps = (
    <ConnectorsPanel
      theme={theme}
      guided={guided}
      scanFailed={scanFailed}
      checkingApps={checkingApps}
      connectors={connectors}
      onConnect={(id, action) => onConnectConnector?.(id, action)}
      onRedetect={() => onRedetectConnectors?.()}
      onRestartApp={onRestartApp}
      onDisconnect={onDisconnectConnector}
      onCopy={onCopyConnector}
      onDownload={onDownloadConnector}
      os={os}
      localSyncEnabled={localSyncEnabled}
      selectedFolderPath={selectedFolderPath}
      onPickFolder={onPickFolder}
      mcpUrl={mcpUrl}
      redesigned={settingsRedesigned}
    />
  );
  const showLaunchOffline = activeTab === homeTab && homeUnreachable;
  const failedTab =
    activeTab && activeTab !== homeTab && activeTab.loadFailed
      ? activeTab
      : null;

  return (
    <div className="oa-win" data-os={os} data-theme={theme}>
      <Titlebar
        os={os}
        snapshot={tabSnapshot}
        onHelper={() => setHelperOpen((open) => !open)}
        helperOpen={helperOpen}
        helperTriggerRef={helperTrigger}
        suppressActiveTab={screen === "folder"}
        settingsOpen={screen === "settings" || screen === "connectors"}
        offline={offline}
        busState={busState}
        unreachable={homeUnreachable}
        liveAgentCount={liveAgentCount}
        folderStatuses={folderStatuses}
        updateState={updateState}
        overflowOpenDefault={overflowOpenDefault}
        updateTriggerRef={updateTriggerRef}
        onHistory={onHistory}
        onActivateTab={(tabId) => onActivateTab?.(tabId)}
        onCloseTab={(tabId) => onCloseTab?.(tabId)}
        onToggleUpdatePopover={() => setUpdatePopoverOpen((prev) => !prev)}
        onOverflowOpenChange={setOverflowOpen}
        instances={instances}
        activeInstanceId={activeInstanceId}
        instanceMenuOpen={instanceMenuOpen}
        instanceTriggerRef={instanceTriggerRef}
        onToggleInstanceMenu={onToggleInstanceMenu}
        onWindowMinimize={onWindowMinimize}
        onWindowMaximize={onWindowMaximize}
        onWindowClose={onWindowClose}
      />

      {instanceSwitcher}
      {helper}
      {updatePopoverOpen && updateState.status !== "idle" && (
        <UpdatePopover
          popoverRef={updatePopoverRef}
          updateState={updateState}
          onLater={closeUpdatePopover}
          onRestartToUpdate={() => {
            closeUpdatePopover();
            onRestartToUpdate?.();
          }}
        />
      )}

      <main
        style={{
          flex: 1,
          minHeight: 0,
          display: "flex",
          justifyContent: "center",
          background: "var(--oa-bg)",
        }}
      >
        {(screen === "settings" || screen === "connectors") &&
          (settingsView?.(apps, reviewHelper) ?? apps)}

        {screen === "folder" &&
          (activeFolder ? (
            <SyncedFolderPanel
              key={activeFolder.id}
              os={os}
              workspaceHost={workspaceHost}
              duplicate={duplicateFolder}
              onDismissDuplicate={onDismissDuplicate}
              thumbnail={thumbnail}
              readDoc={readDoc}
              onOpenArtifact={onOpenArtifact}
              onPause={onPauseFolder}
              onLocate={onLocateFolder}
              folder={activeFolder}
              unlinkConfirmOpenDefault={unlinkConfirmOpenDefault}
              onReveal={onRevealFolder}
              onNewDoc={onNewDocInFolder}
              onResume={onResumeFolder}
              onRetryNow={onRetryFolder}
              onConfirmUnlink={onConfirmUnlink}
            />
          ) : (
            <section className="oa-panel-body" aria-label="Synced Folders">
              <div className="oa-empty-drop">
                <h1
                  style={{
                    margin: 0,
                    fontSize: "var(--oa-text-lg)",
                    fontWeight: 600,
                  }}
                >
                  No synced folder linked yet
                </h1>
                <div
                  style={{
                    fontSize: "var(--oa-text-sm)",
                    color: "var(--oa-text-2)",
                    maxWidth: 400,
                  }}
                >
                  Choose a local folder to keep Markdown Docs and binary
                  artifacts synced with Open Artifacts.
                </div>
                <button
                  type="button"
                  className="oa-btn accent"
                  disabled={!onPickFolder}
                  onClick={onPickFolder}
                >
                  Sync a local folder...
                </button>
              </div>
            </section>
          ))}

        {screen === "workspace" && showLaunchOffline && (
          <>
            <h1 className="oa-sr-only">Open Artifacts Workspace</h1>
            <LaunchOfflineCard
              workspaceHost={workspaceHost || hostOfUrl(homeTab.url)}
              url={(workspaceLoadError ?? homeTab.loadError)?.url}
              code={(workspaceLoadError ?? homeTab.loadError)?.code}
              retryFailed={authRetryFailed}
              onRetry={onRetryAuth}
              onSwitchWorkspace={onSwitchWorkspace}
            />
          </>
        )}

        {screen === "workspace" && failedTab && (
          <>
            <h1 className="oa-sr-only">Open Artifacts Workspace</h1>
            <TabFailedCard
              tabUrl={failedTab.url}
              url={failedTab.loadError?.url}
              code={failedTab.loadError?.code}
              retryFailed={retryFailedTabId === failedTab.id}
              onRetry={onRetryTab ? () => onRetryTab(failedTab.id) : undefined}
              onCloseTab={
                onCloseTab ? () => onCloseTab(failedTab.id) : undefined
              }
            />
          </>
        )}

        {screen === "workspace" && !showLaunchOffline && !failedTab && (
          <>
            <h1 className="oa-sr-only">Open Artifacts Workspace</h1>
            <div
              data-oa-webview-slot="true"
              style={{
                flex: 1,
                width: "100%",
                minHeight: 540,
                margin: 0,
                borderRadius: 0,
                border: 0,
                background: "var(--oa-surface)",
              }}
            >
              {showBackdrop && backdrop && (
                <img className="oa-tab-backdrop" alt="" src={backdrop} />
              )}
            </div>
          </>
        )}
      </main>

      <QuickOpenModal
        os={os}
        open={quickOpen && !overlayOpen && !showQuitGuard}
        search={search}
        items={quickOpenItems}
        onSelect={(id) => {
          setQuickOpen(false);
          if (onSelectQuickOpen) {
            onSelectQuickOpen(id);
          } else {
            onActivateTab?.(id);
          }
        }}
        onClose={() => setQuickOpen(false)}
      />

      {showQuitGuard && quitGuardDirtyTabs && quitGuardDirtyTabs.length > 0 && (
        <QuitGuardDialog
          closingTab={closingTab}
          dirtyTabs={quitGuardDirtyTabs}
          onCancel={() => {
            setShowQuitGuard(false);
            onCancelQuitGuard?.();
          }}
          onQuitAnyway={() => onQuitAnyway?.()}
          onWaitAndSave={() => onWaitAndSave?.()}
        />
      )}
    </div>
  );
}
