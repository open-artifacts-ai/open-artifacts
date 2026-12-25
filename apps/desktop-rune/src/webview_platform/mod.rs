//! Platform Native WebView Adapter Architecture (`El::native_view`).
//!
//! Keeps the entire core desktop crate 100% `#![forbid(unsafe_code)]` while providing:
//! - A shared fail-closed [`WebViewPolicyEngine`] enforcing CSP (`*.open-artifacts.page`),
//!   navigation/window-open guards, subframe permission denial, host-only session cookies,
//!   and top-frame-only [`WorkspaceBridgeRequest`] dispatch across EVERY OS backend.
//! - [`NativeWebViewBackend`] trait matching Rune's single-threaded UI-thread [`NativeView`] slot.
//! - [`headless::HeadlessWebViewBackend`] (fully tested on Linux CI with zero display server).
//! - Platform adapter modules for macOS ([`macos::MacosWkWebViewAdapter`]), Windows
//!   ([`windows::WindowsWebView2Adapter`]), and Linux ([`linux::LinuxWebKitAdapter`]).
//! - [`WebViewHostCoordinator`] binding [`EmbeddedWebViewSlot`] to an active backend.

pub mod headless;
pub mod linux;
pub mod macos;
pub mod windows;

use std::fmt;

use rune::NativeView;
use url::Url;

use crate::auth::{CookieSameSite, DesktopWebSessionCookie};
use crate::origins::{
    DesktopZone, NavigationDecision, NavigationInput, NormalizeOriginOptions,
    WindowOpenDisposition, WindowOpenInput, content_origins_from_csp, decide_navigation,
    decide_window_open, normalize_instance_origin,
};
use crate::webview::{
    ContentPermission, EmbeddedWebViewSlot, NativeHostHandleKind, PartitionStorageSpec,
    PlatformWebViewDriver, WorkspaceBridgeRequest, guard_content_permission,
    handle_workspace_bridge_message,
};

pub const BRIDGE_CHANNEL_NAME: &str = "oaDesktopBridge";

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum WebViewPlatformError {
    InvalidOrigin(String),
    CrossOriginInitialUrl {
        expected: String,
        actual: String,
    },
    HostHandleUnavailable,
    WrongHostHandleKind {
        expected: &'static str,
        actual: NativeHostHandleKind,
    },
    NotAttached,
    NavigationBlocked(String),
    CookieRejected(String),
    InvalidBridgeChannel(String),
}

impl fmt::Display for WebViewPlatformError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::InvalidOrigin(m)
            | Self::NavigationBlocked(m)
            | Self::CookieRejected(m)
            | Self::InvalidBridgeChannel(m) => f.write_str(m),
            Self::CrossOriginInitialUrl { expected, actual } => {
                write!(
                    f,
                    "Initial webview URL ({actual}) does not match pinned instance origin ({expected})"
                )
            }
            Self::HostHandleUnavailable => {
                f.write_str("NativeView container has no live OS window handle yet")
            }
            Self::WrongHostHandleKind { expected, actual } => {
                write!(
                    f,
                    "NativeView host handle mismatch: expected {expected}, got {actual:?}"
                )
            }
            Self::NotAttached => f.write_str("Native webview backend is not attached"),
        }
    }
}

impl std::error::Error for WebViewPlatformError {}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct WebViewAttachConfig {
    pub instance_origin: String,
    pub initial_url: String,
    pub storage: PartitionStorageSpec,
    pub allow_dev_http: bool,
}

impl WebViewAttachConfig {
    pub fn validated(
        storage: PartitionStorageSpec,
        initial_url: impl Into<String>,
        allow_dev_http: bool,
    ) -> Result<Self, WebViewPlatformError> {
        let opts = NormalizeOriginOptions { allow_dev_http };
        let origin = normalize_instance_origin(&storage.instance_origin, opts)
            .map_err(|e| WebViewPlatformError::InvalidOrigin(e.0))?;
        let raw_url = initial_url.into();
        let parsed = Url::parse(&raw_url)
            .map_err(|_| WebViewPlatformError::InvalidOrigin("Malformed initial URL".into()))?;
        if !parsed.username().is_empty()
            || parsed.password().is_some()
            || !parsed.origin().is_tuple()
            || parsed.origin().ascii_serialization() != origin
        {
            return Err(WebViewPlatformError::CrossOriginInitialUrl {
                expected: origin,
                actual: raw_url,
            });
        }
        Ok(Self {
            instance_origin: origin,
            initial_url: parsed.to_string(),
            storage,
            allow_dev_http,
        })
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct WebViewAttachment {
    pub driver: PlatformWebViewDriver,
    pub native_view_id: u64,
    pub storage_partition: String,
    pub storage_uuid: String,
    pub bridge_script_installed: bool,
    pub live_surface_bound: bool,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct PlatformWebViewCapabilities {
    pub driver: PlatformWebViewDriver,
    pub isolated_data_store: bool,
    pub supports_under_composition: bool,
    pub supports_main_frame_only_bridge: bool,
    pub supports_host_only_cookies: bool,
}

#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct FindInPageResult {
    pub query: String,
    pub active_match: usize,
    pub total_matches: usize,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct WebViewPolicySnapshot {
    pub instance_origin: String,
    pub active_url: String,
    pub allowed_content_origins: Vec<String>,
    pub sandbox_iframe_origin: Option<String>,
    pub blocked_navigation_count: usize,
    pub external_handoff_count: usize,
    pub denied_permission_count: usize,
    pub rejected_bridge_count: usize,
    pub last_policy_event: String,
}

/// Validates that a native script-message bridge channel name is non-empty ASCII `[A-Za-z0-9_]+`.
pub fn is_valid_bridge_channel_name(channel_name: &str) -> bool {
    !channel_name.is_empty()
        && channel_name.len() <= 64
        && channel_name
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'_')
}

/// Generates the strict top-frame-only JavaScript bridge shim injected at document start.
/// Refuses to expose `window.__oaDesktopBridge` inside `*.open-artifacts.page` subframes
/// and validates `channel_name` strictly against `[A-Za-z0-9_]+`.
pub fn workspace_bridge_bootstrap_js(channel_name: &str) -> Result<String, WebViewPlatformError> {
    if !is_valid_bridge_channel_name(channel_name) {
        return Err(WebViewPlatformError::InvalidBridgeChannel(
            "Bridge channel name must match [A-Za-z0-9_]+".into(),
        ));
    }
    Ok(format!(
        "(function(){{\
         if(window!==window.top)return;\
         if(Object.prototype.hasOwnProperty.call(window,'__oaDesktopBridge'))return;\
         var post=function(payload){{\
           var raw=JSON.stringify(payload);\
           if(window.webkit&&window.webkit.messageHandlers&&window.webkit.messageHandlers['{channel_name}']){{\
             window.webkit.messageHandlers['{channel_name}'].postMessage(raw);\
           }}else if(window.chrome&&window.chrome.webview&&typeof window.chrome.webview.postMessage==='function'){{\
             window.chrome.webview.postMessage(raw);\
           }}\
         }};\
         Object.defineProperty(window,'__oaDesktopBridge',{{\
           value:Object.freeze({{request:post}}),\
           writable:false,configurable:false,enumerable:false\
         }});\
         }})();"
    ))
}

/// Shared fail-closed security policy controller composed into EVERY platform WebView adapter.
#[derive(Clone, Debug)]
pub struct WebViewPolicyEngine {
    instance_origin: String,
    allow_dev_http: bool,
    active_url: String,
    allowed_content_origins: Vec<String>,
    sandbox_iframe_origin: Option<String>,
    blocked_navigation_count: usize,
    external_handoff_count: usize,
    denied_permission_count: usize,
    rejected_bridge_count: usize,
    last_policy_event: String,
    external_handoffs: Vec<String>,
}

impl WebViewPolicyEngine {
    pub fn new(
        instance_origin: &str,
        initial_url: &str,
        allow_dev_http: bool,
    ) -> Result<Self, WebViewPlatformError> {
        let opts = NormalizeOriginOptions { allow_dev_http };
        let normalized = normalize_instance_origin(instance_origin, opts)
            .map_err(|e| WebViewPlatformError::InvalidOrigin(e.0))?;
        let parsed = Url::parse(initial_url)
            .map_err(|_| WebViewPlatformError::InvalidOrigin("Malformed initial URL".into()))?;
        if !parsed.username().is_empty()
            || parsed.password().is_some()
            || !parsed.origin().is_tuple()
            || parsed.origin().ascii_serialization() != normalized
        {
            return Err(WebViewPlatformError::CrossOriginInitialUrl {
                expected: normalized,
                actual: initial_url.to_owned(),
            });
        }
        Ok(Self {
            instance_origin: normalized,
            allow_dev_http,
            active_url: parsed.to_string(),
            // Always fail closed until the server's Content-Security-Policy header is observed.
            allowed_content_origins: Vec::new(),
            sandbox_iframe_origin: None,
            blocked_navigation_count: 0,
            external_handoff_count: 0,
            denied_permission_count: 0,
            rejected_bridge_count: 0,
            last_policy_event: "Main frame pinned; awaiting server CSP".into(),
            external_handoffs: Vec::new(),
        })
    }

    pub fn instance_origin(&self) -> &str {
        &self.instance_origin
    }

    pub fn active_url(&self) -> &str {
        &self.active_url
    }

    pub fn external_handoffs(&self) -> &[String] {
        &self.external_handoffs
    }

    pub fn apply_shell_csp(&mut self, csp_header: &str) {
        let parsed = content_origins_from_csp(
            csp_header,
            NormalizeOriginOptions {
                allow_dev_http: self.allow_dev_http,
            },
        );
        self.sandbox_iframe_origin = parsed.first().cloned();
        self.allowed_content_origins = parsed;
        self.last_policy_event = if let Some(origin) = &self.sandbox_iframe_origin {
            format!("Main frame pinned · sandboxed iframe origin {origin}")
        } else {
            "Main frame pinned · fail-closed CSP (no sandbox iframe origin)".into()
        };
    }

    pub fn evaluate_navigation(
        &mut self,
        target_url: &str,
        is_main_frame: bool,
        is_redirect: bool,
    ) -> NavigationDecision {
        let allowed = [self.instance_origin.clone()];
        let decision = decide_navigation(&NavigationInput {
            source_zone: DesktopZone::Server,
            target_url,
            allowed_instance_origins: &allowed,
            allowed_content_origins: &self.allowed_content_origins,
            allow_dev_http: self.allow_dev_http,
            local_preview_origin: None,
            is_main_frame,
            is_redirect,
        });
        match &decision {
            NavigationDecision::Allow { url, reason } => {
                if is_main_frame {
                    self.active_url = url.clone();
                    // Reset allowed subframe content origins on main-frame document change
                    // until the new document's CSP header is observed.
                    self.allowed_content_origins.clear();
                    self.sandbox_iframe_origin = None;
                }
                self.last_policy_event = format!("Allowed ({reason})");
            }
            NavigationDecision::OpenExternal { url, .. } => {
                self.external_handoff_count += 1;
                self.external_handoffs.push(url.clone());
                self.last_policy_event = format!("External browser handoff: {url}");
            }
            NavigationDecision::Block { reason } => {
                self.blocked_navigation_count += 1;
                self.last_policy_event = format!("Blocked ({reason}): {target_url}");
            }
        }
        decision
    }

    pub fn evaluate_window_open(
        &mut self,
        target_url: &str,
        disposition: Option<WindowOpenDisposition>,
    ) -> NavigationDecision {
        let decision = decide_window_open(&WindowOpenInput {
            target_url,
            allow_dev_http: self.allow_dev_http,
            disposition,
        });
        match &decision {
            NavigationDecision::OpenExternal { url, .. } => {
                self.external_handoff_count += 1;
                self.external_handoffs.push(url.clone());
                self.last_policy_event = format!("External window-open handoff: {url}");
            }
            NavigationDecision::Block { reason } => {
                self.blocked_navigation_count += 1;
                self.last_policy_event = format!("Blocked popup ({reason}): {target_url}");
            }
            NavigationDecision::Allow { reason, .. } => {
                self.last_policy_event = format!("Allowed ({reason})");
            }
        }
        decision
    }

    pub fn check_permission(
        &mut self,
        permission: ContentPermission,
        is_main_frame: bool,
        requesting_url: &str,
    ) -> bool {
        let allowed = guard_content_permission(
            permission,
            is_main_frame,
            requesting_url,
            &self.instance_origin,
        );
        if !allowed {
            self.denied_permission_count += 1;
            self.last_policy_event = format!("Denied permission ({permission:?})");
        }
        allowed
    }

    pub fn dispatch_bridge_message(
        &mut self,
        raw_json: &str,
        sender_url: &str,
        sender_is_main_frame: bool,
    ) -> Result<WorkspaceBridgeRequest, String> {
        let res = handle_workspace_bridge_message(
            raw_json,
            sender_url,
            sender_is_main_frame,
            &self.instance_origin,
        );
        if res.is_err() {
            self.rejected_bridge_count += 1;
            self.last_policy_event = "Rejected unauthorized workspace bridge message".into();
        }
        res
    }

    pub fn validate_session_cookie(
        &self,
        cookie: &DesktopWebSessionCookie,
    ) -> Result<(), WebViewPlatformError> {
        let is_https = self.instance_origin.starts_with("https://");
        if is_https {
            if cookie.name != "__Host-oa_session" || !cookie.secure || !cookie.http_only {
                return Err(WebViewPlatformError::CookieRejected(
                    "HTTPS workspace requires Secure HttpOnly __Host-oa_session cookie".into(),
                ));
            }
        } else if !self.allow_dev_http
            || cookie.name != "oa_session"
            || !cookie.http_only
            || (cookie.same_site == CookieSameSite::None && !cookie.secure)
        {
            return Err(WebViewPlatformError::CookieRejected(
                "Invalid session cookie attributes for workspace origin".into(),
            ));
        }
        if cookie.path != "/" || cookie.value.is_empty() {
            return Err(WebViewPlatformError::CookieRejected(
                "Session cookie must use Path=/ and non-empty value".into(),
            ));
        }
        Ok(())
    }

    pub fn snapshot(&self) -> WebViewPolicySnapshot {
        WebViewPolicySnapshot {
            instance_origin: self.instance_origin.clone(),
            active_url: self.active_url.clone(),
            allowed_content_origins: self.allowed_content_origins.clone(),
            sandbox_iframe_origin: self.sandbox_iframe_origin.clone(),
            blocked_navigation_count: self.blocked_navigation_count,
            external_handoff_count: self.external_handoff_count,
            denied_permission_count: self.denied_permission_count,
            rejected_bridge_count: self.rejected_bridge_count,
            last_policy_event: self.last_policy_event.clone(),
        }
    }
}

/// Platform-agnostic single-threaded UI-thread backend contract plugged into Rune's [`NativeView`].
pub trait NativeWebViewBackend {
    fn driver(&self) -> PlatformWebViewDriver;
    fn capabilities(&self) -> PlatformWebViewCapabilities;
    fn attach(
        &mut self,
        slot: &NativeView,
        config: &WebViewAttachConfig,
    ) -> Result<WebViewAttachment, WebViewPlatformError>;
    fn detach(&mut self, slot: &NativeView);
    fn set_visible(&mut self, visible: bool);
    fn is_visible(&self) -> bool;
    fn navigate(&mut self, url: &str) -> Result<NavigationDecision, WebViewPlatformError>;
    fn apply_shell_csp(&mut self, csp_header: &str);
    fn evaluate_navigation(
        &mut self,
        target_url: &str,
        is_main_frame: bool,
        is_redirect: bool,
    ) -> NavigationDecision;
    fn evaluate_window_open(
        &mut self,
        target_url: &str,
        disposition: Option<WindowOpenDisposition>,
    ) -> NavigationDecision;
    fn check_permission(
        &mut self,
        permission: ContentPermission,
        is_main_frame: bool,
        requesting_url: &str,
    ) -> bool;
    fn dispatch_bridge_message(
        &mut self,
        raw_json: &str,
        sender_url: &str,
        sender_is_main_frame: bool,
    ) -> Result<WorkspaceBridgeRequest, String>;
    fn set_session_cookie(
        &mut self,
        cookie: &DesktopWebSessionCookie,
    ) -> Result<(), WebViewPlatformError>;
    fn clear_partition_data(&mut self) -> Result<(), WebViewPlatformError>;
    /// Purges cookies & storage strictly for `partition_id` without disturbing any other
    /// active instance's webview partition.
    fn clear_partition_for_origin(
        &mut self,
        partition_id: &str,
    ) -> Result<(), WebViewPlatformError>;
    /// Returns the currently attached storage partition identifier, if any.
    fn active_partition(&self) -> Option<&str>;
    /// Returns session cookies currently stored for `partition_id` (used for partition isolation verification).
    fn session_cookies(&self, partition_id: &str) -> &[DesktopWebSessionCookie];
    fn find_in_page(&mut self, query: &str, forward: bool) -> FindInPageResult;
    fn clear_find(&mut self);
    fn policy_snapshot(&self) -> Option<WebViewPolicySnapshot>;
}

/// Creates the compile-target platform adapter, automatically selecting
/// [`headless::HeadlessWebViewBackend`] when Rune runs in headless mode.
pub fn create_default_backend() -> Box<dyn NativeWebViewBackend> {
    if rune::is_headless() {
        return Box::new(headless::HeadlessWebViewBackend::new());
    }
    #[cfg(target_os = "macos")]
    {
        Box::new(macos::MacosWkWebViewAdapter::new())
    }
    #[cfg(target_os = "windows")]
    {
        Box::new(windows::WindowsWebView2Adapter::new())
    }
    #[cfg(all(unix, not(target_os = "macos")))]
    {
        Box::new(linux::LinuxWebKitAdapter::new())
    }
    #[cfg(not(any(target_os = "macos", target_os = "windows", unix)))]
    {
        Box::new(headless::HeadlessWebViewBackend::new())
    }
}

/// Coordinates an [`EmbeddedWebViewSlot`] with its [`NativeWebViewBackend`], keeping Rune's
/// `NativeView` occupancy, visibility suppression, CSP, and policy diagnostics synchronized.
pub struct WebViewHostCoordinator {
    backend: Box<dyn NativeWebViewBackend>,
    attached: bool,
}

impl WebViewHostCoordinator {
    pub fn new(backend: Box<dyn NativeWebViewBackend>) -> Self {
        Self {
            backend,
            attached: false,
        }
    }

    pub fn backend(&self) -> &dyn NativeWebViewBackend {
        self.backend.as_ref()
    }

    pub fn backend_mut(&mut self) -> &mut dyn NativeWebViewBackend {
        self.backend.as_mut()
    }

    pub fn is_attached(&self) -> bool {
        self.attached
    }

    pub fn attach(
        &mut self,
        slot: &mut EmbeddedWebViewSlot,
        config: &WebViewAttachConfig,
    ) -> Result<WebViewAttachment, WebViewPlatformError> {
        let attachment = self.backend.attach(&slot.native_view, config)?;
        self.attached = true;
        slot.native_view.set_occupied(true);
        slot.driver = attachment.driver;
        let _ = slot.bind_tab(
            &config.instance_origin,
            &config.initial_url,
            config.allow_dev_http,
        );
        self.sync_slot_policy(slot);
        Ok(attachment)
    }

    pub fn detach(&mut self, slot: &mut EmbeddedWebViewSlot) {
        if self.attached {
            self.backend.detach(&slot.native_view);
            slot.native_view.set_occupied(false);
            self.attached = false;
        }
    }

    pub fn set_visible(&mut self, slot: &mut EmbeddedWebViewSlot, visible: bool) {
        slot.suppressed_by_overlay = !visible;
        self.backend.set_visible(visible);
    }

    pub fn apply_shell_csp(
        &mut self,
        slot: &mut EmbeddedWebViewSlot,
        csp: &str,
        allow_dev_http: bool,
    ) {
        self.backend.apply_shell_csp(csp);
        slot.apply_shell_csp(csp, allow_dev_http);
        self.sync_slot_policy(slot);
    }

    pub fn dispatch_bridge_message(
        &mut self,
        slot: &mut EmbeddedWebViewSlot,
        raw_json: &str,
        sender_url: &str,
        sender_is_main_frame: bool,
    ) -> Result<WorkspaceBridgeRequest, String> {
        let res = self
            .backend
            .dispatch_bridge_message(raw_json, sender_url, sender_is_main_frame);
        self.sync_slot_policy(slot);
        res
    }

    fn sync_slot_policy(&self, slot: &mut EmbeddedWebViewSlot) {
        if let Some(snap) = self.backend.policy_snapshot() {
            slot.active_url = snap.active_url;
            slot.allowed_content_origins = snap.allowed_content_origins;
            slot.sandbox_iframe_origin = snap.sandbox_iframe_origin;
            slot.blocked_navigation_count = snap.blocked_navigation_count;
            slot.last_policy_event = snap.last_policy_event;
        }
    }
}
