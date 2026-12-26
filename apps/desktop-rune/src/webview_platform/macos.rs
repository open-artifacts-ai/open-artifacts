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
//! - Native AppKit host binding & lifecycle hooks behind `feature = "native-webview"` keep this
//!   core crate 100% `#![forbid(unsafe_code)]`.

use std::collections::BTreeMap;

use raw_window_handle::{HasWindowHandle, RawWindowHandle};
use rune::NativeView;

use crate::auth::DesktopWebSessionCookie;
use crate::origins::{NavigationDecision, WindowOpenDisposition};
use crate::theme::ThemePreference;
use crate::webview::{
    ContentPermission, NativeHostHandleKind, PlatformWebViewDriver, WorkspaceBridgeRequest,
};

use super::{
    BRIDGE_CHANNEL_NAME, FindInPageResult, NativeWebViewBackend, NavigationDelegateOutcome,
    NewWindowDelegateOutcome, PlatformWebViewCapabilities, ResponseCspObservation,
    ScriptMessageEvent, WebViewAttachConfig, WebViewAttachment, WebViewLifecycleEvent,
    WebViewPlatformError, WebViewPolicyEngine, WebViewPolicySnapshot, theme_sync_eval_js,
};

/// Safe handle metadata extracted from Rune's AppKit `NativeView` (`NSView` address validated non-zero).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct MacosAppKitHostBinding {
    pub ns_view_addr: usize,
    pub native_webview_feature_enabled: bool,
}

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
            bootstrap_js: config.bootstrap_js()?,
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
    host_binding: Option<MacosAppKitHostBinding>,
    live_surface_bound: bool,
    visible: bool,
    staged_cookies_by_partition: BTreeMap<String, Vec<DesktopWebSessionCookie>>,
    cleared_partitions: Vec<String>,
    find_state: FindInPageResult,
    synced_theme: Option<ThemePreference>,
    pending_eval_scripts: Vec<String>,
    lifecycle: Vec<WebViewLifecycleEvent>,
}

impl MacosWkWebViewAdapter {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn config_plan(&self) -> Option<&MacosWkWebViewConfigPlan> {
        self.plan.as_ref()
    }

    pub fn host_binding(&self) -> Option<MacosAppKitHostBinding> {
        self.host_binding
    }

    pub fn pending_eval_scripts(&self) -> &[String] {
        &self.pending_eval_scripts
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

    /// Validates that `slot` carries a live macOS AppKit `NSView` handle when running windowed
    /// and extracts its validated non-zero handle metadata without `unsafe`.
    pub fn inspect_appkit_host(
        slot: &NativeView,
    ) -> Result<MacosAppKitHostBinding, WebViewPlatformError> {
        let handle = slot
            .window_handle()
            .map_err(|_| WebViewPlatformError::HostHandleUnavailable)?;
        match handle.as_raw() {
            RawWindowHandle::AppKit(appkit) => Ok(MacosAppKitHostBinding {
                ns_view_addr: appkit.ns_view.as_ptr() as usize,
                native_webview_feature_enabled: cfg!(all(
                    target_os = "macos",
                    feature = "native-webview"
                )),
            }),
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
        let policy = WebViewPolicyEngine::for_config(config)?;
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
        let host_binding = Self::inspect_appkit_host(slot)?;
        let plan = self.prepare_plan(config)?;
        let view_id = slot.id().get();
        self.attached_view_id = Some(view_id);
        self.host_binding = Some(host_binding);
        self.visible = true;
        self.live_surface_bound = host_binding.native_webview_feature_enabled;
        self.lifecycle.push(WebViewLifecycleEvent::Attached {
            driver: PlatformWebViewDriver::WkWebView,
            partition_id: plan.partition_id.clone(),
            native_surface_bound: self.live_surface_bound,
        });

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
        self.host_binding = None;
        self.live_surface_bound = false;
        self.policy = None;
        self.plan = None;
        self.visible = false;
        self.lifecycle.push(WebViewLifecycleEvent::Detached);
    }

    fn set_visible(&mut self, visible: bool) {
        self.visible = visible;
        self.lifecycle
            .push(WebViewLifecycleEvent::VisibilityChanged { visible });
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

    fn evaluate_script(&mut self, js: &str) -> Result<(), WebViewPlatformError> {
        if self.policy.is_none() {
            return Err(WebViewPlatformError::NotAttached);
        }
        self.pending_eval_scripts.push(js.to_owned());
        Ok(())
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

    fn find_in_page(&mut self, query: &str, forward: bool) -> FindInPageResult {
        self.find_state.query = query.trim().to_owned();
        if !self.find_state.query.is_empty() {
            let _ = self.evaluate_script(&crate::webview_platform::find_script(
                &self.find_state.query,
                forward,
            ));
        }
        self.find_state.clone()
    }

    fn clear_find(&mut self) {
        let had = !self.find_state.query.is_empty();
        self.find_state = FindInPageResult::default();
        if had {
            let _ = self.evaluate_script(crate::webview_platform::CLEAR_FIND_SCRIPT);
        }
    }

    fn apply_theme_preference(
        &mut self,
        preference: ThemePreference,
    ) -> Result<String, WebViewPlatformError> {
        if self.policy.is_none() {
            return Err(WebViewPlatformError::NotAttached);
        }
        let js = theme_sync_eval_js(preference);
        self.synced_theme = Some(preference);
        self.pending_eval_scripts.push(js.clone());
        self.lifecycle
            .push(WebViewLifecycleEvent::ThemeSynced { preference });
        Ok(js)
    }

    fn synced_theme_preference(&self) -> Option<ThemePreference> {
        self.synced_theme
    }

    fn on_navigation_action(
        &mut self,
        target_url: &str,
        is_main_frame: bool,
        is_redirect: bool,
    ) -> NavigationDelegateOutcome {
        let outcome = match self.policy.as_mut() {
            Some(policy) => {
                policy.evaluate_navigation_delegate(target_url, is_main_frame, is_redirect)
            }
            None => NavigationDelegateOutcome::CancelBlocked {
                reason: "webview_not_attached".into(),
            },
        };
        self.lifecycle
            .push(WebViewLifecycleEvent::NavigationEvaluated {
                outcome: outcome.clone(),
            });
        outcome
    }

    fn on_new_window_action(
        &mut self,
        target_url: &str,
        disposition: Option<WindowOpenDisposition>,
    ) -> NewWindowDelegateOutcome {
        let outcome = match self.policy.as_mut() {
            Some(policy) => policy.evaluate_new_window_delegate(target_url, disposition),
            None => NewWindowDelegateOutcome::CancelBlocked {
                reason: "webview_not_attached".into(),
            },
        };
        self.lifecycle
            .push(WebViewLifecycleEvent::NewWindowEvaluated {
                outcome: outcome.clone(),
            });
        outcome
    }

    fn on_response_headers(&mut self, observation: &ResponseCspObservation) -> bool {
        let Some(policy) = self.policy.as_mut() else {
            return false;
        };
        let applied = policy.observe_response_headers(observation);
        if applied {
            self.lifecycle.push(WebViewLifecycleEvent::CspObserved {
                sandbox_origin: policy.snapshot().sandbox_iframe_origin,
            });
        }
        applied
    }

    fn on_script_message(
        &mut self,
        event: &ScriptMessageEvent,
    ) -> Result<WorkspaceBridgeRequest, String> {
        let Some(policy) = self.policy.as_mut() else {
            return Err("macOS WKWebView adapter is not initialized".into());
        };
        policy.dispatch_script_message_event(event)
    }

    fn lifecycle_events(&self) -> &[WebViewLifecycleEvent] {
        &self.lifecycle
    }

    fn policy_snapshot(&self) -> Option<WebViewPolicySnapshot> {
        self.policy.as_ref().map(WebViewPolicyEngine::snapshot)
    }
}
