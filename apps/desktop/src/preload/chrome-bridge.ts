import type {
  ConnectorAction,
  ConnectorDocsId,
  ConnectorId,
  DesktopIpcChannel,
  DesktopSettingsSection,
  MemoryScanDays,
  MemoryScanHarnessId,
  QuickCapturePayload,
  WorkspaceAction,
} from "@oa/desktop-core";

export type ChromeInvokeFn = (
  channel: DesktopIpcChannel,
  payload: Record<string, unknown>,
) => Promise<unknown>;

import type { SettingsAction } from "../main/ipc-router.ts";
export type ChromePushChannel = "app:quit-guard" | "app:state-changed";

export type ChromeSubscribeFn = (
  channel: ChromePushChannel,
  listener: (payload: unknown) => void,
) => () => void;

export interface ContextBridgeLike {
  exposeInMainWorld(apiKey: string, api: unknown): void;
}

export interface IpcRendererLike {
  invoke(channel: string, payload: unknown): Promise<unknown>;
  on?(
    channel: string,
    listener: (event: unknown, payload: unknown) => void,
  ): void;
  removeListener?(
    channel: string,
    listener: (event: unknown, payload: unknown) => void,
  ): void;
}

export type QuitDecisionAction = "cancel" | "quit-anyway" | "wait-and-save";

export interface CachedDoc {
  artifactId: string;
  name: string;
  folder: string;
}
export interface ChromeDesktopApi {
  readonly tabs: {
    readonly list: () => Promise<unknown>;
    readonly open: (url: string) => Promise<unknown>;
    readonly close: (tabId: string) => Promise<unknown>;
    readonly openExternally?: (tabId: string) => Promise<unknown>;
    readonly retry?: (tabId: string) => Promise<unknown>;
    readonly goBack?: () => Promise<unknown>;
    readonly goForward?: () => Promise<unknown>;
    readonly activate: (tabId: string) => Promise<unknown>;
  };
  readonly auth: {
    readonly startSignIn: (instanceOrigin: string) => Promise<unknown>;
    readonly reopenBrowser?: () => Promise<unknown>;
    readonly retry?: () => Promise<unknown>;
    readonly cancelSignIn?: () => Promise<unknown>;
    readonly signOut: () => Promise<unknown>;
    readonly status: () => Promise<unknown>;
  };
  readonly connectors: {
    readonly detect: (refresh?: boolean) => Promise<unknown>;
    readonly copy?: (connectorId?: ConnectorId) => Promise<unknown>;
    readonly download?: (connectorId: ConnectorId) => Promise<unknown>;
    readonly disconnect?: (connectorId: ConnectorId) => Promise<unknown>;
    readonly recover?: (
      connectorId: ConnectorId,
      action: ConnectorAction,
    ) => Promise<unknown>;
    readonly connect: (connectorId: ConnectorId) => Promise<unknown>;
    readonly updateAll: () => Promise<unknown>;
    readonly openDocs?: (connectorId: ConnectorDocsId) => Promise<unknown>;
    readonly restartApp?: (connectorId: ConnectorId) => Promise<unknown>;
  };
  readonly folders: {
    readonly pickAndAdd: () => Promise<unknown>;
    readonly list: () => Promise<unknown>;
    readonly remove: (folderId: string) => Promise<unknown>;
    readonly reveal?: (folderId: string) => Promise<unknown>;
    readonly pause?: (folderId: string) => Promise<unknown>;
    readonly resume?: (folderId: string) => Promise<unknown>;
    readonly thumbnail?: (
      folderId: string,
      artifactId: string,
    ) => Promise<string | null>;
    readonly newDoc?: (folderId: string) => Promise<unknown>;
    readonly locate?: (folderId: string) => Promise<unknown>;
    readonly retry?: (folderId: string) => Promise<unknown>;
  };
  readonly app: {
    readonly workspace?: (request: WorkspaceAction) => Promise<unknown>;
    readonly cachedDocs?: () => Promise<CachedDoc[]>;
    readonly readCachedDoc?: (artifactId: string) => Promise<string | null>;
    readonly quit?: () => Promise<unknown>;
    readonly status: () => Promise<unknown>;
    readonly settings?: (
      action: SettingsAction,
      section?: DesktopSettingsSection,
    ) => Promise<unknown>;
    readonly checkUpdates: () => Promise<unknown>;
    readonly restartToUpdate: () => Promise<unknown>;
    readonly submitQuitDecision?: (
      decision: QuitDecisionAction,
    ) => Promise<unknown>;
    readonly setViewVisible?: (
      visible: boolean,
      tabBackdrop?: boolean,
    ) => Promise<unknown>;
  };
  readonly window?: {
    readonly minimize: () => Promise<unknown>;
    readonly maximize: () => Promise<unknown>;
    readonly close: () => Promise<unknown>;
  };
  readonly capture?: {
    readonly openQuickCapture: () => Promise<unknown>;
    readonly listFolders?: () => Promise<unknown>;
    readonly quickSave: (payload: QuickCapturePayload) => Promise<unknown>;
  };
  readonly instances?: {
    readonly list: () => Promise<unknown>;
    readonly add: (input: {
      origin: string;
      label?: string;
      setActive?: boolean;
    }) => Promise<unknown>;
    readonly switch: (instanceId: string) => Promise<unknown>;
    readonly openWindow: (instanceId: string) => Promise<unknown>;
    readonly signOut: (instanceId: string) => Promise<unknown>;
    readonly remove: (instanceId: string) => Promise<unknown>;
    readonly getConnectorGrants: (
      connectorId: ConnectorDocsId,
    ) => Promise<unknown>;
    readonly setConnectorGrants: (
      connectorId: ConnectorDocsId,
      instanceIds: readonly string[],
    ) => Promise<unknown>;
    readonly listFolders: (instanceId: string) => Promise<unknown>;
    readonly pickAndAddFolder: (instanceId: string) => Promise<unknown>;
    readonly removeFolder: (
      instanceId: string,
      folderId: string,
    ) => Promise<unknown>;
    readonly pauseFolder: (
      instanceId: string,
      folderId: string,
    ) => Promise<unknown>;
    readonly resumeFolder: (
      instanceId: string,
      folderId: string,
    ) => Promise<unknown>;
    readonly retryFolder: (
      instanceId: string,
      folderId: string,
    ) => Promise<unknown>;
  };
  readonly memoryScan?: {
    readonly detect: (sinceDays?: MemoryScanDays) => Promise<unknown>;
    readonly run: (input: {
      harnesses: readonly MemoryScanHarnessId[];
      sinceDays: MemoryScanDays;
      transcriptsOnly: boolean;
    }) => Promise<unknown>;
    readonly cancel: () => Promise<unknown>;
    readonly submit: (input: {
      scanId: string;
      keptSignalIndices: readonly number[];
      receiptId?: string;
      wizardBackgroundImport?: boolean;
    }) => Promise<unknown>;
    readonly checkReceipt: (receiptId: string) => Promise<unknown>;
    readonly getReceipt: () => Promise<unknown>;
    readonly clearReceipt: () => Promise<unknown>;
  };
  readonly events?: {
    readonly onQuitGuard: (listener: (payload: unknown) => void) => () => void;
    readonly onStateChanged: (
      listener: (payload: unknown) => void,
    ) => () => void;
  };
}

const MAX_URL_LEN = 4096;
const MAX_ORIGIN_LEN = 2048;
const MAX_ID_LEN = 64;

function clampString(value: unknown, maxLen: number): string {
  return String(value).slice(0, maxLen);
}

const NOOP_SUBSCRIBE: ChromeSubscribeFn = () => () => {};

/**
 * Builds the strictly frozen, verb-only `window.oaDesktop` API exposed to the signed
 * `app://desktop` chrome renderer. Strips any unexpected caller arguments, clamps string
 * lengths at the bridge boundary, strips Electron event objects on push subscriptions,
 * and never exposes raw `ipcRenderer` or arbitrary invoke.
 */
export function createChromeBridge(
  invoke: ChromeInvokeFn,
  subscribe: ChromeSubscribeFn = NOOP_SUBSCRIBE,
): Required<ChromeDesktopApi> & {
  readonly tabs: Required<ChromeDesktopApi["tabs"]>;
  readonly auth: Required<ChromeDesktopApi["auth"]>;
  readonly connectors: Required<ChromeDesktopApi["connectors"]>;
  readonly folders: Required<ChromeDesktopApi["folders"]>;
  readonly app: Required<ChromeDesktopApi["app"]>;
} {
  return Object.freeze({
    tabs: Object.freeze({
      goBack: () => invoke("tabs:go-back", {}),
      goForward: () => invoke("tabs:go-forward", {}),
      list: () => invoke("tabs:list", {}),
      open: (url: string) =>
        invoke("tabs:open", { url: clampString(url, MAX_URL_LEN) }),
      close: (tabId: string) =>
        invoke("tabs:close", { tabId: clampString(tabId, MAX_ID_LEN) }),
      openExternally: (tabId: string) =>
        invoke("tabs:open-externally", {
          tabId: clampString(tabId, MAX_ID_LEN),
        }),
      retry: (tabId: string) =>
        invoke("tabs:retry", { tabId: clampString(tabId, MAX_ID_LEN) }),
      activate: (tabId: string) =>
        invoke("tabs:activate", { tabId: clampString(tabId, MAX_ID_LEN) }),
    }),
    auth: Object.freeze({
      startSignIn: (instanceOrigin: string) =>
        invoke("auth:start-sign-in", {
          instanceOrigin: clampString(instanceOrigin, MAX_ORIGIN_LEN),
        }),
      reopenBrowser: () => invoke("auth:reopen-browser", {}),
      cancelSignIn: () => invoke("auth:cancel-sign-in", {}),
      signOut: () => invoke("auth:sign-out", {}),
      status: () => invoke("auth:status", {}),
      retry: () => invoke("auth:retry", {}),
    }),
    connectors: Object.freeze({
      detect: (refresh?: boolean) =>
        invoke("connectors:detect", refresh ? { refresh: true } : {}),
      copy: (connectorId?: ConnectorId) =>
        invoke(
          "connectors:copy",
          connectorId === undefined
            ? {}
            : { connectorId: clampString(connectorId, MAX_ID_LEN) },
        ),
      download: (connectorId: ConnectorId) =>
        invoke("connectors:download", {
          connectorId: clampString(connectorId, MAX_ID_LEN),
        }),
      disconnect: (connectorId: ConnectorId) =>
        invoke("connectors:disconnect", {
          connectorId: clampString(connectorId, MAX_ID_LEN),
        }),
      recover: (connectorId: ConnectorId, action: ConnectorAction) =>
        invoke("connectors:recover", {
          connectorId: clampString(connectorId, MAX_ID_LEN),
          action,
        }),
      connect: (connectorId: ConnectorId) =>
        invoke("connectors:connect", {
          connectorId: clampString(connectorId, MAX_ID_LEN),
        }),
      updateAll: () => invoke("connectors:update-all", {}),
      openDocs: (connectorId: ConnectorDocsId) =>
        invoke("connectors:open-docs", {
          connectorId: clampString(connectorId, MAX_ID_LEN),
        }),
      restartApp: (connectorId: ConnectorId) =>
        invoke("connectors:restart-app", {
          connectorId: clampString(connectorId, MAX_ID_LEN),
        }),
    }),
    folders: Object.freeze({
      pickAndAdd: () => invoke("folders:pick-and-add", {}),
      list: () => invoke("folders:list", {}),
      remove: (folderId: string) =>
        invoke("folders:remove", {
          folderId: clampString(folderId, MAX_ID_LEN),
        }),
      reveal: (folderId: string) =>
        invoke("folders:reveal", {
          folderId: clampString(folderId, MAX_ID_LEN),
        }),
      pause: (folderId: string) =>
        invoke("folders:pause", {
          folderId: clampString(folderId, MAX_ID_LEN),
        }),
      resume: (folderId: string) =>
        invoke("folders:resume", {
          folderId: clampString(folderId, MAX_ID_LEN),
        }),
      thumbnail: (folderId: string, artifactId: string) =>
        invoke("folders:thumbnail", {
          folderId: clampString(folderId, MAX_ID_LEN),
          artifactId: clampString(artifactId, MAX_ID_LEN),
        }) as Promise<string | null>,
      newDoc: (folderId: string) =>
        invoke("folders:newDoc", {
          folderId: clampString(folderId, MAX_ID_LEN),
        }),
      locate: (folderId: string) =>
        invoke("folders:locate", {
          folderId: clampString(folderId, MAX_ID_LEN),
        }),
      retry: (folderId: string) =>
        invoke("folders:retry", {
          folderId: clampString(folderId, MAX_ID_LEN),
        }),
    }),
    app: Object.freeze({
      workspace: (request: WorkspaceAction) =>
        invoke("app:workspace-action", request),
      cachedDocs: () => invoke("app:cached-docs", {}) as Promise<CachedDoc[]>,
      readCachedDoc: (artifactId: string) =>
        invoke("app:read-cached-doc", {
          artifactId: clampString(artifactId, MAX_ID_LEN),
        }) as Promise<string | null>,
      status: () => invoke("app:status", {}),
      quit: () => invoke("app:quit", {}),
      settings: (action: SettingsAction, section?: DesktopSettingsSection) =>
        invoke("app:settings", section ? { action, section } : { action }),
      checkUpdates: () => invoke("app:check-updates", {}),
      restartToUpdate: () => invoke("app:restart-to-update", {}),
      submitQuitDecision: (decision: QuitDecisionAction) =>
        invoke("app:quit-decision", {
          decision: clampString(decision, MAX_ID_LEN),
        }),
      setViewVisible: (visible: boolean, tabBackdrop?: boolean) =>
        invoke("app:set-view-visible", {
          visible: Boolean(visible),
          ...(tabBackdrop ? { tabBackdrop: true } : {}),
        }),
    }),
    window: Object.freeze({
      minimize: () => invoke("window:minimize", {}),
      maximize: () => invoke("window:maximize", {}),
      close: () => invoke("window:close", {}),
    }),
    capture: Object.freeze({
      openQuickCapture: () => invoke("capture:open-quick-capture", {}),
      listFolders: () => invoke("capture:list-folders", {}),
      quickSave: (payload: QuickCapturePayload) =>
        invoke("capture:quick-save", payload as Record<string, unknown>),
    }),
    instances: Object.freeze({
      list: () => invoke("instances:list", {}),
      add: (input: { origin: string; label?: string; setActive?: boolean }) =>
        invoke("instances:add", {
          origin: clampString(input?.origin, MAX_ORIGIN_LEN),
          ...(input?.label !== undefined
            ? { label: clampString(input.label, 64) }
            : {}),
          ...(input?.setActive !== undefined
            ? { setActive: Boolean(input.setActive) }
            : {}),
        }),
      switch: (instanceId: string) =>
        invoke("instances:switch", {
          instanceId: clampString(instanceId, MAX_ID_LEN),
        }),
      openWindow: (instanceId: string) =>
        invoke("instances:open-window", {
          instanceId: clampString(instanceId, MAX_ID_LEN),
        }),
      signOut: (instanceId: string) =>
        invoke("instances:sign-out", {
          instanceId: clampString(instanceId, MAX_ID_LEN),
        }),
      remove: (instanceId: string) =>
        invoke("instances:remove", {
          instanceId: clampString(instanceId, MAX_ID_LEN),
        }),
      getConnectorGrants: (connectorId: ConnectorDocsId) =>
        invoke("instances:get-connector-grants", {
          connectorId: clampString(connectorId, MAX_ID_LEN),
        }),
      setConnectorGrants: (
        connectorId: ConnectorDocsId,
        instanceIds: readonly string[],
      ) =>
        invoke("instances:set-connector-grants", {
          connectorId: clampString(connectorId, MAX_ID_LEN),
          instanceIds: Array.isArray(instanceIds)
            ? instanceIds.slice(0, 128).map((id) => clampString(id, MAX_ID_LEN))
            : [],
        }),
      listFolders: (instanceId: string) =>
        invoke("instances:list-folders", {
          instanceId: clampString(instanceId, MAX_ID_LEN),
        }),
      pickAndAddFolder: (instanceId: string) =>
        invoke("instances:pick-and-add-folder", {
          instanceId: clampString(instanceId, MAX_ID_LEN),
        }),
      removeFolder: (instanceId: string, folderId: string) =>
        invoke("instances:remove-folder", {
          instanceId: clampString(instanceId, MAX_ID_LEN),
          folderId: clampString(folderId, MAX_ID_LEN),
        }),
      pauseFolder: (instanceId: string, folderId: string) =>
        invoke("instances:pause-folder", {
          instanceId: clampString(instanceId, MAX_ID_LEN),
          folderId: clampString(folderId, MAX_ID_LEN),
        }),
      resumeFolder: (instanceId: string, folderId: string) =>
        invoke("instances:resume-folder", {
          instanceId: clampString(instanceId, MAX_ID_LEN),
          folderId: clampString(folderId, MAX_ID_LEN),
        }),
      retryFolder: (instanceId: string, folderId: string) =>
        invoke("instances:retry-folder", {
          instanceId: clampString(instanceId, MAX_ID_LEN),
          folderId: clampString(folderId, MAX_ID_LEN),
        }),
    }),
    memoryScan: Object.freeze({
      detect: (sinceDays?: MemoryScanDays) =>
        invoke(
          "memory-scan:detect",
          sinceDays === undefined ? {} : { sinceDays },
        ),
      run: (input: {
        harnesses: readonly MemoryScanHarnessId[];
        sinceDays: MemoryScanDays;
        transcriptsOnly: boolean;
      }) =>
        invoke("memory-scan:run", {
          harnesses: Array.isArray(input?.harnesses)
            ? input.harnesses
                .slice(0, 20)
                .map((h) => clampString(h, MAX_ID_LEN))
            : [],
          sinceDays: input?.sinceDays,
          transcriptsOnly: Boolean(input?.transcriptsOnly),
        }),
      cancel: () => invoke("memory-scan:cancel", {}),
      submit: (input: {
        scanId: string;
        keptSignalIndices: readonly number[];
        receiptId?: string;
        wizardBackgroundImport?: boolean;
      }) =>
        invoke("memory-scan:submit", {
          scanId: clampString(input?.scanId, MAX_ID_LEN),
          keptSignalIndices: Array.isArray(input?.keptSignalIndices)
            ? input.keptSignalIndices
                .slice(0, 200)
                .map((n) => Math.trunc(Number(n)))
            : [],
          ...(input?.receiptId !== undefined
            ? { receiptId: clampString(input.receiptId, 128) }
            : {}),
          ...(input?.wizardBackgroundImport === true
            ? { wizardBackgroundImport: true }
            : {}),
        }),
      checkReceipt: (receiptId: string) =>
        invoke("memory-scan:check-receipt", {
          receiptId: clampString(receiptId, 128),
        }),
      getReceipt: () => invoke("memory-scan:get-receipt", {}),
      clearReceipt: () => invoke("memory-scan:clear-receipt", {}),
    }),
    events: Object.freeze({
      onQuitGuard: (listener: (payload: unknown) => void) =>
        subscribe("app:quit-guard", listener),
      onStateChanged: (listener: (payload: unknown) => void) =>
        subscribe("app:state-changed", listener),
    }),
  });
}

// Only the isolated chrome preload can translate a genuine OS drop into paths.
export function deliverDrop(
  ipc: IpcRendererLike,
  event: DragEvent,
  pathFor: (file: File) => string,
) {
  if (!event.isTrusted || !event.dataTransfer?.files.length) return;
  event.preventDefault();
  const paths = Array.from(event.dataTransfer.files, pathFor).filter(Boolean);
  if (paths.length)
    void ipc.invoke("app:drop", { paths }).catch(() => undefined);
}

/**
 * Exposes the frozen `oaDesktop` bridge onto `window.oaDesktop` in the sandboxed chrome preload.
 */
export function exposeChromeBridge(
  contextBridge: ContextBridgeLike,
  ipcRenderer: IpcRendererLike,
): ReturnType<typeof createChromeBridge> {
  const subscribe: ChromeSubscribeFn = (channel, listener) => {
    if (
      typeof ipcRenderer.on !== "function" ||
      typeof ipcRenderer.removeListener !== "function"
    ) {
      return () => {};
    }
    const wrapped = (_event: unknown, payload: unknown) => {
      listener(payload);
    };
    ipcRenderer.on(channel, wrapped);
    return () => {
      ipcRenderer.removeListener?.(channel, wrapped);
    };
  };

  const api = createChromeBridge(
    (channel, payload) => ipcRenderer.invoke(channel, payload),
    subscribe,
  );
  contextBridge.exposeInMainWorld("oaDesktop", api);
  return api;
}
