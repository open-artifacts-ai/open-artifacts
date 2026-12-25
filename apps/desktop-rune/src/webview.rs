//! Sandboxed Artifact & Workspace Native WebView Architecture.
//!
//! Open Artifacts renders untrusted HTML/JS/React/PDF artifacts inside an opaque
//! sandboxed origin (`*.open-artifacts.page`) framed by the signed-in workspace shell.
//!
//! This module defines the Rune <-> Native OS WebView contract:
//! - [`EmbeddedWebViewSlot`] wraps Rune's [`rune::NativeView`] (`El::native_view`) so Rune
//!   controls layout, rounded clipping, modal hiding, and occluder cutouts automatically.
//! - [`PartitionStorageSpec`] maps each canonical instance origin's `persist:oa-<hash>` to
//!   an isolated native OS webview storage container (`WKWebsiteDataStore(forIdentifier:)` on
//!   macOS, `CoreWebView2Environment` userDataFolder on Windows, `WebKitWebsiteDataManager` /
//!   WPE data dir on Linux).
//! - [`WorkspaceBridgeRequest`] enforces 1:1 parity with Electron's `workspace:request` IPC
//!   allowlist (`apps/desktop/src/main/workspace-ipc.ts`), strictly authorized ONLY for the
//!   top-level workspace document origin (never exposed inside `*.open-artifacts.page` subframes).
//! - [`guard_content_permission`] enforces fail-closed permissions (deny all except main-frame
//!   `fullscreen` and `clipboard-sanitized-write`).

use std::path::{Path, PathBuf};

use raw_window_handle::{HasDisplayHandle, HasWindowHandle, RawWindowHandle};
use rune::NativeView;
use serde::{Deserialize, Serialize};
use url::Url;

use crate::origins::{
    DesktopZone, NavigationDecision, NavigationInput, NormalizeOriginOptions,
    content_origins_from_csp, decide_navigation, normalize_instance_origin,
    partition_for_instance_origin, storage_uuid_for_origin,
};
use crate::theme::ThemePreference;

#[allow(dead_code)]
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum PlatformWebViewDriver {
    /// macOS: `WKWebView` attached into `NativeView` (`AppKitWindowHandle`) + `WKWebsiteDataStore(forIdentifier:)`.
    WkWebView,
    /// Windows: WebView2 (`ICoreWebView2CompositionController` via `NativeView::dcomp_visual()` or `Win32WindowHandle`).
    WebView2,
    /// Linux X11: WebKitGTK / WPE child window inside `NativeView`'s X11 `container_win` (`x11rb` + SHAPE).
    LinuxX11WebKit,
    /// Linux Wayland: WPE WebKit / same-connection renderer on `NativeView`'s synchronized `wl_subsurface`.
    LinuxWaylandWpe,
    /// Headless / automated verification driver (no OS display server required).
    Headless,
}

impl PlatformWebViewDriver {
    pub fn compile_target_default() -> Self {
        #[cfg(target_os = "macos")]
        {
            Self::WkWebView
        }
        #[cfg(target_os = "windows")]
        {
            Self::WebView2
        }
        #[cfg(all(unix, not(target_os = "macos")))]
        {
            Self::LinuxX11WebKit
        }
        #[cfg(not(any(target_os = "macos", target_os = "windows", unix)))]
        {
            Self::Headless
        }
    }

    pub fn display_name(self) -> &'static str {
        match self {
            Self::WkWebView => "macOS WKWebView (AppKit NativeView)",
            Self::WebView2 => "Windows WebView2 (DirectComposition / HWND)",
            Self::LinuxX11WebKit => "Linux WebKitGTK / WPE (X11 NativeView)",
            Self::LinuxWaylandWpe => "Linux WPE WebKit (Wayland wl_subsurface)",
            Self::Headless => "Headless Verification Host",
        }
    }
}

/// Platform-isolated persistent storage specification for one instance origin.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct PartitionStorageSpec {
    pub instance_origin: String,
    pub partition_id: String,
    pub storage_uuid: [u8; 16],
    pub data_dir: PathBuf,
    pub cache_dir: PathBuf,
}

impl PartitionStorageSpec {
    pub fn for_instance(
        app_data_root: &Path,
        instance_origin: &str,
        allow_dev_http: bool,
    ) -> Result<Self, String> {
        let opts = NormalizeOriginOptions { allow_dev_http };
        let normalized = normalize_instance_origin(instance_origin, opts).map_err(|e| e.0)?;
        let partition_id = partition_for_instance_origin(&normalized, opts).map_err(|e| e.0)?;
        let storage_uuid = storage_uuid_for_origin(&normalized, opts).map_err(|e| e.0)?;
        let dir_name = partition_id.replace(':', "_");
        let base = app_data_root.join("partitions").join(dir_name);
        Ok(Self {
            instance_origin: normalized,
            partition_id,
            storage_uuid,
            data_dir: base.join("data"),
            cache_dir: base.join("cache"),
        })
    }

    pub fn uuid_hyphenated(&self) -> String {
        let b = &self.storage_uuid;
        format!(
            "{:02x}{:02x}{:02x}{:02x}-{:02x}{:02x}-{:02x}{:02x}-{:02x}{:02x}-{:02x}{:02x}{:02x}{:02x}{:02x}{:02x}",
            b[0],
            b[1],
            b[2],
            b[3],
            b[4],
            b[5],
            b[6],
            b[7],
            b[8],
            b[9],
            b[10],
            b[11],
            b[12],
            b[13],
            b[14],
            b[15]
        )
    }
}

/// Permissions requested by a loaded web document.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ContentPermission {
    Fullscreen,
    ClipboardSanitizedWrite,
    Camera,
    Microphone,
    Geolocation,
    Notifications,
    Midi,
    Other,
}

/// Exact port of `guardContentPermissions` in `apps/desktop/src/main/electron-main.ts`.
/// Never inherits browser default grants; only `Fullscreen` and `ClipboardSanitizedWrite`
/// on the top-level signed-in workspace frame are allowed. Untrusted `*.open-artifacts.page`
/// subframes are always denied.
pub fn guard_content_permission(
    permission: ContentPermission,
    is_main_frame: bool,
    requesting_url: &str,
    workspace_origin: &str,
) -> bool {
    if !is_main_frame {
        return false;
    }
    if !matches!(
        permission,
        ContentPermission::Fullscreen | ContentPermission::ClipboardSanitizedWrite
    ) {
        return false;
    }
    let Ok(parsed) = Url::parse(requesting_url) else {
        return false;
    };
    parsed.origin().is_tuple() && parsed.origin().ascii_serialization() == workspace_origin
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum WorkspaceThemePreference {
    System,
    Light,
    Dark,
}

impl From<WorkspaceThemePreference> for ThemePreference {
    fn from(value: WorkspaceThemePreference) -> Self {
        match value {
            WorkspaceThemePreference::System => Self::System,
            WorkspaceThemePreference::Light => Self::Light,
            WorkspaceThemePreference::Dark => Self::Dark,
        }
    }
}

impl From<ThemePreference> for WorkspaceThemePreference {
    fn from(value: ThemePreference) -> Self {
        match value {
            ThemePreference::System => Self::System,
            ThemePreference::Light => Self::Light,
            ThemePreference::Dark => Self::Dark,
        }
    }
}

/// Outbound two-way theme sync state pushed from native Rune chrome into the embedded workspace.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceThemeSyncState {
    pub theme_preference: WorkspaceThemePreference,
    pub resolved_dark: bool,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum WorkspaceHistoryDirection {
    Back,
    Forward,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum WorkspaceHistorySource {
    Wheel,
    Key,
    IframeWheel,
    IframeKey,
}

/// Exact workspace-to-shell bridge message allowlist (`apps/desktop/src/main/workspace-ipc.ts`).
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "action", rename_all = "kebab-case", deny_unknown_fields)]
pub enum WorkspaceBridgeRequest {
    Authorize,
    State,
    NotificationStatus,
    NotificationTest,
    Agents,
    Settings,
    Folders {
        #[serde(rename = "folderId")]
        folder_id: Option<String>,
    },
    Pick,
    Theme {
        #[serde(alias = "themePreference")]
        preference: WorkspaceThemePreference,
    },
    ThemePreference,
    History {
        direction: WorkspaceHistoryDirection,
        source: Option<WorkspaceHistorySource>,
    },
    Tab {
        url: String,
        title: Option<String>,
    },
    Presenter {
        url: String,
    },
    OpenPresenter {
        url: String,
    },
    OpenExternal {
        url: String,
    },
    CopyLink {
        url: String,
    },
    WorkspaceReady,
}

const MAX_BRIDGE_URL_LEN: usize = 4096;
const MAX_BRIDGE_TITLE_LEN: usize = 256;
const MAX_BRIDGE_FOLDER_ID_LEN: usize = 64;

fn has_control_char(s: &str) -> bool {
    s.bytes().any(|b| b <= 0x1f || b == 0x7f)
}

/// The only links the page may hand to the OS browser or clipboard: `https`, no credentials.
pub fn https_url(raw: &str) -> Result<String, String> {
    if raw.is_empty() || raw.len() > MAX_BRIDGE_URL_LEN || has_control_char(raw) {
        return Err("Link must be 1..=4096 printable characters".into());
    }
    let parsed = Url::parse(raw).map_err(|_| "Invalid link")?;
    if parsed.scheme() != "https"
        || parsed.host_str().is_none_or(str::is_empty)
        || !parsed.username().is_empty()
        || parsed.password().is_some()
    {
        return Err("Only https links without credentials are allowed".into());
    }
    Ok(parsed.into())
}

fn is_id_char(b: u8) -> bool {
    b.is_ascii_alphanumeric() || b == b'_' || b == b'-'
}

/// A presenter window pinned to the active instance. The rules are `presenterUrl` in
/// `apps/desktop/src/main/page-commands.ts`, plus https outside dev loopback.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct PresenterWindowSpec {
    url: String,
    instance_origin: String,
}

impl PresenterWindowSpec {
    pub const KEY: &str = "presenter";
    pub const TITLE: &str = "Presenter";
    pub const SIZE: (f32, f32) = (1100.0, 760.0);
    pub const MIN_SIZE: (f32, f32) = (390.0, 540.0);

    pub fn new(
        source_url: &str,
        target_url: &str,
        instance_origin: &str,
        allow_dev_http: bool,
    ) -> Result<Self, &'static str> {
        const REFUSED: &str = "Presenter URL refused";
        if target_url.len() > MAX_BRIDGE_URL_LEN || has_control_char(target_url) {
            return Err(REFUSED);
        }
        let origin =
            normalize_instance_origin(instance_origin, NormalizeOriginOptions { allow_dev_http })
                .map_err(|_| REFUSED)?;
        let from = Url::parse(source_url).map_err(|_| REFUSED)?;
        let to = Url::parse(target_url).map_err(|_| REFUSED)?;
        let pinned = |u: &Url| u.origin().ascii_serialization() == origin;
        // `normalize_instance_origin` admits http only for dev loopback.
        if !pinned(&from)
            || !pinned(&to)
            || [&from, &to]
                .iter()
                .any(|u| !u.username().is_empty() || u.password().is_some())
            || to.query().is_some()
        {
            return Err(REFUSED);
        }
        let segments = |u: &Url| u.path().split('/').map(str::to_owned).collect::<Vec<_>>();
        let id_ok = |id: &str| !id.is_empty() && id.bytes().all(is_id_char);
        let version_ok = |v: &str| {
            !v.starts_with('0')
                && !v.is_empty()
                && v.bytes().all(|b| b.is_ascii_digit())
                && v.parse::<u64>().is_ok_and(|n| n <= 9_007_199_254_740_991)
        };
        let (from_path, to_path) = (segments(&from), segments(&to));
        let from_parts: Vec<&str> = from_path.iter().map(String::as_str).collect();
        let to_parts: Vec<&str> = to_path.iter().map(String::as_str).collect();
        let deck = match from_parts.as_slice() {
            ["", "a", id] | ["", "a", id, "full"] => *id,
            ["", "a", id, "v", v] if version_ok(v) => *id,
            _ => return Err(REFUSED),
        };
        let session_ok = to
            .fragment()
            .and_then(|f| f.strip_prefix("session="))
            .is_some_and(|s| (22..=128).contains(&s.len()) && s.bytes().all(is_id_char));
        match to_parts.as_slice() {
            ["", "a", id, "v", v, "presenter"]
                if *id == deck && id_ok(id) && version_ok(v) && session_ok =>
            {
                Ok(Self {
                    url: to.into(),
                    instance_origin: origin,
                })
            }
            _ => Err(REFUSED),
        }
    }

    pub fn url(&self) -> &str {
        &self.url
    }

    pub fn instance_origin(&self) -> &str {
        &self.instance_origin
    }
}

/// Verifies that an inbound JS-to-native bridge message came strictly from the main frame
/// of the pinned workspace origin (NEVER from an untrusted `*.open-artifacts.page` iframe).
pub fn authorize_workspace_bridge_sender(
    sender_url: &str,
    sender_is_main_frame: bool,
    expected_workspace_origin: &str,
) -> Result<(), &'static str> {
    if !sender_is_main_frame {
        return Err("Subframes are forbidden from accessing the workspace bridge");
    }
    let parsed = Url::parse(sender_url).map_err(|_| "Invalid sender URL")?;
    if !matches!(parsed.scheme(), "https" | "http") {
        return Err("Disallowed sender scheme");
    }
    if !parsed.username().is_empty() || parsed.password().is_some() {
        return Err("Credentials disallowed in sender URL");
    }
    if !parsed.origin().is_tuple()
        || parsed.origin().ascii_serialization() != expected_workspace_origin
    {
        return Err("Sender origin does not match pinned workspace origin");
    }
    Ok(())
}

/// Parses and authorizes a JSON bridge payload from a native OS webview (`WKScriptMessage` /
/// `WebMessageReceived` / WebKitGTK `script-message-received`).
pub fn handle_workspace_bridge_message(
    raw_json: &str,
    sender_url: &str,
    sender_is_main_frame: bool,
    expected_workspace_origin: &str,
) -> Result<WorkspaceBridgeRequest, String> {
    authorize_workspace_bridge_sender(sender_url, sender_is_main_frame, expected_workspace_origin)
        .map_err(str::to_owned)?;
    // Enforce strict object keys explicitly: serde's internally-tagged `deny_unknown_fields`
    // does not reject extra keys on unit enum variants.
    let value: serde_json::Value =
        serde_json::from_str(raw_json).map_err(|e| format!("Invalid bridge payload: {e}"))?;
    let Some(obj) = value.as_object() else {
        return Err("Bridge payload must be a JSON object".into());
    };
    let Some(action) = obj.get("action").and_then(serde_json::Value::as_str) else {
        return Err("Bridge payload missing action".into());
    };
    let allowed_keys: &[&str] = match action {
        "authorize"
        | "state"
        | "notification-status"
        | "notification-test"
        | "agents"
        | "settings"
        | "pick"
        | "theme-preference"
        | "workspace-ready" => &["action"],
        "folders" => &["action", "folderId"],
        "theme" => {
            if obj.contains_key("preference") && obj.contains_key("themePreference") {
                return Err(
                    "Bridge theme action must specify either 'preference' or 'themePreference', not both"
                        .into(),
                );
            }
            &["action", "preference", "themePreference"]
        }
        "history" => &["action", "direction", "source"],
        "tab" => &["action", "url", "title"],
        "presenter" | "open-presenter" | "open-external" | "copy-link" => &["action", "url"],
        _ => return Err(format!("Unknown bridge action: {action}")),
    };
    for key in obj.keys() {
        if !allowed_keys.contains(&key.as_str()) {
            return Err(format!(
                "Unexpected field '{key}' for bridge action '{action}'"
            ));
        }
    }
    let mut req: WorkspaceBridgeRequest =
        serde_json::from_value(value).map_err(|e| format!("Invalid bridge payload: {e}"))?;
    match &mut req {
        WorkspaceBridgeRequest::Folders { folder_id } => {
            if let Some(id) = folder_id.as_deref()
                && (id.is_empty() || id.len() > MAX_BRIDGE_FOLDER_ID_LEN || has_control_char(id))
            {
                return Err("Folder ID must be 1..=64 printable characters".into());
            }
        }
        WorkspaceBridgeRequest::Tab { url, title } => {
            if url.is_empty() || url.len() > MAX_BRIDGE_URL_LEN || has_control_char(url) {
                return Err("Tab URL must be 1..=4096 printable characters".into());
            }
            if let Some(t) = title.as_mut() {
                let trimmed = t.trim().to_owned();
                if trimmed.len() > MAX_BRIDGE_TITLE_LEN || has_control_char(&trimmed) {
                    return Err("Tab title must be <=256 printable characters".into());
                }
                *t = trimmed;
            }
            let base = Url::parse(expected_workspace_origin).map_err(|_| "Invalid base origin")?;
            let resolved = base.join(url).map_err(|_| "Invalid workspace tab URL")?;
            if !matches!(resolved.scheme(), "https" | "http")
                || !resolved.username().is_empty()
                || resolved.password().is_some()
                || !resolved.origin().is_tuple()
                || resolved.origin().ascii_serialization() != expected_workspace_origin
            {
                return Err("Tab URL must stay on the active workspace origin".into());
            }
        }
        WorkspaceBridgeRequest::OpenExternal { url } | WorkspaceBridgeRequest::CopyLink { url } => {
            *url = https_url(url)?;
        }
        WorkspaceBridgeRequest::Presenter { url }
        | WorkspaceBridgeRequest::OpenPresenter { url } => {
            if url.is_empty() || url.len() > MAX_BRIDGE_URL_LEN || has_control_char(url) {
                return Err("Presenter URL must be 1..=4096 printable characters".into());
            }
            let parsed = Url::parse(url).map_err(|_| "Invalid presenter URL")?;
            if !matches!(parsed.scheme(), "https" | "http")
                || !parsed.username().is_empty()
                || parsed.password().is_some()
                || !parsed.origin().is_tuple()
                || parsed.origin().ascii_serialization() != expected_workspace_origin
            {
                return Err("Presenter URL must be a valid HTTP(S) URL without credentials".into());
            }
        }
        _ => {}
    }
    Ok(req)
}

/// Snapshot of Rune's `NativeView` host handle state for live attachment and diagnostics.
#[allow(dead_code)]
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum NativeHostHandleKind {
    AppKit,
    Win32,
    Xlib,
    Wayland,
    UnavailableHeadless,
}

/// Wraps Rune's `NativeView` slot alongside its security policy and active load metadata.
#[derive(Clone)]
pub struct EmbeddedWebViewSlot {
    pub native_view: NativeView,
    pub driver: PlatformWebViewDriver,
    pub active_url: String,
    pub active_partition: String,
    pub active_storage_uuid: String,
    pub allowed_content_origins: Vec<String>,
    pub bridge_attached: bool,
    pub sandbox_iframe_origin: Option<String>,
    pub suppressed_by_overlay: bool,
    pub blocked_navigation_count: usize,
    pub last_policy_event: String,
}

impl EmbeddedWebViewSlot {
    pub fn new(origin: &str, allow_dev_http: bool) -> Self {
        let opts = NormalizeOriginOptions { allow_dev_http };
        let normalized = normalize_instance_origin(origin, opts)
            .unwrap_or_else(|_| "https://hq.open-artifacts.app".into());
        let partition = partition_for_instance_origin(&normalized, opts)
            .unwrap_or_else(|_| crate::origins::PARTITION_SERVERS.into());
        let uuid = storage_uuid_for_origin(&normalized, opts)
            .map(|b| {
                format!(
                    "{:02x}{:02x}{:02x}{:02x}-{:02x}{:02x}-{:02x}{:02x}-{:02x}{:02x}-{:02x}{:02x}{:02x}{:02x}{:02x}{:02x}",
                    b[0], b[1], b[2], b[3], b[4], b[5], b[6], b[7], b[8], b[9], b[10], b[11],
                    b[12], b[13], b[14], b[15]
                )
            })
            .unwrap_or_default();

        Self {
            native_view: NativeView::new(),
            driver: if rune::is_headless() {
                PlatformWebViewDriver::Headless
            } else {
                PlatformWebViewDriver::compile_target_default()
            },
            active_url: format!("{normalized}/"),
            active_partition: partition,
            active_storage_uuid: uuid,
            // Fail closed: never synthesize a sandbox content host before observing server CSP.
            allowed_content_origins: Vec::new(),
            bridge_attached: true,
            sandbox_iframe_origin: None,
            suppressed_by_overlay: false,
            blocked_navigation_count: 0,
            last_policy_event: "Main frame pinned; awaiting server CSP".into(),
        }
    }

    pub fn inspect_handle_kind(&self) -> NativeHostHandleKind {
        match self.native_view.window_handle() {
            Ok(handle) => match handle.as_raw() {
                RawWindowHandle::AppKit(_) => NativeHostHandleKind::AppKit,
                RawWindowHandle::Win32(_) => NativeHostHandleKind::Win32,
                RawWindowHandle::Xlib(_) | RawWindowHandle::Xcb(_) => NativeHostHandleKind::Xlib,
                RawWindowHandle::Wayland(_) => NativeHostHandleKind::Wayland,
                _ => NativeHostHandleKind::UnavailableHeadless,
            },
            Err(_) => NativeHostHandleKind::UnavailableHeadless,
        }
    }

    pub fn has_display_handle(&self) -> bool {
        self.native_view.display_handle().is_ok()
    }

    /// Rebinds the slot to another instance's isolated partition & active tab URL.
    /// Fails closed without mutating `active_url` or `active_partition` if the origin,
    /// partition, storage UUID, or tab URL fails validation.
    pub fn bind_tab(&mut self, origin: &str, url: &str, allow_dev_http: bool) -> bool {
        let opts = NormalizeOriginOptions { allow_dev_http };
        let Ok(normalized_origin) = normalize_instance_origin(origin, opts) else {
            self.blocked_navigation_count += 1;
            self.last_policy_event = "Rejected invalid instance origin on tab bind".into();
            return false;
        };
        let Ok(partition) = partition_for_instance_origin(&normalized_origin, opts) else {
            self.blocked_navigation_count += 1;
            self.last_policy_event = "Rejected invalid storage partition on tab bind".into();
            return false;
        };
        let Ok(b) = storage_uuid_for_origin(&normalized_origin, opts) else {
            self.blocked_navigation_count += 1;
            self.last_policy_event = "Rejected invalid storage UUID on tab bind".into();
            return false;
        };
        let Ok(parsed_url) = Url::parse(url) else {
            self.blocked_navigation_count += 1;
            self.last_policy_event = "Rejected malformed tab URL on tab bind".into();
            return false;
        };
        if !parsed_url.username().is_empty()
            || parsed_url.password().is_some()
            || !parsed_url.origin().is_tuple()
            || parsed_url.origin().ascii_serialization() != normalized_origin
        {
            self.blocked_navigation_count += 1;
            self.last_policy_event = "Rejected cross-origin tab URL on tab bind".into();
            return false;
        }
        self.active_partition = partition;
        self.active_storage_uuid = format!(
            "{:02x}{:02x}{:02x}{:02x}-{:02x}{:02x}-{:02x}{:02x}-{:02x}{:02x}-{:02x}{:02x}{:02x}{:02x}{:02x}{:02x}",
            b[0],
            b[1],
            b[2],
            b[3],
            b[4],
            b[5],
            b[6],
            b[7],
            b[8],
            b[9],
            b[10],
            b[11],
            b[12],
            b[13],
            b[14],
            b[15]
        );
        self.active_url = parsed_url.to_string();
        // Reset allowed content origins until the bound document's server CSP is observed.
        self.allowed_content_origins.clear();
        self.sandbox_iframe_origin = None;
        self.last_policy_event = "Main frame pinned; awaiting server CSP".into();
        true
    }

    /// Applies an observed `Content-Security-Policy` header from the workspace server response.
    pub fn apply_shell_csp(&mut self, csp: &str, allow_dev_http: bool) {
        let parsed = content_origins_from_csp(csp, NormalizeOriginOptions { allow_dev_http });
        self.sandbox_iframe_origin = parsed.first().cloned();
        self.allowed_content_origins = parsed;
        self.last_policy_event = if let Some(origin) = &self.sandbox_iframe_origin {
            format!("Main frame pinned · sandboxed iframe origin {origin}")
        } else {
            "Main frame pinned · fail-closed CSP (no sandbox iframe origin)".into()
        };
    }

    /// Evaluates a navigation attempt inside the hosted webview against `decide_navigation`.
    pub fn check_navigation(
        &mut self,
        allowed_instance_origin: &str,
        target_url: &str,
        is_main_frame: bool,
        is_redirect: bool,
        allow_dev_http: bool,
    ) -> NavigationDecision {
        let allowed = [allowed_instance_origin.to_owned()];
        let decision = decide_navigation(&NavigationInput {
            source_zone: DesktopZone::Server,
            target_url,
            allowed_instance_origins: &allowed,
            allowed_content_origins: &self.allowed_content_origins,
            allow_dev_http,
            local_preview_origin: None,
            is_main_frame,
            is_redirect,
        });
        match &decision {
            NavigationDecision::Block { reason } => {
                self.blocked_navigation_count += 1;
                self.last_policy_event = format!("Blocked ({reason}): {target_url}");
            }
            NavigationDecision::OpenExternal { url, .. } => {
                self.last_policy_event = format!("External browser handoff: {url}");
            }
            NavigationDecision::Allow { reason, .. } => {
                self.last_policy_event = format!("Allowed ({reason})");
            }
        }
        decision
    }
}
