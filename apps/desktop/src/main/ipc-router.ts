import type { ConnectorAction } from "@oa/desktop-core";
import {
  type ConnectorDocsId,
  type ConnectorId,
  DESKTOP_IPC_CHANNELS,
  type DesktopAuthIssue,
  type DesktopAuthStatus,
  type DesktopIpcChannel,
  type DesktopLoadError,
  type DesktopSettingsSection,
  DuplicateInstanceOriginError,
  InstanceNotFoundError,
  IpcValidationError,
  type MemoryScanDays,
  type MemoryScanHarnessId,
  OAuthOriginMismatchError,
  PendingChangesError,
  type QuickCapturePayload,
  validateIpcRequest,
  type WorkspaceAction,
} from "@oa/desktop-core";
import type { QuitDecisionAction } from "../preload/chrome-bridge.ts";
import { SignInError } from "../sign-in.ts";

export interface IpcSenderFrameLike {
  readonly url: string;
  readonly isMainFrame?: boolean;
  readonly parent?: unknown;
}

export interface IpcInvokeEvent {
  readonly sender?: unknown;
  readonly senderFrame: IpcSenderFrameLike | null | undefined;
}

export interface IpcMainAdapter {
  handle(
    channel: string,
    listener: (event: IpcInvokeEvent, payload: unknown) => Promise<unknown>,
  ): void;
}

export interface OpenDialogAdapter {
  showOpenDialog(opts: {
    properties: readonly string[];
    title?: string;
  }): Promise<{ canceled: boolean; filePaths: readonly string[] }>;
}

export interface SafeStorageAdapter {
  isEncryptionAvailable(): boolean | Promise<boolean>;
  encryptString(plainText: string): Buffer | Promise<Buffer>;
  decryptString(encrypted: Buffer): string | Promise<string>;
}

export interface EncryptedTokenStore {
  get(key: string): Buffer | null;
  set(key: string, value: Buffer): void;
  delete(key: string): void;
}

export type SettingsAction =
  | "read"
  | "login"
  | "logs"
  | "diagnostics"
  | "install"
  | "restart"
  | "recheck"
  | "tray"
  | "profile"
  | "members"
  | "desktop"
  | "dismiss"
  | "return"
  | "theme-system"
  | "theme-light"
  | "theme-dark";
export interface DesktopIpcHandlers {
  readonly tabs: {
    list(): unknown;
    open(url: string): unknown;
    close(tabId: string): unknown;
    navigateHistory(direction: "back" | "forward"): boolean;
    activate(tabId: string): unknown;
    openExternally(tabId: string): boolean;
    retry(tabId: string): Promise<boolean>;
  };
  readonly auth: {
    startSignIn(instanceOrigin: string): Promise<unknown>;
    reopenSignIn?(): Promise<{ ok: boolean }> | { ok: boolean };
    cancelSignIn?(): Promise<void> | void;
    retry(): Promise<boolean>;
    getLoadError?(): DesktopLoadError | undefined;
    getIssue?(): DesktopAuthIssue | undefined;
    isSignedIn(): Promise<boolean> | boolean;
    getInstanceOrigin(): string | null;
    getSavedInstanceOrigin?(): string | null;
    getSignupOrigin?(): string | undefined;
    getHostedBaseDomain?(): string | undefined;
    onSignOut?(): Promise<void> | void;
  };
  readonly connectors: {
    detect(refresh?: boolean): Promise<unknown>;
    copy?(connectorId?: ConnectorId): void;
    download?(connectorId: ConnectorId): unknown;
    disconnect?(connectorId: ConnectorId): Promise<unknown>;
    recover?(id: ConnectorId, action: ConnectorAction): Promise<unknown>;
    connect(connectorId: ConnectorId): Promise<unknown>;
    updateAll(): Promise<unknown>;
    openDocs(connectorId: ConnectorDocsId): Promise<unknown> | unknown;
    restartApp(connectorId: ConnectorId): Promise<unknown>;
  };
  readonly folders: {
    addPickedFolder(pickedPath: string): Promise<unknown>;
    list(): unknown;
    remove(folderId: string): unknown;
    reveal(folderId: string): Promise<unknown> | unknown;
    pause(folderId: string): Promise<unknown> | unknown;
    resume(folderId: string): Promise<unknown> | unknown;
    thumbnail?(folderId: string, artifactId: string): Promise<string | null>;
    newDoc(folderId: string): Promise<unknown>;
    locate(folderId: string): Promise<unknown>;
    retry(folderId: string): Promise<unknown> | unknown;
  };
  readonly app: {
    workspace?(request: WorkspaceAction): Promise<unknown>;
    drop?(paths: string[]): Promise<unknown>;
    cachedDocs?(): unknown;
    readCachedDoc?(artifactId: string): unknown;
    status(): unknown;
    settings?(
      action: SettingsAction,
      section?: DesktopSettingsSection,
    ): Promise<unknown>;
    quit(): Promise<unknown>;
    checkUpdates(): Promise<unknown>;
    restartToUpdate(): Promise<unknown>;
    submitQuitDecision(
      decision: QuitDecisionAction,
    ): Promise<unknown> | unknown;
    setViewVisible(
      visible: boolean,
      tabBackdrop?: boolean,
    ): Promise<unknown> | unknown;
  };
  readonly window: {
    minimize(): unknown;
    maximize(): unknown;
    close(): unknown;
  };
  readonly capture?: {
    openQuickCapture(): Promise<unknown> | unknown;
    listFolders?(): Promise<unknown>;
    quickSave(payload: QuickCapturePayload): Promise<unknown>;
  };
  readonly instances?: {
    list(): Promise<unknown> | unknown;
    add(input: {
      origin: string;
      label?: string;
      setActive?: boolean;
    }): Promise<unknown> | unknown;
    switch(instanceId: string): Promise<unknown> | unknown;
    openWindow(instanceId: string): Promise<unknown> | unknown;
    signOut(instanceId: string): Promise<unknown> | unknown;
    remove(instanceId: string): Promise<unknown> | unknown;
    getConnectorGrants(
      connectorId: ConnectorDocsId,
    ): Promise<unknown> | unknown;
    setConnectorGrants(
      connectorId: ConnectorDocsId,
      instanceIds: string[],
    ): Promise<unknown> | unknown;
    listFolders(instanceId: string): Promise<unknown> | unknown;
    addPickedFolder(
      instanceId: string,
      pickedPath: string,
    ): Promise<unknown> | unknown;
    removeFolder(
      instanceId: string,
      folderId: string,
    ): Promise<unknown> | unknown;
    pauseFolder(
      instanceId: string,
      folderId: string,
    ): Promise<unknown> | unknown;
    resumeFolder(
      instanceId: string,
      folderId: string,
    ): Promise<unknown> | unknown;
    retryFolder(
      instanceId: string,
      folderId: string,
    ): Promise<unknown> | unknown;
  };
  readonly memoryScan?: {
    detect(sinceDays?: MemoryScanDays): Promise<unknown> | unknown;
    run(input: {
      harnesses: readonly MemoryScanHarnessId[];
      sinceDays: MemoryScanDays;
      transcriptsOnly: boolean;
    }): Promise<unknown> | unknown;
    cancel(): Promise<unknown> | unknown;
    submit(input: {
      scanId: string;
      keptSignalIndices: readonly number[];
      receiptId?: string;
    }): Promise<unknown> | unknown;
    checkReceipt(receiptId: string): Promise<unknown> | unknown;
    getPendingReceipt(): Promise<unknown> | unknown;
    clearPendingReceipt(): Promise<unknown> | unknown;
  };
}

export interface RegisterDesktopIpcOptions extends DesktopIpcHandlers {
  ipcMain: IpcMainAdapter;
  expectedSender?: unknown;
  allowedInstanceOrigins: readonly string[] | (() => readonly string[]);
  allowDevHttp?: boolean;
  dialog: OpenDialogAdapter;
  tokenStore: EncryptedTokenStore;
  tokenKey?: string;
}

const DEFAULT_TOKEN_KEY = "session_token";

function instanceErrorResult(error: unknown): unknown {
  if (error instanceof PendingChangesError) {
    return {
      ok: false,
      code: error.code,
      instanceId: error.instanceId,
      origin: error.origin,
      pendingCount: error.pendingCount,
      action: error.action,
      error: error.message,
    };
  }
  if (error instanceof DuplicateInstanceOriginError) {
    return {
      ok: false,
      code: error.code,
      origin: error.origin,
      existingInstanceId: error.existingInstanceId,
      error: error.message,
    };
  }
  if (error instanceof InstanceNotFoundError) {
    return {
      ok: false,
      code: error.code,
      instanceId: error.instanceId,
      error: error.message,
    };
  }
  if (error instanceof OAuthOriginMismatchError) {
    return {
      ok: false,
      code: error.code,
      expectedOrigin: error.expectedOrigin,
      actualOrigin: error.actualOrigin,
      error: error.message,
    };
  }
  throw error;
}

/**
 * Registers every channel in `DESKTOP_IPC_CHANNELS` on Electron's `ipcMain`, enforcing
 * pinned `app://desktop` main-frame sender verification and strict Zod payload validation
 * before dispatching. Only the isolated preload's trusted drop listener submits paths.
 * Never return decrypted tokens over IPC.
 */
export function registerDesktopIpc(opts: RegisterDesktopIpcOptions): void {
  const tokenKey = opts.tokenKey ?? DEFAULT_TOKEN_KEY;

  const dispatch = async (
    channel: DesktopIpcChannel,
    validated: unknown,
  ): Promise<unknown> => {
    switch (channel) {
      case "tabs:go-back":
        return opts.tabs.navigateHistory("back");
      case "tabs:go-forward":
        return opts.tabs.navigateHistory("forward");
      case "tabs:list":
        return opts.tabs.list();
      case "tabs:open":
        return opts.tabs.open((validated as { url: string }).url);
      case "tabs:close":
        return opts.tabs.close((validated as { tabId: string }).tabId);
      case "tabs:open-externally":
        return {
          ok: opts.tabs.openExternally((validated as { tabId: string }).tabId),
        };
      case "tabs:retry":
        return {
          ok: await opts.tabs.retry((validated as { tabId: string }).tabId),
        };
      case "auth:retry": {
        const ok = await opts.auth.retry();
        return !ok && opts.auth.getIssue?.() === "keychain_unavailable"
          ? { ok, needsRelaunch: true }
          : { ok };
      }
      case "tabs:activate":
        return opts.tabs.activate((validated as { tabId: string }).tabId);
      case "auth:start-sign-in":
        try {
          return await opts.auth.startSignIn(
            (validated as { instanceOrigin: string }).instanceOrigin,
          );
        } catch (error) {
          if (error instanceof SignInError)
            return {
              ok: false,
              reason: error.reason,
              ...(error.instanceOrigin
                ? { instanceOrigin: error.instanceOrigin }
                : {}),
            };
          throw error;
        }
      case "auth:reopen-browser":
        return (await opts.auth.reopenSignIn?.()) ?? { ok: false };
      case "auth:cancel-sign-in":
        await opts.auth.cancelSignIn?.();
        return { ok: true };
      case "auth:sign-out":
        // Let the host capture the encrypted session before deleting it.
        {
          const cleanup = opts.auth.onSignOut?.();
          opts.tokenStore.delete(tokenKey);
          await cleanup;
        }
        return { ok: true };
      case "auth:status": {
        const signedIn = await opts.auth.isSignedIn();
        const issue = opts.auth.getIssue?.();
        const signupOrigin = opts.auth.getSignupOrigin?.();
        const hostedBaseDomain = opts.auth.getHostedBaseDomain?.();
        return {
          signedIn: signedIn && !issue,
          ...(issue ? { issue } : {}),
          ...(issue === "unreachable"
            ? { loadError: opts.auth.getLoadError?.() }
            : {}),
          ...(signupOrigin ? { signupOrigin } : {}),
          ...(hostedBaseDomain ? { hostedBaseDomain } : {}),
          instanceOrigin: signedIn
            ? opts.auth.getInstanceOrigin()
            : (opts.auth.getSavedInstanceOrigin?.() ?? null),
        } satisfies DesktopAuthStatus;
      }
      case "connectors:detect":
        return opts.connectors.detect(
          (validated as { refresh?: boolean }).refresh,
        );
      case "connectors:copy":
        if (!opts.connectors.copy) throw new Error("Copy unavailable");
        return opts.connectors.copy(
          (validated as { connectorId?: ConnectorId }).connectorId,
        );
      case "connectors:download":
        return opts.connectors.download?.(
          (validated as { connectorId: ConnectorId }).connectorId,
        );
      case "connectors:disconnect":
        if (!opts.connectors.disconnect)
          throw new Error("Disconnect unavailable");
        return opts.connectors.disconnect(
          (validated as { connectorId: ConnectorId }).connectorId,
        );
      case "connectors:recover": {
        const { connectorId, action } = validated as {
          connectorId: ConnectorId;
          action: ConnectorAction;
        };
        return opts.connectors.recover?.(connectorId, action);
      }
      case "connectors:connect":
        return opts.connectors.connect(
          (validated as { connectorId: ConnectorId }).connectorId,
        );
      case "connectors:restart-app":
        return opts.connectors.restartApp(
          (validated as { connectorId: ConnectorId }).connectorId,
        );
      case "connectors:update-all":
        return opts.connectors.updateAll();
      case "connectors:open-docs":
        return opts.connectors.openDocs(
          (validated as { connectorId: ConnectorDocsId }).connectorId,
        );
      case "folders:pick-and-add": {
        const picked = await opts.dialog.showOpenDialog({
          title: "Choose a folder to sync with Open Artifacts",
          properties: ["openDirectory", "createDirectory"],
        });
        if (picked.canceled || picked.filePaths.length === 0) {
          return { canceled: true };
        }
        const result = await opts.folders.addPickedFolder(
          picked.filePaths[0] as string,
        );
        if (
          result &&
          typeof result === "object" &&
          (result as Record<string, unknown>).duplicate === true
        ) {
          return {
            canceled: false,
            ...(result as Record<string, unknown>),
          };
        }
        return { canceled: false, folder: result };
      }
      case "folders:list":
        return opts.folders.list();
      case "folders:remove":
        return opts.folders.remove(
          (validated as { folderId: string }).folderId,
        );
      case "folders:reveal":
        return opts.folders.reveal(
          (validated as { folderId: string }).folderId,
        );
      case "folders:pause":
        return opts.folders.pause((validated as { folderId: string }).folderId);
      case "folders:resume":
        return opts.folders.resume(
          (validated as { folderId: string }).folderId,
        );
      case "folders:thumbnail": {
        const { folderId, artifactId } = validated as {
          folderId: string;
          artifactId: string;
        };
        return opts.folders.thumbnail?.(folderId, artifactId) ?? null;
      }
      case "folders:newDoc":
        return opts.folders.newDoc(
          (validated as { folderId: string }).folderId,
        );
      case "folders:locate":
        return opts.folders.locate(
          (validated as { folderId: string }).folderId,
        );
      case "folders:retry":
        return opts.folders.retry((validated as { folderId: string }).folderId);
      case "app:quit":
        return opts.app.quit();
      case "app:cached-docs":
        return opts.app.cachedDocs?.() ?? [];
      case "app:read-cached-doc":
        return (
          opts.app.readCachedDoc?.(
            (validated as { artifactId: string }).artifactId,
          ) ?? null
        );
      case "app:workspace-action":
        return opts.app.workspace?.(validated as WorkspaceAction);
      case "app:drop":
        return opts.app.drop?.((validated as { paths: string[] }).paths);
      case "app:settings": {
        if (!opts.app.settings) throw new Error("Settings unavailable");
        const { action, section } = validated as {
          action: SettingsAction;
          section?: DesktopSettingsSection;
        };
        return opts.app.settings(action, section);
      }
      case "app:status":
        return opts.app.status();
      case "app:check-updates":
        return opts.app.checkUpdates();
      case "app:restart-to-update":
        return opts.app.restartToUpdate();
      case "app:quit-decision":
        return opts.app.submitQuitDecision(
          (validated as { decision: QuitDecisionAction }).decision,
        );
      case "app:set-view-visible":
        return opts.app.setViewVisible(
          (validated as { visible: boolean }).visible,
          (validated as { tabBackdrop?: boolean }).tabBackdrop,
        );
      case "capture:open-quick-capture":
        if (!opts.capture) throw new Error("Quick Capture unavailable");
        return opts.capture.openQuickCapture();
      case "capture:list-folders":
        if (!opts.capture?.listFolders) return [];
        return opts.capture.listFolders();
      case "capture:quick-save":
        if (!opts.capture) throw new Error("Quick Capture unavailable");
        return opts.capture.quickSave(validated as QuickCapturePayload);
      case "instances:list":
        if (!opts.instances) throw new Error("Multi-instance unavailable");
        return opts.instances.list();
      case "instances:add":
        if (!opts.instances) throw new Error("Multi-instance unavailable");
        try {
          return await opts.instances.add(
            validated as {
              origin: string;
              label?: string;
              setActive?: boolean;
            },
          );
        } catch (error) {
          return instanceErrorResult(error);
        }
      case "instances:switch":
        if (!opts.instances) throw new Error("Multi-instance unavailable");
        try {
          return await opts.instances.switch(
            (validated as { instanceId: string }).instanceId,
          );
        } catch (error) {
          return instanceErrorResult(error);
        }
      case "instances:open-window":
        if (!opts.instances) throw new Error("Multi-instance unavailable");
        try {
          return await opts.instances.openWindow(
            (validated as { instanceId: string }).instanceId,
          );
        } catch (error) {
          return instanceErrorResult(error);
        }
      case "instances:sign-out":
        if (!opts.instances) throw new Error("Multi-instance unavailable");
        try {
          return await opts.instances.signOut(
            (validated as { instanceId: string }).instanceId,
          );
        } catch (error) {
          return instanceErrorResult(error);
        }
      case "instances:remove":
        if (!opts.instances) throw new Error("Multi-instance unavailable");
        try {
          return await opts.instances.remove(
            (validated as { instanceId: string }).instanceId,
          );
        } catch (error) {
          return instanceErrorResult(error);
        }
      case "instances:get-connector-grants":
        if (!opts.instances) throw new Error("Multi-instance unavailable");
        return opts.instances.getConnectorGrants(
          (validated as { connectorId: ConnectorDocsId }).connectorId,
        );
      case "instances:set-connector-grants":
        if (!opts.instances) throw new Error("Multi-instance unavailable");
        try {
          const { connectorId, instanceIds } = validated as {
            connectorId: ConnectorDocsId;
            instanceIds: string[];
          };
          return await opts.instances.setConnectorGrants(
            connectorId,
            instanceIds,
          );
        } catch (error) {
          return instanceErrorResult(error);
        }
      case "instances:list-folders":
        if (!opts.instances) throw new Error("Multi-instance unavailable");
        try {
          return await opts.instances.listFolders(
            (validated as { instanceId: string }).instanceId,
          );
        } catch (error) {
          return instanceErrorResult(error);
        }
      case "instances:pick-and-add-folder": {
        if (!opts.instances) throw new Error("Multi-instance unavailable");
        const { instanceId } = validated as { instanceId: string };
        const picked = await opts.dialog.showOpenDialog({
          title: "Choose a folder to sync with Open Artifacts",
          properties: ["openDirectory", "createDirectory"],
        });
        if (picked.canceled || picked.filePaths.length === 0) {
          return { canceled: true };
        }
        try {
          const result = await opts.instances.addPickedFolder(
            instanceId,
            picked.filePaths[0] as string,
          );
          return { canceled: false, ...(result as Record<string, unknown>) };
        } catch (error) {
          return instanceErrorResult(error);
        }
      }
      case "instances:remove-folder": {
        if (!opts.instances) throw new Error("Multi-instance unavailable");
        const { instanceId, folderId } = validated as {
          instanceId: string;
          folderId: string;
        };
        try {
          return await opts.instances.removeFolder(instanceId, folderId);
        } catch (error) {
          return instanceErrorResult(error);
        }
      }
      case "instances:pause-folder": {
        if (!opts.instances) throw new Error("Multi-instance unavailable");
        const { instanceId, folderId } = validated as {
          instanceId: string;
          folderId: string;
        };
        try {
          return await opts.instances.pauseFolder(instanceId, folderId);
        } catch (error) {
          return instanceErrorResult(error);
        }
      }
      case "instances:resume-folder": {
        if (!opts.instances) throw new Error("Multi-instance unavailable");
        const { instanceId, folderId } = validated as {
          instanceId: string;
          folderId: string;
        };
        try {
          return await opts.instances.resumeFolder(instanceId, folderId);
        } catch (error) {
          return instanceErrorResult(error);
        }
      }
      case "instances:retry-folder": {
        if (!opts.instances) throw new Error("Multi-instance unavailable");
        const { instanceId, folderId } = validated as {
          instanceId: string;
          folderId: string;
        };
        try {
          return await opts.instances.retryFolder(instanceId, folderId);
        } catch (error) {
          return instanceErrorResult(error);
        }
      }
      case "memory-scan:detect":
        if (!opts.memoryScan) {
          return {
            ok: false,
            code: "disabled",
            error: "Memory import is disabled for this workspace.",
          };
        }
        return opts.memoryScan.detect(
          (validated as { sinceDays?: MemoryScanDays }).sinceDays,
        );
      case "memory-scan:run":
        if (!opts.memoryScan) {
          return {
            ok: false,
            code: "disabled",
            error: "Memory import is disabled for this workspace.",
          };
        }
        return opts.memoryScan.run(
          validated as {
            harnesses: MemoryScanHarnessId[];
            sinceDays: MemoryScanDays;
            transcriptsOnly: boolean;
          },
        );
      case "memory-scan:cancel":
        if (!opts.memoryScan) return { ok: true };
        return opts.memoryScan.cancel();
      case "memory-scan:submit":
        if (!opts.memoryScan) {
          return {
            ok: false,
            code: "disabled",
            error: "Memory import is disabled for this workspace.",
          };
        }
        return opts.memoryScan.submit(
          validated as {
            scanId: string;
            keptSignalIndices: number[];
            receiptId?: string;
            wizardBackgroundImport?: boolean;
          },
        );
      case "memory-scan:check-receipt":
        if (!opts.memoryScan) {
          return {
            ok: false,
            code: "disabled",
            error: "Memory import is disabled for this workspace.",
          };
        }
        return opts.memoryScan.checkReceipt(
          (validated as { receiptId: string }).receiptId,
        );
      case "memory-scan:get-receipt":
        if (!opts.memoryScan) return null;
        return opts.memoryScan.getPendingReceipt();
      case "memory-scan:clear-receipt":
        if (!opts.memoryScan) return { ok: true };
        return opts.memoryScan.clearPendingReceipt();
      case "window:minimize":
        return opts.window.minimize();
      case "window:maximize":
        return opts.window.maximize();
      case "window:close":
        return opts.window.close();
      default: {
        const _exhaustive: never = channel;
        throw new IpcValidationError(
          String(_exhaustive),
          `Unimplemented IPC channel: ${String(_exhaustive)}`,
        );
      }
    }
  };

  for (const channel of DESKTOP_IPC_CHANNELS) {
    opts.ipcMain.handle(channel, async (event, payload) => {
      if (
        opts.expectedSender !== undefined &&
        event?.sender !== opts.expectedSender
      ) {
        throw new IpcValidationError(
          channel,
          "IPC sender does not match privileged chrome webContents",
        );
      }
      if (!event?.senderFrame) {
        throw new IpcValidationError(channel, "Missing IPC senderFrame");
      }
      const frame = event.senderFrame;
      const senderMainFrame =
        event.sender &&
        typeof event.sender === "object" &&
        "mainFrame" in event.sender
          ? (event.sender as { mainFrame?: unknown }).mainFrame
          : undefined;
      const isMainFrame =
        typeof frame.isMainFrame === "boolean"
          ? frame.isMainFrame
          : senderMainFrame !== undefined
            ? frame === senderMainFrame && frame.parent === null
            : "parent" in frame
              ? frame.parent === null
              : false;
      const allowedOrigins =
        typeof opts.allowedInstanceOrigins === "function"
          ? opts.allowedInstanceOrigins()
          : opts.allowedInstanceOrigins;
      const validated = validateIpcRequest(channel, payload, {
        sender: {
          url: frame.url,
          isMainFrame,
        },
        allowedInstanceOrigins: allowedOrigins,
        allowDevHttp: opts.allowDevHttp,
      });
      return dispatch(channel, validated);
    });
  }
}
