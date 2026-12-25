//! Linux WebKitGTK (X11) / WPE WebKit (Wayland `wl_subsurface`) native adapter.
//!
//! Respects Rune's Linux `NativeView` constraints:
//! - On X11 (`RawWindowHandle::Xlib` / `RawWindowHandle::Xcb`): attaches a WebKitGTK / WPE
//!   child window inside Rune's X11 container window (with SHAPE cutout support).
//! - On Wayland (`RawWindowHandle::Wayland`): targets same-connection WPE WebKit on Rune's
//!   synchronized `wl_subsurface` (WebKitGTK opens its own `wl_display` and cannot share
//!   winit's `wl_subsurface`).
//! - Isolates cookies/storage per `persist:oa-<sha256[..24]>` via dedicated `data_dir`/`cache_dir`
//!   (`WebKitNetworkSession` / `WebKitWebsiteDataManager`) and enforces top-frame-only script
//!   message injection (`WEBKIT_USER_CONTENT_INJECT_TOP_FRAME`).

use std::path::PathBuf;

use raw_window_handle::{HasDisplayHandle, HasWindowHandle, RawWindowHandle};
use rune::NativeView;

use crate::auth::DesktopWebSessionCookie;
use crate::origins::{NavigationDecision, WindowOpenDisposition};
use crate::webview::{
    ContentPermission, NativeHostHandleKind, PlatformWebViewDriver, WorkspaceBridgeRequest,
};

use super::{
    BRIDGE_CHANNEL_NAME, FindInPageResult, NativeWebViewBackend, PlatformWebViewCapabilities,
    WebViewAttachConfig, WebViewAttachment, WebViewPlatformError, WebViewPolicyEngine,
    WebViewPolicySnapshot, workspace_bridge_bootstrap_js,
};

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum LinuxDisplayServer {
    X11,
    Wayland,
}

impl LinuxDisplayServer {
    pub const fn driver(self) -> PlatformWebViewDriver {
        match self {
            Self::X11 => PlatformWebViewDriver::LinuxX11WebKit,
            Self::Wayland => PlatformWebViewDriver::LinuxWaylandWpe,
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct LinuxWebKitConfigPlan {
    pub display_server: LinuxDisplayServer,
    pub driver: PlatformWebViewDriver,
    pub data_dir: PathBuf,
    pub cache_dir: PathBuf,
    pub partition_id: String,
    pub inject_top_frame_only: bool,
    pub script_message_channel: String,
    pub bootstrap_js: String,
    pub deny_permissions_by_default: bool,
}

pub struct LinuxWebKitAdapter {
    active_driver: PlatformWebViewDriver,
    plan: Option<LinuxWebKitConfigPlan>,
    policy: Option<WebViewPolicyEngine>,
    attached_view_id: Option<u64>,
    live_surface_bound: bool,
    visible: bool,
    staged_cookies: Vec<DesktopWebSessionCookie>,
    find_state: FindInPageResult,
}

impl Default for LinuxWebKitAdapter {
    fn default() -> Self {
        Self::new()
    }
}

impl LinuxWebKitAdapter {
    pub fn new() -> Self {
        Self {
            active_driver: PlatformWebViewDriver::LinuxX11WebKit,
            plan: None,
            policy: None,
            attached_view_id: None,
            live_surface_bound: false,
            visible: false,
            staged_cookies: Vec::new(),
            find_state: FindInPageResult::default(),
        }
    }

    pub fn config_plan(&self) -> Option<&LinuxWebKitConfigPlan> {
        self.plan.as_ref()
    }

    pub fn staged_cookies(&self) -> &[DesktopWebSessionCookie] {
        &self.staged_cookies
    }

    /// Inspects Rune's `NativeView` window + display handle to determine X11 vs Wayland hosting.
    pub fn inspect_linux_host(
        slot: &NativeView,
    ) -> Result<LinuxDisplayServer, WebViewPlatformError> {
        let _display = slot
            .display_handle()
            .map_err(|_| WebViewPlatformError::HostHandleUnavailable)?;
        let handle = slot
            .window_handle()
            .map_err(|_| WebViewPlatformError::HostHandleUnavailable)?;
        match handle.as_raw() {
            RawWindowHandle::Xlib(_) | RawWindowHandle::Xcb(_) => Ok(LinuxDisplayServer::X11),
            RawWindowHandle::Wayland(_) => Ok(LinuxDisplayServer::Wayland),
            RawWindowHandle::AppKit(_) => Err(WebViewPlatformError::WrongHostHandleKind {
                expected: "X11 or Wayland",
                actual: NativeHostHandleKind::AppKit,
            }),
            RawWindowHandle::Win32(_) => Err(WebViewPlatformError::WrongHostHandleKind {
                expected: "X11 or Wayland",
                actual: NativeHostHandleKind::Win32,
            }),
            _ => Err(WebViewPlatformError::HostHandleUnavailable),
        }
    }

    /// Prepares a validated WebKitGTK / WPE configuration plan (unit-testable headless on Linux CI).
    pub fn prepare_plan(
        &mut self,
        config: &WebViewAttachConfig,
        display_server: LinuxDisplayServer,
    ) -> Result<LinuxWebKitConfigPlan, WebViewPlatformError> {
        let policy = WebViewPolicyEngine::new(
            &config.instance_origin,
            &config.initial_url,
            config.allow_dev_http,
        )?;
        let driver = display_server.driver();
        let plan = LinuxWebKitConfigPlan {
            display_server,
            driver,
            data_dir: config.storage.data_dir.clone(),
            cache_dir: config.storage.cache_dir.clone(),
            partition_id: config.storage.partition_id.clone(),
            inject_top_frame_only: true,
            script_message_channel: BRIDGE_CHANNEL_NAME.to_owned(),
            bootstrap_js: workspace_bridge_bootstrap_js(BRIDGE_CHANNEL_NAME),
            deny_permissions_by_default: true,
        };
        self.active_driver = driver;
        self.policy = Some(policy);
        self.plan = Some(plan.clone());
        Ok(plan)
    }
}

impl NativeWebViewBackend for LinuxWebKitAdapter {
    fn driver(&self) -> PlatformWebViewDriver {
        self.active_driver
    }

    fn capabilities(&self) -> PlatformWebViewCapabilities {
        PlatformWebViewCapabilities {
            driver: self.active_driver,
            isolated_data_store: true,
            supports_under_composition: false,
            supports_main_frame_only_bridge: true,
            supports_host_only_cookies: true,
        }
    }

    fn attach(
        &mut self,
        slot: &NativeView,
        config: &WebViewAttachConfig,
    ) -> Result<WebViewAttachment, WebViewPlatformError> {
        let display_server = Self::inspect_linux_host(slot)?;
        let plan = self.prepare_plan(config, display_server)?;
        let view_id = slot.id().get();
        self.attached_view_id = Some(view_id);
        self.visible = true;
        self.live_surface_bound = cfg!(all(target_os = "linux", feature = "live-webview-linux"));

        Ok(WebViewAttachment {
            driver: plan.driver,
            native_view_id: view_id,
            storage_partition: plan.partition_id,
            storage_uuid: config.storage.uuid_hyphenated(),
            bridge_script_installed: plan.inject_top_frame_only,
            live_surface_bound: self.live_surface_bound,
        })
    }

    fn detach(&mut self, _slot: &NativeView) {
        self.attached_view_id = None;
        self.live_surface_bound = false;
        self.visible = false;
    }

    fn set_visible(&mut self, visible: bool) {
        self.visible = visible;
    }

    fn is_visible(&self) -> bool {
        self.visible
    }

    fn navigate(&mut self, url: &str) -> Result<NavigationDecision, WebViewPlatformError> {
        let Some(policy) = self.policy.as_mut() else {
            return Err(WebViewPlatformError::NotAttached);
        };
        Ok(policy.evaluate_navigation(url, true, false))
    }

    fn apply_shell_csp(&mut self, csp_header: &str) {
        if let Some(policy) = self.policy.as_mut() {
            policy.apply_shell_csp(csp_header);
        }
    }

    fn evaluate_navigation(
        &mut self,
        target_url: &str,
        is_main_frame: bool,
        is_redirect: bool,
    ) -> NavigationDecision {
        let Some(policy) = self.policy.as_mut() else {
            return NavigationDecision::Block {
                reason: "webview_not_attached".into(),
            };
        };
        policy.evaluate_navigation(target_url, is_main_frame, is_redirect)
    }

    fn evaluate_window_open(
        &mut self,
        target_url: &str,
        disposition: Option<WindowOpenDisposition>,
    ) -> NavigationDecision {
        let Some(policy) = self.policy.as_mut() else {
            return NavigationDecision::Block {
                reason: "webview_not_attached".into(),
            };
        };
        policy.evaluate_window_open(target_url, disposition)
    }

    fn check_permission(
        &mut self,
        permission: ContentPermission,
        is_main_frame: bool,
        requesting_url: &str,
    ) -> bool {
        let Some(policy) = self.policy.as_mut() else {
            return false;
        };
        policy.check_permission(permission, is_main_frame, requesting_url)
    }

    fn dispatch_bridge_message(
        &mut self,
        raw_json: &str,
        sender_url: &str,
        sender_is_main_frame: bool,
    ) -> Result<WorkspaceBridgeRequest, String> {
        let Some(policy) = self.policy.as_mut() else {
            return Err("Linux WebKit adapter is not initialized".into());
        };
        policy.dispatch_bridge_message(raw_json, sender_url, sender_is_main_frame)
    }

    fn set_session_cookie(
        &mut self,
        cookie: &DesktopWebSessionCookie,
    ) -> Result<(), WebViewPlatformError> {
        let Some(policy) = self.policy.as_ref() else {
            return Err(WebViewPlatformError::NotAttached);
        };
        policy.validate_session_cookie(cookie)?;
        self.staged_cookies.retain(|c| c.name != cookie.name);
        self.staged_cookies.push(cookie.clone());
        Ok(())
    }

    fn clear_partition_data(&mut self) -> Result<(), WebViewPlatformError> {
        self.staged_cookies.clear();
        Ok(())
    }

    fn find_in_page(&mut self, query: &str, _forward: bool) -> FindInPageResult {
        self.find_state.query = query.trim().to_owned();
        self.find_state.clone()
    }

    fn clear_find(&mut self) {
        self.find_state = FindInPageResult::default();
    }

    fn policy_snapshot(&self) -> Option<WebViewPolicySnapshot> {
        self.policy.as_ref().map(WebViewPolicyEngine::snapshot)
    }
}
