/** The entire workspace-facing contract. Privileged chrome has a separate preload. */
export interface DesktopSidebarState {
  folders: {
    id: string;
    name: string;
    syncedCount: number;
    /** Live, confirmed bindings only. Older Desktop builds omit this field. */
    syncedArtifactIds?: readonly string[];
    status: "synced" | "syncing" | "paused" | "error" | "offline";
  }[];
  liveAgentCount: number;
  connectedAppCount: number;
}

export interface WorkspaceBridge {
  readonly isDesktop: true;
  openAgentsPanel(): Promise<void>;
  openSyncedFolders(folderId?: string): Promise<void>;
  pickAndAddFolder(): Promise<void>;
  openTab(url: string, title?: string): Promise<void>;
  getDesktopSidebarState(): Promise<DesktopSidebarState>;
  subscribeDesktopSidebarState(
    cb: (state: DesktopSidebarState) => void,
  ): () => void;
}
