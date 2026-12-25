import { formatQuickCaptureAccelerator } from "@oa/desktop-core";

export type TraySyncStatus =
  | "synced"
  | "syncing"
  | "paused"
  | "offline"
  | "error";

export interface TrayFolderEntry {
  readonly folderId: string;
  readonly displayName: string;
  readonly status?: TraySyncStatus;
  readonly fileCount: number;
  readonly paused: boolean;
}

export interface TrayInstanceStatus {
  readonly instanceId: string;
  readonly origin: string;
  readonly host: string;
  readonly label: string;
  readonly connectionStatus: "connected" | "paused" | "needs_signin";
  readonly helperStatus:
    | "connected"
    | "starting"
    | "paused"
    | "offline"
    | "error";
  readonly folderCount: number;
  readonly syncedFolderCount: number;
  readonly pausedFolderCount: number;
  readonly pendingChangesCount: number;
  readonly isActive: boolean;
}

export interface TrayMenuState {
  readonly signedIn?: boolean;
  readonly localSyncEnabled?: boolean;
  readonly decisions?: readonly {
    id: string;
    title: string;
    question: string;
  }[];
  readonly platform: NodeJS.Platform;
  readonly syncStatus: TraySyncStatus;
  readonly pendingDecisions: number;
  readonly paused: boolean;
  readonly folders: readonly TrayFolderEntry[];
  /** Optional per-host helper and folder status entries for multi-instance mode (#4283). */
  readonly instances?: readonly TrayInstanceStatus[];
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
  const quickCaptureAccel = formatQuickCaptureAccelerator(state.platform);
  const quitAccel = isMac ? "Cmd+Q" : "Alt+F4";
  const statusLabel =
    state.syncStatus === "synced"
      ? state.localSyncEnabled === false
        ? "Connected"
        : "Synced"
      : state.syncStatus === "syncing"
        ? "Syncing..."
        : state.syncStatus === "paused"
          ? "Paused"
          : state.syncStatus === "error"
            ? "Error"
            : "Offline";

  const items: TrayMenuItem[] = [
    {
      id: "status-header",
      type: "normal",
      label: `Open Artifacts · ${state.signedIn === false ? "Signed out" : statusLabel}`,
      enabled: false,
    },
  ];

  if (state.pendingDecisions > 0) {
    const noun = state.pendingDecisions === 1 ? "item needs" : "items need";
    items.push({
      id: "needs-decision",
      type: "normal",
      label: `${state.pendingDecisions} ${noun} your answer`,
      enabled: true,
    });
  }

  items.push(
    { id: "sep-main", type: "separator" },
    {
      id: "open-workspace",
      type: "normal",
      label: state.signedIn === false ? "Sign in" : "Open Workspace",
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
      id: "quick-capture",
      type: "normal",
      label: "Quick Capture",
      accelerator: quickCaptureAccel,
      enabled: true,
    },
    {
      id: "new-doc",
      type: "normal",
      label: "New Doc",
      enabled: true,
    },
    { id: "agents", type: "normal", label: "Agents", enabled: true },
  );

  const hasInstances = Boolean(state.instances && state.instances.length > 0);
  if (hasInstances && state.instances) {
    items.push({ id: "sep-instances", type: "separator" });
    for (const inst of state.instances) {
      if (!SAFE_FOLDER_ID_RE.test(inst.instanceId)) {
        throw new Error(`Invalid tray instanceId: ${inst.instanceId}`);
      }
      const syncSummary =
        inst.connectionStatus !== "connected"
          ? "Sync paused"
          : `${inst.folderCount} ${inst.folderCount === 1 ? "synced folder" : "synced folders"}`;
      const helperSummary =
        inst.helperStatus === "connected"
          ? "Helper connected"
          : inst.helperStatus === "starting"
            ? "Helper starting"
            : inst.helperStatus === "paused"
              ? "Helper paused"
              : inst.helperStatus === "error"
                ? "Helper error"
                : "Helper offline";
      items.push({
        id: `instance:${inst.instanceId}`,
        type: "normal",
        label: inst.host.slice(0, 128),
        sublabel: `${helperSummary} · ${syncSummary}`,
        enabled: true,
      });
    }
    if (state.localSyncEnabled !== false && state.folders.length > 0) {
      items.push({ id: "sep-sync", type: "separator" });
    }
  } else {
    items.push({ id: "sep-sync", type: "separator" });
  }

  for (const folder of state.localSyncEnabled === false ? [] : state.folders) {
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

  if (state.signedIn === false)
    return items.filter((item) =>
      ["status-header", "open-workspace", "quit"].includes(item.id),
    );
  if (state.localSyncEnabled === false || !state.folders.length)
    return items.filter(
      (item) => item.id !== "toggle-pause" && item.id !== "sep-sync",
    );
  return items;
}
