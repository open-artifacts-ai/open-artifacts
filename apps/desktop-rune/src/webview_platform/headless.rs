//! Headless / automated verification WebView backend.
//!
//! Runs with zero OS display server on Linux CI while enforcing the exact same
//! [`WebViewPolicyEngine`] security boundaries as macOS, Windows, and Linux native adapters.

use std::collections::BTreeMap;

use rune::NativeView;

use crate::auth::DesktopWebSessionCookie;
use crate::origins::{NavigationDecision, WindowOpenDisposition};
use crate::theme::ThemePreference;
use crate::webview::{
    ContentPermission, PartitionStorageSpec, PlatformWebViewDriver, WorkspaceBridgeRequest,
};

use super::{
    BRIDGE_CHANNEL_NAME, FindInPageResult, NativeWebViewBackend, NavigationDelegateOutcome,
    NewWindowDelegateOutcome, PlatformWebViewCapabilities, ResponseCspObservation,
    ScriptMessageEvent, WebViewAttachConfig, WebViewAttachment, WebViewLifecycleEvent,
    WebViewPlatformError, WebViewPolicyEngine, WebViewPolicySnapshot, theme_sync_eval_js,
    workspace_bridge_bootstrap_js,
};

#[derive(Default)]
pub struct HeadlessWebViewBackend {
    attached_view_id: Option<u64>,
    storage: Option<PartitionStorageSpec>,
    policy: Option<WebViewPolicyEngine>,
    visible: bool,
    bridge_bootstrap_script: Option<String>,
    navigation_log: Vec<String>,
    bridge_requests: Vec<WorkspaceBridgeRequest>,
    cookies_by_partition: BTreeMap<String, Vec<DesktopWebSessionCookie>>,
    cleared_partitions: Vec<String>,
    mock_document_text: String,
    find_state: FindInPageResult,
    synced_theme: Option<ThemePreference>,
    evaluated_scripts: Vec<String>,
    lifecycle: Vec<WebViewLifecycleEvent>,
}

impl HeadlessWebViewBackend {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn attached_view_id(&self) -> Option<u64> {
        self.attached_view_id
    }

    pub fn storage(&self) -> Option<&PartitionStorageSpec> {
        self.storage.as_ref()
    }

    pub fn bridge_bootstrap_script(&self) -> Option<&str> {
        self.bridge_bootstrap_script.as_deref()
    }

    pub fn navigation_log(&self) -> &[String] {
        &self.navigation_log
    }

    pub fn external_handoffs(&self) -> &[String] {
        self.policy
            .as_ref()
            .map_or(&[], WebViewPolicyEngine::external_handoffs)
    }

    pub fn bridge_requests(&self) -> &[WorkspaceBridgeRequest] {
        &self.bridge_requests
    }

    pub fn cookies(&self) -> &[DesktopWebSessionCookie] {
        let Some(partition) = self.storage.as_ref().map(|s| s.partition_id.as_str()) else {
            return &[];
        };
        self.cookies_by_partition
            .get(partition)
            .map_or(&[], Vec::as_slice)
    }

    pub fn cleared_partitions(&self) -> &[String] {
        &self.cleared_partitions
    }

    pub fn set_mock_document_text(&mut self, text: impl Into<String>) {
        self.mock_document_text = text.into();
    }

    pub fn evaluated_scripts(&self) -> &[String] {
        &self.evaluated_scripts
    }
}

impl NativeWebViewBackend for HeadlessWebViewBackend {
    fn driver(&self) -> PlatformWebViewDriver {
        PlatformWebViewDriver::Headless
    }

    fn capabilities(&self) -> PlatformWebViewCapabilities {
        PlatformWebViewCapabilities {
            driver: PlatformWebViewDriver::Headless,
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
        let policy = WebViewPolicyEngine::new(
            &config.instance_origin,
            &config.initial_url,
            config.allow_dev_http,
        )?;
        let bootstrap = workspace_bridge_bootstrap_js(BRIDGE_CHANNEL_NAME)?;
        let view_id = slot.id().get();
        self.attached_view_id = Some(view_id);
        self.storage = Some(config.storage.clone());
        self.policy = Some(policy);
        self.visible = true;
        self.bridge_bootstrap_script = Some(bootstrap);
        self.navigation_log.push(config.initial_url.clone());
        self.lifecycle.push(WebViewLifecycleEvent::Attached {
            driver: PlatformWebViewDriver::Headless,
            partition_id: config.storage.partition_id.clone(),
            native_surface_bound: false,
        });

        Ok(WebViewAttachment {
            driver: PlatformWebViewDriver::Headless,
            native_view_id: view_id,
            storage_partition: config.storage.partition_id.clone(),
            storage_uuid: config.storage.uuid_hyphenated(),
            bridge_script_installed: true,
            live_surface_bound: false,
        })
    }

    fn detach(&mut self, _slot: &NativeView) {
        self.attached_view_id = None;
        self.storage = None;
        self.policy = None;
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
        let decision = policy.evaluate_navigation(url, true, false);
        if let NavigationDecision::Allow { url: allowed, .. } = &decision {
            self.navigation_log.push(allowed.clone());
        }
        Ok(decision)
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
        self.evaluated_scripts.push(js.to_owned());
        Ok(())
    }

    fn dispatch_bridge_message(
        &mut self,
        raw_json: &str,
        sender_url: &str,
        sender_is_main_frame: bool,
    ) -> Result<WorkspaceBridgeRequest, String> {
        let Some(policy) = self.policy.as_mut() else {
            return Err("Native webview backend is not attached".into());
        };
        let req = policy.dispatch_bridge_message(raw_json, sender_url, sender_is_main_frame)?;
        self.bridge_requests.push(req.clone());
        Ok(req)
    }

    fn set_session_cookie(
        &mut self,
        cookie: &DesktopWebSessionCookie,
    ) -> Result<(), WebViewPlatformError> {
        let Some(policy) = self.policy.as_ref() else {
            return Err(WebViewPlatformError::NotAttached);
        };
        let Some(partition_id) = self.storage.as_ref().map(|s| s.partition_id.clone()) else {
            return Err(WebViewPlatformError::NotAttached);
        };
        policy.validate_session_cookie(cookie)?;
        let jar = self.cookies_by_partition.entry(partition_id).or_default();
        jar.retain(|c| c.name != cookie.name);
        jar.push(cookie.clone());
        Ok(())
    }

    fn clear_partition_data(&mut self) -> Result<(), WebViewPlatformError> {
        if let Some(partition_id) = self.storage.as_ref().map(|s| s.partition_id.clone()) {
            return self.clear_partition_for_origin(&partition_id);
        }
        Ok(())
    }

    fn clear_partition_for_origin(
        &mut self,
        partition_id: &str,
    ) -> Result<(), WebViewPlatformError> {
        self.cookies_by_partition.remove(partition_id);
        self.cleared_partitions.push(partition_id.to_owned());
        Ok(())
    }

    fn active_partition(&self) -> Option<&str> {
        self.storage.as_ref().map(|s| s.partition_id.as_str())
    }

    fn session_cookies(&self, partition_id: &str) -> &[DesktopWebSessionCookie] {
        self.cookies_by_partition
            .get(partition_id)
            .map_or(&[], Vec::as_slice)
    }

    fn find_in_page(&mut self, query: &str, forward: bool) -> FindInPageResult {
        let trimmed = query.trim();
        if trimmed.is_empty() {
            self.clear_find();
            return self.find_state.clone();
        }
        let haystack = self.mock_document_text.to_ascii_lowercase();
        let needle = trimmed.to_ascii_lowercase();
        let total = haystack.matches(&needle).count();
        let active = if total == 0 {
            0
        } else if self.find_state.query != trimmed {
            1
        } else if forward {
            (self.find_state.active_match % total) + 1
        } else if self.find_state.active_match <= 1 {
            total
        } else {
            self.find_state.active_match - 1
        };
        self.find_state = FindInPageResult {
            query: trimmed.to_owned(),
            active_match: active,
            total_matches: total,
        };
        self.find_state.clone()
    }

    fn clear_find(&mut self) {
        self.find_state = FindInPageResult::default();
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
        self.evaluated_scripts.push(js.clone());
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
        if let NavigationDelegateOutcome::Allow { url } = &outcome
            && is_main_frame
        {
            self.navigation_log.push(url.clone());
        }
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
            return Err("Native webview backend is not attached".into());
        };
        let req = policy.dispatch_script_message_event(event)?;
        self.bridge_requests.push(req.clone());
        Ok(req)
    }

    fn lifecycle_events(&self) -> &[WebViewLifecycleEvent] {
        &self.lifecycle
    }

    fn policy_snapshot(&self) -> Option<WebViewPolicySnapshot> {
        self.policy.as_ref().map(WebViewPolicyEngine::snapshot)
    }
}
