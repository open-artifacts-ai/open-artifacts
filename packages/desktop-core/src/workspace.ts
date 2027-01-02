/** The entire workspace-facing contract. Privileged chrome has a separate preload. */
export interface DesktopSidebarState {
  folders: {
    id: string;
    name: string;
    syncedCount: number;
    /** Confirmed IDs regardless of folder status. Older builds omit this field. */
    syncedArtifactIds?: readonly string[];
    /** Fixed status copy from main. Never a filesystem or network error. */
    syncExplanation?: string;
    status: "synced" | "syncing" | "paused" | "error" | "offline";
  }[];
  liveAgentCount: number;
  connectedAppCount: number;
}

export interface SettingsSlot {
  x: number;
  y: number;
  width: number;
  height: number;
}

/** The dashboard Appearance choice, reported so Desktop chrome can follow it. */
export type ThemePreference = "system" | "light" | "dark";

/** #6175: 4 Desktop sections in the redesigned Settings sidebar. */
export type DesktopSettingsSection =
  | "apps"
  | "folders"
  | "workspaces"
  | "app-updates";

export interface WorkspaceBridge {
  /** Current per-computer Desktop Appearance preference, when exposed by Desktop. */
  readonly themePreference?: ThemePreference;
  /** Reports the Appearance preference. Absent on older Desktop builds. */
  reportThemePreference?(preference: ThemePreference): Promise<void>;
  /** Empty space reserved by the dashboard. No local settings cross this bridge. */
  reportSettingsSlot?(rect: SettingsSlot | null): Promise<void>;
  readonly isDesktop: true;
  notificationStatus?(): Promise<"unknown" | "blocked" | "unavailable">;
  testNotification?(): Promise<
    "requested" | "failed" | "blocked" | "unavailable"
  >;
  openPresenter?(url: string): Promise<void>;
  openDesktopSettings?(section?: DesktopSettingsSection): Promise<void>;
  openAgentsPanel(): Promise<void>;
  /** #6109: opens the native Desktop Screen 4 ConnectorSetup + background memory view. */
  openOnboardingConnect?(): Promise<void>;
  openSyncedFolders(folderId?: string): Promise<void>;
  pickAndAddFolder(): Promise<void>;
  openTab(url: string, title?: string): Promise<void>;
  getDesktopSidebarState(): Promise<DesktopSidebarState>;
  subscribeDesktopSidebarState(
    cb: (state: DesktopSidebarState) => void,
  ): () => void;
}
