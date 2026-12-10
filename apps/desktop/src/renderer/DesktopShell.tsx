import type { ConnectorId } from "@oa/desktop-core";
import { useEffect, useState } from "react";
import type { DesktopTabSummary, TabBarSnapshot } from "../main/tab-manager.ts";
import type { TrayMenuState } from "../main/tray-menu.ts";
import { ConnectorsPanel } from "./components/ConnectorsPanel.tsx";
import { OnboardingConnectView } from "./components/OnboardingConnectView.tsx";
import { QuickOpenModal } from "./components/QuickOpenModal.tsx";
import { QuitGuardDialog } from "./components/QuitGuardDialog.tsx";
import { SignInView } from "./components/SignInView.tsx";
import { SyncedFolderPanel } from "./components/SyncedFolderPanel.tsx";
import { Titlebar } from "./components/Titlebar.tsx";
import { TrayPopover } from "./components/TrayPopover.tsx";
import { UpdatePopover } from "./components/UpdatePopover.tsx";
import type {
  ConnectorItemState,
  DesktopOs,
  DesktopTheme,
  QuickOpenItem,
  SignInMode,
  SyncedFolderState,
  UpdateBannerState,
} from "./types.ts";

export type DesktopChromeScreen =
  | "signin"
  | "onboarding"
  | "workspace"
  | "connectors"
  | "folder"
  | "tray";

export interface DesktopShellProps {
  os: DesktopOs;
  theme: DesktopTheme;
  screen: DesktopChromeScreen;
  signInMode?: SignInMode;
  signInServerError?: string | null;
  signInCustomUrl?: string;
  workspaceHost?: string;
  mcpUrl?: string;
  selectedFolderPath?: string | null;
  offline?: boolean;
  liveAgentCount?: number;
  tabSnapshot: TabBarSnapshot;
  overflowOpenDefault?: boolean;
  updateState?: UpdateBannerState;
  updatePopoverOpenDefault?: boolean;
  quickOpenDefault?: boolean;
  quickOpenItems?: readonly QuickOpenItem[];
  quitGuardDirtyTabs?: readonly DesktopTabSummary[];
  connectors?: readonly ConnectorItemState[];
  activeFolder?: SyncedFolderState;
  unlinkConfirmOpenDefault?: boolean;
  trayState?: TrayMenuState;
  trayDecisionPreview?: string;
  onStartCloudSignIn?: () => void;
  onCancelSignIn?: () => void;
  onSubmitCustomOrigin?: (origin: string) => void;
  onConnectConnector?: (id: ConnectorId) => void;
  onRedetectConnectors?: () => void;
  onPickFolder?: () => void;
  onActivateTab?: (tabId: string) => void;
  onCloseTab?: (tabId: string) => void;
  onRestartToUpdate?: () => void;
  onQuitAnyway?: () => void;
  onWaitAndSave?: () => void;
  onTrayAction?: (itemId: string) => void;
}

/**
 * Top-level privileged Chrome renderer shell (`oa-app://chrome`) orchestrating
 * Sign-In, 1-Click Connect Onboarding, Multi-Tab Titlebar + Overflow + Auto-Update,
 * Agents & Connections, Synced Folder Edge States, Spotlight Quick Open, Quit Guard,
 * and Tray Popover strictly per DoR v6 (`nfjrqptjXWYuWGpH`) + Companion DoR v2 (`8JEC9LSv77PPVd8a`).
 */
export function DesktopShell({
  os,
  theme,
  screen,
  signInMode = "default",
  signInServerError = null,
  signInCustomUrl = "",
  workspaceHost = "open-artifacts.app",
  mcpUrl = "https://open-artifacts.app/mcp",
  selectedFolderPath = null,
  offline = false,
  liveAgentCount = 0,
  tabSnapshot,
  overflowOpenDefault = false,
  updateState = { status: "idle" },
  updatePopoverOpenDefault = false,
  quickOpenDefault = false,
  quickOpenItems = [],
  quitGuardDirtyTabs,
  connectors = [],
  activeFolder,
  unlinkConfirmOpenDefault = false,
  trayState,
  trayDecisionPreview,
  onStartCloudSignIn = () => {},
  onCancelSignIn = () => {},
  onSubmitCustomOrigin = () => {},
  onConnectConnector = () => {},
  onRedetectConnectors = () => {},
  onPickFolder = () => {},
  onActivateTab = () => {},
  onCloseTab = () => {},
  onRestartToUpdate = () => {},
  onQuitAnyway = () => {},
  onWaitAndSave = () => {},
  onTrayAction = () => {},
}: DesktopShellProps) {
  const [localSignInMode, setLocalSignInMode] =
    useState<SignInMode>(signInMode);
  const [updatePopoverOpen, setUpdatePopoverOpen] = useState(
    updatePopoverOpenDefault,
  );
  const [quickOpen, setQuickOpen] = useState(quickOpenDefault);
  const [showQuitGuard, setShowQuitGuard] = useState(
    Boolean(quitGuardDirtyTabs && quitGuardDirtyTabs.length > 0),
  );

  useEffect(() => {
    setLocalSignInMode(signInMode);
  }, [signInMode]);

  useEffect(() => {
    document.documentElement.setAttribute("data-theme", theme);
    document.documentElement.setAttribute("data-os", os);
  }, [theme, os]);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "k") {
        e.preventDefault();
        setQuickOpen((prev) => !prev);
      } else if (e.key === "Escape") {
        setQuickOpen(false);
        setUpdatePopoverOpen(false);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, []);

  if (screen === "signin") {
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
        <SignInView
          os={os}
          theme={theme}
          mode={localSignInMode}
          initialCustomUrl={signInCustomUrl}
          serverError={signInServerError}
          onModeChange={setLocalSignInMode}
          onStartCloudSignIn={() => {
            setLocalSignInMode("waiting");
            onStartCloudSignIn();
          }}
          onReopenBrowser={onStartCloudSignIn}
          onCancelSignIn={() => {
            setLocalSignInMode("default");
            onCancelSignIn();
          }}
          onSubmitCustomOrigin={onSubmitCustomOrigin}
        />
      </main>
    );
  }

  if (screen === "onboarding") {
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
        <OnboardingConnectView
          os={os}
          theme={theme}
          workspaceHost={workspaceHost}
          mcpUrl={mcpUrl}
          selectedFolderPath={selectedFolderPath}
          connectors={connectors}
          onConnect={onConnectConnector}
          onPickFolder={onPickFolder}
          onOpenWorkspace={() => onActivateTab(tabSnapshot.homeTab.id)}
          onCopyMcpUrl={(url) => {
            void navigator.clipboard?.writeText(url);
          }}
          onRedetect={onRedetectConnectors}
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
          onAction={onTrayAction}
        />
      </main>
    );
  }

  return (
    <div className="oa-win" data-os={os} data-theme={theme}>
      <Titlebar
        os={os}
        snapshot={tabSnapshot}
        offline={offline}
        liveAgentCount={liveAgentCount}
        updateState={updateState}
        overflowOpenDefault={overflowOpenDefault}
        onActivateTab={onActivateTab}
        onCloseTab={onCloseTab}
        onToggleUpdatePopover={() => setUpdatePopoverOpen((prev) => !prev)}
      />

      {updatePopoverOpen && updateState.status !== "idle" && (
        <UpdatePopover
          updateState={updateState}
          onLater={() => setUpdatePopoverOpen(false)}
          onRestartToUpdate={onRestartToUpdate}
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
        {screen === "connectors" && (
          <ConnectorsPanel
            theme={theme}
            connectors={connectors}
            onConnect={onConnectConnector}
            onRedetect={onRedetectConnectors}
            onRetryAllFailed={() => {
              for (const c of connectors) {
                if (c.status === "failed" && c.id !== "gemini") {
                  onConnectConnector(c.id);
                }
              }
            }}
            onUpdateAll={() => {
              for (const c of connectors) {
                if (c.status === "update_available" && c.id !== "gemini") {
                  onConnectConnector(c.id);
                }
              }
            }}
            onRestartApp={() => {}}
            onCopyManualSnippet={(_id, snippet) => {
              void navigator.clipboard?.writeText(snippet);
            }}
            onAddProjectFolder={onPickFolder}
            onCopyMcpConfig={() => {
              void navigator.clipboard?.writeText(mcpUrl);
            }}
            onOpenDocs={() => {}}
          />
        )}

        {screen === "folder" && activeFolder && (
          <SyncedFolderPanel
            os={os}
            folder={activeFolder}
            unlinkConfirmOpenDefault={unlinkConfirmOpenDefault}
            onReveal={() => {}}
            onNewDoc={() => {}}
            onResume={() => {}}
            onRetryNow={() => {}}
            onConfirmUnlink={() => {}}
          />
        )}

        {screen === "workspace" && (
          <div
            data-oa-webview-slot="true"
            style={{
              flex: 1,
              minHeight: 540,
              background: "var(--oa-surface)",
              margin: 8,
              borderRadius: 10,
              border: "1px solid var(--oa-divider)",
            }}
          />
        )}
      </main>

      <QuickOpenModal
        os={os}
        open={quickOpen}
        items={quickOpenItems}
        onSelect={(id) => {
          setQuickOpen(false);
          onActivateTab(id);
        }}
        onClose={() => setQuickOpen(false)}
      />

      {showQuitGuard && quitGuardDirtyTabs && quitGuardDirtyTabs.length > 0 && (
        <QuitGuardDialog
          dirtyTabs={quitGuardDirtyTabs}
          onCancel={() => setShowQuitGuard(false)}
          onQuitAnyway={onQuitAnyway}
          onWaitAndSave={onWaitAndSave}
        />
      )}
    </div>
  );
}
