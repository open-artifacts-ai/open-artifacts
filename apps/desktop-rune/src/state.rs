//! Unified single-process application state for Open Artifacts Desktop (Rune).
//!
//! Replaces Electron's main + preload + renderer IPC split with one typed Rust state
//! mutated directly on the UI thread, with off-thread I/O (`oa-bus` socket probes,
//! registry persistence, OS keychain) feeding updates back via `AppHandle::update`.

use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::Arc;

use crate::folder_sync::{FolderSyncEngine, FolderUploader, UnavailableUploader};
use crate::sync_transport::FolderWorker;
use crate::webview::PresenterWindowSpec;

use rune::{AppHandle, ColorScheme, TextEdit, Tx, WindowHandle};

use crate::auth::{
    AuthError, AuthHandoff, ConsumedStateRegistry, DEFAULT_AUTH_TTL_MS, DesktopHandoffLink,
    HandoffConfirmDialog, LoopbackCancelHandle, NativeHandoffConfirmDialog, PendingAuthSession,
    TokenExchangeResult, VerifiedAuthCode, complete_auth_callback, create_auth_handoff,
    parse_desktop_handoff_link,
};
use crate::bus_bridge::{
    BusDaemonStatus, BusRuntimeState, BusSupervisorMachine, LiveAgentInfo, default_bus_home,
    default_daemon_socket_path,
};
use crate::bus_bridge::{LocalStdioRelayStatus, read_local_stdio_registry};
use crate::credentials::InstanceCredentialStore;
use crate::instances::{
    FileInstanceRegistryStore, InstanceConnectionStatus, InstanceRecord, InstanceRegistryState,
    now_millis,
};
use crate::memory_bootstrap::{MemoryBootstrap, MemorySession};
use crate::origins::{
    DEEP_LINK_SCHEME, NormalizeOriginOptions, ValidateCanonicalOriginOptions,
    validate_canonical_instance_origin,
};
use crate::tabs::{DesktopTab, InstanceTabManager, QuitGuardDecision};
use crate::theme::{ThemePreference, ThemeSyncController};
use crate::webview::{
    EmbeddedWebViewSlot, PartitionStorageSpec, WorkspaceBridgeRequest, WorkspaceThemeSyncState,
};
use crate::webview_platform::{
    WebViewAttachConfig, WebViewHostCoordinator, create_default_backend,
};

pub const APP_ID: &str = "app.open-artifacts.desktop";
pub const SECONDARY_WINDOW_KEY: &str = "secondary-instance";

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum DesktopScreen {
    Workspace,
    Settings,
    SignIn,
    Onboarding,
    /// Local conversation import (`MemoryBootstrapView.tsx` parity).
    MemoryImport,
    TrayPreview,
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum OnboardingStep {
    #[default]
    ConnectAiApps,
    ImportMemories,
    FirstPage,
}

/// Pending untrusted-origin `open-artifacts://handoff` confirmation (`#5851` / `#5898`).
/// Never redeemed automatically until the user explicitly confirms the target origin.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct PendingHandoffConfirmation {
    pub link: DesktopHandoffLink,
    pub trusted: bool,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum HandoffOutcome {
    OpenedExistingWorkspace,
    AwaitingOriginConfirmation { origin: String },
    ReadyToRedeem(DesktopHandoffLink),
    Rejected(AuthError),
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum SettingsSection {
    Instances,
    AiApps,
    SyncedFolders,
    StartupAndTray,
    Updates,
    Advanced,
}

/// What the `Updates` tab knows about the release feed.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub enum UpdateCheck {
    #[default]
    Idle,
    Checking,
    UpToDate,
    Available {
        version: String,
    },
    Downloading {
        version: String,
        percent: u8,
    },
    Verifying {
        version: String,
    },
    /// Downloaded and verified; waiting for a restart.
    Ready {
        version: String,
    },
    DownloadFailed {
        version: String,
    },
    InstallFailed {
        version: String,
    },
    Failed,
}

pub type UpdateChecker = Arc<dyn Fn() -> UpdateCheck + Send + Sync>;

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum InstanceDialogMode {
    Add,
    Manage { instance_id: String },
    SignOut { instance_id: String },
    Remove { instance_id: String },
    ConnectorGrants { connector_id: String },
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum QuitPromptKind {
    CloseWindow,
    QuitApp,
    /// `Restart to update`: quitting also opens the installer.
    InstallUpdate,
    CloseTab,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct SyncedFolderInfo {
    pub folder_id: String,
    pub instance_id: String,
    pub instance_host: String,
    pub display_name: String,
    pub root_path: String,
    pub file_count: usize,
    pub pending_changes: usize,
    pub paused: bool,
    pub error: Option<String>,
    pub conflict_count: usize,
    pub last_synced_at: Option<u64>,
    pub syncing: bool,
    /// The last upload could not reach the instance or needs a sign-in.
    pub offline: bool,
}

/// What to do once the folder scans a guard asked for have landed.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum DeferredAction {
    Quit,
    SignOut(String),
    Remove(String),
    InstallUpdate,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ConnectorSummary {
    pub id: String,
    pub display_name: String,
    pub category: String,
    pub detected: bool,
    pub receives_comments: bool,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct QuickOpenEntry {
    pub id: String,
    pub kind: QuickOpenKind,
    pub title: String,
    pub subtitle: String,
    pub badge: Option<String>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum QuickOpenKind {
    Tab,
    Instance,
    Command,
    Folder,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum UpdateBannerState {
    Idle,
    Checking,
    Downloading { version: String, percent: u8 },
    Ready { version: String },
    Error { message: String },
}

pub struct AppState {
    pub allow_dev_http: bool,
    pub screen: DesktopScreen,
    pub settings_section: SettingsSection,
    pub theme_override: Option<bool>,
    pub appearance: ColorScheme,
    pub theme_sync: ThemeSyncController,
    pub start_at_login: bool,
    pub keep_running_in_tray: bool,

    /// Multi-instance registry (`instances.json` v2 parity with `#4283` / `#5855`).
    pub registry: InstanceRegistryState,
    pub registry_store: Option<FileInstanceRegistryStore>,
    /// Strictly isolated per-instance tab managers (each pinned to one origin & partition).
    pub tab_managers: HashMap<String, InstanceTabManager>,
    /// Pinned secondary window instance ID (for `SharedWindowSpec` multi-window isolation).
    pub secondary_instance_id: Option<String>,

    /// Hosted OS WebView slot (`El::native_view`) for primary window + secondary window.
    pub webview: EmbeddedWebViewSlot,
    pub secondary_webview: EmbeddedWebViewSlot,
    pub webview_host: WebViewHostCoordinator,
    pub secondary_webview_host: WebViewHostCoordinator,

    /// Per-instance OS keychain store (`rune::credentials`; in-memory in headless CI/tests).
    pub credentials: InstanceCredentialStore,

    /// Bundled `oa-bus` runtime supervisor + live daemon status from Unix socket probe.
    pub bus_home: Option<PathBuf>,
    pub bus_supervisor: BusSupervisorMachine,
    pub bus_status: BusDaemonStatus,
    pub offline: bool,

    /// Synced folders & AI app connectors (multi-instance scoped).
    pub folders: Vec<SyncedFolderInfo>,
    pub folder_sync: FolderSyncEngine,
    pub folder_uploader: Arc<dyn FolderUploader>,
    pub folder_error: Option<String>,
    /// Scans and uploads run here; `None` (tests, headless) runs them inline.
    pub folder_worker: Option<FolderWorker>,
    /// Rescans a folder when its files change on disk.
    pub folder_watcher: Option<crate::folder_watcher::FolderWatcher>,
    /// Says when a folder is due a background sync.
    pub folder_poller: Option<crate::folder_poller::FolderPoller>,
    pub after_scan: Option<DeferredAction>,
    /// The deferred quit passed its checks: the next quit request goes through.
    pub quit_cleared: bool,
    /// Folder whose Details panel is open.
    pub folder_details: Option<String>,
    /// Folder named by the open "Stop syncing" dialog.
    pub folder_stop_confirm: Option<String>,

    /// Set by the `workspace-ready` bridge message; cleared on every document change.
    pub workspace_ready: bool,
    pub presenter_queued: bool,
    pub presenter: Option<PresenterWindowSpec>,
    /// The presenter window's own webview, pinned to `presenter`'s URL.
    pub presenter_webview: EmbeddedWebViewSlot,
    pub presenter_webview_host: WebViewHostCoordinator,
    pub presenter_window: Option<WindowHandle>,
    /// Links the page asked to open, with the rate limit of `tabs.rs`.
    pub bridge_external_opens: Vec<(u64, String)>,

    pub connectors: Vec<ConnectorSummary>,
    pub pending_decisions: usize,

    /// Interactive overlays, popovers, and modal dialogs.
    pub instance_menu_open: bool,
    pub overflow_open: bool,
    /// The update card under the title bar pill.
    pub update_open: bool,
    pub helper_open: bool,
    pub quick_open: bool,
    pub quick_open_query: TextEdit,
    pub quick_open_selected: usize,
    pub find_open: bool,
    pub find_query: TextEdit,
    pub find_active_match: usize,
    pub find_total_matches: usize,
    pub instance_dialog: Option<InstanceDialogMode>,
    pub add_address_input: TextEdit,
    pub add_label_input: TextEdit,
    pub dialog_error: Option<String>,
    pub settings_notice: Option<String>,
    pub quit_prompt: Option<(QuitPromptKind, Vec<DesktopTab>)>,
    pub update_state: UpdateBannerState,
    pub update_check: UpdateCheck,
    pub update_checker: UpdateChecker,
    /// Update download and install (`update_install`).
    pub updates: crate::shell_actions::UpdateRuntime,
    /// Workspace feeds and native notifications.
    pub feed: crate::shell_actions::NotificationRuntime,
    /// The window Find was opened in, and whether its webview reports match counts.
    pub find_window: Option<String>,
    pub find_counted: bool,
    /// The live tray, when one could be created.
    pub tray: Option<Arc<std::sync::Mutex<Option<rune::Tray>>>>,
    /// Status line under the Settings tab (`note` in `SettingsView.tsx`).
    pub settings_note: Option<String>,
    /// The sign-in screen was opened by `Switch workspace` and can be cancelled.
    pub switching_workspace: bool,
    /// Where `Install CLI tools` writes `oa` and `oa-bus`.
    pub cli_bin_dir: Option<PathBuf>,
    /// `refresh_cli_ready`, cached for the view.
    pub cli_ready: bool,
    /// The installed app `oa` points at; `None` for a development build.
    pub cli_app_exe: Option<PathBuf>,

    /// Sign-in screen, onboarding handoff (`#5851`/`#5898`), and pending browser auth state.
    pub signin_input: TextEdit,
    pub signin_waiting_origin: Option<String>,
    pub signin_error: Option<String>,
    pub pending_auth: Option<PendingAuthSession>,
    pub pending_auth_cancel: Option<LoopbackCancelHandle>,
    pub consumed_auth_states: ConsumedStateRegistry,
    pub last_verified_auth: Option<VerifiedAuthCode>,
    pub onboarding_step: OnboardingStep,
    pub onboarding_origin: Option<String>,
    pub onboarding_starter_copied: bool,
    pub pending_handoff: Option<PendingHandoffConfirmation>,
    /// Day-One Context Bootstrap (`#5643`); RAM only, dropped on workspace switch or token loss.
    pub memory: MemoryBootstrap,
    pub memory_days_open: bool,
    /// Read-only local stdio MCP relay status for the active workspace (`#5309`).
    pub local_stdio: LocalStdioRelayStatus,
    pub consumed_handoff_codes: ConsumedStateRegistry,
    pub handoff_confirm_dialog: Arc<dyn HandoffConfirmDialog>,

    /// Last deep link / diagnostic notice shown only in debug scene / logs.
    pub last_deep_link: Option<String>,
    pub status_line: String,
    /// Opt-in developer diagnostics panel (enabled only by the `workspace-debug` scene).
    pub show_diagnostics: bool,

    /// Live Rune handles (populated when running windowed).
    pub app_handle: Option<AppHandle<AppState>>,
    pub secondary_window: Option<WindowHandle>,
}

impl AppState {
    pub fn default_demo() -> Self {
        let now = 1_766_600_000_000u64;
        let mut registry = InstanceRegistryState::empty();
        let hq = registry
            .add_instance(
                "https://hq.open-artifacts.app",
                Some("HQ"),
                InstanceConnectionStatus::Connected,
                true,
                now,
                NormalizeOriginOptions::default(),
            )
            .expect("valid hq instance");
        let personal = registry
            .add_instance(
                "https://artifacts.leourbina.com",
                Some("Personal"),
                InstanceConnectionStatus::Connected,
                false,
                now + 1,
                NormalizeOriginOptions::default(),
            )
            .expect("valid personal instance");
        let staging = registry
            .add_instance(
                "https://staging.open-artifacts.app",
                Some("Staging"),
                InstanceConnectionStatus::NeedsSignin,
                false,
                now + 2,
                NormalizeOriginOptions::default(),
            )
            .expect("valid staging instance");

        // Grant Claude Code & Cursor access to HQ + Personal (Staging remains unchecked).
        let _ = registry.set_connector_grants(
            "claude-code",
            &[hq.instance_id.clone(), personal.instance_id.clone()],
        );
        let _ = registry.set_connector_grants("cursor", std::slice::from_ref(&hq.instance_id));
        let _ = registry.set_connector_grants("antigravity", std::slice::from_ref(&hq.instance_id));

        let mut tab_managers = HashMap::new();
        let mut hq_tabs = InstanceTabManager::new(&hq.origin, false, None).expect("hq tab manager");
        let _ = hq_tabs.navigate_tab("tab_home", "https://hq.open-artifacts.app/library");
        let t1 = hq_tabs
            .open_tab(
                "https://hq.open-artifacts.app/a/rune-migration-4997",
                Some("Rune Migration Plan"),
            )
            .expect("open tab 1");
        let t2 = hq_tabs
            .open_tab(
                "https://hq.open-artifacts.app/a/rJwehZ6LbdAZFoKF",
                Some("Multi-Instance DoR"),
            )
            .expect("open tab 2");
        hq_tabs.mark_tab_dirty(&t2.id, true);
        let _ = hq_tabs.open_tab(
            "https://hq.open-artifacts.app/a/9sjRjcLewkcsCsnD",
            Some("Flagged Features"),
        );
        hq_tabs.activate_tab(&t1.id);
        hq_tabs.set_document_csp(
            &t1.id,
            "default-src 'self'; frame-src https://hq.open-artifacts.page; connect-src 'self' https://hq.open-artifacts.page",
        );

        let mut personal_tabs =
            InstanceTabManager::new(&personal.origin, false, None).expect("personal tab manager");
        let _ = personal_tabs.open_tab(
            "https://artifacts.leourbina.com/a/weekend-notes",
            Some("Weekend Architecture Notes"),
        );

        let staging_tabs =
            InstanceTabManager::new(&staging.origin, false, None).expect("staging tab manager");

        tab_managers.insert(hq.instance_id.clone(), hq_tabs);
        tab_managers.insert(personal.instance_id.clone(), personal_tabs);
        tab_managers.insert(staging.instance_id.clone(), staging_tabs);

        let mut webview = EmbeddedWebViewSlot::new(&hq.origin, false);
        let _ = webview.bind_tab(
            &hq.origin,
            "https://hq.open-artifacts.app/a/rune-migration-4997",
            false,
        );
        webview.apply_shell_csp(
            "default-src 'self'; frame-src https://hq.open-artifacts.page; connect-src 'self' https://hq.open-artifacts.page",
            false,
        );
        let secondary_webview = EmbeddedWebViewSlot::new(&personal.origin, false);
        let presenter_webview = EmbeddedWebViewSlot::new(&personal.origin, false);

        let bus_home = default_bus_home();
        let socket_path = bus_home
            .as_deref()
            .map(default_daemon_socket_path)
            .unwrap_or_else(|| PathBuf::from("~/.oa-bus/bus.sock"));

        let mut bus_supervisor = BusSupervisorMachine::default();
        bus_supervisor.on_started(std::process::id(), now);

        let bus_status = BusDaemonStatus {
            reachable: true,
            pid: Some(std::process::id()),
            hub_state: "connected".into(),
            machine_label: "Leo-Workstation".into(),
            machine_id: "m_rune_phase1".into(),
            live_agent_count: 3,
            live_agents: vec![
                LiveAgentInfo {
                    name: "rune-lead".into(),
                    kind: "antigravity".into(),
                    namespace: "hq".into(),
                    state: "live".into(),
                },
                LiveAgentInfo {
                    name: "desktop-reviewer".into(),
                    kind: "claude-code".into(),
                    namespace: "hq".into(),
                    state: "live".into(),
                },
                LiveAgentInfo {
                    name: "oa-design".into(),
                    kind: "codex".into(),
                    namespace: "hq".into(),
                    state: "live".into(),
                },
            ],
            instance_lanes: Vec::new(),
            socket_path,
            error: None,
        };

        let folders = vec![
            SyncedFolderInfo {
                folder_id: "fld_specs".into(),
                instance_id: hq.instance_id.clone(),
                instance_host: hq.host(),
                display_name: "Architecture Specs".into(),
                root_path: "~/Documents/OpenArtifacts/Specs".into(),
                file_count: 24,
                pending_changes: 0,
                paused: false,
                error: None,
                conflict_count: 0,
                last_synced_at: None,
                syncing: false,
                offline: false,
            },
            SyncedFolderInfo {
                folder_id: "fld_notes".into(),
                instance_id: personal.instance_id.clone(),
                instance_host: personal.host(),
                display_name: "Personal Notes".into(),
                root_path: "~/Documents/PersonalArtifacts".into(),
                file_count: 11,
                pending_changes: 2,
                paused: false,
                error: None,
                conflict_count: 0,
                last_synced_at: None,
                syncing: false,
                offline: false,
            },
        ];

        let connectors = vec![
            ConnectorSummary {
                id: "claude-code".into(),
                display_name: "Claude Code".into(),
                category: "CLI harness".into(),
                detected: true,
                receives_comments: true,
            },
            ConnectorSummary {
                id: "cursor".into(),
                display_name: "Cursor".into(),
                category: "Editor".into(),
                detected: true,
                receives_comments: false,
            },
            ConnectorSummary {
                id: "antigravity".into(),
                display_name: "Antigravity".into(),
                category: "Desktop app".into(),
                detected: true,
                receives_comments: true,
            },
            ConnectorSummary {
                id: "claude-desktop".into(),
                display_name: "Claude Desktop".into(),
                category: "Desktop app".into(),
                detected: true,
                receives_comments: false,
            },
            ConnectorSummary {
                id: "vscode".into(),
                display_name: "VS Code".into(),
                category: "Editor".into(),
                detected: true,
                receives_comments: false,
            },
            ConnectorSummary {
                id: "codex".into(),
                display_name: "Codex".into(),
                category: "CLI harness".into(),
                detected: true,
                receives_comments: true,
            },
        ];

        Self {
            allow_dev_http: false,
            screen: DesktopScreen::Workspace,
            settings_section: SettingsSection::Instances,
            theme_override: None,
            appearance: ColorScheme::System,
            theme_sync: ThemeSyncController::default(),
            start_at_login: true,
            keep_running_in_tray: true,
            registry,
            registry_store: None,
            tab_managers,
            secondary_instance_id: Some(personal.instance_id),
            webview,
            secondary_webview,
            webview_host: WebViewHostCoordinator::new(create_default_backend()),
            secondary_webview_host: WebViewHostCoordinator::new(create_default_backend()),
            credentials: InstanceCredentialStore::in_memory(),
            bus_home,
            bus_supervisor,
            bus_status,
            offline: false,
            folders,
            folder_sync: FolderSyncEngine::in_memory(),
            folder_uploader: Arc::new(UnavailableUploader),
            folder_error: None,
            folder_worker: None,
            folder_watcher: None,
            folder_poller: None,
            after_scan: None,
            quit_cleared: false,
            folder_details: None,
            folder_stop_confirm: None,
            workspace_ready: false,
            presenter_queued: false,
            presenter: None,
            presenter_webview,
            presenter_webview_host: WebViewHostCoordinator::new(create_default_backend()),
            presenter_window: None,
            bridge_external_opens: Vec::new(),
            connectors,
            pending_decisions: 2,
            instance_menu_open: false,
            overflow_open: false,
            update_open: false,
            helper_open: false,
            quick_open: false,
            quick_open_query: TextEdit::new(""),
            quick_open_selected: 0,
            find_open: false,
            find_query: TextEdit::new(""),
            find_active_match: 0,
            find_total_matches: 0,
            find_window: None,
            find_counted: false,
            tray: None,
            updates: Default::default(),
            feed: Default::default(),
            instance_dialog: None,
            add_address_input: TextEdit::new(""),
            add_label_input: TextEdit::new(""),
            dialog_error: None,
            settings_notice: None,
            quit_prompt: None,
            update_state: UpdateBannerState::Idle,
            update_check: UpdateCheck::Idle,
            update_checker: Arc::new(crate::advanced_actions::check_release_feed),
            settings_note: None,
            switching_workspace: false,
            cli_ready: false,
            cli_bin_dir: crate::advanced_actions::default_cli_bin_dir(),
            cli_app_exe: crate::advanced_actions::installed_app_exe(),
            signin_input: TextEdit::new(""),
            signin_waiting_origin: None,
            signin_error: None,
            pending_auth: None,
            pending_auth_cancel: None,
            consumed_auth_states: ConsumedStateRegistry::new(),
            last_verified_auth: None,
            onboarding_step: OnboardingStep::ConnectAiApps,
            onboarding_origin: None,
            onboarding_starter_copied: false,
            memory: MemoryBootstrap::default(),
            memory_days_open: false,
            local_stdio: LocalStdioRelayStatus::None,
            pending_handoff: None,
            consumed_handoff_codes: ConsumedStateRegistry::new(),
            handoff_confirm_dialog: Arc::new(NativeHandoffConfirmDialog),
            last_deep_link: None,
            status_line: "Ready".into(),
            show_diagnostics: false,
            app_handle: None,
            secondary_window: None,
        }
    }

    pub fn is_dark(&self, system_dark: bool) -> bool {
        if let Some(override_dark) = self.theme_override {
            return override_dark;
        }
        self.theme_sync.resolve_dark(system_dark)
    }

    pub const fn theme_preference(&self) -> ThemePreference {
        self.theme_sync.preference()
    }

    /// Updates Appearance from Desktop Settings (`System` | `Light` | `Dark`), persisting
    /// write-first per profile, updating native Rune chrome `ColorScheme`, and pushing the
    /// preference into attached workspace webviews without stealing focus (`#4657` / `#5888`).
    pub fn set_theme_preference_from_ui(
        &mut self,
        preference: ThemePreference,
        tx: Option<&mut Tx>,
    ) -> Result<bool, String> {
        let changed = self.theme_sync.set_from_desktop_ui(preference)?;
        self.appearance = preference.to_color_scheme();
        self.theme_override = match preference {
            ThemePreference::System => None,
            ThemePreference::Light => Some(false),
            ThemePreference::Dark => Some(true),
        };
        if let Some(tx) = tx {
            tx.set_color_scheme(self.appearance);
        }
        self.sync_theme_to_webviews();
        self.status_line = format!("Appearance set to {}", preference.label());
        Ok(changed)
    }

    /// Applies an authorized top-frame `WorkspaceBridgeRequest` from the embedded web workspace.
    /// Syncs `themePreference` two-way without bouncing echoes or stealing window focus.
    pub fn apply_workspace_bridge_request(
        &mut self,
        request: WorkspaceBridgeRequest,
        tx: Option<&mut Tx>,
    ) -> Result<Option<WorkspaceThemeSyncState>, String> {
        match request {
            WorkspaceBridgeRequest::Theme { preference } => {
                let next: ThemePreference = preference.into();
                // Strict write-first parity with `set_theme_preference_from_ui`: if persistence
                // fails, keep the previous preference active and roll back cleanly.
                self.theme_sync.apply_from_workspace_bridge(next)?;
                self.appearance = next.to_color_scheme();
                self.theme_override = match next {
                    ThemePreference::System => None,
                    ThemePreference::Light => Some(false),
                    ThemePreference::Dark => Some(true),
                };
                if let Some(tx) = tx {
                    tx.set_color_scheme(self.appearance);
                }
                // Sync any sibling secondary window webview cleanly without echoing back to primary.
                if self.secondary_webview_host.is_attached() {
                    let _ = self.secondary_webview_host.sync_theme_preference(next);
                }
                self.status_line = format!("Synced workspace appearance to {}", next.label());
                Ok(Some(WorkspaceThemeSyncState {
                    theme_preference: next.into(),
                    resolved_dark: self.is_dark(false),
                }))
            }
            WorkspaceBridgeRequest::ThemePreference => Ok(Some(WorkspaceThemeSyncState {
                theme_preference: self.theme_sync.preference().into(),
                resolved_dark: self.is_dark(false),
            })),
            WorkspaceBridgeRequest::Settings => {
                self.dismiss_popovers();
                self.screen = DesktopScreen::Settings;
                self.settings_section = SettingsSection::Instances;
                Ok(None)
            }
            WorkspaceBridgeRequest::Agents => {
                self.dismiss_popovers();
                self.screen = DesktopScreen::Settings;
                self.settings_section = SettingsSection::AiApps;
                Ok(None)
            }
            WorkspaceBridgeRequest::History { direction, .. } => {
                let forward = direction == crate::webview::WorkspaceHistoryDirection::Forward;
                self.navigate_history(None, forward);
                Ok(None)
            }
            WorkspaceBridgeRequest::Tab { url, title } => {
                if let Some(inst) = self.active_instance().cloned() {
                    let base =
                        url::Url::parse(&inst.origin).map_err(|_| "Invalid active origin")?;
                    let resolved = base
                        .join(&url)
                        .map_err(|_| "Invalid workspace tab URL")?
                        .to_string();
                    if let Some(tm) = self.tab_managers.get_mut(&inst.instance_id) {
                        let _ = tm.open_tab(&resolved, title.as_deref());
                    }
                    self.sync_active_webview(None);
                }
                Ok(None)
            }
            WorkspaceBridgeRequest::Folders { .. } => {
                self.dismiss_popovers();
                self.screen = DesktopScreen::Settings;
                self.settings_section = SettingsSection::SyncedFolders;
                Ok(None)
            }
            WorkspaceBridgeRequest::Pick => {
                if let Some(tx) = tx {
                    self.pick_synced_folder(tx);
                }
                Ok(None)
            }
            WorkspaceBridgeRequest::WorkspaceReady => {
                self.mark_workspace_ready();
                Ok(None)
            }
            WorkspaceBridgeRequest::Presenter { url }
            | WorkspaceBridgeRequest::OpenPresenter { url } => {
                let opened = self.open_presenter(&url);
                self.answer_presenter(opened.is_ok());
                opened?;
                Ok(None)
            }
            WorkspaceBridgeRequest::OpenExternal { url } => {
                self.open_external_from_bridge(&url, now_millis(), tx)?;
                Ok(None)
            }
            WorkspaceBridgeRequest::CopyLink { url } => {
                let url = crate::webview::https_url(&url)?;
                if let Some(tx) = tx {
                    tx.copy(url);
                    self.status_line = "Link copied".into();
                }
                Ok(None)
            }
            _ => Ok(None),
        }
    }

    /// Pushes the active `themePreference` into attached primary/secondary OS webviews when changed.
    pub fn sync_theme_to_webviews(&mut self) {
        if let Some(pref) = self.theme_sync.take_webview_push_if_needed() {
            if self.webview_host.is_attached() {
                let _ = self.webview_host.sync_theme_preference(pref);
            }
            if self.secondary_webview_host.is_attached() {
                let _ = self.secondary_webview_host.sync_theme_preference(pref);
            }
            if self.presenter_webview_host.is_attached() {
                let _ = self.presenter_webview_host.sync_theme_preference(pref);
            }
        }
    }

    pub fn is_secondary_window(window_key: Option<&str>) -> bool {
        window_key == Some(SECONDARY_WINDOW_KEY)
    }

    pub fn window_instance_id(&self, window_key: Option<&str>) -> Option<&str> {
        if Self::is_secondary_window(window_key) {
            self.secondary_instance_id
                .as_deref()
                .or(self.registry.active_instance_id.as_deref())
        } else {
            self.registry.active_instance_id.as_deref()
        }
    }

    pub fn window_instance(&self, window_key: Option<&str>) -> Option<&InstanceRecord> {
        let id = self.window_instance_id(window_key)?;
        self.registry.get_by_id(id)
    }

    pub fn active_instance(&self) -> Option<&InstanceRecord> {
        self.registry.active_instance()
    }

    pub fn tabs_for_window(&self, window_key: Option<&str>) -> Option<&InstanceTabManager> {
        let id = self.window_instance_id(window_key)?;
        self.tab_managers.get(id)
    }

    pub fn tabs_for_window_mut(
        &mut self,
        window_key: Option<&str>,
    ) -> Option<&mut InstanceTabManager> {
        let id = self.window_instance_id(window_key)?.to_owned();
        self.tab_managers.get_mut(&id)
    }

    pub fn webview_for_window(&self, window_key: Option<&str>) -> &EmbeddedWebViewSlot {
        if window_key == Some(PresenterWindowSpec::KEY) {
            &self.presenter_webview
        } else if Self::is_secondary_window(window_key) {
            &self.secondary_webview
        } else {
            &self.webview
        }
    }

    /// True whenever the hosted OS webview may safely be mounted without covering overlays/modals.
    pub fn webview_visible_for_window(&self, window_key: Option<&str>) -> bool {
        if window_key == Some(PresenterWindowSpec::KEY) {
            return self.presenter.is_some();
        }
        if Self::is_secondary_window(window_key) {
            return self.quit_prompt.is_none();
        }
        self.screen == DesktopScreen::Workspace
            && !self.instance_menu_open
            && !self.overflow_open
            && !self.update_open
            && !self.helper_open
            && !self.quick_open
            && self.instance_dialog.is_none()
            && self.quit_prompt.is_none()
            && self
                .tabs_for_window(window_key)
                .is_none_or(|tm| !tm.active_tab().load_failed())
    }

    pub fn dismiss_popovers(&mut self) {
        self.instance_menu_open = false;
        self.overflow_open = false;
        self.helper_open = false;
        self.update_open = false;
    }

    pub fn dismiss_all_overlays(&mut self) {
        self.dismiss_popovers();
        self.quick_open = false;
        self.close_find();
        self.instance_dialog = None;
        self.dialog_error = None;
        self.quit_prompt = None;
        self.pending_handoff = None;
        self.folder_stop_confirm = None;
    }

    pub fn pending_changes_for_instance(&self, instance_id: &str) -> usize {
        let folder_pending: usize = self
            .folders
            .iter()
            .filter(|f| f.instance_id == instance_id)
            .map(|f| f.pending_changes)
            .sum();
        let dirty_tabs = self
            .tab_managers
            .get(instance_id)
            .map_or(0, |tm| tm.snapshot().dirty_tab_ids.len());
        folder_pending + dirty_tabs
    }

    pub fn folder_count_for_instance(&self, instance_id: &str) -> usize {
        self.folders
            .iter()
            .filter(|f| f.instance_id == instance_id)
            .count()
    }

    pub fn switch_instance(&mut self, instance_id: &str) {
        if self.registry.switch_active(instance_id).is_ok() {
            self.end_workspace_switch();
            self.dismiss_popovers();
            self.reset_workspace_local_state();
            self.refresh_local_stdio_status();
            self.screen = DesktopScreen::Workspace;
            self.sync_active_webview(None);
            if let Some(inst) = self.registry.get_by_id(instance_id) {
                self.status_line = format!(
                    "Switched active instance to {} ({})",
                    inst.label,
                    inst.host()
                );
            }
            self.persist_registry();
            self.refresh_tray();
        }
    }

    pub fn open_instance_in_secondary_window(&mut self, instance_id: &str, tx: &mut Tx) {
        let Some(inst) = self.registry.get_by_id(instance_id).cloned() else {
            return;
        };
        self.dismiss_popovers();
        self.secondary_instance_id = Some(inst.instance_id.clone());
        let active_url = self
            .tab_managers
            .get(&inst.instance_id)
            .map(|tm| tm.active_tab().url.clone())
            .unwrap_or_else(|| format!("{}/", inst.origin));
        self.secondary_webview
            .bind_tab(&inst.origin, &active_url, self.allow_dev_http);
        if let Some(win) = &self.secondary_window {
            win.open();
            let _ = tx;
        }
        self.status_line = format!(
            "Pinned secondary window to {} ({})",
            inst.label,
            inst.host()
        );
    }

    pub(crate) fn webview_storage_root(&self) -> PathBuf {
        if let Some(store) = &self.registry_store
            && let Some(parent) = store.registry_path.parent()
        {
            return parent.join("webview-partitions");
        }
        std::env::temp_dir().join("open-artifacts-webview-partitions")
    }

    pub fn sync_active_webview(&mut self, window_key: Option<&str>) {
        let Some(inst) = self.window_instance(window_key).cloned() else {
            return;
        };
        let active_url = self
            .tab_managers
            .get(&inst.instance_id)
            .map(|tm| tm.active_tab().url.clone())
            .unwrap_or_else(|| format!("{}/", inst.origin));
        let storage_root = self.webview_storage_root();
        let allow_dev_http = self.allow_dev_http;
        let attach_cfg =
            PartitionStorageSpec::for_instance(&storage_root, &inst.origin, allow_dev_http)
                .ok()
                .and_then(|storage| {
                    WebViewAttachConfig::validated(storage, &active_url, allow_dev_http).ok()
                });

        let slot = if Self::is_secondary_window(window_key) {
            &mut self.secondary_webview
        } else {
            &mut self.webview
        };

        let previous_url = slot.active_url.clone();
        slot.bind_tab(&inst.origin, &active_url, allow_dev_http);
        let document_changed = slot.active_url != previous_url;
        // Like `find-bar.ts`, a new document ends the search.
        if document_changed {
            self.close_find();
        }
        if document_changed && !Self::is_secondary_window(window_key) {
            self.workspace_ready = false;
            self.presenter_queued = false;
            self.close_presenter();
        }
        let (slot, host) = if Self::is_secondary_window(window_key) {
            (
                &mut self.secondary_webview,
                &mut self.secondary_webview_host,
            )
        } else {
            (&mut self.webview, &mut self.webview_host)
        };

        if let Some(cfg) = attach_cfg {
            let current_origin = host
                .backend()
                .policy_snapshot()
                .map(|snap| snap.instance_origin);
            if current_origin.as_deref() != Some(inst.origin.as_str()) {
                // Re-attach to the target instance's isolated partition; if live OS attachment
                // is unavailable yet, detach any stale-origin backend so cookies never cross.
                if host.attach(slot, &cfg).is_err() {
                    host.detach(slot);
                } else {
                    let _ = host.sync_theme_preference(self.theme_sync.preference());
                }
            } else if host.is_attached() {
                let _ = host.backend_mut().navigate(&active_url);
            }
        }
    }

    pub fn open_add_instance_dialog(&mut self) {
        self.dismiss_popovers();
        self.add_address_input.clear();
        self.add_label_input.clear();
        self.dialog_error = None;
        self.instance_dialog = Some(InstanceDialogMode::Add);
    }

    pub fn submit_add_instance(&mut self) -> bool {
        let raw_addr = self.add_address_input.text.trim().to_owned();
        let raw_label = self.add_label_input.text.trim().to_owned();
        let label = if raw_label.is_empty() {
            None
        } else {
            Some(raw_label.as_str())
        };
        let res = self.registry.add_instance(
            &raw_addr,
            label,
            InstanceConnectionStatus::NeedsSignin,
            true,
            now_millis(),
            NormalizeOriginOptions {
                allow_dev_http: self.allow_dev_http,
            },
        );
        match res {
            Ok(inst) => {
                if let Ok(tm) = InstanceTabManager::new(&inst.origin, self.allow_dev_http, None) {
                    self.tab_managers.insert(inst.instance_id.clone(), tm);
                }
                self.reset_workspace_local_state();
                self.instance_dialog = None;
                self.dialog_error = None;
                self.settings_notice = Some(format!(
                    "Added {} ({}). Sign in to connect. Existing AI app access unchanged.",
                    inst.label,
                    inst.host()
                ));
                self.sync_active_webview(None);
                self.persist_registry();
                self.refresh_tray();
                true
            }
            Err(err) => {
                self.dialog_error = Some(err.to_string());
                false
            }
        }
    }

    pub fn confirm_sign_out_instance(&mut self, instance_id: &str) -> bool {
        if self.folder_count_for_instance(instance_id) > 0
            && self.defer_until_scanned(DeferredAction::SignOut(instance_id.to_owned()))
        {
            return false;
        }
        self.sign_out_scanned(instance_id)
    }

    pub(crate) fn sign_out_scanned(&mut self, instance_id: &str) -> bool {
        let pending = self.pending_changes_for_instance(instance_id);
        let target_partition = self
            .registry
            .get_by_id(instance_id)
            .map(|inst| inst.partition(self.allow_dev_http));
        match self
            .registry
            .sign_out_instance(instance_id, pending, now_millis())
        {
            Ok(()) => {
                let _ = self.credentials.delete_session_token(instance_id);
                if self.presenter.as_ref().is_some_and(|p| {
                    self.registry
                        .get_by_id(instance_id)
                        .is_some_and(|i| i.origin == p.instance_origin())
                }) {
                    self.close_presenter();
                }
                if self.registry.active_instance_id.as_deref() == Some(instance_id) {
                    self.reset_workspace_local_state();
                }
                if let Some(partition) = target_partition {
                    let _ = self
                        .webview_host
                        .backend_mut()
                        .clear_partition_for_origin(&partition);
                    let _ = self
                        .secondary_webview_host
                        .backend_mut()
                        .clear_partition_for_origin(&partition);
                    let _ = self
                        .presenter_webview_host
                        .backend_mut()
                        .clear_partition_for_origin(&partition);
                }
                self.set_instance_folders_paused(instance_id, true);
                self.forget_feed(instance_id);
                self.instance_dialog = None;
                self.dialog_error = None;
                self.settings_notice =
                    Some("Signed out of instance. Other instances stay connected.".into());
                self.persist_registry();
                true
            }
            Err(err) => {
                self.dialog_error = Some(err.to_string());
                false
            }
        }
    }

    pub fn confirm_remove_instance(&mut self, instance_id: &str) -> bool {
        if self.folder_count_for_instance(instance_id) > 0
            && self.defer_until_scanned(DeferredAction::Remove(instance_id.to_owned()))
        {
            return false;
        }
        self.remove_scanned(instance_id)
    }

    pub(crate) fn remove_scanned(&mut self, instance_id: &str) -> bool {
        let pending = self.pending_changes_for_instance(instance_id);
        let was_primary_active = self.registry.active_instance_id.as_deref() == Some(instance_id);
        let was_secondary_active = self.secondary_instance_id.as_deref() == Some(instance_id);
        match self.registry.remove_instance(instance_id, pending) {
            Ok(removed) => {
                let removed_partition = removed.partition(self.allow_dev_http);
                if was_primary_active {
                    self.reset_workspace_local_state();
                }
                let _ = self.credentials.delete_session_token(instance_id);
                // Purge strictly the removed instance's isolated partition so removing an
                // inactive instance never wipes the active workspace's session cookies.
                let _ = self
                    .webview_host
                    .backend_mut()
                    .clear_partition_for_origin(&removed_partition);
                let _ = self
                    .secondary_webview_host
                    .backend_mut()
                    .clear_partition_for_origin(&removed_partition);
                let _ = self
                    .presenter_webview_host
                    .backend_mut()
                    .clear_partition_for_origin(&removed_partition);
                self.tab_managers.remove(instance_id);
                self.forget_feed(instance_id);
                if let Err(err) = self.folder_sync.remove_for_origin(&removed.origin) {
                    self.folder_error = Some(err);
                }
                self.folders.retain(|f| f.instance_id != instance_id);
                self.watch_folders();
                if was_secondary_active {
                    self.secondary_instance_id = self.registry.active_instance_id.clone();
                }
                self.instance_dialog = None;
                self.dialog_error = None;
                if self.registry.instances.is_empty() {
                    self.webview_host.detach(&mut self.webview);
                    self.secondary_webview_host
                        .detach(&mut self.secondary_webview);
                    self.screen = DesktopScreen::SignIn;
                } else {
                    if was_primary_active {
                        self.sync_active_webview(None);
                    }
                    if was_secondary_active {
                        self.sync_active_webview(Some(SECONDARY_WINDOW_KEY));
                    }
                }
                self.settings_notice = Some(format!(
                    "Removed {} ({}). Local files and remote content stay intact.",
                    removed.label,
                    removed.host()
                ));
                self.persist_registry();
                true
            }
            Err(err) => {
                self.dialog_error = Some(err.to_string());
                false
            }
        }
    }

    pub fn reconnect_instance(&mut self, instance_id: &str) {
        if self
            .registry
            .update_status(
                instance_id,
                InstanceConnectionStatus::Connected,
                now_millis(),
            )
            .is_ok()
        {
            self.set_instance_folders_paused(instance_id, false);
            self.instance_dialog = None;
            self.dialog_error = None;
            self.settings_notice = Some("Instance reconnected.".into());
            self.persist_registry();
        }
    }

    pub fn toggle_connector_grant(&mut self, connector_id: &str, instance_id: &str) {
        let Some(inst) = self.registry.get_by_id(instance_id) else {
            return;
        };
        if inst.status != InstanceConnectionStatus::Connected {
            return;
        }
        let mut current = self
            .registry
            .connector_grants
            .get(connector_id)
            .cloned()
            .unwrap_or_default();
        if let Some(pos) = current.iter().position(|id| id == instance_id) {
            current.remove(pos);
        } else {
            current.push(instance_id.to_owned());
        }
        if self
            .registry
            .set_connector_grants(connector_id, &current)
            .is_ok()
        {
            self.persist_registry();
        }
    }

    pub fn activate_tab(&mut self, window_key: Option<&str>, tab_id: &str) {
        self.dismiss_popovers();
        self.screen = DesktopScreen::Workspace;
        if let Some(tm) = self.tabs_for_window_mut(window_key)
            && tm.activate_tab(tab_id)
        {
            self.sync_active_webview(window_key);
        }
    }

    pub fn close_tab(&mut self, window_key: Option<&str>, tab_id: &str) {
        if let Some(tm) = self.tabs_for_window(window_key)
            && let QuitGuardDecision::Prompt(dirty) = tm.request_quit(Some(tab_id))
        {
            self.quit_prompt = Some((QuitPromptKind::CloseTab, dirty));
            return;
        }
        if let Some(tm) = self.tabs_for_window_mut(window_key)
            && tm.close_tab(tab_id)
        {
            self.sync_active_webview(window_key);
        }
    }

    pub fn navigate_history(&mut self, window_key: Option<&str>, forward: bool) {
        if let Some(tm) = self.tabs_for_window_mut(window_key)
            && tm.navigate_history(forward)
        {
            self.sync_active_webview(window_key);
        }
    }

    pub fn all_dirty_tabs(&self) -> Vec<DesktopTab> {
        let mut out = Vec::new();
        for tm in self.tab_managers.values() {
            if let QuitGuardDecision::Prompt(mut dirty) = tm.request_quit(None) {
                out.append(&mut dirty);
            }
        }
        out
    }

    pub fn open_quick_open(&mut self) {
        self.dismiss_popovers();
        self.close_find();
        self.quick_open = !self.quick_open;
        if self.quick_open {
            self.quick_open_query.clear();
            self.quick_open_selected = 0;
        }
    }

    pub fn toggle_find_bar(&mut self) {
        self.dismiss_popovers();
        self.quick_open = false;
        if self.find_open {
            self.close_find();
        } else {
            self.find_open = true;
            self.recompute_find_matches();
        }
    }

    pub fn step_find_match(&mut self, forward: bool) {
        if forward {
            self.find_next();
        } else {
            self.find_prev();
        }
    }

    pub fn quick_open_items(&self, window_key: Option<&str>) -> Vec<QuickOpenEntry> {
        let mut items = Vec::new();
        if let Some(tm) = self.tabs_for_window(window_key) {
            for tab in tm.tabs() {
                items.push(QuickOpenEntry {
                    id: format!("tab:{}", tab.id),
                    kind: QuickOpenKind::Tab,
                    title: tab.title.clone(),
                    subtitle: tab.url.clone(),
                    badge: if tab.dirty {
                        Some("Unsaved".into())
                    } else if tab.pinned {
                        Some("Home".into())
                    } else {
                        None
                    },
                });
            }
        }
        let active_id = self.window_instance_id(window_key);
        for inst in &self.registry.instances {
            let is_current = Some(inst.instance_id.as_str()) == active_id;
            items.push(QuickOpenEntry {
                id: format!("inst:switch:{}", inst.instance_id),
                kind: QuickOpenKind::Instance,
                title: format!("Switch to {}", inst.label),
                subtitle: inst.host(),
                badge: if is_current {
                    Some("Current".into())
                } else {
                    Some(inst.status.label().into())
                },
            });
            items.push(QuickOpenEntry {
                id: format!("inst:window:{}", inst.instance_id),
                kind: QuickOpenKind::Instance,
                title: format!("Open {} in new window", inst.host()),
                subtitle: inst.origin.clone(),
                badge: Some("Window".into()),
            });
        }
        for folder in &self.folders {
            items.push(QuickOpenEntry {
                id: format!("folder:{}", folder.folder_id),
                kind: QuickOpenKind::Folder,
                title: folder.display_name.clone(),
                subtitle: format!("{} · {}", folder.instance_host, folder.root_path),
                badge: Some(if folder.paused {
                    "Paused".into()
                } else {
                    "Synced".into()
                }),
            });
        }
        items.push(QuickOpenEntry {
            id: "cmd:add-instance".into(),
            kind: QuickOpenKind::Command,
            title: "Add instance…".into(),
            subtitle: "Connect another Open Artifacts workspace".into(),
            badge: None,
        });
        items.push(QuickOpenEntry {
            id: "cmd:settings".into(),
            kind: QuickOpenKind::Command,
            title: "Manage instances & Settings".into(),
            subtitle: "Instances, AI apps, Synced folders".into(),
            badge: Some("⌘,".into()),
        });

        let query = self.quick_open_query.text.trim().to_ascii_lowercase();
        if query.is_empty() {
            items
        } else {
            items
                .into_iter()
                .filter(|item| {
                    item.title.to_ascii_lowercase().contains(&query)
                        || item.subtitle.to_ascii_lowercase().contains(&query)
                })
                .collect()
        }
    }

    pub fn select_quick_open_item(&mut self, item_id: &str, window_key: Option<&str>, tx: &mut Tx) {
        self.quick_open = false;
        if let Some(tab_id) = item_id.strip_prefix("tab:") {
            self.activate_tab(window_key, tab_id);
        } else if let Some(inst_id) = item_id.strip_prefix("inst:switch:") {
            self.switch_instance(inst_id);
        } else if let Some(inst_id) = item_id.strip_prefix("inst:window:") {
            self.open_instance_in_secondary_window(inst_id, tx);
        } else if item_id == "cmd:add-instance" {
            self.open_add_instance_dialog();
        } else if item_id == "cmd:settings" || item_id.starts_with("folder:") {
            self.screen = DesktopScreen::Settings;
            self.settings_section = if item_id.starts_with("folder:") {
                SettingsSection::SyncedFolders
            } else {
                SettingsSection::Instances
            };
        }
    }

    /// Dispatches the first valid `open-artifacts://` deep link found in process launch `args`
    /// (covering cold-start OS protocol activation on Linux, macOS, and Windows).
    pub fn dispatch_launch_deep_link<I, S>(&mut self, args: I) -> bool
    where
        I: IntoIterator<Item = S>,
        S: AsRef<str>,
    {
        let Some(url) =
            crate::single_instance::extract_deep_link_from_args(args, self.allow_dev_http)
        else {
            return false;
        };
        self.handle_deep_link(&url)
    }

    pub fn handle_deep_link(&mut self, raw_url: &str) -> bool {
        let Some(parsed) =
            parse_open_artifacts_deep_link_with_options(raw_url, self.allow_dev_http)
        else {
            return false;
        };
        // Never retain raw single-use `code=` / `token=` / `state=` secrets in diagnostics.
        self.last_deep_link = Some(redact_deep_link_for_diagnostics(raw_url));
        match parsed {
            DeepLinkTarget::Artifact { id } => {
                if let Some(inst) = self.active_instance().cloned() {
                    let target_url = format!("{}/a/{id}", inst.origin);
                    if let Some(tm) = self.tab_managers.get_mut(&inst.instance_id) {
                        let _ = tm.open_tab(&target_url, Some(&format!("Artifact {id}")));
                    }
                    self.screen = DesktopScreen::Workspace;
                    self.sync_active_webview(None);
                    self.status_line = format!("Opened deep link artifact {id}");
                }
                true
            }
            DeepLinkTarget::AuthCallback { raw_url, .. } => {
                self.complete_auth_deep_link(&raw_url, now_millis()).is_ok()
            }
            DeepLinkTarget::Handoff(link) => match self.handle_onboarding_handoff(link) {
                HandoffOutcome::OpenedExistingWorkspace => true,
                HandoffOutcome::AwaitingOriginConfirmation { origin } => {
                    let dialog = Arc::clone(&self.handoff_confirm_dialog);
                    if dialog.confirm_handoff_origin(&origin) {
                        match self.confirm_pending_handoff() {
                            Ok(verified_link) => {
                                crate::desktop::spawn_handoff_redemption(self, verified_link);
                                true
                            }
                            Err(_) => false,
                        }
                    } else {
                        self.reject_pending_handoff();
                        false
                    }
                }
                HandoffOutcome::ReadyToRedeem(verified_link) => {
                    crate::desktop::spawn_handoff_redemption(self, verified_link);
                    true
                }
                HandoffOutcome::Rejected(_) => false,
            },
            DeepLinkTarget::Notification { instance, url } => {
                self.open_notification(&instance, &url)
            }
            DeepLinkTarget::Focus => {
                // Parameterless return/focus link from browser sign-in completion.
                // Never alters the active screen or workspace navigation.
                true
            }
            DeepLinkTarget::Settings => {
                self.screen = DesktopScreen::Settings;
                true
            }
        }
    }

    /// Returns `true` when `origin` matches an already-enrolled instance on this computer.
    pub fn is_trusted_handoff_origin(&self, origin: &str) -> bool {
        let opts = NormalizeOriginOptions {
            allow_dev_http: self.allow_dev_http,
        };
        self.registry.get_by_origin(origin, opts).is_some()
    }

    /// Returns the currently active signed-in (`Connected`) instance, if any.
    pub fn connected_active_instance(&self) -> Option<&InstanceRecord> {
        self.active_instance()
            .filter(|inst| inst.status == InstanceConnectionStatus::Connected)
    }

    /// Evaluates a validated `open-artifacts://handoff?origin=...&code=...` onboarding link
    /// (`#5851` / `#5898`), enforcing replay protection, anti-hijack for active workspaces,
    /// and explicit user confirmation for unrecognized origins.
    pub fn handle_onboarding_handoff(&mut self, link: DesktopHandoffLink) -> HandoffOutcome {
        if self.consumed_handoff_codes.contains(&link.code) {
            self.signin_error = Some(AuthError::Replayed.user_message().into());
            return HandoffOutcome::Rejected(AuthError::Replayed);
        }
        if let Some(active) = self.connected_active_instance().cloned() {
            if active.origin == link.origin {
                self.dismiss_all_overlays();
                self.screen = DesktopScreen::Workspace;
                self.status_line = format!("Opened workspace {}", active.host());
                return HandoffOutcome::OpenedExistingWorkspace;
            }
            // Fail closed: NEVER silently switch or overwrite an active signed-in workspace.
            self.signin_error = Some(AuthError::HandoffBlocked.user_message().into());
            self.settings_notice = Some(AuthError::HandoffBlocked.user_message().into());
            self.status_line = "Blocked handoff link for another workspace".into();
            return HandoffOutcome::Rejected(AuthError::HandoffBlocked);
        }

        if !self.is_trusted_handoff_origin(&link.origin) {
            self.dismiss_popovers();
            let origin = link.origin.clone();
            self.pending_handoff = Some(PendingHandoffConfirmation {
                link,
                trusted: false,
            });
            self.signin_error = None;
            self.screen = DesktopScreen::SignIn;
            self.status_line = format!("Confirm sign-in to {origin}");
            return HandoffOutcome::AwaitingOriginConfirmation { origin };
        }

        self.consumed_handoff_codes.mark_consumed(&link.code);
        self.pending_handoff = None;
        self.signin_error = None;
        self.status_line = format!("Connecting to {}...", link.origin);
        HandoffOutcome::ReadyToRedeem(link)
    }

    /// Explicitly confirms a pending untrusted-origin handoff dialog, consuming the single-use
    /// handoff code so it can be redeemed once via `POST /auth/desktop/token`.
    pub fn confirm_pending_handoff(&mut self) -> Result<DesktopHandoffLink, AuthError> {
        let Some(pending) = self.pending_handoff.take() else {
            return Err(AuthError::InvalidHandoff);
        };
        if self.consumed_handoff_codes.contains(&pending.link.code) {
            self.signin_error = Some(AuthError::Replayed.user_message().into());
            return Err(AuthError::Replayed);
        }
        if let Some(active) = self.connected_active_instance()
            && active.origin != pending.link.origin
        {
            self.signin_error = Some(AuthError::HandoffBlocked.user_message().into());
            return Err(AuthError::HandoffBlocked);
        }
        self.consumed_handoff_codes
            .mark_consumed(&pending.link.code);
        self.signin_error = None;
        self.status_line = format!("Connecting to {}...", pending.link.origin);
        Ok(pending.link)
    }

    /// Cancels an untrusted-origin handoff confirmation without consuming or redeeming it.
    pub fn reject_pending_handoff(&mut self) {
        self.pending_handoff = None;
        self.status_line = "Cancelled workspace handoff".into();
    }

    /// Commits a redeemed `open-artifacts://handoff` session into the OS keychain and transitions
    /// cleanly onto the 3-step Desktop-first onboarding screen (`#5851` / `#5898`).
    pub fn finish_handoff_exchange(
        &mut self,
        exchange: TokenExchangeResult,
    ) -> Result<String, String> {
        let origin = exchange.instance_origin.clone();
        let instance_id = self.finish_signin_exchange(exchange)?;
        self.onboarding_origin = Some(origin);
        self.onboarding_step = OnboardingStep::ConnectAiApps;
        self.onboarding_starter_copied = false;
        self.screen = DesktopScreen::Onboarding;
        self.status_line = "Connected workspace. Finish setting up Desktop.".into();
        Ok(instance_id)
    }

    /// Starts a single-use browser sign-in handoff pinned to `origin` and `redirect_uri`.
    pub fn start_signin_handoff(
        &mut self,
        origin: &str,
        redirect_uri: &str,
        target_instance_id: Option<String>,
        now_ms: u64,
    ) -> Result<AuthHandoff, AuthError> {
        let handoff = create_auth_handoff(
            origin,
            redirect_uri,
            self.allow_dev_http,
            now_ms,
            DEFAULT_AUTH_TTL_MS,
        )?;
        if let Some(prev_cancel) = self.pending_auth_cancel.take() {
            prev_cancel.cancel();
        }
        self.signin_error = None;
        self.signin_waiting_origin = Some(handoff.instance_origin.clone());
        self.pending_auth = Some(PendingAuthSession {
            handoff: handoff.clone(),
            target_instance_id,
            allow_dev_http: self.allow_dev_http,
        });
        self.status_line = format!("Opened browser sign-in for {}", handoff.instance_origin);
        Ok(handoff)
    }

    /// Cancels an active pending sign-in handoff cleanly, tearing down any live loopback listener.
    pub fn cancel_pending_signin(&mut self) {
        if let Some(cancel) = self.pending_auth_cancel.take() {
            cancel.cancel();
        }
        self.pending_auth = None;
        self.signin_waiting_origin = None;
        self.signin_error = None;
        self.status_line = "Sign-in cancelled".into();
    }

    /// Applies an asynchronous `LoopbackOAuthServer` outcome on the UI thread ONLY if the
    /// completed `handoff_state` still matches the currently active `pending_auth` session.
    /// Prevents cancelled or superseded loopback servers from clobbering newer sign-in state.
    pub fn apply_loopback_auth_outcome(
        &mut self,
        handoff_state: &str,
        outcome: Result<VerifiedAuthCode, AuthError>,
    ) -> bool {
        let is_current = self
            .pending_auth
            .as_ref()
            .is_some_and(|pending| pending.handoff.state == handoff_state);
        if !is_current {
            self.consumed_auth_states.mark_consumed(handoff_state);
            return false;
        }
        self.pending_auth_cancel = None;
        match outcome {
            Ok(verified) => {
                self.consumed_auth_states.mark_consumed(handoff_state);
                self.pending_auth = None;
                self.signin_waiting_origin = None;
                self.signin_error = None;
                self.last_verified_auth = Some(verified.clone());
                self.status_line =
                    format!("Verified browser sign-in for {}", verified.instance_origin);
                true
            }
            Err(err) => {
                if !matches!(
                    err,
                    AuthError::InvalidCallback
                        | AuthError::StateMismatch
                        | AuthError::OriginMismatch { .. }
                ) {
                    self.consumed_auth_states.mark_consumed(handoff_state);
                }
                self.pending_auth = None;
                self.signin_waiting_origin = None;
                if !matches!(err, AuthError::Cancelled) {
                    self.signin_error = Some(err.user_message().into());
                }
                false
            }
        }
    }

    /// Validates an inbound `open-artifacts://auth/callback?...` deep link strictly against
    /// the active single-use `pending_auth` session (state, expiry, replay, and origin binding).
    /// Never silently switches screens or overwrites arbitrary origins.
    pub fn complete_auth_deep_link(
        &mut self,
        raw_url: &str,
        now_ms: u64,
    ) -> Result<VerifiedAuthCode, AuthError> {
        let Some(pending) = self.pending_auth.clone() else {
            self.signin_error = Some(AuthError::NoPendingSignIn.user_message().into());
            return Err(AuthError::NoPendingSignIn);
        };
        let res = complete_auth_callback(
            &pending.handoff,
            raw_url,
            None,
            now_ms,
            pending.allow_dev_http,
            &mut self.consumed_auth_states,
        );
        match res {
            Ok(verified) => {
                if let Some(cancel) = self.pending_auth_cancel.take() {
                    cancel.cancel();
                }
                self.pending_auth = None;
                self.signin_waiting_origin = None;
                self.signin_error = None;
                self.last_verified_auth = Some(verified.clone());
                self.status_line =
                    format!("Verified browser sign-in for {}", verified.instance_origin);
                Ok(verified)
            }
            Err(
                err @ (AuthError::InvalidCallback
                | AuthError::StateMismatch
                | AuthError::OriginMismatch { .. }),
            ) => {
                // Keep the pending session intact: `InvalidCallback`, `StateMismatch`, and
                // `OriginMismatch` all fire before state is verified/consumed, so forged or
                // mismatched deep links MUST NOT DoS or hijack an active sign-in.
                self.signin_error = Some(err.user_message().into());
                Err(err)
            }
            Err(err) => {
                if let Some(cancel) = self.pending_auth_cancel.take() {
                    cancel.cancel();
                }
                self.pending_auth = None;
                self.signin_waiting_origin = None;
                self.signin_error = Some(err.user_message().into());
                Err(err)
            }
        }
    }

    /// Persists a freshly exchanged desktop session token into the OS keychain (NEVER into
    /// `instances.json`), activates or adds the matching instance, and seeds any validated
    /// host-only web session cookie into the active webview partition.
    pub fn finish_signin_exchange(
        &mut self,
        exchange: TokenExchangeResult,
    ) -> Result<String, String> {
        let opts = NormalizeOriginOptions {
            allow_dev_http: self.allow_dev_http,
        };
        let existing_id = self
            .registry
            .get_by_origin(&exchange.instance_origin, opts)
            .map(|inst| inst.instance_id.clone());

        let instance_id = if let Some(id) = existing_id {
            self.credentials
                .write_session_token(&id, &exchange.session_token)
                .map_err(|e| e.user_message().to_owned())?;
            let _ =
                self.registry
                    .update_status(&id, InstanceConnectionStatus::Connected, now_millis());
            let _ = self.registry.switch_active(&id);
            id
        } else {
            let added = self
                .registry
                .add_instance(
                    &exchange.instance_origin,
                    None,
                    InstanceConnectionStatus::Connected,
                    true,
                    now_millis(),
                    opts,
                )
                .map_err(|e| e.to_string())?;
            if let Err(err) = self
                .credentials
                .write_session_token(&added.instance_id, &exchange.session_token)
            {
                let _ = self.registry.remove_instance(&added.instance_id, 0);
                return Err(err.user_message().to_owned());
            }
            if let Ok(tm) = InstanceTabManager::new(&added.origin, self.allow_dev_http, None) {
                self.tab_managers.insert(added.instance_id.clone(), tm);
            }
            added.instance_id
        };

        // A signed-in instance's folders are polled again.
        self.watch_folders();

        if let Some(cancel) = self.pending_auth_cancel.take() {
            cancel.cancel();
        }
        self.pending_auth = None;
        self.signin_waiting_origin = None;
        self.signin_error = None;
        self.reset_workspace_local_state();
        self.switching_workspace = false;
        self.screen = DesktopScreen::Workspace;
        // Switch and bind the active webview to the signed-in instance's isolated partition
        // BEFORE setting any session cookie, and verify the attached origin matches strictly.
        self.sync_active_webview(None);
        if let Some(cookie) = &exchange.web_session_cookie {
            let attached_origin = self
                .webview_host
                .backend()
                .policy_snapshot()
                .map(|snap| snap.instance_origin);
            if attached_origin.as_deref() == Some(exchange.instance_origin.as_str()) {
                let _ = self.webview_host.backend_mut().set_session_cookie(cookie);
            }
        }
        self.persist_registry();
        self.status_line = format!("Signed in to {}", exchange.instance_origin);
        Ok(instance_id)
    }

    pub fn submit_signin_workspace(&mut self) -> bool {
        let raw = self.signin_input.text.trim().to_owned();
        let candidate = if !raw.contains('.') && !raw.contains("://") && !raw.is_empty() {
            format!("https://{raw}.open-artifacts.app")
        } else {
            raw
        };
        match validate_canonical_instance_origin(
            &candidate,
            ValidateCanonicalOriginOptions {
                allow_dev_http: self.allow_dev_http,
                allow_bare_host: true,
            },
        ) {
            Ok(origin) => {
                let redirect_uri = format!("{DEEP_LINK_SCHEME}://auth/callback");
                let existing = self
                    .registry
                    .get_by_origin(
                        &origin,
                        NormalizeOriginOptions {
                            allow_dev_http: self.allow_dev_http,
                        },
                    )
                    .map(|i| i.instance_id.clone());
                match self.start_signin_handoff(&origin, &redirect_uri, existing, now_millis()) {
                    Ok(_) => true,
                    Err(err) => {
                        self.signin_error = Some(err.user_message().into());
                        false
                    }
                }
            }
            Err(err) => {
                self.signin_error = Some(err.0);
                false
            }
        }
    }

    pub fn apply_bus_probe(&mut self, status: BusDaemonStatus) {
        if status.reachable {
            self.bus_supervisor.state = BusRuntimeState::Running;
            self.bus_supervisor.pid = status.pid;
            self.bus_supervisor.last_error = None;
        } else {
            self.bus_supervisor.state = BusRuntimeState::Error;
            self.bus_supervisor.last_error = status.error.clone();
        }
        self.bus_status = status;
        self.refresh_local_stdio_status();
        self.refresh_tray();
    }

    /// Step 2 of onboarding; asks the workspace whether import is enabled.
    pub fn show_import_step(&mut self) {
        self.onboarding_step = OnboardingStep::ImportMemories;
        crate::desktop::refresh_memory_flags(self);
    }

    pub fn open_memory_import(&mut self) {
        if !self.memory.flags.context_bootstrap {
            return;
        }
        self.screen = DesktopScreen::MemoryImport;
        self.memory_days_open = false;
        crate::desktop::load_memory_sources(self);
    }

    /// `Skip`: back to the workspace's home tab.
    pub fn leave_memory_import(&mut self) {
        self.screen = DesktopScreen::Workspace;
        self.sync_active_webview(None);
    }

    fn reset_workspace_local_state(&mut self) {
        self.memory.reset();
        self.local_stdio = LocalStdioRelayStatus::None;
        self.workspace_ready = false;
        self.presenter_queued = false;
        self.close_presenter();
        self.folder_details = None;
        self.folder_stop_confirm = None;
        if self.screen == DesktopScreen::MemoryImport {
            self.screen = DesktopScreen::Workspace;
        }
    }

    /// Origin and keychain token of the active workspace. Token loss drops the import.
    pub fn memory_session(&mut self) -> Option<MemorySession> {
        let session = self.connected_active_instance().and_then(|inst| {
            let token = self
                .credentials
                .read_session_token(&inst.instance_id)
                .ok()??;
            Some(MemorySession {
                origin: inst.origin.clone(),
                token,
            })
        });
        if session.is_none() {
            self.memory.reset();
            self.memory.notice = Some(("Sign in to a workspace first.".into(), true));
        }
        session
    }

    /// Re-reads the connector registry `oa-bus` owns. Never launches a connector.
    pub fn refresh_local_stdio_status(&mut self) {
        self.local_stdio = match (&self.bus_home, self.connected_active_instance()) {
            (Some(home), Some(inst)) => read_local_stdio_registry(
                home,
                &inst.origin,
                self.bus_supervisor.state == BusRuntimeState::Running,
            ),
            _ => LocalStdioRelayStatus::None,
        };
    }

    /// Opens a workspace Memory page (`/memory`, `/memory/import`, `/memory/review`) in a tab.
    pub fn open_memory_page(&mut self, path: &str) {
        let Some(origin) = self.active_instance().map(|i| i.origin.clone()) else {
            return;
        };
        let Some(id) = self.registry.active_instance_id.clone() else {
            return;
        };
        if let Some(tabs) = self.tab_managers.get_mut(&id) {
            let _ = tabs.open_tab(&format!("{origin}{path}"), Some("Memory"));
        }
        self.screen = DesktopScreen::Workspace;
        self.sync_active_webview(None);
    }

    pub fn persist_registry(&self) {
        if let Some(store) = &self.registry_store {
            let _ = store.save(&self.registry);
        }
    }

    /// Configures named headless visual verification scenes (`--scene <name>`).
    pub fn apply_scene(&mut self, scene: &str) {
        match scene {
            "workspace-light" => {
                self.theme_override = Some(false);
                self.screen = DesktopScreen::Workspace;
                self.dismiss_all_overlays();
            }
            "workspace-dark" => {
                self.theme_override = Some(true);
                self.screen = DesktopScreen::Workspace;
                self.dismiss_all_overlays();
            }
            "switcher-light" => {
                self.theme_override = Some(false);
                self.screen = DesktopScreen::Workspace;
                self.dismiss_all_overlays();
                self.instance_menu_open = true;
            }
            "switcher-dark" => {
                self.theme_override = Some(true);
                self.screen = DesktopScreen::Workspace;
                self.dismiss_all_overlays();
                self.instance_menu_open = true;
            }
            "settings-instances" => {
                self.theme_override = Some(false);
                self.screen = DesktopScreen::Settings;
                self.settings_section = SettingsSection::Instances;
                self.dismiss_all_overlays();
            }
            "settings-dark" => {
                self.theme_override = Some(true);
                self.screen = DesktopScreen::Settings;
                self.settings_section = SettingsSection::Instances;
                self.dismiss_all_overlays();
            }
            "dialog-add" => {
                self.theme_override = Some(false);
                self.screen = DesktopScreen::Settings;
                self.settings_section = SettingsSection::Instances;
                self.open_add_instance_dialog();
                self.add_address_input
                    .replace_text("team.open-artifacts.app");
            }
            "dialog-remove-blocked" => {
                self.theme_override = Some(false);
                self.screen = DesktopScreen::Settings;
                self.settings_section = SettingsSection::Instances;
                if let Some(personal) = self.registry.instances.get(1) {
                    self.instance_dialog = Some(InstanceDialogMode::Remove {
                        instance_id: personal.instance_id.clone(),
                    });
                }
            }
            "quick-open" => {
                self.theme_override = Some(true);
                self.screen = DesktopScreen::Workspace;
                self.dismiss_all_overlays();
                self.quick_open = true;
            }
            "find-bar" => {
                self.theme_override = Some(false);
                self.screen = DesktopScreen::Workspace;
                self.dismiss_all_overlays();
                self.find_open = true;
                self.find_query.replace_text("open-artifacts.page");
                self.find_active_match = 2;
                self.find_total_matches = 7;
                self.find_counted = true;
            }
            "tab-overflow" => {
                self.theme_override = Some(false);
                self.screen = DesktopScreen::Workspace;
                self.dismiss_all_overlays();
                if let Some(hq_id) = self.registry.active_instance_id.clone()
                    && let Some(tm) = self.tab_managers.get_mut(&hq_id)
                {
                    let extra = [
                        (
                            "https://hq.open-artifacts.app/a/security-audit",
                            "Security Audit",
                        ),
                        (
                            "https://hq.open-artifacts.app/a/bus-protocol",
                            "Bus Protocol v1",
                        ),
                        (
                            "https://hq.open-artifacts.app/a/sync-engine",
                            "Local Sync Engine",
                        ),
                        (
                            "https://hq.open-artifacts.app/a/release-notes",
                            "Release Notes",
                        ),
                    ];
                    for (url, title) in extra {
                        let _ = tm.open_tab(url, Some(title));
                    }
                }
                self.overflow_open = true;
            }
            _ if scene.starts_with("synced-folders") => self.apply_folder_scene(scene),
            "switch-light"
            | "switch-dark"
            | "switch-waiting-light"
            | "switch-waiting-dark"
            | "switch-error-light"
            | "switch-error-dark" => {
                self.theme_override = Some(scene.ends_with("-dark"));
                self.dismiss_all_overlays();
                self.switch_workspace();
                if scene.starts_with("switch-waiting") {
                    self.signin_input.replace_text("acme");
                    self.signin_waiting_origin = Some("https://acme.open-artifacts.app".into());
                } else if scene.starts_with("switch-error") {
                    self.signin_input.replace_text("acme");
                    self.signin_error = Some(
                        "Sign-in timed out. Start a new sign-in to connect this workspace.".into(),
                    );
                }
            }
            "tabs-instances-empty-light" | "tabs-instances-empty-dark" => {
                self.apply_scene(if scene.ends_with("-dark") {
                    "tabs-instances-dark"
                } else {
                    "tabs-instances-light"
                });
                self.registry.instances.clear();
                self.registry.active_instance_id = None;
            }
            // `tabs-<section>-<light|dark>`: each Settings section in the tab frame.
            _ if scene.starts_with("tabs-") => {
                let dark = scene.ends_with("-dark");
                self.apply_folder_scene(if dark {
                    "synced-folders-dark"
                } else {
                    "synced-folders-light"
                });
                self.settings_section = match scene {
                    s if s.starts_with("tabs-instances") => SettingsSection::Instances,
                    s if s.starts_with("tabs-ai-apps") => SettingsSection::AiApps,
                    s if s.starts_with("tabs-synced-folders") => SettingsSection::SyncedFolders,
                    s if s.starts_with("tabs-updates") => SettingsSection::Updates,
                    s if s.starts_with("tabs-advanced") => SettingsSection::Advanced,
                    _ => SettingsSection::StartupAndTray,
                };
            }
            "quit-guard" => {
                self.theme_override = Some(false);
                self.screen = DesktopScreen::Workspace;
                self.dismiss_all_overlays();
                let dirty = self.all_dirty_tabs();
                self.quit_prompt = Some((QuitPromptKind::QuitApp, dirty));
            }
            "signin" => {
                self.theme_override = Some(false);
                self.screen = DesktopScreen::SignIn;
                self.dismiss_all_overlays();
                self.signin_input.replace_text("hq.open-artifacts.app");
            }
            "onboarding-handoff" => {
                self.theme_override = Some(false);
                self.dismiss_all_overlays();
                self.onboarding_origin = Some("https://hq.open-artifacts.app".into());
                self.onboarding_step = OnboardingStep::ConnectAiApps;
                self.onboarding_starter_copied = false;
                // Fresh Desktop first-run state (#5851): detected AI apps start in "Found" state.
                self.registry.connector_grants.clear();
                self.screen = DesktopScreen::Onboarding;
            }
            "onboarding-step-2" => {
                self.theme_override = Some(false);
                self.dismiss_all_overlays();
                self.onboarding_origin = Some("https://hq.open-artifacts.app".into());
                self.onboarding_step = OnboardingStep::ImportMemories;
                self.memory.flags.context_bootstrap = true;
                self.onboarding_starter_copied = false;
                self.screen = DesktopScreen::Onboarding;
            }
            "memory-start"
            | "memory-start-dark"
            | "memory-preview"
            | "memory-preview-dark"
            | "memory-scanning"
            | "memory-ready" => {
                self.theme_override = Some(scene.ends_with("-dark"));
                self.dismiss_all_overlays();
                self.memory = crate::memory_bootstrap::scene_import(scene);
                self.screen = DesktopScreen::MemoryImport;
            }
            "onboarding-step-3" => {
                self.theme_override = Some(false);
                self.dismiss_all_overlays();
                self.onboarding_origin = Some("https://hq.open-artifacts.app".into());
                self.onboarding_step = OnboardingStep::FirstPage;
                self.onboarding_starter_copied = false;
                self.screen = DesktopScreen::Onboarding;
            }
            "settings-appearance" => {
                self.theme_override = Some(false);
                self.theme_sync = ThemeSyncController::in_memory(ThemePreference::System);
                self.appearance = ColorScheme::System;
                self.screen = DesktopScreen::Settings;
                self.settings_section = SettingsSection::StartupAndTray;
                self.dismiss_all_overlays();
            }
            "settings-appearance-dark" => {
                self.theme_override = Some(true);
                self.theme_sync = ThemeSyncController::in_memory(ThemePreference::Dark);
                self.appearance = ColorScheme::Dark;
                self.screen = DesktopScreen::Settings;
                self.settings_section = SettingsSection::StartupAndTray;
                self.dismiss_all_overlays();
            }
            "settings-appearance-error" => {
                self.theme_override = Some(false);
                let mut sync = ThemeSyncController::in_memory(ThemePreference::System);
                sync.set_save_error_for_scene(ThemePreference::Dark);
                self.theme_sync = sync;
                self.appearance = ColorScheme::System;
                self.screen = DesktopScreen::Settings;
                self.settings_section = SettingsSection::StartupAndTray;
                self.dismiss_all_overlays();
            }
            "tray" => {
                self.theme_override = Some(false);
                self.screen = DesktopScreen::TrayPreview;
                self.dismiss_all_overlays();
            }
            "tab-failed" => {
                self.theme_override = Some(false);
                self.screen = DesktopScreen::Workspace;
                self.dismiss_all_overlays();
                if let Some(hq_id) = self.registry.active_instance_id.clone()
                    && let Some(tm) = self.tab_managers.get_mut(&hq_id)
                {
                    let active = tm.active_tab().id.clone();
                    tm.set_tab_load_failure(&active, Some("net::ERR_CONNECTION_REFUSED"));
                }
            }
            name if name.starts_with("updates-") || name.starts_with("update-card-") => {
                let theme = if name.ends_with("-dark") {
                    "dark"
                } else {
                    "light"
                };
                let card = name.starts_with("update-card-");
                self.apply_scene(&format!("tabs-updates-{theme}"));
                if card {
                    self.screen = DesktopScreen::Workspace;
                }
                let version = "0.680.0".to_owned();
                self.set_update_check(if name.contains("-available-") {
                    UpdateCheck::Available { version }
                } else if name.contains("-downloading-") {
                    UpdateCheck::Downloading {
                        version,
                        percent: 40,
                    }
                } else if name.contains("-verifying-") {
                    UpdateCheck::Verifying { version }
                } else if name.contains("-ready-") {
                    UpdateCheck::Ready { version }
                } else if name.contains("-install-error-") {
                    UpdateCheck::InstallFailed { version }
                } else {
                    UpdateCheck::DownloadFailed { version }
                });
                self.update_open = card;
            }
            name if name.starts_with("find-") && name != "find-bar" => {
                self.apply_scene("find-bar");
                self.theme_override = Some(name.ends_with("-dark"));
                self.find_counted = !name.starts_with("find-nocount-");
            }
            "update-ready" => {
                self.theme_override = Some(false);
                self.screen = DesktopScreen::Workspace;
                self.dismiss_all_overlays();
                self.update_state = UpdateBannerState::Ready {
                    version: "0.655.0".into(),
                };
            }
            "workspace-debug" => {
                self.theme_override = Some(false);
                self.screen = DesktopScreen::Workspace;
                self.dismiss_all_overlays();
                self.show_diagnostics = true;
            }
            _ => {}
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum DeepLinkTarget {
    Artifact {
        id: String,
    },
    AuthCallback {
        raw_url: String,
        state: String,
    },
    Handoff(DesktopHandoffLink),
    Focus,
    Settings,
    /// A Windows toast reports its click as a link.
    Notification {
        instance: String,
        url: String,
    },
}

/// Redacts all query parameter values (and strips fragments) from an `open-artifacts://` deep
/// link before storing it in diagnostic state, ensuring single-use handoff codes, OAuth codes,
/// state tokens, and secrets are never retained in `AppState::last_deep_link`.
pub fn redact_deep_link_for_diagnostics(raw_url: &str) -> String {
    let trimmed = raw_url.trim();
    let Ok(mut parsed) = url::Url::parse(trimmed) else {
        return format!("{DEEP_LINK_SCHEME}://<invalid>");
    };
    parsed.set_fragment(None);
    let keys: Vec<String> = parsed.query_pairs().map(|(k, _)| k.into_owned()).collect();
    if !keys.is_empty() {
        let mut qp = parsed.query_pairs_mut();
        qp.clear();
        for key in keys {
            qp.append_pair(&key, "<redacted>");
        }
    }
    parsed.to_string()
}

pub fn parse_open_artifacts_deep_link(raw: &str) -> Option<DeepLinkTarget> {
    parse_open_artifacts_deep_link_with_options(raw, false)
}

pub fn parse_open_artifacts_deep_link_with_options(
    raw: &str,
    allow_dev_http: bool,
) -> Option<DeepLinkTarget> {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.bytes().any(|b| b <= 0x1f || b == 0x7f) {
        return None;
    }
    let url = url::Url::parse(trimmed).ok()?;
    if !url.scheme().eq_ignore_ascii_case(DEEP_LINK_SCHEME) {
        return None;
    }
    let host = url.host_str()?.to_ascii_lowercase();
    let segments: Vec<&str> = url
        .path()
        .trim_matches('/')
        .split('/')
        .filter(|s| !s.is_empty())
        .collect();
    match host.as_str() {
        "a" | "artifact" | "open" => {
            if segments.len() == 1 && crate::origins::is_valid_opaque_id(segments[0]) {
                Some(DeepLinkTarget::Artifact {
                    id: segments[0].to_owned(),
                })
            } else {
                None
            }
        }
        "auth" if segments.as_slice() == ["callback"] => {
            let state = url
                .query_pairs()
                .find_map(|(k, v)| (k == "state").then(|| v.into_owned()))
                .filter(|s| !s.is_empty() && s.len() <= 128)?;
            Some(DeepLinkTarget::AuthCallback {
                raw_url: trimmed.to_owned(),
                state,
            })
        }
        "handoff" => parse_desktop_handoff_link(trimmed, allow_dev_http)
            .ok()
            .map(DeepLinkTarget::Handoff),
        "focus" => {
            if segments.is_empty()
                && url.query().is_none()
                && url.fragment().is_none()
                && url.port().is_none()
                && url.username().is_empty()
                && url.password().is_none()
            {
                Some(DeepLinkTarget::Focus)
            } else {
                None
            }
        }
        "settings" => Some(DeepLinkTarget::Settings),
        "notification" => {
            let click = rune_notify::click_from_url_with_scheme(trimmed, DEEP_LINK_SCHEME)?;
            Some(DeepLinkTarget::Notification {
                instance: click.get("instance")?.to_owned(),
                url: click.get("url")?.to_owned(),
            })
        }
        _ => None,
    }
}
