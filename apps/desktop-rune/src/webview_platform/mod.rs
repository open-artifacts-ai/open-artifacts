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
use crate::theme::ThemePreference;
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
    /// Show exactly `initial_url`: no bridge, no messages, no other main-frame document.
    pub pinned_document: bool,
}

impl WebViewAttachConfig {
    pub fn pinned_document(mut self) -> Self {
        self.pinned_document = true;
        self
    }

    /// The document-start script, empty when the view gets no bridge.
    pub fn bootstrap_js(&self) -> Result<String, WebViewPlatformError> {
        if self.pinned_document {
            Ok(String::new())
        } else {
            workspace_bridge_bootstrap_js(BRIDGE_CHANNEL_NAME)
        }
    }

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
            pinned_document: false,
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

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum NavigationDelegateOutcome {
    Allow { url: String },
    CancelAndOpenExternal { url: String },
    CancelBlocked { reason: String },
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum NewWindowDelegateOutcome {
    CancelAndOpenExternal { url: String },
    CancelBlocked { reason: String },
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ResponseCspObservation {
    pub url: String,
    pub is_main_frame: bool,
    pub content_security_policy: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ScriptMessageEvent {
    pub channel: String,
    pub body_json: String,
    pub sender_url: String,
    pub sender_is_main_frame: bool,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum WebViewLifecycleEvent {
    Attached {
        driver: PlatformWebViewDriver,
        partition_id: String,
        native_surface_bound: bool,
    },
    Detached,
    VisibilityChanged {
        visible: bool,
    },
    ThemeSynced {
        preference: ThemePreference,
    },
    CspObserved {
        sandbox_origin: Option<String>,
    },
    NavigationEvaluated {
        outcome: NavigationDelegateOutcome,
    },
    NewWindowEvaluated {
        outcome: NewWindowDelegateOutcome,
    },
}

/// Generates a focus-preserving JS snippet that syncs native Desktop `themePreference` into an
/// already-loaded top-level workspace document (`oa-desktop-theme` event, `#4657` / `#5888`).
pub fn theme_sync_eval_js(preference: ThemePreference) -> String {
    let pref = preference.as_str();
    format!(
        "(function(){{if(window!==window.top)return;\
         if(window.__oaDesktopBridge&&typeof window.__oaDesktopBridge.__applyTheme==='function'){{\
           window.__oaDesktopBridge.__applyTheme('{pref}');\
         }}}})();"
    )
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
/// Refuses to expose `window.__oaDesktopBridge` inside `*.open-artifacts.page` subframes,
/// validates `channel_name` strictly against `[A-Za-z0-9_]+`, and exposes two-way
/// `themePreference` / `oa-desktop-theme` sync matching Electron `workspace.ts` (`#5888`).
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
         var currentTheme='system';\
         var stringify=JSON.stringify,Pending=Promise,freeze=Object.freeze,create=Object.create,\
             define=Object.defineProperty,defineAll=Object.defineProperties,\
             bind=Function.prototype.call.bind.bind(Function.prototype.call),\
             push=bind(Array.prototype.push),shift=bind(Array.prototype.shift),slice=bind(Array.prototype.slice),\
             indexOf=bind(Array.prototype.indexOf),splice=bind(Array.prototype.splice),forEach=bind(Array.prototype.forEach);\
         var validTheme=function(v){{return v==='system'||v==='light'||v==='dark';}};\
         var post=function(payload){{\
           var raw=stringify(payload);\
           if(window.webkit&&window.webkit.messageHandlers&&window.webkit.messageHandlers['{channel_name}']){{\
             window.webkit.messageHandlers['{channel_name}'].postMessage(raw);return true;\
           }}else if(window.chrome&&window.chrome.webview&&typeof window.chrome.webview.postMessage==='function'){{\
             window.chrome.webview.postMessage(raw);return true;\
           }}\
           return false;\
         }};\
         var applyTheme=function(pref){{\
           if(!validTheme(pref)||pref===currentTheme)return;\
           currentTheme=pref;\
           window.dispatchEvent(new CustomEvent('oa-desktop-theme',{{detail:{{preference:pref,themePreference:pref}}}}));\
         }};\
         var api={{}};\
         defineAll(api,{{\
           isDesktop:{{value:true,enumerable:true}},\
           themePreference:{{get:function(){{return currentTheme;}},enumerable:true}},\
           request:{{value:post,enumerable:true}},\
           reportThemePreference:{{value:function(pref){{if(validTheme(pref)){{currentTheme=pref;post({{action:'theme',preference:pref}});}}}},enumerable:true}},\
           __applyTheme:{{value:applyTheme,enumerable:false}}\
         }});\
         define(window,'__oaDesktopBridge',{{\
           value:freeze(api),\
           writable:false,configurable:false,enumerable:false\
         }});\
\
         var ready=function(){{post({{action:'workspace-ready'}});}};\
         var commands=[],sidebarListeners=[],presenterWaits=[];\
         var sidebar=freeze({{folders:freeze([]),liveAgentCount:0,connectedAppCount:0}});\
         var send=function(payload){{post(payload);return Pending.resolve();}};\
         var listen=function(list,cb){{\
           if(typeof cb!=='function')return function(){{}};\
           push(list,cb);\
           return function(){{var i=indexOf(list,cb);if(i>=0)splice(list,i,1);}};\
         }};\
         var emit=function(list,value){{forEach(slice(list),function(cb){{try{{cb(value);}}catch(e){{}}}});}};\
         var desktop=create(null);\
         defineAll(desktop,{{\
           isDesktop:{{value:true,enumerable:true}},\
           themePreference:{{get:function(){{return currentTheme;}},enumerable:true}},\
           reportThemePreference:{{value:function(pref){{if(validTheme(pref)){{currentTheme=pref;post({{action:'theme',preference:pref}});}}return Pending.resolve();}},enumerable:true}},\
           openPresenter:{{value:function(url){{return new Pending(function(resolve,reject){{\
             var refuse=function(){{reject(new Error('Presenter refused'));}};\
             if(presenterWaits.length>=4)return refuse();\
             if(post({{action:'open-presenter',url:String(url)}}))push(presenterWaits,[resolve,reject]);else refuse();\
           }});}},enumerable:true}},\
           openExternal:{{value:function(url){{return send({{action:'open-external',url:String(url)}});}},enumerable:true}},\
           copyLink:{{value:function(url){{return send({{action:'copy-link',url:String(url)}});}},enumerable:true}},\
           onCommand:{{value:function(cb){{return listen(commands,cb);}},enumerable:true}},\
           openDesktopSettings:{{value:function(){{return send({{action:'settings'}});}},enumerable:true}},\
           openAgentsPanel:{{value:function(){{return send({{action:'agents'}});}},enumerable:true}},\
           openSyncedFolders:{{value:function(id){{return send(id===undefined?{{action:'folders'}}:{{action:'folders',folderId:String(id)}});}},enumerable:true}},\
           pickAndAddFolder:{{value:function(){{return send({{action:'pick'}});}},enumerable:true}},\
           openTab:{{value:function(url,title){{return send(title===undefined?{{action:'tab',url:String(url)}}:{{action:'tab',url:String(url),title:String(title)}});}},enumerable:true}},\
           getDesktopSidebarState:{{value:function(){{return Pending.resolve(sidebar);}},enumerable:true}},\
           subscribeDesktopSidebarState:{{value:function(cb){{return listen(sidebarListeners,cb);}},enumerable:true}}\
         }});\
         define(window,'oaDesktop',{{\
           value:freeze(desktop),\
           writable:false,configurable:false,enumerable:true\
         }});\
         define(window,'__oaDesktopHost',{{\
           value:freeze({{\
             command:function(name){{emit(commands,String(name));}},\
             presenter:function(ok){{var wait=shift(presenterWaits);if(!wait)return;if(ok)wait[0]();else wait[1](new Error('Presenter refused'));}},\
             sidebar:function(state){{sidebar=freeze(state);emit(sidebarListeners,sidebar);}}\
           }}),\
           writable:false,configurable:false,enumerable:false\
         }});\
\
         if(document.readyState==='complete')ready();\
         else window.addEventListener('load',ready,{{once:true}});\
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
    pinned_url: Option<String>,
}

/// `url` without its fragment, which never loads another document.
fn document_of(url: &str) -> &str {
    url.split('#').next().unwrap_or(url)
}

impl WebViewPolicyEngine {
    pub fn for_config(config: &WebViewAttachConfig) -> Result<Self, WebViewPlatformError> {
        let mut engine = Self::new(
            &config.instance_origin,
            &config.initial_url,
            config.allow_dev_http,
        )?;
        if config.pinned_document {
            engine.pinned_url = Some(engine.active_url.clone());
        }
        Ok(engine)
    }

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
            pinned_url: None,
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
        if is_main_frame
            && self.pinned_url.as_deref().is_some_and(|pinned| {
                Url::parse(target_url)
                    .map_or(true, |t| document_of(t.as_str()) != document_of(pinned))
            })
        {
            self.blocked_navigation_count += 1;
            self.last_policy_event = format!("Blocked (pinned document): {target_url}");
            return NavigationDecision::Block {
                reason: "pinned_document".into(),
            };
        }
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
        let res = if self.pinned_url.is_some() {
            Err("This view has no bridge".into())
        } else {
            handle_workspace_bridge_message(
                raw_json,
                sender_url,
                sender_is_main_frame,
                &self.instance_origin,
            )
        };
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

    pub fn evaluate_navigation_delegate(
        &mut self,
        target_url: &str,
        is_main_frame: bool,
        is_redirect: bool,
    ) -> NavigationDelegateOutcome {
        match self.evaluate_navigation(target_url, is_main_frame, is_redirect) {
            NavigationDecision::Allow { url, .. } => NavigationDelegateOutcome::Allow { url },
            NavigationDecision::OpenExternal { url, .. } => {
                NavigationDelegateOutcome::CancelAndOpenExternal { url }
            }
            NavigationDecision::Block { reason } => {
                NavigationDelegateOutcome::CancelBlocked { reason }
            }
        }
    }

    pub fn evaluate_new_window_delegate(
        &mut self,
        target_url: &str,
        disposition: Option<WindowOpenDisposition>,
    ) -> NewWindowDelegateOutcome {
        match self.evaluate_window_open(target_url, disposition) {
            NavigationDecision::OpenExternal { url, .. } => {
                NewWindowDelegateOutcome::CancelAndOpenExternal { url }
            }
            NavigationDecision::Block { reason } => {
                NewWindowDelegateOutcome::CancelBlocked { reason }
            }
            NavigationDecision::Allow { .. } => NewWindowDelegateOutcome::CancelBlocked {
                reason: "in_webview_popups_disallowed".into(),
            },
        }
    }

    /// Processes a response CSP observation, applying `Content-Security-Policy` ONLY for
    /// main-frame responses matching `self.instance_origin`. Subframes or foreign origins
    /// can never widen `allowed_content_origins`.
    pub fn observe_response_headers(&mut self, observation: &ResponseCspObservation) -> bool {
        if !observation.is_main_frame {
            return false;
        }
        let Ok(parsed) = Url::parse(&observation.url) else {
            return false;
        };
        if !parsed.username().is_empty()
            || parsed.password().is_some()
            || !parsed.origin().is_tuple()
            || parsed.origin().ascii_serialization() != self.instance_origin
        {
            return false;
        }
        if let Some(csp) = observation.content_security_policy.as_deref() {
            self.apply_shell_csp(csp);
        } else {
            self.apply_shell_csp("");
        }
        true
    }

    pub fn dispatch_script_message_event(
        &mut self,
        event: &ScriptMessageEvent,
    ) -> Result<WorkspaceBridgeRequest, String> {
        if event.channel != BRIDGE_CHANNEL_NAME {
            self.rejected_bridge_count += 1;
            self.last_policy_event = "Rejected script message on unknown channel".into();
            return Err(format!(
                "Unexpected script message channel: {}",
                event.channel
            ));
        }
        self.dispatch_bridge_message(
            &event.body_json,
            &event.sender_url,
            event.sender_is_main_frame,
        )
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

/// `window.find` for the top workspace document. The query is a JSON string literal, never code.
pub fn find_script(query: &str, forward: bool) -> String {
    let query = serde_json::Value::from(query);
    format!("window.find({query},false,{},true)", !forward)
}

/// Removes the highlight `window.find` leaves.
pub const CLEAR_FIND_SCRIPT: &str = "window.getSelection()?.removeAllRanges()";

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
    /// Scripts queued by [`Self::evaluate_script`], where the adapter records them.
    fn evaluated_scripts(&self) -> &[String] {
        &[]
    }
    /// Queues a script for the attached top-level workspace document.
    fn evaluate_script(&mut self, js: &str) -> Result<(), WebViewPlatformError>;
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
    /// Partitions purged so far, where the adapter records them.
    fn cleared_partitions(&self) -> &[String] {
        &[]
    }
    /// Returns the currently attached storage partition identifier, if any.
    fn active_partition(&self) -> Option<&str>;
    /// Returns session cookies currently stored for `partition_id` (used for partition isolation verification).
    fn session_cookies(&self, partition_id: &str) -> &[DesktopWebSessionCookie];
    fn find_in_page(&mut self, query: &str, forward: bool) -> FindInPageResult;
    /// Whether [`Self::find_in_page`] reports match counts.
    fn counts_matches(&self) -> bool {
        false
    }
    fn clear_find(&mut self);
    fn apply_theme_preference(
        &mut self,
        preference: ThemePreference,
    ) -> Result<String, WebViewPlatformError>;
    fn synced_theme_preference(&self) -> Option<ThemePreference>;
    fn on_navigation_action(
        &mut self,
        target_url: &str,
        is_main_frame: bool,
        is_redirect: bool,
    ) -> NavigationDelegateOutcome {
        match self.evaluate_navigation(target_url, is_main_frame, is_redirect) {
            NavigationDecision::Allow { url, .. } => NavigationDelegateOutcome::Allow { url },
            NavigationDecision::OpenExternal { url, .. } => {
                NavigationDelegateOutcome::CancelAndOpenExternal { url }
            }
            NavigationDecision::Block { reason } => {
                NavigationDelegateOutcome::CancelBlocked { reason }
            }
        }
    }
    fn on_new_window_action(
        &mut self,
        target_url: &str,
        disposition: Option<WindowOpenDisposition>,
    ) -> NewWindowDelegateOutcome {
        match self.evaluate_window_open(target_url, disposition) {
            NavigationDecision::OpenExternal { url, .. } => {
                NewWindowDelegateOutcome::CancelAndOpenExternal { url }
            }
            NavigationDecision::Block { reason } => {
                NewWindowDelegateOutcome::CancelBlocked { reason }
            }
            NavigationDecision::Allow { .. } => NewWindowDelegateOutcome::CancelBlocked {
                reason: "in_webview_popups_disallowed".into(),
            },
        }
    }
    fn on_response_headers(&mut self, observation: &ResponseCspObservation) -> bool;
    fn on_script_message(
        &mut self,
        event: &ScriptMessageEvent,
    ) -> Result<WorkspaceBridgeRequest, String>;
    fn lifecycle_events(&self) -> &[WebViewLifecycleEvent];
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

    pub fn sync_theme_preference(
        &mut self,
        preference: ThemePreference,
    ) -> Result<String, WebViewPlatformError> {
        self.backend.apply_theme_preference(preference)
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
