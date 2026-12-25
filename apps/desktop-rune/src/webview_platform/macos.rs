//! macOS `WKWebView` + `WKWebsiteDataStore(forIdentifier:)` native adapter.
//!
//! Maps Rune's AppKit `NativeView` (`RawWindowHandle::AppKit`) to an isolated `WKWebView`
//! configuration:
//! - Deterministic RFC-4122 UUID passed to `WKWebsiteDataStore(forIdentifier:)` per
//!   `persist:oa-<sha256[..24]>` instance partition.
//! - `WKUserContentController` message handler `"oaDesktopBridge"` installed strictly with
//!   `forMainFrameOnly: true` (never injected into `*.open-artifacts.page` artifact subframes).
//! - `WKNavigationDelegate` & `WKUIDelegate::createWebViewWithConfiguration` routed through the
//!   shared fail-closed [`WebViewPolicyEngine`] (zero popups; deny-all media/device permissions).
//! - Live Objective-C attachment hooks behind `feature = "live-webview-macos"` keep this core
//!   crate 100% `#![forbid(unsafe_code)]`.

use std::collections::BTreeMap;

use raw_window_handle::{HasWindowHandle, RawWindowHandle};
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

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct MacosWkWebViewConfigPlan {
    pub data_store_uuid: [u8; 16],
    pub data_store_uuid_string: String,
    pub partition_id: String,
    pub script_message_handler: String,
    pub inject_for_main_frame_only: bool,
    pub bootstrap_js: String,
    pub allow_popups: bool,
    pub java_script_can_open_windows_automatically: bool,
}

impl MacosWkWebViewConfigPlan {
    pub fn from_attach_config(config: &WebViewAttachConfig) -> Result<Self, WebViewPlatformError> {
        Ok(Self {
            data_store_uuid: config.storage.storage_uuid,
            data_store_uuid_string: config.storage.uuid_hyphenated(),
            partition_id: config.storage.partition_id.clone(),
            script_message_handler: BRIDGE_CHANNEL_NAME.to_owned(),
            inject_for_main_frame_only: true,
            bootstrap_js: workspace_bridge_bootstrap_js(BRIDGE_CHANNEL_NAME)?,
            allow_popups: false,
            java_script_can_open_windows_automatically: false,
        })
    }
}

#[derive(Default)]
pub struct MacosWkWebViewAdapter {
    plan: Option<MacosWkWebViewConfigPlan>,
    policy: Option<WebViewPolicyEngine>,
    attached_view_id: Option<u64>,
    live_surface_bound: bool,
    visible: bool,
    staged_cookies_by_partition: BTreeMap<String, Vec<DesktopWebSessionCookie>>,
    cleared_partitions: Vec<String>,
    find_state: FindInPageResult,
}

impl MacosWkWebViewAdapter {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn config_plan(&self) -> Option<&MacosWkWebViewConfigPlan> {
        self.plan.as_ref()
    }

    pub fn staged_cookies(&self) -> &[DesktopWebSessionCookie] {
        let Some(partition) = self.plan.as_ref().map(|p| p.partition_id.as_str()) else {
            return &[];
        };
        self.staged_cookies_by_partition
            .get(partition)
            .map_or(&[], Vec::as_slice)
    }

    pub fn cleared_partitions(&self) -> &[String] {
        &self.cleared_partitions
    }

    /// Validates that `slot` carries a live macOS AppKit `NSView` handle when running windowed.
    pub fn inspect_appkit_host(slot: &NativeView) -> Result<(), WebViewPlatformError> {
        let handle = slot
            .window_handle()
            .map_err(|_| WebViewPlatformError::HostHandleUnavailable)?;
        match handle.as_raw() {
            RawWindowHandle::AppKit(_) => Ok(()),
            RawWindowHandle::Win32(_) => Err(WebViewPlatformError::WrongHostHandleKind {
                expected: "AppKit",
                actual: NativeHostHandleKind::Win32,
            }),
            RawWindowHandle::Xlib(_) | RawWindowHandle::Xcb(_) => {
                Err(WebViewPlatformError::WrongHostHandleKind {
                    expected: "AppKit",
                    actual: NativeHostHandleKind::Xlib,
                })
            }
            RawWindowHandle::Wayland(_) => Err(WebViewPlatformError::WrongHostHandleKind {
                expected: "AppKit",
                actual: NativeHostHandleKind::Wayland,
            }),
            _ => Err(WebViewPlatformError::HostHandleUnavailable),
        }
    }

    /// Configures policy + `WKWebViewConfiguration` plan without requiring a live AppKit display
    /// (used for cross-platform contract verification and pre-window staging).
    pub fn prepare_plan(
        &mut self,
        config: &WebViewAttachConfig,
    ) -> Result<MacosWkWebViewConfigPlan, WebViewPlatformError> {
        let policy = WebViewPolicyEngine::new(
            &config.instance_origin,
            &config.initial_url,
            config.allow_dev_http,
        )?;
        let plan = MacosWkWebViewConfigPlan::from_attach_config(config)?;
        self.policy = Some(policy);
        self.plan = Some(plan.clone());
        Ok(plan)
    }
}

impl NativeWebViewBackend for MacosWkWebViewAdapter {
    fn driver(&self) -> PlatformWebViewDriver {
        PlatformWebViewDriver::WkWebView
    }

    fn capabilities(&self) -> PlatformWebViewCapabilities {
        PlatformWebViewCapabilities {
            driver: PlatformWebViewDriver::WkWebView,
            isolated_data_store: true,
            supports_under_composition: true,
            supports_main_frame_only_bridge: true,
            supports_host_only_cookies: true,
        }
    }

    fn attach(
        &mut self,
        slot: &NativeView,
        config: &WebViewAttachConfig,
    ) -> Result<WebViewAttachment, WebViewPlatformError> {
        Self::inspect_appkit_host(slot)?;
        let plan = self.prepare_plan(config)?;
        let view_id = slot.id().get();
        self.attached_view_id = Some(view_id);
        self.visible = true;
        self.live_surface_bound = cfg!(all(target_os = "macos", feature = "live-webview-macos"));

        Ok(WebViewAttachment {
            driver: PlatformWebViewDriver::WkWebView,
            native_view_id: view_id,
            storage_partition: plan.partition_id,
            storage_uuid: plan.data_store_uuid_string,
            bridge_script_installed: plan.inject_for_main_frame_only,
            live_surface_bound: self.live_surface_bound,
        })
    }

    fn detach(&mut self, _slot: &NativeView) {
        self.attached_view_id = None;
        self.live_surface_bound = false;
        self.policy = None;
        self.plan = None;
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
            return Err("macOS WKWebView adapter is not initialized".into());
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
        let Some(partition_id) = self.plan.as_ref().map(|p| p.partition_id.clone()) else {
            return Err(WebViewPlatformError::NotAttached);
        };
        policy.validate_session_cookie(cookie)?;
        let jar = self
            .staged_cookies_by_partition
            .entry(partition_id)
            .or_default();
        jar.retain(|c| c.name != cookie.name);
        jar.push(cookie.clone());
        Ok(())
    }

    fn clear_partition_data(&mut self) -> Result<(), WebViewPlatformError> {
        if let Some(partition_id) = self.plan.as_ref().map(|p| p.partition_id.clone()) {
            return self.clear_partition_for_origin(&partition_id);
        }
        Ok(())
    }

    fn clear_partition_for_origin(
        &mut self,
        partition_id: &str,
    ) -> Result<(), WebViewPlatformError> {
        self.staged_cookies_by_partition.remove(partition_id);
        self.cleared_partitions.push(partition_id.to_owned());
        Ok(())
    }

    fn active_partition(&self) -> Option<&str> {
        self.plan.as_ref().map(|p| p.partition_id.as_str())
    }

    fn session_cookies(&self, partition_id: &str) -> &[DesktopWebSessionCookie] {
        self.staged_cookies_by_partition
            .get(partition_id)
            .map_or(&[], Vec::as_slice)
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
