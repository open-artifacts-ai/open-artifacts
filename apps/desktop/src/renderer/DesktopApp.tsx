import type { ConnectorId } from "@oa/desktop-core";
import { useCallback, useEffect, useState } from "react";
import type { TabBarSnapshot } from "../main/tab-manager.ts";
import type { ChromeDesktopApi } from "../preload/chrome-bridge.ts";
import { type DesktopChromeScreen, DesktopShell } from "./DesktopShell.tsx";
import type {
  ConnectorItemState,
  DesktopOs,
  DesktopTheme,
  SignInMode,
  SyncedFolderState,
  UpdateBannerState,
} from "./types.ts";

const DEFAULT_ORIGIN = "https://open-artifacts.app";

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

function isTabBarSnapshot(value: unknown): value is TabBarSnapshot {
  if (!value || typeof value !== "object") return false;
  const v = value as Record<string, unknown>;
  return (
    Boolean(v.homeTab && typeof v.homeTab === "object") &&
    Array.isArray(v.visibleTabs) &&
    Array.isArray(v.overflowTabs) &&
    typeof v.activeTabId === "string"
  );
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
  const [theme, setTheme] = useState<DesktopTheme>(detectTheme);
  const [screen, setScreen] = useState<DesktopChromeScreen>("signin");
  const [signInMode, setSignInMode] = useState<SignInMode>("default");
  const [workspaceOrigin, setWorkspaceOrigin] = useState(DEFAULT_ORIGIN);
  const [signInError, setSignInError] = useState<string | null>(null);
  const [offline, setOffline] = useState(false);
  const [liveAgentCount, setLiveAgentCount] = useState(0);
  const [tabSnapshot, setTabSnapshot] =
    useState<TabBarSnapshot>(EMPTY_TAB_SNAPSHOT);
  const [connectors, setConnectors] = useState<ConnectorItemState[]>([]);
  const [folders, setFolders] = useState<SyncedFolderState[]>([]);
  const [updateState, setUpdateState] = useState<UpdateBannerState>({
    status: "idle",
  });

  useEffect(() => {
    const mq = window.matchMedia?.("(prefers-color-scheme: dark)");
    if (!mq || typeof mq.addEventListener !== "function") return;
    const onChange = (e: MediaQueryListEvent) => {
      setTheme(e.matches ? "dark" : "light");
    };
    mq.addEventListener("change", onChange);
    return () => mq.removeEventListener("change", onChange);
  }, []);

  const refreshState = useCallback(async () => {
    if (!bridge) return;
    try {
      const authRaw = (await bridge.auth.status()) as {
        signedIn?: boolean;
        instanceOrigin?: string;
      } | null;

      if (authRaw?.instanceOrigin) {
        setWorkspaceOrigin(authRaw.instanceOrigin);
      }

      if (!authRaw?.signedIn) {
        setScreen("signin");
        return;
      }

      const [tabsRaw, connectorsRaw, foldersRaw, appRaw] = await Promise.all([
        bridge.tabs.list().catch(() => null),
        bridge.connectors.detect().catch(() => null),
        bridge.folders.list().catch(() => null),
        bridge.app.status().catch(() => null),
      ]);

      if (isTabBarSnapshot(tabsRaw)) {
        setTabSnapshot(tabsRaw);
      }
      if (Array.isArray(connectorsRaw)) {
        setConnectors(connectorsRaw as ConnectorItemState[]);
      }
      if (Array.isArray(foldersRaw)) {
        setFolders(foldersRaw as SyncedFolderState[]);
      }
      if (appRaw && typeof appRaw === "object") {
        const st = appRaw as {
          offline?: boolean;
          liveAgentCount?: number;
          update?: UpdateBannerState;
        };
        if (typeof st.offline === "boolean") setOffline(st.offline);
        if (typeof st.liveAgentCount === "number") {
          setLiveAgentCount(st.liveAgentCount);
        }
        if (st.update && typeof st.update === "object") {
          setUpdateState(st.update);
        }
      }
      setScreen("workspace");
    } catch {
      setScreen("signin");
    }
  }, [bridge]);

  useEffect(() => {
    void refreshState();
  }, [refreshState]);

  const workspaceHost = (() => {
    try {
      return new URL(workspaceOrigin).host;
    } catch {
      return "open-artifacts.app";
    }
  })();

  const handleStartSignIn = (origin: string, fallbackMode: SignInMode) => {
    setSignInError(null);
    setSignInMode("waiting");
    if (!bridge) return;
    void bridge.auth
      .startSignIn(origin)
      .then(() => refreshState())
      .catch(() => {
        setSignInMode(fallbackMode);
        setSignInError(
          "Could not reach an Open Artifacts server at that URL. Check the address or VPN connection and try again.",
        );
      });
  };

  return (
    <DesktopShell
      os={os}
      theme={theme}
      screen={screen}
      signInMode={signInMode}
      signInServerError={signInError}
      workspaceHost={workspaceHost}
      mcpUrl={`${workspaceOrigin.replace(/\/$/, "")}/mcp`}
      selectedFolderPath={folders[0]?.localPath ?? null}
      offline={offline}
      liveAgentCount={liveAgentCount}
      tabSnapshot={tabSnapshot}
      updateState={updateState}
      connectors={connectors}
      activeFolder={folders[0]}
      onStartCloudSignIn={() => handleStartSignIn(workspaceOrigin, "default")}
      onCancelSignIn={() => setSignInMode("default")}
      onSubmitCustomOrigin={(origin) => {
        setWorkspaceOrigin(origin);
        handleStartSignIn(origin, "custom");
      }}
      onConnectConnector={(id: ConnectorId) => {
        if (!bridge) return;
        void bridge.connectors
          .connect(id)
          .then(() => refreshState())
          .catch(() => undefined);
      }}
      onRedetectConnectors={() => {
        if (!bridge) return;
        void bridge.connectors
          .detect()
          .then((res) => {
            if (Array.isArray(res)) setConnectors(res as ConnectorItemState[]);
          })
          .catch(() => undefined);
      }}
      onPickFolder={() => {
        if (!bridge) return;
        void bridge.folders
          .pickAndAdd()
          .then(() => refreshState())
          .catch(() => undefined);
      }}
      onActivateTab={(tabId) => {
        if (!bridge) return;
        void bridge.tabs
          .activate(tabId)
          .then(() => refreshState())
          .catch(() => undefined);
      }}
      onCloseTab={(tabId) => {
        if (!bridge) return;
        void bridge.tabs
          .close(tabId)
          .then(() => refreshState())
          .catch(() => undefined);
      }}
      onRestartToUpdate={() => {
        if (!bridge) return;
        void bridge.app.restartToUpdate().catch(() => undefined);
      }}
    />
  );
}
