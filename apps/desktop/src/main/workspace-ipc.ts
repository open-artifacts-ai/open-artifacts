import type {
  DesktopSettingsSection,
  DesktopSidebarState,
} from "@oa/desktop-core";
import type { FolderSyncSnapshot } from "@oa/local-sync";
import { z } from "zod";
import type {
  IpcInvokeEvent,
  IpcMainAdapter,
  OpenDialogAdapter,
} from "./ipc-router.ts";

export interface WorkspaceContents {
  readonly mainFrame: {
    url: string;
    origin: string;
    send(channel: string): void;
  };
  isDestroyed(): boolean;
}

export function isWorkspaceDocument(
  contents: WorkspaceContents,
  origin: string | null,
) {
  if (!origin || contents.isDestroyed()) return false;
  const frame = contents.mainFrame;
  const url = URL.parse(frame.url);
  return (
    frame.origin === origin &&
    url?.origin === origin &&
    (url.protocol === "https:" || url.protocol === "http:") &&
    !url.username &&
    !url.password
  );
}

type WorkspaceFolder = DesktopSidebarState["folders"][number];

const explanations = {
  synced: "Changes sync automatically.",
  paused: "Resume sync to upload edits.",
  error: "Check the folder in Desktop to resolve the sync error.",
  offline: "Sync will retry when the workspace is reachable.",
};

// Project explicitly. Chrome summaries contain absolute paths, and sync
// snapshots include filenames, skipped files and filesystem errors.
export function workspaceFolder(
  { id, name, status, syncedCount }: WorkspaceFolder,
  snapshot?: FolderSyncSnapshot,
): WorkspaceFolder {
  const folder: WorkspaceFolder = {
    id,
    name,
    syncedCount,
    status:
      status === "error" &&
      snapshot?.folderId === id &&
      snapshot.status === "offline"
        ? "offline"
        : status,
  };
  if (
    snapshot?.folderId === id &&
    snapshot.status === folder.status &&
    snapshot.status !== "syncing" &&
    snapshot.prompt?.kind !== "attach"
  ) {
    const ids = snapshot.syncedArtifactIds?.filter((id) =>
      /^[A-Za-z0-9_-]{1,64}$/.test(id),
    );
    if (ids?.length) {
      folder.syncedArtifactIds = ids;
      folder.syncExplanation =
        snapshot.prompt?.kind === "confirm-delete"
          ? "Review pending deletions in Desktop."
          : explanations[snapshot.status];
    }
  }
  return folder;
}

const request = z.discriminatedUnion("action", [
  z.strictObject({
    action: z.literal("history"),
    direction: z.enum(["back", "forward"]),
    source: z.enum(["wheel", "key", "iframe-wheel", "iframe-key"]).optional(),
  }),
  z.strictObject({ action: z.literal("authorize") }),
  z.strictObject({ action: z.literal("state") }),
  z.strictObject({ action: z.literal("notification-status") }),
  z.strictObject({ action: z.literal("notification-test") }),
  z.strictObject({ action: z.literal("agents") }),
  z.strictObject({ action: z.literal("onboarding-connect") }),
  z.strictObject({
    action: z.literal("settings"),
    section: z
      .enum(["apps", "folders", "workspaces", "app-updates"])
      .optional(),
  }),
  z.strictObject({
    action: z.literal("settings-slot"),
    rect: z
      .strictObject({
        x: z.int().min(0).max(32768),
        y: z.int().min(0).max(32768),
        width: z.int().min(0).max(32768),
        height: z.int().min(0).max(32768),
      })
      .nullable(),
  }),
  z.strictObject({
    action: z.literal("folders"),
    folderId: z.string().min(1).max(64).optional(),
  }),
  z.strictObject({ action: z.literal("pick") }),
  z.strictObject({
    action: z.literal("theme"),
    preference: z.enum(["system", "light", "dark"]),
  }),
  z.strictObject({
    action: z.literal("presenter"),
    url: z.string().url().max(4096),
  }),
  z.strictObject({
    action: z.literal("tab"),
    url: z.string().min(1).max(4096),
    title: z.string().trim().max(256).optional(),
  }),
]);

export function registerWorkspaceIpc(opts: {
  ipcMain: IpcMainAdapter;
  dialog: OpenDialogAdapter;
  settingsSlot?(
    sender: unknown,
    rect: import("@oa/desktop-core").SettingsSlot | null,
  ): void;
  openPresenter?(sender: unknown, url: string): Promise<void>;
  setTheme?(sender: unknown, preference: "system" | "light" | "dark"): void;
  navigateHistory?(
    sender: unknown,
    direction: "back" | "forward",
    source?: "wheel" | "key" | "iframe-wheel" | "iframe-key",
  ): void;
  notification?(sender: unknown, test: boolean): string;
  origin(): string | null;
  generation(): number;
  contents(): Iterable<WorkspaceContents>;
  state(): DesktopSidebarState;
  showPanel(
    screen: "connectors" | "folder" | "settings" | "onboarding",
    folderId?: string,
    section?: DesktopSettingsSection,
  ): void;
  addFolder(path: string): Promise<unknown>;
  openTab(url: string, title?: string): void;
}) {
  function authorize(event: IpcInvokeEvent) {
    const origin = opts.origin();
    const contents = Array.from(opts.contents()).find(
      (c) => c === event.sender,
    );
    if (
      !origin ||
      !contents ||
      !isWorkspaceDocument(contents, origin) ||
      event.senderFrame !== contents.mainFrame
    )
      throw new Error("Unauthorized workspace document");
    return origin;
  }

  let picking = false;
  const dispatch = async (event: IpcInvokeEvent, payload: unknown) => {
    const origin = authorize(event);
    const parsed = request.safeParse(payload);
    if (!parsed.success) throw new Error("Invalid workspace request");
    const data = parsed.data;
    switch (data.action) {
      case "notification-status":
      case "notification-test":
        return (
          opts.notification?.(
            event.sender,
            data.action === "notification-test",
          ) ?? "unavailable"
        );
      case "presenter":
        if (!opts.openPresenter) throw new Error("Presenter unavailable");
        return opts.openPresenter(event.sender, data.url);
      case "history":
        return opts.navigateHistory?.(
          event.sender,
          data.direction,
          data.source,
        );
      case "authorize":
        return origin;
      case "state":
        return opts.state();
      case "settings-slot":
        return opts.settingsSlot?.(event.sender, data.rect);
      case "theme":
        return opts.setTheme?.(event.sender, data.preference);
      case "settings":
        return opts.showPanel("settings", undefined, data.section);
      case "agents":
        return opts.showPanel("connectors");
      case "onboarding-connect":
        return opts.showPanel("onboarding");
      case "folders":
        if (
          data.folderId &&
          !opts.state().folders.some((f) => f.id === data.folderId)
        )
          throw new Error("Unknown folder");
        return opts.showPanel("folder", data.folderId);
      case "tab": {
        const url = URL.parse(data.url, origin);
        if (
          !url ||
          url.origin !== origin ||
          !/^https?:$/.test(url.protocol) ||
          url.username ||
          url.password
        )
          throw new Error("Invalid workspace URL");
        return opts.openTab(url.href, data.title || undefined);
      }
      case "pick": {
        if (picking) return;
        picking = true;
        const generation = opts.generation();
        const frame = event.senderFrame;
        try {
          const picked = await opts.dialog.showOpenDialog({
            title: "Choose a folder to sync with Open Artifacts",
            properties: ["openDirectory", "createDirectory"],
          });
          if (picked.canceled || !picked.filePaths[0]) return;
          if (
            generation !== opts.generation() ||
            origin !== authorize(event) ||
            frame !== event.senderFrame
          )
            throw new Error();
          await opts.addFolder(picked.filePaths[0]);
        } catch {
          // Neither the picker result nor a filesystem error may cross the bridge.
          throw new Error("Unable to add folder");
        } finally {
          picking = false;
        }
      }
    }
  };
  opts.ipcMain.handle("workspace:request", dispatch);
  return dispatch;
}
