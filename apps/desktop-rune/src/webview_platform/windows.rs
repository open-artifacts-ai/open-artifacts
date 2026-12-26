//! Windows WebView2 (`ICoreWebView2CompositionController` + `NativeView::dcomp_visual()`) adapter.
//!
//! Maps Rune's Windows `NativeView` container (`dcomp_visual()` / `dcomp_device()` /
//! `dcomp_generation()`, plus Win32 `HWND` fallback) to an isolated WebView2 environment:
//! - Dedicated `CoreWebView2Environment` `userDataFolder` per `persist:oa-<sha256[..24]>` partition.
//! - Tracks `dcomp_generation()` so GPU device loss or window reparenting cleanly re-binds
//!   `ICoreWebView2CompositionController::put_RootVisualTarget`.
//! - Routes `NavigationStarting`, `FrameNavigationStarting`, `NewWindowRequested`,
//!   `PermissionRequested`, and top-frame-only `WebMessageReceived` through [`WebViewPolicyEngine`].

use std::collections::BTreeMap;
use std::path::PathBuf;

use raw_window_handle::{HasWindowHandle, RawWindowHandle};
use rune::NativeView;

use crate::auth::DesktopWebSessionCookie;
use crate::origins::{NavigationDecision, WindowOpenDisposition};
use crate::theme::ThemePreference;
use crate::webview::{
    ContentPermission, NativeHostHandleKind, PlatformWebViewDriver, WorkspaceBridgeRequest,
};

use super::{
    FindInPageResult, NativeWebViewBackend, NavigationDelegateOutcome, NewWindowDelegateOutcome,
    PlatformWebViewCapabilities, ResponseCspObservation, ScriptMessageEvent, WebViewAttachConfig,
    WebViewAttachment, WebViewLifecycleEvent, WebViewPlatformError, WebViewPolicyEngine,
    WebViewPolicySnapshot, theme_sync_eval_js,
};

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct DcompVisualBinding {
    pub has_visual: bool,
    pub has_device: bool,
    pub generation: u64,
}

impl DcompVisualBinding {
    pub fn from_native_view(slot: &NativeView) -> Self {
        #[cfg(target_os = "windows")]
        {
            Self {
                has_visual: slot.dcomp_visual().is_some(),
                has_device: slot.dcomp_device().is_some(),
                generation: slot.dcomp_generation(),
            }
        }
        #[cfg(not(target_os = "windows"))]
        {
            let _ = slot;
            Self::default()
        }
    }

    pub fn is_ready(self) -> bool {
        self.has_visual && self.has_device && self.generation > 0
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum WebView2HostMode {
    DirectCompositionVisual,
    Win32HwndFallback,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct WindowsWebView2ConfigPlan {
    pub user_data_folder: PathBuf,
    pub cache_dir: PathBuf,
    pub partition_id: String,
    pub host_mode: WebView2HostMode,
    pub dcomp_generation: u64,
    pub bootstrap_js: String,
    pub default_deny_permissions: bool,
    pub web_message_main_frame_only: bool,
    pub status_bar_enabled: bool,
    pub dev_tools_enabled: bool,
}

#[derive(Default)]
pub struct WindowsWebView2Adapter {
    plan: Option<WindowsWebView2ConfigPlan>,
    policy: Option<WebViewPolicyEngine>,
    attached_view_id: Option<u64>,
    dcomp_binding: DcompVisualBinding,
    hwnd_value: Option<isize>,
    rebind_count: usize,
    live_surface_bound: bool,
    visible: bool,
    staged_cookies_by_partition: BTreeMap<String, Vec<DesktopWebSessionCookie>>,
    cleared_partitions: Vec<String>,
    find_state: FindInPageResult,
    synced_theme: Option<ThemePreference>,
    pending_eval_scripts: Vec<String>,
    lifecycle: Vec<WebViewLifecycleEvent>,
}

impl WindowsWebView2Adapter {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn config_plan(&self) -> Option<&WindowsWebView2ConfigPlan> {
        self.plan.as_ref()
    }

    pub fn dcomp_binding(&self) -> DcompVisualBinding {
        self.dcomp_binding
    }

    pub fn hwnd_value(&self) -> Option<isize> {
        self.hwnd_value
    }

    pub fn pending_eval_scripts(&self) -> &[String] {
        &self.pending_eval_scripts
    }

    pub fn rebind_count(&self) -> usize {
        self.rebind_count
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

    /// Validates that `slot` provides either a ready DirectComposition under-visual or Win32 `HWND`.
    pub fn inspect_win32_host(
        slot: &NativeView,
    ) -> Result<DcompVisualBinding, WebViewPlatformError> {
        let binding = DcompVisualBinding::from_native_view(slot);
        if binding.is_ready() {
            return Ok(binding);
        }
        let handle = slot
            .window_handle()
            .map_err(|_| WebViewPlatformError::HostHandleUnavailable)?;
        match handle.as_raw() {
            RawWindowHandle::Win32(_) => Ok(binding),
            RawWindowHandle::AppKit(_) => Err(WebViewPlatformError::WrongHostHandleKind {
                expected: "Win32",
                actual: NativeHostHandleKind::AppKit,
            }),
            RawWindowHandle::Xlib(_) | RawWindowHandle::Xcb(_) => {
                Err(WebViewPlatformError::WrongHostHandleKind {
                    expected: "Win32",
                    actual: NativeHostHandleKind::Xlib,
                })
            }
            RawWindowHandle::Wayland(_) => Err(WebViewPlatformError::WrongHostHandleKind {
                expected: "Win32",
                actual: NativeHostHandleKind::Wayland,
            }),
            _ => Err(WebViewPlatformError::HostHandleUnavailable),
        }
    }

    /// Builds a validated WebView2 environment plan (testable cross-platform on Linux CI).
    pub fn prepare_plan(
        &mut self,
        config: &WebViewAttachConfig,
        binding: DcompVisualBinding,
    ) -> Result<WindowsWebView2ConfigPlan, WebViewPlatformError> {
        let policy = WebViewPolicyEngine::for_config(config)?;
        let host_mode = if binding.is_ready() {
            WebView2HostMode::DirectCompositionVisual
        } else {
            WebView2HostMode::Win32HwndFallback
        };
        let plan = WindowsWebView2ConfigPlan {
            user_data_folder: config.storage.data_dir.clone(),
            cache_dir: config.storage.cache_dir.clone(),
            partition_id: config.storage.partition_id.clone(),
            host_mode,
            dcomp_generation: binding.generation,
            bootstrap_js: config.bootstrap_js()?,
            default_deny_permissions: true,
            web_message_main_frame_only: true,
            status_bar_enabled: false,
            dev_tools_enabled: false,
        };
        self.dcomp_binding = binding;
        self.policy = Some(policy);
        self.plan = Some(plan.clone());
        Ok(plan)
    }

    /// Synchronizes Rune's `dcomp_generation()` across GPU device loss or window reparenting.
    /// Returns `true` when the visual target changed and WebView2 must re-bind `put_RootVisualTarget`.
    pub fn sync_dcomp_binding(&mut self, next: DcompVisualBinding) -> bool {
        let changed = next.is_ready() && next.generation != self.dcomp_binding.generation;
        self.dcomp_binding = next;
        if let Some(plan) = self.plan.as_mut() {
            plan.dcomp_generation = next.generation;
            plan.host_mode = if next.is_ready() {
                WebView2HostMode::DirectCompositionVisual
            } else {
                WebView2HostMode::Win32HwndFallback
            };
        }
        if changed {
            self.rebind_count += 1;
        }
        changed
    }
}

impl NativeWebViewBackend for WindowsWebView2Adapter {
    fn driver(&self) -> PlatformWebViewDriver {
        PlatformWebViewDriver::WebView2
    }

    fn capabilities(&self) -> PlatformWebViewCapabilities {
        PlatformWebViewCapabilities {
            driver: PlatformWebViewDriver::WebView2,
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
        let binding = Self::inspect_win32_host(slot)?;
        self.hwnd_value = slot.window_handle().ok().and_then(|h| match h.as_raw() {
            RawWindowHandle::Win32(w) => Some(w.hwnd.get()),
            _ => None,
        });
        let plan = self.prepare_plan(config, binding)?;
        let view_id = slot.id().get();
        self.attached_view_id = Some(view_id);
        self.visible = true;
        self.live_surface_bound = cfg!(all(target_os = "windows", feature = "native-webview"));
        self.lifecycle.push(WebViewLifecycleEvent::Attached {
            driver: PlatformWebViewDriver::WebView2,
            partition_id: plan.partition_id.clone(),
            native_surface_bound: self.live_surface_bound,
        });

        Ok(WebViewAttachment {
            driver: PlatformWebViewDriver::WebView2,
            native_view_id: view_id,
            storage_partition: plan.partition_id,
            storage_uuid: config.storage.uuid_hyphenated(),
            bridge_script_installed: plan.web_message_main_frame_only,
            live_surface_bound: self.live_surface_bound,
        })
    }

    fn detach(&mut self, _slot: &NativeView) {
        self.attached_view_id = None;
        self.hwnd_value = None;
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
            return Err("Windows WebView2 adapter is not initialized".into());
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
            return Err("Windows WebView2 adapter is not initialized".into());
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
