import type { ConnectorId, DesktopIpcChannel } from "@oa/desktop-core";

export type ChromeInvokeFn = (
  channel: DesktopIpcChannel,
  payload: Record<string, unknown>,
) => Promise<unknown>;

export interface ContextBridgeLike {
  exposeInMainWorld(apiKey: string, api: unknown): void;
}

export interface IpcRendererLike {
  invoke(channel: string, payload: unknown): Promise<unknown>;
}

export interface ChromeDesktopApi {
  readonly tabs: {
    readonly list: () => Promise<unknown>;
    readonly open: (url: string) => Promise<unknown>;
    readonly close: (tabId: string) => Promise<unknown>;
    readonly activate: (tabId: string) => Promise<unknown>;
  };
  readonly auth: {
    readonly startSignIn: (instanceOrigin: string) => Promise<unknown>;
    readonly signOut: () => Promise<unknown>;
    readonly status: () => Promise<unknown>;
  };
  readonly connectors: {
    readonly detect: () => Promise<unknown>;
    readonly connect: (connectorId: ConnectorId) => Promise<unknown>;
    readonly updateAll: () => Promise<unknown>;
  };
  readonly folders: {
    readonly pickAndAdd: () => Promise<unknown>;
    readonly list: () => Promise<unknown>;
    readonly remove: (folderId: string) => Promise<unknown>;
  };
  readonly app: {
    readonly status: () => Promise<unknown>;
    readonly checkUpdates: () => Promise<unknown>;
    readonly restartToUpdate: () => Promise<unknown>;
  };
}

const MAX_URL_LEN = 4096;
const MAX_ORIGIN_LEN = 2048;
const MAX_ID_LEN = 64;

function clampString(value: unknown, maxLen: number): string {
  return String(value).slice(0, maxLen);
}

/**
 * Builds the strictly frozen, verb-only `window.oaDesktop` API exposed to the signed
 * `app://desktop` chrome renderer. Strips any unexpected caller arguments, clamps string
 * lengths at the bridge boundary, and never exposes raw `ipcRenderer` or arbitrary invoke.
 */
export function createChromeBridge(invoke: ChromeInvokeFn): ChromeDesktopApi {
  return Object.freeze({
    tabs: Object.freeze({
      list: () => invoke("tabs:list", {}),
      open: (url: string) =>
        invoke("tabs:open", { url: clampString(url, MAX_URL_LEN) }),
      close: (tabId: string) =>
        invoke("tabs:close", { tabId: clampString(tabId, MAX_ID_LEN) }),
      activate: (tabId: string) =>
        invoke("tabs:activate", { tabId: clampString(tabId, MAX_ID_LEN) }),
    }),
    auth: Object.freeze({
      startSignIn: (instanceOrigin: string) =>
        invoke("auth:start-sign-in", {
          instanceOrigin: clampString(instanceOrigin, MAX_ORIGIN_LEN),
        }),
      signOut: () => invoke("auth:sign-out", {}),
      status: () => invoke("auth:status", {}),
    }),
    connectors: Object.freeze({
      detect: () => invoke("connectors:detect", {}),
      connect: (connectorId: ConnectorId) =>
        invoke("connectors:connect", {
          connectorId: clampString(connectorId, MAX_ID_LEN),
        }),
      updateAll: () => invoke("connectors:update-all", {}),
    }),
    folders: Object.freeze({
      pickAndAdd: () => invoke("folders:pick-and-add", {}),
      list: () => invoke("folders:list", {}),
      remove: (folderId: string) =>
        invoke("folders:remove", {
          folderId: clampString(folderId, MAX_ID_LEN),
        }),
    }),
    app: Object.freeze({
      status: () => invoke("app:status", {}),
      checkUpdates: () => invoke("app:check-updates", {}),
      restartToUpdate: () => invoke("app:restart-to-update", {}),
    }),
  });
}

/**
 * Exposes the frozen `oaDesktop` bridge onto `window.oaDesktop` in the sandboxed chrome preload.
 */
export function exposeChromeBridge(
  contextBridge: ContextBridgeLike,
  ipcRenderer: IpcRendererLike,
): ChromeDesktopApi {
  const api = createChromeBridge((channel, payload) =>
    ipcRenderer.invoke(channel, payload),
  );
  contextBridge.exposeInMainWorld("oaDesktop", api);
  return api;
}
