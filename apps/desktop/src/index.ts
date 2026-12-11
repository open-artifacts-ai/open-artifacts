export {
  APP_PROTOCOL_CSP,
  type AppProtocolHandlerOptions,
  createAppProtocolHandler,
} from "./main/app-protocol.ts";
export {
  type BusChildHandle,
  type BusSupervisor,
  type BusSupervisorOptions,
  type BusSupervisorState,
  type BusSupervisorStatus,
  createBusSupervisor,
} from "./main/bus-supervisor.ts";
export {
  type ConnectConnectorOptions,
  type ConnectConnectorResult,
  connectConnector,
  type DetectConnectorsOptions,
  type DetectedConnector,
  detectConnectors,
  type MergeTomlMcpOptions,
  mergeTomlMcpConfig,
} from "./main/connector-executor.ts";
export {
  type ContentBounds,
  computeContentViewBounds,
  createDesktopRuntime,
  type DesktopAppHost,
  type DesktopFolderSummary,
  type DesktopRuntime,
  type DesktopRuntimeOptions,
  type DesktopShellHost,
  type DesktopTrayHost,
  type DesktopWindowHost,
  type HostWebContentsViewAdapter,
  type InstanceConfigStore,
  TITLEBAR_HEIGHT_PX,
} from "./main/desktop-runtime.ts";
export {
  type BootElectronDesktopOptions,
  bootElectronDesktop,
  createFileInstanceConfigStore,
  createFileTokenStore,
  type ElectronModuleLike,
  type ElectronSessionLike,
  registerDesktopSchemes,
  setupChromeWindowGuards,
} from "./main/electron-main.ts";
export {
  type DesktopIpcHandlers,
  type EncryptedTokenStore,
  type IpcInvokeEvent,
  type IpcMainAdapter,
  type OpenDialogAdapter,
  type RegisterDesktopIpcOptions,
  registerDesktopIpc,
  type SafeStorageAdapter,
} from "./main/ipc-router.ts";
export {
  type ExchangeDesktopAuthCodeOptions,
  type ExchangeDesktopAuthCodeResult,
  exchangeDesktopAuthCode,
  handleDeepLinkCallback,
  type LoopbackOAuthOutcome,
  type LoopbackOAuthSession,
  type StartLoopbackOAuthOptions,
  startLoopbackOAuthSession,
} from "./main/oauth-loopback.ts";
export {
  createTabManager,
  DEFAULT_EXTERNAL_OPEN_WINDOW_MS,
  DEFAULT_MAX_EXTERNAL_OPENS,
  DEFAULT_MAX_VISIBLE_TABS,
  type DesktopTabSummary,
  QUIT_FLUSH_TIMEOUT_MS,
  type QuitGuardDecision,
  type TabBarSnapshot,
  type TabManager,
  type TabManagerOptions,
  type WebContentsViewAdapter,
  type WebContentsViewFactory,
} from "./main/tab-manager.ts";
export {
  buildTrayMenuModel,
  type TrayFolderEntry,
  type TrayMenuItem,
  type TrayMenuState,
  type TraySyncStatus,
} from "./main/tray-menu.ts";
export {
  canonicalManifestPayload,
  type UnsignedUpdateManifest,
  UPDATE_CHANNELS,
  type UpdateChannel,
  UpdateVerificationError,
  type VerifiedUpdateManifest,
  type VerifyDownloadedArtifactOptions,
  type VerifyUpdateManifestOptions,
  verifyDownloadedArtifactSha512,
  verifyUpdateManifest,
} from "./main/update-verifier.ts";
export {
  type ChromeDesktopApi,
  type ChromeInvokeFn,
  type ChromePushChannel,
  type ChromeSubscribeFn,
  type ContextBridgeLike,
  createChromeBridge,
  exposeChromeBridge,
  type IpcRendererLike,
  type QuitDecisionAction,
} from "./preload/chrome-bridge.ts";
