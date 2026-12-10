export type TraySyncStatus = "synced" | "syncing" | "paused" | "offline";

export interface TrayFolderEntry {
  readonly folderId: string;
  readonly displayName: string;
  readonly fileCount: number;
  readonly paused: boolean;
}

export interface TrayMenuState {
  readonly platform: NodeJS.Platform;
  readonly syncStatus: TraySyncStatus;
  readonly pendingDecisions: number;
  readonly paused: boolean;
  readonly folders: readonly TrayFolderEntry[];
}

export interface TrayMenuItem {
  readonly id: string;
  readonly type: "normal" | "separator";
  readonly label?: string;
  readonly sublabel?: string;
  readonly accelerator?: string;
  readonly enabled?: boolean;
}

const SAFE_FOLDER_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;

/**
 * Builds the native macOS Menu Bar and Windows 11 System Tray menu model matching
 * locked Edge-States Companion DoR v2 (#4).
 */
export function buildTrayMenuModel(state: TrayMenuState): TrayMenuItem[] {
  const isMac = state.platform === "darwin";
  const quickAccel = isMac ? "Cmd+K" : "Ctrl+K";
  const quitAccel = isMac ? "Cmd+Q" : "Alt+F4";
  const statusLabel =
    state.syncStatus === "synced"
      ? "Synced"
      : state.syncStatus === "syncing"
        ? "Syncing..."
        : state.syncStatus === "paused"
          ? "Paused"
          : "Offline";

  const items: TrayMenuItem[] = [
    {
      id: "status-header",
      type: "normal",
      label: `Open Artifacts · ${statusLabel}`,
      enabled: false,
    },
  ];

  if (state.pendingDecisions > 0) {
    const noun = state.pendingDecisions === 1 ? "item needs" : "items need";
    items.push({
      id: "needs-decision",
      type: "normal",
      label: `${state.pendingDecisions} ${noun} your decision`,
      enabled: true,
    });
  }

  items.push(
    { id: "sep-main", type: "separator" },
    {
      id: "open-workspace",
      type: "normal",
      label: "Open Workspace",
      enabled: true,
    },
    {
      id: "quick-open",
      type: "normal",
      label: "Quick Open",
      accelerator: quickAccel,
      enabled: true,
    },
    {
      id: "new-doc",
      type: "normal",
      label: "New Doc",
      enabled: true,
    },
    { id: "sep-sync", type: "separator" },
  );

  for (const folder of state.folders) {
    if (!SAFE_FOLDER_ID_RE.test(folder.folderId)) {
      throw new Error(`Invalid tray folderId: ${folder.folderId}`);
    }
    items.push({
      id: `folder:${folder.folderId}`,
      type: "normal",
      label: folder.displayName.slice(0, 128),
      sublabel: `${folder.fileCount} files`,
      enabled: true,
    });
  }

  items.push(
    {
      id: "toggle-pause",
      type: "normal",
      label: state.paused ? "Resume sync" : "Pause sync",
      enabled: true,
    },
    { id: "sep-footer", type: "separator" },
    {
      id: "settings",
      type: "normal",
      label: "Settings...",
      enabled: true,
    },
    {
      id: "quit",
      type: "normal",
      label: "Quit Open Artifacts",
      accelerator: quitAccel,
      enabled: true,
    },
  );

  return items;
}
